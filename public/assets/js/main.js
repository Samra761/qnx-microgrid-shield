// qnx-microgrid-shield control center: application wiring.
//
// Data source
//   LIVE : dashboard/server.py bridge (same origin or a configured URL/tunnel)
//          -> /api/telemetry (from /dev/microgrid over SSH), /api/control
//   SIM  : MicrogridSim running in this tab (used on Vercel or when offline)
// Both produce the /dev/microgrid v2 JSON schema; everything below is shared.

import { DEFAULT_SETTINGS, STAGES, STAGE_SHORT, SCENARIOS, SLIDERS, LAT_EDGES_US } from './config.js';
import { $, $$, fmt, fmtSigned, fmtUs, toast, debounce, escapeHtml } from './util.js';
import { MicrogridSim } from './sim.js';
import { Bridge } from './bridge.js';
import { TimeView, StripChart, LatencyHistogram, TripCurve, histPercentile } from './charts.js';
import { SingleLineDiagram } from './sld.js';
import { Synchroscope } from './sync.js';
import { EventLog } from './events.js';
import { computeFlow, stepSoc } from './powerflow.js';
import { buildCapture, CaptureModal } from './comtrade.js';

const ON_VERCEL = /\.vercel\.app$/i.test(location.hostname);
const SCN_BY_NAME = { NORMAL: 1, SOLAR_SAG: 2, UTILITY_BLACKOUT: 3, OVERFREQ_SURGE: 4, VOLTAGE_SWELL: 5, CUSTOM: 6 };

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const sim = new MicrogridSim();
const bridge = new Bridge();
const view = new TimeView();
const app = {
  source: 'sim',            // effective: 'live' | 'sim'
  liveFailures: 0,
  lastProbe: 0,
  lastFetch: 0,
  fetching: false,
  liveError: '',
  d: null,
  prev: null,
  settings: { ...DEFAULT_SETTINGS },
  buffer: [],                // [t_ms, f, v, rocof, pccOpen]
  lastT: -Infinity,
  dataKey: null,
  soc: 82,
  socWall: performance.now(),
  flow: null,
  closedFlow: null,
  tripLatencies: [],
  pendingCaptures: [],
  captures: [],
  captureSeq: 0,
  histBaseline: null,
  userTouch: { hogs: 0, whatif: 0 },
  settingsKey: '',
};

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------
const events = new EventLog($('#events'), { onCapture: (id) => openCapture(id) });
const modal = new CaptureModal($('#capture-modal'));
const scope = new Synchroscope($('#sync-panel'));
const sld = new SingleLineDiagram($('#sld'), $('#inspector'), (act) => doAction(act));
const hist = new LatencyHistogram($('#c-hist'), $('#hist-tip'));
const curves = { f: new TripCurve($('#c-curve-f')), v: new TripCurve($('#c-curve-v')) };
let curveTab = 'f';

const editable = () => app.source === 'sim';
const getData = () => app.buffer;
const S = () => app.settings;
const thresholdHandler = (th, value) => {
  if (!editable()) return;
  const v = th.sign === -1 ? Math.abs(value) : value;
  sim.control('set_setting', { key: th.key, value: +v.toFixed(th.key.endsWith('_v') ? 1 : 2) });
};
const mkChart = (id, o) => new StripChart($(`#c-${id}`), {
  ...o, view, getData, editable, onThreshold: thresholdHandler, tip: $(`#c-${id}`).parentElement.querySelector('.tip'),
});
const charts = {
  f: mkChart('f', { idx: 1, unit: 'Hz', dp: 3, min: 47.5, max: 51.5, ticks: [48, 49, 50, 51], dragStep: 0.01,
    thresholds: () => [
      { key: 'of2_hz', value: S().of2_hz, kind: 'delayed', label: `OF2 ${fmt(S().of2_hz, 2)} ${S().of2_ms / 1000}s`, draggable: true },
      { key: 'of1_hz', value: S().of1_hz, kind: 'delayed', label: `OF1 ${fmt(S().of1_hz, 2)} ${S().of1_ms / 1000}s`, draggable: true },
      { key: 'warn_of_hz', value: S().warn_of_hz, kind: 'alarm', label: `ALM ${fmt(S().warn_of_hz, 2)}`, draggable: true },
      { key: 'warn_uf_hz', value: S().warn_uf_hz, kind: 'alarm', label: `ALM ${fmt(S().warn_uf_hz, 2)}`, draggable: true },
      { key: 'uf1_hz', value: S().uf1_hz, kind: 'delayed', label: `UF1 ${fmt(S().uf1_hz, 2)} ${S().uf1_ms / 1000}s`, draggable: true },
      { key: 'uf_fast_hz', value: S().uf_fast_hz, kind: 'trip', label: `TRIP ${fmt(S().uf_fast_hz, 2)}`, draggable: true },
    ] }),
  v: mkChart('v', { idx: 2, unit: 'V', dp: 1, min: 160, max: 285, ticks: [170, 200, 230, 260], dragStep: 0.5,
    thresholds: () => [
      { key: 'ov2_v', value: S().ov2_v, kind: 'delayed', label: `OV2 ${fmt(S().ov2_v, 0)} ${S().ov2_ms / 1000}s`, draggable: true },
      { key: 'ov1_v', value: S().ov1_v, kind: 'delayed', label: `OV1 ${fmt(S().ov1_v, 0)} ${S().ov1_ms / 1000}s`, draggable: true },
      { key: 'warn_ov_v', value: S().warn_ov_v, kind: 'alarm', label: `ALM ${fmt(S().warn_ov_v, 0)}`, draggable: true },
      { key: 'warn_uv_v', value: S().warn_uv_v, kind: 'alarm', label: `ALM ${fmt(S().warn_uv_v, 0)}`, draggable: true },
      { key: 'uv_fast_v', value: S().uv_fast_v, kind: 'trip', label: `TRIP ${fmt(S().uv_fast_v, 0)}`, draggable: true },
    ] }),
  r: mkChart('r', { idx: 3, unit: 'Hz/s', dp: 2, min: -4, max: 4, ticks: [-4, -2, 0, 2, 4], dragStep: 0.05,
    thresholds: () => [
      { key: 'rocof_hz_s', value: S().rocof_hz_s, kind: 'trip', label: `TRIP +${fmt(S().rocof_hz_s, 2)}`, draggable: true },
      { key: 'warn_rocof', value: S().warn_rocof, kind: 'alarm', label: `ALM +${fmt(S().warn_rocof, 2)}`, draggable: true },
      { key: 'warn_rocof', value: -S().warn_rocof, sign: -1, kind: 'alarm', label: `ALM −${fmt(S().warn_rocof, 2)}`, draggable: true },
      { key: 'rocof_hz_s', value: -S().rocof_hz_s, sign: -1, kind: 'trip', label: `TRIP −${fmt(S().rocof_hz_s, 2)}`, draggable: true },
    ] }),
};
view.listeners.add(() => {
  Object.values(charts).forEach((c) => c.draw());
  $('#btn-live').hidden = view.live;
  $$('.seg [data-win]').forEach((b) => b.classList.toggle('on', Number(b.dataset.win) === view.windowMs));
});

// ---------------------------------------------------------------------------
// Control dock construction
// ---------------------------------------------------------------------------
$('#scn-grid').innerHTML = SCENARIOS.map((s) => `
  <button class="scn" data-scn="${s.id}">
    <span class="n">${escapeHtml(s.name)} <kbd>${s.id}</kbd></span>
    <span class="d">${escapeHtml(s.detail)}</span>
    <span class="pill ${s.kind}">${escapeHtml(s.outcome)}</span>
  </button>`).join('');

const sliderDefs = [
  { key: 'f', label: 'Grid frequency', marks: (s) => [
    [s.uf_fast_hz, 'trip'], [s.uf1_hz, 'delayed'], [s.warn_uf_hz, 'alarm'], [s.warn_of_hz, 'alarm'], [s.of1_hz, 'delayed'], [s.of2_hz, 'delayed']] },
  { key: 'v', label: 'Bus voltage (L-N)', marks: (s) => [[s.uv_fast_v, 'trip'], [s.warn_uv_v, 'alarm'], [s.warn_ov_v, 'alarm'], [s.ov1_v, 'delayed']] },
  { key: 'rocof', label: 'RoCoF', marks: (s) => [[-s.rocof_hz_s, 'trip'], [-s.warn_rocof, 'alarm'], [s.warn_rocof, 'alarm'], [s.rocof_hz_s, 'trip']] },
  { key: 'pv', label: 'Solar PV generation', marks: () => [] },
];
$('#sliders').innerHTML = sliderDefs.map((d) => {
  const c = SLIDERS[d.key];
  return `<div class="sl" data-sl="${d.key}">
    <div class="sl-head"><span>${d.label}<span class="live-val" id="lv-${d.key}"></span></span><output id="out-${d.key}"></output></div>
    <div class="sl-track"><input type="range" id="sl-${d.key}" min="${c.min}" max="${c.max}" step="${c.step}" aria-label="${d.label}"><div class="marks" id="mk-${d.key}"></div></div>
    <div class="mark-lbls" id="ml-${d.key}"></div>
  </div>`;
}).join('');
const sl = (k) => $(`#sl-${k}`);
const setSliderOut = (k) => { $(`#out-${k}`).textContent = `${fmt(sl(k).value, SLIDERS[k].dp)} ${SLIDERS[k].unit}`; };
function placeMarks() {
  const s = app.settings;
  const key = JSON.stringify(s);
  if (key === app.settingsKey) return;
  app.settingsKey = key;
  for (const d of sliderDefs) {
    const c = SLIDERS[d.key];
    const pct = (v) => ((v - c.min) / (c.max - c.min)) * 100;
    const marks = d.marks(s).filter(([v]) => v >= c.min && v <= c.max);
    // thumb travel is inset by half the thumb width (9px)
    $(`#mk-${d.key}`).innerHTML = marks.map(([v, kind]) => `<i class="mark ${kind}" style="left:calc(9px + (100% - 18px) * ${pct(v) / 100})" title="${kind} ${v}"></i>`).join('');
    $(`#ml-${d.key}`).innerHTML = marks.filter(([, kind]) => kind !== 'alarm' || d.key === 'rocof')
      .map(([v]) => `<span style="left:calc(9px + (100% - 18px) * ${pct(v) / 100})">${fmt(v, d.key === 'v' ? 0 : d.key === 'rocof' ? 1 : 2)}</span>`).join('');
  }
}
function setSliders(f, v, rocof) {
  sl('f').value = f; sl('v').value = v; sl('rocof').value = rocof;
  ['f', 'v', 'rocof'].forEach(setSliderOut);
}
setSliders(50, 230, 0);
sl('pv').value = 80; setSliderOut('pv');

$('#stages tbody').innerHTML = STAGES.map((st) => `
  <tr data-stage="${st.id}"><td>${st.name}</td><td class="pick"></td><td class="clr"></td>
  <td><span class="pbar"><i style="width:0%"></i></span></td></tr>`).join('');

$('#cores').innerHTML = '';

// ---------------------------------------------------------------------------
// Controls -> live bridge or simulator
// ---------------------------------------------------------------------------
async function control(action, params = {}) {
  if (app.source === 'live') {
    try {
      return await bridge.control(action, params);
    } catch (e) {
      toast(`QNX target: ${e.message}`, 'error', 5000);
      return { ok: false, error: e.message };
    }
  }
  const r = sim.control(action, params);
  if (!r.ok) toast(r.error, 'error');
  pump(true);
  return r;
}

async function doAction(act) {
  const r = await control(act);
  if (!r || r.ok === false) return;
  if (act === 'sync_reclose') {
    if (r.event === 'SYNC_STARTED') {
      scope.message(`<strong>Synchronizer engaged.</strong> The grid-forming inverter is steering the island
        towards the utility. The PCC closes automatically at Δθ &lt; 2° (window ${S().sync_dtheta_deg}°),
        Δf &lt; ${S().sync_df_hz} Hz and ΔV &lt; ${S().sync_dv_v} V once the utility has been stable for 100 ms.`, 'info', 8000);
    } else toast('PCC is already closed (grid-tied)', 'info');
  } else if (act === 'unsafe_reclose') {
    if (r.event === 'RECLOSE') toast('Sync-check conditions happened to be met: PCC closed', 'good');
    else if (r.event === 'NONE') toast('PCC is already closed', 'info');
  } else if (act === 'manual_open') {
    if (r.event === 'NONE') toast('PCC is already open', 'info');
  }
}

$('#scn-grid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-scn]');
  if (!b) return;
  const s = SCENARIOS.find((x) => x.id === Number(b.dataset.scn));
  $('#custom-on').checked = false;
  setSliders(s.f, s.v, s.rocof);
  control('scenario', { value: s.id });
});

const sendCustom = () => control('custom', { f: +sl('f').value, v: +sl('v').value, rocof: +sl('rocof').value });
const sendCustomDebounced = debounce(sendCustom, 120);
for (const k of ['f', 'v', 'rocof']) {
  sl(k).addEventListener('input', () => {
    setSliderOut(k);
    $('#custom-on').checked = true;
    if (app.source === 'live') sendCustomDebounced(); else sendCustom();
  });
}
$('#custom-on').addEventListener('change', (e) => {
  if (e.target.checked) sendCustom(); else control('scenario', { value: 1 });
});
const sendPv = debounce(() => control('pv', { value: +sl('pv').value }), 120);
sl('pv').addEventListener('input', () => { setSliderOut('pv'); if (app.source === 'live') sendPv(); else control('pv', { value: +sl('pv').value }); });

$('#hogs-on').addEventListener('change', (e) => { app.userTouch.hogs = performance.now(); control('hogs', { on: e.target.checked }); });
$('#whatif-on').addEventListener('change', (e) => {
  app.userTouch.whatif = performance.now();
  sim.control('policy', { value: e.target.checked ? 'OTHER10' : 'FIFO30' });
  app.histBaseline = null;
  events.add('RTOS', e.target.checked
    ? 'What-if: relay demoted to SCHED_OTHER 10 (round-robin with the hogs, 4 ms time slices)'
    : 'Relay restored to SCHED_FIFO 30', { source: 'SIM' });
});
$$('#sync-panel [data-act]').forEach((b) => b.addEventListener('click', () => doAction(b.dataset.act)));

$('#hist-reset').addEventListener('click', () => { app.histBaseline = app.d ? [...app.d.lat_hist] : null; app.tripLatencies = []; });
$('#settings-reset').addEventListener('click', () => { if (editable()) { sim.control('reset_settings'); toast('Protection settings reset to defaults', 'good'); } });

$$('.seg [data-win]').forEach((b) => b.addEventListener('click', () => view.set(Number(b.dataset.win), 0)));
$('#btn-live').addEventListener('click', () => view.set(view.windowMs, 0));
$$('.curves [data-curve]').forEach((b) => b.addEventListener('click', () => {
  curveTab = b.dataset.curve;
  $$('.curves [data-curve]').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', String(x === b)); });
  $('#c-curve-f').hidden = curveTab !== 'f';
  $('#c-curve-v').hidden = curveTab !== 'v';
}));

$('#ev-csv').addEventListener('click', () => events.exportCsv());
$('#ev-json').addEventListener('click', () => events.exportReport(reportContext()));
$('#ev-capture').addEventListener('click', () => app.captures.length && openCapture(app.captures[app.captures.length - 1].id));

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k >= '1' && k <= '5') $(`[data-scn="${k}"]`).click();
  else if (k === 'h') { $('#hogs-on').checked = !$('#hogs-on').checked; $('#hogs-on').dispatchEvent(new Event('change')); }
  else if (k === 'r') doAction('sync_reclose');
  else if (k === 'u') doAction('unsafe_reclose');
  else if (k === 'o') doAction('manual_open');
  else if (k === 'l') view.set(view.windowMs, 0);
});

// ---------------------------------------------------------------------------
// Source selector
// ---------------------------------------------------------------------------
const pop = $('#src-pop');
function togglePop(open = pop.hidden) {
  pop.hidden = !open;
  $('#src-badge').setAttribute('aria-expanded', String(open));
  if (open) {
    $(`input[name="src"][value="${bridge.pref}"]`).checked = true;
    $('#bridge-url').value = bridge.base;
    $('#bridge-token').value = bridge.token;
  }
}
$('#src-badge').addEventListener('click', (e) => { e.stopPropagation(); togglePop(); });
$('#sim-strip-src').addEventListener('click', (e) => { e.stopPropagation(); togglePop(true); });
document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target)) togglePop(false); });
$$('input[name="src"]').forEach((r) => r.addEventListener('change', () => {
  bridge.pref = r.value;
  bridge.save();
  applyPreference();
}));
$('#bridge-save').addEventListener('click', async () => {
  const url = $('#bridge-url').value.trim();
  if (url && !/^https?:\/\/[^\s/]+/i.test(url)) { $('#bridge-status').textContent = 'Enter an http(s) URL or leave empty'; return; }
  bridge.base = url.replace(/\/+$/, '');
  bridge.token = $('#bridge-token').value.trim();
  if (bridge.pref === 'sim') { bridge.pref = 'auto'; $('input[name="src"][value="auto"]').checked = true; }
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
      if (app.source !== 'live') switchSource('live', 'Live QNX target detected');
      return true;
    }
    app.liveError = body.error || 'bridge up, QNX target offline';
  } catch (e) {
    app.liveError = e.name === 'AbortError' ? 'bridge timeout' : e.message;
  }
  return false;
}

function switchSource(src, why) {
  if (app.source === src) return;
  app.source = src;
  app.liveFailures = 0;
  if (why) toast(why, src === 'live' ? 'good' : 'info');
  if (src === 'live') renderWaiting();
  renderSourceUi();
}

// Clear simulator output while waiting for the first live frame.
function renderWaiting() {
  app.buffer = []; app.lastT = -Infinity; app.dataKey = null; app.prev = null;
  $('#banner').className = 'panel banner stale';
  $('#banner-icon').innerHTML = ICONS.stale;
  $('#banner-state').textContent = 'WAITING FOR LIVE DATA';
  $('#banner-sub').textContent = 'Bridge: python dashboard/server.py · target: grid_resmgr + protection_relay';
  Object.values(charts).forEach((c) => c.draw());
}

function applyPreference() {
  if (bridge.pref === 'sim') switchSource('sim', 'Switched to the interactive simulator');
  else probe(true).then((ok) => {
    if (!ok && bridge.pref === 'auto') switchSource('sim');
    if (!ok && bridge.pref === 'live') { switchSource('live'); renderWaiting(); }
  });
  renderSourceUi();
}

function renderSourceUi() {
  const live = app.source === 'live';
  const badge = $('#src-badge');
  badge.dataset.src = live ? 'live' : 'sim';
  $('#src-text').textContent = live ? 'LIVE QNX QEMU (SSH)' : `INTERACTIVE SIMULATOR (${ON_VERCEL ? 'VERCEL' : 'BROWSER'})`;
  $('#sim-strip').hidden = live;
  $('#dock-target').textContent = live ? 'commands → QNX target' : 'commands → browser model';
  $('#dock-target').className = `pill ${live ? 'good' : 'info'}`;
  $('#whatif-on').disabled = live;
  $('#whatif-note').textContent = live
    ? 'Simulator only. The live relay always runs SCHED_FIFO 30.'
    : 'Simulator only: shows what happens without real-time priority';
  $('#settings-reset').disabled = live;
  $('#chart-help').textContent = live
    ? 'Scroll to zoom · drag to pan · double-click to reset · thresholds come from the target'
    : 'Scroll to zoom · drag to pan · double-click to reset · drag a ● threshold to change the setting';
}

// ---------------------------------------------------------------------------
// Data ingestion
// ---------------------------------------------------------------------------
function mergeHistory(d) {
  const h = d.hist || [];
  if (h.length && h[h.length - 1][0] < app.lastT - 1000) { app.buffer = []; app.lastT = -Infinity; }  // relay restarted
  for (const s of h) {
    if (s[0] > app.lastT) {
      app.buffer.push([s[0], s[1], s[2], s[3], s[4] ?? (d.pcc_breaker === 'CLOSED' ? 0 : 1)]);
      app.lastT = s[0];
    }
  }
  const cutoff = app.lastT - 125000;
  let i = 0;
  while (i < app.buffer.length && app.buffer[i][0] < cutoff) i++;
  if (i) app.buffer.splice(0, i);
}

function ingest(d, src) {
  const key = `${src}`;
  if (key !== app.dataKey) {
    app.dataKey = key;
    app.buffer = []; app.lastT = -Infinity; app.prev = null; app.histBaseline = null;
    events.add('INFO', src === 'LIVE'
      ? 'Data source: LIVE QNX target via dashboard/server.py (/dev/microgrid over SSH)'
      : 'Data source: interactive browser simulator (1 kHz relay model)', { source: src });
    if (sld.sel) sld.renderInspector(true);
  }
  d.simulated = src === 'SIM';
  app.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  mergeHistory(d);

  const now = performance.now();
  const flow = computeFlow(d, app.soc);
  app.soc = stepSoc(app.soc, flow, Math.min(1, (now - app.socWall) / 1000));
  app.socWall = now;
  if (d.pcc_breaker === 'CLOSED') app.closedFlow = flow;
  app.flow = flow;

  detectEvents(d, app.prev, flow);
  processCaptures(d);
  app.d = d;
  render(d, flow);
  app.prev = d;
}

function causeText(list) {
  return (list || []).map((c) => STAGE_SHORT[c] || c).join(' + ') || '—';
}

function detectEvents(d, p, flow) {
  if (!p) return;
  const src = d.simulated ? 'SIM' : 'LIVE';
  const meta = { source: src, t_ms: d.t_ms };
  if (d.trip_count > p.trip_count) {
    const cf = app.closedFlow || flow;
    const instant = !d.last_clearing_ms;
    const ev = events.add('TRIP', `Trip #${d.trip_count}: ${causeText(d.last_trip_cause)}, ${fmtUs(d.last_trip_us)} sample → trip command`
      + `${instant ? ' (instantaneous)' : `, definite-time clearing ${fmt(d.last_clearing_ms, 0)} ms`}. PCC → OPEN_ISLANDED`,
    { ...meta, trip_us: d.last_trip_us, decision_us: d.last_decision_us, clearing_ms: d.last_clearing_ms, cause: d.last_trip_cause,
      f: d.frequency_hz, v: d.voltage_v, rocof: d.rocof_hz_s, cpu_hogs: d.cpu_hogs, relay_policy: d.relay_policy });
    events.add('LOAD_SHED', `EV charger bank shed (${fmt(cf.ev.p, 0)} kW). Hospital (${fmt(cf.hospital.p, 0)} kW) carried by PV + BESS`, meta);
    app.tripLatencies.push(d.last_trip_us);
    if (app.tripLatencies.length > 50) app.tripLatencies.shift();
    app.pendingCaptures.push({
      eventId: ev.id, tTrip: d.last_trip_t_ms || d.t_ms, created: performance.now(), src,
      pccKw: cf.pcc.p, pccKvar: cf.pcc.q,
      info: { trip_no: d.trip_count, causes: causeText(d.last_trip_cause), trip_us: d.last_trip_us, clearing_ms: d.last_clearing_ms || 0 },
    });
  }
  if (d.protection === 'WARNING' && p.protection === 'NORMAL') {
    const picks = (d.pickup_active || []).map((x) => STAGE_SHORT[x] || x);
    events.add('ALARM', picks.length
      ? `Pickup ${picks.join(', ')}: definite-time timer running (${fmt(d.frequency_hz, 3)} Hz / ${fmt(d.voltage_v, 1)} V)`
      : `Alarm band: ${fmt(d.frequency_hz, 3)} Hz / ${fmt(d.voltage_v, 1)} V / ${fmtSigned(d.rocof_hz_s, 2)} Hz/s (no trip)`, meta);
  }
  if (d.lockout_count > p.lockout_count) {
    const reasons = d.last_lockout_reason || [];
    events.add('SYNC_LOCKOUT', `Unsafe re-close refused (${reasons.join(', ') || 'sync-check'}): Δθ ${fmtSigned(d.dtheta_deg, 1)}°, `
      + `Δf ${fmtSigned(d.sync_df_hz, 3)} Hz, ΔV ${fmtSigned(d.sync_dv_v, 1)} V`, { ...meta, reasons });
    scope.lockout(reasons, d);
  }
  if (d.sync_state === 'SYNCING' && p.sync_state !== 'SYNCING') {
    events.add('SYNC', `Synchronizer engaged at Δθ ${fmtSigned(d.dtheta_deg, 1)}°, steering the island towards the utility`, meta);
  }
  if (d.reclose_count > p.reclose_count) {
    events.add('RECLOSE', `Sync-check passed: PCC re-closed (Δθ ${fmtSigned(p.dtheta_deg, 2)}°, Δf ${fmtSigned(p.sync_df_hz, 3)} Hz). EV bank restored`, meta);
    scope.message('<strong>PCC re-closed.</strong> Phase, slip and voltage were inside the sync-check window.', 'good', 5000);
  }
  if (d.protection === 'ISLANDED' && p.protection !== 'ISLANDED') {
    events.add('ISLAND', 'Operator islanding: PCC opened without a fault', meta);
    events.add('LOAD_SHED', `EV charger bank shed (${fmt((app.closedFlow || flow).ev.p, 0)} kW) for island operation`, meta);
  }
  if (d.cpu_hogs !== p.cpu_hogs) {
    events.add('RTOS', d.cpu_hogs ? `${d.cpu_hogs} CPU-hog threads started (SCHED_OTHER busy loops)` : 'CPU-hog threads stopped', meta);
  }
  if (d.comms_loss && !p.comms_loss) events.add('COMMS', 'Relay watchdog: telemetry lost for > 100 ms, breaker state held', meta);
  if (!d.comms_loss && p.comms_loss) events.add('COMMS', 'Telemetry restored', meta);
}

function processCaptures(d) {
  if (!app.pendingCaptures.length) return;
  const remaining = [];
  for (const pc of app.pendingCaptures) {
    const sim1k = pc.src === 'SIM';
    const latest = sim1k ? sim.t : app.lastT;
    const timedOut = performance.now() - pc.created > 4000;
    if (latest < pc.tTrip + 260 && !timedOut) { remaining.push(pc); continue; }
    const samples = sim1k ? sim.samples(pc.tTrip - 260, pc.tTrip + 260)
      : app.buffer.filter((s) => s[0] >= pc.tTrip - 300 && s[0] <= pc.tTrip + 300);
    if (samples.length < 3) continue;
    const cap = buildCapture({
      id: ++app.captureSeq, samples, tTrip: pc.tTrip, info: pc.info, pccKw: pc.pccKw, pccKvar: pc.pccKvar,
      resolutionMs: sim1k ? 1 : 20, source: pc.src,
    });
    app.captures.push(cap);
    if (app.captures.length > 10) app.captures.shift();
    events.attachCapture(pc.eventId, cap.id);
    $('#ev-capture').disabled = false;
    toast(`Fault capture #${cap.id} ready. Open it with "Waveform" in the event log`, 'good');
  }
  app.pendingCaptures = remaining;
  void d;
}

function openCapture(id) {
  const cap = app.captures.find((c) => c.id === id);
  if (cap) modal.open(cap); else toast('Capture no longer in memory', 'info');
}

function reportContext() {
  const d = app.d || {};
  const counts = histCounts();
  return {
    source: app.source === 'live' ? 'LIVE_QNX_QEMU' : 'BROWSER_SIMULATOR',
    settings: app.settings,
    summary: {
      trip_count: d.trip_count, reclose_count: d.reclose_count, lockout_count: d.lockout_count,
      last_trip_us: d.last_trip_us, ipc_lat_avg_us: d.ipc_lat_avg_us, ipc_lat_max_us: d.ipc_lat_max_us,
      relay_priority: d.relay_priority, relay_policy: d.relay_policy, frames_rx: d.frames_rx,
      trip_latencies_us: app.tripLatencies,
    },
    latency_histogram: { edges_us: d.lat_hist_edges_us || LAT_EDGES_US, counts },
    captures: app.captures.map((c) => ({ id: c.id, trip: c.info, breaker_open_ms: c.openAt, fs: c.fs })),
  };
}

function histCounts() {
  const d = app.d;
  if (!d || !d.lat_hist) return [];
  const base = app.histBaseline;
  if (base && base.length === d.lat_hist.length && d.lat_hist.every((c, i) => c >= base[i])) {
    return d.lat_hist.map((c, i) => c - base[i]);
  }
  app.histBaseline = null;
  return d.lat_hist;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
const ICONS = {
  normal: '<circle cx="22" cy="22" r="19" fill="var(--good)"/><path d="M13 22.5 l6 6 l12 -13" stroke="#fff" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  warning: '<path d="M22 4 L41 38 H3 Z" fill="var(--warning)"/><rect x="20" y="15" width="4" height="12" rx="2" fill="#07090c"/><circle cx="22" cy="32" r="2.4" fill="#07090c"/>',
  tripped: '<path d="M14 3 H30 L41 14 V30 L30 41 H14 L3 30 V14 Z" fill="var(--critical)"/><rect x="11" y="19.5" width="22" height="5" rx="2" fill="#fff"/>',
  islanded: '<circle cx="22" cy="22" r="19" fill="var(--serious)"/><path d="M12 22 h7 M25 22 h7 M19 22 l5 -6" stroke="#07090c" stroke-width="3.5" stroke-linecap="round" fill="none"/>',
  stale: '<circle cx="22" cy="22" r="19" fill="none" stroke="var(--text-3)" stroke-width="3"/><path d="M22 12 V23 L29 27" stroke="var(--text-3)" stroke-width="3" fill="none" stroke-linecap="round"/>',
};

function render(d, flow) {
  const s = app.settings;
  const stale = !d.relay_online || (d.age_ms !== undefined && d.age_ms > 1500) || d.comms_loss;

  // banner + top status
  let cls = 'stale'; let state = 'WAITING FOR RELAY'; let sub = 'Start protection_relay on the target'; let top = 'NO RELAY DATA'; let kind = 'warning';
  if (!stale) {
    if (d.protection === 'TRIPPED') {
      cls = 'tripped'; state = 'ISLANDED · PCC TRIPPED'; kind = 'critical'; top = 'TRIPPED · ISLANDED';
      sub = `${causeText(d.last_trip_cause)} trip. Hospital on PV + BESS, EV bank shed. Sync state ${d.sync_state}`;
    } else if (d.protection === 'ISLANDED') {
      cls = 'islanded'; state = 'ISLANDED · OPERATOR'; kind = 'warning'; top = 'ISLANDED (MANUAL)';
      sub = `PCC opened by operator · island ${fmt(d.island_f_hz, 2)} Hz / ${fmt(d.island_v_v, 1)} V`;
    } else if (d.protection === 'WARNING') {
      cls = 'warning'; state = 'ALARM · GRID DEGRADED'; kind = 'warning'; top = 'ALARM';
      const picks = (d.pickup_active || []).map((x) => STAGE_SHORT[x]);
      sub = picks.length ? `Pickup ${picks.join(', ')}: trip timer running` : `${fmt(d.frequency_hz, 2)} Hz / ${fmt(d.voltage_v, 1)} V, inside the alarm band, no trip`;
    } else {
      cls = 'normal'; state = 'GRID-CONNECTED · NORMAL'; kind = 'good'; top = 'PROTECTION NORMAL';
      sub = `Utility stable · ${(d.scenario || '').replace(/_/g, ' ').toLowerCase()} · PV ${fmt(d.pv_pct, 0)} %`;
    }
  } else if (d.comms_loss) {
    sub = 'Relay watchdog: no telemetry for 100 ms. Breaker state held';
  }
  if (app.source === 'live' && app.liveFailures > 0) { top = 'LINK DEGRADED'; kind = 'warning'; }
  $('#banner').className = `panel banner ${cls}`;
  $('#banner-icon').innerHTML = ICONS[cls];
  $('#banner-state').textContent = state;
  $('#banner-sub').textContent = sub;
  $('#top-status').dataset.kind = kind;
  $('#top-status-text').textContent = top;

  // KPIs
  const budget = s.latency_budget_us || 20;
  if (d.trip_count) {
    $('#k-trip').textContent = fmtUs(d.last_trip_us);
    $('#k-trip-hint').textContent = `decision path ${fmtUs(d.last_decision_us)} · ${d.last_clearing_ms ? `clearing ${fmt(d.last_clearing_ms, 0)} ms` : 'instantaneous'}`;
    const ok = d.last_trip_us < budget;
    $('#k-trip-budget').className = `pill ${ok ? 'good' : 'critical'}`;
    $('#k-trip-budget').textContent = ok ? `within ${budget} µs budget` : `exceeds ${budget} µs budget`;
  } else {
    $('#k-trip').textContent = '—';
    $('#k-trip-budget').className = 'pill neutral';
    $('#k-trip-budget').textContent = 'no trip yet';
  }
  const counts = histCounts();
  const edges = d.lat_hist_edges_us || LAT_EDGES_US;
  const p999 = histPercentile(edges, counts, 0.999);
  const p99 = histPercentile(edges, counts, 0.99);
  const p50 = histPercentile(edges, counts, 0.5);
  const nFrames = counts.reduce((a, b) => a + b, 0);
  $('#k-det').textContent = `${p999 === null ? '—' : p999 === Infinity ? '>10 ms' : `≤${p999}`} / ${fmt(d.ipc_lat_max_us, 1)} µs`;
  $('#k-det-hint').textContent = `p99.9 / max over ${nFrames.toLocaleString()} frames`;
  $('#k-ops').textContent = `${d.trip_count} · ${d.reclose_count} · ${d.lockout_count}`;
  $('#k-ops-hint').textContent = `last cause: ${d.trip_count ? causeText(d.last_trip_cause) : '—'}`;
  const cpu = d.cpu;
  if (Array.isArray(cpu) && cpu.length) {
    const avg = cpu.reduce((a, b) => a + b, 0) / cpu.length;
    $('#k-cpu').textContent = `${fmt(avg * 100, 0)} %`;
  } else $('#k-cpu').textContent = d.cpu_hogs ? 'HOGS ON' : 'n/a';
  $('#k-cpu-hint').textContent = d.cpu_hogs ? `${d.cpu_hogs} × SCHED_OTHER hog threads` : 'no hog threads';
  $('#k-sched').textContent = `${(d.relay_policy || 'SCHED_FIFO').replace('SCHED_', '')} ${d.relay_priority ?? 30}`;
  $('#k-sched-hint').textContent = d.fixed_priority_channel === false && !d.simulated
    ? 'priority inheritance channel' : d.relay_policy === 'SCHED_OTHER' ? 'what-if: round-robin with hogs' : 'fixed-priority channel · mlockall';

  // dock state sync (without fighting recent user input)
  const scnId = SCN_BY_NAME[d.scenario] || 0;
  $$('.scn').forEach((b) => b.classList.toggle('on', Number(b.dataset.scn) === scnId));
  if (performance.now() - app.userTouch.hogs > 1500) $('#hogs-on').checked = d.cpu_hogs > 0;
  if (performance.now() - app.userTouch.whatif > 1500 && d.simulated) $('#whatif-on').checked = d.relay_policy === 'SCHED_OTHER';
  $('#lv-f').textContent = ` live ${fmt(d.frequency_hz, 3)}`;
  $('#lv-v').textContent = ` live ${fmt(d.voltage_v, 1)}`;
  $('#lv-rocof').textContent = ` live ${fmtSigned(d.rocof_hz_s, 2)}`;
  $('#lv-pv').textContent = ` ${fmt(flow.der.pvP, 0)} kW`;
  placeMarks();
  renderCores(d);
  const okBudget = p999 !== null && p999 !== Infinity && p999 <= budget && d.ipc_lat_max_us < budget;
  $('#det-line').innerHTML = nFrames
    ? `<span class="pill ${okBudget ? 'good' : 'critical'}">${okBudget ? 'DETERMINISTIC' : 'BUDGET MISSED'}</span>
       <span class="mono">p50 ≤${p50} · p99 ≤${p99 === Infinity ? '∞' : p99} · p99.9 ≤${p999 === Infinity ? '∞' : p999} · max ${fmt(d.ipc_lat_max_us, 1)} µs</span>
       <span class="muted">budget ${budget} µs</span>`
    : '<span class="muted">Waiting for frames…</span>';

  scope.update(d, s);
  sld.update(d, flow, s);

  // charts
  $('#now-f').textContent = `${fmt(d.frequency_hz, 3)} Hz`;
  $('#now-v').textContent = `${fmt(d.voltage_v, 1)} V`;
  $('#now-r').textContent = `${fmtSigned(d.rocof_hz_s, 2)} Hz/s`;
  Object.values(charts).forEach((c) => c.draw());

  hist.draw({ edges, counts, budget, trips: app.tripLatencies.slice(-20) });
  $('#hist-stats').innerHTML = `<span>frames <b>${nFrames.toLocaleString()}</b></span>
    <span>avg <b>${fmt(d.ipc_lat_avg_us, 2)} µs</b></span><span>p50 <b>≤${p50 ?? '—'} µs</b></span>
    <span>p99 <b>≤${p99 === Infinity ? '∞' : p99 ?? '—'} µs</b></span><span>p99.9 <b>≤${p999 === Infinity ? '∞' : p999 ?? '—'} µs</b></span>
    <span>max <b>${fmt(d.ipc_lat_max_us, 2)} µs</b></span><span>trips <b>${app.tripLatencies.length}</b></span>`;

  renderStages(d);
  const pick = (ids) => Math.max(0, ...ids.map((id) => {
    const st = STAGES.find((x) => x.id === id);
    return (d.pickup?.[id] || 0) * (st.msKey ? s[st.msKey] / 1000 : 0);
  }));
  const fActive = (d.pickup_active || []).filter((id) => ['UF1', 'OF1', 'OF2'].includes(id));
  const vActive = (d.pickup_active || []).filter((id) => ['OV1', 'OV2'].includes(id));
  if (curveTab === 'f') curves.f.draw({ quantity: 'f', s, value: d.frequency_hz, pickupS: pick(fActive) });
  else curves.v.draw({ quantity: 'v', s, value: d.voltage_v, pickupS: pick(vActive) });
}

function renderCores(d) {
  const box = $('#cores');
  const split = d.cpu_split;
  const totals = d.cpu;
  if (!Array.isArray(totals) || !totals.length) {
    box.innerHTML = `<div class="small muted">Per-core load not reported by the target${d.cpu_hogs ? ' (hogs running)' : ''}.</div>`;
    return;
  }
  if (box.children.length !== totals.length || !box.querySelector('.core')) {
    box.innerHTML = totals.map((_, i) => `<div class="core"><span>CPU${i}</span><span class="bar"><i class="rt"></i><i class="bg"></i></span><span class="pct"></span></div>`).join('');
  }
  $$('.core', box).forEach((row, i) => {
    const rt = split ? split[i].rt : totals[i];
    const bg = split ? split[i].bg : 0;
    $('.rt', row).style.width = `${Math.min(100, rt * 100)}%`;
    $('.bg', row).style.width = `${Math.min(100, bg * 100)}%`;
    $('.pct', row).textContent = `${fmt(Math.min(1, rt + bg) * 100, 0)} %`;
  });
}

function renderStages(d) {
  const s = app.settings;
  const open = d.pcc_breaker !== 'CLOSED';
  for (const st of STAGES) {
    const row = $(`#stages tr[data-stage="${st.id}"]`);
    const val = s[st.key];
    const cmp = st.cmp === '|>' ? '|x| >' : st.cmp;
    $('.pick', row).textContent = `${cmp} ${fmt(val, st.unit === 'V' ? 1 : 2)} ${st.unit}`;
    $('.clr', row).textContent = st.msKey ? `${fmt(s[st.msKey] / 1000, 2)} s` : 'inst.';
    const prog = d.pickup?.[st.id] || 0;
    $('.pbar > i', row).style.width = `${Math.round(Math.min(1, prog) * 100)}%`;
    row.classList.toggle('active', (d.pickup_active || []).includes(st.id));
    row.classList.toggle('tripped', open && d.protection === 'TRIPPED' && (d.last_trip_cause || []).includes(st.id));
  }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------
async function pollLive() {
  if (app.fetching) return;
  app.fetching = true;
  app.lastFetch = performance.now();
  try {
    const body = await bridge.telemetry(2500);
    if (body.live && body.data) {
      app.liveFailures = 0;
      app.liveError = '';
      ingest(body.data, 'LIVE');
    } else {
      app.liveFailures += 1;
      app.liveError = body.error || 'QNX target offline';
    }
  } catch (e) {
    app.liveFailures += 1;
    app.liveError = e.name === 'AbortError' ? 'bridge timeout' : e.message;
  } finally {
    app.fetching = false;
  }
  if (app.liveFailures >= 4 && bridge.pref === 'auto') {
    switchSource('sim', `Live target unavailable (${app.liveError}). Switched to the simulator`);
  } else if (app.liveFailures >= 2) {
    $('#top-status-text').textContent = `LINK: ${app.liveError}`.slice(0, 60);
    $('#top-status').dataset.kind = 'warning';
  }
}

function pump(immediate = false) {
  const now = performance.now();
  if (app.source === 'sim') {
    sim.tick(now);
    ingest(sim.snapshot(), 'SIM');
    if (bridge.pref === 'auto' && now - app.lastProbe > (ON_VERCEL && !bridge.base ? 60000 : 6000)) probe();
  } else if (!immediate && now - app.lastFetch >= 200) {
    pollLive();
  }
}

setInterval(() => pump(), 100);
setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 500);
window.addEventListener('resize', debounce(() => {
  Object.values(charts).forEach((c) => c.draw());
  if (app.d) render(app.d, app.flow);
}, 100));

// Start
$(`input[name="src"][value="${bridge.pref}"]`).checked = true;
renderSourceUi();
events.add('INFO', `Control center started${ON_VERCEL ? ' on Vercel' : ''}. Press 1–5 for scenarios, H for CPU hogs`, { source: 'UI' });
if (bridge.pref !== 'sim') {
  probe(true).then((ok) => { if (!ok && bridge.pref === 'live') { switchSource('live'); renderWaiting(); } });
}
pump();
