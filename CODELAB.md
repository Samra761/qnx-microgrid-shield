# From Zero to Real-Time Microgrid Protection: Setting Up QNX SDP 8.0 on Windows 11 + QEMU and Building a Native Resource Manager & IPC Relay

| | |
|---|---|
| **Duration** | about 90 minutes |
| **Level** | Beginner to QNX, comfortable with C |
| **Host** | Windows 11 (`cmd.exe`, PowerShell for one step) |
| **Target** | QNX OS 8.0, `x86_64`, running in QEMU |
| **Source** | `qnx-microgrid-shield` (MIT) |

---

## 0. Overview

### What you'll build

You'll build the protection brain of a hospital microgrid. A real-time relay watches the utility grid 1,000 times per second. When the grid fails, it does three things in under a millisecond (median, measured in QEMU): it opens the utility breaker (islanding), sheds the EV chargers, and keeps the hospital's critical bus powered. You'll then measure how the relay's response time holds up while the CPU is saturated, and watch everything on a live SCADA dashboard on Windows.

```
fault_sim ──MsgSend 1 kHz──► protection_relay ──write()──► /dev/microgrid ◄── cat / dashboard
 (prio 10)                    (SCHED_FIFO 30)               (resource manager)
```

### What you'll learn

* How to verify QNX SDP 8.0 on Windows and generate a QNX 8.0 QEMU target with `mkqnximage`.
* How to boot that target with QEMU for Windows, forward SSH to `localhost:2222`, and log in with a key.
* How to write a **resource manager** that puts a device at `/dev/microgrid`, including a per-open snapshot with an **extended OCB**.
* How to use QNX **synchronous message passing** (`name_attach`, `MsgReceive`, `MsgSend`, `MsgReply`), and when to turn **priority inheritance** off.
* How to schedule with `SCHED_FIFO`, measure with `ClockCycles()`, set a receive watchdog with `TimerTimeout()`, and pin threads with `ThreadCtl()`.
* How to show determinism under 100 % CPU load.

### What you'll need

* Windows 11 with virtualization turned on in the BIOS/UEFI
* QNX SDP 8.0 installed at `E:\qnx800`, with the **QNX Image Builder** (`mkqnximage`) package from QNX Software Center
* QEMU for Windows
* Windows OpenSSH client (built into Windows 11)
* Python 3.9 or newer, with no extra packages
* The `qnx-microgrid-shield` folder at `E:\qnx-microgrid-shield`

> **Convention.** `C:\>` blocks run in **cmd.exe** on Windows. `#` blocks run on the **QNX target** over SSH.

---

## 1. Verify the QNX SDP 8.0 toolchain (5 min)

Every QNX command-line session starts by loading the SDP environment. This sets `QNX_HOST` and `QNX_TARGET` and puts `qcc`, `make` and `mkqnximage` on your `PATH`.

```bat
C:\> E:\qnx800\qnxsdp-env.bat
C:\> echo %QNX_HOST%
C:\> echo %QNX_TARGET%
C:\> qcc -V
C:\> where mkqnximage
C:\> mkqnximage --help=brief
```

Check what you get:

* `QNX_HOST` points into `E:\qnx800\host\win64\x86_64`, and `QNX_TARGET` points to `E:\qnx800\target\qnx`.
* `qcc -V` lists the compilers it knows, and the list includes **`gcc_ntox86_64`**. That is the string you pass as `-Vgcc_ntox86_64`.
* `mkqnximage` is found. If it isn't, install the *QNX Image Builder* package in QNX Software Center and open a new `cmd` window.

> **Tip.** `qnxsdp-env.bat` changes only the current window. Run it again in every new `cmd` window you open during this codelab.

---

## 2. Prepare Windows: QEMU, hypervisor and SSH (10 min)

**QEMU.** Install the 64-bit Windows build from <https://qemu.weilnetz.de/w64/>. You can also run `winget search qemu` and install the package it lists. Then check that it works:

```bat
C:\> "C:\Program Files\qemu\qemu-system-x86_64.exe" --version
```

**Windows Hypervisor Platform (WHPX).** Without it, QEMU emulates the CPU in software (TCG). That still works, but it's slower and the latency numbers are noisier. Run this in **PowerShell as Administrator**, then reboot:

```powershell
PS> Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All
```

**OpenSSH client.**

```bat
C:\> ssh -V
```

If `ssh` isn't found, go to *Settings → System → Optional features → Add a feature → OpenSSH Client*.

**Python.**

```bat
C:\> python --version
```

✅ **Checkpoint.** `qemu-system-x86_64 --version`, `ssh -V` and `python --version` all print a version.

---

## 3. Generate the QNX 8.0 x86_64 QEMU image (10 min)

`mkqnximage` builds a complete, bootable QNX OS 8.0 virtual machine image from your SDP. Keep the VM in its own folder (`E:\qnx-vm`), apart from the source code.

The quickest way is the provided script:

```bat
C:\> cd /d E:\qnx-microgrid-shield
C:\> scripts\vm_build.bat
```

The script runs these steps, which you can also type yourself:

```bat
C:\> ssh-keygen -t ed25519 -N "" -C qnx-microgrid-shield -f %USERPROFILE%\.ssh\qnx_vm
C:\> mkdir E:\qnx-vm
C:\> cd /d E:\qnx-vm
C:\> mkqnximage --type=qemu --arch=x86_64 --hostname=microgrid --ssh-ident=%USERPROFILE%\.ssh\qnx_vm.pub
C:\> mkqnximage --options
C:\> dir output
```

* `--ssh-ident` installs your public key in the image so `root` can log in over SSH without a password. If your `mkqnximage` build expects a different path, run `mkqnximage --help=ssh-ident` to check.
* Every image ships with the users `root`, `qnxuser` and `user1`–`user6`, and each password is the same as the user name. You'll use `root`/`root` on the serial console.
* `output\` now contains the boot image (`ifs.bin`) and the disk (`disk-qemu.vmdk`).

✅ **Checkpoint.** `dir E:\qnx-vm\output` shows `ifs.bin` and a `disk-qemu` image.

---

## 4. Boot the target and connect over SSH (10 min)

### Option A: the official runner

```bat
C:\> cd /d E:\qnx-vm
C:\> mkqnximage --run
```

QNX's documentation lists QEMU support for Linux (Ubuntu) hosts, so on Windows this may or may not start QEMU with working networking. If it does start, run `mkqnximage --getip` in another window and connect with `ssh root@<that-ip>` on port 22. Then set `QNX_SSH_HOST=<ip>` and `QNX_SSH_PORT=22` for the scripts below. Stop the VM with `mkqnximage --stop`.

### Option B (used in this codelab): QEMU for Windows with port forwarding

```bat
C:\> cd /d E:\qnx-microgrid-shield
C:\> scripts\vm_run.bat
```

The script boots the image with QEMU's *user-mode* networking. That needs no TAP adapter, bridge or admin rights. The important flags are:

```bat
qemu-system-x86_64 -accel whpx,kernel-irqchip=off -accel tcg -cpu max -smp 2 -m 2G ^
  -kernel ifs.bin -drive file=disk-qemu.vmdk,if=ide,id=drv0 ^
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22 ^
  -device virtio-net-pci,netdev=net0 ^
  -nographic -serial mon:stdio
```

* `-accel whpx… -accel tcg` uses the Windows hypervisor when it's available and falls back to emulation when it isn't.
* `hostfwd=tcp:127.0.0.1:2222-:22` forwards **`localhost:2222`** on Windows to the target's sshd on port 22. Binding to 127.0.0.1 keeps it off your LAN.
* `-serial mon:stdio` puts the QNX console in this window. Press **Ctrl+A** then **X** to quit QEMU.

Log in on the console as `root` / `root`, then check the system:

```sh
# uname -a
# pidin info
# ifconfig
```

Now open a **second** `cmd` window and check SSH:

```bat
C:\> ssh -i %USERPROFILE%\.ssh\qnx_vm -p 2222 -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr root@localhost uname -a
```

You should see a line that starts with `QNX microgrid 8.0`. From here on, `scripts\qnx_ssh.bat` opens a shell for you with the right key and port.

✅ **Checkpoint.** `scripts\qnx_ssh.bat uname -m` prints `x86_64`.

---

## 5. The IPC contract: `src/microgrid.h` (10 min)

All three programs share one header. Two design rules keep it robust.

**Rule 1: custom message types live above `_IO_MAX`.** The relay's channel also receives standard I/O messages, such as the `_IO_CONNECT` that `name_open()` sends. Starting your own types above `_IO_MAX` means they can never collide:

```c
#define MG_MSG_BASE       (_IO_MAX + 0x0100)
#define MG_MSG_TELEMETRY  (MG_MSG_BASE + 1)
#define MG_MSG_RESET      (MG_MSG_BASE + 2)
```

**Rule 2: fixed-size, versioned, self-checking structs.**

```c
typedef struct {
    uint16_t type;              /* MG_MSG_TELEMETRY */
    uint16_t version;
    uint32_t seq;
    uint64_t t_sample_cycles;   /* ClockCycles() when sampled */
    double   frequency_hz, voltage_v, rocof_hz_s;
    double   pv_pct;            /* PV output, % of rating */
    uint32_t scenario, cpu_hogs;
} grid_telemetry_msg_t;

_Static_assert(sizeof(grid_telemetry_msg_t) == 56, "telemetry ABI changed");
```

`grid_state_t`, which the relay writes into `/dev/microgrid`, also carries a magic number (`"MGS2"`, protocol v2), a version and its own size. The resource manager rejects anything that doesn't match exactly.

---

## 6. Build a resource manager: `/dev/microgrid` (15 min)

On QNX, drivers and services are ordinary processes that **own a piece of the path space**. When a program calls `open("/dev/microgrid")`, the kernel and process manager route the request to our process as a message. `grid_resmgr.c` takes four steps.

**1. Create the dispatch layer and attach the path:**

```c
dispatch_t *dpp = dispatch_create();
iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect_funcs,
                 _RESMGR_IO_NFUNCS, &g_io_funcs);
g_io_funcs.read  = io_read;
g_io_funcs.write = io_write;
iofunc_attr_init(&g_attr, S_IFNAM | 0644, NULL, NULL);   /* root writes, all read */
resmgr_attach(dpp, &rattr, "/dev/microgrid", _FTYPE_ANY, 0,
              &g_connect_funcs, &g_io_funcs, &g_attr);
```

**2. Serve messages in a loop:**

```c
while (!g_stop) {
    ctp = dispatch_block(ctp);   /* wait for open/read/write/close... */
    dispatch_handler(ctp);       /* call our handler or the iofunc default */
}
```

**3. Give each `open()` its own snapshot with an *extended OCB*.** An OCB (open control block) is the per-`open()` state. We embed the library's `iofunc_ocb_t` at the start of our own struct and render the JSON once, at open time:

```c
struct mg_ocb;
#define IOFUNC_OCB_T struct mg_ocb       /* must come before <sys/iofunc.h> */
#include <sys/iofunc.h>

typedef struct mg_ocb {
    iofunc_ocb_t hdr;                    /* MUST be first */
    size_t       snap_len;
    char         snap[8192];
} mg_ocb_t;

static IOFUNC_OCB_T *mg_ocb_calloc(resmgr_context_t *ctp, IOFUNC_ATTR_T *attr) {
    mg_ocb_t *ocb = calloc(1, sizeof(*ocb));
    if (ocb) ocb->snap_len = build_json(ocb->snap, sizeof(ocb->snap));
    return ocb;
}
static iofunc_funcs_t g_ocb_funcs = { .nfuncs = _IOFUNC_NFUNCS,
                                      .ocb_calloc = mg_ocb_calloc,
                                      .ocb_free = mg_ocb_free };
static iofunc_mount_t g_mount = { .funcs = &g_ocb_funcs };
/* ...and in main(): g_attr.mount = &g_mount; */
```

The relay keeps publishing at 50 Hz, but a reader that reads one byte at a time still gets one consistent record.

**4. `io_read` returns the snapshot. `io_write` accepts exactly one `grid_state_t`:**

```c
size_t nbytes = _IO_WRITE_GET_NBYTES(msg);
if (nbytes != sizeof(grid_state_t)) return EINVAL;
resmgr_msgget(ctp, &incoming, sizeof(incoming), sizeof(msg->i));
if (incoming.magic != MG_STATE_MAGIC || ...) return EBADMSG;
```

> **QNX insight: priority inheritance.** When the relay (priority 30) calls `write()`, the resource manager thread that receives the message runs at **30**. When you `cat` the file from a shell (priority 10), it runs at **10**. You get this for free from message passing.

The same binary also has a client mode, `grid_resmgr -w 250`, which prints one JSON line every 250 ms. The dashboard streams this over a single SSH session.

---

## 7. Build the hard real-time relay (15 min)

Open `src/protection_relay.c`. Five decisions make it deterministic.

**1. Fixed real-time priority, with memory locked:**

```c
mlockall(MCL_CURRENT | MCL_FUTURE);                 /* no page faults later */
struct sched_param sp = { .sched_priority = 30 };
pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
```

**2. A named channel that refuses priority inheritance.** By default, a server thread runs at the *sender's* priority. That's ideal for the resource manager and wrong for a protection relay, because a priority-10 data source would pull the relay down to 10. We create the channel ourselves with `_NTO_CHF_FIXED_PRIORITY` and pass it to `name_attach()`:

```c
int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT |
                         _NTO_CHF_UNBLOCK | _NTO_CHF_COID_DISCONNECT);
dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
name_attach_t *att = name_attach(dpp, "microgrid_relay", 0);   /* /dev/name/local/microgrid_relay */
```

**3. A receive loop with a kernel watchdog:**

```c
uint64_t timeout = 100 * 1000000ull;                       /* 100 ms */
TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &timeout, NULL);
int rcvid = MsgReceive(att->chid, &msg, sizeof(msg), NULL);
uint64_t t_rx = ClockCycles();
if (rcvid == -1 && errno == ETIMEDOUT) handle_watchdog();  /* COMMS_LOSS */
if (rcvid == 0)  { /* pulse, e.g. _PULSE_CODE_DISCONNECT -> ConnectDetach() */ }
if (msg.type == _IO_CONNECT) MsgReply(rcvid, EOK, NULL, 0); /* name_open() handshake */
```

**4. Decide, actuate, timestamp, then reply first:**

```c
uint32_t cause = eval_instantaneous(m)        /* f<49.20, V<205, |RoCoF|>1.50   */
               | eval_delayed(m, t_rx, &clr);  /* UF1/OF1/OF2/OV1/OV2 timers    */
if (pcc_closed && cause) {
    actuate_island(PROT_TRIPPED);             /* PCC OPEN, EV SHED, hospital ENERGIZED */
    uint64_t t_act = ClockCycles();
    last_trip_us = (t_act - m->t_sample_cycles) / cycles_per_us;
}
MsgReply(rcvid, EOK, &reply, sizeof(reply)); /* unblock the sender immediately */
publish_state();                             /* /dev/microgrid: after the reply */
```

`cycles_per_us` comes from `SYSPAGE_ENTRY(qtime)->cycles_per_sec / 1e6`.

The protection elements follow an IEEE 1547-2018-style layout, adapted to 50 Hz / 230 V with clearing times shortened for the demo (they are *not* certified settings):

| Element | Pickup | Clearing |
|---|---|---|
| UF fast / UV fast / RoCoF | f < 49.20 Hz · V < 205 V · \|df/dt\| > 1.50 Hz/s | instantaneous |
| UF1 | f < 49.50 Hz | 2.00 s |
| OF1 / OF2 | f > 50.50 Hz / f > 51.20 Hz | 2.00 s / 0.16 s |
| OV1 / OV2 | V > 253 V (1.10 pu) / V > 276 V (1.20 pu) | 2.00 s / 0.16 s |

The definite-time timers are `ClockCycles()` timestamps per stage, so they cost nothing when no element is picked up.

**5. No `printf()` in the hot path.** Trip reports go into a lock-free single-producer/single-consumer ring (C11 `<stdatomic.h>`). A priority-10 logger thread drains it, so a slow terminal can never delay the next frame.

The relay also **latches** the trip, so nothing re-closes the breaker by accident. While islanded it models the grid-forming PV + BESS bus and the **phase slip** across the open PCC (Δθ, Δf, ΔV).

The two sides of the PCC are kept apart. `frequency_hz`, `voltage_v` and `rocof_hz_s` are always the **utility** side. `island_f_hz`, `island_v_v` and `island_rocof_hz_s` are the **400 V bus** side, which `/dev/microgrid` also publishes as `bus_f_hz`, `bus_v_v` and `bus_rocof_hz_s`. While the PCC is closed the bus simply follows the utility. At the moment it opens, `start_island_model()` seeds the bus with the faulted values (for example 49.95 Hz / 216 V a few milliseconds into a blackout). `advance_island()` then integrates a damped second-order V/f response, `x'' = −2ζωn·x' − ωn²·(x − nominal)` with ωn = 110 rad/s and ζ = 0.75, in sub-steps of at most 1 ms. That brings the bus back to 230 V / 50 Hz in about 50 ms, while the utility side stays at 182 V / 48.4 Hz. The bus RoCoF is the 5 ms-filtered derivative of `island_f_hz`. It is stored in the former `reserved` word, so `grid_state_t` stays 320 bytes.

Two re-close paths show the ANSI 25 sync-check:

* `MG_MSG_RESET` (*sync-check & re-close*) engages a **synchronizer**: the island frequency is steered with `f_island = f_grid + Kp·Δθ/360` until Δθ < 2°, Δf < 0.05 Hz and ΔV < 3 V, after the utility has been stable for 100 ms. Then the PCC closes by itself.
* `MG_MSG_UNSAFE_RECLOSE` checks once. If any condition fails, the relay refuses with `MG_ERR_SYNC_CHECK` and counts a **lockout**.

---

## 8. The fault and contention injector (5 min)

`src/fault_sim.c` stands in for the measurement unit:

* A `SCHED_FIFO` priority-10 thread wakes every 1 ms with `clock_nanosleep(TIMER_ABSTIME)`. It synthesizes the selected scenario, stamps the frame with `ClockCycles()` as late as possible, and calls `MsgSend()`.
* Menu `4` starts four `SCHED_OTHER` busy-loop threads at priority 9. With `--cpu N`, they are pinned with `ThreadCtl(_NTO_TCTL_RUNMASK, …)` to the same core as the stream.
* `--stream` runs an automated cycle (normal → sag → blackout → restore → reset) for unattended demos.

---

## 9. Build with `make` (5 min)

```bat
C:\> E:\qnx800\qnxsdp-env.bat
C:\> cd /d E:\qnx-microgrid-shield
C:\> make
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -std=gnu11 -o bin/grid_resmgr src/grid_resmgr.c -lm
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -std=gnu11 -o bin/protection_relay src/protection_relay.c -lm
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -std=gnu11 -o bin/fault_sim src/fault_sim.c -lm
```

The `Makefile` sets `SHELL := cmd.exe` on Windows, so `make` behaves the same from `cmd.exe` and PowerShell. Use `make EXTRA_CFLAGS=-Werror` to treat warnings as errors.

### Fixing common compiler messages

| Message | Cause | Fix |
|---|---|---|
| `'qcc' is not recognized…` | Environment not loaded | Run `E:\qnx800\qnxsdp-env.bat` in this window |
| `cc1: error … unknown target` / `-V` complaint | Wrong variant string | Run `qcc -V` and use the exact `gcc_ntox86_64` entry |
| `implicit declaration of function 'ClockCycles'` | Missing header | `#include <sys/neutrino.h>` |
| `'SYSPAGE_ENTRY' undeclared` | Missing header | `#include <sys/syspage.h>` |
| `missing initializer for field …` (`-Wextra`) | Positional struct init | Use designated initializers, as in `iofunc_funcs_t` above |
| `format '%lu' expects … uint64_t` | Portable printing | Use `PRIu64` from `<inttypes.h>` |
| `unused parameter 'ctp'` | Callback signature | Add `(void)ctp;` |
| `undefined reference to 'fabs'` | libm not linked | `-lm` (already in `LDLIBS`) |

✅ **Checkpoint.** `dir bin` shows `grid_resmgr`, `protection_relay` and `fault_sim`, and `make` printed no warnings.

---

## 10. Deploy to the target (5 min)

```bat
C:\> make deploy SSH_KEY=%USERPROFILE%\.ssh\qnx_vm
```

This is equivalent to running `scripts\deploy.bat`, or to the manual steps:

```bat
C:\> ssh -i %USERPROFILE%\.ssh\qnx_vm -p 2222 -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr root@localhost "mkdir -p mg"
C:\> scp -i %USERPROFILE%\.ssh\qnx_vm -P 2222 -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr bin/grid_resmgr bin/protection_relay bin/fault_sim scripts/run_demo.sh root@localhost:mg/
C:\> ssh -i %USERPROFILE%\.ssh\qnx_vm -p 2222 -o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr root@localhost "chmod 755 mg/*"
```

> Note the capital **`-P`** for `scp` and the lower-case **`-p`** for `ssh`.

---

## 11. Run it and prove determinism (15 min)

Open three SSH terminals with `scripts\qnx_ssh.bat`.

**Terminal 1: resource manager**

```sh
# cd mg && ./grid_resmgr -v
grid_resmgr: /dev/microgrid online (pid NNNN). Try: cat /dev/microgrid
```

**Terminal 2: relay**

```sh
# cd mg && ./protection_relay
relay: scheduling verified: SCHED_FIFO priority 30
relay: channel /dev/name/local/microgrid_relay (chid N, fixed priority, no inheritance), ClockCycles NNNN.N MHz
relay: instantaneous: f<49.20 Hz | V<205.0 V | |RoCoF|>1.50 Hz/s (confirm 1)
relay: definite-time: UF1 f<49.50/2000ms OF1 f>50.50/2000ms OF2 f>51.20/160ms OV1 V>253/2000ms OV2 V>276/160ms
relay: sync-check: dtheta<5 deg, df<0.05 Hz, dV<3 V
relay: waiting for telemetry...
```

**Terminal 3: injector**

```sh
# cd mg && ./fault_sim
```

Now work through the menu:

1. Press **`2`** (solar sag). Terminal 2 prints a `[WARN ]` line, and no breaker moves.
2. Press **`4`** (hogs on), then **`6`** (status). Note the *IPC avg / max* values.
3. Press **`3`** (blackout). Terminal 2 prints a block like this, with your own numbers:

   ```
   [TRIP #1] seq=NNNN stage=UF_FAST+UV_FAST+ROCOF (clearing 0.0 ms)
      f=48.4xx Hz  V=182.x V  RoCoF=-2.4x Hz/s  (cpu_hogs=4)
      PCC breaker  -> OPEN_ISLANDED
      EV chargers  -> SHED
      Hospital bus -> ENERGIZED (PV + BESS grid-forming)
      sample->trip latency: NN.NN us   (decision path N.NN us)
   ```

4. Press **`7`** (unsafe re-close). The relay refuses (`[LOCK ]`) and names the failing conditions: the utility is still faulted and the phases are apart.
5. Press **`5`** (sync-check & re-close). The injector holds a nominal grid, the relay prints `[SYNC ]`, and about 1–3 s later `[CLOSE]` once Δθ is inside the window.
6. Press **`8`** (over-frequency surge, 50.90 Hz). OF1 picks up and trips after its 2.0 s clearing time. Press **`5`** to re-close, then **`9`** (voltage swell, 258 V) to see OV1 do the same.
7. Press **`o`** to island on purpose (operator opening), then **`5`** to resynchronize.

While this runs, look at the system from a fourth shell:

```sh
# cat /dev/microgrid                 # same JSON the dashboard uses
# ls -l /dev/microgrid /dev/name/local
# pidin                              # relay thread shows priority 30f, state RECEIVE
# top                                # CPU at 100 % while hogs run
```

**Worst-case test: everything on one core.** Quit with `0` and `Ctrl+C`, then restart:

```sh
# ./protection_relay -c 0                 # terminal 2
# ./fault_sim --cpu 0 --hogs              # terminal 3, then press 3
```

Four hogs, the 1 kHz stream and the relay now share CPU 0. The relay still preempts everything below priority 30, and the trip latency stays in the same range. Record your numbers in the README's *Measured results* table.

**Watchdog test.** Press `Ctrl+C` in terminal 3. Within 100 ms, terminal 2 prints `[WDOG ] no telemetry for 100 ms - COMMS_LOSS flagged`, and the breaker state is held.

---

## 12. The SCADA control center: live on Windows, interactive on Vercel (10 min)

The dashboard lives in `public/` (plain HTML, CSS and ES modules, no build step). `dashboard/server.py` is a zero-dependency Python bridge that serves those files and connects them to the QEMU target.

**Stop any `fault_sim` you started by hand first** (`0` in terminal 3). The control center starts its own injector on the target the first time you click a control.

```bat
C:\> cd /d E:\qnx-microgrid-shield
C:\> python dashboard\server.py
[..] control center on http://127.0.0.1:8080/
[..] target root@localhost:2222  key=C:\Users\you\.ssh\qnx_vm  MACs=hmac-sha2-256  Ciphers=aes256-ctr
[..] LIVE telemetry stream from root@localhost:2222
```

The bridge talks to the target over two SSH sessions. Both pin `-o MACs=hmac-sha2-256 -o Ciphers=aes256-ctr`, which avoids MAC negotiation errors between recent Windows OpenSSH clients and the QNX sshd under QEMU TCG:

* `mg/grid_resmgr -w 250` streams one `/dev/microgrid` JSON snapshot every 250 ms (fallback: `cat /dev/microgrid`).
* `mg/fault_sim --remote` receives the UI controls as one-line commands (`scenario 3`, `custom 50.9 231 0.05`, `pv 40`, `hogs on`, `reclose`, `unsafe`, `open`) and answers each with a JSON line.

Open <http://127.0.0.1:8080> (or start the bridge with `--open`). You get the **3D digital twin**, and `/classic` opens the 2D analytical console. The mode switch in the top bar shows **LIVE QNX QEMU** once the bridge streams data. Try it:

1. Click **Cloud-Cover Solar Sag**: the scene turns amber and the PV rows dim. Then click **Utility Blackout**: a crimson arc flashes at the utility feeder, the vacuum breaker arms swing open, the EV bay goes dark, and violet grid-forming waves spread out from the PV + BESS inverter while the hospital beacon keeps beating. Use the camera pills to fly to the PCC breaker, and click any asset for its live inspector card.
2. Turn on **4× CPU-hog background threads** and watch the per-core bars reach 100 % while the latency histogram stays left of the 20 µs budget line.
3. Click **Attempt unsafe re-close**. The synchroscope shakes and the diagnostic lists Δθ, Δf and ΔV. Then click **Sync-check & PCC re-close** and watch the needle settle at 12 o'clock before the breaker closes.
4. In the event log, click **Waveform** on a TRIP row to open the ±200 ms fault capture, then **Export COMTRADE** (IEEE C37.111-1999 ASCII `.cfg` + `.dat`).
5. Press **▶ Guided Demo** (or `G`) for the 45-second walkthrough. It runs all five stages against whichever source is active, live QNX target included, and narrates each with live telemetry. Turn on the speaker icon (`M`) for the hum, breaker and sync-lock sounds.

Without a target (or on Vercel), the mode switch shows **VERCEL 3D SIMULATOR** (**BROWSER 3D SIMULATOR** locally). The same page then runs a 1 kHz browser model of the relay with the same stages, synchronizer and lockouts. In that mode you can also drag a ● threshold line on the charts to change a setting, and try the *What-if: demote relay to SCHED_OTHER 10* switch to see millisecond latencies appear when the relay loses its real-time priority.

---

## 13. Troubleshooting

| Symptom | Fix |
|---|---|
| `ssh: connect to host localhost port 2222: Connection refused` | The VM is still booting or isn't running. Wait for the login prompt in the `vm_run.bat` window. |
| `Permission denied (publickey…)` | Pass `-i %USERPROFILE%\.ssh\qnx_vm`. Check that `--ssh-ident` pointed at the `.pub` file, then rebuild with `mkqnximage --clean`. |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | The VM was rebuilt and has new host keys. The scripts already use `UserKnownHostsFile=NUL`. For manual ssh, run `ssh-keygen -R [localhost]:2222`. |
| QEMU: `WHPX: No accelerator found` | Enable *Windows Hypervisor Platform* (step 2). QEMU falls back to TCG automatically. |
| QEMU exits straight away or the console stays blank | Try `set QEMU_CPU=qemu64` or `set QEMU_CPU=host`, then run `scripts\vm_run.bat` again. Check `dir E:\qnx-vm\output`. |
| `grid_resmgr: resmgr_attach(/dev/microgrid): Operation not permitted` | Run as `root`. |
| `relay: pthread_setschedparam(SCHED_FIFO,30): …` | Run as `root`. |
| `sim: name_open(microgrid_relay): No such file or directory` | Start `protection_relay` first. Check with `ls /dev/name/local`. |
| `[DEV  ] /dev/microgrid unavailable` | Start `grid_resmgr` (terminal 1). The relay retries every second. |
| Control center shows **INTERACTIVE SIMULATOR** locally | The bridge couldn't reach the target. Check the `server.py` console. Usually the key path or port is wrong, or `mg/grid_resmgr` hasn't been deployed. Open the source badge and choose *LIVE* to see the error. |
| `Corrupted MAC on input` / `MAC mismatch` over SSH | Keep the default `--ssh-macs hmac-sha2-256 --ssh-ciphers aes256-ctr` (also used by `make deploy` and the `.bat` scripts). |
| Controls answer `name_open(microgrid_relay)` errors | Start `protection_relay` (terminal 2), then click again. The injector restarts on demand. |
| `./run_demo.sh: not found` or `^M` errors | The script got CRLF line endings. Re-copy it from the repository, where `.gitattributes` enforces LF. |

---

## 14. Wrap-up

You:

* set up QNX SDP 8.0 on Windows 11, generated a QNX OS 8.0 QEMU image, and connected to it over forwarded SSH;
* wrote a **resource manager** with an **extended OCB** that serves consistent JSON at `/dev/microgrid`;
* built a **`SCHED_FIFO` relay** on a **fixed-priority** named channel, with a `TimerTimeout()` watchdog and lock-free logging;
* measured **sample-to-breaker latency with `ClockCycles()`**, and showed it holding up under 100 % CPU contention on a single core;
* drove the relay from a browser SCADA control center that runs live over SSH or fully in the browser on Vercel.

### Where to go next

* Replace `actuate_island()` with real digital outputs, such as a GPIO resource manager on a QNX-supported Raspberry Pi.
* Publish trips as IEC 61850 GOOSE frames, or over MQTT, from a separate lower-priority process.
* Add a second relay and a voter for redundancy, using the same `name_open()` / `MsgSend()` pattern.

*Gridsentinel is an educational prototype. It is not a certified protection device.*
