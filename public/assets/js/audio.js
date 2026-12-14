// Audio for the digital twin: procedural soundscape + spoken narration.
// No audio files: everything is synthesized with the Web Audio API and the
// browser's speech synthesis.
//
// Soundscape (Web Audio)
//   bed    : 50 Hz substation hum (1x / 2x / 3x / 6x the bus frequency, follows
//            the live bus frequency and load) + a warm, slowly evolving synth pad.
//            The bed ducks smoothly while the narrator speaks.
//   snap   : vacuum-breaker trip (noise burst + mechanical thump)
//   clunk  : softer closing clunk
//   alarm  : gentle sonar ping while the relay is in WARNING
//   chime  : harmonic sync-lock chime when the PCC re-closes
//   buzz   : low lockout buzz on a refused unsafe re-close
//
// Narrator (window.speechSynthesis)
//   Picks the cleanest natural English voice available, speaks queued lines and
//   reports when it is speaking so the demo can wait for a sentence to finish
//   and the soundscape can duck under it.
//
// Browsers only allow audio after a user gesture, so call unlock() on both from
// a click / key handler (the demo button does this).

// ---------------------------------------------------------------------------
// Soundscape
// ---------------------------------------------------------------------------
const PAD_CHORDS = [            // warm, open voicings (Hz): Dmaj9 → Bm11 → Gmaj9 → Aadd9
  [73.42, 146.83, 220.0, 277.18, 329.63],
  [61.74, 123.47, 185.0, 220.0, 329.63],
  [49.0, 98.0, 146.83, 246.94, 293.66],
  [55.0, 110.0, 164.81, 246.94, 277.18],
];

const DUCK_DOWN = 0.15;   // background hum / pad level while the narrator speaks
const DUCK_UP = 0.45;     // ...and when the voice finishes
export class Soundscape {
  constructor() {
    this.ctx = null;
    this.muted = true;            // hum + effects
    this.ambientOn = true;        // synth pad (only audible while unmuted)
    this.alarmTimer = null;
    this.padTimer = null;
    this.hum = null;
    this.ducked = false;
  }

  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Web Audio is not supported in this browser');
    const ctx = new AC();
    this.ctx = ctx;

    // master → gentle compressor → speakers
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.ratio.value = 4; comp.attack.value = 0.01; comp.release.value = 0.25;
    this.master.connect(comp).connect(ctx.destination);

    // background bed (hum + pad) goes through a duck stage
    this.duckGain = ctx.createGain();
    this.duckGain.gain.value = DUCK_UP;
    this.duckGain.connect(this.master);

    // ---- 50 Hz transformer hum -------------------------------------------
    const humGain = ctx.createGain();
    humGain.gain.value = 0.05;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 900; lp.Q.value = 0.4;
    humGain.connect(lp).connect(this.duckGain);
    const partials = [[1, 0.42], [2, 0.55], [3, 0.22], [6, 0.08]].map(([mult, amp]) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = 50 * mult;
      const g = ctx.createGain();
      g.gain.value = amp;
      o.connect(g).connect(humGain);
      o.start();
      return { o, mult };
    });
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.23;     // slow wobble so it feels alive
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.012;
    lfo.connect(lfoGain).connect(humGain.gain); lfo.start();
    this.hum = { gain: humGain, partials };

    // ---- warm synth pad -----------------------------------------------------
    // Two detuned saw/triangle voices per note → slow low-pass sweep → soft
    // feedback delay for space. Very quiet: it is a bed, not music.
    const padOut = ctx.createGain();
    padOut.gain.value = 0;                                     // faded in by setAmbient()
    const padLp = ctx.createBiquadFilter();
    padLp.type = 'lowpass'; padLp.frequency.value = 680; padLp.Q.value = 0.7;
    const sweep = ctx.createOscillator(); sweep.frequency.value = 0.045;
    const sweepAmt = ctx.createGain(); sweepAmt.gain.value = 260;
    sweep.connect(sweepAmt).connect(padLp.frequency); sweep.start();
    const delay = ctx.createDelay(1.5); delay.delayTime.value = 0.42;
    const fb = ctx.createGain(); fb.gain.value = 0.32;
    const wet = ctx.createGain(); wet.gain.value = 0.35;
    padLp.connect(padOut);
    padLp.connect(delay); delay.connect(fb).connect(delay); delay.connect(wet).connect(padOut);
    padOut.connect(this.duckGain);
    const voices = PAD_CHORDS[0].map((f, i) => {
      const g = ctx.createGain(); g.gain.value = i === 0 ? 0.16 : 0.1;
      const a = ctx.createOscillator(); a.type = 'sawtooth'; a.frequency.value = f; a.detune.value = -7;
      const b = ctx.createOscillator(); b.type = 'triangle'; b.frequency.value = f; b.detune.value = 6;
      a.connect(g); b.connect(g); g.connect(padLp);
      a.start(); b.start();
      return { a, b };
    });
    this.pad = { out: padOut, voices, chord: 0 };

    // shared noise buffer
    const len = Math.floor(ctx.sampleRate * 0.5);
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  }

  // Create / resume the AudioContext. Call from a user gesture.
  unlock() {
    this.init();
    if (this.ctx.state !== 'running') return this.ctx.resume().catch(() => {});
    return Promise.resolve();
  }

  get unlocked() { return !!this.ctx && this.ctx.state === 'running'; }

  async setMuted(m) {
    this.muted = m;
    if (!m) await this.unlock();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(m ? 0 : 0.9, now, 0.18);
    if (m) this.alarm(false);
    this.applyAmbient();
  }

  setAmbient(on) {
    this.ambientOn = on;
    this.applyAmbient();
  }

  applyAmbient() {
    if (!this.ctx) return;
    const on = this.ambientOn && !this.muted;
    const now = this.ctx.currentTime;
    this.pad.out.gain.cancelScheduledValues(now);
    this.pad.out.gain.setTargetAtTime(on ? 0.075 : 0, now, on ? 1.2 : 0.3);
    if (on && !this.padTimer) {
      this.padTimer = setInterval(() => this.nextChord(), 8000);
    } else if (!on && this.padTimer) {
      clearInterval(this.padTimer); this.padTimer = null;
    }
  }

  nextChord() {
    if (!this.ctx) return;
    const p = this.pad;
    p.chord = (p.chord + 1) % PAD_CHORDS.length;
    const now = this.ctx.currentTime;
    PAD_CHORDS[p.chord].forEach((f, i) => {
      p.voices[i].a.frequency.setTargetAtTime(f, now, 1.1);     // slow glide between chords
      p.voices[i].b.frequency.setTargetAtTime(f, now, 1.1);
    });
  }

  // Lower the hum + pad while the narrator speaks (sound effects stay full level).
  duck(on) {
    this.ducked = on;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.duckGain.gain.cancelScheduledValues(now);
    this.duckGain.gain.setTargetAtTime(on ? DUCK_DOWN : DUCK_UP, now, on ? 0.12 : 0.6);   // quick dip, slow swell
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
    [[2380, 0.16], [4130, 0.09], [6210, 0.05]].forEach(([f, g]) => this.tone(t, f, 0.32, g, 'sine', 0.001));
    this.noiseBurst(t, 0.05, 3200, 0.9, 0.55);          // contact crack
    for (let i = 0; i < 14; i++) {                        // arc crackle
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
      const pulse = () => {
        if (!this.live) return;
        const t = this.ctx.currentTime + 0.01;
        const o = this.tone(t, 1240, 0.9, 0.06, 'sine', 0.004);
        o.frequency.exponentialRampToValueAtTime(1120, t + 0.85);
        this.tone(t + 0.12, 1240, 0.5, 0.018, 'sine', 0.004);
      };
      pulse();
      this.alarmTimer = setInterval(pulse, 1400);
    } else if (!on && this.alarmTimer) {
      clearInterval(this.alarmTimer);
      this.alarmTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Narrator
// ---------------------------------------------------------------------------
// Neural male narrator selection. getVoices() fills in asynchronously (Chromium/Edge),
// so Narrator listens for voiceschanged AND polls; ensureVoices() re-checks on demo start.
// Priority order (case-insensitive match on voice.name):
const MALE_VOICE_RANK = [
  /microsoft andrew.*online.*natural/i,          // 1 deep, warm US male (incl. "Andrew Multilingual")
  /microsoft brian.*online.*natural/i,           // 2 smooth, authoritative US male
  /microsoft ryan.*online.*natural/i,            // 3 crisp UK male
  /microsoft christopher.*online.*natural/i,     // 4
  /microsoft (steffan|guy).*online.*natural/i,   // 5
  /google uk english male/i,                     // 6 Chrome
  /^daniel\b/i,                                  // 7 macOS / iOS (Daniel, then Alex)
  /^alex\b/i,
];
const MALE = /\b(male|andrew|brian|ryan|guy|arthur|george|christopher|steffan|daniel|alex|davis|eric|roger|tony|jason|thomas|oliver|william|connor|liam|evan|nathan|aaron|tom|fred|mark|david|james|richard)\b/i;
const FEMALE = /\b(female|zira|jenny|aria|emma|sonia|libby|hazel|susan|ava|samantha|serena|allison|karen|moira|tessa|victoria|fiona|kate|michelle|natasha|clara|heera|neerja)\b/i;
const ENGLISH = /^en([-_](us|gb|au)|$)/i;
export const isMaleVoice = (v) => !!v && !FEMALE.test(v.name) && (MALE.test(v.name) || MALE_VOICE_RANK.some((re) => re.test(v.name)));

// rank = index in the priority list, then any other English male, 99 = not a male voice
function maleRank(v) {
  if (!v || FEMALE.test(v.name)) return 99;
  const i = MALE_VOICE_RANK.findIndex((re) => re.test(v.name));
  if (i >= 0) return i;
  return ENGLISH.test(v.lang) && MALE.test(v.name) ? MALE_VOICE_RANK.length : 99;
}
// Best available English male voice, or null when the browser has none
export function selectMaleVoice(list = window.speechSynthesis ? window.speechSynthesis.getVoices() : []) {
  const ranked = list.filter((v) => /^en/i.test(v.lang) && maleRank(v) < 99).sort((a, b) => maleRank(a) - maleRank(b) || a.name.localeCompare(b.name));
  return ranked[0] || null;
}
// "Microsoft Andrew Online (Natural) - English (United States)" → "Andrew (Neural Male)"
export function describeVoice(v) {
  if (!v) return 'browser default';
  if (/google uk english male/i.test(v.name)) return 'Google UK English (Male)';
  const neural = /natural|neural|online|premium|enhanced/i.test(v.name);
  const name = v.name.replace(/^(microsoft|google)\s+/i, '').replace(/\s*(multilingual|online|\(natural\)|\(neural\)|\(premium\)|\(enhanced\)).*$/i, '').replace(/\s+-\s+.*$/, '').trim();
  return `${name} (${neural ? 'Neural ' : ''}${isMaleVoice(v) ? 'Male' : 'voice'})`;
}

const SENTENCE_GAP_MS = 140;   // micro-pause between sentences: reads like a person, not a text dump

function speakable(text) {
  return String(text)
    .replace(/<[^>]+>/g, '')
    .replace(/µs/g, ' microseconds')
    .replace(/Hz\/s/g, ' hertz per second')
    .replace(/(\d)\s?Hz/g, '$1 hertz')
    .replace(/(\d)\s?kW/g, '$1 kilowatts')
    .replace(/(\d)\s?V\b/g, '$1 volts')
    .replace(/Δθ/g, 'delta theta')
    .replace(/°/g, ' degrees')
    .replace(/\bPCC\b/g, 'P C C')
    .replace(/\bEV\b/g, 'E V')
    .replace(/\bQNX\b/g, 'Q N X')
    .replace(/\bIEEE\b/g, 'I triple E')
    .replace(/\bBESS\b/g, 'battery')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export class Narrator {
  constructor() {
    this.synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
    this.on = false;
    this.voice = null;
    this.rate = 1.15;             // measured, confident cadence: never rushed
    this.pitch = 0.92;            // a little chest resonance without sounding artificial
    this.preferred = '';          // voice name picked by the visitor (Controls drawer)
    this.queue = [];
    this.current = null;          // keep a reference: Chrome can GC an utterance and drop onend
    this.busyUntil = 0;           // fallback in case onend never fires
    this.blocked = false;         // the browser refused (no user gesture yet)
    this.onSpeaking = () => {};   // (bool) → duck the soundscape
    this.onBlocked = () => {};
    this.onVoice = () => {};
    this.onVoices = () => {};     // (list) → refresh the voice picker
    if (this.synth) {
      this.pickVoice();
      this.synth.addEventListener?.('voiceschanged', () => this.pickVoice());
      if (!('onvoiceschanged' in this.synth) || this.synth.onvoiceschanged === null) this.synth.onvoiceschanged = () => this.pickVoice();
      this.pollVoices();
    }
  }

  get supported() { return !!this.synth; }

  // English voices, best male narrators first (for the voice picker).
  get voices() {
    if (!this.synth) return [];
    return this.synth.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang))
      .sort((a, b) => maleRank(a) - maleRank(b) || a.name.localeCompare(b.name));
  }
  get maleVoices() { return this.voices.filter((v) => maleRank(v) < 99); }

  // Poll as well as listening: some Chromium builds never fire voiceschanged
  pollVoices(tries = 24) {
    clearInterval(this.voicePoll);
    let n = 0;
    this.voicePoll = setInterval(() => {
      n += 1;
      if (this.synth.getVoices().length) { clearInterval(this.voicePoll); this.pickVoice(); }
      else if (n >= tries) clearInterval(this.voicePoll);
    }, 250);
  }
  // Called on demo start: make sure a voice is chosen before the first line
  ensureVoices() {
    if (!this.synth) return;
    if (!this.voice || !this.synth.getVoices().length) { this.pickVoice(); this.pollVoices(12); }
  }

  pickVoice() {
    const vs = this.voices;
    const pick = (this.preferred && vs.find((v) => v.name === this.preferred)) || selectMaleVoice(vs) || vs[0] || null;
    this.onVoices(vs);
    if (pick !== this.voice) { this.voice = pick; this.onVoice(pick); }
  }

  setPreferred(name) {
    this.preferred = name || '';
    this.pickVoice();
  }

  get voiceName() { return this.voice ? this.voice.name : 'default voice'; }
  get voiceLabel() { return describeVoice(this.voice); }

  // Call from a user gesture: some browsers (Safari, Chrome on Android) only
  // allow speech once an utterance has been started inside a gesture handler.
  unlock() {
    if (!this.synth) return;
    this.blocked = false;
    try {
      this.synth.cancel();
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      this.synth.speak(u);
      this.synth.resume?.();
    } catch { /* ignore */ }
  }

  set(on) {
    this.on = on && this.supported;
    if (!this.on) this.stop();
  }

  get speaking() {
    if (!this.on) return false;
    return !!this.current || this.inGap || this.queue.length > 0 || performance.now() < this.busyUntil;
  }

  // Queue a line. interrupt: drop whatever is playing / queued first.
  say(text, { interrupt = false } = {}) {
    if (!this.on || !text) return;
    if (interrupt) this.stop(false);
    if (!this.voice) this.pickVoice();                      // voices may have arrived since
    // one utterance per sentence, with a short breath between them
    const sentences = speakable(text).split(/(?<=[.!?])\s+/).filter(Boolean);
    this.queue.push(...sentences);
    if (!this.current && !this.inGap) this.next();
  }

  next() {
    const text = this.queue.shift();
    if (!text) { this.current = null; this.busyUntil = 0; this.onSpeaking(false); return; }
    const u = new SpeechSynthesisUtterance(text);
    if (this.voice) { u.voice = this.voice; u.lang = this.voice.lang; } else u.lang = 'en-US';
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.volume = 1;
    const words = text.split(/\s+/).length;
    const estimate = (words / (2.55 * this.rate)) * 1000 + 1200;         // ~150 wpm + slack
    this.busyUntil = performance.now() + estimate;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (this.current !== u) return;          // stale: stop() already moved on
      clearTimeout(this.watchdog);
      this.current = null;
      if (!this.queue.length) { this.next(); return; }
      this.inGap = true;                                    // still "speaking" during the pause
      this.gapTimer = setTimeout(() => { this.inGap = false; this.next(); }, SENTENCE_GAP_MS);
    };
    u.onend = finish;
    u.onerror = (e) => {
      if (e.error === 'not-allowed') { this.blocked = true; this.queue = []; this.onBlocked(); }
      finish();
    };
    this.watchdog = setTimeout(finish, estimate + 2500);            // never wait forever
    this.current = u;
    this.onSpeaking(true);
    this.synth.speak(u);
  }

  stop(notify = true) {
    this.queue = [];
    this.current = null;
    this.busyUntil = 0;
    this.inGap = false;
    clearTimeout(this.gapTimer);
    clearTimeout(this.watchdog);
    if (this.synth) this.synth.cancel();
    if (notify) this.onSpeaking(false);
  }
}
