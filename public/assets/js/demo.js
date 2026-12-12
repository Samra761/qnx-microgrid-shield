// Guided judge walkthrough: a timed, multi-stage story that drives the
// scenario controls, camera and narration, with live telemetry chips.

import { escapeHtml } from './util.js';

export class GuidedDemo {
  /**
   * @param {HTMLElement} root   banner element
   * @param {object} o { stages:[{t0,t1,title,text(ctx),chips(ctx),cues:[{at,run}]}], total, onStart, onStop, context() }
   */
  constructor(root, o) {
    this.root = root;
    this.o = o;
    this.running = false;
    this.start0 = 0;
    this.fired = new Set();
    this.stageIdx = -1;
    root.innerHTML = `
      <div class="dm-top">
        <span class="dm-kicker" id="dm-kicker"></span>
        <div class="dm-segs" id="dm-segs">${o.stages.map((s, i) => `<button class="dm-seg" data-i="${i}" title="${escapeHtml(s.title)}"><i></i></button>`).join('')}</div>
        <span class="dm-clock mono" id="dm-clock"></span>
        <button class="dm-btn" id="dm-next" title="Next stage">Next ›</button>
        <button class="dm-btn exit" id="dm-exit" title="Exit the demo (Esc)">Exit Demo</button>
      </div>
      <h2 id="dm-title"></h2>
      <p id="dm-text"></p>
      <div class="dm-chips" id="dm-chips"></div>`;
    root.querySelector('#dm-exit').addEventListener('click', () => this.stop());
    root.querySelector('#dm-next').addEventListener('click', () => this.jump(this.stageIdx + 1));
    root.querySelectorAll('.dm-seg').forEach((b) => b.addEventListener('click', () => this.jump(Number(b.dataset.i))));
  }

  get elapsed() { return (performance.now() - this.start0) / 1000; }

  start() {
    this.running = true;
    this.fired.clear();
    this.stageIdx = -1;
    this.start0 = performance.now();
    this.root.hidden = false;
    this.root.classList.remove('done');
    requestAnimationFrame(() => this.root.classList.add('on'));
    this.o.onStart?.();
    this.tick();
  }

  stop(finished = false) {
    if (!this.running && !finished) {               // e.g. "Exit" on the completion card
      this.root.classList.remove('on');
      setTimeout(() => { if (!this.running) this.root.hidden = true; }, 350);
      return;
    }
    this.running = false;
    this.o.onStop?.(finished);
    if (finished) {
      this.root.classList.add('done');
      this.root.querySelector('#dm-kicker').textContent = 'WALKTHROUGH COMPLETE';
      this.root.querySelector('#dm-title').textContent = 'The hospital never lost power.';
      this.root.querySelector('#dm-text').innerHTML = this.o.summary?.() || '';
      this.root.querySelector('#dm-clock').textContent = '';
      this.root.querySelector('#dm-next').textContent = '↻ Replay';
      this.root.querySelector('#dm-next').onclick = (e) => { e.stopImmediatePropagation(); this.root.querySelector('#dm-next').onclick = null; this.root.querySelector('#dm-next').textContent = 'Next ›'; this.start(); };
      this.root.querySelectorAll('.dm-seg').forEach((b) => b.classList.add('past'));
      return;
    }
    this.root.classList.remove('on');
    setTimeout(() => { if (!this.running) this.root.hidden = true; }, 350);
  }

  // Jump to the start of stage i (fires that stage's cues from the top).
  jump(i) {
    if (!this.running) return;
    const st = this.o.stages[i];
    if (!st) { this.stop(true); return; }
    this.start0 = performance.now() - st.t0 * 1000;
    for (let k = 0; k < this.o.stages.length; k++) {
      this.o.stages[k].cues.forEach((c, j) => {
        const key = `${k}:${j}`;
        if (k < i) this.fired.add(key); else this.fired.delete(key);
      });
    }
    this.tick();
  }

  // Call every animation frame.
  tick() {
    if (!this.running) return;
    const t = this.elapsed;
    const stages = this.o.stages;
    if (t >= this.o.total) { this.stop(true); return; }
    stages.forEach((st, k) => st.cues.forEach((c, j) => {
      const key = `${k}:${j}`;
      if (!this.fired.has(key) && t >= st.t0 + c.at) { this.fired.add(key); try { c.run(); } catch (e) { console.error(e); } }
    }));
    const idx = stages.findIndex((s) => t >= s.t0 && t < s.t1);
    if (idx !== this.stageIdx && idx >= 0) {
      this.stageIdx = idx;
      const st = stages[idx];
      this.root.querySelector('#dm-kicker').textContent = `STAGE ${idx + 1} / ${stages.length} · ${st.window}`;
      this.root.querySelector('#dm-title').textContent = st.title;
      this.root.dataset.tone = st.tone || 'good';
      this.root.classList.remove('swap'); void this.root.offsetWidth; this.root.classList.add('swap');
    }
    this.root.querySelectorAll('.dm-seg').forEach((b, k) => {
      const s = stages[k];
      const p = Math.max(0, Math.min(1, (t - s.t0) / (s.t1 - s.t0)));
      b.querySelector('i').style.width = `${p * 100}%`;
      b.classList.toggle('cur', k === idx);
    });
    this.root.querySelector('#dm-clock').textContent = `${Math.floor(t)} / ${this.o.total} s`;
  }

  // 10 Hz: refresh the narration + live chips
  refresh() {
    if (!this.running || this.stageIdx < 0) return;
    const st = this.o.stages[this.stageIdx];
    const ctx = this.o.context();
    this.root.querySelector('#dm-text').innerHTML = st.text(ctx);
    this.root.querySelector('#dm-chips').innerHTML = st.chips(ctx)
      .map(([k, v, tone]) => `<span class="dm-chip ${tone || ''}"><small>${escapeHtml(k)}</small><b class="mono">${escapeHtml(v)}</b></span>`).join('');
  }
}
