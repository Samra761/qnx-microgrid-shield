// Guided 30-second demo: a timed, five-step story that drives the scenario
// controls, camera and narration, shown as a caption band with a step timeline.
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
      <div class="dm-steps">${o.stages.map((st, i) => `<button class="dm-step" data-i="${i}" aria-label="Step ${i + 1}: ${escapeHtml(st.label)}"><span class="bar"><i></i></span><span>${escapeHtml(st.label)}</span></button>`).join('')}</div>
      <p class="dm-caption" id="dm-text"></p>
      <div class="dm-metrics" id="dm-chips"></div>
      <div class="dm-foot">
        <span><span class="dm-voice" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="mono" id="dm-clock"></span></span>
        <span class="dm-btns"><button class="btn-secondary" id="dm-next">Next step</button><button class="btn-secondary" id="dm-exit">Stop</button></span>
      </div>`;
    this.$ = (id) => root.querySelector(id);
    this.$('#dm-exit').addEventListener('click', () => this.stop());
    this.$('#dm-next').addEventListener('click', () => {
      if (this.running) { this.jump(this.stageIdx + 1); return; }
      if (root.classList.contains('done')) this.start();          // "Replay" on the end card
    });
    root.querySelectorAll('.dm-step').forEach((b) => b.addEventListener('click', () => this.jump(Number(b.dataset.i))));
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
    this.$('#dm-next').textContent = 'Next step';
    this.$('#dm-exit').textContent = 'Stop';
    this.root.querySelectorAll('.dm-step').forEach((b) => b.classList.remove('past', 'cur'));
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
      this.$('#dm-text').innerHTML = this.o.summary?.() || '';
      this.$('#dm-chips').innerHTML = this.o.summaryChips?.() || '';
      this.$('#dm-clock').textContent = '';
      this.$('#dm-next').textContent = 'Replay';
      this.$('#dm-exit').textContent = 'Close';
      this.root.querySelectorAll('.dm-step').forEach((b) => { b.classList.add('past'); b.classList.remove('cur'); });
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
      this.root.dataset.tone = st.tone || 'good';
      this.root.classList.remove('swap'); void this.root.offsetWidth; this.root.classList.add('swap');
      this.refresh();
    }
    this.root.querySelectorAll('.dm-step').forEach((b, k) => {
      const s = stages[k];
      const p = Math.max(0, Math.min(1, (t - s.t0) / (s.t1 - s.t0)));
      b.querySelector('i').style.width = `${p * 100}%`;
      b.classList.toggle('cur', k === idx);
      b.classList.toggle('past', k < idx);
    });
    this.root.classList.toggle('speaking', !!this.o.isSpeaking?.());
    this.$('#dm-clock').textContent = `0:${String(Math.min(30, Math.floor(t))).padStart(2, '0')} / 0:30`;
  }

  // 10 Hz: refresh the caption + live metrics. The first chip of a stage is
  // its headline metric and is shown large in the callout.
  refresh() {
    if (!this.running || this.stageIdx < 0) return;
    const st = this.o.stages[this.stageIdx];
    const ctx = this.o.context();
    this.$('#dm-text').innerHTML = st.text(ctx);
    this.$('#dm-chips').innerHTML = (st.chips(ctx) || []).filter(Boolean)
      .map(([k, v, tone]) => `<span class="live-chip ${tone || ''}"><small>${escapeHtml(k)}</small><b>${escapeHtml(v)}</b></span>`).join('');
  }

}
