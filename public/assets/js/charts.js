// Canvas charts: synchronized strip charts (zoom / pan / hover / draggable
// thresholds), latency histogram (log axis) and protection trip curves.

import { fitCanvas, cssVar, clamp, fmt } from './util.js';

const FONT = '11px "JetBrains Mono", ui-monospace, Consolas, monospace';

// Shared time window for all strip charts.
export class TimeView {
  constructor() {
    this.windowMs = 10000;
    this.offsetMs = 0;      // 0 = follow live edge
    this.listeners = new Set();
  }
  get live() { return this.offsetMs === 0; }
  set(windowMs, offsetMs) {
    this.windowMs = clamp(windowMs, 2000, 120000);
    this.offsetMs = Math.max(0, offsetMs);
    this.listeners.forEach((fn) => fn());
  }
  reset() { this.set(10000, 0); }
}

function niceStep(rangeMs) {
  const target = rangeMs / 5;
  const steps = [500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
  return steps.find((s) => s >= target) || 60000;
}

export class StripChart {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} o { idx, unit, dp, min, max, ticks, view, getData, thresholds(),
   *                     editable(), onThreshold(key, value), tip }
   */
  constructor(canvas, o) {
    this.c = canvas;
    this.o = o;
    this.hoverX = null;
    this.drag = null;
    this.layout = null;
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerleave', () => { this.hoverX = null; this.draw(); });
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('pointercancel', (e) => this.onUp(e));
    canvas.addEventListener('dblclick', () => o.view.reset());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const f = e.deltaY > 0 ? 1.25 : 0.8;
      o.view.set(o.view.windowMs * f, o.view.offsetMs);
    }, { passive: false });
  }

  yOf(v) {
    const { T, ph } = this.layout;
    const { min, max } = this.o;
    return T + (1 - (clamp(v, min, max) - min) / (max - min)) * ph;
  }

  vOf(y) {
    const { T, ph } = this.layout;
    const { min, max } = this.o;
    return min + (1 - (y - T) / ph) * (max - min);
  }

  hitThreshold(y) {
    if (!this.layout || !this.o.editable()) return null;
    for (const th of this.o.thresholds()) {
      if (th.draggable && Math.abs(this.yOf(th.value) - y) <= 6) return th;
    }
    return null;
  }

  onMove(e) {
    this.hoverX = e.offsetX;
    if (this.drag && this.drag.type === 'th') {
      const v = clamp(this.vOf(e.offsetY), this.o.min, this.o.max);
      const step = this.o.dragStep || 0.01;
      this.o.onThreshold(this.drag.th, Math.round(v / step) * step);
    } else if (this.drag && this.drag.type === 'pan') {
      const { pw } = this.layout;
      const dx = e.offsetX - this.drag.x;
      const span = this.o.view.windowMs;
      this.o.view.set(span, this.drag.offset + (dx / pw) * span);
    } else {
      this.c.style.cursor = this.hitThreshold(e.offsetY) ? 'ns-resize' : 'crosshair';
    }
    this.draw();
  }

  onDown(e) {
    const th = this.hitThreshold(e.offsetY);
    this.c.setPointerCapture(e.pointerId);
    this.drag = th ? { type: 'th', th } : { type: 'pan', x: e.offsetX, offset: this.o.view.offsetMs };
  }

  onUp(e) {
    if (this.drag) {
      try { this.c.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    this.drag = null;
  }

  draw() {
    const { g, w, h } = fitCanvas(this.c);
    const o = this.o;
    const data = o.getData();
    const narrow = w < 520;
    const L = narrow ? 38 : 46; const R = narrow ? 74 : 116; const T = 8; const B = 20;
    const pw = Math.max(10, w - L - R); const ph = Math.max(10, h - T - B);
    this.layout = { L, R, T, B, pw, ph };
    const latest = data.length ? data[data.length - 1][0] : 0;
    const tEnd = latest - o.view.offsetMs;
    const tStart = tEnd - o.view.windowMs;
    const x = (t) => L + ((t - tStart) / o.view.windowMs) * pw;

    g.font = FONT;
    // islanded shading
    let runStart = null;
    g.fillStyle = 'rgba(220,60,61,0.07)';
    for (let i = 0; i <= data.length; i++) {
      const s = data[i];
      const open = s && s[4] === 1 && s[0] >= tStart && s[0] <= tEnd;
      if (open && runStart === null) runStart = s[0];
      if ((!open || i === data.length) && runStart !== null) {
        const tEndRun = s && !open ? s[0] : tEnd;
        const x0 = Math.max(L, x(runStart)); const x1 = Math.min(L + pw, x(tEndRun));
        if (x1 > x0) {
          g.fillRect(x0, T, x1 - x0, ph);
          if (x1 - x0 > 60) {
            g.fillStyle = cssVar('--text-3'); g.textAlign = 'left'; g.textBaseline = 'top';
            g.fillText('ISLANDED', x0 + 6, T + 4);
            g.fillStyle = 'rgba(220,60,61,0.07)';
          }
        }
        runStart = null;
      }
    }

    // grid + y ticks
    g.textBaseline = 'middle';
    for (const tv of o.ticks) {
      const yy = Math.round(this.yOf(tv)) + 0.5;
      g.strokeStyle = cssVar('--grid'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke();
      g.fillStyle = cssVar('--text-3'); g.textAlign = 'right';
      g.fillText(String(tv), L - 8, yy);
    }
    // x ticks
    const step = niceStep(o.view.windowMs);
    g.textBaseline = 'top';
    for (let s = 0; s <= o.view.windowMs + 1; s += step) {
      const xx = L + pw - (s / o.view.windowMs) * pw;
      const secs = -(s + o.view.offsetMs) / 1000;
      g.fillStyle = cssVar('--text-3');
      g.textAlign = s === 0 ? 'right' : xx - L < 20 ? 'left' : 'center';
      g.fillText(s === 0 && o.view.live ? 'now' : `${secs.toFixed(Math.abs(secs) < 10 && step < 1000 ? 1 : 0)}s`, xx, T + ph + 6);
    }
    g.strokeStyle = cssVar('--axis');
    g.beginPath(); g.moveTo(L, T + ph + 0.5); g.lineTo(L + pw, T + ph + 0.5); g.stroke();

    // thresholds: colored dashed mark, label in secondary ink (labels de-overlapped)
    const editable = o.editable();
    const ths = o.thresholds().filter((th) => th.value >= o.min && th.value <= o.max)
      .map((th) => ({ th, y: Math.round(this.yOf(th.value)) + 0.5 }))
      .sort((a, b) => a.y - b.y);
    let prevLabelY = -Infinity;
    for (const item of ths) {
      item.ly = Math.max(item.y, prevLabelY + 12);
      prevLabelY = item.ly;
    }
    const overflow = ths.length ? ths[ths.length - 1].ly - (T + ph + 4) : 0;
    if (overflow > 0) ths.forEach((it) => { it.ly -= overflow; });
    for (const { th, y: yy, ly } of ths) {
      g.strokeStyle = cssVar(th.kind === 'trip' ? '--critical' : th.kind === 'delayed' ? '--serious' : '--warning');
      g.lineWidth = this.drag && this.drag.th && this.drag.th.key === th.key ? 2.5 : 1.25;
      g.setLineDash(th.kind === 'delayed' ? [2, 4] : [6, 4]);
      g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke();
      g.setLineDash([]);
      g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText(narrow ? th.label.replace(/ [\d.]+s$/, '') : th.label, L + pw + 8, ly);
      if (editable && th.draggable) {
        g.fillStyle = g.strokeStyle;
        g.beginPath(); g.arc(L + pw, yy, 3.5, 0, Math.PI * 2); g.fill();
      }
    }

    if (data.length < 2) return;

    // series with per-pixel min/max decimation. o.series (optional) draws
    // several traces, e.g. utility (dashed) under the 400 V bus (solid).
    const series = o.series || [{ idx: o.idx, color: '--series', width: 2 }];
    const colorOf = (sr) => (sr.color.startsWith('--') ? cssVar(sr.color) : sr.color);
    g.save();
    g.beginPath(); g.rect(L, T - 2, pw, ph + 4); g.clip();
    for (const sr of series) {
      g.strokeStyle = colorOf(sr); g.lineWidth = sr.width || 2; g.lineJoin = 'round'; g.lineCap = sr.dash ? 'butt' : 'round';
      g.setLineDash(sr.dash || []);
      g.shadowColor = sr.glow ? colorOf(sr) : 'transparent';
      g.shadowBlur = sr.glow || 0;
      g.beginPath();
      let col = null; let mn = 0; let mx = 0; let started = false; let lastY = 0;
      const flush = () => {
        if (col === null) return;
        const y1 = this.yOf(mx); const y2 = this.yOf(mn);
        if (!started) { g.moveTo(col, lastY); started = true; }
        if (sr.dash) g.lineTo(col, (y1 + y2) / 2);           // dashes survive decimation
        else { g.lineTo(col, y1); g.lineTo(col, y2); g.lineTo(col, lastY); }
      };
      for (const smp of data) {
        if (smp[0] < tStart - 100 || smp[0] > tEnd + 100) continue;
        const v = smp[sr.idx] ?? smp[o.idx];
        const px = Math.round(x(smp[0]));
        if (px !== col) {
          flush();
          col = px; mn = v; mx = v;
        } else {
          mn = Math.min(mn, v); mx = Math.max(mx, v);
        }
        lastY = this.yOf(v);
      }
      flush();
      g.stroke();
    }
    g.setLineDash([]);
    g.shadowBlur = 0;
    g.restore();

    const dot = (px, py, sr) => {
      g.fillStyle = cssVar('--panel-solid'); g.beginPath(); g.arc(px, py, 6, 0, Math.PI * 2); g.fill();
      g.fillStyle = colorOf(sr); g.beginPath(); g.arc(px, py, 4, 0, Math.PI * 2); g.fill();
    };
    const valOf = (smp, sr) => smp[sr.idx] ?? smp[o.idx];

    // live edge marker
    if (o.view.live) {
      const last = data[data.length - 1];
      for (const sr of series) dot(x(last[0]), this.yOf(valOf(last, sr)), sr);
    }

    // hover
    if (this.hoverX !== null && this.hoverX >= L && this.hoverX <= L + pw && !(this.drag && this.drag.type === 'th')) {
      const tH = tStart + ((this.hoverX - L) / pw) * o.view.windowMs;
      let best = null; let bd = Infinity;
      for (const smp of data) {
        const dd = Math.abs(smp[0] - tH);
        if (dd < bd) { bd = dd; best = smp; }
      }
      if (best && bd < o.view.windowMs / 50) {
        const hx = x(best[0]);
        g.strokeStyle = cssVar('--text-3'); g.lineWidth = 1;
        g.beginPath(); g.moveTo(Math.round(hx) + 0.5, T); g.lineTo(Math.round(hx) + 0.5, T + ph); g.stroke();
        let hy = 0;
        for (const sr of series) { hy = this.yOf(valOf(best, sr)); dot(hx, hy, sr); }
        const tip = o.tip;
        tip.hidden = false;
        const vals = series.length > 1
          ? series.map((sr) => `${sr.name} ${fmt(valOf(best, sr), o.dp)}`).join(' · ') + ` ${o.unit}`
          : `${fmt(valOf(best, series[0]), o.dp)} ${o.unit}`;
        tip.textContent = `${((best[0] - latest) / 1000).toFixed(2)} s · ${vals}${best[4] ? ' · islanded' : ''}`;
        const tw = tip.offsetWidth;
        tip.style.left = `${clamp(hx + 12, 4, w - tw - 4)}px`;
        tip.style.top = `${clamp(hy - 34, 0, h - 30)}px`;
        return;
      }
    }
    o.tip.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Latency histogram on a log time axis
// ---------------------------------------------------------------------------
export class LatencyHistogram {
  constructor(canvas, tip) {
    this.c = canvas;
    this.tip = tip;
    this.hoverX = null;
    this.state = null;
    canvas.addEventListener('pointermove', (e) => { this.hoverX = e.offsetX; this.draw(this.state); });
    canvas.addEventListener('pointerleave', () => { this.hoverX = null; this.draw(this.state); });
  }

  draw(state) {
    this.state = state;
    const { g, w, h } = fitCanvas(this.c);
    if (!state) return;
    const { edges, counts, budget, trips } = state;
    const L = 40; const R = 12; const T = 14; const B = 22;
    const pw = w - L - R; const ph = h - T - B;
    const lo = 0.5; const hi = 20000;
    const lx = (us) => L + ((Math.log10(clamp(us, lo, hi)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * pw;
    const total = counts.reduce((a, b) => a + b, 0) || 1;
    const maxLog = Math.log10(1 + Math.max(...counts, 1));

    g.font = FONT;
    g.textBaseline = 'top';
    for (const t of [1, 10, 100, 1000, 10000]) {
      const xx = Math.round(lx(t)) + 0.5;
      g.strokeStyle = cssVar('--grid');
      g.beginPath(); g.moveTo(xx, T); g.lineTo(xx, T + ph); g.stroke();
      g.fillStyle = cssVar('--text-3'); g.textAlign = 'center';
      g.fillText(t >= 1000 ? `${t / 1000} ms` : `${t} µs`, xx, T + ph + 6);
    }
    g.strokeStyle = cssVar('--axis');
    g.beginPath(); g.moveTo(L, T + ph + 0.5); g.lineTo(L + pw, T + ph + 0.5); g.stroke();
    g.save(); g.translate(12, T + ph / 2); g.rotate(-Math.PI / 2);
    g.fillStyle = cssVar('--text-3'); g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('log count', 0, 0); g.restore();

    let hoverBin = null;
    for (let i = 0; i < counts.length; i++) {
      const a = i === 0 ? lo : edges[i - 1];
      const b = i < edges.length ? edges[i] : hi;
      const x0 = lx(a) + 1; const x1 = lx(b) - 1;
      const hh = counts[i] ? Math.max(2, (Math.log10(1 + counts[i]) / maxLog) * ph) : 0;
      const over = a >= budget;
      g.fillStyle = cssVar(over ? '--critical' : '--series');
      if (hh > 0) {
        const r = Math.min(4, (x1 - x0) / 2, hh);
        g.beginPath();
        g.moveTo(x0, T + ph); g.lineTo(x0, T + ph - hh + r);
        g.quadraticCurveTo(x0, T + ph - hh, x0 + r, T + ph - hh);
        g.lineTo(x1 - r, T + ph - hh); g.quadraticCurveTo(x1, T + ph - hh, x1, T + ph - hh + r);
        g.lineTo(x1, T + ph); g.closePath(); g.fill();
      }
      if (this.hoverX !== null && this.hoverX >= x0 - 1 && this.hoverX <= x1 + 1) hoverBin = { i, a, b, x0, x1, hh };
    }

    // budget line
    const bx = Math.round(lx(budget)) + 0.5;
    g.strokeStyle = cssVar('--warning'); g.setLineDash([5, 4]); g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(bx, T - 4); g.lineTo(bx, T + ph); g.stroke(); g.setLineDash([]);
    g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'top';
    g.fillText(`budget ${budget} µs`, bx + 5, T - 4);

    // trip latencies as markers on the axis
    for (const us of trips) {
      const tx = lx(us);
      g.fillStyle = cssVar('--panel-solid'); g.beginPath(); g.arc(tx, T + ph, 6, 0, Math.PI * 2); g.fill();
      g.fillStyle = cssVar('--critical'); g.beginPath(); g.arc(tx, T + ph, 4, 0, Math.PI * 2); g.fill();
    }

    if (hoverBin) {
      const n = counts[hoverBin.i];
      this.tip.hidden = false;
      const range = hoverBin.i === counts.length - 1 ? `≥ ${hoverBin.a} µs` : `${hoverBin.i === 0 ? '<' : `${hoverBin.a}–`}${hoverBin.b} µs`;
      this.tip.textContent = `${range}: ${n.toLocaleString()} frames (${((n / total) * 100).toFixed(n / total < 0.01 ? 3 : 1)} %)`;
      this.tip.style.left = `${clamp(hoverBin.x1 + 8, 0, w - this.tip.offsetWidth - 4)}px`;
      this.tip.style.top = `${Math.max(0, T + ph - hoverBin.hh - 30)}px`;
    } else {
      this.tip.hidden = true;
    }
  }
}

// Percentile estimate from histogram buckets (upper edge of the bucket).
export function histPercentile(edges, counts, p) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = total * p;
  let acc = 0;
  for (let i = 0; i < counts.length; i++) {
    acc += counts[i];
    if (acc >= target) return i < edges.length ? edges[i] : Infinity;
  }
  return Infinity;
}

// ---------------------------------------------------------------------------
// Protection trip curves: value vs. clearing time (log axis)
// ---------------------------------------------------------------------------
export class TripCurve {
  constructor(canvas) {
    this.c = canvas;
    this.trail = [];
  }

  draw({ quantity, s, value, pickupS }) {
    const { g, w, h } = fitCanvas(this.c);
    const L = 48; const R = 14; const T = 12; const B = 22;
    const pw = w - L - R; const ph = h - T - B;
    const freq = quantity === 'f';
    const yMin = freq ? 47.5 : 160; const yMax = freq ? 51.5 : 290;
    const tMin = 0.01; const tMax = 10;
    const tx = (t) => L + ((Math.log10(clamp(t, tMin, tMax)) - Math.log10(tMin)) / (Math.log10(tMax) - Math.log10(tMin))) * pw;
    const ty = (v) => T + (1 - (clamp(v, yMin, yMax) - yMin) / (yMax - yMin)) * ph;
    g.font = FONT;

    // trip regions
    const regions = freq ? [
      { from: tMin, lo: yMin, hi: s.uf_fast_hz, label: 'UF fast' },
      { from: s.uf1_ms / 1000, lo: yMin, hi: s.uf1_hz, label: 'UF1' },
      { from: s.of2_ms / 1000, lo: s.of2_hz, hi: yMax, label: 'OF2' },
      { from: s.of1_ms / 1000, lo: s.of1_hz, hi: yMax, label: 'OF1' },
    ] : [
      { from: tMin, lo: yMin, hi: s.uv_fast_v, label: 'UV fast' },
      { from: s.ov2_ms / 1000, lo: s.ov2_v, hi: yMax, label: 'OV2' },
      { from: s.ov1_ms / 1000, lo: s.ov1_v, hi: yMax, label: 'OV1' },
    ];
    for (const r of regions) {
      g.fillStyle = 'rgba(220,60,61,0.13)';
      g.fillRect(tx(r.from), ty(r.hi), tx(tMax) - tx(r.from), ty(r.lo) - ty(r.hi));
      const boundary = r.hi === yMax ? r.lo : r.hi;       // edge that faces the normal band
      g.strokeStyle = cssVar('--critical'); g.lineWidth = 1.25;
      g.beginPath(); g.moveTo(tx(r.from), ty(r.lo)); g.lineTo(tx(r.from), ty(r.hi)); g.stroke();
      g.beginPath(); g.moveTo(tx(r.from), ty(boundary)); g.lineTo(tx(tMax), ty(boundary)); g.stroke();
      g.fillStyle = cssVar('--text-2'); g.textAlign = 'left'; g.textBaseline = 'middle';
      const ly = r.hi === yMax ? ty(r.lo) - 9 : ty(r.hi) + 9;
      g.fillText(r.label, tx(r.from) + 5, ly);
    }
    // alarm band
    const wlo = freq ? s.warn_uf_hz : s.warn_uv_v; const whi = freq ? s.warn_of_hz : s.warn_ov_v;
    g.strokeStyle = cssVar('--warning'); g.setLineDash([4, 4]); g.lineWidth = 1;
    for (const v of [wlo, whi]) {
      g.beginPath(); g.moveTo(L, Math.round(ty(v)) + 0.5); g.lineTo(L + pw, Math.round(ty(v)) + 0.5); g.stroke();
    }
    g.setLineDash([]);

    // axes
    g.textBaseline = 'top';
    for (const t of [0.01, 0.1, 1, 10]) {
      g.fillStyle = cssVar('--text-3'); g.textAlign = 'center';
      g.fillText(t < 1 ? `${t * 1000} ms` : `${t} s`, tx(t), T + ph + 6);
    }
    g.textBaseline = 'middle'; g.textAlign = 'right';
    const ticks = freq ? [48, 49, 50, 51] : [175, 200, 225, 250, 275];
    for (const v of ticks) {
      g.fillStyle = cssVar('--text-3'); g.fillText(String(v), L - 8, ty(v));
      g.strokeStyle = cssVar('--grid'); g.beginPath(); g.moveTo(L, Math.round(ty(v)) + 0.5); g.lineTo(L + pw, Math.round(ty(v)) + 0.5); g.stroke();
    }

    // operating point (time in pickup on x)
    const px = tx(Math.max(tMin, pickupS || tMin));
    const py = ty(value);
    this.trail.push([px, py]);
    if (this.trail.length > 30) this.trail.shift();
    g.strokeStyle = 'rgba(51,140,237,0.35)'; g.lineWidth = 2;
    g.beginPath();
    this.trail.forEach(([a, b], i) => (i ? g.lineTo(a, b) : g.moveTo(a, b)));
    g.stroke();
    g.fillStyle = cssVar('--panel-solid'); g.beginPath(); g.arc(px, py, 7, 0, Math.PI * 2); g.fill();
    g.fillStyle = cssVar('--series'); g.beginPath(); g.arc(px, py, 5, 0, Math.PI * 2); g.fill();
    g.fillStyle = cssVar('--text'); g.textAlign = px > L + pw - 90 ? 'right' : 'left'; g.textBaseline = 'bottom';
    g.fillText(`${fmt(value, freq ? 2 : 1)} ${freq ? 'Hz' : 'V'}`, px + (px > L + pw - 90 ? -10 : 10), py - 6);
  }
}
