// Micro (enregistrement PCM brut) et petits sons de l'interface.

// ---------- Sons ----------
let sfxCtx = null;
export function unlockSfx() {
  try {
    if (!sfxCtx) sfxCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (sfxCtx.state === 'suspended') sfxCtx.resume();
  } catch { /* pas de son, tant pis */ }
}
function note(freq, start, dur, type = 'sine', vol = 0.22) {
  if (!sfxCtx) return;
  const t0 = sfxCtx.currentTime + start;
  const o = sfxCtx.createOscillator();
  const g = sfxCtx.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(sfxCtx.destination);
  o.start(t0); o.stop(t0 + dur + 0.05);
}
export const sfx = {
  tick: () => note(660, 0, 0.18, 'triangle'),
  go: () => { note(880, 0, 0.14, 'triangle'); note(1320, 0.12, 0.3, 'triangle'); },
  stop: () => { note(520, 0, 0.12, 'sine'); note(390, 0.1, 0.2, 'sine'); },
  tap: () => note(740, 0, 0.07, 'sine', 0.12),
  win: () => [523, 659, 784, 1047, 784, 1047].forEach((f, i) => note(f, i * 0.13, 0.28, 'triangle', 0.2)),
  retry: () => { note(440, 0, 0.2, 'sine'); note(392, 0.18, 0.3, 'sine'); },
};

// ---------- Enregistreur ----------
const WORKLET = `
class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
}
registerProcessor('jr-cap', Cap);`;

export class Recorder {
  constructor() { this.stream = null; this.ctx = null; this.chunks = []; this.analyser = null; this.node = null; this.src = null; this.on = false; this.wake = null; }

  // À appeler après un geste de l'enfant : demande l'accès au micro
  async init() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('nomic');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.src.connect(this.analyser);
    let ok = false;
    if (this.ctx.audioWorklet) {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        await this.ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        this.node = new AudioWorkletNode(this.ctx, 'jr-cap');
        this.node.port.onmessage = (e) => { if (this.on) this.chunks.push(e.data); };
        ok = true;
      } catch (e) { console.warn('AudioWorklet indisponible, repli', e); }
    }
    if (!ok) {
      this.node = this.ctx.createScriptProcessor(4096, 1, 1);
      this.node.onaudioprocess = (e) => { if (this.on) this.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    }
    this.src.connect(this.node);
    // Le nœud doit être relié à la sortie pour être appelé ; on le coupe avec un gain nul.
    const mute = this.ctx.createGain(); mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);
  }

  async start() {
    this.chunks = []; this.on = true;
    try { if ('wakeLock' in navigator) this.wake = await navigator.wakeLock.request('screen'); } catch { /* facultatif */ }
  }

  level() { // 0..1
    if (!this.analyser) return 0;
    const a = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(a);
    let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - 128));
    return Math.min(1, m / 70);
  }

  stop() {
    this.on = false;
    const sr = this.ctx ? this.ctx.sampleRate : 44100;
    let n = 0; for (const c of this.chunks) n += c.length;
    const pcm = new Float32Array(n); let p = 0;
    for (const c of this.chunks) { pcm.set(c, p); p += c.length; }
    this.release();
    return { pcm, sr };
  }

  release() {
    this.on = false;
    try { if (this.wake) this.wake.release(); } catch { /* */ }
    this.wake = null;
    try { if (this.node) this.node.disconnect(); if (this.src) this.src.disconnect(); } catch { /* */ }
    try { if (this.stream) this.stream.getTracks().forEach((t) => t.stop()); } catch { /* */ }
    try { if (this.ctx) this.ctx.close(); } catch { /* */ }
    this.stream = null; this.ctx = null; this.analyser = null; this.node = null; this.src = null;
  }
}
