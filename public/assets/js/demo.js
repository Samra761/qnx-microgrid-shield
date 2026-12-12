// Guided judge walkthrough: a timed, multi-stage story that drives the
// scenario controls, camera and narration, shown in a compact floating
// callout card (the side drawers stay closed so the 3D choreography is
// unobstructed).
//
// Timing runs on a virtual clock. When a stage is about to end while the
// narrator is still finishing a sentence, the clock holds at the stage
// boundary until the sentence ends (capped, so a stuck speech engine can never
// stall the demo). Cues therefore never talk over each other.

import { escapeHtml } from './util.js';

const MAX_HOLD_S = 6;          // longest wait for a sentence at one stage boundary

export class GuidedDemo {
  /**
   * @param {HTMLElement} root   callout element
   * @param {object} o {
   *   stages:[{t0,t1,window,tone,title,text(ctx),chips(ctx),cues:[{at,run}]}], total,
   *   context(), summary(),
   *   onBeforeStart()  called synchronously inside the click that starts / replays the demo
   *                    (unlock audio + speech here),
   *   onStart(), onStop(finished), onSkip()  (a jump: stop the current sentence),
   *   isSpeaking()     true while narration is still playing
   * }
   */
  constructor(root, o) {
    this.root = root;
    this.o = o;
    this.running = false;
    this.vt = 0;                 // virtual demo time (s)
    this.last = 0;
    this.hold = 0;               // seconds spent waiting at the current boundary
    this.holding = false;
    this.fired = new Set();
    this.stageIdx = -1;
    root.innerHTML = `
      <div class="dm-top">
        <span class="dm-kicker" id="dm-kicker"></span>
        <span class="dm-voice" id="dm-voice" aria-hidden="true" title="Narrating"><i></i><i></i><i></i><i></i></span>
        <span class="dm-clock mono" id="dm-clock"></span>
        <button class="dm-btn" id="dm-next" title="Next stage">Next ›</button>
        <button class="dm-btn exit" id="dm-exit" title="Exit the demo (Esc)" aria-label="Exit demo">✕</button>
      </div>
      <div class="dm-segs" id="dm-segs">${o.stages.map((s, i) => `<button class="dm-seg" data-i="${i}" title="${escapeHtml(s.title)}" aria-label="Stage ${i + 1}: ${escapeHtml(s.title)}"><i></i></button>`).join('')}</div>
      <h2 id="dm-title"></h2>
      <div class="dm-focus" id="dm-focus"></div>
      <p id="dm-text"></p>
      <div class="dm-chips" id="dm-chips"></div>`;
    this.$ = (id) => root.querySelector(id);
    this.$('#dm-exit').addEventListener('click', () => this.stop());
    this.$('#dm-next').addEventListener('click', () => {
      if (this.running) { this.jump(this.stageIdx + 1); return; }
      if (root.classList.contains('done')) this.start();          // "↻ Replay" on the completion card
    });
    root.querySelectorAll('.dm-seg').forEach((b) => b.addEventListener('click', () => this.jump(Number(b.dataset.i))));
  }

  get elapsed() { return this.vt; }

  start() {
    this.o.onBeforeStart?.();
    this.running = true;
    this.fired.clear();
    this.stageIdx = -1;
    this.vt = 0; this.hold = 0; this.holding = false;
    this.last = performance.now();
    this.root.hidden = false;
    this.root.classList.remove('done', 'holding');
    this.$('#dm-next').textContent = 'Next ›';
    this.root.querySelectorAll('.dm-seg').forEach((b) => b.classList.remove('past'));
    requestAnimationFrame(() => this.root.classList.add('on'));
    this.o.onStart?.();
    this.tick();
  }

  stop(finished = false) {
    if (!this.running && !finished) {               // "✕" on the completion card
      this.root.classList.remove('on');
      setTimeout(() => { if (!this.running) this.root.hidden = true; }, 350);
      return;
    }
    this.running = false;
    this.root.classList.remove('holding');
    this.o.onStop?.(finished);
    if (finished) {
      this.root.classList.add('done');
      this.root.dataset.tone = 'sync';
      this.$('#dm-kicker').textContent = 'WALKTHROUGH COMPLETE';
      this.$('#dm-title').textContent = 'The hospital never lost power.';
      this.$('#dm-focus').innerHTML = '';
      this.$('#dm-text').innerHTML = this.o.summary?.() || '';
      this.$('#dm-chips').innerHTML = '';
      this.$('#dm-clock').textContent = '';
      this.$('#dm-next').textContent = '↻ Replay';
      this.root.querySelectorAll('.dm-seg').forEach((b) => { b.classList.add('past'); b.classList.remove('cur'); });
      return;
    }
    this.root.classList.remove('on');
    setTimeout(() => { if (!this.running) this.root.hidden = true; }, 350);
  }

  // Jump to the start of stage i (fires that stage's cues from the top).
  jump(i) {
    if (!this.running) return;
    const st = this.o.stages[i];
    this.o.onSkip?.();
    if (!st) { this.stop(true); return; }
    this.vt = st.t0; this.hold = 0; this.holding = false;
    this.last = performance.now();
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
    const now = performance.now();
    const raw = (now - this.last) / 1000;
    const dt = raw > 1 ? 0.05 : raw;          // wall clock; a gap > 1 s (hidden tab) pauses the demo instead of skipping cues
    this.last = now;
    const stages = this.o.stages;

    // advance the virtual clock, holding at a stage boundary while narration finishes
    const cur = stages[this.stageIdx];
    const boundary = cur ? cur.t1 : Infinity;
    let next = this.vt + dt;
    let holding = false;
    if (next >= boundary && this.o.isSpeaking?.() && this.hold < MAX_HOLD_S) {
      next = boundary - 0.001;
      this.hold += dt;
      holding = true;
    } else if (next >= boundary) {
      this.hold = 0;
    }
    this.vt = next;
    if (holding !== this.holding) { this.holding = holding; this.root.classList.toggle('holding', holding); }

    const t = this.vt;
    if (t >= this.o.total) { this.stop(true); return; }
    stages.forEach((st, k) => st.cues.forEach((c, j) => {
      const key = `${k}:${j}`;
      if (!this.fired.has(key) && t >= st.t0 + c.at) { this.fired.add(key); try { c.run(); } catch (e) { console.error(e); } }
    }));
    const idx = stages.findIndex((s) => t >= s.t0 && t < s.t1);
    if (idx !== this.stageIdx && idx >= 0) {
      this.stageIdx = idx;
      this.hold = 0;
      const st = stages[idx];
      this.$('#dm-kicker').textContent = `STAGE ${idx + 1}/${stages.length} · ${st.window}`;
      this.$('#dm-title').textContent = st.title;
      this.root.dataset.tone = st.tone || 'good';
      this.root.classList.remove('swap'); void this.root.offsetWidth; this.root.classList.add('swap');
      this.refresh();
    }
    this.root.querySelectorAll('.dm-seg').forEach((b, k) => {
      const s = stages[k];
      const p = Math.max(0, Math.min(1, (t - s.t0) / (s.t1 - s.t0)));
      b.querySelector('i').style.width = `${p * 100}%`;
      b.classList.toggle('cur', k === idx);
    });
    this.root.classList.toggle('speaking', !!this.o.isSpeaking?.());
    this.$('#dm-clock').textContent = `${Math.floor(t)}s`;
  }

  // 10 Hz: refresh the caption + live metrics. The first chip of a stage is
  // its headline metric and is shown large in the callout.
  refresh() {
    if (!this.running || this.stageIdx < 0) return;
    const st = this.o.stages[this.stageIdx];
    const ctx = this.o.context();
    const chips = st.chips(ctx).filter(Boolean);
    // headline = first metric that already has a value (never a bare "—")
    let hi = chips.findIndex((c) => !/^[\s—–-]*$/.test(String(c[1])));
    if (hi < 0) hi = 0;
    const head = chips[hi];
    const rest = chips.filter((_, i) => i !== hi);
    this.$('#dm-text').innerHTML = st.text(ctx);
    this.$('#dm-focus').innerHTML = head
      ? `<small>${escapeHtml(head[0])}</small><b class="mono ${head[2] || ''}">${escapeHtml(head[1])}</b>` : '';
    this.$('#dm-chips').innerHTML = rest
      .map(([k, v, tone]) => `<span class="dm-chip ${tone || ''}"><small>${escapeHtml(k)}</small><b class="mono">${escapeHtml(v)}</b></span>`).join('');
  }
}
