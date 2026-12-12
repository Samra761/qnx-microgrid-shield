// Shared constants for the qnx-microgrid-shield control center.
// Values mirror src/microgrid.h (protocol v2). The live target also reports
// its own settings in every snapshot; those take precedence when connected.

export const DEFAULT_SETTINGS = Object.freeze({
  uf_fast_hz: 49.20, uv_fast_v: 205.0, rocof_hz_s: 1.50,
  uf1_hz: 49.50, uf1_ms: 2000,
  of1_hz: 50.50, of1_ms: 2000,
  of2_hz: 51.20, of2_ms: 160,
  ov1_v: 253.0, ov1_ms: 2000,
  ov2_v: 276.0, ov2_ms: 160,
  warn_uf_hz: 49.80, warn_of_hz: 50.20,
  warn_uv_v: 218.0, warn_ov_v: 245.0, warn_rocof: 0.50,
  sync_dtheta_deg: 5.0, sync_df_hz: 0.05, sync_dv_v: 3.0,
  latency_budget_us: 20.0,
});

// Protection elements, IEEE 1547-2018-inspired (adapted to 50 Hz / 230 V,
// shortened clearing times for demonstration; not certified settings).
export const STAGES = [
  { id: 'UF_FAST', name: 'Under-frequency (fast)', q: 'f', cmp: '<', key: 'uf_fast_hz', msKey: null,     unit: 'Hz' },
  { id: 'UV_FAST', name: 'Under-voltage (fast)',   q: 'v', cmp: '<', key: 'uv_fast_v',  msKey: null,     unit: 'V'  },
  { id: 'ROCOF',   name: 'RoCoF |df/dt|',          q: 'r', cmp: '|>', key: 'rocof_hz_s', msKey: null,    unit: 'Hz/s' },
  { id: 'UF1',     name: 'Under-frequency 1',      q: 'f', cmp: '<', key: 'uf1_hz',     msKey: 'uf1_ms', unit: 'Hz' },
  { id: 'OF1',     name: 'Over-frequency 1',       q: 'f', cmp: '>', key: 'of1_hz',     msKey: 'of1_ms', unit: 'Hz' },
  { id: 'OF2',     name: 'Over-frequency 2',       q: 'f', cmp: '>', key: 'of2_hz',     msKey: 'of2_ms', unit: 'Hz' },
  { id: 'OV1',     name: 'Over-voltage 1',         q: 'v', cmp: '>', key: 'ov1_v',      msKey: 'ov1_ms', unit: 'V'  },
  { id: 'OV2',     name: 'Over-voltage 2',         q: 'v', cmp: '>', key: 'ov2_v',      msKey: 'ov2_ms', unit: 'V'  },
];

export const STAGE_SHORT = { UF_FAST: 'UF', UV_FAST: 'UV', ROCOF: 'RoCoF', UF1: 'UF1', OF1: 'OF1', OF2: 'OF2', OV1: 'OV1', OV2: 'OV2' };

export const LAT_EDGES_US = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

export const SCENARIOS = [
  { id: 1, key: 'normal',    name: 'Normal grid-tied',      detail: '50.00 Hz · 230 V',           outcome: 'OK',    kind: 'good',     f: 50.00, v: 230, rocof: 0 },
  { id: 2, key: 'solar_sag', name: 'Cloud-cover solar sag', detail: '49.55 Hz · 216 V',           outcome: 'ALARM', kind: 'warning',  f: 49.55, v: 216, rocof: -0.10 },
  { id: 3, key: 'blackout',  name: 'Utility grid blackout', detail: '48.40 Hz · 182 V · −2.40 Hz/s', outcome: 'TRIP', kind: 'critical', f: 48.40, v: 182, rocof: -2.40 },
  { id: 4, key: 'overfreq',  name: 'Over-frequency surge',  detail: '50.90 Hz',                   outcome: 'TRIP 2 s', kind: 'critical', f: 50.90, v: 231, rocof: 0.05 },
  { id: 5, key: 'swell',     name: 'Voltage swell',         detail: '258 V · 1.12 pu',            outcome: 'TRIP 2 s', kind: 'critical', f: 50.00, v: 258, rocof: 0 },
];

export const SCENARIO_NAMES = { 1: 'NORMAL', 2: 'SOLAR_SAG', 3: 'UTILITY_BLACKOUT', 4: 'OVERFREQ_SURGE', 5: 'VOLTAGE_SWELL', 6: 'CUSTOM' };

// Plant model used for the power-flow view (modelled, not measured).
export const PLANT = Object.freeze({
  hosp_kw: 180, hosp_pf: 0.92, hosp_thd: 3.8,
  ev_kw: 120, ev_pf: 0.99, ev_thd: 6.5,
  pv_kwp: 250, pv_thd: 2.1,
  bess_kwh: 500, bess_kw: 250, bess_charge_kw: 100, bess_thd: 1.6,
  v_nom: 230,
});

export const SIM_CORES = 4;
export const HOG_THREADS = 4;

// Slider ranges (requirement: 47.5–51.5 Hz, 160–260 V, ±4 Hz/s, 0–100 %)
export const SLIDERS = {
  f:     { min: 47.5, max: 51.5, step: 0.01, unit: 'Hz',   dp: 2 },
  v:     { min: 160,  max: 260,  step: 0.5,  unit: 'V',    dp: 1 },
  rocof: { min: -4,   max: 4,    step: 0.05, unit: 'Hz/s', dp: 2 },
  pv:    { min: 0,    max: 100,  step: 1,    unit: '%',    dp: 0 },
};
