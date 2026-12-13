#!/usr/bin/env python3
"""
run_benchmarks.py - capture live QNX OS 8.0 proof from the QEMU target (zero dependencies)

Runs the three benchmark configurations on the target over SSH, triggers one utility
blackout trip in each, reads the relay's own ClockCycles() measurements, then:
  * prints a summary table,
  * updates the "Measured results" table in README.md,
  * saves the raw evidence (uname -a, relay output, /dev/microgrid JSON) to
    docs/qnx_live_proof.txt and public/proof/qnx_live_proof.json (shown by the
    website's QNX proof section, clearly labelled as a recorded run).

Configurations (each in ONE ssh session; old instances are stopped first):
  1. idle      grid_resmgr + protection_relay + fault_sim, floating CPUs, no hogs
  2. hogs      same, with the 4 CPU-hog threads running (fault_sim --hogs)
  3. pinned    protection_relay -c 0, fault_sim --cpu 0 --hogs (hogs pinned to CPU 0 too)

Usage (from the repo root, VM running, binaries deployed with scripts\\deploy.bat):
  python scripts\\run_benchmarks.py
  python scripts\\run_benchmarks.py --only pinned --no-write
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NULLDEV = "NUL" if os.name == "nt" else "/dev/null"

RUNS = [
    # key,     README row label (must match the table),                         relay args, fault_sim args
    ("idle",   "Idle, floating CPUs",                                            "",         ""),
    ("hogs",   "4 CPU hogs, floating CPUs",                                      "",         "--hogs"),
    ("pinned", "4 CPU hogs, all pinned to CPU 0 (`-c 0`, `--cpu 0`)",            "-c 0",     "--hogs --cpu 0"),
    ("fifo10", "4 CPU hogs at prio 10, relay SCHED_FIFO 30, pinned to CPU 0",  "-c 0",          "--hogs --hog-prio 10 --cpu 0"),
    ("other",  "4 CPU hogs at prio 10, relay SCHED_OTHER 10, pinned to CPU 0", "-o -p 10 -c 0",  "--hogs --hog-prio 10 --cpu 0"),
    ("fifo_s20",  "Injector 20, hogs 10, relay FIFO 30",  "-c 0",         "--hogs --hog-prio 10 --sim-prio 20 --cpu 0"),
    ("other_s20", "Injector 20, hogs 10, relay OTHER 10", "-o -p 10 -c 0", "--hogs --hog-prio 10 --sim-prio 20 --cpu 0"),
]

# Shell script executed on the QNX target (ksh). Everything runs inside one SSH
# session, the services are stopped at the end, so nothing is left running.
REMOTE = r"""
cd "$HOME/{rdir}" 2>/dev/null || cd "{rdir}" 2>/dev/null || {{ echo '##error'; echo 'no ~/{rdir} on the target: run make, then scripts\deploy.bat'; exit 3; }}
for b in grid_resmgr protection_relay fault_sim; do
  [ -x "./$b" ] || {{ echo '##error'; echo "missing ~/{rdir}/$b: run make, then scripts\deploy.bat"; exit 3; }}
done
for p in fault_sim protection_relay grid_resmgr; do slay -f "$p" >/dev/null 2>&1; done
sleep 1
rm -f /tmp/mg_relay.log /tmp/mg_resmgr.log /tmp/mg_fs.log /tmp/mg_state.json /tmp/mg_pidin.txt /tmp/mg_cpu.txt
./grid_resmgr </dev/null >/tmp/mg_resmgr.log 2>&1 &
i=0; while [ ! -e /dev/microgrid ] && [ $i -lt 5 ]; do sleep 1; i=$((i+1)); done
./protection_relay -q {relay_args} </dev/null >/tmp/mg_relay.log 2>&1 &
i=0; while [ ! -e /dev/name/local/microgrid_relay ] && [ $i -lt 5 ]; do sleep 1; i=$((i+1)); done
(
  echo 'scenario 1'
  sleep {settle}
  pidin -p protection_relay >/tmp/mg_pidin.txt 2>&1
  pidin info 2>&1 | head -n 8 >/tmp/mg_cpu.txt
  echo 'scenario 3'
  sleep {after}
  cat /dev/microgrid >/tmp/mg_state.json 2>&1
  echo 'status'
  echo 'quit'
) | ./fault_sim --remote --rate 1000 {fs_args} >/tmp/mg_fs.log 2>&1
sleep 1
slay -f protection_relay >/dev/null 2>&1
slay -f grid_resmgr >/dev/null 2>&1
sleep 1
echo '##uname';   uname -a
echo '##relay';   cat /tmp/mg_relay.log
echo '##injector'; cat /tmp/mg_fs.log
echo '##pidin';   cat /tmp/mg_pidin.txt
echo '##cpu';     cat /tmp/mg_cpu.txt
echo '##state';   cat /tmp/mg_state.json
echo '##end'
"""


def say(msg: str) -> None:
    print(msg, flush=True)


def ssh_cmd(a: argparse.Namespace) -> list[str]:
    c = [a.ssh_exe, "-p", str(a.port),
         "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
         "-o", "StrictHostKeyChecking=no", "-o", f"UserKnownHostsFile={NULLDEV}", "-o", "LogLevel=ERROR",
         "-o", f"MACs={a.macs}", "-o", f"Ciphers={a.ciphers}"]
    if a.key:
        c += ["-i", a.key]
    return c + [f"{a.user}@{a.host}", "sh -s"]


def port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=3):
            return True
    except OSError:
        return False


def sections(text: str) -> dict[str, str]:
    out, cur = {}, None
    for line in text.splitlines():
        m = re.match(r"^##(\w+)\s*$", line)
        if m:
            cur = m.group(1)
            out[cur] = []
        elif cur:
            out[cur].append(line)
    return {k: "\n".join(v).strip() for k, v in out.items()}


def p999_from_hist(edges: list[float], hist: list[int]) -> tuple[str, int]:
    """Upper bucket edge holding the 99.9th percentile sample (the histogram is bucketed)."""
    n = sum(hist)
    if not n:
        return "—", 0
    need, run = 0.999 * n, 0
    for i, c in enumerate(hist):
        run += c
        if run >= need:
            return (f"≤ {edges[i]:g}" if i < len(edges) else f"> {edges[-1]:g}"), n
    return f"> {edges[-1]:g}", n


def run_one(a: argparse.Namespace, key: str, label: str, relay_args: str, fs_args: str) -> dict:
    script = REMOTE.format(rdir=a.remote_dir, relay_args=relay_args, fs_args=fs_args,
                           settle=a.settle, after=a.after)
    script = script.replace("\r\n", "\n")
    say(f"\n[{key}] {label}")
    say(f"      relay: ./protection_relay -q {relay_args}".rstrip()
        + f"   injector: ./fault_sim --remote {fs_args}".rstrip())
    try:
        res = subprocess.run(ssh_cmd(a), input=script.encode("utf-8"), capture_output=True,
                             timeout=60 + a.settle + a.after)
        res.stdout = res.stdout.decode("utf-8", "replace").replace("\r\n", "\n")
        res.stderr = res.stderr.decode("utf-8", "replace").replace("\r\n", "\n")
    except subprocess.TimeoutExpired:
        raise SystemExit(f"[!] {key}: the target did not finish within the timeout")
    sec = sections(res.stdout)
    if "error" in sec:
        raise SystemExit(f"[!] {sec['error']}")
    if "state" not in sec:
        err = (res.stderr or res.stdout).strip()[-600:]
        raise SystemExit(f"[!] {key}: no output from the target (ssh exit {res.returncode}).\n{err}")

    try:
        st = json.loads(sec["state"])
    except json.JSONDecodeError:
        raise SystemExit(f"[!] {key}: /dev/microgrid did not return JSON:\n{sec['state'][:400]}")
    if not st.get("relay_online", True) or st.get("error"):
        raise SystemExit(f"[!] {key}: relay not online: {st.get('error', '')}")

    # Primary numbers: the relay's own ClockCycles() measurements published in /dev/microgrid
    trips = int(st.get("trip_count") or 0)
    m = re.search(r"sample->trip latency:\s*([\d.]+)\s*us\s*\(decision path\s*([\d.]+)\s*us\)", sec.get("relay", ""))
    trip_us = float(st["last_trip_us"]) if trips else (float(m.group(1)) if m else None)
    dec_us = float(st["last_decision_us"]) if trips else (float(m.group(2)) if m else None)
    if trip_us is None:
        raise SystemExit(f"[!] {key}: no trip was recorded. Relay output:\n{sec.get('relay', '')[-800:]}")
    p999, samples = p999_from_hist(st.get("lat_hist_edges_us", []), st.get("lat_hist", []))
    sched = re.search(r"scheduling verified:\s*(.+)", sec.get("relay", ""))
    r = {
        "key": key, "label": label,
        "relay_cmd": f"./protection_relay -q {relay_args}".strip(),
        "injector_cmd": f"./fault_sim --remote --rate 1000 {fs_args}".strip(),
        "trip_us": round(trip_us, 2), "decision_us": round(dec_us, 2),
        "p999_us": p999, "max_us": round(float(st.get("ipc_lat_max_us") or 0), 2),
        "samples": samples, "frames_rx": st.get("frames_rx"), "cpu_hogs": st.get("cpu_hogs"),
        "relay_policy": st.get("relay_policy"), "relay_priority": st.get("relay_priority"),
        "fixed_priority_channel": st.get("fixed_priority_channel"),
        "trip_cause": st.get("last_trip_cause"), "scheduling": sched.group(1).strip() if sched else None,
        "uname": sec.get("uname", ""), "relay_log": sec.get("relay", ""), "injector_log": sec.get("injector", ""),
        "pidin": sec.get("pidin", ""), "cpu": sec.get("cpu", ""), "state": st,
    }
    say(f"      trip {r['trip_us']} µs · decision {r['decision_us']} µs · p99.9 {p999} µs · "
        f"max {r['max_us']} µs · {samples} samples · hogs {r['cpu_hogs']}")
    return r


def update_readme(results: list[dict], meta: str) -> bool:
    path = ROOT / "README.md"
    text = path.read_text(encoding="utf-8")
    changed = False
    for r in results:
        row = f"| {r['label']} | {r['trip_us']:.2f} | {r['decision_us']:.2f} | {r['p999_us']} / {r['max_us']:.2f} |"
        pat = re.compile(r"^\| " + re.escape(r["label"]) + r" \|.*$", re.M)
        if not pat.search(text):
            say(f"[!] README row not found for: {r['label']}")
            continue
        text, n = pat.subn(row, text, count=1)
        changed |= n > 0
    # one "captured on" line right after the table (replaced on every run)
    meta_line = f"<!-- bench:meta -->{meta}"
    if "<!-- bench:meta -->" in text:
        text = re.sub(r"^<!-- bench:meta -->.*$", meta_line, text, count=1, flags=re.M)
    else:
        last = results[-1]["label"] if results else RUNS[-1][1]
        m = re.search(r"^\| " + re.escape(last) + r" \|.*$", text, re.M) or \
            re.search(r"^\| " + re.escape(RUNS[-1][1]) + r" \|.*$", text, re.M)
        if m:
            text = text[:m.end()] + "\n\n" + meta_line + text[m.end():]
    path.write_text(text, encoding="utf-8", newline="\n")
    return changed


def aggregate(runs, failed=0):
    import math
    import statistics
    from collections import Counter

    def p99(v):
        v = sorted(v)
        return v[min(len(v) - 1, max(0, math.ceil(0.99 * len(v)) - 1))]

    r = dict(runs[-1])
    trips = [x["trip_us"] for x in runs]
    decs = [x["decision_us"] for x in runs]
    maxes = [x["max_us"] for x in runs]
    cnt = Counter(str(x["p999_us"]) for x in runs)
    r["repeat_stats"] = {
        "ok": len(runs), "failed": failed,
        "trip_median": round(statistics.median(trips), 2), "trip_p99": round(p99(trips), 2),
        "trip_max": round(max(trips), 2),
        "dec_median": round(statistics.median(decs), 2), "dec_p99": round(p99(decs), 2),
        "dec_max": round(max(decs), 2),
        "max_median": round(statistics.median(maxes), 2), "max_worst": round(max(maxes), 2),
        "p999_counts": dict(cnt),
    }
    if len(runs) > 1:
        r["trip_us"] = r["repeat_stats"]["trip_median"]
        r["decision_us"] = r["repeat_stats"]["dec_median"]
        r["max_us"] = r["repeat_stats"]["max_worst"]
        r["p999_us"] = cnt.most_common(1)[0][0]
        r["samples"] = sum(x["samples"] for x in runs)
    return r


def main() -> int:
    try:
        sys.stdout.reconfigure(errors="replace")
    except Exception:
        pass
    default_key = Path.home() / ".ssh" / "qnx_vm"
    p = argparse.ArgumentParser(description="Capture live QNX OS 8.0 benchmark proof from the QEMU target")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=2222)
    p.add_argument("--user", default="root")
    p.add_argument("--key", default=str(default_key) if default_key.exists() else "")
    p.add_argument("--macs", default="hmac-sha2-256")
    p.add_argument("--ciphers", default="aes256-ctr")
    p.add_argument("--remote-dir", default="mg", help="binaries directory on the target (scripts\\deploy.bat uses ~/mg)")
    p.add_argument("--settle", type=int, default=3, help="seconds of normal grid (and hogs) before the blackout")
    p.add_argument("--after", type=int, default=2, help="seconds after the blackout before reading /dev/microgrid")
    p.add_argument("--only", choices=[k for k, *_ in RUNS], action="append", help="run only these configurations")
    p.add_argument("--no-write", action="store_true", help="print the results, change no files")
    p.add_argument("--repeats", type=int, default=1, help="runs per configuration (median, p99 and max across runs)")
    p.add_argument("--accel", default="unknown", help="QEMU accelerator label for the output and README footnote, e.g. TCG")
    p.add_argument("--ssh-exe", default=shutil.which("ssh") or "ssh")
    a = p.parse_args()

    if not shutil.which(a.ssh_exe) and not Path(a.ssh_exe).exists():
        raise SystemExit("[!] ssh not found: enable the Windows 'OpenSSH Client' optional feature")
    if a.host in ("localhost", "127.0.0.1") and not port_open(a.host, a.port):
        raise SystemExit(f"[!] nothing is listening on {a.host}:{a.port}: start the VM with scripts\\vm_run.bat and wait for it to boot")

    say(f"QNX target {a.user}@{a.host}:{a.port}  key={a.key or '(ssh default)'}")
    runs = [r for r in RUNS if not a.only or r[0] in a.only]
    a.repeats = max(1, a.repeats)
    got = {r[0]: [] for r in runs}
    failed = {r[0]: 0 for r in runs}
    for i in range(a.repeats):
        for r in runs:
            if a.repeats > 1:
                say(f"      -- repeat {i + 1}/{a.repeats} ({r[0]})")
            try:
                got[r[0]].append(run_one(a, *r))
            except SystemExit as e:
                if a.repeats == 1:
                    raise
                failed[r[0]] += 1
                say(f"      [!] repeat {i + 1} ({r[0]}) failed: {str(e)[:300]}")
    results = []
    for r in runs:
        if not got[r[0]]:
            raise SystemExit(f"[!] {r[0]}: all {a.repeats} repeats failed")
        results.append(aggregate(got[r[0]], failed[r[0]]))

    now = dt.datetime.now().astimezone()
    uname = results[0]["uname"] if results else ""
    say("\n" + "=" * 96)
    say(f"{'Condition':<52} {'Trip µs':>9} {'Decision µs':>12} {'p99.9 / max µs':>18}")
    say("-" * 96)
    for r in results:
        say(f"{r['label'][:52]:<52} {r['trip_us']:>9.2f} {r['decision_us']:>12.2f} {(str(r['p999_us']) + ' / ' + format(r['max_us'], '.2f')):>18}")
    say("=" * 96)
    say(f"target: {uname}")
    say(f"qemu accelerator: {a.accel}")
    if a.repeats > 1:
        say("")
        say(f"{a.repeats} repeats per configuration. Table above: trip and decision are medians, max is the worst run.")
        for r in results:
            s = r["repeat_stats"]
            say(f"[{r['key']}] ok {s['ok']}/{s['ok'] + s['failed']} runs, {r['samples']} frame samples total")
            say(f"      trip us:     median {s['trip_median']} | p99 {s['trip_p99']} | max {s['trip_max']}")
            say(f"      decision us: median {s['dec_median']} | p99 {s['dec_p99']} | max {s['dec_max']}")
            say(f"      per-run max us: median {s['max_median']} | worst {s['max_worst']}")
            say(f"      per-run p99.9 buckets: {s['p999_counts']}")

    if a.no_write:
        say("\n--no-write: no files changed")
        return 0

    meta = (f"_Captured {now:%Y-%m-%d %H:%M %Z} with `scripts/run_benchmarks.py` · "
            f"one blackout trip per run · per-frame figures from "
            f"{', '.join(str(r['samples']) for r in results)} samples · target: `{uname}`_")
    meta = meta.rstrip("_") + f" | {a.repeats} run(s) per configuration, trip and decision are medians | QEMU accelerator: {a.accel}_"
    if update_readme(results, meta):
        say("\n[OK] README.md  Measured results table updated")

    docs = ROOT / "docs"; docs.mkdir(exist_ok=True)
    lines = [f"Gridsentinel - live QNX OS 8.0 proof", f"captured: {now.isoformat(timespec='seconds')}",
             f"uname -a: {uname}", ""]
    for r in results:
        lines += [f"===== {r['label']} =====",
                  f"relay:    {r['relay_cmd']}", f"injector: {r['injector_cmd']}",
                  f"trip latency {r['trip_us']} us | decision path {r['decision_us']} us | "
                  f"per-frame p99.9 {r['p999_us']} us, max {r['max_us']} us | {r['samples']} samples",
                  "", "--- protection_relay output ---", r["relay_log"],
                  "", "--- pidin -p protection_relay ---", r["pidin"],
                  "", "--- pidin info ---", r["cpu"],
                  "", "--- cat /dev/microgrid (after the trip) ---", json.dumps(r["state"], indent=1), ""]
    (docs / "qnx_live_proof.txt").write_text("\n".join(lines), encoding="utf-8", newline="\n")
    say("[OK] docs/qnx_live_proof.txt  raw evidence saved")

    web = ROOT / "public" / "proof"; web.mkdir(parents=True, exist_ok=True)
    slim = {
        "captured_at": now.isoformat(timespec="seconds"), "uname": uname,
        "cpu": results[0]["cpu"] if results else "", "pidin": results[0]["pidin"] if results else "",
        "runs": [{k: r[k] for k in ("key", "label", "relay_cmd", "injector_cmd", "trip_us", "decision_us",
                                    "p999_us", "max_us", "samples", "cpu_hogs", "relay_policy",
                                    "relay_priority", "fixed_priority_channel", "scheduling")}
                 | {"relay_log": "\n".join(r["relay_log"].splitlines()[-14:])} for r in results],
    }
    (web / "qnx_live_proof.json").write_text(json.dumps(slim, indent=1, ensure_ascii=False), encoding="utf-8", newline="\n")
    say("[OK] public/proof/qnx_live_proof.json  shown in the website's QNX proof section")
    say("\nNext: git add README.md docs/qnx_live_proof.txt public/proof && git commit -m \"Live QNX 8.0 benchmark results\" && git push")
    return 0


if __name__ == "__main__":
    sys.exit(main())
