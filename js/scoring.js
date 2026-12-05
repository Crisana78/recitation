// ============================================================
//  Notation d'une récitation : alignement mot à mot + barème
//  Module pur (aucun accès navigateur) : testable avec Node.
// ============================================================

export const DEFAULT_RULES = {
  outOf: 20,          // note maximale
  pauseSec: 2,        // une pause >= 2 s compte comme une hésitation
  hesitationCap: 16,  // avec au moins une hésitation, la note ne dépasse pas 16
  bravoMin: 19,       // « Bravo ! » à partir de 19/20
  titlePenalty: 1,    // points retirés si le titre est oublié
  versePenalty: 1,    // points retirés par vers sauté (au milieu du poème)
};

const FILLERS = new Set(['euh', 'heu', 'hum', 'hmm', 'hm', 'mmh', 'ben', 'bah', 'eh', 'ah', 'oh', 'beuh']);

// ---------- Normalisation (accents, ponctuation, majuscules) ----------
export function normWord(w) {
  return w
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export function tokenize(text) {
  return String(text)
    .replace(/[’'`´]/g, '')          // l'été -> lété (même traitement des deux côtés)
    .split(/[\s\-–—_/]+/)
    .map(normWord)
    .filter(Boolean);
}

// ---------- Lecture du texte d'une poésie ----------
// Format : 1re ligne = titre. Option : ligne « Auteur : ... ». Lignes vides = séparation de strophes.
export function parsePoem(raw) {
  const lines = String(raw).replace(/\r/g, '').split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const title = (lines[i] || '').replace(/^#+\s*/, '').trim();
  i++;
  let author = '';
  const verses = [];
  let strophe = 0;
  let pendingBlank = false;
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) { if (verses.length) pendingBlank = true; continue; }
    if (!verses.length && /^(auteur|de)\s*:/i.test(l)) { author = l.replace(/^[^:]*:/, '').trim(); continue; }
    if (pendingBlank) { strophe++; pendingBlank = false; }
    verses.push({ text: l, strophe, tokens: tokenize(l) });
  }
  // Auteur écrit à la FIN du texte (« Paul Verlaine », « — Paul Verlaine », « Auteur : … ») : on le retire des vers
  if (!author && verses.length > 1) {
    const last = verses[verses.length - 1];
    const explicit = /^(auteur\s*:|[—–~]\s*\S|©)/i.test(last.text);
    const alone = verses.filter(v => v.strophe === last.strophe).length === 1 && last.strophe > 0;
    const words = last.text.split(/\s+/);
    const particles = new Set(['de', 'du', 'des', 'la', 'le', 'd', 'von', 'van', 'saint', 'sainte']);
    const nameLike = alone && words.length >= 2 && words.length <= 5 && !/[.,;:!?…»)]$/.test(last.text) &&
      words.every(w => /^[A-ZÀÂÄÉÈÊËÎÏÔÖÙÛÜŸÇŒ]/.test(w.replace(/^[«(]/, '')) || particles.has(w.toLowerCase().replace(/['’]$/, '')) || /^d['’][A-Z]/.test(w));
    if (explicit || nameLike) {
      author = last.text.replace(/^(auteur\s*:|[—–~©])\s*/i, '').trim();
      verses.pop();
    }
  }
  const tokens = [];
  const verseOf = [];
  verses.forEach((v, vi) => v.tokens.forEach(t => { tokens.push(t); verseOf.push(vi); }));
  return { title, author, verses: verses.filter(v => v.tokens.length), tokens, verseOf, titleTokens: tokenize(title) };
}

// ---------- Comparaison floue de deux mots ----------
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const c = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + c);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

// Clé « phonétique » simplifiée du français : « blème/blême », « coeur/choeur », « faut/faux »…
// s'écrivent différemment mais se prononcent pareil, et la transcription hésite souvent entre eux.
export function phon(w) {
  let s = w;
  s = s.replace(/^h/, '').replace(/(?<![cps])h/g, '');
  s = s.replace(/(?<=.{3,})ent$/, '');                                 // verbes en -ent (ils blessent)
  s = s.replace(/oeu/g, 'X').replace(/eu/g, 'X').replace(/oe/g, 'X');
  s = s.replace(/(ain|ein|aim|eim)(?=[^aeiouy]|$)/g, 'I');
  s = s.replace(/(an|am|en|em)(?=[^aeiouynm]|$)/g, 'A');
  s = s.replace(/(on|om)(?=[^aeiouynm]|$)/g, 'O');
  s = s.replace(/(in|im|yn|ym|un|um)(?=[^aeiouynm]|$)/g, 'I');
  s = s.replace(/eau/g, 'o').replace(/au/g, 'o').replace(/ou/g, 'u').replace(/oi/g, 'wa');
  s = s.replace(/ai/g, 'e').replace(/ei/g, 'e').replace(/er$/g, 'e').replace(/ez$/g, 'e');
  s = s.replace(/ph/g, 'f').replace(/ch/g, 'S').replace(/gn/g, 'N').replace(/qu/g, 'k').replace(/gu(?=[eiy])/g, 'g').replace(/ck/g, 'k');
  s = s.replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k').replace(/g(?=[eiy])/g, 'j');
  s = s.replace(/x/g, 'ks').replace(/z/g, 's').replace(/y/g, 'i').replace(/w/g, 'v');
  s = s.replace(/h/g, '');
  s = s.replace(/(.)\1+/g, '$1');                                   // doubles
  s = s.replace(/(?<=.{3,})es$/, '');                                  // terminaisons muettes
  while (s.length > 2 && /[tdspsx]$/.test(s)) s = s.slice(0, -1);      // consonnes finales muettes
  s = s.replace(/(?<=.{2,})e$/, '');
  return s;
}

const closeEnough = (a, b, [t1, t2, t3]) => {
  const L = Math.max(a.length, b.length);
  if (L <= 2) return a === b;
  const d = lev(a, b);
  return d <= (L <= 4 ? t1 : L <= 7 ? t2 : t3);
};

export function sameWord(a, b) {
  if (a === b) return true;
  const L = Math.max(a.length, b.length);
  if (L <= 3) { const pa = phon(a), pb = phon(b); return pa.length >= 1 && pa === pb; }
  if (closeEnough(a, b, [0, 1, 2])) return true;
  if (L >= 4 && Math.abs(a.length - b.length) <= 3) {
    const pa = phon(a), pb = phon(b);
    if (pa === pb) return true;
    return Math.min(pa.length, pb.length) >= 4 && closeEnough(pa, pb, [0, 1, 1]);
  }
  return false;
}

// Mot unique entendu à la place de deux mots attendus (« sanglotslongs »), ou l'inverse
function sameMerged(parts, whole) {
  const joined = parts.join('');
  if (joined.length < 6) return joined === whole;
  const pj = phon(joined), pw = phon(whole);
  if (pj === pw) return true;
  return lev(pj, pw) <= Math.max(1, Math.floor(Math.min(pj.length, pw.length) * 0.22));
}

// ---------- Alignement (plus longue sous-suite commune, floue) ----------
// Retourne refToHyp[i] = indice du mot entendu aligné au mot attendu i, sinon -1.
// Gère aussi un mot entendu pour deux attendus, et deux entendus pour un attendu.
export function align(ref, hyp) {
  const n = ref.length, m = hyp.length;
  const W = m + 1;
  const dp = new Float64Array((n + 1) * W);
  const how = new Uint8Array((n + 1) * W);   // 0 rien, 1 diagonale, 2 haut (ref sauté), 3 gauche (mot entendu en trop), 4 fusion, 5 coupure
  // Un mot aligné vaut 1 point, moins une toute petite pénalité croissante avec sa position :
  // à score égal, on préfère les alignements les plus précoces.
  const eps = 0.5 / (n * n + 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const gain = 1 - eps * i;
      let best = dp[(i - 1) * W + j], h = 2;
      if (dp[i * W + j - 1] > best + 1e-12) { best = dp[i * W + j - 1]; h = 3; }
      if (sameWord(ref[i - 1], hyp[j - 1])) {
        const v = dp[(i - 1) * W + j - 1] + gain;
        if (v > best + 1e-12) { best = v; h = 1; }
      }
      if (i >= 2 && sameMerged([ref[i - 2], ref[i - 1]], hyp[j - 1])) {   // 2 mots attendus <- 1 mot entendu
        const v = dp[(i - 2) * W + j - 1] + 2 * gain;
        if (v > best + 1e-12) { best = v; h = 4; }
      }
      if (j >= 2 && sameMerged([hyp[j - 2], hyp[j - 1]], ref[i - 1])) {   // 1 mot attendu <- 2 mots entendus
        const v = dp[(i - 1) * W + j - 2] + gain;
        if (v > best + 1e-12) { best = v; h = 5; }
      }
      dp[i * W + j] = best; how[i * W + j] = h;
    }
  }
  const refToHyp = new Array(n).fill(-1);
  let i = n, j = m;
  while (i > 0 && j > 0) {
    const h = how[i * W + j];
    if (h === 1) { refToHyp[i - 1] = j - 1; i--; j--; }
    else if (h === 4) { refToHyp[i - 1] = j - 1; refToHyp[i - 2] = j - 1; i -= 2; j--; }
    else if (h === 5) { refToHyp[i - 1] = j - 1; i--; j -= 2; }
    else if (h === 3) j--;
    else i--;
  }
  return refToHyp;
}

// ---------- Construction des mots entendus à partir de la sortie Whisper ----------
// chunks : [{ text, timestamp:[debut, fin] }] (temps déjà ramenés à l'enregistrement d'origine)
export function hypFromChunks(chunks) {
  const tokens = [], times = [];
  for (const c of chunks || []) {
    const t = tokenize(c.text || '');
    const s = c.timestamp?.[0] ?? 0;
    const e = c.timestamp?.[1] ?? s;
    for (const w of t) { tokens.push(w); times.push([s, e]); }
  }
  return { tokens, times };
}

// ---------- Évaluation complète ----------
// pauses : [{start,end,dur}] mesurées sur le signal audio (secondes, enregistrement d'origine)
export function evaluate(poem, hyp, pauses = [], rulesIn = {}) {
  const rules = { ...DEFAULT_RULES, ...rulesIn };
  const tt = poem.titleTokens;
  const nT = tt.length;
  const joint = [...tt, ...poem.tokens];
  const map = align(joint, hyp.tokens);

  // Titre
  let titleMatched = 0;
  for (let k = 0; k < nT; k++) if (map[k] >= 0) titleMatched++;
  const titleOk = nT === 0 ? true : titleMatched >= Math.max(1, Math.ceil(nT * 0.6));

  // Poème
  const refToHyp = map.slice(nT);
  const N = poem.tokens.length;
  const matched = refToHyp.map(x => x >= 0);
  const nMatched = matched.filter(Boolean).length;
  const fidelity = N ? nMatched / N : 0;

  // Dernier vers atteint
  let lastMatchedRef = -1;
  for (let i = N - 1; i >= 0; i--) if (matched[i]) { lastMatchedRef = i; break; }
  const nVerses = poem.verses.length;
  const lastVerseReached = lastMatchedRef < 0 ? -1 : poem.verseOf[lastMatchedRef];

  // Par vers : mots oubliés
  const verses = poem.verses.map((v, vi) => {
    const idx = []; poem.verseOf.forEach((x, i) => { if (x === vi) idx.push(i); });
    const words = v.text.split(/\s+/);
    const miss = idx.filter(i => !matched[i]).length;
    return { index: vi, text: v.text, total: idx.length, missing: miss, words, idx };
  });
  const lastVerse = verses[nVerses - 1];
  const finishedPoem = lastVerse ? (lastMatchedRef >= 0 && lastVerseReached === nVerses - 1 && (lastVerse.total - lastVerse.missing) >= Math.ceil(lastVerse.total * 0.6)) : false;
  // « Arrêt » = le récit s'interrompt avant la fin
  const stoppedEarly = !finishedPoem;
  // Vers où reprendre : le vers en cours s'il est interrompu, sinon le suivant
  let nextVerse = -1;
  if (stoppedEarly) {
    if (lastVerseReached < 0) nextVerse = 0;
    else {
      const lv = verses[lastVerseReached];
      const endedVerse = lastMatchedRef >= lv.idx[lv.idx.length - 1];
      nextVerse = endedVerse ? Math.min(lastVerseReached + 1, nVerses - 1) : lastVerseReached;
    }
  }

  // Hésitations
  const hesitations = [];
  // 1) pauses du signal audio
  const hypEnd = hyp.times.map(t => t[1]);
  for (const p of pauses) {
    if (p.dur + 1e-6 < rules.pauseSec) continue;
    // dernier mot entendu avant la pause
    let hi = -1;
    for (let k = 0; k < hypEnd.length; k++) if (hypEnd[k] <= p.start + 0.4) hi = k; else break;
    let refIdx = -1;
    if (hi >= 0) for (let i = N - 1; i >= 0; i--) if (refToHyp[i] >= 0 && refToHyp[i] <= hi) { refIdx = i; break; }
    hesitations.push({
      type: 'pause', dur: p.dur, at: p.start, leading: !!p.leading,
      afterWord: refIdx >= 0 ? poem.tokens[refIdx] : null,
      verse: refIdx >= 0 ? poem.verseOf[refIdx] : -1,
      refIdx,
    });
  }
  // 2) mots parasites (« euh ») et répétitions dans la partie récitée
  const first = Math.min(...refToHyp.filter(x => x >= 0), Infinity);
  const last = Math.max(...refToHyp.filter(x => x >= 0), -1);
  const used = new Set(map.filter(x => x >= 0));
  if (last >= 0) {
    for (let k = Math.max(0, first - 0); k <= last; k++) {
      if (used.has(k)) continue;
      const w = hyp.tokens[k];
      if (FILLERS.has(w)) hesitations.push({ type: 'filler', word: w, at: hyp.times[k][0], verse: nearestVerse(k) });
      else if ((k > 0 && hyp.tokens[k - 1] === w) || hyp.tokens[k + 1] === w) hesitations.push({ type: 'repeat', word: w, at: hyp.times[k][0], verse: nearestVerse(k) });
    }
  }
  function nearestVerse(k) {
    for (let i = N - 1; i >= 0; i--) if (refToHyp[i] >= 0 && refToHyp[i] <= k) return poem.verseOf[i];
    return 0;
  }
  hesitations.sort((a, b) => a.at - b.at);

  // Vers sautés au milieu (au moins la moitié des mots manquants, avant le dernier vers atteint)
  const skippedVerses = verses.filter(v => v.index < lastVerseReached && v.missing >= Math.ceil(v.total / 2)).map(v => v.index);

  // Note
  let score = rules.outOf * fidelity;
  const notes = [];
  if (!titleOk) { score -= rules.titlePenalty; notes.push('title'); }
  if (skippedVerses.length) { score -= rules.versePenalty * skippedVerses.length; notes.push('skipped'); }
  const hesitated = hesitations.length > 0;
  if (hesitated && score > rules.hesitationCap) { score = rules.hesitationCap; notes.push('cap'); }
  score = Math.max(0, Math.min(rules.outOf, score));
  const display = Math.round(score * 2) / 2;       // pas de 0,5
  const heardNothing = nMatched < Math.min(3, N);
  const bravo = !heardNothing && display >= rules.bravoMin;

  return {
    score: display, rawScore: score, outOf: rules.outOf, bravo, heardNothing,
    fidelity, nMatched, nWords: N,
    titleOk, titleMatched, titleTokens: nT,
    nVerses, lastVerseReached, finishedPoem, stoppedEarly, nextVerse,
    verses, matched, hesitations, skippedVerses, notes, rules,
  };
}
