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
    this.duckGain.gain.value = 1;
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
    this.duckGain.gain.setTargetAtTime(on ? 0.32 : 1, now, on ? 0.12 : 0.6);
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
// Deep, warm, natural male narrators first (names differ per OS / browser, so
// match loosely). Edge ships the Microsoft "Online (Natural)" neural voices,
// Chrome ships Google UK English Male, macOS / iOS ship Daniel, Alex, Aaron.
// Ordered by how warm and natural they sound as a narrator.
const VOICE_PREFS = [
  /Microsoft Andrew Multilingual.*Online/i,                   // Edge: deep, warm, very natural
  /Microsoft Brian Multilingual.*Online/i,
  /Microsoft Andrew.*Online/i,
  /Microsoft Brian.*Online/i,
  /Microsoft (Davis|Guy|Christopher).*Online/i,
  /Microsoft (Ryan|Thomas).*Online/i,                         // en-GB neural
  /Microsoft (Eric|Roger|Steffan|Tony|Jason|William|Connor|Liam).*Online/i,
  /^(Evan|Nathan|Aaron|Tom)( \((Premium|Enhanced)\))$/i,      // Apple downloadable neural
  /^(Daniel|Arthur|Oliver|Lee)( \((Premium|Enhanced)\))$/i,
  /^Google UK English Male$/i,                                // Chrome
  /^(Daniel|Arthur|Oliver|Alex|Aaron|Evan|Nathan|Tom|Fred)$/i, // Apple standard
  /Microsoft (Mark|David|George|James|Richard|Ravi)\b/i,      // Windows desktop (SAPI)
];
// Neural / cloud voices already sound natural: changing their pitch makes them sound
// processed, so only the older built-in voices get a slightly deeper, slower read.
const isNatural = (v) => !!v && /natural|neural|online|premium|enhanced|^google /i.test(v.name);
function tuningFor(v) {
  if (!v) return { rate: 0.96, pitch: 0.9 };
  if (/^Google UK English Male$/i.test(v.name)) return { rate: 0.95, pitch: 0.94 };
  if (isNatural(v)) return { rate: 0.97, pitch: 1.0 };
  return { rate: 0.94, pitch: 0.84 };
}
const MALE = /\b(male|man|andrew|brian|guy|christopher|davis|eric|roger|steffan|tony|jason|ryan|thomas|oliver|elliot|daniel|arthur|alex|aaron|evan|nathan|tom|fred|mark|david|george|james|richard|liam|william|connor|mitchell|prabhat|ravi)\b/i;
const FEMALE = /\b(female|woman|aria|jenny|sonia|libby|emma|ava|samantha|susan|serena|allison|zira|hazel|karen|moira|tessa|victoria|fiona|kate|michelle|natasha|clara|heera|neerja)\b/i;
export const isMaleVoice = (v) => !!v && MALE.test(v.name) && !FEMALE.test(v.name);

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
    this.rate = 0.98;             // unhurried, confident delivery
    this.pitch = 0.88;            // a touch deeper: warm baritone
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
    }
  }

  get supported() { return !!this.synth; }

  // English voices, best male narrators first (for the voice picker).
  get voices() {
    if (!this.synth) return [];
    const vs = this.synth.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
    const rank = (v) => {
      const i = VOICE_PREFS.findIndex((re) => re.test(v.name));
      if (i >= 0) return i;
      if (isMaleVoice(v)) return /natural|neural|online|premium|enhanced/i.test(v.name) ? 50 : 60;
      return /natural|neural|online|premium|enhanced/i.test(v.name) ? 70 : 80;
    };
    return vs.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  pickVoice() {
    const vs = this.voices;
    const pick = (this.preferred && vs.find((v) => v.name === this.preferred)) || vs[0] || null;
    this.onVoices(vs);
    if (pick !== this.voice) { this.voice = pick; this.onVoice(pick); }
  }

  setPreferred(name) {
    this.preferred = name || '';
    this.pickVoice();
  }

  get voiceName() { return this.voice ? this.voice.name : 'default voice'; }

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
    return !!this.current || this.queue.length > 0 || performance.now() < this.busyUntil;
  }

  // Queue a line. interrupt: drop whatever is playing / queued first.
  say(text, { interrupt = false } = {}) {
    if (!this.on || !text) return;
    if (interrupt) this.stop(false);
    this.queue.push(speakable(text));
    if (!this.current) this.next();
  }

  next() {
    const text = this.queue.shift();
    if (!text) { this.current = null; this.busyUntil = 0; this.onSpeaking(false); return; }
    const u = new SpeechSynthesisUtterance(text);
    if (this.voice) { u.voice = this.voice; u.lang = this.voice.lang; } else u.lang = 'en-US';
    const tune = tuningFor(this.voice);
    u.rate = tune.rate;
    u.pitch = tune.pitch;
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
      this.next();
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
    clearTimeout(this.watchdog);
    if (this.synth) this.synth.cancel();
    if (notify) this.onSpeaking(false);
  }
}
