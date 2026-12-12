// Animated single-line diagram: energised-bus styling, breaker states,
// current-flow particles and a click-to-inspect drawer.

import { $, $$, fmt, fmtSigned, escapeHtml } from './util.js';

const SVGNS = 'http://www.w3.org/2000/svg';

// Each segment: SVG path id and the signed power (kW) flowing along the
// path's drawing direction.
const SEGMENTS = [
  { id: 'p-util',     kw: (f) => (f.closed ? f.pcc.p : 0) },
  { id: 'p-pcc-bus',  kw: (f) => (f.closed ? f.pcc.p : 0) },
  { id: 'p-bus-hosp', kw: (f) => f.hospital.p },
  { id: 'p-hosp',     kw: (f) => f.hospital.p },
  { id: 'p-ev',       kw: (f) => f.ev.p },
  { id: 'p-der-bus',  kw: (f) => f.der.p },
  { id: 'p-der',      kw: (f) => f.der.p },
];

const NODE_TITLES = {
  utility: 'Utility grid (PCC, utility side)',
  pcc: 'PCC breaker 52-PCC',
  bus: 'Main 400 V bus',
  cb_hosp: 'Feeder breaker 52-H (hospital)',
  hospital: 'Hospital critical load',
  cb_ev: 'Feeder breaker 52-EV',
  ev: 'EV chargers (non-critical)',
  der: 'PV + BESS grid-forming inverter',
};

export class SingleLineDiagram {
  constructor(svg, drawer, onAction) {
    this.svg = svg;
    this.drawer = drawer;
    this.onAction = onAction;
    this.sel = null;
    this.flow = null;
    this.d = null;
    this.reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const layer = $('#particles', svg);
    this.segs = SEGMENTS.map((s) => {
      const path = $(`#${s.id}`, svg);
      const len = path.getTotalLength();
      const dots = Array.from({ length: 10 }, () => {
        const c = document.createElementNS(SVGNS, 'circle');
        c.setAttribute('r', '3.2');
        c.setAttribute('class', 'particle');
        c.style.display = 'none';
        layer.appendChild(c);
        return c;
      });
      return { ...s, path, len, dots, phase: Math.random(), kwNow: 0 };
    });
    $$('[data-node]', svg).forEach((el) => {
      el.addEventListener('click', () => this.open(el.dataset.node));
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.open(el.dataset.node); }
      });
    });
    $('#inspector-close').addEventListener('click', () => this.close());
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.close(); });
    this.last = performance.now();
    requestAnimationFrame((t) => this.animate(t));
  }

  open(node) {
    this.sel = node;
    $$('[data-node]', this.svg).forEach((el) => el.classList.toggle('selected', el.dataset.node === node));
    this.drawer.classList.add('open');
    this.drawer.setAttribute('aria-hidden', 'false');
    this.renderInspector(true);
  }

  close() {
    this.sel = null;
    $$('[data-node]', this.svg).forEach((el) => el.classList.remove('selected'));
    this.drawer.classList.remove('open');
    this.drawer.setAttribute('aria-hidden', 'true');
  }

  setWire(id, live) {
    const el = $(`#${id}`, this.svg);
    if (!el) return;
    el.classList.toggle('live', live);
    el.classList.toggle('dead', !live);
  }

  setBreaker(id, state) {
    const el = $(`#${id}`, this.svg);
    el.classList.remove('closed', 'open', 'syncing');
    el.classList.add(state);
  }

  update(d, flow, s) {
    this.d = d;
    this.flow = flow;
    const gridAlive = d.voltage_v > 100;
    const pccClosed = d.pcc_breaker === 'CLOSED';
    const hosp = d.critical_load !== 'SHED';
    const ev = d.ev_load !== 'SHED';

    this.setWire('w-util', gridAlive);
    const degraded = d.frequency_hz < s.warn_uf_hz || d.frequency_hz > s.warn_of_hz ||
      d.voltage_v < s.warn_uv_v || d.voltage_v > s.warn_ov_v;
    this.svg.classList.toggle('grid-degraded', gridAlive && degraded);
    this.setBreaker('brk-pcc', pccClosed ? 'closed' : d.sync_state === 'SYNCING' ? 'syncing' : 'open');
    this.setWire('w-pcc-bus', true);
    this.setWire('w-bus', true);
    this.setBreaker('brk-hosp', hosp ? 'closed' : 'open');
    this.setWire('w-hosp-top', true);
    this.setWire('w-hosp-bot', hosp);
    this.setBreaker('brk-ev', ev ? 'closed' : 'open');
    this.setWire('w-ev-top', true);
    this.setWire('w-ev-bot', ev);
    this.setWire('w-der', true);

    $('#sld-util-sub', this.svg).textContent = gridAlive ? `${fmt(d.voltage_v, 1)} V · ${fmt(d.frequency_hz, 2)} Hz` : 'LOST';
    $('#sld-pcc-state', this.svg).textContent = pccClosed ? 'CLOSED' : d.sync_state === 'SYNCING' ? 'SYNCING' : 'OPEN';
    $('#sld-bus-sub', this.svg).textContent = `${fmt(flow.busV, 1)} V · ${fmt(flow.busF, 2)} Hz · ${pccClosed ? 'grid-tied' : 'islanded'}`;
    $('#sld-hosp-kw', this.svg).textContent = hosp ? `${fmt(flow.hospital.p, 0)} kW` : 'OFF';
    $('#sld-hosp-state', this.svg).textContent = hosp ? 'ENERGIZED' : 'DE-ENERGIZED';
    $('#sld-ev-kw', this.svg).textContent = ev ? `${fmt(flow.ev.p, 0)} kW` : '0 kW';
    $('#sld-ev-state', this.svg).textContent = ev ? 'ENERGIZED' : 'SHED';
    $('#sld-der-kw', this.svg).textContent = `PV ${fmt(flow.der.pvP, 0)} · BESS ${fmtSigned(flow.der.bessP, 0)} kW`;
    $('#sld-der-state', this.svg).textContent = `${flow.der.mode} · SoC ${fmt(flow.der.soc, 0)} %`;
    $('#sld-pcc-kw', this.svg).textContent = pccClosed ? `${flow.pcc.p >= 0 ? 'import' : 'export'} ${fmt(Math.abs(flow.pcc.p), 0)} kW` : '0 kW';
    for (const s of this.segs) s.kwNow = s.kw(flow);
    if (this.sel) this.renderInspector();
  }

  animate(now) {
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    for (const s of this.segs) {
      const kw = s.kwNow;
      const mag = Math.abs(kw);
      const n = this.reduceMotion || mag < 1 ? 0 : Math.min(10, 3 + Math.round(mag / 45));
      const speed = Math.min(160, 30 + mag * 0.35);         // px / s
      s.phase = (s.phase + (Math.sign(kw) * speed * dt) / s.len + 1) % 1;
      for (let i = 0; i < s.dots.length; i++) {
        const dot = s.dots[i];
        if (i >= n) { dot.style.display = 'none'; continue; }
        const u = (s.phase + i / n) % 1;
        const p = s.path.getPointAtLength(u * s.len);
        dot.setAttribute('cx', p.x.toFixed(1));
        dot.setAttribute('cy', p.y.toFixed(1));
        dot.style.display = '';
      }
    }
    requestAnimationFrame((t) => this.animate(t));
  }

  renderInspector(full = false) {
    const d = this.d; const f = this.flow; const node = this.sel;
    if (!d || !f || !node) return;
    $('#inspector-title').textContent = NODE_TITLES[node] || node;
    const kw = (x) => `${fmt(x, 1)} kW`;
    const kvar = (x) => `${fmt(x, 1)} kVAR`;
    const brk = (on) => `<span class="pill ${on ? 'good' : 'critical'}">${on ? 'CLOSED' : 'OPEN'}</span>`;
    let rows = [];
    let actions = '';
    switch (node) {
      case 'utility':
        rows = [['Voltage (L-N)', `${fmt(d.voltage_v, 2)} V`], ['Frequency', `${fmt(d.frequency_hz, 3)} Hz`],
          ['RoCoF', `${fmtSigned(d.rocof_hz_s, 3)} Hz/s`], ['Active power (import)', kw(f.utility.p)],
          ['Reactive power', kvar(f.utility.q)], ['Power factor', fmt(f.utility.pf, 3)],
          ['Current (per phase)', `${fmt(f.utility.i, 1)} A`], ['Voltage THD', `${fmt(f.utility.thd, 1)} %`]];
        break;
      case 'pcc':
        rows = [['Breaker', brk(d.pcc_breaker === 'CLOSED')], ['Sync state', escapeHtml(d.sync_state)],
          ['Δθ (utility − island)', `${fmtSigned(d.dtheta_deg, 2)} °`], ['Δf', `${fmtSigned(d.sync_df_hz, 3)} Hz`],
          ['ΔV', `${fmtSigned(d.sync_dv_v, 2)} V`], ['Power through', kw(f.pcc.p)], ['Reactive', kvar(f.pcc.q)],
          ['Power factor', fmt(f.pcc.pf, 3)], ['Current', `${fmt(f.pcc.i, 1)} A`],
          ['Trips / re-closes / lockouts', `${d.trip_count} / ${d.reclose_count} / ${d.lockout_count}`]];
        actions = `<div class="drawer-actions">
          <button class="btn primary" data-act="sync_reclose">Sync-check &amp; re-close</button>
          <button class="btn danger" data-act="unsafe_reclose">Attempt unsafe re-close</button>
          <button class="btn" data-act="manual_open">Open PCC (island)</button></div>`;
        break;
      case 'bus':
        rows = [['Bus voltage', `${fmt(f.busV, 2)} V`], ['Bus frequency', `${fmt(f.busF, 3)} Hz`],
          ['Supplied by', f.closed ? 'Utility + PV/BESS' : 'PV + BESS (island)'], ['Total load', kw(f.load.p)],
          ['Total reactive', kvar(f.load.q)]];
        break;
      case 'cb_hosp':
        rows = [['Breaker', brk(d.critical_load !== 'SHED')], ['Current', `${fmt(f.hospital.i, 1)} A`],
          ['Policy', 'Critical: never shed']];
        break;
      case 'hospital':
        rows = [['State', escapeHtml(d.critical_load)], ['Active power', kw(f.hospital.p)], ['Reactive power', kvar(f.hospital.q)],
          ['Power factor', fmt(f.hospital.pf, 3)], ['Current THD', `${fmt(f.hospital.thd, 1)} %`],
          ['Current (per phase)', `${fmt(f.hospital.i, 1)} A`], ['Priority', 'Tier 1 (life safety)']];
        break;
      case 'cb_ev':
        rows = [['Breaker', brk(d.ev_load !== 'SHED')], ['Current', `${fmt(f.ev.i, 1)} A`],
          ['Policy', 'Shed on islanding, restored on re-close']];
        break;
      case 'ev':
        rows = [['State', escapeHtml(d.ev_load)], ['Active power', kw(f.ev.p)], ['Reactive power', kvar(f.ev.q)],
          ['Power factor', fmt(f.ev.pf, 3)], ['Current THD', `${fmt(f.ev.thd, 1)} %`],
          ['Current (per phase)', `${fmt(f.ev.i, 1)} A`], ['Priority', 'Tier 3 (deferrable)']];
        break;
      case 'der':
        rows = [['Inverter mode', f.der.mode], ['PV output', `${kw(f.der.pvP)} (${fmt(d.pv_pct, 0)} %)`],
          ['BESS power', `${fmtSigned(f.der.bessP, 1)} kW ${f.der.bessP >= 0 ? '(discharge)' : '(charge)'}`],
          ['BESS state of charge', `${fmt(f.der.soc, 1)} %`], ['Net export to bus', kw(f.der.p)],
          ['Reactive power', kvar(f.der.q)], ['Island f / V setpoint', `${fmt(d.island_f_hz, 3)} Hz / ${fmt(d.island_v_v, 1)} V`],
          ['Current THD', `${fmt(f.der.thd, 1)} %`]];
        break;
      default:
        break;
    }
    const body = $('#inspector-body');
    const table = rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('');
    if (!full && body.dataset.node === node) {
      $('table.kv', body).innerHTML = table;     // keep buttons stable while live values refresh
      return;
    }
    body.dataset.node = node;
    body.innerHTML = `<table class="kv">${table}</table>
      ${actions}<p class="footnote">kW, kVAR, PF, THD and currents come from a plant model driven by the
      ${d.simulated ? 'simulated' : 'live'} voltage, frequency and breaker states.</p>`;
    $$('[data-act]', body).forEach((b) => b.addEventListener('click', () => this.onAction(b.dataset.act)));
  }
}
