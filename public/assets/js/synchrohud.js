// Floating IEEE 1547 / ANSI 25 synchroscope + phasor widget, shown while the
// microgrid is islanded. The 400 V bus phasor is the reference (12 o'clock);
// the utility phasor rotates at Δθ = θ_utility − θ_bus. Between 10 Hz
// telemetry updates the angle is extrapolated with the slip frequency so the
// phasor turns smoothly at 60 FPS.

import { fmt, fmtSigned } from './util.js';

const SVGNS = 'http://www.w3.org/2000/svg';
// Dashboard copy while grid-tied: both sides are one bus, so the phasors sit together at 0°
function inlineClosed(hud, open, now, d, s) {
  if (!hud.inline) return false;
  if (!hud.visible) { hud.visible = true; hud.root.classList.add('on'); hud.root.setAttribute('aria-hidden', 'false'); }
  if (open || now < hud.lockedUntil) return false;
  hud.theta = 0; hud.slip = 0;
  hud.setWindow(s.sync_dtheta_deg);
  hud.root.dataset.state = 'locked';
  hud.root.querySelector('.sh-state').textContent = 'ON THE GRID · BREAKER CLOSED';
  hud.root.querySelector('.sh-dtheta').textContent = '0.0°';
  hud.util.setAttribute('transform', 'rotate(0)');
  const rows = { dtheta: '0.0°', df: `${fmtSigned(0, 3)} Hz`, dv: `${fmtSigned(d.sync_dv_v || 0, 1)} V`, grid: d.sync_ok === false ? 'unstable' : 'stable' };
  for (const [k, v] of Object.entries(rows)) {
    const li = hud.root.querySelector(`[data-k="${k}"]`);
    li.classList.add('ok'); li.classList.remove('bad');
    li.querySelector('b').textContent = v;
  }
  return true;
}
const wrap = (d) => { let x = d % 360; if (x > 180) x -= 360; if (x <= -180) x += 360; return x; };

export class SynchroHud {
  constructor(root, { onAction, inline = false }) {
    this.inline = inline;           // dashboard copy: always visible, no buttons of its own
    this.root = root;
    this.onAction = onAction;
    this.theta = 0; this.slip = 0; this.t0 = performance.now();
    this.visible = false;
    this.lockedUntil = 0;
    root.innerHTML = `
      <div class="sh-dial">
        <svg viewBox="-100 -100 200 200" aria-label="Synchroscope: phase angle between utility and microgrid bus">
          <circle r="92" class="sh-face"/>
          <path class="sh-window" d=""/>
          <g class="sh-ticks"></g>
          <circle r="70" class="sh-inner"/>
          <line class="sh-bus" x1="0" y1="0" x2="0" y2="-70"/>
          <g class="sh-util"><line x1="0" y1="0" x2="0" y2="-70"/><circle cy="-70" r="4.5"/></g>
          <circle r="5" class="sh-hub"/>
          <text class="sh-top" y="-80" text-anchor="middle">0°</text>
        </svg>
        <div class="sh-center"><b class="mono sh-dtheta">—</b><span>Δθ</span></div>
      </div>
      <div class="sh-side">
        <div class="sh-title"><span class="sh-led"></span><span class="sh-state">ISLANDED</span></div>
        <ul class="sh-checks">
          <li data-k="dtheta"><span>Δθ phase</span><b class="mono"></b><i class="mono"></i></li>
          <li data-k="df"><span>Δf slip</span><b class="mono"></b><i class="mono"></i></li>
          <li data-k="dv"><span>ΔV</span><b class="mono"></b><i class="mono"></i></li>
          <li data-k="grid"><span>Utility</span><b class="mono"></b><i class="mono">100 ms</i></li>
        </ul>
        <div class="sh-legend"><span><i class="lg-bus"></i>400 V bus (ref)</span><span><i class="lg-util"></i>utility</span></div>
        ${inline ? '' : `<div class="sh-btns">
          <button class="btn primary" data-act="sync_reclose">Sync-check re-close</button>
          <button class="btn danger" data-act="unsafe_reclose" title="Close without waiting for the sync-check window">Unsafe</button>
        </div>`}
      </div>`;
    this.util = root.querySelector('.sh-util');
    this.win = root.querySelector('.sh-window');
    const ticks = root.querySelector('.sh-ticks');
    for (let a = 0; a < 360; a += 15) {
      const l = document.createElementNS(SVGNS, 'line');
      const r0 = a % 90 === 0 ? 78 : a % 45 === 0 ? 82 : 86;
      l.setAttribute('x1', 0); l.setAttribute('y1', -r0); l.setAttribute('x2', 0); l.setAttribute('y2', -90);
      l.setAttribute('transform', `rotate(${a})`);
      ticks.appendChild(l);
    }
    root.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => this.onAction(b.dataset.act)));
    this.setWindow(5);
  }

  setWindow(deg) {
    if (deg === this.winDeg) return;
    this.winDeg = deg;
    const r = 92; const a = (deg * Math.PI) / 180;
    const x = r * Math.sin(a); const y = -r * Math.cos(a);
    this.win.setAttribute('d', `M0 0 L${-x.toFixed(2)} ${y.toFixed(2)} A${r} ${r} 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Z`);
  }

  // 10 Hz: new telemetry
  update(d, s) {
    const open = d.pcc_breaker !== 'CLOSED';
    const now = performance.now();
    if (open) {
      this.theta = d.dtheta_deg; this.slip = d.sync_df_hz; this.t0 = now;
    }
    if (inlineClosed(this, open, now, d, s)) return;
    const show = this.inline || open || now < this.lockedUntil;
    if (show !== this.visible) {
      this.visible = show;
      this.root.classList.toggle('on', show);
      this.root.setAttribute('aria-hidden', String(!show));
    }
    if (!open) return;
    this.setWindow(s.sync_dtheta_deg);
    const rows = {
      dtheta: [Math.abs(d.dtheta_deg) < s.sync_dtheta_deg, `${fmtSigned(d.dtheta_deg, 1)}°`, `< ${s.sync_dtheta_deg}°`],
      df: [Math.abs(d.sync_df_hz) < s.sync_df_hz, `${fmtSigned(d.sync_df_hz, 3)} Hz`, `< ${s.sync_df_hz}`],
      dv: [Math.abs(d.sync_dv_v) < s.sync_dv_v, `${fmtSigned(d.sync_dv_v, 1)} V`, `< ${s.sync_dv_v}`],
      grid: [!!d.sync_ok, d.sync_ok ? 'stable' : 'unstable', '100 ms'],
    };
    for (const [k, [ok, val, lim]] of Object.entries(rows)) {
      const li = this.root.querySelector(`[data-k="${k}"]`);
      li.classList.toggle('ok', ok); li.classList.toggle('bad', !ok);
      li.querySelector('b').textContent = val;
      li.querySelector('i').textContent = lim;
    }
    const syncing = d.sync_state === 'SYNCING';
    const allOk = Object.values(rows).every((r) => r[0]);
    this.root.dataset.state = syncing ? 'syncing' : allOk ? 'ready' : 'islanded';
    this.root.querySelector('.sh-state').textContent = syncing
      ? (d.sync_ok ? 'SYNCHRONIZING · SLEWING INVERTER PHASE' : 'SYNCHRONIZER ARMED · WAITING FOR UTILITY')
      : allOk ? 'IN SYNC WINDOW · READY TO CLOSE' : `ISLANDED · ${fmt(d.bus_v_v ?? d.island_v_v, 1)} V · ${fmt(d.bus_f_hz ?? d.island_f_hz, 2)} Hz`;
    this.frame(now);       // keep the Δθ readouts and the phasor on the same instant
  }

  locked() {
    this.lockedUntil = performance.now() + 2600;
    this.theta = 0; this.slip = 0;
    this.root.dataset.state = 'locked';
    this.root.querySelector('.sh-state').textContent = 'PHASE LOCKED · PCC CLOSED';
    this.root.querySelector('.sh-dtheta').textContent = '0.0°';
    this.util.setAttribute('transform', 'rotate(0)');
  }

  // every animation frame
  frame(now) {
    if (!this.visible || this.root.dataset.state === 'locked') return;
    const dt = Math.min(0.35, (now - this.t0) / 1000);
    const th = wrap(this.theta + 360 * this.slip * dt);
    this.util.setAttribute('transform', `rotate(${th.toFixed(2)})`);
    const txt = `${fmtSigned(th, 1)}°`;
    this.root.querySelector('.sh-dtheta').textContent = txt;
    const li = this.root.querySelector('[data-k="dtheta"]');
    li.querySelector('b').textContent = txt;
    const ok = Math.abs(th) < (this.winDeg || 5);
    li.classList.toggle('ok', ok); li.classList.toggle('bad', !ok);
  }
}
