// ============================================================
//  Analyse du signal audio : pauses, silences, rééchantillonnage
//  Module pur (testable avec Node).
// ============================================================

export const TARGET_SR = 16000;
const FRAME_MS = 30;

// Rééchantillonnage linéaire vers 16 kHz (moyenne si on réduit fortement)
export function resample(pcm, sr, target = TARGET_SR) {
  if (sr === target) return pcm;
  const ratio = sr / target;
  const outLen = Math.floor(pcm.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const a = i * ratio, b = (i + 1) * ratio;
    const i0 = Math.floor(a), i1 = Math.min(pcm.length, Math.ceil(b));
    let s = 0, c = 0;
    for (let k = i0; k < i1; k++) { s += pcm[k]; c++; }
    out[i] = c ? s / c : 0;
  }
  return out;
}

function percentile(arr, p) {
  const s = Array.from(arr).sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0;
}

// Marque chaque trame (30 ms) comme parole ou silence
export function speechFrames(pcm, sr = TARGET_SR) {
  const fl = Math.round(sr * FRAME_MS / 1000);
  const n = Math.floor(pcm.length / fl);
  const rms = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * fl; i < (f + 1) * fl; i++) s += pcm[i] * pcm[i];
    rms[f] = Math.sqrt(s / fl);
  }
  const noise = percentile(rms, 0.1);
  const loud = percentile(rms, 0.95);
  // seuil adaptatif : au-dessus du bruit de fond, et assez loin de la voix
  const thr = Math.max(noise * 2.5, loud * 0.08, 0.004);
  const raw = Array.from(rms, v => v > thr);

  // Lissage : on comble les creux courts (< 250 ms) entre deux zones de parole
  const minGap = Math.round(250 / FRAME_MS);
  const speech = raw.slice();
  let i = 0;
  while (i < n) {
    if (!raw[i]) {
      let j = i; while (j < n && !raw[j]) j++;
      if (i > 0 && j < n && (j - i) < minGap) for (let k = i; k < j; k++) speech[k] = true;
      i = j;
    } else i++;
  }
  // Retire les bruits isolés très courts (< 90 ms)
  const minSpeech = 3;
  i = 0;
  while (i < n) {
    if (speech[i]) {
      let j = i; while (j < n && speech[j]) j++;
      if ((j - i) < minSpeech) for (let k = i; k < j; k++) speech[k] = false;
      i = j;
    } else i++;
  }
  return { speech, frameSec: FRAME_MS / 1000, thr, noise, loud, rms };
}

// Analyse complète : pauses mesurées + audio « compressé » pour Whisper
// opts.pauseSec : seuil de pause (s)
export function analyze(pcm, sr = TARGET_SR, opts = {}) {
  const pauseSec = opts.pauseSec ?? 2;
  const { speech, frameSec, thr, rms } = speechFrames(pcm, sr);
  const n = speech.length;
  const dur = pcm.length / sr;

  // Segments de parole
  const segs = [];
  let i = 0;
  while (i < n) {
    if (speech[i]) {
      let j = i; while (j < n && speech[j]) j++;
      segs.push([i * frameSec, j * frameSec]); i = j;
    } else i++;
  }
  const hasSpeech = segs.length > 0;
  const totalSpeech = segs.reduce((a, s) => a + (s[1] - s[0]), 0);

  // Pauses : silences entre deux zones de parole, et silence avant la 1re parole.
  // (Le silence final avant « Stop » n'est pas une hésitation.)
  const pauses = [];
  if (hasSpeech) {
    if (segs[0][0] >= pauseSec) pauses.push({ start: 0, end: segs[0][0], dur: segs[0][0], leading: true });
    for (let k = 1; k < segs.length; k++) {
      const d = segs[k][0] - segs[k - 1][1];
      if (d >= pauseSec) pauses.push({ start: segs[k - 1][1], end: segs[k][0], dur: d });
    }
  }

  // Audio compressé : marges de 0,3 s autour de la parole, silences > 0,8 s ramenés à 0,5 s
  const PAD = 0.3, KEEP = 0.5, LONG = 0.8;
  const pieces = []; // {os, oe} morceaux d'origine à conserver, avec éventuelle silence artificiel
  if (hasSpeech) {
    let cur = [Math.max(0, segs[0][0] - PAD), Math.min(dur, segs[0][1] + PAD)];
    for (let k = 1; k < segs.length; k++) {
      const gap = segs[k][0] - segs[k - 1][1];
      if (gap <= LONG) cur[1] = Math.min(dur, segs[k][1] + PAD);
      else { pieces.push(cur); cur = [Math.max(0, segs[k][0] - PAD), Math.min(dur, segs[k][1] + PAD)]; }
    }
    pieces.push(cur);
  }
  const silence = Math.round(KEEP * sr);
  let total = 0;
  const blocks = pieces.map((p, idx) => {
    const a = Math.floor(p[0] * sr), b = Math.floor(p[1] * sr);
    total += (b - a) + (idx < pieces.length - 1 ? silence : 0);
    return [a, b];
  });
  const out = new Float32Array(total);
  const tmap = []; // {cs, ce, os}
  let pos = 0;
  blocks.forEach((bl, idx) => {
    out.set(pcm.subarray(bl[0], bl[1]), pos);
    tmap.push({ cs: pos / sr, ce: (pos + (bl[1] - bl[0])) / sr, os: bl[0] / sr });
    pos += (bl[1] - bl[0]) + (idx < blocks.length - 1 ? silence : 0);
  });

  function toOriginal(t) {
    if (!tmap.length) return t;
    for (let k = 0; k < tmap.length; k++) {
      const m = tmap[k];
      const next = tmap[k + 1];
      if (t <= m.ce || !next) return m.os + Math.min(Math.max(t - m.cs, 0), m.ce - m.cs + 0.5);
      if (t < next.cs) return m.os + (m.ce - m.cs); // dans le silence artificiel : fin du morceau
    }
    return t;
  }

  return { pauses, segs, hasSpeech, totalSpeech, duration: dur, compressed: out, toOriginal, thr, rmsMax: Math.max(...rms, 0) };
}
