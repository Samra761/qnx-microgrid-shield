// Optional voiceover with the browser's speech synthesis (window.speechSynthesis).
// Off by default. Text is generated live from telemetry, so nothing is pre-recorded.

export class Voice {
  constructor() {
    this.on = false;
    this.synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
    this.voice = null;
    if (this.synth) {
      const pick = () => {
        const vs = this.synth.getVoices();
        this.voice = vs.find((v) => /en[-_](US|GB)/i.test(v.lang) && /natural|neural|google|samantha|aria|jenny/i.test(v.name))
          || vs.find((v) => /^en/i.test(v.lang)) || null;
      };
      pick();
      this.synth.addEventListener?.('voiceschanged', pick);
    }
  }

  get supported() { return !!this.synth; }

  set(on) {
    this.on = on && this.supported;
    if (!this.on) this.stop();
  }

  say(text, { interrupt = true } = {}) {
    if (!this.on || !text) return;
    if (interrupt) this.synth.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/µs/g, ' microseconds').replace(/Hz\/s/g, ' hertz per second')
      .replace(/(\d)\s?Hz/g, '$1 hertz').replace(/(\d)\s?V\b/g, '$1 volts').replace(/Δθ/g, 'delta theta').replace(/°/g, ' degrees'));
    if (this.voice) u.voice = this.voice;
    u.rate = 1.07;
    u.pitch = 1.0;
    u.volume = 0.95;
    this.synth.speak(u);
  }

  stop() { if (this.synth) this.synth.cancel(); }
}
