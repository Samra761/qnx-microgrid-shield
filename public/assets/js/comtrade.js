// COMTRADE-style fault capture: reconstructs 3-phase instantaneous voltage
// and PCC current waveforms for the 200 ms before and after a trip, renders
// them in a modal and exports IEEE C37.111-1999 ASCII .cfg/.dat (+ CSV).

import { $, fitCanvas, cssVar, clamp, fmt, download } from './util.js';

const FS = 4000;               // samples per second (80 per 50 Hz cycle)
const PRE_MS = 200;
const POST_MS = 200;
const CONTACT_PART_MS = 40;    // breaker contacts separate ~2 cycles after the trip command
const EV_SHED_MS = 80;         // EV feeder contactor drops after the PCC opens

function interp(samples, t, idx) {
  if (!samples.length) return NaN;
  if (t <= samples[0][0]) return samples[0][idx];
  const last = samples[samples.length - 1];
  if (t >= last[0]) return last[idx];
  let lo = 0; let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid][0] <= t) lo = mid; else hi = mid;
  }
  const a = samples[lo]; const b = samples[hi];
  const u = (t - a[0]) / (b[0] - a[0] || 1);
  return a[idx] + (b[idx] - a[idx]) * u;
}

/**
 * @param {object} o { id, samples:[t_ms,f,v,rocof,pccOpen], tTrip, info:{...}, pccKw, pccKvar, resolutionMs, source }
 */
export function buildCapture(o) {
  const n = Math.round(((PRE_MS + POST_MS) / 1000) * FS) + 1;
  const t = new Float64Array(n);
  const ch = { VA: new Float64Array(n), VB: new Float64Array(n), VC: new Float64Array(n),
    IA: new Float64Array(n), IB: new Float64Array(n), IC: new Float64Array(n) };
  const dig = { TRIP: new Uint8Array(n), PCC_52A: new Uint8Array(n), EV_SHED: new Uint8Array(n) };
  const phi = Math.atan2(o.pccKvar, Math.max(1e-6, Math.abs(o.pccKw)));
  const s = Math.hypot(o.pccKw, o.pccKvar) * 1000;      // VA, three-phase
  const sign = o.pccKw >= 0 ? 1 : -1;                    // import vs export
  const interrupted = [false, false, false];
  let theta = 0;
  const shifts = [0, -2 * Math.PI / 3, 2 * Math.PI / 3];
  const prevI = [0, 0, 0];
  let openAt = null;

  for (let k = 0; k < n; k++) {
    const tm = -PRE_MS + (k * 1000) / FS;
    t[k] = tm;
    const f = interp(o.samples, o.tTrip + tm, 1);
    const v = interp(o.samples, o.tTrip + tm, 2);
    theta += (2 * Math.PI * f) / FS;
    const vpk = Math.SQRT2 * v;
    const ipk = v > 1 ? (Math.SQRT2 * s) / (3 * v) : 0;
    ['VA', 'VB', 'VC'].forEach((name, p) => { ch[name][k] = vpk * Math.sin(theta + shifts[p]); });
    ['IA', 'IB', 'IC'].forEach((name, p) => {
      let i = sign * ipk * Math.sin(theta + shifts[p] - phi);
      // each pole interrupts at its first natural current zero after contact separation
      if (tm >= CONTACT_PART_MS && !interrupted[p] &&
          (ipk < 0.5 || (prevI[p] !== 0 && Math.sign(i) !== Math.sign(prevI[p])))) interrupted[p] = true;
      prevI[p] = i;
      if (interrupted[p]) i = 0;
      ch[name][k] = i;
    });
    if (openAt === null && interrupted.every(Boolean)) openAt = tm;
    dig.TRIP[k] = tm >= 0 && tm < 100 ? 1 : 0;
    dig.PCC_52A[k] = openAt === null ? 1 : 0;
    dig.EV_SHED[k] = tm >= EV_SHED_MS ? 1 : 0;
  }

  return {
    id: o.id, created: new Date(), tTrip: o.tTrip, info: o.info, source: o.source,
    resolutionMs: o.resolutionMs, t, ch, dig, n, fs: FS, openAt: openAt ?? POST_MS,
  };
}

export class CaptureModal {
  constructor(root) {
    this.root = root;
    this.canvas = $('#cap-canvas', root);
    this.tip = $('#cap-tip', root);
    this.cap = null;
    this.hoverX = null;
    $('#cap-close', root).addEventListener('click', () => this.close());
    root.addEventListener('click', (e) => { if (e.target === root) this.close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !root.hidden) this.close(); });
    $('#cap-export-cfg', root).addEventListener('click', () => this.cap && exportComtrade(this.cap));
    $('#cap-export-csv', root).addEventListener('click', () => this.cap && exportCsv(this.cap));
    this.canvas.addEventListener('pointermove', (e) => { this.hoverX = e.offsetX; this.draw(); });
    this.canvas.addEventListener('pointerleave', () => { this.hoverX = null; this.draw(); });
    window.addEventListener('resize', () => !root.hidden && this.draw());
  }

  open(cap) {
    this.cap = cap;
    this.root.hidden = false;
    document.body.classList.add('modal-open');
    const i = cap.info;
    $('#cap-title', this.root).textContent = `Fault capture #${cap.id}: trip ${i.trip_no} (${i.causes})`;
    $('#cap-meta', this.root).innerHTML = `
      <span><b>${fmt(i.trip_us, 2)} µs</b> sample → trip command (ClockCycles)</span>
      <span>clearing ${fmt(i.clearing_ms, 0)} ms</span>
      <span>breaker open +${fmt(cap.openAt, 1)} ms (3 poles at current zero)</span>
      <span>${cap.fs} samples/s · ±200 ms</span>
      <span class="muted">${cap.source === 'SIM' ? 'Simulated 1 kHz telemetry' : `Reconstructed from ${cap.resolutionMs} ms RMS telemetry`}</span>`;
    requestAnimationFrame(() => this.draw());
    $('#cap-close', this.root).focus();
  }

  close() {
    this.root.hidden = true;
    document.body.classList.remove('modal-open');
  }

  draw() {
    const cap = this.cap;
    if (!cap) return;
    const { g, w, h } = fitCanvas(this.canvas);
    const L = 56; const R = 16; const T = 10; const B = 24; const gap = 16;
    const pw = w - L - R;
    const panels = [
      { title: 'Voltage (V)', keys: ['VA', 'VB', 'VC'], hFrac: 0.4 },
      { title: 'PCC current (A)', keys: ['IA', 'IB', 'IC'], hFrac: 0.4 },
      { title: 'Digital', keys: ['TRIP', 'PCC_52A', 'EV_SHED'], hFrac: 0.2, digital: true },
    ];
    const avail = h - T - B - gap * (panels.length - 1);
    const colors = [cssVar('--series'), cssVar('--phase-b'), cssVar('--phase-c')];
    const x = (tm) => L + ((tm + PRE_MS) / (PRE_MS + POST_MS)) * pw;
    let y0 = T;
    g.font = '11px "JetBrains Mono", ui-monospace, monospace';
    const hoverK = this.hoverX === null ? null
      : clamp(Math.round(((this.hoverX - L) / pw) * (cap.n - 1)), 0, cap.n - 1);
    const readout = [];

    for (const p of panels) {
      const HEAD = 18;                                    // title / legend band above each plot
      g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'top';
      g.fillText(p.title, L, y0 + 2);
      if (!p.digital) {
        p.keys.forEach((key, c) => {
          const lx = L + pw - 150 + c * 50;
          g.fillStyle = colors[c]; g.fillRect(lx, y0 + 6, 12, 3);
          g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'middle';
          g.fillText(key, lx + 16, y0 + 8);
        });
      }
      y0 += HEAD;
      const ph = avail * p.hFrac - HEAD;
      g.strokeStyle = cssVar('--grid');
      g.strokeRect(L + 0.5, y0 + 0.5, pw, ph);
      if (p.digital) {
        const rowH = ph / p.keys.length;
        p.keys.forEach((key, r) => {
          const arr = cap.dig[key];
          const yb = y0 + (r + 1) * rowH - 4;
          g.fillStyle = cssVar('--text-2'); g.textAlign = 'right'; g.textBaseline = 'middle';
          g.fillText(key, L - 6, yb - rowH / 3);
          g.strokeStyle = colors[r]; g.lineWidth = 2;
          g.beginPath();
          for (let k = 0; k < cap.n; k += 2) {
            const yy = arr[k] ? yb - rowH * 0.6 : yb;
            if (k === 0) g.moveTo(x(cap.t[k]), yy); else g.lineTo(x(cap.t[k]), yy);
          }
          g.stroke();
          if (hoverK !== null) readout.push(`${key}=${arr[hoverK]}`);
        });
      } else {
        let peak = 1;
        for (const key of p.keys) for (const v of cap.ch[key]) peak = Math.max(peak, Math.abs(v));
        peak *= 1.1;
        const yy = (v) => y0 + ph / 2 - (v / peak) * (ph / 2);
        g.strokeStyle = cssVar('--grid'); g.beginPath(); g.moveTo(L, Math.round(yy(0)) + 0.5); g.lineTo(L + pw, Math.round(yy(0)) + 0.5); g.stroke();
        g.fillStyle = cssVar('--text-3'); g.textAlign = 'right'; g.textBaseline = 'middle';
        g.fillText(`${Math.round(peak)}`, L - 6, yy(peak) + 6);
        g.fillText(`${-Math.round(peak)}`, L - 6, yy(-peak) - 6);
        p.keys.forEach((key, c) => {
          const arr = cap.ch[key];
          g.strokeStyle = colors[c]; g.lineWidth = 1.4;
          g.beginPath();
          for (let k = 0; k < cap.n; k++) {
            if (k === 0) g.moveTo(x(cap.t[k]), yy(arr[k])); else g.lineTo(x(cap.t[k]), yy(arr[k]));
          }
          g.stroke();
          if (hoverK !== null) readout.push(`${key}=${arr[hoverK].toFixed(1)}`);
        });
      }
      y0 += ph + gap;
    }

    // markers
    const marks = [[0, 'TRIP cmd', '--critical'], [cap.openAt, '52-PCC open', '--warning']];
    for (const [tm, label, color] of marks) {
      const xx = Math.round(x(tm)) + 0.5;
      g.strokeStyle = cssVar(color); g.setLineDash([5, 4]); g.lineWidth = 1.2;
      g.beginPath(); g.moveTo(xx, T); g.lineTo(xx, h - B); g.stroke(); g.setLineDash([]);
      g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'bottom';
      g.fillText(label, xx + 4, h - B - 2);
    }
    // time axis
    g.textAlign = 'center'; g.textBaseline = 'top'; g.fillStyle = cssVar('--text-3');
    for (let tm = -200; tm <= 200; tm += 50) {
      g.textAlign = tm === -200 ? 'left' : tm === 200 ? 'right' : 'center';
      g.fillText(`${tm} ms`, x(tm), h - B + 6);
    }

    if (hoverK !== null && this.hoverX >= L && this.hoverX <= L + pw) {
      const xx = Math.round(x(cap.t[hoverK])) + 0.5;
      g.strokeStyle = cssVar('--text-3'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(xx, T); g.lineTo(xx, h - B); g.stroke();
      this.tip.hidden = false;
      this.tip.textContent = `t=${cap.t[hoverK].toFixed(2)} ms  ${readout.join('  ')}`;
      this.tip.style.left = `${clamp(xx + 10, 0, w - this.tip.offsetWidth - 4)}px`;
      this.tip.style.top = '8px';
    } else {
      this.tip.hidden = true;
    }
  }
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function comtradeTime(date, offsetUs) {
  const d = new Date(date.getTime() + Math.floor(offsetUs / 1000));
  const us = ((offsetUs % 1000) + 1000) % 1000;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()},${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${pad(us, 3)}`;
}

export function exportComtrade(cap) {
  const A = 0.01;                                   // value = A * x  (x stored as integer)
  const analog = [['VA', 'A', 'V'], ['VB', 'B', 'V'], ['VC', 'C', 'V'], ['IA', 'A', 'A'], ['IB', 'B', 'A'], ['IC', 'C', 'A']];
  const digital = ['TRIP', 'PCC_52A', 'EV_SHED'];
  const triggerDate = cap.created;
  const cfg = [
    'QNX-MICROGRID-SHIELD,PCC-RELAY,1999',
    `${analog.length + digital.length},${analog.length}A,${digital.length}D`,
    ...analog.map(([name, ph, unit], i) => `${i + 1},${name},${ph},PCC,${unit},${A},0,0,-99999,99999,1,1,P`),
    ...digital.map((name, i) => `${i + 1},${name},,PCC,0`),
    '50',
    '1',
    `${cap.fs},${cap.n}`,
    comtradeTime(triggerDate, -PRE_MS * 1000),
    comtradeTime(triggerDate, 0),
    'ASCII',
    '1',
  ].join('\r\n');
  const rows = [];
  for (let k = 0; k < cap.n; k++) {
    const ts = Math.round((k * 1e6) / cap.fs);
    const a = analog.map(([name]) => clamp(Math.round(cap.ch[name][k] / A), -99999, 99999));
    const d = digital.map((name) => cap.dig[name][k]);
    rows.push([k + 1, ts, ...a, ...d].join(','));
  }
  const base = `microgrid_trip${cap.info.trip_no}_${triggerDate.toISOString().replace(/[:.]/g, '-')}`;
  download(`${base}.cfg`, `${cfg}\r\n`, 'text/plain');
  setTimeout(() => download(`${base}.dat`, `${rows.join('\r\n')}\r\n`, 'text/plain'), 300);
}

export function exportCsv(cap) {
  const head = 't_ms,VA_V,VB_V,VC_V,IA_A,IB_A,IC_A,TRIP,PCC_52A,EV_SHED';
  const rows = [head];
  for (let k = 0; k < cap.n; k++) {
    rows.push([cap.t[k].toFixed(3), ...['VA', 'VB', 'VC', 'IA', 'IB', 'IC'].map((c) => cap.ch[c][k].toFixed(2)),
      cap.dig.TRIP[k], cap.dig.PCC_52A[k], cap.dig.EV_SHED[k]].join(','));
  }
  download(`microgrid_trip${cap.info.trip_no}_capture.csv`, rows.join('\r\n'), 'text/csv');
}
