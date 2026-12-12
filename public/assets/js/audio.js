// Procedural industrial soundscape (Web Audio API, no audio files).
//   hum    : transformer hum at 2x / 3x / 6x the bus frequency (100/150/300 Hz at 50 Hz),
//            follows the live bus frequency and load
//   snap   : vacuum-breaker trip (noise burst + mechanical thump)
//   close  : softer closing clunk
//   alarm  : gentle two-tone pulse while the relay is in WARNING
//   chime  : harmonic sync-lock chime when the PCC re-closes
//   buzz   : low lockout buzz on a refused unsafe re-close
// Muted by default; the AudioContext is created on the first unmute (user gesture).

export class Soundscape {
  constructor() {
    this.ctx = null;
    this.muted = true;
    this.alarmTimer = null;
    this.hum = null;
  }

  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Web Audio is not supported in this browser');
    const ctx = new AC();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.ratio.value = 4;
    this.master.connect(comp).connect(ctx.destination);

    // transformer hum
    const humGain = ctx.createGain();
    humGain.gain.value = 0.05;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 900; lp.Q.value = 0.4;
    humGain.connect(lp).connect(this.master);
    const partials = [[2, 0.55], [3, 0.22], [6, 0.08], [1, 0.35]].map(([mult, amp]) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = 50 * mult;
      const g = ctx.createGain();
      g.gain.value = amp;
      o.connect(g).connect(humGain);
      o.start();
      return { o, mult };
    });
    // slow amplitude wobble so the hum feels alive
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.23;
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.012;
    lfo.connect(lfoGain).connect(humGain.gain); lfo.start();
    this.hum = { gain: humGain, partials };

    // shared noise buffer
    const len = Math.floor(ctx.sampleRate * 0.5);
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  }

  async setMuted(m) {
    this.muted = m;
    if (!m) {
      this.init();
      if (this.ctx.state !== 'running') await this.ctx.resume();
    }
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(m ? 0 : 0.9, now, 0.15);
    if (m) this.alarm(false);
  }

  get live() { return this.ctx && !this.muted; }

  // Called at ~10 Hz with the current telemetry.
  update({ busF = 50, loadKw = 200, islanded = false, warning = false }) {
    if (!this.live) return;
    const now = this.ctx.currentTime;
    const f = Math.max(45, Math.min(55, busF));
    for (const p of this.hum.partials) p.o.frequency.setTargetAtTime(f * p.mult, now, 0.08);
    const level = 0.03 + Math.min(1, loadKw / 400) * 0.035 + (islanded ? 0.008 : 0);
    this.hum.gain.gain.setTargetAtTime(level, now, 0.3);
    this.alarm(warning);
  }

  noiseBurst(t, dur, freq, q, gain) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource(); src.buffer = this.noise;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(this.master);
    src.start(t); src.stop(t + dur + 0.02);
  }

  tone(t, freq, dur, gain, type = 'sine', attack = 0.005) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.master);
    o.start(t); o.stop(t + dur + 0.05);
    return o;
  }

  snap() {
    if (!this.live) return;
    const t = this.ctx.currentTime + 0.01;
    // metallic vacuum-breaker clack: inharmonic ringing partials
    [[2380, 0.16], [4130, 0.09], [6210, 0.05]].forEach(([f, g]) => this.tone(t, f, 0.32, g, 'sine', 0.001));
    this.noiseBurst(t, 0.05, 3200, 0.9, 0.55);          // contact crack
    // electrical arc crackle: a burst of random micro-discharges
    for (let i = 0; i < 14; i++) {
      const dt = Math.random() * 0.26;
      this.noiseBurst(t + dt, 0.012 + Math.random() * 0.02, 1500 + Math.random() * 5000, 2.5, 0.12 + Math.random() * 0.22);
    }
    this.noiseBurst(t + 0.004, 0.22, 900, 0.7, 0.22);   // arc hiss
    const thump = this.tone(t, 110, 0.22, 0.5, 'sine', 0.002);
    thump.frequency.exponentialRampToValueAtTime(48, t + 0.2);
  }

  clunk() {
    if (!this.live) return;
    const t = this.ctx.currentTime + 0.01;
    this.noiseBurst(t, 0.04, 1800, 1.2, 0.25);
    const th = this.tone(t, 90, 0.16, 0.35, 'sine', 0.002);
    th.frequency.exponentialRampToValueAtTime(55, t + 0.15);
  }

  chime() {
    if (!this.live) return;
    const t = this.ctx.currentTime + 0.05;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      this.tone(t + i * 0.09, f, 1.6 - i * 0.2, 0.12, 'sine', 0.01);
      this.tone(t + i * 0.09, f * 2, 0.6, 0.025, 'sine', 0.01);
    });
  }

  buzz() {
    if (!this.live) return;
    const t = this.ctx.currentTime + 0.01;
    for (let i = 0; i < 2; i++) {
      const o = this.tone(t + i * 0.22, 196, 0.16, 0.12, 'square', 0.004);
      o.detune.value = i ? -30 : 0;
    }
  }

  alarm(on) {
    if (on && !this.alarmTimer && this.live) {
      const pulse = () => {            // sonar-like telemetry ping
        if (!this.live) return;
        const t = this.ctx.currentTime + 0.01;
        const o = this.tone(t, 1240, 0.9, 0.06, 'sine', 0.004);
        o.frequency.exponentialRampToValueAtTime(1120, t + 0.85);
        this.tone(t + 0.12, 1240, 0.5, 0.018, 'sine', 0.004);   // faint echo
      };
      pulse();
      this.alarmTimer = setInterval(pulse, 1400);
    } else if (!on && this.alarmTimer) {
      clearInterval(this.alarmTimer);
      this.alarmTimer = null;
    }
  }
}
