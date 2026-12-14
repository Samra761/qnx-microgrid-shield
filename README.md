# Gridsentinel

![Gridsentinel 3D digital twin](docs/img/hero.png)

*Gridsentinel 3D digital twin in browser-simulator mode. Latency figures in this screenshot are modelled, not measured. Measured QNX results are in the Measured results table below.*

[![Live demo](https://img.shields.io/badge/live%20demo-vercel-000?logo=vercel)](https://qnx-microgrid-shield.vercel.app)
[![QNX OS 8.0](https://img.shields.io/badge/QNX%20OS-8.0%20x86__64-2b6cb0)](https://www.qnx.com/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**A QNX OS 8.0 protection relay for microgrid islanding and load shedding, built around a sub-millisecond median trip decision time (measured in QEMU), with a 3D WebGL digital twin and a real-time SCADA-style control center.**

**[▶ Live digital twin](https://qnx-microgrid-shield.vercel.app)** · **[Watch the 3-Minute Demo Video](https://youtu.be/YOUR_VIDEO_ID)** · **[Codelab: build it step by step](CODELAB.md)**

When the utility grid collapses, a hospital microgrid has to disconnect from it ("island"), drop non-critical load and keep life-support circuits running on local solar and batteries. Gridsentinel implements that protection relay on QNX SDP 8.0 with QNX-native building blocks: a POSIX resource manager, synchronous message passing, `SCHED_FIFO` scheduling and `ClockCycles()` timing. It measures its own sample-to-trip latency with `ClockCycles()` while four CPU-hog threads saturate the core.

**What the latency number covers.** The relay receives frequency, voltage and RoCoF already computed and compares them with thresholds, so the figure is the trip decision latency: from a telemetry sample arriving to the breaker command. It does not include the time a real relay needs to measure frequency and RoCoF (filtering, zero-crossing or PLL windows) and it does not include breaker mechanical time. In the measured QEMU runs (the accelerator was not recorded) the median trip took under 1 ms, while single frames were much slower, up to about 29.9 ms in the contention benchmark. See the measured results section for the numbers and their limits. This is a hackathon prototype and not an IEEE 1547 implementation.

> **QNX Global Hackathon 2026.** Primary category: **Robotics & Medical** (timing- and safety-critical real-time systems). Bonus tracks: **Best Use of QNX-Specific Technologies** and **Best Codelab / Tutorial** ([`CODELAB.md`](CODELAB.md)).

---

## What it does

| Event | Relay response |
|---|---|
| Healthy grid: 50.00 Hz / 230 V | PCC breaker **CLOSED**, all loads energized |
| Cloud-cover solar sag: 49.55 Hz / 216 V | **ALARM** (warning band). The breakers don't move, and the BESS gives frequency-watt support. |
| Utility blackout: 48.40 Hz / 182 V / −2.40 Hz/s | **Instantaneous TRIP**: PCC → `OPEN_ISLANDED`, EV chargers → `SHED`, hospital → `ENERGIZED`. The trip latency is logged in µs. |
| Over-frequency surge: 50.90 Hz | **OF1** picks up and trips after its 2.0 s definite-time clearing |
| Voltage swell: 258 V (1.12 pu) | **OV1** picks up and trips after 2.0 s |
| Unsafe re-close attempt | **SYNC LOCKOUT** if Δθ ≥ 5°, Δf ≥ 0.05 Hz, ΔV ≥ 3 V or the utility is unstable |
| Sync-check & re-close | The **synchronizer** steers the grid-forming island until Δθ < 2°, then the PCC closes |
| Telemetry stops for > 100 ms | The watchdog raises `COMMS_LOSS`. The breaker state is held. |

### Protection elements (IEEE 1547-2018-style, adapted to 50 Hz / 230 V)

| Element | Pickup | Clearing |
|---|---|---|
| UF fast / UV fast / RoCoF | f < 49.20 Hz · V < 205 V · \|df/dt\| > 1.50 Hz/s | instantaneous |
| UF1 | f < 49.50 Hz | 2.00 s |
| OF1 / OF2 | f > 50.50 Hz / f > 51.20 Hz | 2.00 s / 0.16 s |
| OV1 / OV2 | V > 253 V (1.10 pu) / V > 276 V (1.20 pu) | 2.00 s / 0.16 s |
| Alarm band | 49.80–50.20 Hz, 218–245 V, \|RoCoF\| > 0.50 Hz/s | no trip |

The clearing times are shortened for demonstration. These are **not** certified settings.

### Dual-bus islanding physics

The relay keeps the two sides of the PCC breaker apart:

* **Utility side:** `frequency_hz`, `voltage_v`, `rocof_hz_s`, which is what the protection stages evaluate.
* **400 V microgrid bus:** `bus_f_hz`, `bus_v_v`, `bus_rocof_hz_s`.

While the PCC is closed, both sides read the same. When the PCC opens, PV + BESS switch to grid-forming (V/f) mode. They start from the faulted bus state and pull it back to **230.0 V / 50.00 Hz** with a damped second-order response (ωn = 110 rad/s, ζ = 0.75), which settles in about **50 ms**. The utility side stays faulted. The same model runs in `protection_relay.c` and in the browser simulator. The bus RoCoF uses the former `reserved` word, so `grid_state_t` keeps its 320-byte ABI.

## Architecture

```
 Browser (Vercel or localhost)            Windows 11 host                 QNX OS 8.0 (QEMU x86_64)
 ─────────────────────────────            ───────────────                 ──────────────────────────────────────────────
 public/ control center                   dashboard/server.py             fault_sim --remote (FIFO 10, 1 kHz)  CPU hogs x4
   ├─ LIVE: /api/telemetry ──HTTP──►        ├─ ssh: grid_resmgr -w 250 ──►   │ MsgSend(grid_telemetry_msg_t)    (SCHED_OTHER)
   │        /api/control  ──HTTP──►         ├─ ssh: fault_sim --remote ──►   ▼
   │                                        │  (-o MACs=hmac-sha2-256        protection_relay (SCHED_FIFO 30, mlockall)
   │                                        │   -o Ciphers=aes256-ctr)         name_attach() on _NTO_CHF_FIXED_PRIORITY
   │                                        └─ serves public/                  MsgReceive ─► stages ─► actuate ─► MsgReply
   └─ SIM : 1 kHz relay model in the tab                                       synchronizer · TimerTimeout() watchdog
            (same JSON schema, same logic)                                     │ write(grid_state_t)
                                                                               ▼
                                                                    grid_resmgr ── /dev/microgrid (extended OCB)
                                                                      cat /dev/microgrid → JSON (v2) + 2 s history
```

### QNX-specific techniques

| Technique | Where | Why it matters |
|---|---|---|
| **Resource manager** (`resmgr_attach`, `dispatch_*`, `iofunc_*`) | `grid_resmgr.c` | Telemetry becomes a file. `cat`, any POSIX program and the dashboard can read it with no client library. |
| **Extended OCB** (`IOFUNC_OCB_T`, `ocb_calloc`) | `grid_resmgr.c` | Each `open()` freezes one consistent JSON snapshot, so readers never see a torn record. |
| **Per-CPU load from procnto idle threads** (`devctl(DCMD_PROC_TIDSTATUS)`) | `grid_resmgr.c` | Real core utilization for the stress-test bars. |
| **Synchronous message passing** (`name_attach`, `MsgReceive`, `MsgSend`, `MsgReply`) | relay ⇄ injector | Single-copy request/reply with no queues to overflow. The sender is unblocked as soon as the decision is made. |
| **`_NTO_CHF_FIXED_PRIORITY`** channel | `protection_relay.c` | Turns off priority inheritance for the relay's channel, so a priority-10 sender can't pull the relay down from 30. |
| **Priority inheritance** (default) | `/dev/microgrid` | The relay's `write()` runs inside `grid_resmgr` at priority 30. A shell `cat` runs there at priority 10. |
| **`SCHED_FIFO` + `mlockall`** | relay, injector | No time slicing and no page faults in the trip path. |
| **`ClockCycles()` + `SYSPAGE_ENTRY(qtime)->cycles_per_sec`** | relay, injector | Cycle-accurate sample-to-breaker timing and the definite-time stage timers. |
| **`TimerTimeout()`** on `MsgReceive` | relay | Kernel-enforced watchdog for telemetry loss, with no extra timer thread. |
| **`ThreadCtl(_NTO_TCTL_RUNMASK)`** | `-c` / `--cpu` | Pins the relay, the injector and the hogs to one core for the worst-case contention test. |
| **Pulses** (`_PULSE_CODE_DISCONNECT`) | relay | Cleans up after injector clients that disconnect. |

## Repository layout

```
qnx-microgrid-shield/
├── public/                      ← deployed by Vercel as-is (no build step)
│   ├── index.html               3D digital twin + glass HUD (Three.js r170 via jsDelivr import map)
│   ├── styles.css               HUD theme (Inter + JetBrains Mono, backdrop-filter glass)
│   ├── app.js                   HUD wiring: data source, controls, events, inspector, guided demo
│   ├── twin/
│   │   ├── scene.js             renderer, bloom + outline post-processing, picking, cameras, VFX, state moods
│   │   ├── models.js            procedural pylon, transformer, VCB, busbar, hospital, EV bay, PV + BESS
│   │   ├── flow.js              AC travelling-wave energy tubes + packets (speed ∝ kW × f/50, signed)
│   │   └── shaders.js           GLSL sky dome, cyber-grid floor + shockwave, dust, energy tubes, light cones, motes
│   ├── classic.html             2D analytical console (single-line diagram, histogram, trip curves)
│   ├── favicon.svg
│   └── assets/
│       ├── css/app.css          classic console theme
│       └── js/                  shared modules: sim.js (1 kHz relay model), bridge.js, charts.js,
│                                sync.js, events.js, comtrade.js, powerflow.js, config.js, util.js,
│                                demo.js (guided demo), synchrohud.js, audio.js (Web Audio),
│                                sld.js + main.js (classic console only)
├── dashboard/server.py          local live bridge: serves public/, /api/telemetry, /api/control
├── src/                         QNX C sources (protocol v2)
│   └── microgrid.h  grid_resmgr.c  protection_relay.c  fault_sim.c
├── Makefile                     qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra → bin/
├── scripts/                     vm_build.bat, vm_run.bat, deploy.bat, qnx_ssh.bat, run_demo.sh
├── vercel.json  .vercelignore   static deploy of public/ with CSP + security headers
├── docs/                        digital-twin.png, control-center.png
└── CODELAB.md  README.md  LICENSE
```

## Quick start: QNX target (Windows 11, `cmd.exe`)

Prerequisites: QNX SDP 8.0 at `E:\qnx800` with *QNX Image Builder* (`mkqnximage`), [QEMU for Windows](https://qemu.weilnetz.de/w64/), the Windows OpenSSH client and Python 3.9+.

**Window 1: generate and boot the QNX 8.0 x86_64 QEMU target (keep it open)**

```bat
E:\qnx800\qnxsdp-env.bat
cd /d E:\qnx-microgrid-shield
scripts\vm_build.bat
scripts\vm_run.bat
```

**Window 2: build and deploy the three binaries**

```bat
E:\qnx800\qnxsdp-env.bat
cd /d E:\qnx-microgrid-shield
make
make deploy SSH_KEY=%USERPROFILE%\.ssh\qnx_vm
```

All SSH and SCP calls (the Makefile, the `.bat` scripts and `server.py`) pin `-o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr`. To override that, use `make deploy SSH_COMPAT=`, `set QNX_SSH_COMPAT=...` or `server.py --ssh-macs "" --ssh-ciphers ""`.

### On the target

Open two SSH sessions with `scripts\qnx_ssh.bat` and start one service in each.

**SSH session 1: mount `/dev/microgrid`**

```sh
cd mg
./grid_resmgr -v
```

**SSH session 2: start the `SCHED_FIFO 30` relay (it prints every trip)**

```sh
cd mg
./protection_relay
```

Then either drive the relay by hand from a third session (`cd mg` then `./fault_sim`, with menu keys `1`–`9` and `o`), or let the control center drive it (next section). `./run_demo.sh` starts both services in the background and the injector in the foreground in one step.

## 3D digital twin

`/` opens the **3D WebGL digital twin**: a full-viewport Three.js substation behind a floating glass HUD. It runs the same way live against the QEMU target and as a browser simulation on Vercel.

**Scene**
* **Procedural substation.** A lattice pylon with insulator strings and catenary conductors, and a 132 kV / 400 V transformer with cooling fins and porcelain bushings. The PCC vacuum circuit breaker has animated contacts and a relay cabinet whose screen shows live data. There is an overhead 3-phase busbar on gantries, and a glass hospital tower with a helipad and a heartbeat life-safety beacon. The EV bay has a canopy, 4 chargers and parked cars. The PV rows dim with irradiance, and the BESS containers show state-of-charge LED bars.
* **PBR materials.** Brushed and clear-coated `MeshPhysicalMaterial`s (switchgear, transformer fins, hospital curtain wall, PV glass) get `RoomEnvironment` / `PMREMGenerator` reflections with per-material strength. `UnrealBloomPass` makes only HDR-emissive parts glow.
* **AC travelling-wave energy tubes.** A custom shader runs along conductors, conduits and the busbar. Crest speed follows |kW| × f/50, and crests run backwards for reverse power flow from PV + BESS. Each tube breathes with voltage and glows with load.
* **Mood follows the grid state.** NORMAL is cyan and emerald, and ALARM is amber. TRIP turns the scene crimson: a 150 ms plasma arc between the parting vacuum-interrupter contacts, a damped camera micro-shake and an expanding shockwave across the deck. While ISLANDED, violet-to-cyan grid-forming waves spread from the PV + BESS inverter. Volumetric light cones sit over the helipad, the PCC and the BESS, with rising energy motes above live equipment.

**Three experiences** (switcher at the top of the page)
* **Story Scroll** (default). The page opens on a hero shot with two calls to action. Scrolling (wheel, trackpad, touch or ↑/↓) drives the camera along a Catmull-Rom rail through five chapters with damped, Lenis-style easing and kinetic captions:
  1. **The real-time problem.** A close-up of the 132 kV tower and transformer, with a log-scale bar comparing a time-sharing scheduler's 4 ms slice wait (what-if model) with the relay's live SCHED_FIFO 30 p99.9.
  2. **Microkernel architecture.** A dive into the PCC switchgear, which turns into an x-ray hologram. A live diagram follows `fault_sim` → `MsgSend()` → `/dev/name/local/microgrid_relay` → `protection_relay` → `/dev/microgrid`, with latency metrics. The CPU hogs switch on for this chapter.
  3. **Grid-forming islanding.** A sweep over the PV + BESS yard and the hospital while the utility blacks out, with utility vs. 400 V bus readouts side by side.
  4. **Interactive sandbox.** Scrolling past the end slides in the full SCADA HUD.

  Chapter scenarios only run in the browser simulator. Scrolling never sends commands to a live target.
* **3D Free-Roam & Zoom.** The full HUD, with OrbitControls on the same mouse wheel (zoom from the breaker contacts out to an aerial view) and no conflict with the story scroll.
* **▶ 30s Auto-Demo.** The autonomous judge demo (below).

Deep links: `/#demo` starts the demo, and `/#sandbox` opens free-roam.

**Interaction**
* **Free-roam camera.** Drag to orbit, right-drag to pan, scroll or pinch to zoom, with damping. Five fly-to presets (*Overview, PCC Breaker, Hospital Load, PV + BESS, Cinematic Orbit*) ease the camera between viewpoints. The projection centre shifts into whatever screen area the HUD panels leave free.
* **Click-to-inspect.** Hover any 3D asset or its floating tag to outline it. Clicking flies the camera to the asset and opens a **node inspector** with kW / kVAR / PF / THD tiles, live V, f and breaker state, and the `/dev/microgrid` keys behind them. It also has direct controls: manual PCC trip, sync-check close, utility blackout / restore, EV shed override (simulator only) and irradiance presets.
* **ANSI 25 synchroscope.** While islanded, a floating synchroscope shows the 400 V bus phasor (reference) and the rotating utility phasor, with live Δθ, Δf and ΔV against the sync-check limits. *Sync-check re-close* slews the inverter phase into the close window and the PCC snaps shut.
* **Dual-trace oscillography.** Frequency, voltage and RoCoF strip charts plot the utility side (dashed crimson) under the 400 V bus (solid cyan) against the IEEE 1547 thresholds. Scroll to zoom and drag to pan. In the simulator you can drag a ● threshold to retune it.
* **Event log.** Filter by `ALARM`, `TRIP`, `LOAD_SHED`, `SYNC_LOCKOUT` or `RECLOSE`, and export CSV or a JSON report. Each TRIP has a **Waveform** button that opens a ±200 ms fault capture, exportable as IEEE C37.111-1999 ASCII COMTRADE (`.cfg` / `.dat`) or CSV.
* **Procedural soundscape (🔊 SFX, `M`).** Web Audio API, muted by default, with no audio files:
  * a transformer hum whose pitch follows the bus frequency;
  * a metallic vacuum-breaker clack with arc crackle on trip, and a close clunk;
  * a sonar-like alarm ping;
  * an ascending sync-lock chord and a lockout buzz.
* **Voiceover (🗣️ Voice, `V`).** Optional narration of the demo through the browser's `speechSynthesis`. It is generated live from telemetry, with no recordings.
* **QNX 8.0 Proof.** A modal with the process architecture and what the running relay reports. In live mode it adds output captured from the target through the bridge's read-only `/api/proof` endpoint: `uname -a`, `pidin` for the relay and the resource manager (the priority column shows `30f` = SCHED_FIFO 30), `ls -l /dev/microgrid /dev/name/local`, `pidin info` and the head of `/dev/microgrid`. In simulator mode it lists the commands instead of inventing output.

**▶ 30s Judge Demo (`G`): the autonomous walkthrough**

One click runs a scripted 30-second sequence against the active data source (browser simulator or live QNX target). A glowing **guided-demo** cursor glides to each real control and clicks it. The camera choreographs itself, a timeline banner shows live captions and telemetry chips, the trip plays in 0.3× slow motion for 0.8 s, and the optional voiceover narrates.

| Time | Stage | What happens |
|---|---|---|
| 0:00–0:05 | Nominal grid-tied | Low-angle orbit; energy flows utility → PCC → hospital and EV bay at 50.00 Hz / 230 V |
| 0:05–0:11 | Cloud-cover solar sag | The cursor clicks *Cloud-Cover Solar Sag*: clouds shade the PV array, 49.55 Hz, ALARM without a nuisance trip, BESS discharges |
| 0:11–0:17 | 100 % CPU contention | The cursor switches on 4 CPU-hog threads; the core bars saturate while per-frame latency holds |
| 0:17–0:24 | Utility blackout | The cursor clicks *Utility Blackout*: snap-zoom to the PCC, plasma arc, shockwave, EV bay shed, and the bus self-heals to 230 V / 50 Hz while the utility stays crimson |
| 0:24–0:30 | Lockout → phase-lock | *Unsafe* is refused with a SYNC LOCKOUT, the utility is restored, and *Sync-check re-close* phase-locks (Δθ → 0°) and re-closes the PCC |

All numbers in the captions (trip latency, Δθ at lockout, bus V/f) come from the running relay. In simulator mode they are labelled *modelled*.

**Keyboard:** `G` 30s demo · `V` voice · ↑/↓ chapters (story) · `1`–`5` scenarios · `H` CPU hogs · `R` sync-check re-close · `U` unsafe re-close · `O` open PCC · `C` cinematic orbit · `M` sound · `Esc` close or stop.

**Performance.** The pixel ratio is capped at 1.5. The shadow map is static and re-renders only while the breaker moves. The outline pass runs only while something is selected. If the frame rate stays below 26 fps, the twin lowers its pixel ratio, then turns off shadows, then the particle layers. If WebGL or the CDN is unavailable, the HUD keeps working and links to the classic console.

## Classic SCADA console

![Classic 2D SCADA console](docs/control-center.png)

*Browser simulator screenshot. All latency figures shown (including the 5.04 µs and ≤12 µs values) are modelled, not measured on QNX. Measured results are in the results section.*
*The classic console at `/classic`. It shows an animated single-line diagram with power-flow particles, per-element pickup timers, frequency and voltage trip curves with the live operating point, and a log-scale latency histogram against the 20 µs budget.*

Both pages share the same simulator, bridge, event log and COMTRADE export.

## Running it: live or simulated

### Local, live against the QEMU target

```bat
python dashboard\server.py --open
```

* The mode switch reads **LIVE QNX QEMU**. Telemetry streams from `/dev/microgrid` over one persistent SSH session.
* The first control you click starts `mg/fault_sim --remote` on the target over a second SSH session. Stop any `fault_sim` you started by hand first, so two injectors don't feed the relay at once.
* Useful flags: `--injector start` (start the injector immediately), `--injector off` (read-only), `--key`, `--port`, `--host`, `--interval-ms`, `-v`.

### On Vercel: browser simulator

Vercel can't SSH into a VM, so when no bridge answers, the deployed page runs a **1 kHz browser model of the relay**. It uses the same stages, latching, load shedding, dual-bus island model, synchronizer and lockouts. Its latency model compares the `SCHED_FIFO 30` relay with a what-if `SCHED_OTHER 10` relay that shares 4 ms round-robin time slices with the hogs. The page labels this mode **VERCEL 3D SIMULATOR**, and its latency figures are modelled, not measured.

### Connecting the Vercel page to your live VM

Run the bridge with the Vercel origin allowed:

```bat
python dashboard\server.py --allow-origin https://qnx-microgrid-shield.vercel.app
```

The bridge prints a **bridge token**. On the Vercel page, click the ⚙ next to the mode switch, enter the bridge URL and token, and click *Save & connect*.

* **Same PC:** use `http://127.0.0.1:8080`. Browsers allow HTTPS pages to call `localhost` but may ask permission to reach the local network; the bridge answers the Private-Network-Access preflight.
* **Tunnel:** for example `cloudflared tunnel --url http://127.0.0.1:8080`. Add the tunnel hostname with `--allow-host <name>.trycloudflare.com` and use the `https://` tunnel URL.

The bridge protects the controls in four ways:
* the Host header must be on the allow list, which blocks DNS rebinding;
* cross-origin requests must come from an allowed origin and carry the token;
* `/api/control` requires `Content-Type: application/json`, which forces a preflight;
* every value is validated before anything reaches the target.

## Deploy: GitHub and Vercel

```bat
cd /d E:\qnx-microgrid-shield
git add -A
git commit -m "Update docs and screenshots"
git push origin main
```

The repository [`Samra761/qnx-microgrid-shield`](https://github.com/Samra761/qnx-microgrid-shield) is connected to Vercel, so every push to `main` redeploys <https://qnx-microgrid-shield.vercel.app> automatically.

`vercel.json` sets *Framework: Other*, no install step and output directory `public`, with clean URLs (`/classic`) and a Content-Security-Policy. The policy allows:
* same-origin scripts;
* the pinned Three.js r170 from `cdn.jsdelivr.net`;
* the inline import map, by its SHA-256 hash;
* Google Fonts;
* bridge connections to `https:` or `localhost`.

**If you edit the import map in `public/index.html`, update the hash in `vercel.json`.** The browser console prints the expected hash when it blocks the map. `.vercelignore` keeps the QNX sources, scripts and binaries out of the upload.

## Demo walkthrough (about 3 minutes)

1. **Story.** Scroll through the four chapters from the hero shot, then click **▶ 30s Judge Demo** (or press `G`) and let the autonomous demo run.
2. **Inspect.** Click the **PCC 52 · VCB** tag. The camera flies in and the node inspector shows the breaker state, Δθ / Δf / ΔV, the last trip latency and the relay's scheduling policy.
3. **Interlock.** Press `3` to island the microgrid, then `U`. The re-close is refused with a red lockout flash, and the diagnostic lists Δθ, Δf and ΔV.
4. **Resynchronize.** Press `1`, then `R`. The synchroscope phasor sweeps to 12 o'clock and the PCC snaps shut with a sync-lock chime (turn sound on with `M`).
5. **Time-delayed trip.** Press `4`. OF1 picks up and trips after its 2.0 s definite-time clearing.
6. **Fault record.** In the event log, click **Waveform** on a TRIP row and export the COMTRADE files.
7. **Plain POSIX.** On the target, `cat /dev/microgrid` prints the same JSON the twin uses.

## Measured results

Measured on the QNX OS 8.0 x86_64 QEMU target with `ClockCycles()`. The figures depend on the host CPU and on whether QEMU runs with WHPX acceleration or TCG.

| Condition | Trip Latency (µs) | Decision Path (µs) | Per-Frame p99.9 / Max (µs) |
|---|---:|---:|---:|
| Idle, floating CPUs | 539.11 | 427.20 | ≤ 5000 / 4332.52 |
| 4 CPU hogs, floating CPUs | 761.18 | 621.65 | ≤ 2000 / 2573.72 |
| 4 CPU hogs, all pinned to CPU 0 (`-c 0`, `--cpu 0`) | 660.02 | 518.40 | ≤ 5000 / 9598.50 |

<!-- bench:meta -->_Captured 2026-12-13 14:32 Pakistan Standard Time with `scripts/run_benchmarks.py` · one blackout trip per run · per-frame figures from 680, 1420, 3340 samples · target: `QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64`_

### Scheduling comparison under CPU contention (QEMU, accelerator recorded as TCG, 20 interleaved runs each)

| Relay scheduling | Trip, median (µs) | Trip, worst of 20 (µs) | Decision path, median (µs) | Largest frame latency per run, median / worst (µs) | Frames per run |
|---|---:|---:|---:|---:|---:|
| SCHED_FIFO 30 | 703.67 | 1252.64 | 550.72 | 3633 / 29920 | about 2280 |
| SCHED_OTHER 10 | 835.24 | 77427.40 | 610.34 | 118910 / 139278 | about 215 |

- Four SCHED_OTHER busy-loop hogs at priority 10 and the injector (SCHED_FIFO 20) share CPU 0 with the relay (`-c 0`, `--cpu 0`, `--hog-prio 10`, `--sim-prio 20`). The two relay configurations alternate run by run, so host drift affects both equally.
- Each run is one blackout trip. Trip and decision are medians over 20 runs. "Worst of 20" is the maximum and not a p99.
- "Largest frame latency" is the largest sample-to-reply latency the relay recorded in that run. Under SCHED_OTHER every run put its p99.9 above the 10 ms histogram bucket, so only the maximum is quoted. SCHED_FIFO also reached 29.9 ms in its worst run. The cause is not yet determined.
- The injector is synchronous, so the achieved frame rate depends on how fast the relay replies. Over the 20 runs it recorded 45,620 frame samples with SCHED_FIFO and 4,280 with SCHED_OTHER, so the injector was slowed far more under SCHED_OTHER. The achieved rate was not measured separately and is below the nominal 1000 per second.
- The typical trip is only slightly faster under SCHED_FIFO. The difference is in the worst case.
- The rows in the first table were captured earlier without recording the accelerator. Absolute values vary between sessions, so compare rows only within one table.

**Method.**
* **Trip latency:** `fault_sim` stamps every frame with `ClockCycles()` just before `MsgSend()`, and the relay stamps again right after it commands the breakers. Trip latency is the difference between the two stamps, converted with `cycles_per_sec`.
* **Decision path:** the time from `MsgReceive()` returning to the breaker command. If the two stamps come from vCPUs whose TSCs disagree, the relay reports the decision path instead of the trip latency.
* **Per-frame figures:** the sample → reply latency of every 1 kHz frame goes into a log-spaced histogram (bucket edges in `microgrid.h`). The p99.9 and max columns are read from that histogram.

## Limitations

These are the limits of what the numbers in this repository show.

- **Emulated timing.** All measured results come from QNX OS 8.0 running in QEMU on a Windows 11 host. The first results table was captured earlier and its accelerator was not recorded. The contention benchmark output records the accelerator as TCG; that is a label passed to the script with `--accel`, not something detected by QEMU. No claim is made about WHPX. Absolute latencies vary between sessions on the same machine, so rows are only comparable inside one table. Real hardware numbers would differ.
- **What the latency covers.** The relay receives frequency, voltage and RoCoF already computed, so "trip latency" is the time from a telemetry frame arriving to the breaker decision. It excludes measurement time (no PLL, no zero-crossing detector, no filtering window) and breaker mechanical time.
- **Sampling rate.** The injector is nominally 1 kHz and sends synchronously. In the contention benchmark the 20 runs recorded 45,620 frame samples with the relay at SCHED_FIFO and 4,280 at SCHED_OTHER; the achieved rate was not measured separately. There is no ADC or real measurement front end.
- **Sample sizes.** Each run produces one trip. The trip columns are a median and a worst case over 20 runs, not percentiles. The latency histogram has coarse buckets, and under SCHED_OTHER it overflows its top bucket (10 ms), so only maxima are quoted there.
- **Worst-case frames.** In the benchmark the largest single frame latency under SCHED_FIFO was 29.9 ms in the worst run. The cause has not been identified. One suspect is the host pausing the emulated machine, but that has not been tested.
- **One contention scenario.** The comparison uses four busy-loop threads at priority 10 pinned to the relay's core. Other loads, other core counts and other priorities were not measured.
- **Modelled values.** In browser-simulator mode every latency and electrical value is produced by a model in JavaScript and labelled as modelled. The guided demo is a fixed script and not an AI.
- **Not a certified relay.** The protection elements follow the structure of IEEE 1547-2018 with shortened clearing times and 50 Hz / 230 V settings. This is not an IEEE 1547 implementation and has not been tested against its requirements. It must not be used to protect real equipment.

## Build notes

* The `Makefile` forces `cmd.exe` on Windows, so the same file works from `cmd.exe`, PowerShell and a Linux host.
* The flags are `-O2 -Wall -Wextra -std=gnu11`. Use `make EXTRA_CFLAGS=-Werror` to make warnings fatal.
* Protocol v2 uses `grid_telemetry_msg_t` (56 bytes) and `grid_state_t` (320 bytes, magic `MGS2`). **Rebuild and redeploy all three binaries together.**
* All three binaries need **root** on the target (path-space ability, `SCHED_FIFO`, `mlockall`, `/proc/1` for CPU load).
* The hogs default to `SCHED_OTHER` priority 9, just below the priority-10 injector, so the 1 kHz stream keeps flowing. Use `--hog-prio 10` to put them at the same level.

## Safety notice

This is a research and education prototype. It is **not** a certified protection relay (IEC 60255 / IEEE 1547) and must not control real switchgear. Breaker "actuation" is a state change; the comment in `actuate_island()` marks where a real digital-output driver would go.

## License

MIT. See [`LICENSE`](LICENSE).
