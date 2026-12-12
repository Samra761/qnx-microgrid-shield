#!/usr/bin/env python3
"""
qnx-microgrid-shield :: local live bridge for the SCADA control center
(zero dependencies, Python 3.9+)

Runs on the Windows 11 host next to the QNX QEMU VM and:

  * serves the 3D digital twin (/) and the classic console (/classic) from
    ../public, the same files Vercel serves
  * GET  /api/telemetry   live JSON from /dev/microgrid on the target
        - stream: one persistent SSH session running `mg/grid_resmgr -w 250`
        - cat   : `ssh ... cat /dev/microgrid` once per poll (fallback)
  * POST /api/control     hands-on controls; drives a dashboard-owned
                          `mg/fault_sim --remote` over a second SSH session
  * GET  /api/health

When the target is unreachable /api/telemetry reports "live": false and the
browser switches to its own simulator, so the same page works on Vercel.

SSH defaults match the QEMU target:
  ssh -p 2222 -i ~/.ssh/qnx_vm -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr root@localhost

Usage (cmd.exe / PowerShell):
  python dashboard\\server.py
  python dashboard\\server.py --injector start            # start fault_sim immediately
  python dashboard\\server.py --allow-origin https://<app>.vercel.app --allow-host <tunnel-host>
      (remote/tunnel access: controls then require the printed bridge token)

SPDX-License-Identifier: MIT
"""
from __future__ import annotations

import argparse
import hmac
import ipaddress
import json
import mimetypes
import os
import queue
import secrets
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DEFAULT_STATIC = HERE.parent / "public"
BRIDGE_VERSION = 3

NULLDEV = "NUL" if os.name == "nt" else "/dev/null"
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
LOOPBACK_NAMES = {"localhost", "127.0.0.1", "::1"}

SCENARIOS = {"normal": 1, "solar_sag": 2, "blackout": 3, "overfreq": 4, "swell": 5, "custom": 6}

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("application/json", ".json")


def log(msg: str) -> None:
    print(time.strftime("[%H:%M:%S] ") + msg, flush=True)


# --------------------------------------------------------------------------
# Shared state
# --------------------------------------------------------------------------
class Hub:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.snapshot: dict | None = None
        self.source = "OFFLINE"          # STREAM | CAT | OFFLINE
        self.updated = 0.0
        self.error = ""
        self.controls = {"scenario": 1, "pv_pct": 80.0, "hogs": False,
                         "custom": {"f": 50.0, "v": 230.0, "rocof": 0.0}}

    def publish(self, snap: dict, source: str) -> None:
        with self._lock:
            self.snapshot, self.source, self.updated, self.error = snap, source, time.time(), ""

    def set_error(self, err: str) -> None:
        with self._lock:
            self.error = err

    def mark_offline(self) -> None:
        with self._lock:
            self.source = "OFFLINE"

    def update_controls(self, **kw) -> None:
        with self._lock:
            self.controls.update(kw)

    def view(self, injector: dict) -> dict:
        with self._lock:
            age = time.time() - self.updated if self.updated else None
            live = self.source in ("STREAM", "CAT") and age is not None and age < 3.0
            return {
                "bridge": "qnx-microgrid-shield", "version": BRIDGE_VERSION,
                "source": self.source if live else "OFFLINE", "live": live,
                "error": self.error, "updated_age_s": round(age, 3) if age is not None else None,
                "server_time": time.time(), "data": self.snapshot if live else None,
                "injector": injector, "controls": json.loads(json.dumps(self.controls)),
            }


# --------------------------------------------------------------------------
# SSH helpers
# --------------------------------------------------------------------------
class Ssh:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.exe = shutil.which("ssh")

    def cmd(self, remote: str) -> list[str]:
        a = self.args
        c = [self.exe, "-p", str(a.port),
             "-o", "BatchMode=yes",                 # never hang on a password prompt
             "-o", "ConnectTimeout=5",
             "-o", "ServerAliveInterval=5",
             "-o", "ServerAliveCountMax=2",
             "-o", "StrictHostKeyChecking=no",      # local throw-away VM only
             "-o", f"UserKnownHostsFile={NULLDEV}",
             "-o", "LogLevel=ERROR"]
        if a.ssh_macs:
            c += ["-o", f"MACs={a.ssh_macs}"]
        if a.ssh_ciphers:
            c += ["-o", f"Ciphers={a.ssh_ciphers}"]
        if a.key:
            c += ["-i", a.key]
        c += [f"{a.user}@{a.host}", remote]
        return c


# --------------------------------------------------------------------------
# Telemetry (stream -> cat fallback)
# --------------------------------------------------------------------------
class Telemetry:
    def __init__(self, args, hub: Hub, ssh: Ssh) -> None:
        self.args, self.hub, self.ssh = args, hub, ssh
        self.proc: subprocess.Popen | None = None
        self._stop = threading.Event()

    def _stream_once(self) -> bool:
        remote = f"{self.args.remote_dir}/grid_resmgr -w {self.args.interval_ms}"
        got = False
        try:
            self.proc = subprocess.Popen(self.ssh.cmd(remote), stdin=subprocess.DEVNULL,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                         text=True, bufsize=1, creationflags=CREATE_NO_WINDOW)
        except OSError as exc:
            self.hub.set_error(f"ssh launch failed: {exc}")
            return False
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            if self._stop.is_set():
                break
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                snap = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "error" in snap and "pcc_breaker" not in snap:
                self.hub.set_error("target: " + str(snap["error"])[:200])
                continue
            if not got:
                log(f"LIVE telemetry stream from {self.args.user}@{self.args.host}:{self.args.port}")
            got = True
            self.hub.publish(snap, "STREAM")
        self.hub.mark_offline()
        err = ""
        try:
            self.proc.wait(timeout=2)
            err = self.proc.stderr.read().strip() if self.proc.stderr else ""
        except subprocess.TimeoutExpired:
            self.proc.kill()
        if err:
            self.hub.set_error(err.splitlines()[-1][:300])
        return got

    def _cat_once(self) -> bool:
        try:
            res = subprocess.run(self.ssh.cmd("cat /dev/microgrid"), stdin=subprocess.DEVNULL,
                                 capture_output=True, text=True, timeout=8,
                                 creationflags=CREATE_NO_WINDOW)
        except (OSError, subprocess.TimeoutExpired) as exc:
            self.hub.set_error(f"ssh cat failed: {exc}")
            return False
        if res.returncode != 0:
            self.hub.set_error((res.stderr.strip() or f"ssh exit {res.returncode}")[:300])
            return False
        try:
            snap = json.loads(res.stdout.strip().splitlines()[-1])
        except (json.JSONDecodeError, IndexError):
            self.hub.set_error("unparseable /dev/microgrid output")
            return False
        self.hub.publish(snap, "CAT")
        return True

    def run(self) -> None:
        if not self.ssh.exe:
            self.hub.set_error("OpenSSH client (ssh.exe) not found - enable the Windows OpenSSH Client feature")
            log("ssh not found on PATH: live mode unavailable (the browser simulator still works)")
            return
        mode, failures = self.args.mode, 0
        while not self._stop.is_set():
            if mode == "stream" or (mode == "auto" and failures < 2):
                if self._stream_once():
                    failures = 0
                    self._stop.wait(1.0)
                else:
                    failures += 1
                    self._stop.wait(2.0)
                continue
            if self._cat_once():
                self._stop.wait(max(0.2, self.args.interval_ms / 1000.0))
            else:
                self.hub.mark_offline()
                self._stop.wait(5.0)
                if mode == "auto":
                    failures = 0

    def stop(self) -> None:
        self._stop.set()
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()


# --------------------------------------------------------------------------
# Injector: dashboard-owned `fault_sim --remote` on the target
# --------------------------------------------------------------------------
class Injector:
    def __init__(self, args, hub: Hub, ssh: Ssh) -> None:
        self.args, self.hub, self.ssh = args, hub, ssh
        self.proc: subprocess.Popen | None = None
        self.replies: "queue.Queue[dict]" = queue.Queue()
        self.cmd_lock = threading.Lock()
        self.state = "off" if args.injector == "off" else "idle"
        self.error = ""
        self.last: dict | None = None
        self.stderr_tail: deque = deque(maxlen=50)

    def status(self) -> dict:
        return {"mode": self.args.injector, "state": self.state, "error": self.error, "last": self.last}

    def _reader(self, proc: subprocess.Popen) -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            self.replies.put(msg)
        code = proc.wait()
        time.sleep(0.1)                         # let the stderr drain finish
        if self.proc is proc:
            self.state = "stopped"
            tail = [ln for ln in self.stderr_tail if ln.strip()]
            self.error = (tail[-1] if tail else f"fault_sim exited ({code})")[:300]
            log(f"injector stopped: {self.error}")

    def _drain_stderr(self, proc: subprocess.Popen) -> None:
        """fault_sim --remote prints human-readable notes on stderr: keep the
        pipe drained so the target never blocks on a full buffer."""
        assert proc.stderr is not None
        for line in proc.stderr:
            line = line.rstrip()
            if line:
                self.stderr_tail.append(line)
                if self.args.verbose:
                    log("target: " + line)

    def _wait_for(self, cmd: str, timeout: float) -> dict | None:
        end = time.time() + timeout
        while time.time() < end:
            try:
                msg = self.replies.get(timeout=max(0.05, end - time.time()))
            except queue.Empty:
                break
            if msg.get("cmd") == cmd:
                return msg
        return None

    def ensure(self) -> bool:
        if self.args.injector == "off":
            self.error = "injector disabled (--injector off)"
            return False
        if self.proc and self.proc.poll() is None and self.state == "running":
            return True
        if not self.ssh.exe:
            self.error = "ssh not found"
            return False
        self.state, self.error = "starting", ""
        self.replies = queue.Queue()
        remote = f"{self.args.remote_dir}/fault_sim --remote --rate {self.args.rate}"
        try:
            self.proc = subprocess.Popen(self.ssh.cmd(remote), stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                         text=True, bufsize=1, creationflags=CREATE_NO_WINDOW)
        except OSError as exc:
            self.state, self.error = "error", f"ssh launch failed: {exc}"
            return False
        threading.Thread(target=self._reader, args=(self.proc,), daemon=True).start()
        threading.Thread(target=self._drain_stderr, args=(self.proc,), daemon=True).start()
        hello = self._wait_for("hello", 10.0)
        if not hello or not hello.get("ok"):
            self.state = "error"
            self.error = (hello or {}).get("error") or self.error or "no hello from fault_sim --remote"
            self.stop()
            return False
        self.state = "running"
        log(f"injector running on target ({self.args.remote_dir}/fault_sim --remote)")
        c = self.hub.controls
        self._send_raw(f"pv {c['pv_pct']:.1f}", "pv")
        return True

    def _send_raw(self, line: str, cmd: str, timeout: float = 3.0) -> dict:
        assert self.proc is not None and self.proc.stdin is not None
        try:
            self.proc.stdin.write(line + "\n")
            self.proc.stdin.flush()
        except (OSError, ValueError) as exc:
            self.state, self.error = "error", f"injector pipe closed: {exc}"
            return {"ok": False, "error": self.error}
        reply = self._wait_for(cmd, timeout) or {"ok": False, "error": f"timeout waiting for '{cmd}'"}
        self.last = reply
        return reply

    def send(self, line: str, cmd: str) -> dict:
        with self.cmd_lock:
            if not self.ensure():
                return {"ok": False, "error": self.error}
            return self._send_raw(line, cmd)

    def stop(self) -> None:
        p = self.proc
        if p and p.poll() is None:
            try:
                if p.stdin:
                    p.stdin.write("quit\n")
                    p.stdin.flush()
                p.wait(timeout=2)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                p.terminate()
        if self.state != "error":
            self.state = "stopped"


def translate_control(body: dict) -> tuple[str, str, dict]:
    """Validate a control request -> (protocol line, reply cmd, controls update)."""
    action = str(body.get("action", ""))

    def num(key: str, lo: float, hi: float) -> float:
        try:
            x = float(body[key])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"'{key}' must be a number")
        if not (lo <= x <= hi):
            raise ValueError(f"'{key}' out of range {lo}..{hi}")
        return x

    if action == "scenario":
        val = body.get("value")
        sid = SCENARIOS.get(val) if isinstance(val, str) else val
        if not isinstance(sid, int) or not 1 <= sid <= 6:
            raise ValueError("scenario must be 1..6 or one of " + ", ".join(SCENARIOS))
        return f"scenario {sid}", "scenario", {"scenario": sid}
    if action == "custom":
        f, v, r = num("f", 47.5, 51.5), num("v", 160.0, 260.0), num("rocof", -4.0, 4.0)
        return (f"custom {f:.3f} {v:.2f} {r:.3f}", "custom",
                {"scenario": 6, "custom": {"f": f, "v": v, "rocof": r}})
    if action == "pv":
        p = num("value", 0.0, 100.0)
        return f"pv {p:.1f}", "pv", {"pv_pct": p}
    if action == "hogs":
        on = bool(body.get("on"))
        return f"hogs {'on' if on else 'off'}", "hogs", {"hogs": on}
    if action == "sync_reclose":
        return "reclose", "reclose", {}
    if action == "unsafe_reclose":
        return "unsafe", "unsafe", {}
    if action == "manual_open":
        return "open", "open", {}
    if action == "status":
        return "status", "status", {}
    raise ValueError("unknown action")


# --------------------------------------------------------------------------
# Execution proof: a fixed, read-only command set run on the target
# --------------------------------------------------------------------------
PROOF_SCRIPT = (
    "echo '##uname'; uname -a; "
    "echo '##relay'; pidin -p protection_relay 2>&1; "
    "echo '##resmgr'; pidin -p grid_resmgr 2>&1; "
    "echo '##paths'; ls -l /dev/microgrid /dev/name/local 2>&1; "
    "echo '##cpu'; pidin info 2>&1 | head -n 8; "
    "echo '##state'; head -c 600 /dev/microgrid 2>&1; echo"
)


class Proof:
    """Runs PROOF_SCRIPT over SSH (at most every 15 s) and splits it into sections."""

    def __init__(self, ssh: Ssh) -> None:
        self.ssh = ssh
        self.lock = threading.Lock()
        self.cached: dict | None = None
        self.at = 0.0

    def get(self) -> dict:
        with self.lock:
            if self.cached and time.time() - self.at < 15:
                return self.cached
            if not self.ssh.exe:
                return {"ok": False, "error": "ssh client not found on this PC"}
            try:
                out = subprocess.run(self.ssh.cmd(PROOF_SCRIPT), capture_output=True, text=True,
                                     timeout=12, creationflags=CREATE_NO_WINDOW)
            except subprocess.TimeoutExpired:
                return {"ok": False, "error": "target did not answer within 12 s"}
            sections: dict[str, str] = {}
            key = None
            for line in out.stdout.splitlines():
                if line.startswith("##"):
                    key = line[2:].strip()
                    sections[key] = ""
                elif key:
                    sections[key] += line + "\n"
            if not sections:
                return {"ok": False, "error": (out.stderr or "no output").strip()[:300]}
            self.cached = {"ok": True, "captured_at": time.time(), "sections": sections}
            self.at = time.time()
            return self.cached


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------
def host_only(value: str) -> str:
    v = value.strip().lower()
    if v.startswith("["):
        return v[1:v.find("]")]
    return v.rsplit(":", 1)[0] if v.count(":") == 1 else v


def make_handler(args, hub: Hub, injector: Injector, static_dir: Path, proof: "Proof | None" = None):
    allowed_origins = {o.rstrip("/") for o in args.allow_origin}
    allowed_hosts = LOOPBACK_NAMES | {h.lower() for h in args.allow_host} | {args.bind.lower()}

    class Handler(BaseHTTPRequestHandler):
        server_version = "MicrogridBridge/2"
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *a):          # keep the console readable
            pass

        # ---- security helpers ------------------------------------------
        def _host_ok(self) -> bool:
            host = host_only(self.headers.get("Host", ""))
            return "*" in allowed_hosts or host in allowed_hosts

        def _is_loopback_host(self) -> bool:
            return host_only(self.headers.get("Host", "")) in LOOPBACK_NAMES

        def _origin(self) -> str | None:
            return self.headers.get("Origin")

        def _same_origin(self) -> bool:
            o = self._origin()
            if not o:
                return True
            return host_only(urlsplit(o).netloc) == host_only(self.headers.get("Host", "")) \
                and urlsplit(o).port == urlsplit("//" + self.headers.get("Host", "")).port

        def _cors_ok(self) -> bool:
            o = self._origin()
            return o is None or self._same_origin() or o.rstrip("/") in allowed_origins

        def _token_ok(self) -> bool:
            supplied = self.headers.get("X-Bridge-Token", "")
            return bool(supplied) and hmac.compare_digest(supplied, args.token)

        def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            o = self._origin()
            if o and not self._same_origin() and o.rstrip("/") in allowed_origins:
                self.send_header("Access-Control-Allow-Origin", o)
                self.send_header("Vary", "Origin")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _json(self, obj, code: int = 200) -> None:
            self._send(code, json.dumps(obj).encode("utf-8"), "application/json",
                       {"Cache-Control": "no-store"})

        # ---- verbs -------------------------------------------------------
        def do_OPTIONS(self):
            if not self._host_ok() or not self._cors_ok():
                self._send(HTTPStatus.FORBIDDEN, b"", "text/plain")
                return
            extra = {"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                     "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Token",
                     "Access-Control-Max-Age": "600"}
            if self.headers.get("Access-Control-Request-Private-Network") == "true":
                extra["Access-Control-Allow-Private-Network"] = "true"
            self._send(HTTPStatus.NO_CONTENT, b"", "text/plain", extra)

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            if not self._host_ok():
                self._send(HTTPStatus.FORBIDDEN, b"host not allowed", "text/plain")
                return
            path = urlsplit(self.path).path
            if path in ("/api/telemetry", "/api/state"):
                self._json(hub.view(injector.status()))
            elif path == "/api/health":
                v = hub.view(injector.status())
                self._json({"ok": True, "bridge": "qnx-microgrid-shield", "version": BRIDGE_VERSION,
                            "live": v["live"], "injector": v["injector"]["state"]})
            elif path == "/api/proof":
                # system details: same-origin localhost UI, or an allowed origin with the token
                if not self._cors_ok() or not ((self._is_loopback_host() and self._same_origin()) or self._token_ok()):
                    self._json({"ok": False, "error": "bridge token required (X-Bridge-Token)"}, 401)
                elif proof is None:
                    self._json({"ok": False, "error": "proof endpoint disabled"}, 404)
                else:
                    self._json(proof.get())
            elif path.startswith("/api/"):
                self._json({"ok": False, "error": "not found"}, 404)
            else:
                self._static(path)

        def _read_body(self) -> bytes:
            """Always consume the request body so keep-alive connections stay in sync."""
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if length > 4096:
                self.close_connection = True
                return b""
            return self.rfile.read(length) if length > 0 else b""

        def do_POST(self):
            raw = self._read_body()
            if not self._host_ok():
                self._json({"ok": False, "error": "host not allowed"}, 403)
                return
            if urlsplit(self.path).path != "/api/control":
                self._json({"ok": False, "error": "not found"}, 404)
                return
            # CSRF / remote-control guard
            if not self._cors_ok():
                self._json({"ok": False, "error": "origin not allowed"}, 403)
                return
            local_ui = self._is_loopback_host() and self._same_origin()
            if not local_ui and not self._token_ok():
                self._json({"ok": False, "error": "bridge token required (X-Bridge-Token)"}, 401)
                return
            if "application/json" not in self.headers.get("Content-Type", ""):
                self._json({"ok": False, "error": "Content-Type must be application/json"}, 415)
                return
            try:
                body = json.loads(raw or b"{}")
                if not isinstance(body, dict):
                    raise ValueError("body must be a JSON object")
                line, cmd, update = translate_control(body)
            except (ValueError, json.JSONDecodeError) as exc:
                self._json({"ok": False, "error": str(exc)}, 400)
                return
            if not hub.view(injector.status())["live"]:
                self._json({"ok": False, "error": "QNX target offline - use the browser simulator"}, 409)
                return
            reply = injector.send(line, cmd)
            if reply.get("ok") and update:
                hub.update_controls(**update)
            self._json({"ok": bool(reply.get("ok")), "sent": line, "reply": reply,
                        "injector": injector.status()}, 200 if reply.get("ok") else 502)

        # ---- static files from ../public --------------------------------
        def _static(self, path: str) -> None:
            rel = path.lstrip("/") or "index.html"
            target = (static_dir / rel).resolve()
            try:
                target.relative_to(static_dir)
            except ValueError:
                self._send(HTTPStatus.FORBIDDEN, b"forbidden", "text/plain")
                return
            if target.is_dir():
                target = target / "index.html"
            if not target.is_file() and target.suffix == "" and target.with_suffix(".html").is_file():
                target = target.with_suffix(".html")          # clean URLs, same as Vercel (/classic)
            if not target.is_file():
                self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
                return
            ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            self._send(200, target.read_bytes(), ctype, {"Cache-Control": "no-cache"})

    return Handler


def is_loopback(addr: str) -> bool:
    try:
        return ipaddress.ip_address(addr).is_loopback
    except ValueError:
        return addr.lower() == "localhost"


def main() -> int:
    default_key = Path.home() / ".ssh" / "qnx_vm"
    p = argparse.ArgumentParser(description="qnx-microgrid-shield live bridge + SCADA control center")
    p.add_argument("--host", default="localhost", help="QNX target host (default localhost)")
    p.add_argument("--port", type=int, default=2222, help="SSH port (default 2222, QEMU hostfwd)")
    p.add_argument("--user", default="root")
    p.add_argument("--key", default=str(default_key) if default_key.exists() else "",
                   help="SSH private key (default ~/.ssh/qnx_vm if present)")
    p.add_argument("--ssh-macs", default="hmac-sha2-256", help="-o MACs=... ('' to disable)")
    p.add_argument("--ssh-ciphers", default="aes256-ctr", help="-o Ciphers=... ('' to disable)")
    p.add_argument("--remote-dir", default="mg", help="directory holding the binaries on the target")
    p.add_argument("--mode", choices=["auto", "stream", "cat"], default="auto")
    p.add_argument("--interval-ms", type=int, default=250, help="live refresh period (20..5000)")
    p.add_argument("--injector", choices=["lazy", "start", "off"], default="lazy",
                   help="lazy: start fault_sim --remote on the first control (default)")
    p.add_argument("--rate", type=int, default=1000, help="injector telemetry rate in Hz")
    p.add_argument("--bind", default="127.0.0.1")
    p.add_argument("--http-port", type=int, default=8080)
    p.add_argument("--static-dir", default=str(DEFAULT_STATIC))
    p.add_argument("--allow-origin", action="append", default=[],
                   help="extra origin allowed to call the API, e.g. https://my-app.vercel.app")
    p.add_argument("--allow-host", action="append", default=[],
                   help="extra Host header accepted, e.g. your tunnel hostname")
    p.add_argument("-v", "--verbose", action="store_true", help="echo target-side injector messages")
    p.add_argument("--open", action="store_true", help="open the digital twin in the default browser")
    p.add_argument("--token", default="", help="bridge token for remote controls (default: random)")
    args = p.parse_args()
    args.interval_ms = min(5000, max(20, args.interval_ms))
    args.token = args.token or secrets.token_urlsafe(18)

    static_dir = Path(args.static_dir).resolve()
    if not (static_dir / "index.html").is_file():
        log(f"warning: {static_dir / 'index.html'} not found")

    hub = Hub()
    ssh = Ssh(args)
    telemetry = Telemetry(args, hub, ssh)
    injector = Injector(args, hub, ssh)
    threading.Thread(target=telemetry.run, name="telemetry", daemon=True).start()
    if args.injector == "start":
        threading.Thread(target=lambda: injector.send("status", "status"), daemon=True).start()

    srv = ThreadingHTTPServer((args.bind, args.http_port), make_handler(args, hub, injector, static_dir, Proof(ssh)))
    srv.daemon_threads = True
    log(f"3D digital twin on http://{'127.0.0.1' if args.bind == '0.0.0.0' else args.bind}:{args.http_port}/")
    log(f"target {args.user}@{args.host}:{args.port}  key={args.key or '(ssh default)'}  "
        f"MACs={args.ssh_macs or 'default'}  Ciphers={args.ssh_ciphers or 'default'}")
    if args.allow_origin or args.allow_host or not is_loopback(args.bind):
        log(f"remote access enabled: origins={args.allow_origin or '-'} hosts={args.allow_host or '-'}")
        log(f"bridge token (paste into the dashboard's bridge settings): {args.token}")
    if args.open:
        import webbrowser
        url = f"http://{'127.0.0.1' if args.bind in ('0.0.0.0', '::') else args.bind}:{args.http_port}/"
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        log("shutting down")
    finally:
        telemetry.stop()
        injector.stop()
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
