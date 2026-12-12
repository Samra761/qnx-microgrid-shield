// Browser-side real-time simulator of the QNX microgrid protection stack.
//
// Mirrors src/protection_relay.c frame by frame at 1 kHz:
//   * instantaneous + definite-time protection stages (IEEE 1547-style)
//   * latched trip, EV load shedding, hospital kept energised
//   * grid-forming island model, synchroscope, synchronizer, sync-check lockout
//   * per-frame latency model for a SCHED_FIFO 30 relay vs. a what-if
//     SCHED_OTHER 10 relay competing with 4 CPU-hog threads
//
// Output uses exactly the same JSON schema as /dev/microgrid (protocol v2),
// so the UI cannot tell the difference except for the `simulated` flag.

import { DEFAULT_SETTINGS, LAT_EDGES_US, SCENARIOS, SCENARIO_NAMES, SIM_CORES, HOG_THREADS } from './config.js';

const STAGE_IDS = ['UF_FAST', 'UV_FAST', 'ROCOF', 'UF1', 'OF1', 'OF2', 'OV1', 'OV2'];
const DELAYED = [
  { id: 'UF1', test: (s, f) => f < s.uf1_hz, ms: (s) => s.uf1_ms },
  { id: 'OF1', test: (s, f) => f > s.of1_hz, ms: (s) => s.of1_ms },
  { id: 'OF2', test: (s, f) => f > s.of2_hz, ms: (s) => s.of2_ms },
  { id: 'OV1', test: (s, f, v) => v > s.ov1_v, ms: (s) => s.ov1_ms },
  { id: 'OV2', test: (s, f, v) => v > s.ov2_v, ms: (s) => s.ov2_ms },
];
const RESYNC_FRAMES = 100;
const SYNC_KP = 2.0;
const SYNC_CLOSE_DEG = 2.0;
const QNX_TIMESLICE_US = 4000;       // 4 x 1 ms ticks (QNX default round-robin slice)
const RING_LEN = 3000;               // 3 s of 1 kHz samples for fault capture
const RING_W = 8;                    // t, f, V, RoCoF, open, f_bus, V_bus, RoCoF_bus
const ISLAND_WN = 110;               // grid-forming recovery (rad/s), mirrors MG_ISLAND_WN
const ISLAND_ZETA = 0.75;            // ~50 ms settle, slight overshoot

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const wrapDeg = (d) => {
  let x = d;
  while (x > 180) x -= 360;
  while (x <= -180) x += 360;
  return x;
};
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

function latBucket(us) {
  let i = 0;
  while (i < LAT_EDGES_US.length && us >= LAT_EDGES_US[i]) i++;
  return i;
}

export class MicrogridSim {
  constructor(seed = 0xC0FFEE) {
    this.rand = mulberry32(seed);
    this.settings = { ...DEFAULT_SETTINGS };
    this.t = 0;                         // simulated relay CLOCK_MONOTONIC, ms
    this.lastWall = null;
    this.seq = 0;
    this.ctl = { scenario: 1, custom: { f: 50, v: 230, rocof: 0 }, pv_pct: 80, hogs: false, policy: 'FIFO30', ev_override: null };
    this.g = { fTrue: 50, f: 50, v: 230, rocof: 0, dfdt: 0 };
    this.resetRelay();
    this.ring = new Float64Array(RING_LEN * RING_W);
    this.ringHead = 0;
    this.ringCount = 0;
    this.hist50 = [];
    this.cpu = Array.from({ length: SIM_CORES }, () => ({ rt: 0.02, bg: 0 }));
    this.cpuAcc = { rtUs: 0, ms: 0 };
  }

  resetRelay() {
    this.r = {
      pcc: 'CLOSED', ev: 'ENERGIZED', hosp: 'ENERGIZED', prot: 'NORMAL', sync: 'IDLE',
      islandF: 50, islandV: 230, islandDf: 0, islandDv: 0, busRocof: 0, dtheta: 0,
      pickupStart: {}, pickup: Object.fromEntries(STAGE_IDS.map((s) => [s, 0])), pickupActive: [],
      tripCount: 0, lastTripUs: 0, lastDecisionUs: 0, lastClearingMs: 0, lastTripT: 0, lastCause: [],
      recloseCount: 0, lockoutCount: 0, lastLockout: [],
      healthy: 0, consecFault: 0,
      ipcLast: 0, ipcAvg: 0, ipcMax: 0, latHist: new Array(LAT_EDGES_US.length + 1).fill(0),
      frames: 0, commsLoss: false,
    };
  }

  gauss() {
    const u = Math.max(1e-12, this.rand());
    const v = this.rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ---- latency model ---------------------------------------------------
  // Sample -> reply-ready latency of one frame, in microseconds.
  sampleLatency() {
    const hogs = this.ctl.hogs;
    // kernel message-pass + relay decision path: ~4-6 us on a QEMU/WHPX x86_64 guest
    let us = 3.4 + Math.exp(0.15 * this.gauss()) * 1.2;
    if (hogs) us += 0.3 + -Math.log(Math.max(1e-9, this.rand())) * 0.45;   // cache/TLB pollution
    if (this.rand() < 0.004) us += 2 + this.rand() * 5;                        // timer/NIC ISR preempts all threads
    if (this.rand() < 0.0005) us += 3 + this.rand() * 6;                       // hypervisor (VM exit) noise
    if (this.ctl.policy === 'OTHER10') {
      if (hogs) {
        // Relay is just another priority-10 thread: wait for a time slice to
        // expire on one of the cores, behind the round-robin queue.
        let wait = Infinity;
        for (let c = 0; c < SIM_CORES; c++) wait = Math.min(wait, this.rand() * QNX_TIMESLICE_US);
        const queued = Math.max(0, HOG_THREADS + 1 - SIM_CORES);
        wait += queued * this.rand() * QNX_TIMESLICE_US * 0.5;
        us += wait;
      } else {
        us += this.rand() < 0.02 ? 5 + this.rand() * 40 : 0.5;              // shares cores with normal-priority work
      }
    }
    return us;
  }

  // ---- controls (same vocabulary as /api/control) -----------------------
  control(action, p = {}) {
    const r = this.r;
    const reply = (extra = {}) => ({ ok: true, simulated: true, pcc: r.pcc, sync: r.sync,
      dtheta_deg: r.dtheta, df_hz: this.g.f - r.islandF, dv_v: this.g.v - r.islandV, ...extra });
    switch (action) {
      case 'scenario': {
        const id = typeof p.value === 'string' ? (SCENARIOS.find((s) => s.key === p.value) || {}).id : p.value;
        if (!(id >= 1 && id <= 6)) return { ok: false, error: 'scenario must be 1..6' };
        this.ctl.scenario = id;
        if (p.fast && id === 1) {
          // instant utility restoration (demo pacing): skip the 1.2 s recovery ramp
          Object.assign(this.g, { fTrue: 50, f: 50, v: 230, vMeas: 230, rocof: 0, dfdt: 0 });
        }
        return reply({ value: id });
      }
      case 'custom':
        this.ctl.custom = { f: clamp(+p.f, 47.5, 51.5), v: clamp(+p.v, 160, 260), rocof: clamp(+p.rocof, -4, 4) };
        this.ctl.scenario = 6;
        return reply();
      case 'pv':
        this.ctl.pv_pct = clamp(+p.value, 0, 100);
        return reply();
      case 'hogs':
        this.ctl.hogs = !!p.on;
        return reply({ active: this.ctl.hogs ? HOG_THREADS : 0 });
      case 'ev_shed':
        // Operator override of the EV feeder breaker (52-EV). null = automatic.
        this.ctl.ev_override = p.value === 'shed' ? 'SHED' : p.value === 'restore' ? 'ENERGIZED' : null;
        if (this.ctl.ev_override) r.ev = this.ctl.ev_override;
        else r.ev = r.pcc === 'CLOSED' ? 'ENERGIZED' : 'SHED';
        return reply({ ev_load: r.ev });
      case 'policy':
        this.ctl.policy = p.value === 'OTHER10' ? 'OTHER10' : 'FIFO30';
        r.ipcMax = 0;
        r.latHist.fill(0);
        return reply();
      case 'sync_reclose':
        if (r.pcc === 'CLOSED') return reply({ event: 'NONE' });
        r.sync = 'SYNCING';
        return reply({ event: 'SYNC_STARTED' });
      case 'unsafe_reclose': {
        if (r.pcc === 'CLOSED') return reply({ event: 'NONE' });
        const reasons = this.syncReasons();
        if (reasons.length) {
          r.lockoutCount++;
          r.lastLockout = reasons;
          return reply({ ok: true, status: 1, event: 'SYNC_LOCKOUT', reasons });
        }
        this.doReclose();
        return reply({ event: 'RECLOSE' });
      }
      case 'manual_open':
        if (r.pcc !== 'CLOSED') return reply({ event: 'NONE' });
        this.island('ISLANDED');
        return reply({ event: 'MANUAL_OPEN' });
      case 'set_setting':
        if (p.key in this.settings && Number.isFinite(+p.value)) this.settings[p.key] = +p.value;
        return reply();
      case 'reset_settings':
        this.settings = { ...DEFAULT_SETTINGS };
        return reply();
      case 'reset_stats':
        r.ipcMax = 0;
        r.latHist.fill(0);
        return reply();
      case 'demo_reset':
        // fresh start for the guided walkthrough (simulator only)
        this.ctl = { scenario: 1, custom: { f: 50, v: 230, rocof: 0 }, pv_pct: 80, hogs: false, policy: 'FIFO30', ev_override: null };
        this.g = { fTrue: 50, f: 50, v: 230, vMeas: 230, rocof: 0, dfdt: 0 };
        this.resetRelay();
        this.r.healthy = RESYNC_FRAMES;
        return reply();
      case 'status':
        return reply();
      default:
        return { ok: false, error: 'unknown action' };
    }
  }

  // ---- relay internals (mirror of protection_relay.c) -------------------
  island(prot) {
    const r = this.r;
    r.pcc = 'OPEN_ISLANDED';
    r.ev = 'SHED';
    r.hosp = 'ENERGIZED';
    r.prot = prot;
    r.sync = 'WAITING';
    // Grid-forming PV + BESS start from the bus state at the opening instant
    // (the faulted utility values) and recover to 230 V / 50 Hz in ~50 ms.
    r.islandF = clamp(this.g.f, 45, 55);
    r.islandV = clamp(this.g.vMeas ?? this.g.v, 0, 300);
    r.islandDf = 0; r.islandDv = 0; r.busRocof = 0;
    this.ctl.ev_override = null;
    r.dtheta = wrapDeg((this.rand() * 360) - 180);
    this.clearPickups();
  }

  doReclose() {
    const r = this.r;
    r.pcc = 'CLOSED';
    r.ev = this.ctl.ev_override || 'ENERGIZED';
    r.hosp = 'ENERGIZED';
    r.prot = 'NORMAL';
    r.sync = 'IDLE';
    r.recloseCount++;
    r.ipcMax = 0;
    r.consecFault = 0;
    this.clearPickups();
  }

  clearPickups() {
    const r = this.r;
    r.pickupStart = {};
    for (const s of STAGE_IDS) r.pickup[s] = 0;
    r.pickupActive = [];
  }

  syncReasons() {
    const s = this.settings;
    const r = this.r;
    const out = [];
    if (r.healthy < RESYNC_FRAMES) out.push('GRID_UNSTABLE');
    if (Math.abs(r.dtheta) >= s.sync_dtheta_deg) out.push('DTHETA');
    if (Math.abs(this.g.f - r.islandF) >= s.sync_df_hz) out.push('DF');
    if (Math.abs(this.g.v - r.islandV) >= s.sync_dv_v) out.push('DV');
    return out;
  }

  warn(f, v, rocof) {
    const s = this.settings;
    return f < s.warn_uf_hz || f > s.warn_of_hz || v < s.warn_uv_v || v > s.warn_ov_v || Math.abs(rocof) > s.warn_rocof;
  }

  // ---- utility-side dynamics (what the PMU would measure) ----------------
  advanceGrid(dt) {
    const g = this.g;
    const sc = this.ctl.scenario;
    let fT; let vT; let rocofT = null;
    if (sc === 6) {
      fT = this.ctl.custom.f; vT = this.ctl.custom.v; rocofT = this.ctl.custom.rocof;
    } else {
      const s = SCENARIOS.find((x) => x.id === sc) || SCENARIOS[0];
      fT = s.f; vT = s.v;
    }
    const fPrev = g.fTrue;
    if (sc === 3) {
      // utility collapse: frequency decays at the injected RoCoF
      g.fTrue = g.fTrue > fT ? Math.max(fT, g.fTrue - 2.4 * dt) : g.fTrue + (fT - g.fTrue) * dt / 1.2;
      g.v += (vT - g.v) * Math.min(1, dt / 0.06);
    } else if (sc === 6) {
      g.fTrue += (fT - g.fTrue) * Math.min(1, dt / 0.05);
      g.v += (vT - g.v) * Math.min(1, dt / 0.05);
    } else {
      g.fTrue += (fT - g.fTrue) * Math.min(1, dt / 1.2);
      g.v += (vT - g.v) * Math.min(1, dt / 0.08);
    }
    const slope = (g.fTrue - fPrev) / dt;
    g.dfdt += (slope - g.dfdt) * Math.min(1, dt / 0.02);
    g.f = g.fTrue + 0.003 * this.gauss();
    g.vMeas = g.v + 0.25 * this.gauss();
    g.rocof = (rocofT !== null ? rocofT : g.dfdt) + 0.012 * this.gauss();
  }

  frame() {
    const dt = 0.001;
    const s = this.settings;
    const r = this.r;
    const g = this.g;
    this.t += 1;
    this.seq += 1;
    r.frames += 1;
    this.advanceGrid(dt);
    const f = g.f;
    const v = g.vMeas;
    const rocof = g.rocof;
    let event = null;

    const lat = this.sampleLatency();

    if (r.pcc === 'CLOSED') {
      const inst = [];
      if (f < s.uf_fast_hz) inst.push('UF_FAST');
      if (v < s.uv_fast_v) inst.push('UV_FAST');
      if (Math.abs(rocof) > s.rocof_hz_s) inst.push('ROCOF');
      r.consecFault = inst.length ? r.consecFault + 1 : 0;

      const timed = [];
      const active = [];
      let clearing = 0;
      for (const d of DELAYED) {
        if (!d.test(s, f, v)) {
          delete r.pickupStart[d.id];
          r.pickup[d.id] = 0;
          continue;
        }
        if (r.pickupStart[d.id] === undefined) r.pickupStart[d.id] = this.t;
        const elapsed = this.t - r.pickupStart[d.id];
        r.pickup[d.id] = Math.min(1, elapsed / d.ms(s));
        active.push(d.id);
        if (elapsed >= d.ms(s)) {
          timed.push(d.id);
          clearing = Math.max(clearing, elapsed);
        }
      }
      r.pickupActive = active;
      for (const id of ['UF_FAST', 'UV_FAST', 'ROCOF']) r.pickup[id] = inst.includes(id) ? 1 : 0;
      const cause = [...inst, ...timed];
      if (cause.length) {
        this.island('TRIPPED');
        r.tripCount += 1;
        r.lastCause = cause;
        r.lastTripUs = lat;
        r.lastDecisionUs = Math.max(0.3, lat * (0.12 + 0.05 * this.rand()));
        r.lastClearingMs = inst.length ? 0 : clearing;
        r.lastTripT = this.t;
        event = 'TRIP';
      } else {
        const warn = this.warn(f, v, rocof) || active.length > 0;
        r.prot = warn ? 'WARNING' : 'NORMAL';
      }
    }

    // utility stability window + island model / synchronizer
    r.healthy = this.warn(f, v, rocof) ? 0 : r.healthy + 1;
    if (event !== 'TRIP') this.advanceIsland(dt, f, v);

    // determinism statistics (every frame)
    r.ipcLast = lat;
    r.ipcAvg = r.ipcAvg <= 0 ? lat : r.ipcAvg + (lat - r.ipcAvg) / 64;
    r.ipcMax = Math.max(r.ipcMax, lat);
    r.latHist[latBucket(lat)] += 1;
    this.cpuAcc.rtUs += lat + 1.5;          // relay + injector work this frame
    this.cpuAcc.ms += 1;

    // capture ring (1 kHz) and 50 Hz history
    const bus = this.busValues(f, v, rocof);
    const k = this.ringHead * RING_W;
    this.ring[k] = this.t; this.ring[k + 1] = f; this.ring[k + 2] = v; this.ring[k + 3] = rocof;
    this.ring[k + 4] = r.pcc === 'CLOSED' ? 0 : 1;
    this.ring[k + 5] = bus.f; this.ring[k + 6] = bus.v; this.ring[k + 7] = bus.rocof;
    this.ringHead = (this.ringHead + 1) % RING_LEN;
    this.ringCount = Math.min(RING_LEN, this.ringCount + 1);
    if (this.seq % 20 === 0) {
      this.hist50.push([this.t, +f.toFixed(4), +v.toFixed(2), +rocof.toFixed(3), r.pcc === 'CLOSED' ? 0 : 1,
        +bus.f.toFixed(4), +bus.v.toFixed(2), +bus.rocof.toFixed(3)]);
      if (this.hist50.length > 100) this.hist50.shift();
    }
    if (this.cpuAcc.ms >= 100) this.updateCpu();
  }

  advanceIsland(dt, f, v) {
    const r = this.r;
    const s = this.settings;
    if (r.pcc === 'CLOSED') {
      r.islandF = f;
      r.islandV = v;
      r.islandDf = 0; r.islandDv = 0;
      r.busRocof = this.g.rocof;
      r.dtheta = 0;
      return;
    }
    const fPrev = r.islandF;
    const ks = Math.min(1, dt * 20);
    const steer = r.sync === 'SYNCING' && r.healthy >= RESYNC_FRAMES;
    if (steer) {
      const target = f + SYNC_KP * r.dtheta / 360;
      r.islandF += (clamp(target, 49.5, 50.5) - r.islandF) * ks;
      r.islandV += (clamp(v, 207, 253) - r.islandV) * ks;
      r.islandDf = 0; r.islandDv = 0;
    } else {
      // V/f grid-forming: damped 2nd-order recovery to nominal (semi-implicit Euler)
      const wn = ISLAND_WN; const z = ISLAND_ZETA;
      r.islandDf += (-2 * z * wn * r.islandDf - wn * wn * (r.islandF - 50)) * dt;
      r.islandDv += (-2 * z * wn * r.islandDv - wn * wn * (r.islandV - 230)) * dt;
      r.islandF += r.islandDf * dt;
      r.islandV += r.islandDv * dt;
    }
    r.busRocof += ((r.islandF - fPrev) / dt - r.busRocof) * Math.min(1, dt / 0.005);
    r.dtheta = wrapDeg(r.dtheta + 360 * (f - r.islandF) * dt);
    if (r.sync === 'SYNCING' && this.syncReasons().length === 0 && Math.abs(r.dtheta) < Math.min(SYNC_CLOSE_DEG, s.sync_dtheta_deg)) {
      this.doReclose();
    }
  }

  // 400 V bus side of the PCC: the utility while closed, the grid-forming island while open.
  busValues(f, v, rocof) {
    const r = this.r;
    if (r.pcc === 'CLOSED') return { f, v, rocof };
    return { f: r.islandF + 0.0015 * this.gauss(), v: r.islandV + 0.12 * this.gauss(), rocof: r.busRocof + 0.006 * this.gauss() };
  }

  updateCpu() {
    const rtShare = clamp(this.cpuAcc.rtUs / (this.cpuAcc.ms * 1000), 0, 1);
    for (let c = 0; c < SIM_CORES; c++) {
      const sys = 0.012 + 0.01 * this.rand();
      const rt = (c === 0 ? rtShare : 0) + sys;
      const bg = this.ctl.hogs ? Math.max(0, 1 - rt - 0.002 * this.rand()) : 0.005 * this.rand();
      this.cpu[c] = { rt, bg };
    }
    this.cpuAcc = { rtUs: 0, ms: 0 };
  }

  // Advance in real time; call from requestAnimationFrame / setInterval.
  tick(nowMs) {
    if (this.lastWall === null) this.lastWall = nowMs;
    const steps = Math.min(250, Math.floor(nowMs - this.lastWall));   // cap catch-up after tab sleep
    if (steps <= 0) return;
    this.lastWall += Math.floor(nowMs - this.lastWall);
    for (let i = 0; i < steps; i++) this.frame();
  }

  // 1 kHz samples [t, f, v, rocof, pccOpen, fBus, vBus, rocofBus] within [from, to] ms.
  samples(from, to) {
    const out = [];
    const start = (this.ringHead - this.ringCount + RING_LEN) % RING_LEN;
    for (let i = 0; i < this.ringCount; i++) {
      const k = ((start + i) % RING_LEN) * RING_W;
      const t = this.ring[k];
      if (t >= from && t <= to) out.push(Array.from(this.ring.subarray(k, k + RING_W)));
    }
    return out;
  }

  snapshot() {
    const r = this.r;
    const g = this.g;
    const cause = r.lastCause;
    return {
      v: 2, simulated: true, relay_online: true, age_ms: 0, seq: this.seq,
      scenario: SCENARIO_NAMES[this.ctl.scenario],
      frequency_hz: g.f, voltage_v: g.vMeas ?? g.v, rocof_hz_s: g.rocof, pv_pct: this.ctl.pv_pct,
      pcc_breaker: r.pcc, critical_load: r.hosp, ev_load: r.ev, protection: r.prot, sync_state: r.sync,
      island_f_hz: r.islandF, island_v_v: r.islandV, island_rocof_hz_s: r.busRocof, dtheta_deg: r.dtheta,
      ...(() => { const b = this.busValues(g.f, g.vMeas ?? g.v, g.rocof); return { bus_f_hz: b.f, bus_v_v: b.v, bus_rocof_hz_s: b.rocof }; })(),
      sync_df_hz: g.f - r.islandF, sync_dv_v: (g.vMeas ?? g.v) - r.islandV,
      reclose_count: r.recloseCount, lockout_count: r.lockoutCount, last_lockout_reason: r.lastLockout,
      trip_count: r.tripCount, last_trip_us: r.lastTripUs, last_decision_us: r.lastDecisionUs,
      last_clearing_ms: r.lastClearingMs, last_trip_t_ms: r.lastTripT, last_trip_cause: cause,
      pickup: { ...r.pickup }, pickup_active: [...r.pickupActive],
      ipc_lat_last_us: r.ipcLast, ipc_lat_avg_us: r.ipcAvg, ipc_lat_max_us: r.ipcMax, frames_rx: r.frames,
      cpu_hogs: this.ctl.hogs ? HOG_THREADS : 0,
      relay_priority: this.ctl.policy === 'FIFO30' ? 30 : 10,
      relay_policy: this.ctl.policy === 'FIFO30' ? 'SCHED_FIFO' : 'SCHED_OTHER',
      fixed_priority_channel: this.ctl.policy === 'FIFO30',
      comms_loss: false, sync_ok: r.healthy >= RESYNC_FRAMES, t_ms: this.t,
      lat_hist_edges_us: LAT_EDGES_US, lat_hist: [...r.latHist],
      cpu: this.cpu.map((c) => Math.min(1, c.rt + c.bg)),
      cpu_split: this.cpu.map((c) => ({ ...c })),
      settings: { ...this.settings },
      hist: this.hist50.slice(),
      controls: JSON.parse(JSON.stringify(this.ctl)),
    };
  }
}
