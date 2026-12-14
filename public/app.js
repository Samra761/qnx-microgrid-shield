// Gridsentinel · 3D digital twin HUD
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
import { Soundscape, Narrator, isMaleVoice, describeVoice } from './assets/js/audio.js';
import { SynchroHud } from './assets/js/synchrohud.js';
import { GuidedDemo } from './assets/js/demo.js';

// A full refresh always starts at the opening screen: no restored scroll position and
// no section anchor left in the address (#demo is kept: it is a deliberate deep link)
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
if (location.hash && location.hash !== '#demo') {
  history.replaceState(null, '', location.pathname + location.search);
  window.addEventListener('load', () => window.scrollTo(0, 0), { once: true });   // the browser jumps to the anchor after scripts run
}
window.scrollTo(0, 0);
window.addEventListener('beforeunload', () => window.scrollTo(0, 0));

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
const audioPref = { on: store.get('mgs.audio', true), pad: store.get('mgs.pad', true), voice: store.get('mgs.voice2', '') };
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
  twin.setZoomEnabled(false);                // the mouse wheel scrolls the page
  twin.setControlsEnabled(false);
  page.zone = null;                          // re-apply the section's camera mode
  pageTick(0, performance.now(), true);
  // deep link: #demo starts the 30-second demo
  if (location.hash === '#demo') setTimeout(() => demo.start(), 600);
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

// ---------------------------------------------------------------------------
// Page layout: the 3D twin sits fixed behind the sections
// ---------------------------------------------------------------------------
document.body.classList.add('left-collapsed', 'right-collapsed');   // neutralises old drawer-relative rules
const isTouch = matchMedia('(hover: none)').matches;
// Where the 3D focus point should sit for the section in view
function updateFocusRect() {
  if (!twin) return;
  const W = window.innerWidth; const H = window.innerHeight;
  const navB = $('#nav').getBoundingClientRect().bottom;
  if (demo.running) {
    const b = $('#demo-banner').getBoundingClientRect();
    const hud = $('#synchro-hud');
    const hx = hud.classList.contains('on') && W >= 760 ? hud.getBoundingClientRect().left - 12 : W;
    twin.setFocusRect({ x0: 0, x1: hx, y0: navB + 8, y1: b.height ? b.top - 12 : H });
    return;
  }
  const z = page.zone;
  if (W < 760) {
    if (z === 'dashboard') { const r = $('#dash-view').getBoundingClientRect(); twin.setFocusRect({ x0: r.left, x1: r.right, y0: r.top + 40, y1: r.bottom }, 'both'); return; }
    const card = z === 'how' ? $('.step.on .step-card') : null;
    const y1 = card ? card.getBoundingClientRect().top - 8 : z === 'overview' ? $('#facts').getBoundingClientRect().top : H * 0.62;
    twin.setFocusRect({ x0: 0, x1: W, y0: navB, y1: Math.max(navB + 140, y1) });
    return;
  }
  if (z === 'overview') { twin.setFocusRect({ x0: Math.min(W * 0.46, 700), x1: W, y0: navB, y1: $('#facts').getBoundingClientRect().top }); return; }
  if (z === 'how') {
    const card = $('.step.on .step-card');
    const cr = card ? card.getBoundingClientRect() : null;
    twin.setFocusRect({ x0: cr ? cr.right + 16 : W * 0.4, x1: W, y0: navB, y1: H });
    return;
  }
  if (z === 'explore') {
    const al = $('.asset-list').getBoundingClientRect();
    let x1 = W;
    if (!$('#inspector').hidden) x1 = $('#inspector').getBoundingClientRect().left - 8;
    twin.setFocusRect({ x0: al.right + 16, x1: Math.max(al.right + 260, x1), y0: navB, y1: $('.view-tools').getBoundingClientRect().top - 8 });
    return;
  }
  if (z === 'dashboard') {
    const r = $('#dash-view').getBoundingClientRect();
    twin.setFocusRect({ x0: r.left + 8, x1: r.right - 8, y0: Math.max(r.top, 0) + 40, y1: Math.min(r.bottom, H) - 8 }, 'both');
    return;
  }
  twin.setFocusRect(null);
}
window.addEventListener('resize', debounce(() => { page.zone = null; }, 150));

// nav: active section + phone menu
$('#nav-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = !$('#nav-links').classList.contains('open');
  $('#nav-links').classList.toggle('open', open);
  $('#nav-menu').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if ($('#nav-links').classList.contains('open') && !e.target.closest('#nav-links')) { $('#nav-links').classList.remove('open'); $('#nav-menu').setAttribute('aria-expanded', 'false'); }
});
$$('#nav-links a').forEach((a) => a.addEventListener('click', () => $('#nav-links').classList.remove('open')));
// In-page links scroll to their section without writing #section into the address,
// so a later refresh still starts at the opening screen
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey) return;
  const el = document.getElementById(a.getAttribute('href').slice(1));
  if (!el) return;
  e.preventDefault();
  if (demo.running) demo.stop();
  glideScroll(el.getBoundingClientRect().top + window.scrollY);
});

// Digital twin explorer: assets, camera, zoom, touch rotate
$$('.asset-list [data-asset]').forEach((b) => b.addEventListener('click', () => openInspector(b.dataset.asset)));
$('#zoom-in').addEventListener('click', () => twin && twin.zoomBy(0.8));
$('#zoom-out').addEventListener('click', () => twin && twin.zoomBy(1.25));
$('#twin-touch').addEventListener('click', () => {
  const on = !document.body.classList.contains('twin-touch');
  document.body.classList.toggle('twin-touch', on);
  $('#twin-touch').setAttribute('aria-pressed', String(on));
  page.zone = null;
  if (on) toast('Drag to rotate. Tap the button again to scroll the page.', 'info', 3500);
});
$$('[data-cam2]').forEach((b) => b.addEventListener('click', () => setCamera(b.dataset.cam2)));

// Scene brightness + 3D labels (dashboard preferences)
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
$('#ev-csv').addEventListener('click', () => events.exportCsv());
$('#ev-json').addEventListener('click', () => events.exportReport(reportContext()));
$('#ev-capture').addEventListener('click', () => app.captures.length && openCapture(app.captures[app.captures.length - 1].id));

function setCamera(name) {
  $$('.cam-pills [data-cam]').forEach((x) => x.classList.toggle('on', x.dataset.cam === name));
  $$('[data-cam2]').forEach((x) => x.classList.toggle('on', x.dataset.cam2 === name));
  page.cam = name;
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
  else if (k === 'g') toggleDemo();
  else if (k === 'm') toggleSound();
  else if (k === 'v') toggleVoice();
  else if (k === 'escape') {
    if (!pop.hidden) togglePop(false);
    else if (demo.running) demo.stop();
    else if (!$('#inspector').hidden) closeInspector();
    else if (!$('#capture-modal').hidden) $('#cap-close').click();
  }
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
      if (app.source !== 'live') switchSource('live', 'Live QNX target connected');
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
  if (src === 'live') app.liveSince = performance.now();       // frames from before this switch do not count
  app.buffer = []; app.lastT = -Infinity; app.dataKey = null; app.prev = null;
  if (why) toast(why, src === 'live' ? 'good' : 'info');
  if (page.zone === 'proof') renderProof();
  renderSourceUi();
}

function applyPreference() {
  if (bridge.pref === 'sim') { switchSource('sim', 'Simulation'); return; }
  probe(true).then((ok) => {
    if (!ok && bridge.pref === 'auto') switchSource('sim');
    if (!ok && bridge.pref === 'live') { switchSource('live'); toast(`Waiting for the live bridge: ${app.liveError}`, 'error', 5000); }
  });
  renderSourceUi();
}

// What the dashboard is showing right now. Live values only count as live while fresh
// frames arrive from the QNX target; otherwise the readings are blanked, never frozen.
const STALE_MS = 1500;
function dataState() {
  if (app.source !== 'live') return 'sim';
  const fresh = app.lastLiveOk && app.lastLiveOk >= (app.liveSince || 0);
  if (!fresh) return 'waiting';
  return performance.now() - app.lastLiveOk > STALE_MS ? 'stale' : 'live';
}
function updateDataNote(force = false) {
  const st = dataState();
  const el = $('#sim-ribbon');
  const age = app.lastLiveOk ? Math.round((performance.now() - app.lastLiveOk) / 1000) : 0;
  const text = {
    sim: 'Simulation · timings modelled in your browser',
    waiting: `Connecting to the QNX target…${app.liveError ? ` (${app.liveError})` : ''}`,
    stale: `No data from the QNX target for ${age} s · readings hidden`,
    live: 'Live QNX target · measured on the target',
  }[st];
  if ($('#data-state').textContent !== text) $('#data-state').textContent = text;
  if (el.dataset.state === st && !force) return;
  el.dataset.state = st;
  el.title = st === 'sim' ? 'No QNX hardware involved: the relay runs as a model in this browser.' : st === 'live' ? 'Values come from /dev/microgrid on the QNX target through dashboard/server.py.' : 'Live values are shown only while fresh frames arrive.';
  const blank = st === 'waiting' || st === 'stale';
  document.body.classList.toggle('data-stale', blank);
  $('#hdr-budget').hidden = blank;
  if (blank) {
    ['#st-f', '#st-v', '#st-r', '#st-pcc', '#st-hosp', '#hdr-latency'].forEach((id) => { $(id).textContent = '—'; $(id).className = 'mono'; });
    $('#sched-badge').textContent = 'QNX 8.0 · no data';
    $('#state-text').textContent = 'NO DATA';
    $('#state-pill').dataset.kind = 'warning';
    $('#state-pill').title = 'Live mode is selected but no fresh telemetry is arriving from the QNX target';
  }
}

function renderSourceUi() {
  const live = app.source === 'live';
  $('#mode-live').classList.toggle('on', live);
  $('#mode-sim').classList.toggle('on', !live);
  $('#mode-live').classList.toggle('waiting', live && app.liveFailures > 0);
  updateDataNote(true);
  $('#cmd-target').textContent = live ? 'sent to: QNX target' : 'sent to: simulation';
  $('#cmd-target').classList.toggle('live', live);
  $('#whatif-on').disabled = live;
  $('#whatif-note').textContent = live ? 'Simulation only. The live relay always runs at SCHED_FIFO 30' : 'Simulation only: shows what happens without QNX priority';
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
    synchro.locked(); dashSync.locked();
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
  if (app.source === 'live' && dataState() !== 'live') return;   // never repaint stale / pre-switch data as live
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
  $('#hdr-latency').textContent = d.trip_count ? fmtUs(d.last_trip_us) : '—';
  const bud = $('#hdr-budget');
  bud.textContent = d.trip_count ? `${d.last_trip_us < budget ? 'within' : 'over'} the ${budget} µs budget · ${d.simulated ? 'simulated' : 'measured'}` : (d.simulated ? 'simulated' : 'measured');
  bud.className = d.trip_count ? (d.last_trip_us < budget ? 'ok' : 'bad') : '';
  const open = d.pcc_breaker !== 'CLOSED';
  const setStat = (id, v, cls = '') => { const el = $(id); el.textContent = v; el.className = `mono ${cls}`; };
  setStat('#st-f', `${fmt(d.frequency_hz, 2)} Hz`, d.frequency_hz < S().warn_uf_hz || d.frequency_hz > S().warn_of_hz ? 'warn' : '');
  setStat('#st-v', `${fmt(d.voltage_v, 1)} V`, d.voltage_v < S().warn_uv_v ? 'bad' : '');
  setStat('#st-r', `${fmtSigned(d.rocof_hz_s, 2)} Hz/s`, Math.abs(d.rocof_hz_s) > S().rocof_hz_s ? 'bad' : '');
  setStat('#st-pcc', open ? 'OPEN' : 'CLOSED', open ? 'bad' : 'ok');
  setStat('#st-hosp', d.critical_load === 'SHED' ? 'LOST' : 'POWERED', d.critical_load === 'SHED' ? 'bad' : 'ok');
  const pol = d.relay_policy || 'SCHED_FIFO';
  $('#sched-badge').textContent = `QNX 8.0 · ${pol.replace('SCHED_', '')} ${d.relay_priority ?? 30}`;
  $('#sched-badge').parentElement.classList.toggle('demoted', pol !== 'SCHED_FIFO');
  if (app.source === 'live') $('#mode-live').classList.toggle('waiting', app.liveFailures > 0);
  renderFacts(d, flow);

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
  $('#k-det').textContent = `p99.9 ${fmtP(p999)} · max ${fmt(d.ipc_lat_max_us, 1)} µs`;
  $('#k-ops').textContent = `${d.trip_count} · ${d.reclose_count} · ${d.lockout_count}`;

  scope.update(d, s);
  synchro.update(d, s);
  dashSync.update(d, s);
  if (demo.running && d.pcc_breaker !== 'CLOSED' && d.protection === 'TRIPPED' && d.voltage_v < 210) app.islandSnap = { v: d.bus_v_v, f: d.bus_f_hz, gv: d.voltage_v, gf: d.frequency_hz };
  sound.update({ busF: d.bus_f_hz, loadKw: flow.load.p, islanded: d.pcc_breaker !== 'CLOSED', warning: d.protection === 'WARNING' });
  demo.refresh();
  renderHow(d, flow);
  if (page.zone === 'results') renderResults(d);
  if (page.zone === 'proof' && performance.now() - (page.proofAt || 0) > 1000) { page.proofAt = performance.now(); renderProofLive(); }

  // dashboard waveforms: utility (dashed) vs 400 V bus (solid)
  if (page.zone === 'dash-data') {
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
const dashSync = new SynchroHud($('#dash-sync'), { onAction: (a) => doAction(a), inline: true });   // dashboard copy

// Display and sound settings live in a small popover in the top bar
const prefsPop = $('#prefs-pop');
function togglePrefs(open = prefsPop.hidden) {
  prefsPop.hidden = !open;
  $('#prefs-btn').setAttribute('aria-expanded', String(open));
}
$('#prefs-btn').addEventListener('click', (e) => { e.stopPropagation(); togglePrefs(); });
// right-click (or long-press) on the sound button opens the voice settings
$('#voice-btn').addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); togglePrefs(true); });
document.addEventListener('click', (e) => { if (!prefsPop.hidden && !e.target.closest('.prefs-wrap')) togglePrefs(false); });

// ---- Voice & audio ------------------------------------------------------------
// One top-bar toggle drives narration + soundscape together; the Controls
// drawer has the individual switches. All of it must start inside a user
// gesture, which is why the demo button calls enableAudio() synchronously.
function renderAudioUi() {
  const any = voice.on || !sound.muted;
  const b = $('#voice-btn');
  b.setAttribute('aria-pressed', String(any));
  $('#voice-label').textContent = any ? 'Voice On' : 'Voice Off';
  b.title = `Voice: ${voice.supported ? voice.voiceLabel : 'not supported'} · ${any ? 'click to mute' : 'click for narration and sound'} · right-click to change voice`;
  $('#opt-voice').checked = voice.on;
  $('#opt-sfx').checked = !sound.muted;
  $('#opt-pad').checked = sound.ambientOn;
  $('#voice-name').textContent = voice.supported ? `Voice: ${voice.voiceLabel}` : 'not supported';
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
  if (on) { enableAudio(); voice.say(demo.running ? 'Narration on.' : 'Voice on. Press Play demo for the guided walkthrough.'); }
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
  // browsers without speech synthesis, or whose voice list has not loaded yet
  if (!voice.supported || !list.length) {
    sel.innerHTML = `<option value="">${voice.supported ? 'Loading voices…' : 'No speech voices in this browser'}</option>`;
    sel.disabled = true;
    $('#opt-voice').disabled = !voice.supported;
    return;
  }
  sel.disabled = false;
  const opt = (v) => `<option value="${escapeHtml(v.name)}">${escapeHtml(describeVoice(v))}</option>`;
  const male = list.filter(isMaleVoice); const other = list.filter((v) => !isMaleVoice(v));
  sel.innerHTML = '<option value="">Best available male voice</option>'
    + (male.length ? `<optgroup label="Male voices on this device">${male.map(opt).join('')}</optgroup>`
      : `<optgroup label="No male voice found: other voices">${other.map(opt).join('')}</optgroup>`);
  sel.value = list.some((v) => v.name === audioPref.voice) ? audioPref.voice : '';
}
voice.onVoices = (list) => renderVoiceList(list);
renderVoiceList();
// voices that never arrive (or no English ones): say so instead of "Loading" forever
setTimeout(() => { if (voice.supported && !voice.voices.length) $('#voice-select').innerHTML = '<option value="">No English speech voices found</option>'; }, 4000);
$('#voice-select').addEventListener('change', (e) => {
  audioPref.voice = e.target.value;
  store.set('mgs.voice2', audioPref.voice);
  voice.setPreferred(audioPref.voice);
  renderAudioUi();
  if (!voice.on) { voice.unlock(); voice.set(true); }
  voice.say('This is your Grid sentinel narrator.', { interrupt: true });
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

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The demo presses the same controls a visitor would (no fake cursor)
async function press(target) {
  const el = typeof target === 'string' ? $(target) : target;
  if (!el || !demo.running) return;
  el.click();
}
// Lines queue (never cut each other off); the demo clock waits at a stage
// boundary while a sentence is still finishing.
const say = (fn) => () => voice.say(typeof fn === 'function' ? fn(demoContext()) : fn);
// Show the 3D tag of the asset a stage is about (labels are hidden otherwise)
const focusTag = (id) => () => { if (twin) twin.setFocusLabel(id); };

const DEMO_STAGES = [
  { t0: 0, t1: 5, label: 'Normal', tone: 'good',
    text: () => 'The hospital, EV chargers, solar and battery all run on the <b>utility grid</b>. The QNX relay checks it every millisecond.',
    chips: (c) => [chipF(c), ['Relay', `${c.d.relay_policy || 'SCHED_FIFO'} ${c.d.relay_priority ?? 30}`, 'ok'], chipSrc(c)],
    cues: [{ at: 0, run: () => { demoReset(); setCamera('lowOrbit'); } },
      { at: 0.3, run: say('The hospital runs on the utility grid. A Q N X relay watches it every millisecond.') },
      { at: 1.8, run: focusTag('pcc') }] },
  { t0: 5, t1: 11, label: 'Grid fails', tone: 'warning',
    text: (c) => `The grid starts to fail: <b>${fmt(c.d.frequency_hz, 2)} Hz</b>, ${fmt(c.d.voltage_v, 0)} V. Every CPU core is busy at the same time${c.cpu !== null ? ` (${c.cpu} %)` : ''}.`,
    chips: (c) => [chipF(c), ['CPU load', c.cpu !== null ? `${c.cpu} %` : `${c.d.cpu_hogs || 0} hogs`, 'warn'], ['Relay', c.d.protection || '—', c.d.protection === 'WARNING' ? 'warn' : '']],
    cues: [{ at: 0, run: () => setHogs(true) }, { at: 0.4, run: () => press('[data-scn="2"]') }, { at: 0.7, run: camera('der') },
      { at: 1.0, run: say('The grid starts to fail, and every C P U core is busy. The relay raises an alarm.') }] },
  { t0: 11, t1: 19, label: 'Relay trips', tone: 'critical',
    text: (c) => (c.d.trip_count
      ? `The relay opens the grid breaker in <b>${fmtUs(c.d.last_trip_us)}</b> (${c.sim ? 'simulated' : 'measured'}), ${c.d.last_trip_us < c.budget ? 'inside' : 'over'} the ${c.budget} µs hardware target${c.sim ? '' : ' (QEMU emulation runs slower than that target; see Limitations)'}. Real-time priority keeps it ahead of the busy cores.`
      : 'Blackout. The relay decides…'),
    chips: (c) => [chipTrip(c), [c.sim ? 'Response 99.9 % (sim)' : 'Response 99.9 % (measured)', fmtP(c.p999), c.p999 !== null && c.p999 <= c.budget ? 'ok' : 'bad'], ['Without priority', 'ms-scale spikes', 'bad'], chipSrc(c)],
    cues: [{ at: 0, run: () => { if (twin) twin.flyTo('pcc', 0.9); press('[data-scn="3"]'); } },
      { at: 1.0, run: say('Blackout. The relay trips the grid breaker with every core busy. In the QEMU benchmark, real-time priority kept the slowest waits much shorter.') }] },
  { t0: 19, t1: 24, label: 'Hospital on', tone: 'good',
    text: (c) => `Solar and battery now run the hospital on their own: <b>${fmt(c.d.bus_v_v, 1)} V · ${fmt(c.d.bus_f_hz, 2)} Hz</b>. The EV chargers are paused to save power.`,
    chips: (c) => [chipBus(c), ['Hospital', c.d.critical_load === 'SHED' ? 'LOST' : 'POWERED', c.d.critical_load === 'SHED' ? 'bad' : 'ok'], ['EV chargers', c.d.ev_load === 'SHED' ? 'paused' : 'on', c.d.ev_load === 'SHED' ? 'warn' : '']],
    cues: [{ at: 0, run: camera('hospital') }, { at: 0.2, run: focusTag('hospital') },
      { at: 0.4, run: say('The hospital stays powered from solar and battery. The E V chargers pause.') },
      { at: 3.2, run: camera('overview') }] },
  { t0: 24, t1: 30, label: 'Safe reconnect', tone: 'sync',
    text: (c) => (c.d.pcc_breaker === 'CLOSED' && c.d.reclose_count
      ? '<b>Back on the grid.</b> The relay waited until both sides were in step, then reconnected safely.'
      : `${c.lockout ? `Unsafe reconnect <b>blocked</b> at ${Math.round(Math.abs(c.lockout.dtheta))}° out of step. ` : 'Grid is back. '}Matching phase: ${fmtSigned(c.d.dtheta_deg, 1)}°.`),
    chips: (c) => [['Phase gap', `${fmtSigned(c.d.dtheta_deg, 1)}°`, Math.abs(c.d.dtheta_deg) < S().sync_dtheta_deg ? 'ok' : 'warn'], ['Grid breaker', c.d.pcc_breaker === 'CLOSED' ? 'CLOSED' : 'OPEN', c.d.pcc_breaker === 'CLOSED' ? 'ok' : 'bad'], ['Unsafe tries blocked', String(c.d.lockout_count ?? 0), c.d.lockout_count ? 'warn' : '']],
    cues: [{ at: 0, run: async () => {
        if (twin) { twin.flyTo('pcc', 1.0); twin.setFocusLabel('pcc'); }
        setHogs(false);
        await press('#sync-panel [data-act="unsafe_reclose"]');     // refused: out of phase
        await wait(120);
        app.fastRestore = true;
        await press('[data-scn="1"]');                              // grid restored
        await press('#sync-panel [data-act="sync_reclose"]');       // wait for phase match
      } },
      { at: 0.9, run: say('When the grid returns, an unsafe reconnect is blocked.') },
      { at: 2.6, run: say('The relay waits until both sides are in step, then reconnects safely.') },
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
  if (app.source === 'sim') {
    sim.control('demo_reset');
    app.prev = null; app.histBaseline = null;
    view.reset();
    events.add('INFO', '30-second demo started (simulation reset to normal)', { source: 'SIM' });
  } else {
    control('scenario', { value: 1 }); control('pv', { value: CLEAR_PV }); setHogs(false);
    if (app.d && app.d.pcc_breaker !== 'CLOSED') doAction('sync_reclose');
    events.add('INFO', '30-second demo started on the live QNX target', { source: 'LIVE' });
  }
}

const demo = new GuidedDemo($('#demo-banner'), {
  stages: DEMO_STAGES, total: 30, context: demoContext,
  // runs synchronously inside the click / key press that starts or replays the
  // demo: the one moment the browser lets us start speech + Web Audio
  onBeforeStart: () => {
    voice.ensureVoices();                         // voice list may still be loading (Chromium / Edge)
    // LIVE selected but the bridge is not delivering fresh frames: commands would go
    // nowhere and nothing would trip, so run this demo on the simulator instead.
    if (app.source === 'live' && (app.liveFailures > 0 || !app.lastLiveOk || performance.now() - app.lastLiveOk > 2500)) {
      app.demoFellBack = true;
      switchSource('sim', `Live QNX target not answering${app.liveError ? ` (${app.liveError})` : ''}: running the demo on the simulation`);
    }
    if (audioPref.on) enableAudio();
    voice.stop(false);
  },
  onStart: () => {
    app.islandSnap = null;
    document.body.classList.add('demo-on');
    closeInspector(); togglePop(false);
    $('#nav-links').classList.remove('open');
    $('#demo-btn').classList.add('on'); $('#demo-btn span').textContent = 'Stop demo';
    page.howScn = -1;
    if (twin) { twin.setControlsEnabled(true); twin.setPaused(false); twin.setHologram(0); }
    setTimeout(updateFocusRect, 400);
  },
  onSkip: () => voice.stop(),
  isSpeaking: () => voice.speaking,
  onStop: (finished) => {
    app.fastRestore = false;
    if (app.demoFellBack) { app.demoFellBack = false; if (bridge.pref !== 'sim') probe(true); }   // back to LIVE once it answers
    if (!finished) voice.stop();
    setHogs(false);
    if (twin) twin.setFocusLabel(null);
    document.body.classList.remove('demo-on');
    $('#demo-btn').classList.remove('on'); $('#demo-btn span').textContent = 'Play demo';
    page.zone = null;                                   // the page takes the camera back
    glideToStory();                                     // ...with a glide, not a jump
    setTimeout(updateFocusRect, 400);
  },
  summary: () => {
    const d = app.d || {};
    const isl = app.islandSnap;
    return `<b>The hospital never lost power.</b> Breaker opened in <b>${d.trip_count ? fmtUs(d.last_trip_us) : '—'}</b> with every core busy${d.simulated ? ' (simulated)' : ''}.${isl ? ` Solar and battery held <b>${fmt(isl.v, 0)} V</b>.` : ''}`;
  },
  summaryChips: () => '',
});
function toggleDemo() { if (demo.running) demo.stop(); else demo.start(); }
$('#demo-btn').addEventListener('click', toggleDemo);
$('#cta-demo').addEventListener('click', () => { if (!demo.running) demo.start(); });

// ---------------------------------------------------------------------------
// Page sections drive the 3D twin
// ---------------------------------------------------------------------------
// zone: which section owns the screen. overview/how → scripted camera; explore/dashboard
// → visitor controls the camera; proof/results/faq → solid sections, rendering paused.
const SECTIONS = ['overview', 'how', 'explore', 'dashboard', 'dash-data', 'proof', 'results', 'limitations', 'faq'];
const smoother = (x) => x * x * x * (x * (x * 6 - 15) + 10);
function zoneNow() {
  const mid = window.innerHeight * 0.5;
  for (const id of SECTIONS) {
    const r = document.getElementById(id).getBoundingClientRect();
    if (r.top <= mid && r.bottom > mid) return id;
  }
  return window.scrollY < 50 ? 'overview' : 'faq';
}
// Camera rail position u in [0,1]: 0 = hero, k/5 = step k (eased dwell on each step)
function howProgress() {
  const steps = $$('.step');
  const mid = window.innerHeight * 0.5;
  const c = steps.map((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; });
  let active = 0;
  c.forEach((y, i) => { if (Math.abs(y - mid) < Math.abs(c[active] - mid)) active = i; });
  // continuous position: between the hero (virtual centre one screen above step 0) and the steps
  const pts = [c[0] - window.innerHeight, ...c];
  let u = 0;
  if (mid <= pts[0]) u = 0;
  else if (mid >= pts[pts.length - 1]) u = 1;
  else for (let i = 0; i < pts.length - 1; i++) {
    if (mid >= pts[i] && mid < pts[i + 1]) { u = (i + (mid - pts[i]) / (pts[i + 1] - pts[i])) / (pts.length - 1); break; }
  }
  const first = steps[0].getBoundingClientRect().top; const last = steps[steps.length - 1].getBoundingClientRect().bottom;
  const fill = Math.max(0, Math.min(1, (mid - first) / (last - first)));
  return { u, active, fill };
}

// "How it works" scenarios: simulation only, so scrolling never commands a real target
function howScenario(step) {
  if (app.source !== 'sim' || demo.running || step === page.howScn) return;
  const prev = page.howScn; page.howScn = step;
  if (step === 1 || step === 2) setHogs(true); else setHogs(false);
  if (step === 1 && !(app.d && app.d.pcc_breaker !== 'CLOSED')) $('[data-scn="2"]').click();
  if (step >= 2 && step <= 3 && app.d && app.d.pcc_breaker === 'CLOSED') $('[data-scn="3"]').click();
  if (step === 4 || (step === 0 && prev > 0)) {
    if (app.d && (app.d.pcc_breaker !== 'CLOSED' || app.d.scenario !== 'NORMAL')) {
      const wasOpen = app.d.pcc_breaker !== 'CLOSED';
      app.fastRestore = true; $('[data-scn="1"]').click(); app.fastRestore = false;
      if (wasOpen) doAction('sync_reclose');
    }
  }
}

// Glide the camera onto the scroll-story rail at the current scroll position
function glideToStory(dur = 0.8) {
  if (!twin) return;
  twin.beginStoryBlend();
  page.blend = { t0: performance.now(), dur: dur * 1000 };
}
const page = { zone: null, cam: 'overview', howScn: -1, howActive: -1, proofAt: 0, resAt: 0, scrollAt: 0, lastFR: 0 };
function pageTick(dt, now, force = false) {
  if (demo.running) return;
  const z = zoneNow();
  const zoneChanged = z !== page.zone;
  if (zoneChanged || force) {
    const prev = page.zone; page.zone = z;
    SECTIONS.forEach((id) => document.body.classList.toggle(`sec-${id}`, id === z));
    const navId = z === 'overview' ? null : z === 'dash-data' ? 'dashboard' : z;
    $$('#nav-links a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === `#${navId}`));
    const interactive = z === 'explore' || z === 'dashboard';
    const live = interactive && (!isTouch || document.body.classList.contains('twin-touch'));
    document.body.classList.toggle('twin-live', live);
    if (twin) {
      twin.setControlsEnabled(interactive);
      twin.setPaused(z === 'dash-data' || z === 'proof' || z === 'results' || z === 'limitations' || z === 'faq');
      twin.setHologram(0);
      if (!interactive) closeInspector();
      if (interactive && prev !== 'explore' && prev !== 'dashboard') setCamera(page.cam || 'overview');
      if (z === 'overview' || z === 'how') { twin.setFocusLabel(null); page.howActive = -1; }
      // coming back up from the twin/dashboard: the free camera glides onto the story rail
      // (scrolling down into the twin already glides via setCamera)
      if ((z === 'how' || z === 'overview') && prev && prev !== 'how' && prev !== 'overview') glideToStory();
    }
    if (z === 'proof') renderProof();
    if (z === 'results') { renderResults(app.d || {}); drawHist(); }
    if (z === 'dash-data') Object.values(charts).forEach((c) => c.draw());
    if (z === 'overview' && page.howScn > 0) howScenario(0);
    // left "How it works" mid-failure (e.g. jumped via the nav): put the simulation back to normal
    if (z !== 'overview' && z !== 'how' && page.howScn >= 1 && page.howScn <= 3) howScenario(4);
    if (z !== 'how') page.howScn = z === 'overview' ? page.howScn : -1;
    updateFocusRect();
  }
  if ((z === 'overview' || z === 'how') && twin) {
    const { u, active, fill } = howProgress();
    let mix = 1;
    if (page.blend) {
      const x = Math.min(1, (now - page.blend.t0) / page.blend.dur);
      mix = 1 - (1 - x) ** 3;                                   // ease-out
      if (x >= 1) page.blend = null;
    }
    twin.setStoryPose(u, mix);
    $('#how-fill').style.transform = `scaleX(${fill.toFixed(4)})`;
    if (z === 'how' && active !== page.howActive) {
      page.howActive = active;
      $$('.step').forEach((el, i) => el.classList.toggle('on', i === active));
      twin.setFocusLabel([null, 'utility', 'pcc', 'hospital', 'pcc'][active]);
      howScenario(active);
      updateFocusRect();
    }
    if (now - page.lastFR > 250) { page.lastFR = now; updateFocusRect(); }
  } else if (z === 'dashboard' && now - page.lastFR > 120) { page.lastFR = now; updateFocusRect(); }
}

// Real values written into the page (never invented: '—' until there is data)
function overBudget(d) {
  const counts = histCounts(); const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const budget = S().latency_budget_us || 20;
  let over = 0; let n = 0;
  counts.forEach((c, i) => { n += c; if (edges[i] >= budget) over += c; });
  return { over, n };
}
function renderFacts(d) {
  const budget = S().latency_budget_us || 20;
  const sim = !!d.simulated;
  const src = $('#hf-src'); src.textContent = sim ? 'Simulated' : 'Live QNX'; src.classList.toggle('live', !sim);
  const lat = $('#hf-lat');
  lat.textContent = d.trip_count ? fmtUs(d.last_trip_us) : 'armed';
  lat.className = `mono ${d.trip_count ? (d.last_trip_us < budget ? 'ok' : 'bad') : ''}`;
  const counts = histCounts(); const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const p = histPercentile(edges, counts, 0.999);
  $('#hf-p999').textContent = fmtP(p);
  const pf = $('#hf-p999').parentElement;
  pf.querySelector('.fact-k').textContent = sim ? 'Response time, 99.9% (modelled)' : 'Response time, 99.9% (measured)';
  pf.querySelector('small').textContent = sim ? 'simulation value; live QEMU runs are slower (see Limitations)' : 'measured on the QNX target; coarse histogram bucket, not the 20 µs design target';
  const lost = d.critical_load === 'SHED'; const open = d.pcc_breaker !== 'CLOSED';
  const h = $('#hf-hosp'); h.textContent = lost ? 'LOST' : 'POWERED'; h.className = `mono ${lost ? 'bad' : 'ok'}`;
  $('#hf-hosp-note').textContent = lost ? 'critical load dropped' : open ? 'on solar + battery' : 'on the utility grid';
  const { over, n } = overBudget(d);
  const m = $('#hf-miss'); m.textContent = n ? over.toLocaleString() : '—'; m.className = `mono ${n ? (over ? 'bad' : 'ok') : ''}`;
  $('#hf-frames').textContent = `of ${n.toLocaleString()} samples`;
}

function renderHow(d, flow) {
  if (page.zone !== 'how') return;
  const c = demoContext();
  const chip = (k, v, cls = '') => `<span class="live-chip ${cls}"><small>${k}</small><b>${v}</b></span>`;
  const i = page.howActive;
  const box = $(`#hm-${i}`); if (!box) return;
  const open = d.pcc_breaker !== 'CLOSED';
  const html = [
    () => chip('Grid', `${fmt(d.frequency_hz, 2)} Hz · ${fmt(d.voltage_v, 0)} V`) + chip('Hospital', `${fmt(flow.load.p, 0)} kW`, 'ok'),
    () => chip('Grid', `${fmt(d.frequency_hz, 2)} Hz`, d.protection === 'NORMAL' ? '' : 'warn') + chip('Busy cores', c.cpu !== null ? `${c.cpu} %` : `${d.cpu_hogs || 0} hogs`, d.cpu_hogs ? 'warn' : ''),
    () => chip('Decision time', d.trip_count ? fmtUs(d.last_trip_us) : '—', d.trip_count ? (d.last_trip_us < c.budget ? 'ok' : 'bad') : '') + chip(d.simulated ? 'Response 99.9 % (sim)' : 'Response 99.9 % (measured)', fmtP(c.p999), 'ok') + chip('Source', d.simulated ? 'Simulated' : 'Live QNX', d.simulated ? 'warn' : 'ok'),
    () => chip('Hospital', d.critical_load === 'SHED' ? 'LOST' : 'POWERED', d.critical_load === 'SHED' ? 'bad' : 'ok') + chip('Island', open ? `${fmt(d.bus_v_v, 0)} V · ${fmt(d.bus_f_hz, 2)} Hz` : 'not yet') + chip('EV chargers', d.ev_load === 'SHED' ? 'paused' : 'on', d.ev_load === 'SHED' ? 'warn' : ''),
    () => chip('Phase gap', `${fmtSigned(d.dtheta_deg, 1)}°`, Math.abs(d.dtheta_deg) < S().sync_dtheta_deg ? 'ok' : 'warn') + chip('Grid breaker', open ? 'OPEN' : 'CLOSED', open ? 'warn' : 'ok'),
  ][i];
  if (html) box.innerHTML = html();
}

function renderResults(d) {
  if (!d || d.frames_rx === undefined) return;
  const sim = !!d.simulated;
  $('#r-src').textContent = sim ? 'Values from the simulation.' : 'Values measured on the live QNX target.';
  $('#cmp-src').textContent = sim ? 'Simulated' : 'Live + model';
  $('#cmp-src').classList.toggle('live', !sim);
  const counts = histCounts(); const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const p99 = histPercentile(edges, counts, 0.99); const p999 = histPercentile(edges, counts, 0.999);
  const budget = S().latency_budget_us || 20;
  const set = (id, v, cls = '') => { const el = $(id); el.textContent = v; el.className = `mono ${cls}`; };
  set('#r-lat', d.trip_count ? fmtUs(d.last_trip_us) : '—', d.trip_count ? (d.last_trip_us < budget ? 'ok' : 'bad') : '');
  set('#r-p99', fmtP(p99)); set('#r-p999', fmtP(p999));
  set('#r-max', `${fmt(d.ipc_lat_max_us, 1)} µs`, d.ipc_lat_max_us < budget ? 'ok' : 'bad');
  set('#r-frames', (d.frames_rx ?? 0).toLocaleString());
  const fifo = p999 === null || p999 === Infinity ? Math.max(1, d.ipc_lat_max_us || 5) : p999;
  const rr = 4000;                                           // one 4 ms round-robin slice (what-if model)
  const w = (us) => `${Math.max(2, Math.min(100, (Math.log10(us + 1) / Math.log10(rr + 1)) * 100)).toFixed(1)}%`;
  $('#cmp').innerHTML = `
    <div class="cmp-row ok"><span>With QNX real-time priority<small>${sim ? 'simulated relay' : 'measured on the QNX target'} · 99.9 % of samples</small></span><i style="--w:${w(fifo)}"></i><b class="mono">${fmtP(p999)}</b></div>
    <div class="cmp-row bad"><span>Without it, cores busy<small>can wait one 4 ms time slice (model)</small></span><i style="--w:${w(rr)}"></i><b class="mono">≈ ${rr.toLocaleString()} µs</b></div>
    <p class="small muted">Log scale. Try it in the dashboard: “Remove real-time priority”.</p>`;
  if (performance.now() - page.resAt > 500) { page.resAt = performance.now(); drawHist(); }
}

// Latency histogram with the budget line
function drawHist() {
  const cv = $('#r-hist'); const d = app.d || {};
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = cv.clientWidth; const H = cv.clientHeight; if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const counts = histCounts(); const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const budget = S().latency_budget_us || 20;
  const n = counts.length; if (!n) return;
  const padL = 8; const padB = 22; const bw = (W - padL * 2) / n;
  const max = Math.max(1, ...counts);
  g.font = '11px Inter, sans-serif'; g.textAlign = 'center';
  counts.forEach((c, i) => {
    const h = c ? Math.max(2, (Math.log10(c + 1) / Math.log10(max + 1)) * (H - padB - 10)) : 0;
    const x = padL + i * bw;
    g.fillStyle = edges[i] >= budget ? '#ef4444' : '#00e5f0';
    g.globalAlpha = c ? 0.9 : 0.15;
    g.fillRect(x + 1.5, H - padB - (h || 2), bw - 3, h || 2);
    g.globalAlpha = 1;
    if (i % 2 === 0 && edges[i] !== undefined) { g.fillStyle = 'rgba(200,210,235,.55)'; g.fillText(edges[i] >= 1000 ? `${edges[i] / 1000}k` : String(edges[i]), x + bw / 2, H - 6); }
  });
  const bi = edges.findIndex((e) => e >= budget);
  if (bi >= 0) {
    const x = padL + bi * bw;
    g.strokeStyle = '#fbbf24'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(x, 4); g.lineTo(x, H - padB); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#fbbf24'; g.textAlign = 'left'; g.fillText(`${budget} µs budget`, x + 6, 14);
  }
}
window.addEventListener('resize', debounce(drawHist, 150));

// Proof / results / FAQ must fit one screen below the top bar. When a screen is too short,
// scale that section's content down just enough (never below 72 %), instead of letting it
// spill under the bar or make the screen taller than the viewport.
function fitScreens() {
  if (window.innerWidth < 1061) { $$('.fit-inner').forEach((el) => { el.style.zoom = ''; }); return; }
  for (const id of ['proof', 'results', 'limitations', 'faq']) {
    const sec = document.getElementById(id); const inner = sec.querySelector('.sec-inner');
    inner.classList.add('fit-inner');
    inner.style.zoom = '';
    const cs = getComputedStyle(sec);
    const avail = window.innerHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);   // one screen, not the (possibly grown) section
    const top = inner.getBoundingClientRect().top;
    const need = Math.max(...[...inner.children].map((c) => c.getBoundingClientRect().bottom)) - top;   // real content height (flex can report less)
    if (need > avail) inner.style.zoom = String(Math.max(0.72, avail / need).toFixed(3));
  }
}
window.addEventListener('resize', debounce(fitScreens, 120));
window.addEventListener('load', fitScreens);
$$('.faq details').forEach((d) => d.addEventListener('toggle', fitScreens));
fitScreens();

// Slide-style paging: one wheel flick = one full screen (touch and keys use CSS scroll-snap)
const SNAP_SEL = '#overview, .step, #explore, #dashboard, #dash-data, #proof, #results, #limitations, #faq';
const pager = { lockUntil: 0, acc: 0, accAt: 0 };
function canScrollInside(el, dy) {
  for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (!/(auto|scroll)/.test(cs.overflowY) || el.scrollHeight <= el.clientHeight + 1) continue;
    if (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0) return true;
  }
  return false;
}
// Every slide change is the same eased glide (like a camera move), whichever screen it is.
// Native scroll-snap is paused while it runs so it cannot cut the glide short.
const GLIDE_MS = 950;
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
function glideScroll(top) {
  const root = document.documentElement;
  const from = window.scrollY; const to = Math.round(top);
  const id = (pager.glideId || 0) + 1; pager.glideId = id;
  if (Math.abs(to - from) < 2) return;
  root.style.scrollSnapType = 'none';
  const t0 = performance.now();
  const step = (now) => {
    if (pager.glideId !== id) return;                       // a newer glide took over
    const x = Math.min(1, (now - t0) / GLIDE_MS);
    window.scrollTo({ top: from + (to - from) * easeInOut(x), behavior: 'instant' });
    if (x < 1) requestAnimationFrame(step);
    else setTimeout(() => { if (pager.glideId === id) root.style.scrollSnapType = ''; }, 60);
  };
  requestAnimationFrame(step);
}
function pageTo(dir) {
  // while a slide is still gliding, count from where it is heading
  const gliding = performance.now() - (pager.lastAt || 0) < GLIDE_MS + 200 && Math.abs(window.scrollY - pager.lastTarget) > 4;
  const y = gliding ? pager.lastTarget : window.scrollY; const H = window.innerHeight;
  const go = (top) => { pager.lastTarget = Math.round(top); pager.lastAt = performance.now(); glideScroll(top); };
  const tops = $$(SNAP_SEL).map((el) => Math.round(el.getBoundingClientRect().top + window.scrollY));
  const maxY = document.documentElement.scrollHeight - H;
  // inside a section taller than the screen: move within it first
  const cur = gliding ? null : $$(SNAP_SEL).find((el) => { const r = el.getBoundingClientRect(); return r.top <= 2 && r.bottom > 2; });
  if (cur) {
    const r = cur.getBoundingClientRect();
    if (dir > 0 && r.bottom > H + 4) { go(y + Math.min(H * 0.85, r.bottom - H)); return; }
    if (dir < 0 && r.top < -4) { go(y + Math.max(-H * 0.85, r.top)); return; }
  }
  const target = dir > 0 ? tops.find((t) => t > y + 4) : [...tops].reverse().find((t) => t < y - 4);
  if (target === undefined && dir < 0) return;
  go(target === undefined ? maxY : Math.min(target, maxY));
}
function pageStep(dir) {
  const now = performance.now();
  if (now < pager.lockUntil || demo.running) return;
  pager.lockUntil = now + GLIDE_MS - 150;
  pageTo(dir);
}

// Keys: one press, one screen (form fields keep their own keys)
window.addEventListener('keydown', (e) => {
  if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest('input, select, textarea, [contenteditable]')) return;
  const down = ['ArrowDown', 'PageDown', ' '].includes(e.key) && !e.shiftKey;
  const up = ['ArrowUp', 'PageUp'].includes(e.key) || (e.key === ' ' && e.shiftKey);
  if (!down && !up) return;
  if (e.target.closest('button, summary, a') && e.key === ' ') return;     // space still presses buttons
  e.preventDefault();
  pageStep(down ? 1 : -1);
});


window.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.defaultPrevented || demo.running) return;
  if (e.target.closest('.popover, .modal, .inspector, select')) return;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * window.innerHeight : e.deltaY;
  if (Math.abs(dy) < Math.abs(e.deltaX) || canScrollInside(e.target, dy)) return;
  e.preventDefault();
  const now = performance.now();
  if (now < pager.lockUntil) { pager.lockUntil = Math.max(pager.lockUntil, now + 160); return; }   // swallow trackpad momentum
  if (now - pager.accAt > 250) pager.acc = 0;
  pager.acc += dy; pager.accAt = now;
  if (Math.abs(pager.acc) < 25) return;
  pageTo(Math.sign(pager.acc));
  pager.acc = 0; pager.lockUntil = now + GLIDE_MS - 150;                 // one flick, one slide (ignores trackpad momentum)
}, { passive: false });

// ---------------------------------------------------------------------------
// Voiceover + QNX proof
// ---------------------------------------------------------------------------
function toggleVoice() {          // V: narration only (the top-bar button toggles narration + soundscape)
  if (!voice.supported) { toast('This browser has no speech synthesis', 'error'); return; }
  if (!voice.on) voice.unlock();
  voice.set(!voice.on);
  renderAudioUi();
  if (voice.on) voice.say('Narration on.');
}

$$('[data-proof-src]').forEach((b) => b.addEventListener('click', () => {
  $(b.dataset.proofSrc === 'live' ? '#mode-live' : '#mode-sim').click();
  setTimeout(renderProof, 1800);
}));
function renderProofLive() {
  const wait = app.source === 'live' && dataState() !== 'live';
  const d = wait ? {} : (app.d || {});
  const live = app.source === 'live' && !wait;
  const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  $('#proof-live').innerHTML = `<table class="kv">
    ${row('Data source', wait ? '<span class="warn">Waiting for the live bridge (no data yet)</span>' : live ? '<span class="ok">Live · /dev/microgrid over SSH</span>' : '<span class="warn">Simulation (no QNX kernel)</span>')}
    ${row('Relay scheduling', `${escapeHtml(d.relay_policy || '—')} priority ${d.relay_priority ?? '—'}`)}
    ${row('Frames received', (d.frames_rx ?? 0).toLocaleString())}
    ${row('Last trip', d.trip_count ? `${fmtUs(d.last_trip_us)} ${live ? '(ClockCycles())' : '(simulated)'}` : 'no trip yet')}
    ${row('Per-frame max', `${fmt(d.ipc_lat_max_us, 2)} µs`)}
    ${row('Protocol', `v${d.version ?? 2} · grid_state_t 320 B · magic MGS2`)}</table>`;
}

let recordedProofP = null;
function recordedProof() {
  recordedProofP ||= fetch('/proof/qnx_live_proof.json', { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : null)).then((j) => (j && Array.isArray(j.runs) && j.runs.length ? j : null)).catch(() => null);
  return recordedProofP;
}
async function renderProof() {
  const live = app.source === 'live';
  $$('[data-proof-src]').forEach((b) => b.classList.toggle('on', (b.dataset.proofSrc === 'live') === live));
  renderProofLive();
  if (page.proofCap === app.source && live) return;            // one SSH capture per switch to live
  page.proofCap = app.source;
  setTimeout(fitScreens, 50);
  const out = $('#proof-out');
  if (!live) {
    // a real run captured with scripts/run_benchmarks.py, if one was committed
    const rec = await recordedProof();
    if (rec && app.source !== 'live') {
      const when = new Date(rec.captured_at);
      $('#proof-when').textContent = `recorded ${when.toLocaleDateString()}`;
      const rows = rec.runs.map((r) => `<tr><th>${escapeHtml(r.label.replace(/ \(`.*$/, ''))}</th><td class="mono">${r.trip_us.toFixed(2)} µs</td><td class="mono">${escapeHtml(String(r.p999_us))} / ${r.max_us.toFixed(1)} µs</td></tr>`).join('');
      out.innerHTML = `<p class="proof-note">A saved run from the QNX OS 8.0 target (not live), captured ${escapeHtml(when.toLocaleString())} with <code>scripts/run_benchmarks.py</code>.</p>
        <div class="proof-sec"><span class="mono">$ uname -a</span><pre>${escapeHtml(rec.uname)}</pre></div>
        <table class="kv rec"><tr><th>One blackout trip per run</th><td>Trip latency</td><td>Per-frame p99.9 / max</td></tr>${rows}</table>
        ${rec.runs[0]?.scheduling ? `<div class="proof-sec"><span class="mono">$ protection_relay</span><pre>relay: scheduling verified: ${escapeHtml(rec.runs[0].scheduling)}</pre></div>` : ''}`;
      fitScreens();
      return;
    }
    $('#proof-when').textContent = '';
    out.innerHTML = `<p class="proof-note">The simulation has no QNX kernel, so there is nothing to capture. Run <code>python dashboard\\server.py</code>, switch to <b>Live QNX target</b>, and this fills with real output from the target:</p>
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
    fitScreens();
  } catch (e) {
    const missing = /404/.test(e.message);
    out.innerHTML = missing
      ? `<p class="proof-note bad">The bridge answered, but it has no <code>/api/proof</code> endpoint.</p>
        <p class="proof-note">Either the running <code>server.py</code> is an older copy, or the bridge URL (⚙ in the dashboard) points at something else${ON_VERCEL && !bridge.base ? ' (it is empty, so the request went to Vercel)' : ''}. On the Windows host:</p>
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
  if (app.liveFailures >= 4 && bridge.pref === 'auto') switchSource('sim', `Live target unavailable (${app.liveError}). Using the simulation`);
  else if (app.liveFailures > 0) renderSourceUi();
}

let loopPrev = performance.now();
function loop(now) {
  const ldt = Math.min(0.1, (now - loopPrev) / 1000); loopPrev = now;
  pageTick(ldt, now);
  if (now - (app.noteAt || 0) > 250) { app.noteAt = now; updateDataNote(); }
  demo.tick();
  synchro.frame(now);
  if (page.zone === 'dashboard') dashSync.frame(now);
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
events.add('INFO', `Digital twin started${ON_VERCEL ? ' on Vercel' : ''}. Press Play demo (G) for the 30-second walkthrough, or click any 3D asset to inspect it`, { source: 'UI' });
if (bridge.pref !== 'sim') {
  probe(true).then((ok) => { if (!ok && bridge.pref === 'live') { switchSource('live'); } });
}
requestAnimationFrame(loop);

// fill the proof panels once so every screen has its final size, then fit them
renderProof();
setTimeout(fitScreens, 0);
