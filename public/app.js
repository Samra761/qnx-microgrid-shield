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
import { $, $$, fmt, fmtSigned, fmtUs, toast, debounce, escapeHtml, store } from './assets/js/util.js';
import { MicrogridSim } from './assets/js/sim.js';
import { Bridge } from './assets/js/bridge.js';
import { TimeView, StripChart, histPercentile } from './assets/js/charts.js';
import { Synchroscope } from './assets/js/sync.js';
import { EventLog } from './assets/js/events.js';
import { computeFlow, stepSoc } from './assets/js/powerflow.js';
import { buildCapture, CaptureModal } from './assets/js/comtrade.js';
import { Soundscape, Narrator, isMaleVoice } from './assets/js/audio.js';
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
const voice = new Narrator();
let twin = null;
// Audio preference: narration + soundscape switch on automatically with the judge demo
// unless the visitor muted them (remembered across visits).
const audioPref = { on: store.get('mgs.audio', true), pad: store.get('mgs.pad', true), voice: store.get('mgs.voice', '') };
voice.setPreferred(audioPref.voice);
const exposurePref = store.get('mgs.exposure', 1.25);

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
  // A dropped connection (CDN hiccup, a deploy switching over) fails the whole
  // module graph for this page load, so retry once with a fresh URL first.
  let mod;
  try { mod = await import('./twin/scene.js'); }
  catch (e) {
    console.warn('3D engine load failed, retrying', e);
    await new Promise((r) => setTimeout(r, 800));
    mod = await import(`./twin/scene.js?retry=${Date.now()}`);
  }
  twin = new mod.Twin($('#twin'), {
    onSelect: (id) => (id ? openInspector(id, { fly: false }) : closeInspector()),
    onFps: (f) => { $('#fps').textContent = `${Math.round(f)} fps`; },
  });
  window.mgsTwin = twin;   // handy for poking at the scene from DevTools
  twin.setExposure(exposurePref);
  twin.setLabelsAll($('#labels-all').checked);
  twin.setControlsEnabled(app.mode === 'free');
  if (app.mode === 'story') story.lockUntil = 0;
  updateFocusRect();
  // deep links for judges: #demo starts the 30 s demo, #sandbox opens free-roam
  if (location.hash === '#demo') setTimeout(() => setMode('demo'), 600);
  else if (location.hash === '#sandbox' || location.hash === '#free') setMode('free');
  if (app.d) twin.setState(app.d, app.flow, app.settings);
}

loadTwin().then(() => {
  try { sessionStorage.removeItem('mgs.twinReload'); } catch { /* ignore */ }
  $('#loader').classList.add('done');
  setTimeout(() => $('#loader').remove(), 800);
}).catch((e) => {
  console.error(e);
  // network-type failure: reload the page once (a fresh page gets a fresh module map)
  const netFail = /fetch|import|network|load/i.test(String(e && e.message));
  let reloaded = false;
  try { reloaded = sessionStorage.getItem('mgs.twinReload') === '1'; } catch { /* ignore */ }
  if (netFail && !reloaded) {
    try { sessionStorage.setItem('mgs.twinReload', '1'); } catch { /* ignore */ }
    $('#loader-text').textContent = 'Network hiccup loading the 3D engine, reloading…';
    setTimeout(() => location.reload(), 700);
    return;
  }
  $('#loader-text').innerHTML = `3D engine unavailable (${escapeHtml(e.message || e)}).<br>The controls still work. <button class="btn primary" id="twin-retry">Retry</button> or <a href="/classic">open the classic console</a>.`;
  $('#twin-retry')?.addEventListener('click', () => { try { sessionStorage.removeItem('mgs.twinReload'); } catch { /* ignore */ } location.reload(); });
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

// Drawers start closed so the twin gets the whole viewport; the top-bar
// Controls / Telemetry pills slide one open at a time on small screens.
function syncDockClasses() {
  const lOpen = !$('#dock-left').classList.contains('collapsed');
  const rOpen = !$('#dock-right').classList.contains('collapsed');
  document.body.classList.toggle('left-collapsed', !lOpen);
  document.body.classList.toggle('right-collapsed', !rOpen);
  $('#ctl-btn').setAttribute('aria-pressed', String(lOpen));
  $('#tel-btn').setAttribute('aria-pressed', String(rOpen));
  $('#dock-left').inert = !lOpen;
  $('#dock-right').inert = !rOpen;
  setTimeout(updateFocusRect, 420);
}
function setDrawer(id, open) {
  const dock = $(`#${id}`);
  if (open && app.mode === 'story') setMode('free', { fly: false });
  if (open && window.innerWidth < 860) {                       // phones: one sheet at a time
    const other = id === 'dock-left' ? '#dock-right' : '#dock-left';
    $(other).classList.add('collapsed');
  }
  dock.classList.toggle('collapsed', !open);
  syncDockClasses();
  if (open && id === 'dock-right') requestAnimationFrame(() => Object.values(charts).forEach((c) => c.draw()));
}
const toggleDrawer = (id) => setDrawer(id, $(`#${id}`).classList.contains('collapsed'));
const closeDrawers = () => { setDrawer('dock-left', false); setDrawer('dock-right', false); };

// Drawers and floating cards sit under the top bar whatever its height.
function updateHudTop() {
  const hb = $('.hud-top').getBoundingClientRect();
  document.documentElement.style.setProperty('--hud-top', `${Math.round(hb.bottom + 10)}px`);
}
// Free screen area for the 3D focus point: between any open drawers, below the
// top bar, above the bottom dock. Corner cards (demo callout, synchroscope)
// only nudge the focus point up a little so the camera framing stays central.
function updateFocusRect() {
  if (!twin) return;
  const W = window.innerWidth;
  const hb = $('.hud-top').getBoundingClientRect().bottom;
  const dockTop = $('#dock-pill').getBoundingClientRect().top || window.innerHeight;
  if (W < 860) {                          // phone: the strip between the top bar and the bottom dock / sheet
    let y1 = dockTop;
    for (const id of ['#dock-left', '#dock-right', '#demo-banner']) {
      const el = $(id);
      if (el.hidden || el.classList.contains('collapsed') || (id === '#demo-banner' && !el.classList.contains('on'))) continue;
      y1 = Math.min(y1, el.getBoundingClientRect().top);
    }
    twin.setFocusRect({ x0: 0, x1: W, y0: hb, y1: Math.max(hb + 120, y1) });
    return;
  }
  if (app.mode === 'story') {
    const card = $('#story .story-card.active');
    const cr = card ? card.getBoundingClientRect() : null;
    twin.setFocusRect({ x0: cr && cr.width ? Math.min(cr.right + 12, W * 0.55) : 0, x1: W - 70, y0: hb, y1: dockTop });
    return;
  }
  const L = $('#dock-left'); const R = $('#dock-right');
  const x0 = L.classList.contains('collapsed') ? 0 : L.getBoundingClientRect().right + 8;
  let x1 = R.classList.contains('collapsed') ? W : R.getBoundingClientRect().left - 8;
  const insp = $('#inspector');
  if (!insp.hidden) x1 = Math.min(x1, insp.getBoundingClientRect().left - 8);
  let y1 = dockTop - 8;
  for (const el of [$('#synchro-hud'), $('#demo-banner')]) {
    if (el.hidden || !el.classList.contains('on')) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 20) y1 = Math.min(y1, r.top + (dockTop - r.top) * 0.45);
  }
  twin.setFocusRect({ x0, x1: Math.max(x0 + 240, x1), y0: hb + 8, y1: Math.max(hb + 168, y1) });
}
new ResizeObserver(() => { updateHudTop(); updateFocusRect(); }).observe($('.hud-top'));
window.addEventListener('resize', debounce(updateFocusRect, 150));
updateHudTop();
syncDockClasses();
$$('[data-collapse]').forEach((b) => b.addEventListener('click', () => setDrawer(b.dataset.collapse, false)));
$('#ctl-btn').addEventListener('click', () => toggleDrawer('dock-left'));
$('#tel-btn').addEventListener('click', () => toggleDrawer('dock-right'));

// Scene brightness + 3D tags (Controls drawer)
$('#exposure').value = exposurePref;
$('#out-exposure').textContent = Number(exposurePref).toFixed(2);
$('#exposure').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('#out-exposure').textContent = v.toFixed(2);
  if (twin) twin.setExposure(v);
  store.set('mgs.exposure', v);
});
$('#labels-all').addEventListener('change', (e) => { if (twin) twin.setLabelsAll(e.target.checked); });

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
  control('scenario', { value: s.id, ...(s.id === 1 && app.fastRestore ? { fast: true } : {}) });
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
// "?" shortcuts popover
const helpPop = $('#help-pop');
function toggleHelp(open = helpPop.hidden) {
  helpPop.hidden = !open;
  $('#help-btn').setAttribute('aria-expanded', String(open));
  if (open) togglePop(false);
}
$('#help-btn').addEventListener('click', (e) => { e.stopPropagation(); toggleHelp(); });
document.addEventListener('click', (e) => { if (!helpPop.hidden && !helpPop.contains(e.target) && e.target.id !== 'help-btn') toggleHelp(false); });
$('#ev-csv').addEventListener('click', () => events.exportCsv());
$('#ev-json').addEventListener('click', () => events.exportReport(reportContext()));
$('#ev-capture').addEventListener('click', () => app.captures.length && openCapture(app.captures[app.captures.length - 1].id));

function setCamera(name) {
  if (app.mode === 'story') setMode('free', { fly: false });   // a camera preset leaves the scroll story
  $$('.cam-pills [data-cam]').forEach((x) => x.classList.toggle('on', x.dataset.cam === name));
  if (twin) twin.flyTo(name);                                  // also shows that asset's 3D tag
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
  else if (k === 'v') toggleVoice();
  else if (k === '[') toggleDrawer('dock-left');
  else if (k === ']') toggleDrawer('dock-right');
  else if (k === '?' || (k === '/' && e.shiftKey)) toggleHelp();
  else if (k === 'escape') {
    if (!$('#proof-modal').hidden) closeProof();
    else if (!helpPop.hidden || !pop.hidden) { toggleHelp(false); togglePop(false); }
    else if (demo.running) demo.stop();
    else if (!$('#inspector').hidden) closeInspector();
    else closeDrawers();
  }
  else if (app.mode === 'story' && ['arrowdown', 'pagedown', ' '].includes(k)) { e.preventDefault(); storyStep(1); }
  else if (app.mode === 'story' && ['arrowup', 'pageup'].includes(k)) { e.preventDefault(); storyStep(-1); }
});

// ---------------------------------------------------------------------------
// Source selection
// ---------------------------------------------------------------------------
const pop = $('#bridge-pop');
function togglePop(open = pop.hidden) {
  pop.hidden = !open;
  if (open && !helpPop.hidden) toggleHelp(false);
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
  $('#sim-label').textContent = ON_VERCEL ? 'VERCEL SIM' : 'BROWSER SIM';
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
    if (twin && demo.running) twin.slowMo(0.3, 0.8);
    lockoutFlash();                                   // red screen-edge flash on every fault trip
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
    app.lastLockout = { dtheta: d.dtheta_deg, reasons };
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

  // top bar: short status word, full detail on hover
  let kind = 'good'; let text = 'NORMAL'; let detail = 'Grid-tied, all protection stages quiet';
  if (d.comms_loss) { kind = 'warning'; text = 'LINK LOST'; detail = 'Relay watchdog: telemetry lost > 100 ms, breaker state held'; }
  else if (d.protection === 'TRIPPED') {
    kind = 'critical'; text = d.sync_state === 'SYNCING' ? 'SYNCING' : 'ISLANDED';
    detail = d.sync_state === 'SYNCING' ? 'Islanded after a trip, synchronizer slewing the island' : `Tripped (${causeText(d.last_trip_cause)}): PCC open, islanded on PV + BESS`;
  } else if (d.protection === 'ISLANDED') { kind = 'island'; text = 'ISLANDED'; detail = 'Operator islanding: PCC opened without a fault'; }
  else if (d.protection === 'WARNING') {
    kind = 'warning'; text = 'ALARM';
    detail = (d.pickup_active || []).length ? `Pickup ${(d.pickup_active || []).map((x) => STAGE_SHORT[x]).join(' ')}: definite-time timer running` : 'Alarm band: grid degraded, no trip';
  }
  $('#state-pill').dataset.kind = kind;
  $('#state-pill').title = detail;
  document.body.classList.toggle('islanded', d.pcc_breaker !== 'CLOSED');
  // red pulsing screen-edge alarm while islanded after a fault, amber while alarming / synchronizing
  const tripped = d.protection === 'TRIPPED';
  document.body.classList.toggle('alarm-trip', tripped && d.sync_state !== 'SYNCING');
  document.body.classList.toggle('alarm-warn', d.protection === 'WARNING' || (tripped && d.sync_state === 'SYNCING'));
  $('#state-text').textContent = text;
  $('#hdr-latency').textContent = d.trip_count ? fmtUs(d.last_trip_us) : '— µs';
  const bud = $('#hdr-budget');
  const src = d.simulated ? 'model' : 'ClockCycles()';
  bud.textContent = d.trip_count ? `${d.last_trip_us < budget ? '✓' : '✗'} ${d.simulated ? 'model' : 'live'}` : (d.simulated ? 'model' : 'live');
  bud.title = d.trip_count ? `${d.last_trip_us < budget ? 'inside' : 'over'} the ${budget} µs budget · ${src}` : `budget ${budget} µs · ${src}`;
  bud.className = `budget ${d.trip_count ? (d.last_trip_us < budget ? 'ok' : 'bad') : ''}`;
  const pol = d.relay_policy || 'SCHED_FIFO';
  $('#sched-badge').textContent = `QNX 8.0 · ${pol.replace('SCHED_', '')} ${d.relay_priority ?? 30}`;
  $('#sched-badge').parentElement.classList.toggle('demoted', pol !== 'SCHED_FIFO');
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
  if (demo.running && d.pcc_breaker !== 'CLOSED' && d.protection === 'TRIPPED' && d.voltage_v < 210) app.islandSnap = { v: d.bus_v_v, f: d.bus_f_hz, gv: d.voltage_v, gf: d.frequency_hz };
  sound.update({ busF: d.bus_f_hz, loadKw: flow.load.p, islanded: d.pcc_breaker !== 'CLOSED', warning: d.protection === 'WARNING' });
  demo.refresh();
  renderStory(d, flow);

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

// ---- Voice & audio ------------------------------------------------------------
// One top-bar toggle drives narration + soundscape together; the Controls
// drawer has the individual switches. All of it must start inside a user
// gesture, which is why the demo button calls enableAudio() synchronously.
function renderAudioUi() {
  const any = voice.on || !sound.muted;
  const b = $('#voice-btn');
  b.setAttribute('aria-pressed', String(any));
  $('#voice-label').textContent = any ? 'Voice On' : 'Voice Off';
  b.title = any ? `Voice & audio on (${voice.on ? voice.voiceName : 'narration off'}). Click to mute` : 'Voice & audio off. Click for narration, 50 Hz hum and ambient pad';
  $('#opt-voice').checked = voice.on;
  $('#opt-sfx').checked = !sound.muted;
  $('#opt-pad').checked = sound.ambientOn;
  $('#voice-name').textContent = voice.supported ? voice.voiceName : 'not supported';
}
function enableAudio() {
  if (voice.supported) { voice.unlock(); voice.set(true); }
  try { sound.setAmbient(audioPref.pad); sound.setMuted(false); } catch (e) { toast(e.message, 'error'); }
  renderAudioUi();
}
function disableAudio() {
  voice.set(false);
  sound.setMuted(true);
  renderAudioUi();
}
function toggleAudio() {
  const on = !(voice.on || !sound.muted);
  audioPref.on = on; store.set('mgs.audio', on);
  if (on) { enableAudio(); voice.say(demo.running ? 'Narration on.' : 'Voice on. Press the judge demo for the guided walkthrough.'); }
  else disableAudio();
}
async function toggleSound() {
  try { await sound.setMuted(!sound.muted); } catch (e) { toast(e.message, 'error'); return; }
  if (!sound.muted) toast('Soundscape on: the 50 Hz hum follows the bus frequency', 'info', 2200);
  renderAudioUi();
}
voice.onSpeaking = (on) => sound.duck(on);
voice.onVoice = () => renderAudioUi();
// Voice picker: English voices, best male narrators first. Remembered per browser.
function renderVoiceList(list = voice.voices) {
  const sel = $('#voice-select');
  const opt = (v) => `<option value="${escapeHtml(v.name)}">${escapeHtml(v.name.replace(/^Microsoft /, '').replace(/ - English.*$/, ''))}</option>`;
  const male = list.filter(isMaleVoice); const other = list.filter((v) => !isMaleVoice(v));
  sel.innerHTML = '<option value="">Best available male voice</option>'
    + (male.length ? `<optgroup label="Male narrators">${male.map(opt).join('')}</optgroup>` : '')
    + (other.length ? `<optgroup label="Other voices">${other.map(opt).join('')}</optgroup>` : '');
  sel.value = list.some((v) => v.name === audioPref.voice) ? audioPref.voice : '';
}
voice.onVoices = (list) => renderVoiceList(list);
renderVoiceList();
$('#voice-select').addEventListener('change', (e) => {
  audioPref.voice = e.target.value;
  store.set('mgs.voice', audioPref.voice);
  voice.setPreferred(audioPref.voice);
  renderAudioUi();
  if (!voice.on) { voice.unlock(); voice.set(true); }
  voice.say('This is your Q N X Microgrid Shield narrator.', { interrupt: true });
});
let blockedToastShown = false;
voice.onBlocked = () => {
  renderAudioUi();
  if (!blockedToastShown) { blockedToastShown = true; toast('Click 🔊 Voice to hear the narration (the browser needs a click first)', 'info', 5000); }
};
$('#voice-btn').addEventListener('click', toggleAudio);
$('#opt-voice').addEventListener('change', (e) => { if (e.target.checked) voice.unlock(); voice.set(e.target.checked); renderAudioUi(); });
$('#opt-sfx').addEventListener('change', (e) => { if (e.target.checked === sound.muted) toggleSound(); });
$('#opt-pad').addEventListener('change', (e) => { audioPref.pad = e.target.checked; store.set('mgs.pad', e.target.checked); sound.setAmbient(e.target.checked); renderAudioUi(); });
renderAudioUi();

function demoContext() {
  const d = app.d || {}; const f = app.flow;
  const counts = histCounts();
  const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  return { d, f, p999: histPercentile(edges, counts, 0.999), budget: S().latency_budget_us || 20,
    cpu: Array.isArray(d.cpu) && d.cpu.length ? Math.round(Math.max(...d.cpu) * 100) : null,
    sim: d.simulated, lockout: app.lastLockout };
}
const chipF = (c) => ['Utility', `${fmt(c.d.frequency_hz, 2)} Hz · ${fmt(c.d.voltage_v, 0)} V`, c.d.voltage_v < 205 ? 'bad' : ''];
const chipBus = (c) => ['400 V bus', `${fmt(c.d.bus_f_hz, 2)} Hz · ${fmt(c.d.bus_v_v, 1)} V`, c.d.pcc_breaker !== 'CLOSED' ? 'ok' : ''];
const chipTrip = (c) => ['Trip latency', c.d.trip_count ? fmtUs(c.d.last_trip_us) : '—', c.d.trip_count ? (c.d.last_trip_us < c.budget ? 'ok' : 'bad') : ''];
const chipSrc = (c) => (c.sim ? ['Source', 'SIM · modelled µs', 'warn'] : ['Source', 'LIVE QNX · ClockCycles()', 'ok']);
const fmtP = (p) => (p === null ? '—' : p === Infinity ? '∞' : `≤ ${p} µs`);
const camera = (n) => () => setCamera(n);

// ---- AI judge cursor: glides to a control, clicks it -----------------------
const aiCursor = $('#ai-cursor');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function aiClick(target) {
  const el = typeof target === 'string' ? $(target) : target;
  if (!el || !demo.running) return;
  if (el.closest('.dock.collapsed')) { el.click(); return; }      // drawers stay closed during the demo
  const body = el.closest('.dock-body');
  if (body) {
    const br = body.getBoundingClientRect(); const er = el.getBoundingClientRect();
    if (er.top < br.top + 8 || er.bottom > br.bottom - 8) { el.scrollIntoView({ block: 'center', behavior: 'instant' }); await wait(80); }
  }
  const r = el.getBoundingClientRect();
  const show = window.innerWidth >= 860 && r.width > 0;
  if (show) {
    aiCursor.classList.add('on');
    aiCursor.style.transform = `translate(${Math.round(r.left + r.width * 0.55)}px, ${Math.round(r.top + r.height * 0.55)}px)`;
    await wait(760);
    if (!demo.running) return;
    aiCursor.classList.add('press');
    el.classList.add('ai-hit');
    setTimeout(() => { aiCursor.classList.remove('press'); el.classList.remove('ai-hit'); }, 420);
  }
  el.click();
}
// Lines queue (never cut each other off); the demo clock waits at a stage
// boundary while a sentence is still finishing.
const say = (fn) => () => voice.say(typeof fn === 'function' ? fn(demoContext()) : fn);
// Show the 3D tag of the asset a stage is about (labels are hidden otherwise)
const focusTag = (id) => () => { if (twin) twin.setFocusLabel(id); };

const DEMO_STAGES = [
  { t0: 0, t1: 5, window: '0:00–0:05', tone: 'good', title: 'Nominal grid-tied baseline',
    text: () => 'A deterministic IEEE 1547 PCC islanding relay on <b>QNX Neutrino 8.0</b> at <b>SCHED_FIFO 30</b>. Power flows from the utility through the PCC to the hospital and the EV chargers.',
    chips: (c) => [['Relay', `${c.d.relay_policy || 'SCHED_FIFO'} ${c.d.relay_priority ?? 30}`, 'ok'], chipF(c), chipSrc(c)],
    cues: [{ at: 0, run: () => { demoReset(); setCamera('lowOrbit'); } },
      { at: 0.3, run: say('Q N X Microgrid Shield. An I triple E 1547 islanding relay, running on Q N X Neutrino 8, at SCHED FIFO priority 30.') },
      { at: 1.8, run: focusTag('pcc') }] },
  { t0: 5, t1: 11, window: '0:05–0:11', tone: 'warning', title: 'Cloud-cover solar sag: alarm, no nuisance trip',
    text: (c) => `Cloud transient: the utility dips to <b>${fmt(c.d.frequency_hz, 2)} Hz</b> and the PV array dims. The relay enters <b>${c.d.protection || 'ALARM'}</b> without tripping; the BESS discharges ${fmt(Math.max(0, c.f?.der.bessP ?? 0), 0)} kW to buffer the drop.`,
    chips: (c) => [['Relay', c.d.protection || '—', c.d.protection === 'WARNING' ? 'warn' : ''], chipF(c), ['PV', `${fmt(c.f?.der.pvP ?? 0, 0)} kW`, 'warn'], ['BESS', `${fmtSigned(c.f?.der.bessP ?? 0, 0)} kW`, (c.f?.der.bessP ?? 0) > 1 ? 'ok' : '']],
    cues: [{ at: 0, run: () => aiClick('[data-scn="2"]') }, { at: 0.7, run: camera('der') },
      { at: 1.0, run: say((c) => `A cloud passes and the grid dips to ${fmt(c.d.frequency_hz, 1)} hertz. The relay raises an alarm, not a nuisance trip, while the battery buffers the drop.`) }] },
  { t0: 11, t1: 17, window: '0:11–0:17', tone: 'stress', title: '100 % CPU contention: SCHED_OTHER vs SCHED_FIFO',
    text: (c) => `Four background CPU-hog threads saturate the cores${c.cpu !== null ? ` (peak ${c.cpu} %)` : ''}. The relay is SCHED_FIFO 30, so the kernel preempts them on every sample: per-frame p99.9 <b>${fmtP(c.p999)}</b>, max ${fmt(c.d.ipc_lat_max_us, 1)} µs${c.sim ? ' (modelled)' : ''}.`,
    chips: (c) => [['p99.9 per frame', fmtP(c.p999), c.p999 !== null && c.p999 <= c.budget ? 'ok' : 'bad'], ['CPU hogs', `${c.d.cpu_hogs || 0} × SCHED_OTHER`, c.d.cpu_hogs ? 'warn' : ''], ['max', `${fmt(c.d.ipc_lat_max_us, 1)} µs`, c.d.ipc_lat_max_us < c.budget ? 'ok' : 'bad'], chipSrc(c)],
    cues: [{ at: 0, run: () => aiClick($('#hogs-on').closest('label')) }, { at: 0.6, run: camera('pcc') },
      { at: 1.6, run: say((c) => `Now four C P U hog threads saturate every core. Priority 30 preemption keeps the relay's worst case at ${fmt(c.d.ipc_lat_max_us, 1)} microseconds.`) }] },
  { t0: 17, t1: 24, window: '0:17–0:24', tone: 'critical', title: 'Utility blackout: islanding in microseconds',
    text: (c) => (c.d.trip_count
      ? `Utility collapsing at −2.40 Hz/s: the <b>${causeText(c.d.last_trip_cause)}</b> stage tripped the PCC in <b>${fmtUs(c.d.last_trip_us)}</b> (${c.sim ? 'modelled' : 'ClockCycles()'}). EV load shed; PV + BESS hold the bus at <b>${fmt(c.d.bus_v_v, 1)} V / ${fmt(c.d.bus_f_hz, 2)} Hz</b> while the utility sits at ${fmt(c.d.voltage_v, 0)} V.`
      : 'Utility blackout: 48.40 Hz, 182 V, −2.40 Hz/s…'),
    chips: (c) => [chipTrip(c), chipBus(c), chipF(c), ['EV bay', c.d.ev_load === 'SHED' ? 'SHED · 0 kW' : 'ON', c.d.ev_load === 'SHED' ? 'bad' : ''], ['Hospital', c.d.critical_load === 'SHED' ? 'LOST' : 'ENERGIZED', 'ok']],
    cues: [{ at: 0, run: () => { if (twin) twin.flyTo('pcc', 0.9); aiClick('[data-scn="3"]'); } },
      { at: 1.0, run: say((c) => `Utility blackout. The P C C trips in ${c.d.trip_count ? fmt(c.d.last_trip_us, 2) : 'a few'} microseconds. E V load is shed, and solar plus battery form a 230 volt island. The hospital stays powered.`) },
      { at: 2.8, run: camera('hospital') }, { at: 5.0, run: camera('overview') }, { at: 5.1, run: focusTag('bus') }] },
  { t0: 24, t1: 30, window: '0:24–0:30', tone: 'sync', title: 'Unsafe re-close blocked → synchroscope phase-lock',
    text: (c) => (c.d.pcc_breaker === 'CLOSED' && c.d.reclose_count
      ? `<b>Phase locked, PCC re-closed safely.</b> The synchronizer slewed the inverter until Δθ < 2°, Δf < ${S().sync_df_hz} Hz and ΔV < ${S().sync_dv_v} V.`
      : `${c.lockout ? `<b>SYNC LOCKOUT: Δθ = ${fmtSigned(c.lockout.dtheta, 1)}° refused.</b> ` : 'Attempting an out-of-phase closure… '}Synchroscope: Δθ ${fmtSigned(c.d.dtheta_deg, 1)}°, slip ${fmtSigned(c.d.sync_df_hz, 3)} Hz.`),
    chips: (c) => [['Δθ phase', `${fmtSigned(c.d.dtheta_deg, 1)}°`, Math.abs(c.d.dtheta_deg) < S().sync_dtheta_deg ? 'ok' : 'warn'], ['PCC', c.d.pcc_breaker === 'CLOSED' ? 'CLOSED' : 'OPEN', c.d.pcc_breaker === 'CLOSED' ? 'ok' : 'bad'], ['Δf', `${fmtSigned(c.d.sync_df_hz, 3)} Hz`, Math.abs(c.d.sync_df_hz) < S().sync_df_hz ? 'ok' : 'warn'], ['Lockouts', String(c.d.lockout_count ?? 0), c.d.lockout_count ? 'bad' : '']],
    cues: [{ at: 0, run: async () => {
        if (twin) twin.setFocusLabel('pcc');
        await aiClick('#synchro-hud [data-act="unsafe_reclose"]');     // refused: out of phase, utility dead
        await wait(120);
        app.fastRestore = true;
        await aiClick('[data-scn="1"]');                               // utility restored
        await aiClick('#synchro-hud [data-act="sync_reclose"]');       // synchronizer engaged
      } },
      { at: 0.9, run: say((c) => `An unsafe, out of phase closure is blocked${c.lockout ? ` at ${Math.round(Math.abs(c.lockout.dtheta))} degrees` : ''}.`) },
      { at: 2.6, run: say('The synchroscope phase-locks the island, and the P C C re-closes safely. Built on Q N X 8.') },
      { at: 5.2, run: camera('overview') }] },
];

function setHogs(on) {
  const h = $('#hogs-on');
  if (h.checked === on) { control('hogs', { on }); return; }
  h.checked = on; h.dispatchEvent(new Event('change'));
}

function demoReset() {
  closeInspector();
  app.lastLockout = null;
  $('#custom-on').checked = false;
  if ($('#whatif-on').checked) { $('#whatif-on').checked = false; $('#whatif-on').dispatchEvent(new Event('change')); }
  sl('pv').value = CLEAR_PV; setOut('pv');
  setSliders(50, 230, 0);
  closeDrawers();                                   // cinema mode: the camera choreography stays unobstructed
  $('#dock-left .dock-body').scrollTop = 0;
  if (app.source === 'sim') {
    sim.control('demo_reset');
    app.prev = null; app.histBaseline = null;
    view.reset();
    events.add('INFO', '30 s judge demo started (simulator reset to grid-tied normal)', { source: 'SIM' });
  } else {
    control('scenario', { value: 1 }); control('pv', { value: CLEAR_PV }); setHogs(false);
    if (app.d && app.d.pcc_breaker !== 'CLOSED') doAction('sync_reclose');
    events.add('INFO', '30 s judge demo started on the live QNX target', { source: 'LIVE' });
  }
}

const demo = new GuidedDemo($('#demo-banner'), {
  stages: DEMO_STAGES, total: 30, context: demoContext,
  // runs synchronously inside the click / key press that starts or replays the
  // demo: the one moment the browser lets us start speech + Web Audio
  onBeforeStart: () => {
    if (app.mode !== 'demo') setMode('demo', { start: false });
    // LIVE selected but the bridge is not delivering fresh frames: commands would go
    // nowhere and nothing would trip, so run this demo on the simulator instead.
    if (app.source === 'live' && (app.liveFailures > 0 || !app.lastLiveOk || performance.now() - app.lastLiveOk > 2500)) {
      app.demoFellBack = true;
      switchSource('sim', `Live QNX target not answering${app.liveError ? ` (${app.liveError})` : ''}: running the demo on the simulator`);
    }
    if (audioPref.on) enableAudio();
    voice.stop(false);
  },
  onStart: () => {
    app.islandSnap = null;
    document.body.classList.add('demo-on');
    closeInspector();
    closeDrawers();
    toggleHelp(false); togglePop(false);
    $('#demo-btn').classList.add('on'); $('#demo-btn span').textContent = 'Stop Demo';
    setTimeout(updateFocusRect, 400);
  },
  onSkip: () => voice.stop(),
  isSpeaking: () => voice.speaking,
  onStop: (finished) => {
    app.fastRestore = false;
    if (app.demoFellBack) { app.demoFellBack = false; if (bridge.pref !== 'sim') probe(true); }   // back to LIVE once it answers
    aiCursor.classList.remove('on');
    if (!finished) voice.stop();
    setHogs(false);
    if (twin) twin.setFocusLabel(null);
    document.body.classList.remove('demo-on');
    $('#demo-btn').classList.remove('on'); $('#demo-btn span').textContent = finished ? 'Replay Demo' : '30s Judge Demo';
    if (app.mode === 'demo') setMode('free', { fly: !finished });
    setTimeout(updateFocusRect, 400);
  },
  summary: () => {
    const d = app.d || {};
    const isl = app.islandSnap;
    return `Trip in <b>${d.trip_count ? fmtUs(d.last_trip_us) : '—'}</b>${d.simulated ? ' (modelled)' : ' (ClockCycles())'} with four CPU hogs running.${isl ? ` PV + BESS held the bus at <b>${fmt(isl.v, 1)} V / ${fmt(isl.f, 2)} Hz</b> while the utility sat at ${fmt(isl.gv, 0)} V / ${fmt(isl.gf, 2)} Hz.` : ''} ${app.lastLockout ? 'An out-of-phase closure was refused, then ' : ''}the PCC re-closed phase-locked${d.pcc_breaker === 'CLOSED' ? '' : ' (synchronizing)'}. Explore the twin freely, or press <kbd>G</kbd> to replay.`;
  },
});
function toggleDemo() { if (demo.running) demo.stop(); else setMode('demo'); }
$('#demo-btn').addEventListener('click', toggleDemo);

// ---------------------------------------------------------------------------
// Experiences: scroll story · free-roam sandbox · autonomous demo
// ---------------------------------------------------------------------------
// Scroll progress p in [0,1] (a virtual 500vh track); chapters sit at STOPS and
// map onto the camera rail keyframes (u = i/4) with a smootherstep dwell.
const STOPS = [0, 0.2, 0.45, 0.7, 1];
const story = { target: 0, value: 0, lockUntil: 0, island: false, hogs: false, lastCh: -1 };
const smoother = (x) => x * x * x * (x * (x * 6 - 15) + 10);
function railU(p) {
  for (let i = 0; i < STOPS.length - 1; i++) {
    if (p <= STOPS[i + 1]) return (i + smoother((p - STOPS[i]) / (STOPS[i + 1] - STOPS[i]))) / 4;
  }
  return 1;
}

function setMode(m, { fly = true, start = true } = {}) {
  const prev = app.mode;
  app.mode = m;
  document.body.classList.toggle('mode-story', m === 'story');
  document.body.classList.toggle('mode-free', m !== 'story');
  document.body.classList.toggle('mode-demo', m === 'demo');
  $$('[data-xp]').forEach((b) => b.classList.toggle('on', b.dataset.xp === m));
  if (m === 'story') $$('.cam-pills [data-cam]').forEach((b) => b.classList.remove('on'));
  if (m !== 'demo' && demo.running) demo.stop();
  if (m !== 'story') {             // story cards keep an inline visibility: hide them so they stop catching clicks
    $$('#story .story-card').forEach((c) => { c.style.visibility = 'hidden'; c.classList.remove('active'); });
  }
  if (twin) twin.setControlsEnabled(m === 'free');
  if (m === 'story') {
    closeInspector();
    story.value = story.target = Math.min(story.target, 0.96);
    story.lockUntil = performance.now() + 1300;
    story.lastCh = -2;                                          // re-apply the chapter's 3D tag
    if (twin) {
      const u = railU(story.value);
      const pos = twin.storyPos.getPoint(u); const tgt = twin.storyTgt.getPoint(u);
      twin.flyToPose(pos, tgt, 1.2);
    }
  } else if (m === 'free') {
    if (prev === 'story') { if (twin) { twin.setHologram(0); twin.setFocusLabel(null); } }
    if (fly && prev !== 'demo') setCamera('overview');
  } else if (m === 'demo') {
    if (twin) twin.setHologram(0);
    if (start && !demo.running) demo.start();
  }
  setTimeout(updateFocusRect, 450);
}
$$('[data-xp]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.xp === 'demo' && demo.running) { demo.stop(); return; }
  setMode(b.dataset.xp);
}));
$('#cta-demo').addEventListener('click', () => setMode('demo'));
$('#cta-explore').addEventListener('click', () => setMode('free'));
$$('#story-rail [data-go]').forEach((b) => b.addEventListener('click', () => { story.target = STOPS[Number(b.dataset.go)]; }));

function storyStep(dir) {
  const i = STOPS.findIndex((x) => x > story.target + 0.01);
  const cur = i < 0 ? STOPS.length - 1 : i - 1;
  story.target = STOPS[Math.max(0, Math.min(STOPS.length - 1, cur + dir))];
}
// Wheel / touch drive the story in Story mode; in Free-Roam the same wheel zooms the camera.
window.addEventListener('wheel', (e) => {
  if (app.mode !== 'story' || e.target.closest('.modal, .popover')) return;
  e.preventDefault();
  const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * window.innerHeight : e.deltaY;
  story.target = Math.max(0, Math.min(1, story.target + px / (window.innerHeight * 4)));
}, { passive: false });
let touchY = null;
window.addEventListener('touchstart', (e) => { if (app.mode === 'story') touchY = e.touches[0].clientY; }, { passive: true });
window.addEventListener('touchmove', (e) => {
  if (app.mode !== 'story' || touchY === null || e.target.closest('.modal, .popover, .dock')) return;
  const y = e.touches[0].clientY;
  story.target = Math.max(0, Math.min(1, story.target + (touchY - y) / (window.innerHeight * 3)));
  touchY = y;
  e.preventDefault();
}, { passive: false });

// Chapter-driven scenarios (simulator only, so a scroll never commands a real target)
function storyScenarios(p) {
  if (app.source !== 'sim' || demo.running) return;
  const wantHogs = p > 0.33 && p < 0.58;
  if (wantHogs !== story.hogs) { story.hogs = wantHogs; setHogs(wantHogs); }
  if (p > 0.6 && !story.island && app.d && app.d.pcc_breaker === 'CLOSED') {
    story.island = true;
    $('[data-scn="3"]').click();
  } else if (p < 0.55 && story.island) {
    story.island = false;
    app.fastRestore = true;
    $('[data-scn="1"]').click();
    app.fastRestore = false;
    doAction('sync_reclose');
  }
}

function storyTick(dt, now) {
  if (app.mode !== 'story') return;
  story.value += (story.target - story.value) * (1 - Math.exp(-dt * 5.5));     // damped, Lenis-style
  const p = story.value;
  if (twin && now > story.lockUntil) twin.setStoryPose(railU(p));
  $('#rail-fill').style.transform = `scaleY(${p.toFixed(4)})`;
  let active = -1;
  $$('#story .story-card').forEach((card, i) => {
    const d = Math.abs(p - STOPS[i]);
    const vis = Math.max(0, 1 - d / 0.11);
    card.style.opacity = vis.toFixed(3);
    card.style.transform = window.innerWidth < 860 ? `translateY(${((p - STOPS[i]) * -160).toFixed(1)}px)` : `translateY(calc(-50% + ${((p - STOPS[i]) * -260).toFixed(1)}px))`;
    card.style.visibility = vis > 0.001 ? 'visible' : 'hidden';
    if (vis > 0.55) active = i;
    card.classList.toggle('active', vis > 0.55);
  });
  $$('#story-rail [data-go]').forEach((b, i) => b.classList.toggle('on', i === active));
  $('#scroll-hint').classList.toggle('gone', p > 0.04);
  if (twin) twin.setHologram(Math.max(0, 1 - Math.abs(p - STOPS[2]) / 0.12));
  if (active !== story.lastCh) {
    story.lastCh = active;
    setTimeout(updateFocusRect, 50);
    if (twin) twin.setFocusLabel([null, 'utility', 'pcc', 'bus', null][active] || null);   // one tag per chapter
  }
  storyScenarios(p);
  if (story.target >= 1 && p > 0.985) setMode('free', { fly: false });
}

// Live widgets inside the chapters (10 Hz)
function renderStory(d, flow) {
  if (app.mode !== 'story') return;
  const c = demoContext();
  const chip = (k, v, cls = '') => `<span class="dm-chip ${cls}"><small>${k}</small><b class="mono">${v}</b></span>`;
  $('#hero-chips').innerHTML = chip('Utility', `${fmt(d.frequency_hz, 2)} Hz · ${fmt(d.voltage_v, 1)} V`)
    + chip('Relay', `${d.relay_policy || 'SCHED_FIFO'} ${d.relay_priority ?? 30}`, 'ok')
    + chip('Last trip', d.trip_count ? fmtUs(d.last_trip_us) : 'armed', d.trip_count ? 'ok' : '')
    + chip('Source', d.simulated ? 'Browser simulator' : 'LIVE QNX QEMU', d.simulated ? 'warn' : 'ok');
  const fifo = c.p999 === null || c.p999 === Infinity ? Math.max(1, d.ipc_lat_max_us || 5) : c.p999;
  const rr = 4000;                                           // one 4 ms round-robin slice (what-if model)
  const w = (us) => `${Math.max(2, Math.min(100, (Math.log10(us + 1) / Math.log10(rr + 1)) * 100)).toFixed(1)}%`;
  $('#cmp').innerHTML = `
    <div class="cmp-row bad"><span>Time-sharing scheduler under load<small>waits up to one 4 ms round-robin slice (what-if model)</small></span><i style="--w:${w(rr)}"></i><b class="mono">≈ ${rr.toLocaleString()} µs</b></div>
    <div class="cmp-row ok"><span>QNX SCHED_FIFO 30 preemption<small>${d.simulated ? 'browser model of the relay' : 'measured on the QNX target'} · p99.9 per frame</small></span><i style="--w:${w(fifo)}"></i><b class="mono">${fmtP(c.p999)}</b></div>
    <p class="small muted">Log scale. Switch on the <i>What-if: SCHED_OTHER 10</i> toggle in the sandbox to watch the difference live.</p>`;
  $('#ipc-metrics').innerHTML = chip('p99.9 / frame', fmtP(c.p999), 'ok') + chip('max', `${fmt(d.ipc_lat_max_us, 1)} µs`, d.ipc_lat_max_us < c.budget ? 'ok' : 'bad')
    + chip('CPU hogs', `${d.cpu_hogs || 0} running`, d.cpu_hogs ? 'warn' : '') + chip('frames', (d.frames_rx ?? 0).toLocaleString());
  const open = d.pcc_breaker !== 'CLOSED';
  $('#dualbus').innerHTML = `
    <div class="bus-col util"><small>Utility 132 kV side</small><b class="mono">${fmt(d.voltage_v, 1)} V</b><b class="mono">${fmt(d.frequency_hz, 2)} Hz</b><span>${open ? 'faulted · isolated' : 'feeding the bus'}</span></div>
    <div class="bus-pcc ${open ? 'open' : ''}"><i></i><span>PCC ${open ? 'OPEN' : 'CLOSED'}</span></div>
    <div class="bus-col bus"><small>Microgrid 400 V bus</small><b class="mono">${fmt(d.bus_v_v, 1)} V</b><b class="mono">${fmt(d.bus_f_hz, 2)} Hz</b><span>${open ? 'PV + BESS grid-forming' : 'grid-tied'}</span></div>
    <div class="bus-loads">${chip('Hospital', d.critical_load === 'SHED' ? 'LOST' : 'ENERGIZED', 'ok')}${chip('EV chargers', d.ev_load === 'SHED' ? 'SHED · 0 kW' : `${fmt(flow.ev.p, 0)} kW`, d.ev_load === 'SHED' ? 'bad' : '')}</div>`;
}

// ---------------------------------------------------------------------------
// Voiceover + QNX proof modal
// ---------------------------------------------------------------------------
function toggleVoice() {          // V: narration only (the top-bar button toggles narration + soundscape)
  if (!voice.supported) { toast('This browser has no speech synthesis', 'error'); return; }
  if (!voice.on) voice.unlock();
  voice.set(!voice.on);
  renderAudioUi();
  if (voice.on) voice.say('Narration on.');
}

function closeProof() { $('#proof-modal').hidden = true; }
$('#proof-close').addEventListener('click', closeProof);
$('#proof-modal').addEventListener('click', (e) => { if (e.target.id === 'proof-modal') closeProof(); });
$$('[data-proof-src]').forEach((b) => b.addEventListener('click', () => {
  $(b.dataset.proofSrc === 'live' ? '#mode-live' : '#mode-sim').click();
  setTimeout(renderProof, 1800);
}));
$('#proof-btn').addEventListener('click', () => { $('#proof-modal').hidden = false; renderProof(); });

async function renderProof() {
  const d = app.d || {};
  const live = app.source === 'live';
  $$('[data-proof-src]').forEach((b) => b.classList.toggle('on', (b.dataset.proofSrc === 'live') === live));
  const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  $('#proof-live').innerHTML = `<table class="kv">
    ${row('Data source', live ? '<span class="ok">LIVE · /dev/microgrid over SSH</span>' : '<span class="warn">Browser simulator (no QNX kernel)</span>')}
    ${row('Relay scheduling', `${escapeHtml(d.relay_policy || '—')} priority ${d.relay_priority ?? '—'}`)}
    ${row('Frames received', (d.frames_rx ?? 0).toLocaleString())}
    ${row('Last trip', d.trip_count ? `${fmtUs(d.last_trip_us)} ${live ? '(ClockCycles())' : '(modelled)'}` : 'no trip yet')}
    ${row('Per-frame max', `${fmt(d.ipc_lat_max_us, 2)} µs`)}
    ${row('Protocol', `v${d.version ?? 2} · grid_state_t 320 B · magic MGS2`)}</table>`;
  const out = $('#proof-out');
  if (!live) {
    $('#proof-when').textContent = '';
    out.innerHTML = `<p class="proof-note">The simulator has no QNX kernel, so there is nothing to capture here. Switch to <b>LIVE QNX QEMU (SSH)</b> with <code>python dashboard\\server.py</code> running and this panel fills in with real output from the target:</p>
      <pre>uname -a
pidin -p protection_relay     # priority column shows 30f = SCHED_FIFO 30
pidin -p grid_resmgr
ls -l /dev/microgrid /dev/name/local
pidin info                    # CPU model and clock (ClockCycles() rate)
head -c 600 /dev/microgrid</pre>`;
    return;
  }
  out.innerHTML = '<p class="proof-note">Running the proof commands on the target over SSH…</p>';
  try {
    const r = await bridge.proof();
    const titles = { uname: 'uname -a', relay: 'pidin -p protection_relay', resmgr: 'pidin -p grid_resmgr', paths: 'ls -l /dev/microgrid /dev/name/local', cpu: 'pidin info', state: 'head -c 600 /dev/microgrid' };
    $('#proof-when').textContent = `captured ${new Date(r.captured_at * 1000).toLocaleTimeString()}`;
    out.innerHTML = Object.entries(titles).filter(([k]) => r.sections[k] !== undefined)
      .map(([k, t]) => `<div class="proof-sec"><span class="mono">$ ${escapeHtml(t)}</span><pre>${escapeHtml(r.sections[k].trimEnd() || '(no output)')}</pre></div>`).join('');
  } catch (e) {
    const missing = /404/.test(e.message);
    out.innerHTML = missing
      ? `<p class="proof-note bad">The bridge answered, but it has no <code>/api/proof</code> endpoint.</p>
        <p class="proof-note">Either the running <code>server.py</code> is an older copy, or the bridge URL (⚙ in the bottom dock) points at something else${ON_VERCEL && !bridge.base ? ' (it is empty, so the request went to Vercel)' : ''}. On the Windows host:</p>
        <pre>git pull
python dashboard\\server.py --allow-origin https://qnx-microgrid-shield.vercel.app</pre>
        <p class="proof-note">Live telemetry (left) is unaffected; only the command capture needs the newer bridge.</p>`
      : `<p class="proof-note bad">Could not capture proof from the target: ${escapeHtml(e.message)}.</p><p class="proof-note">Check that <code>dashboard/server.py</code> is running and that the bridge token in ⚙ matches the one it printed.</p>`;
  }
}


// ---------------------------------------------------------------------------
// Main loop: 60 FPS simulator, 10 Hz HUD, 5 Hz live polling
// ---------------------------------------------------------------------------
async function pollLive() {
  if (app.fetching) return;
  app.fetching = true;
  app.lastFetch = performance.now();
  try {
    const body = await bridge.telemetry(2500);
    if (body.live && body.data) { app.liveFailures = 0; app.liveError = ''; app.lastLiveOk = performance.now(); ingest(body.data, 'LIVE'); }
    else { app.liveFailures += 1; app.liveError = body.error || 'QNX target offline'; }
  } catch (e) {
    app.liveFailures += 1;
    app.liveError = e.name === 'AbortError' ? 'bridge timeout' : e.message;
  } finally { app.fetching = false; }
  if (app.liveFailures >= 4 && bridge.pref === 'auto') switchSource('sim', `Live target unavailable (${app.liveError}). Using the 3D simulator`);
  else if (app.liveFailures > 0) renderSourceUi();
}

let loopPrev = performance.now();
function loop(now) {
  const ldt = Math.min(0.1, (now - loopPrev) / 1000); loopPrev = now;
  storyTick(ldt, now);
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
events.add('INFO', `Digital twin started${ON_VERCEL ? ' on Vercel' : ''}. Press ▶ 30s Judge Demo (G) for the narrated walkthrough, or click any 3D asset to inspect it`, { source: 'UI' });
if (bridge.pref !== 'sim') {
  probe(true).then((ok) => { if (!ok && bridge.pref === 'live') { switchSource('live'); } });
}
requestAnimationFrame(loop);

setMode('story');
