// QNX Microgrid Shield · 3D digital twin HUD
//
// Data source
//   LIVE : dashboard/server.py (same origin, a configured URL or a tunnel)
//          GET /api/telemetry  (from /dev/microgrid over SSH)
//          POST /api/control   (drives `fault_sim --remote` on the QNX VM)
//   SIM  : MicrogridSim, a 1 kHz browser model of protection_relay
// Both produce the /dev/microgrid v2 JSON schema, so the HUD and the 3D twin
// do not care which one is active.

import { DEFAULT_SETTINGS, SCENARIOS, SLIDERS, STAGE_SHORT, LAT_EDGES_US, PLANT } from './assets/js/config.js';
import { $, $$, fmt, fmtSigned, fmtUs, toast, debounce, escapeHtml } from './assets/js/util.js';
import { MicrogridSim } from './assets/js/sim.js';
import { Bridge } from './assets/js/bridge.js';
import { TimeView, StripChart, histPercentile } from './assets/js/charts.js';
import { Synchroscope } from './assets/js/sync.js';
import { EventLog } from './assets/js/events.js';
import { computeFlow, stepSoc } from './assets/js/powerflow.js';
import { buildCapture, CaptureModal } from './assets/js/comtrade.js';
import { Soundscape } from './assets/js/audio.js';
import { SynchroHud } from './assets/js/synchrohud.js';
import { GuidedDemo } from './assets/js/demo.js';

const ON_VERCEL = /\.vercel\.app$/i.test(location.hostname);
const SCN_BY_NAME = { NORMAL: 1, SOLAR_SAG: 2, UTILITY_BLACKOUT: 3, OVERFREQ_SURGE: 4, VOLTAGE_SWELL: 5, CUSTOM: 6 };
const SCN_UI = {
  1: { name: 'Normal Operation', k: 'var(--emerald)' },
  2: { name: 'Cloud-Cover Solar Sag', k: 'var(--amber)' },
  3: { name: 'Utility Blackout', k: 'var(--crimson)' },
  4: { name: 'Over-Frequency Surge', k: 'var(--crimson)' },
  5: { name: 'Voltage Swell', k: 'var(--violet)' },
};
const CLOUD_PV = 35;
const CLEAR_PV = 80;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const sim = new MicrogridSim();
const bridge = new Bridge();
const view = new TimeView();
const app = {
  source: 'sim', liveFailures: 0, liveError: '', lastProbe: 0, lastFetch: 0, lastIngest: 0, fetching: false,
  d: null, prev: null, flow: null, closedFlow: null, settings: { ...DEFAULT_SETTINGS },
  buffer: [], lastT: -Infinity, dataKey: null,
  soc: 82, socWall: performance.now(),
  tripLatencies: [], pendingCaptures: [], captures: [], captureSeq: 0, histBaseline: null,
  touch: { hogs: 0, whatif: 0 }, settingsKey: '', inspector: null, busRocofPrev: null,
};
const sound = new Soundscape();
let twin = null;

// ---------------------------------------------------------------------------
// Widgets shared with the classic console
// ---------------------------------------------------------------------------
const events = new EventLog($('#events'), { onCapture: (id) => openCapture(id) });
const modal = new CaptureModal($('#capture-modal'));
const scope = new Synchroscope($('#sync-panel'));
const S = () => app.settings;
const editable = () => app.source === 'sim';
const onThreshold = (th, value) => {
  if (!editable()) return;
  const v = th.sign === -1 ? Math.abs(value) : value;
  sim.control('set_setting', { key: th.key, value: +v.toFixed(th.key.endsWith('_v') ? 1 : 2) });
};
const dual = (gridIdx, busIdx) => [
  { idx: gridIdx, name: 'grid', color: '--utility', dash: [5, 4], width: 1.6 },
  { idx: busIdx, name: 'bus', color: '--bus', width: 2.2, glow: 8 },
];
const mkChart = (id, o) => new StripChart($(`#c-${id}`), {
  ...o, view, getData: () => app.buffer, editable, onThreshold, tip: $(`#c-${id}`).parentElement.querySelector('.tip'),
});
const charts = {
  f: mkChart('f', { idx: 1, series: dual(1, 5), unit: 'Hz', dp: 3, min: 47.5, max: 51.5, ticks: [48, 49, 50, 51], dragStep: 0.01,
    thresholds: () => [
      { key: 'of2_hz', value: S().of2_hz, kind: 'delayed', label: `OF2 ${fmt(S().of2_hz, 2)}`, draggable: true },
      { key: 'of1_hz', value: S().of1_hz, kind: 'delayed', label: `OF1 ${fmt(S().of1_hz, 2)}`, draggable: true },
      { key: 'warn_uf_hz', value: S().warn_uf_hz, kind: 'alarm', label: `ALM ${fmt(S().warn_uf_hz, 2)}`, draggable: true },
      { key: 'uf1_hz', value: S().uf1_hz, kind: 'delayed', label: `UF1 ${fmt(S().uf1_hz, 2)}`, draggable: true },
      { key: 'uf_fast_hz', value: S().uf_fast_hz, kind: 'trip', label: `TRIP ${fmt(S().uf_fast_hz, 2)}`, draggable: true },
    ] }),
  v: mkChart('v', { idx: 2, series: dual(2, 6), unit: 'V', dp: 1, min: 160, max: 285, ticks: [170, 200, 230, 260], dragStep: 0.5,
    thresholds: () => [
      { key: 'ov2_v', value: S().ov2_v, kind: 'delayed', label: `OV2 ${fmt(S().ov2_v, 0)}`, draggable: true },
      { key: 'ov1_v', value: S().ov1_v, kind: 'delayed', label: `OV1 ${fmt(S().ov1_v, 0)}`, draggable: true },
      { key: 'warn_uv_v', value: S().warn_uv_v, kind: 'alarm', label: `ALM ${fmt(S().warn_uv_v, 0)}`, draggable: true },
      { key: 'uv_fast_v', value: S().uv_fast_v, kind: 'trip', label: `TRIP ${fmt(S().uv_fast_v, 0)}`, draggable: true },
    ] }),
  r: mkChart('r', { idx: 3, series: dual(3, 7), unit: 'Hz/s', dp: 2, min: -4, max: 4, ticks: [-4, 0, 4], dragStep: 0.05,
    thresholds: () => [
      { key: 'rocof_hz_s', value: S().rocof_hz_s, kind: 'trip', label: `TRIP +${fmt(S().rocof_hz_s, 1)}`, draggable: true },
      { key: 'rocof_hz_s', value: -S().rocof_hz_s, sign: -1, kind: 'trip', label: `TRIP −${fmt(S().rocof_hz_s, 1)}`, draggable: true },
    ] }),
};
view.listeners.add(() => Object.values(charts).forEach((c) => c.draw()));

// ---------------------------------------------------------------------------
// 3D twin (loaded lazily so the HUD still works without WebGL / CDN)
// ---------------------------------------------------------------------------
function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}

async function loadTwin() {
  if (!webglAvailable()) throw new Error('WebGL is not available in this browser');
  const mod = await import('./twin/scene.js');
  twin = new mod.Twin($('#twin'), {
    onSelect: (id) => (id ? openInspector(id, { fly: false }) : closeInspector()),
    onFps: (f) => { $('#fps').textContent = `${Math.round(f)} fps`; },
  });
  window.mgsTwin = twin;   // handy for poking at the scene from DevTools
  updateFocusRect();
  if (app.d) twin.setState(app.d, app.flow, app.settings);
}

loadTwin().then(() => {
  $('#loader').classList.add('done');
  setTimeout(() => $('#loader').remove(), 800);
}).catch((e) => {
  console.error(e);
  $('#loader-text').innerHTML = `3D engine unavailable (${escapeHtml(e.message || e)}).<br>The controls still work. <a href="/classic">Open the classic console</a>.`;
  $('.loader-ring').hidden = true;
  setTimeout(() => $('#loader').classList.add('done'), 4500);
});

// ---------------------------------------------------------------------------
// Dock construction
// ---------------------------------------------------------------------------
$('#scn-grid').innerHTML = SCENARIOS.map((s) => `
  <button class="scn" data-scn="${s.id}" style="--k:${SCN_UI[s.id].k}">
    <span class="n">${escapeHtml(SCN_UI[s.id].name)}</span>
    <span class="d">${escapeHtml(s.detail)}</span>
    <span class="o">${escapeHtml(s.outcome)}</span>
    <kbd>${s.id}</kbd>
  </button>`).join('');

const sliderDefs = [
  { key: 'f', label: 'Frequency', marks: (s) => [[s.uf_fast_hz, 'trip'], [s.uf1_hz, 'delayed'], [s.warn_uf_hz, 'alarm'], [s.warn_of_hz, 'alarm'], [s.of1_hz, 'delayed'], [s.of2_hz, 'delayed']] },
  { key: 'v', label: 'Voltage', marks: (s) => [[s.uv_fast_v, 'trip'], [s.warn_uv_v, 'alarm'], [s.warn_ov_v, 'alarm'], [s.ov1_v, 'delayed']] },
  { key: 'rocof', label: 'RoCoF', marks: (s) => [[-s.rocof_hz_s, 'trip'], [-s.warn_rocof, 'alarm'], [s.warn_rocof, 'alarm'], [s.rocof_hz_s, 'trip']] },
  { key: 'pv', label: 'Solar irradiance', marks: () => [] },
];
$('#sliders').innerHTML = sliderDefs.map((d) => {
  const c = SLIDERS[d.key];
  return `<div class="sl">
    <div class="sl-head"><span>${d.label}<span class="lv" id="lv-${d.key}"></span></span><output id="out-${d.key}"></output></div>
    <div class="sl-track"><input type="range" id="sl-${d.key}" min="${c.min}" max="${c.max}" step="${c.step}" aria-label="${d.label}"><div id="mk-${d.key}"></div></div>
  </div>`;
}).join('');
const sl = (k) => $(`#sl-${k}`);
const setOut = (k) => { $(`#out-${k}`).textContent = `${fmt(sl(k).value, SLIDERS[k].dp)} ${SLIDERS[k].unit}`; };
function setSliders(f, v, r) { sl('f').value = f; sl('v').value = v; sl('rocof').value = r; ['f', 'v', 'rocof'].forEach(setOut); }
setSliders(50, 230, 0);
sl('pv').value = CLEAR_PV; setOut('pv');

function placeMarks() {
  const key = JSON.stringify(app.settings);
  if (key === app.settingsKey) return;
  app.settingsKey = key;
  for (const d of sliderDefs) {
    const c = SLIDERS[d.key];
    const pct = (v) => (v - c.min) / (c.max - c.min);
    $(`#mk-${d.key}`).innerHTML = d.marks(app.settings).filter(([v]) => v >= c.min && v <= c.max)
      .map(([v, kind]) => `<i class="mark ${kind}" style="left:calc(8px + (100% - 16px) * ${pct(v)})" title="${kind} ${v}"></i>`).join('');
  }
}

if (window.innerWidth < 860) $('#dock-right').classList.add('collapsed');
function syncDockClasses() {
  document.body.classList.toggle('left-collapsed', $('#dock-left').classList.contains('collapsed'));
  document.body.classList.toggle('right-collapsed', $('#dock-right').classList.contains('collapsed'));
  setTimeout(updateFocusRect, 420);
}

// Docks sit under the header whatever its height (it can wrap on narrow screens).
function updateHudTop() {
  const hb = $('.hud-top').getBoundingClientRect();
  document.documentElement.style.setProperty('--hud-top', `${Math.round(hb.bottom + 10)}px`);
}
// Free screen area for the 3D focus point: between the docks, below the
// header / camera pills, above the synchroscope + walkthrough stack.
function updateFocusRect() {
  if (!twin) return;
  if (window.innerWidth < 860) {          // phone: the strip between the header and the camera pills
    twin.setFocusRect({ x0: 0, x1: window.innerWidth, y0: $('.hud-top').getBoundingClientRect().bottom, y1: $('.cam-pills').getBoundingClientRect().top });
    return;
  }
  const L = $('#dock-left').getBoundingClientRect(); const Rr = $('#dock-right').getBoundingClientRect();
  const top = $('.cam-pills').getBoundingClientRect().bottom + 8;
  let bottom = window.innerHeight - 40;
  for (const el of [$('#synchro-hud'), $('#demo-banner')]) {
    if (el.hidden || !el.classList.contains('on')) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 20) bottom = Math.min(bottom, r.top - 8);
  }
  let x1 = Rr.left - 8;
  const insp = $('#inspector');
  if (!insp.hidden) x1 = Math.min(x1, insp.getBoundingClientRect().left - 8);
  twin.setFocusRect({ x0: L.right + 8, x1: Math.max(L.right + 240, x1), y0: top, y1: Math.max(top + 160, bottom) });
}
new ResizeObserver(() => { updateHudTop(); updateFocusRect(); }).observe($('.hud-top'));
window.addEventListener('resize', debounce(updateFocusRect, 150));
updateHudTop();
syncDockClasses();
$$('[data-collapse]').forEach((b) => b.addEventListener('click', () => {
  const dock = $(`#${b.dataset.collapse}`);
  dock.classList.toggle('collapsed');
  syncDockClasses();
  if (!dock.classList.contains('collapsed')) requestAnimationFrame(() => Object.values(charts).forEach((c) => c.draw()));
}));

// ---------------------------------------------------------------------------
// Controls -> live bridge or simulator
// ---------------------------------------------------------------------------
async function control(action, params = {}) {
  if (app.source === 'live') {
    try { return await bridge.control(action, params); }
    catch (e) { toast(`QNX target: ${e.message}`, 'error', 5000); return { ok: false, error: e.message }; }
  }
  const r = sim.control(action, params);
  if (!r.ok) toast(r.error, 'error');
  return r;
}

async function doAction(act) {
  const r = await control(act);
  if (!r || r.ok === false) return;
  if (act === 'sync_reclose') {
    if (r.event === 'SYNC_STARTED') {
      scope.message(`<strong>Synchronizer engaged.</strong> The grid-forming inverter slews the island until Δθ &lt; 2°,
        Δf &lt; ${S().sync_df_hz} Hz and ΔV &lt; ${S().sync_dv_v} V. The PCC then re-closes by itself.`, 'info', 8000);
    } else toast('PCC already closed (grid-tied)', 'info');
  } else if (act === 'unsafe_reclose') {
    if (r.event === 'RECLOSE') toast('Sync-check conditions happened to be met: PCC closed', 'good');
    else if (r.event === 'NONE') toast('PCC is already closed', 'info');
  } else if (act === 'manual_open' && r.event === 'NONE') {
    toast('PCC is already open', 'info');
  }
}

$('#scn-grid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-scn]');
  if (!b) return;
  const s = SCENARIOS.find((x) => x.id === Number(b.dataset.scn));
  $('#custom-on').checked = false;
  setSliders(s.f, s.v, s.rocof);
  const pv = s.id === 2 ? CLOUD_PV : CLEAR_PV;           // cloud cover dims the PV array
  if (Number(sl('pv').value) !== pv) { sl('pv').value = pv; setOut('pv'); control('pv', { value: pv }); }
  control('scenario', { value: s.id });
});
const sendCustom = () => control('custom', { f: +sl('f').value, v: +sl('v').value, rocof: +sl('rocof').value });
const sendCustomLive = debounce(sendCustom, 120);
for (const k of ['f', 'v', 'rocof']) {
  sl(k).addEventListener('input', () => {
    setOut(k);
    $('#custom-on').checked = true;
    if (app.source === 'live') sendCustomLive(); else sendCustom();
  });
}
$('#custom-on').addEventListener('change', (e) => (e.target.checked ? sendCustom() : control('scenario', { value: 1 })));
const sendPvLive = debounce(() => control('pv', { value: +sl('pv').value }), 120);
sl('pv').addEventListener('input', () => { setOut('pv'); if (app.source === 'live') sendPvLive(); else control('pv', { value: +sl('pv').value }); });
$('#hogs-on').addEventListener('change', (e) => { app.touch.hogs = performance.now(); control('hogs', { on: e.target.checked }); });
$('#whatif-on').addEventListener('change', (e) => {
  app.touch.whatif = performance.now();
  sim.control('policy', { value: e.target.checked ? 'OTHER10' : 'FIFO30' });
  app.histBaseline = null;
  events.add('RTOS', e.target.checked ? 'What-if: relay demoted to SCHED_OTHER 10 (round-robin with the hogs, 4 ms slices)' : 'Relay restored to SCHED_FIFO 30', { source: 'SIM' });
});
$$('#sync-panel [data-act]').forEach((b) => b.addEventListener('click', () => doAction(b.dataset.act)));
$$('.cam-pills [data-cam]').forEach((b) => b.addEventListener('click', () => setCamera(b.dataset.cam)));
$('#ev-csv').addEventListener('click', () => events.exportCsv());
$('#ev-json').addEventListener('click', () => events.exportReport(reportContext()));
$('#ev-capture').addEventListener('click', () => app.captures.length && openCapture(app.captures[app.captures.length - 1].id));

function setCamera(name) {
  $$('.cam-pills [data-cam]').forEach((x) => x.classList.toggle('on', x.dataset.cam === name));
  if (twin) twin.flyTo(name);
}

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k >= '1' && k <= '5') $(`[data-scn="${k}"]`).click();
  else if (k === 'h') { const h = $('#hogs-on'); h.checked = !h.checked; h.dispatchEvent(new Event('change')); }
  else if (k === 'r') doAction('sync_reclose');
  else if (k === 'u') doAction('unsafe_reclose');
  else if (k === 'o') doAction('manual_open');
  else if (k === 'c') setCamera($('.cam-pills .on')?.dataset.cam === 'cinematic' ? 'overview' : 'cinematic');
  else if (k === 'g') toggleDemo();
  else if (k === 'm') toggleSound();
  else if (k === 'escape') { if (demo.running) demo.stop(); else closeInspector(); }
});

// ---------------------------------------------------------------------------
// Source selection
// ---------------------------------------------------------------------------
const pop = $('#bridge-pop');
function togglePop(open = pop.hidden) {
  pop.hidden = !open;
  $('#mode-gear').setAttribute('aria-expanded', String(open));
  if (open) {
    $('#auto-detect').checked = bridge.pref === 'auto';
    $('#bridge-url').value = bridge.base;
    $('#bridge-token').value = bridge.token;
  }
}
$('#mode-gear').addEventListener('click', (e) => { e.stopPropagation(); togglePop(); });
document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target.id !== 'mode-gear') togglePop(false); });
$('#mode-live').addEventListener('click', () => {
  bridge.pref = 'live'; bridge.save();
  if (ON_VERCEL && !bridge.base) { togglePop(true); toast('Enter the URL of your local bridge (python dashboard/server.py)', 'info', 5000); }
  applyPreference();
});
$('#mode-sim').addEventListener('click', () => { bridge.pref = 'sim'; bridge.save(); applyPreference(); });
$('#auto-detect').addEventListener('change', (e) => { bridge.pref = e.target.checked ? 'auto' : (app.source === 'live' ? 'live' : 'sim'); bridge.save(); applyPreference(); });
$('#bridge-save').addEventListener('click', async () => {
  const url = $('#bridge-url').value.trim();
  if (url && !/^https?:\/\/[^\s/]+/i.test(url)) { $('#bridge-status').textContent = 'Enter an http(s) URL or leave empty'; return; }
  bridge.base = url.replace(/\/+$/, '');
  bridge.token = $('#bridge-token').value.trim();
  if (bridge.pref === 'sim') bridge.pref = 'auto';
  bridge.save();
  $('#bridge-status').textContent = 'Testing…';
  const ok = await probe(true);
  $('#bridge-status').textContent = ok ? 'Connected to the live QNX target' : `Not live: ${app.liveError || 'no answer'}`;
});

async function probe(force = false) {
  app.lastProbe = performance.now();
  try {
    const body = await bridge.telemetry(force ? 4000 : 1500);
    if (body.live && body.data) {
      if (app.source !== 'live') switchSource('live', 'Live QNX QEMU target connected');
      return true;
    }
    app.liveError = body.error || 'bridge up, QNX target offline';
  } catch (e) {
    app.liveError = e.name === 'AbortError' ? 'bridge timeout' : e.message;
  }
  return false;
}

function switchSource(src, why) {
  if (app.source === src) { renderSourceUi(); return; }
  app.source = src;
  app.liveFailures = 0;
  app.buffer = []; app.lastT = -Infinity; app.dataKey = null; app.prev = null;
  if (why) toast(why, src === 'live' ? 'good' : 'info');
  renderSourceUi();
}

function applyPreference() {
  if (bridge.pref === 'sim') { switchSource('sim', 'Browser 3D simulator'); return; }
  probe(true).then((ok) => {
    if (!ok && bridge.pref === 'auto') switchSource('sim');
    if (!ok && bridge.pref === 'live') { switchSource('live'); toast(`Waiting for the live bridge: ${app.liveError}`, 'error', 5000); }
  });
  renderSourceUi();
}

function renderSourceUi() {
  const live = app.source === 'live';
  $('#mode-live').classList.toggle('on', live);
  $('#mode-sim').classList.toggle('on', !live);
  $('#mode-live').classList.toggle('waiting', live && app.liveFailures > 0);
  $('#sim-label').textContent = ON_VERCEL ? 'VERCEL 3D SIMULATOR' : 'BROWSER 3D SIMULATOR';
  $('#sim-ribbon').hidden = live;
  $('#cmd-target').textContent = live ? '→ QNX target' : '→ browser model';
  $('#cmd-target').classList.toggle('live', live);
  $('#whatif-on').disabled = live;
  $('#whatif-note').textContent = live ? 'Simulator only. The live relay always runs FIFO 30' : 'Simulator only: removes real-time priority';
  $('#drag-hint').hidden = live;
}

// ---------------------------------------------------------------------------
// Ingestion, events, captures
// ---------------------------------------------------------------------------
function mergeHistory(d) {
  const h = d.hist || [];
  if (h.length && h[h.length - 1][0] < app.lastT - 1000) { app.buffer = []; app.lastT = -Infinity; }
  for (const s of h) {
    if (s[0] > app.lastT) {
      const open = s[4] ?? (d.pcc_breaker === 'CLOSED' ? 0 : 1);
      // [t, f_grid, V_grid, RoCoF_grid, open, f_bus, V_bus, RoCoF_bus]; older targets omit the bus columns
      app.buffer.push([s[0], s[1], s[2], s[3], open,
        s[5] ?? (open ? d.bus_f_hz : s[1]), s[6] ?? (open ? d.bus_v_v : s[2]), s[7] ?? (open ? d.bus_rocof_hz_s : s[3])]);
      app.lastT = s[0];
    }
  }
  const cutoff = app.lastT - 125000;
  let i = 0;
  while (i < app.buffer.length && app.buffer[i][0] < cutoff) i++;
  if (i) app.buffer.splice(0, i);
}

function ingest(d, src) {
  if (src !== app.dataKey) {
    app.dataKey = src;
    app.buffer = []; app.lastT = -Infinity; app.prev = null; app.histBaseline = null;
    events.add('INFO', src === 'LIVE' ? 'Data source: LIVE QNX target (/dev/microgrid over SSH via dashboard/server.py)'
      : `Data source: ${ON_VERCEL ? 'Vercel' : 'browser'} 3D simulator (1 kHz relay model)`, { source: src });
  }
  d.simulated = src === 'SIM';
  normalizeBus(d);
  app.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  mergeHistory(d);
  const now = performance.now();
  const flow = computeFlow(d, app.soc);
  app.soc = stepSoc(app.soc, flow, Math.min(1, (now - app.socWall) / 1000));
  app.socWall = now;
  if (d.pcc_breaker === 'CLOSED') app.closedFlow = flow;
  app.flow = flow;
  detectEvents(d, app.prev, flow);
  processCaptures();
  app.d = d;
  if (twin) twin.setState(d, flow, app.settings);
  render(d, flow);
  app.prev = d;
}

// Utility side vs. 400 V bus side of the PCC. New relays report bus_*; for
// older builds derive it (closed: bus = utility; open: grid-forming island).
function normalizeBus(d) {
  const closed = d.pcc_breaker === 'CLOSED';
  if (d.bus_f_hz === undefined) {
    d.bus_f_hz = closed ? d.frequency_hz : (d.island_f_hz ?? 50);
    d.bus_v_v = closed ? d.voltage_v : (d.island_v_v ?? 230);
    let r = closed ? d.rocof_hz_s : d.island_rocof_hz_s;
    if (r === undefined) {
      const p = app.busRocofPrev;
      r = p && d.t_ms > p.t ? (d.bus_f_hz - p.f) / ((d.t_ms - p.t) / 1000) : 0;
    }
    d.bus_rocof_hz_s = r;
  }
  app.busRocofPrev = { t: d.t_ms, f: d.bus_f_hz };
}

const causeText = (list) => (list || []).map((c) => STAGE_SHORT[c] || c).join(' + ') || '—';

function lockoutFlash() {
  const el = $('#lockout-flash');
  el.classList.remove('on'); void el.offsetWidth; el.classList.add('on');
}

function detectEvents(d, p, flow) {
  if (!p) return;
  const meta = { source: d.simulated ? 'SIM' : 'LIVE', t_ms: d.t_ms };
  if (d.trip_count > p.trip_count) {
    const cf = app.closedFlow || flow;
    const ev = events.add('TRIP', `Trip #${d.trip_count}: ${causeText(d.last_trip_cause)}, ${fmtUs(d.last_trip_us)} sample → trip`
      + `${d.last_clearing_ms ? `, clearing ${fmt(d.last_clearing_ms, 0)} ms` : ' (instantaneous)'}. PCC OPEN, islanded`,
    { ...meta, trip_us: d.last_trip_us, clearing_ms: d.last_clearing_ms, cause: d.last_trip_cause, cpu_hogs: d.cpu_hogs, relay_policy: d.relay_policy });
    events.add('LOAD_SHED', `EV bay shed (${fmt(cf.ev.p, 0)} kW). Hospital (${fmt(cf.hospital.p, 0)} kW) carried by PV + BESS`, meta);
    app.tripLatencies.push(d.last_trip_us);
    app.pendingCaptures.push({ eventId: ev.id, tTrip: d.last_trip_t_ms || d.t_ms, created: performance.now(), src: meta.source,
      pccKw: cf.pcc.p, pccKvar: cf.pcc.q,
      info: { trip_no: d.trip_count, causes: causeText(d.last_trip_cause), trip_us: d.last_trip_us, clearing_ms: d.last_clearing_ms || 0 } });
    if (twin) twin.trigger('trip');
    sound.snap();
  }
  if (d.protection === 'WARNING' && p.protection === 'NORMAL') {
    const picks = (d.pickup_active || []).map((x) => STAGE_SHORT[x] || x);
    events.add('ALARM', picks.length ? `Pickup ${picks.join(', ')}: definite-time timer running`
      : `Alarm band: ${fmt(d.frequency_hz, 3)} Hz / ${fmt(d.voltage_v, 1)} V (no trip)`, meta);
  }
  if (d.lockout_count > p.lockout_count) {
    const reasons = d.last_lockout_reason || [];
    events.add('SYNC_LOCKOUT', `Unsafe re-close refused (${reasons.join(', ') || 'sync-check'}): Δθ ${fmtSigned(d.dtheta_deg, 1)}°, Δf ${fmtSigned(d.sync_df_hz, 3)} Hz, ΔV ${fmtSigned(d.sync_dv_v, 1)} V`, { ...meta, reasons });
    scope.lockout(reasons, d);
    lockoutFlash();
    sound.buzz();
    if (twin) twin.trigger('lockout');
  }
  if (d.sync_state === 'SYNCING' && p.sync_state !== 'SYNCING') events.add('SYNC', `Synchronizer engaged at Δθ ${fmtSigned(d.dtheta_deg, 1)}°`, meta);
  if (d.reclose_count > p.reclose_count) {
    events.add('RECLOSE', `Sync-check passed: PCC re-closed (Δθ ${fmtSigned(p.dtheta_deg, 2)}°). EV bay restored`, meta);
    scope.message('<strong>PCC re-closed.</strong> Phase, slip and voltage were inside the sync-check window.', 'good', 5000);
    if (twin) twin.trigger('reclose');
    synchro.locked();
    sound.clunk();
    setTimeout(() => sound.chime(), 140);
  }
  if (d.protection === 'ISLANDED' && p.protection !== 'ISLANDED') {
    events.add('ISLAND', 'Operator islanding: PCC opened without a fault', meta);
    sound.snap();
    events.add('LOAD_SHED', `EV bay shed (${fmt((app.closedFlow || flow).ev.p, 0)} kW) for island operation`, meta);
  }
  if (d.cpu_hogs !== p.cpu_hogs) events.add('RTOS', d.cpu_hogs ? `${d.cpu_hogs} CPU-hog threads started (SCHED_OTHER)` : 'CPU-hog threads stopped', meta);
  if (d.comms_loss && !p.comms_loss) events.add('COMMS', 'Relay watchdog: telemetry lost > 100 ms, breaker state held', meta);
  if (!d.comms_loss && p.comms_loss) events.add('COMMS', 'Telemetry restored', meta);
}

function processCaptures() {
  const keep = [];
  for (const pc of app.pendingCaptures) {
    const sim1k = pc.src === 'SIM';
    const latest = sim1k ? sim.t : app.lastT;
    if (latest < pc.tTrip + 260 && performance.now() - pc.created < 4000) { keep.push(pc); continue; }
    const samples = sim1k ? sim.samples(pc.tTrip - 260, pc.tTrip + 260) : app.buffer.filter((s) => s[0] >= pc.tTrip - 300 && s[0] <= pc.tTrip + 300);
    if (samples.length < 3) continue;
    const cap = buildCapture({ id: ++app.captureSeq, samples, tTrip: pc.tTrip, info: pc.info, pccKw: pc.pccKw, pccKvar: pc.pccKvar,
      resolutionMs: sim1k ? 1 : 20, source: pc.src });
    app.captures.push(cap);
    if (app.captures.length > 10) app.captures.shift();
    events.attachCapture(pc.eventId, cap.id);
    $('#ev-capture').disabled = false;
  }
  app.pendingCaptures = keep;
}

function openCapture(id) {
  const cap = app.captures.find((c) => c.id === id);
  if (cap) modal.open(cap);
}

function histCounts() {
  const d = app.d;
  if (!d || !d.lat_hist) return [];
  const b = app.histBaseline;
  if (b && b.length === d.lat_hist.length && d.lat_hist.every((c, i) => c >= b[i])) return d.lat_hist.map((c, i) => c - b[i]);
  app.histBaseline = null;
  return d.lat_hist;
}

function reportContext() {
  const d = app.d || {};
  return {
    source: app.source === 'live' ? 'LIVE_QNX_QEMU' : (ON_VERCEL ? 'VERCEL_3D_SIMULATOR' : 'BROWSER_3D_SIMULATOR'),
    settings: app.settings,
    summary: { trip_count: d.trip_count, reclose_count: d.reclose_count, lockout_count: d.lockout_count, last_trip_us: d.last_trip_us,
      ipc_lat_avg_us: d.ipc_lat_avg_us, ipc_lat_max_us: d.ipc_lat_max_us, relay_priority: d.relay_priority, relay_policy: d.relay_policy,
      trip_latencies_us: app.tripLatencies },
    latency_histogram: { edges_us: d.lat_hist_edges_us || LAT_EDGES_US, counts: histCounts() },
    captures: app.captures.map((c) => ({ id: c.id, trip: c.info, breaker_open_ms: c.openAt })),
  };
}

// ---------------------------------------------------------------------------
// HUD rendering (10 Hz)
// ---------------------------------------------------------------------------
function render(d, flow) {
  const s = app.settings;
  const budget = s.latency_budget_us || 20;

  // header
  let kind = 'good'; let text = 'GRID-TIED · NORMAL';
  if (d.comms_loss) { kind = 'warning'; text = 'TELEMETRY LOST'; }
  else if (d.protection === 'TRIPPED') { kind = 'critical'; text = d.sync_state === 'SYNCING' ? 'ISLANDED · SYNCHRONIZING' : 'TRIP · ISLANDED'; }
  else if (d.protection === 'ISLANDED') { kind = 'island'; text = 'ISLANDED · OPERATOR'; }
  else if (d.protection === 'WARNING') { kind = 'warning'; text = (d.pickup_active || []).length ? `PICKUP ${(d.pickup_active || []).map((x) => STAGE_SHORT[x]).join(' ')}` : 'ALARM · GRID DEGRADED'; }
  $('#state-pill').dataset.kind = kind;
  document.body.classList.toggle('islanded', d.pcc_breaker !== 'CLOSED');
  $('#state-text').textContent = text;
  $('#hdr-latency').textContent = d.trip_count ? fmtUs(d.last_trip_us) : '— µs';
  const bud = $('#hdr-budget');
  bud.textContent = d.trip_count ? (d.last_trip_us < budget ? `✓ < ${budget} µs budget` : `✗ > ${budget} µs budget`) : `budget ${budget} µs`;
  bud.className = `budget ${d.trip_count ? (d.last_trip_us < budget ? 'ok' : 'bad') : ''}`;
  $('#sched-badge').textContent = `${d.relay_policy || 'SCHED_FIFO'} · PRIO ${d.relay_priority ?? 30}`;
  if (app.source === 'live') $('#mode-live').classList.toggle('waiting', app.liveFailures > 0);

  // dock state
  const scn = SCN_BY_NAME[d.scenario] || 0;
  $$('.scn').forEach((b) => b.classList.toggle('on', Number(b.dataset.scn) === scn));
  if (performance.now() - app.touch.hogs > 1500) $('#hogs-on').checked = d.cpu_hogs > 0;
  if (d.simulated && performance.now() - app.touch.whatif > 1500) $('#whatif-on').checked = d.relay_policy === 'SCHED_OTHER';
  $('#lv-f').textContent = fmt(d.frequency_hz, 3);
  $('#lv-v').textContent = fmt(d.voltage_v, 1);
  $('#lv-rocof').textContent = fmtSigned(d.rocof_hz_s, 2);
  $('#lv-pv').textContent = `${fmt(flow.der.pvP, 0)} kW`;
  placeMarks();
  renderCores(d);

  const counts = histCounts();
  const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const p999 = histPercentile(edges, counts, 0.999);
  const p99 = histPercentile(edges, counts, 0.99);
  const n = counts.reduce((a, b) => a + b, 0);
  const ok = p999 !== null && p999 !== Infinity && p999 <= budget && d.ipc_lat_max_us < budget;
  const fmtP = (p) => (p === null ? '—' : p === Infinity ? '∞' : `≤${p}`);
  $('#det-line').innerHTML = n ? `<span class="pill ${ok ? 'good' : 'critical'}">${ok ? 'DETERMINISTIC' : 'BUDGET MISSED'}</span>
    <span class="mono">p99 ${fmtP(p99)} · p99.9 ${fmtP(p999)} · max ${fmt(d.ipc_lat_max_us, 1)} µs</span>` : '<span class="muted">waiting for frames…</span>';
  $('#k-det').textContent = `${fmtP(p999)} / ${fmt(d.ipc_lat_max_us, 1)} µs`;
  $('#k-ops').textContent = `${d.trip_count} · ${d.reclose_count} · ${d.lockout_count}`;

  scope.update(d, s);
  const shWas = $('#synchro-hud').classList.contains('on');
  synchro.update(d, s);
  if (shWas !== $('#synchro-hud').classList.contains('on')) setTimeout(updateFocusRect, 380);
  if (demo.running && d.pcc_breaker !== 'CLOSED' && d.protection === 'TRIPPED') app.islandSnap = { v: d.bus_v_v, f: d.bus_f_hz, gv: d.voltage_v, gf: d.frequency_hz };
  sound.update({ busF: d.bus_f_hz, loadKw: flow.load.p, islanded: d.pcc_breaker !== 'CLOSED', warning: d.protection === 'WARNING' });
  demo.refresh();

  // right drawer: utility (dashed) vs 400 V bus (solid)
  if (!$('#dock-right').classList.contains('collapsed')) {
    const open = d.pcc_breaker !== 'CLOSED';
    const pairs = [['f', d.frequency_hz, d.bus_f_hz, 3, ' Hz'], ['v', d.voltage_v, d.bus_v_v, 1, ' V'], ['r', d.rocof_hz_s, d.bus_rocof_hz_s, 2, ' Hz/s']];
    for (const [k, g, b, dp, u] of pairs) {
      const ge = $(`#now-${k}-g`); const be = $(`#now-${k}`);
      ge.hidden = !open;
      ge.textContent = `grid ${k === 'r' ? fmtSigned(g, dp) : fmt(g, dp)}`;
      be.textContent = `${open ? 'bus ' : ''}${k === 'r' ? fmtSigned(b, dp) : fmt(b, dp)}${u}`;
      be.classList.toggle('island', open);
    }
    Object.values(charts).forEach((c) => c.draw());
  }
  if (app.inspector) renderInspector(false);
}

function renderCores(d) {
  const box = $('#cores');
  const totals = d.cpu;
  const split = d.cpu_split;
  if (!Array.isArray(totals) || !totals.length) {
    box.innerHTML = `<div class="small muted">Per-core load not reported by the target${d.cpu_hogs ? ' (hogs running)' : ''}.</div>`;
    return;
  }
  if (box.querySelectorAll('.core').length !== totals.length) {
    box.innerHTML = totals.map((_, i) => `<div class="core"><span>CPU${i}</span><span class="bar"><i class="rt"></i><i class="bg"></i></span><span class="pct"></span></div>`).join('');
  }
  $$('.core', box).forEach((row, i) => {
    const rt = split ? split[i].rt : totals[i];
    const bg = split ? split[i].bg : 0;
    $('.rt', row).style.width = `${Math.min(100, rt * 100)}%`;
    $('.bg', row).style.width = `${Math.min(100, bg * 100)}%`;
    $('.pct', row).textContent = `${fmt(Math.min(1, rt + bg) * 100, 0)}%`;
  });
}

// ---------------------------------------------------------------------------
// 3D asset inspector
// ---------------------------------------------------------------------------
const ASSET_TITLES = {
  utility: 'Utility grid · 132 kV ▸ 400 V transformer', pcc: 'PCC vacuum circuit breaker 52 + relay',
  bus: 'Main 400 V overhead busbar', hospital: 'Hospital critical load (tier 1)',
  ev: 'EV fast-charging bay (tier 3)', der: 'Solar PV + BESS grid-forming yard',
};
const NODE_PATHS = {
  utility: '/dev/microgrid → frequency_hz · voltage_v · rocof_hz_s',
  pcc: '/dev/name/local/microgrid_relay · /dev/microgrid → pcc_breaker · sync_state · dtheta_deg · last_trip_us',
  bus: '/dev/microgrid → bus_f_hz · bus_v_v · bus_rocof_hz_s (grid-forming island while the PCC is open)',
  hospital: '/dev/microgrid → critical_load',
  ev: '/dev/microgrid → ev_load',
  der: '/dev/microgrid → pv_pct · island_f_hz · island_v_v · island_rocof_hz_s',
};

const ASSET_KICKER = { utility: 'UTILITY 132 kV', pcc: 'PCC 52 · VCB', bus: 'MAIN 400 V BUS', hospital: 'HOSPITAL', ev: 'EV FAST-CHARGE', der: 'PV + BESS' };

function openInspector(id, { fly = true } = {}) {
  app.inspector = id;
  if (fly && twin) twin.select(id);
  $('#inspector').hidden = false;
  renderInspector(true);
  updateFocusRect();
}
function closeInspector() {
  app.inspector = null;
  $('#inspector').hidden = true;
  if (twin) twin.select(null, false);
  updateFocusRect();
}
$('#insp-close').addEventListener('click', closeInspector);

// Bus current THD: load-weighted from the plant model (modelled, not measured)
function busThd(f) {
  const p = f.hospital.p + f.ev.p;
  return p > 1 ? (f.hospital.thd * f.hospital.p + f.ev.thd * f.ev.p) / p : 0;
}

function renderInspector(full) {
  const id = app.inspector; const d = app.d; const f = app.flow;
  if (!id || !d || !f) return;
  const live = app.source === 'live';
  const open = d.pcc_breaker !== 'CLOSED';
  const kw = (v) => `${fmt(v, 1)} kW`; const kvar = (v) => `${fmt(v, 1)} kVAR`; const amps = (v) => `${fmt(v, 1)} A`;
  const st = (on, a = 'CLOSED', b = 'OPEN') => `<span class="pill ${on ? 'good' : 'critical'}">${on ? a : b}</span>`;
  const btn = (act, label, cls = '', extra = '') => `<button class="btn ${cls}" data-act="${act}" ${extra}>${label}</button>`;
  let kpi = [0, 0, 1, 0]; let rows = []; let actions = ''; let note = '';
  switch (id) {
    case 'utility':
      kpi = [f.utility.p, f.utility.q, f.utility.pf, f.utility.thd];
      rows = [['Voltage (L-N)', `<span class="${d.voltage_v < S().uv_fast_v ? 'bad' : ''}">${fmt(d.voltage_v, 2)} V</span>`], ['Frequency', `${fmt(d.frequency_hz, 3)} Hz`],
        ['RoCoF', `${fmtSigned(d.rocof_hz_s, 3)} Hz/s`], ['Current / phase', amps(f.utility.i)],
        ['Feeder state', st(d.voltage_v > 100 && !open, 'CONNECTED', d.voltage_v > 100 ? 'ISOLATED' : 'DEAD')]];
      actions = btn('scn:3', 'Utility blackout', 'danger') + btn('scn:1', 'Restore utility', 'primary');
      break;
    case 'pcc':
      kpi = [open ? 0 : f.pcc.p, open ? 0 : f.pcc.q, open ? 1 : f.pcc.pf, open ? 0 : f.utility.thd];
      rows = [['Breaker 52-PCC', st(!open)], ['Sync state', escapeHtml(d.sync_state)],
        ['Δθ / Δf / ΔV', `${fmtSigned(d.dtheta_deg, 1)}° / ${fmtSigned(d.sync_df_hz, 3)} / ${fmtSigned(d.sync_dv_v, 1)}`],
        ['Last trip latency', d.trip_count ? fmtUs(d.last_trip_us) : '—'], ['Relay', `${d.relay_policy || 'SCHED_FIFO'} ${d.relay_priority ?? 30}`]];
      actions = open ? btn('sync_reclose', 'Sync-check close', 'primary') + btn('unsafe_reclose', 'Unsafe close', 'danger')
        : btn('manual_open', 'Manual trip · open PCC', 'danger') + btn('scn:3', 'Fault trip (blackout)', '');
      break;
    case 'bus':
      kpi = [f.load.p, f.load.q, f.load.p > 0 ? f.load.p / Math.hypot(f.load.p, f.load.q) : 1, busThd(f)];
      rows = [['Voltage', `<span class="${open ? 'ok' : ''}">${fmt(f.busV, 2)} V</span>`], ['Frequency', `${fmt(f.busF, 3)} Hz`],
        ['RoCoF', `${fmtSigned(f.busRocof, 3)} Hz/s`], ['Source', open ? 'PV + BESS (grid-forming)' : 'Utility + PV/BESS'], ['Energized', st(true, 'YES', 'NO')]];
      actions = open ? btn('sync_reclose', 'Sync-check close', 'primary') : btn('manual_open', 'Island the bus', '');
      break;
    case 'hospital':
      kpi = [f.hospital.p, f.hospital.q, f.hospital.pf, f.hospital.thd];
      rows = [['Supply', st(d.critical_load !== 'SHED', 'ENERGIZED', 'LOST')], ['Voltage', `${fmt(f.busV, 1)} V`], ['Current / phase', amps(f.hospital.i)],
        ['Source', open ? 'PV + BESS island' : 'Utility + PV'], ['Policy', 'Tier 1 · never shed']];
      actions = btn('scn:3', 'Run blackout ride-through', 'primary');
      break;
    case 'ev': {
      kpi = [f.ev.p, f.ev.q, f.ev.pf, f.ev.thd];
      const ov = d.controls && d.controls.ev_override;
      rows = [['Feeder 52-EV', st(d.ev_load !== 'SHED', 'CLOSED', 'SHED')], ['Voltage', `${fmt(d.ev_load === 'SHED' ? 0 : f.busV, 1)} V`],
        ['Current / phase', amps(f.ev.i)], ['Chargers', `4 × ${fmt(PLANT.ev_kw / 4, 0)} kW`], ['Shedding', ov ? `operator override (${ov === 'SHED' ? 'shed' : 'restore'})` : 'automatic on islanding']];
      const dis = live ? 'disabled title="Simulator only: the live relay sheds the EV bay automatically"' : '';
      actions = btn('ev:shed', 'Shed EV load', 'danger', dis) + btn(d.ev_load === 'SHED' ? 'ev:restore' : 'ev:auto', d.ev_load === 'SHED' ? 'Restore EV' : 'Automatic', '', dis);
      if (live) note = 'Manual EV override is simulator-only. On the QNX target, protection_relay sheds the EV bay on every islanding.';
      break;
    }
    case 'der':
      kpi = [f.der.p, f.der.q, f.der.pf, f.der.thd];
      rows = [['Inverter mode', escapeHtml(f.der.mode)], ['Irradiance', `${fmt(d.pv_pct, 0)} %`], ['PV output', kw(f.der.pvP)],
        ['BESS power', `${fmtSigned(f.der.bessP, 1)} kW ${f.der.bessP >= 0 ? '(discharge)' : '(charge)'}`], ['BESS SoC', `${fmt(f.der.soc, 1)} %`],
        ['Island setpoint', `${fmt(d.bus_f_hz, 3)} Hz · ${fmt(d.bus_v_v, 1)} V`]];
      actions = btn('pv:80', 'Clear sky 80 %', '') + btn('pv:35', 'Cloud 35 %', '') + btn('pv:0', 'Night 0 %', '');
      break;
    default: break;
  }
  const kpis = [['kW', fmt(kpi[0], 1)], ['kVAR', fmt(kpi[1], 1)], ['PF', fmt(kpi[2], 3)], ['THD', `${fmt(kpi[3], 1)}%`]]
    .map(([k, v]) => `<div><b class="mono">${v}</b><span>${k}</span></div>`).join('');
  const table = rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('');
  const body = $('#insp-body');
  $('#insp-kpis').innerHTML = kpis;
  if (!full && body.dataset.asset === id && body.dataset.key === `${open}|${d.ev_load}|${live}`) { $('table.kv', body).innerHTML = table; return; }
  body.dataset.asset = id;
  body.dataset.key = `${open}|${d.ev_load}|${live}`;
  $('#insp-kicker').textContent = `NODE INSPECTOR · ${ASSET_KICKER[id] || id}`;
  $('#insp-title').textContent = ASSET_TITLES[id] || id;
  body.innerHTML = `<table class="kv">${table}</table><div class="insp-actions">${actions}</div>${note ? `<p class="footnote">${note}</p>` : ''}
    <div class="node-path">${escapeHtml(NODE_PATHS[id])}</div>
    <p class="footnote">kW, kVAR, PF and THD come from a plant model driven by the ${d.simulated ? 'simulated' : 'live'} voltage, frequency and breaker states.</p>`;
  $$('[data-act]', body).forEach((b) => b.addEventListener('click', () => inspectorAction(b.dataset.act)));
}

function inspectorAction(act) {
  const [kind, arg] = act.split(':');
  if (kind === 'scn') { $(`[data-scn="${arg}"]`).click(); return; }
  if (kind === 'pv') { sl('pv').value = arg; setOut('pv'); control('pv', { value: Number(arg) }); return; }
  if (kind === 'ev') { control('ev_shed', { value: arg }); return; }
  doAction(act);
}

// ---------------------------------------------------------------------------
// Synchroscope HUD, soundscape, guided walkthrough
// ---------------------------------------------------------------------------
const synchro = new SynchroHud($('#synchro-hud'), { onAction: (a) => doAction(a) });

async function toggleSound() {
  const b = $('#sound-btn');
  try {
    await sound.setMuted(!sound.muted);
  } catch (e) { toast(e.message, 'error'); return; }
  b.setAttribute('aria-pressed', String(!sound.muted));
  b.title = sound.muted ? 'Soundscape (muted)' : 'Soundscape on: 50 Hz hum, breaker, alarm and sync chimes';
  if (!sound.muted) toast('Soundscape on: transformer hum follows the bus frequency', 'info', 2200);
}
$('#sound-btn').addEventListener('click', toggleSound);

function demoContext() {
  const d = app.d || {}; const f = app.flow;
  const counts = histCounts();
  const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  return { d, f, p999: histPercentile(edges, counts, 0.999), budget: S().latency_budget_us || 20,
    cpu: Array.isArray(d.cpu) && d.cpu.length ? Math.round(Math.max(...d.cpu) * 100) : null };
}
const chipF = (c) => ['Utility', `${fmt(c.d.frequency_hz, 2)} Hz · ${fmt(c.d.voltage_v, 0)} V`, c.d.voltage_v < 205 ? 'bad' : ''];
const chipBus = (c) => ['400 V bus', `${fmt(c.d.bus_f_hz, 2)} Hz · ${fmt(c.d.bus_v_v, 1)} V`, c.d.pcc_breaker !== 'CLOSED' ? 'ok' : ''];
const chipTrip = (c) => ['Trip latency', c.d.trip_count ? fmtUs(c.d.last_trip_us) : '—', c.d.trip_count ? (c.d.last_trip_us < c.budget ? 'ok' : 'bad') : ''];
const fmtP = (p) => (p === null ? '—' : p === Infinity ? '∞' : `≤ ${p} µs`);
const camera = (n) => () => setCamera(n);
const DEMO_STAGES = [
  { t0: 0, t1: 8, window: '0–8 s', tone: 'good', title: 'Normal grid-tied operation',
    text: (c) => `The utility and ${fmt(c.f?.der.pvP ?? 0, 0)} kW of rooftop PV share the hospital and EV load. <code>protection_relay</code> evaluates every 1 ms sample at <b>SCHED_FIFO 30</b> on a QNX fixed-priority channel.`,
    chips: (c) => [chipF(c), ['PV', `${fmt(c.f?.der.pvP ?? 0, 0)} kW`, ''], ['Utility import', `${fmt(Math.max(0, c.f?.pcc.p ?? 0), 0)} kW`, '']],
    cues: [{ at: 0, run: () => { demoReset(); camera('cinematic')(); } }] },
  { t0: 8, t1: 16, window: '8–16 s', tone: 'warning', title: 'Cloud-cover solar sag',
    text: (c) => `Irradiance falls to 35 % and the utility sags to <b>49.55 Hz / 216 V</b>. That is inside the alarm band, so the relay alarms but does not trip. The BESS discharges ${fmt(Math.max(0, c.f?.der.bessP ?? 0), 0)} kW (frequency-watt support) to hold the bus.`,
    chips: (c) => [chipF(c), ['PV', `${fmt(c.f?.der.pvP ?? 0, 0)} kW`, 'warn'], ['BESS', `${fmtSigned(c.f?.der.bessP ?? 0, 0)} kW`, (c.f?.der.bessP ?? 0) > 1 ? 'ok' : ''], ['Relay', c.d.protection || '—', c.d.protection === 'WARNING' ? 'warn' : '']],
    cues: [{ at: 0, run: () => { $('[data-scn="2"]').click(); camera('der')(); } }] },
  { t0: 16, t1: 24, window: '16–24 s', tone: 'stress', title: 'QNX RTOS stress injection',
    text: (c) => `Four CPU-hog threads at priority 10 pin every core${c.cpu !== null ? ` (peak ${c.cpu} %)` : ''}. The relay is <b>SCHED_FIFO 30</b>, so the kernel preempts the hogs the moment a sample arrives: p99.9 stays ${fmtP(c.p999)}, inside the ${c.budget} µs budget.`,
    chips: (c) => [['CPU hogs', `${c.d.cpu_hogs || 0} × prio 10`, c.d.cpu_hogs ? 'warn' : ''], ['p99.9', fmtP(c.p999), c.p999 !== null && c.p999 <= c.budget ? 'ok' : 'bad'], ['max', `${fmt(c.d.ipc_lat_max_us, 1)} µs`, c.d.ipc_lat_max_us < c.budget ? 'ok' : 'bad'], ['Relay', `${c.d.relay_policy || 'SCHED_FIFO'} ${c.d.relay_priority ?? 30}`, 'ok']],
    cues: [{ at: 0, run: () => { $('[data-scn="1"]').click(); setHogs(true); camera('pcc')(); } }] },
  { t0: 24, t1: 35, window: '24–35 s', tone: 'critical', title: 'Utility grid blackout: island in microseconds',
    text: (c) => (c.d.trip_count
      ? `The utility is collapsing at −2.40 Hz/s. The instantaneous <b>${causeText(c.d.last_trip_cause)}</b> stage opened the PCC <b>${fmtUs(c.d.last_trip_us)}</b> after the sample, with the hogs still running. The EV bay was shed, and PV + BESS switched to grid-forming: the bus is back at <b>${fmt(c.d.bus_v_v, 1)} V / ${fmt(c.d.bus_f_hz, 2)} Hz</b> while the utility stays at ${fmt(c.d.voltage_v, 0)} V / ${fmt(c.d.frequency_hz, 2)} Hz.`
      : 'The utility collapses: frequency falls at −2.40 Hz/s and voltage drops towards 182 V…'),
    chips: (c) => [chipTrip(c), chipF(c), chipBus(c), ['EV bay', c.d.ev_load === 'SHED' ? 'SHED · 0 kW' : 'ON', c.d.ev_load === 'SHED' ? 'bad' : ''], ['Hospital', c.d.critical_load === 'SHED' ? 'LOST' : 'ENERGIZED', 'ok']],
    cues: [{ at: 0, run: () => { $('[data-scn="3"]').click(); camera('pcc')(); } }, { at: 3.2, run: camera('hospital') }, { at: 7.5, run: camera('der') }] },
  { t0: 35, t1: 45, window: '35–45 s', tone: 'sync', title: 'Utility restored: synchroscope phase-lock',
    text: (c) => (c.d.pcc_breaker === 'CLOSED'
      ? `<b>Phase locked, PCC re-closed.</b> The synchronizer slewed the inverter until Δθ < 2°, Δf < ${S().sync_df_hz} Hz and ΔV < ${S().sync_dv_v} V, then closed without a transient. The EV bay is back on.`
      : `The utility returns. ${c.d.sync_state === 'SYNCING' && c.d.sync_ok ? 'The synchronizer is slewing the grid-forming inverter phase towards the utility' : 'The synchronizer is armed and waits until the utility holds steady for 100 ms'}: Δθ <b>${fmtSigned(c.d.dtheta_deg, 1)}°</b>, slip ${fmtSigned(c.d.sync_df_hz, 3)} Hz.`),
    chips: (c) => [['Δθ', `${fmtSigned(c.d.dtheta_deg, 1)}°`, Math.abs(c.d.dtheta_deg) < S().sync_dtheta_deg ? 'ok' : 'warn'], ['Δf', `${fmtSigned(c.d.sync_df_hz, 3)} Hz`, Math.abs(c.d.sync_df_hz) < S().sync_df_hz ? 'ok' : 'warn'], ['ΔV', `${fmtSigned(c.d.sync_dv_v, 1)} V`, Math.abs(c.d.sync_dv_v) < S().sync_dv_v ? 'ok' : 'warn'], ['PCC', c.d.pcc_breaker === 'CLOSED' ? 'CLOSED' : 'OPEN', c.d.pcc_breaker === 'CLOSED' ? 'ok' : 'bad']],
    cues: [{ at: 0, run: () => { setHogs(false); $('[data-scn="1"]').click(); camera('pcc')(); } }, { at: 1.2, run: () => doAction('sync_reclose') }, { at: 8.6, run: camera('overview') }] },
];

function setHogs(on) {
  const h = $('#hogs-on');
  if (h.checked === on) { control('hogs', { on }); return; }
  h.checked = on; h.dispatchEvent(new Event('change'));
}

function demoReset() {
  closeInspector();
  $('#custom-on').checked = false;
  if ($('#whatif-on').checked) { $('#whatif-on').checked = false; $('#whatif-on').dispatchEvent(new Event('change')); }
  sl('pv').value = CLEAR_PV; setOut('pv');
  setSliders(50, 230, 0);
  if (app.source === 'sim') {
    sim.control('demo_reset');
    app.prev = null; app.histBaseline = null;
    view.reset();
    events.add('INFO', 'Guided walkthrough started (simulator reset to grid-tied normal)', { source: 'SIM' });
  } else {
    control('scenario', { value: 1 }); control('pv', { value: CLEAR_PV }); setHogs(false);
    if (app.d && app.d.pcc_breaker !== 'CLOSED') doAction('sync_reclose');
    events.add('INFO', 'Guided walkthrough started on the live QNX target', { source: 'LIVE' });
  }
}

const demo = new GuidedDemo($('#demo-banner'), {
  stages: DEMO_STAGES, total: 45, context: demoContext,
  onStart: () => { app.islandSnap = null; document.body.classList.add('demo-on'); $('#demo-btn').classList.add('on'); $('#demo-btn span').textContent = 'Stop Demo'; setTimeout(updateFocusRect, 400); },
  onStop: (finished) => {
    document.body.classList.remove('demo-on');
    $('#demo-btn').classList.remove('on'); $('#demo-btn span').textContent = finished ? 'Replay Demo' : 'Guided Demo';
    if (!finished) setCamera('overview');
    setTimeout(updateFocusRect, 400);
  },
  summary: () => {
    const d = app.d || {};
    const isl = app.islandSnap;
    return `Trip in <b>${d.trip_count ? fmtUs(d.last_trip_us) : '—'}</b> with four CPU hogs running.${isl ? ` PV + BESS held the bus at <b>${fmt(isl.v, 1)} V / ${fmt(isl.f, 2)} Hz</b> while the utility sat at ${fmt(isl.gv, 0)} V / ${fmt(isl.gf, 2)} Hz.` : ''} The PCC then re-closed phase-locked${d.reclose_count ? '' : ' (pending)'}. Click any asset to inspect it, or press <kbd>G</kbd> to replay.`;
  },
});
function toggleDemo() { if (demo.running) demo.stop(); else demo.start(); }
$('#demo-btn').addEventListener('click', toggleDemo);

// ---------------------------------------------------------------------------
// Main loop: 60 FPS simulator, 10 Hz HUD, 5 Hz live polling
// ---------------------------------------------------------------------------
async function pollLive() {
  if (app.fetching) return;
  app.fetching = true;
  app.lastFetch = performance.now();
  try {
    const body = await bridge.telemetry(2500);
    if (body.live && body.data) { app.liveFailures = 0; app.liveError = ''; ingest(body.data, 'LIVE'); }
    else { app.liveFailures += 1; app.liveError = body.error || 'QNX target offline'; }
  } catch (e) {
    app.liveFailures += 1;
    app.liveError = e.name === 'AbortError' ? 'bridge timeout' : e.message;
  } finally { app.fetching = false; }
  if (app.liveFailures >= 4 && bridge.pref === 'auto') switchSource('sim', `Live target unavailable (${app.liveError}). Using the 3D simulator`);
  else if (app.liveFailures > 0) renderSourceUi();
}

function loop(now) {
  demo.tick();
  synchro.frame(now);
  if (app.source === 'sim') {
    sim.tick(now);
    if (now - app.lastIngest >= 100) { app.lastIngest = now; ingest(sim.snapshot(), 'SIM'); }
    if (bridge.pref === 'auto' && now - app.lastProbe > (ON_VERCEL && !bridge.base ? 60000 : 6000)) probe();
  } else if (now - app.lastFetch >= 200) {
    pollLive();
  }
  requestAnimationFrame(loop);
}

window.addEventListener('resize', debounce(() => Object.values(charts).forEach((c) => c.draw()), 120));
renderSourceUi();
events.add('INFO', `Digital twin started${ON_VERCEL ? ' on Vercel' : ''}. Press ▶ Guided Demo (G) for the 45 s walkthrough, or click any 3D asset to inspect it`, { source: 'UI' });
if (bridge.pref !== 'sim') {
  probe(true).then((ok) => { if (!ok && bridge.pref === 'live') { switchSource('live'); } });
}
requestAnimationFrame(loop);
