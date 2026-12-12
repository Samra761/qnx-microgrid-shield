// Synchroscope + sync-check (ANSI 25) panel.

import { $, fmt, fmtSigned } from './util.js';

const REASON_TEXT = {
  GRID_UNSTABLE: 'utility not stable for 100 ms',
  DTHETA: 'phase angle outside window',
  DF: 'slip frequency too high',
  DV: 'voltage difference too high',
};

export class Synchroscope {
  constructor(root) {
    this.root = root;
    this.needle = $('#sync-needle', root);
    this.diag = $('#sync-diag', root);
    this.lastLockout = null;
    this.diagTimer = null;
  }

  update(d, s) {
    const closed = d.pcc_breaker === 'CLOSED';
    const dth = closed ? 0 : d.dtheta_deg;
    const df = closed ? 0 : d.sync_df_hz;
    const dv = closed ? 0 : d.sync_dv_v;
    this.needle.setAttribute('transform', `rotate(${dth.toFixed(2)} 80 80)`);
    this.root.classList.toggle('spinning', !closed && Math.abs(df) > 0.2);

    const checks = [
      ['#chk-dtheta', Math.abs(dth) < s.sync_dtheta_deg, `${fmtSigned(dth, 1)}°`, `< ${s.sync_dtheta_deg}°`],
      ['#chk-df', Math.abs(df) < s.sync_df_hz, `${fmtSigned(df, 3)} Hz`, `< ${s.sync_df_hz} Hz`],
      ['#chk-dv', Math.abs(dv) < s.sync_dv_v, `${fmtSigned(dv, 1)} V`, `< ${s.sync_dv_v} V`],
      ['#chk-grid', !!d.sync_ok, d.sync_ok ? 'stable' : 'unstable', '100 ms'],
    ];
    for (const [sel, ok, val, lim] of checks) {
      const el = $(sel, this.root);
      el.classList.toggle('ok', ok);
      el.classList.toggle('bad', !ok);
      $('.val', el).textContent = val;
      $('.lim', el).textContent = lim;
    }

    let state; let cls;
    if (closed) { state = 'GRID-TIED · PCC CLOSED'; cls = 'good'; }
    else if (d.sync_state === 'SYNCING') { state = `SYNCHRONIZING · slip ${fmtSigned(df, 3)} Hz`; cls = 'warning'; }
    else { state = 'ISLANDED · PCC OPEN'; cls = 'critical'; }
    const st = $('#sync-state', this.root);
    st.textContent = state;
    st.className = `pill ${cls}`;
    $('#sync-island', this.root).textContent = closed ? '—' : `${fmt(d.island_f_hz, 3)} Hz · ${fmt(d.island_v_v, 1)} V`;
  }

  // Animated refusal diagnostic for a SYNC_LOCKOUT
  lockout(reasons, d) {
    const list = (reasons || []).map((r) => REASON_TEXT[r] || r);
    this.root.classList.remove('shake');
    void this.root.offsetWidth;              // restart the animation
    this.root.classList.add('shake');
    this.diag.hidden = false;
    this.diag.className = 'diag critical';
    this.diag.innerHTML = `<strong>SYNC LOCKOUT, re-close refused.</strong> ${list.join('; ') || 'conditions not met'}.
      Δθ ${fmtSigned(d.dtheta_deg, 1)}°, Δf ${fmtSigned(d.sync_df_hz, 3)} Hz, ΔV ${fmtSigned(d.sync_dv_v, 1)} V.
      Closing now would slam two out-of-phase sources together.`;
    clearTimeout(this.diagTimer);
    this.diagTimer = setTimeout(() => { this.diag.hidden = true; }, 9000);
  }

  message(html, cls = 'info', ms = 6000) {
    this.diag.hidden = false;
    this.diag.className = `diag ${cls}`;
    this.diag.innerHTML = html;
    clearTimeout(this.diagTimer);
    this.diagTimer = setTimeout(() => { this.diag.hidden = true; }, ms);
  }
}
