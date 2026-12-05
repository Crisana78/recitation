// ============================================================
//  « Je récite ! » : interface de l'application
// ============================================================
import { evaluate, hypFromChunks, tokenize, DEFAULT_RULES } from './scoring.js';
import { analyze, resample, TARGET_SR } from './analysis.js';
import * as store from './store.js';
import { Recorder, sfx, unlockSfx } from './recorder.js';
import { SpeechEngine, ERRORS as SPEECH_ERRORS } from './speech.js';

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel, root = document) => root.querySelector(sel);
const fmt = (n) => String(n).replace('.', ',');
const vnum = (i) => i + 1;

let S;                       // données (profils, poésies, historique, règles)
const ui = { screen: 'boot', profileId: null, poemId: null, count: 3, result: null, showText: false, tab: 'poems', gate: null, edit: null, audio: null, error: null };
let rec = null;
let attempt = null;
let levelRaf = 0;

// ---------- Petits utilitaires ----------
function toast(msg, ms = 2600) {
  $toast.textContent = msg; $toast.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => $toast.classList.remove('show'), ms);
}
const profile = (id = ui.profileId) => S.profiles.find((p) => p.id === id);
const poemOf = (id = ui.poemId) => { const p = S.poems.find((x) => x.id === id); return p ? store.poemInfo(p) : null; };
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

// ---------- Badge d'état (modèle de reconnaissance) ----------
const badge = document.createElement('div');
badge.className = 'badge-offline'; badge.hidden = true;
document.body.appendChild(badge);
const W = { state: 'idle', progress: 0, message: '' };
function paintBadge() {
  if (['boot', 'install', 'fatal'].includes(ui.screen)) { badge.hidden = true; return; }
  badge.hidden = false;
  if (ENGINE === 'speech') {
    const ok = SpeechEngine.supported();
    badge.innerHTML = `<span class="dot ${ok ? 'ok' : 'err'}"></span>${ok ? 'Reconnaissance iPadOS' : 'Non disponible sur ce navigateur'}`; return;
  }
  const map = {
    idle: ['', 'Réveil…'], loading: ['busy', W.progress >= 0.99 ? 'Presque prêt…' : 'Je prépare mes oreilles ' + Math.round((W.progress || 0) * 100) + ' %'],
    ready: ['ok', 'Prêt, même sans Internet'], working: ['busy', 'J’écoute…'], error: ['err', 'Petit souci d’oreilles'],
  };
  const [cls, txt] = map[W.state] || map.idle;
  badge.innerHTML = `<span class="dot ${cls}"></span>${txt}`;
}

// ---------- Worker de transcription ----------
let ENGINE = 'whisper';   // 'whisper' (hors ligne) ou 'speech' (reconnaissance d'iPadOS) : défini par assets.json
let worker = null;
let MODEL_ID = new URLSearchParams(location.search).get('m') || 'whisper-base';   // remplacé par assets.json
const pending = new Map();
let reqId = 0;
function startWorker() {
  if (worker || ENGINE === 'speech') return;
  try {
    worker = new Worker('worker.js?m=' + encodeURIComponent(MODEL_ID), { type: 'module' });
  } catch (e) { W.state = 'error'; W.message = String(e); paintBadge(); return; }
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'error' || (m.type === 'status' && m.state === 'error')) console.error('Worker :', m.message);
    if (m.type === 'status') { W.state = m.state; W.progress = m.progress ?? W.progress; W.message = m.message || ''; paintBadge(); if (ui.screen === 'thinking') paintThinking(); }
    else if (m.type === 'result') { const p = pending.get(m.id); if (p) { pending.delete(m.id); p.res(m); } }
    else if (m.type === 'error') { const p = pending.get(m.id); if (p) { pending.delete(m.id); p.rej(new Error(m.message)); } }
  };
  worker.onerror = (e) => { W.state = 'error'; W.message = e.message || 'worker'; paintBadge(); for (const p of pending.values()) p.rej(new Error(W.message)); pending.clear(); };
  worker.postMessage({ type: 'load' });
}
function killWorker() {
  if (worker) { try { worker.terminate(); } catch { /* */ } }
  worker = null; W.state = 'idle'; W.progress = 0;
  for (const p of pending.values()) p.rej(new Error('worker arrêté'));
  pending.clear();
}
// Repart d'un moteur tout neuf (libère la mémoire WebAssembly, souvent saturée sur iPad)
function recycleWorker() { killWorker(); startWorker(); paintBadge(); }
function transcribe(audio) {
  if (W.state === 'error') killWorker();
  startWorker();
  return new Promise((res, rej) => {
    const id = ++reqId; pending.set(id, { res, rej });
    const copy = audio.slice();
    worker.postMessage({ type: 'transcribe', id, audio: copy }, [copy.buffer]);
  });
}

// ============================================================
//  Installation hors ligne (téléchargement du modèle dans le cache)
// ============================================================
async function fetchManifest() {
  try { const r = await fetch('assets.json', { cache: 'no-store' }); if (r.ok) return await r.json(); } catch { /* hors ligne */ }
  try { const r = await caches.match('assets.json'); if (r) return await r.json(); } catch { /* */ }
  return null;
}
const mb = (b) => (b / 1048576).toFixed(b > 10485760 ? 0 : 1);

async function ensureInstalled() {
  if (!('caches' in window) || !('serviceWorker' in navigator)) return 'unsupported';
  const man = await fetchManifest();
  if (!man) {
    // Hors ligne et manifeste introuvable : si tout est déjà dans le cache, on démarre quand même
    const ks = await caches.keys();
    if (ks.some((k) => k.startsWith('jr-heavy-')) && ks.some((k) => k.startsWith('jr-app-'))) {
      try { MODEL_ID = localStorage.getItem('jr.model') || MODEL_ID; ENGINE = localStorage.getItem('jr.engine') || ENGINE; } catch { /* */ }
      return 'ok';
    }
    return 'nomanifest';
  }
  if (man.modelId && !new URLSearchParams(location.search).get('m')) MODEL_ID = man.modelId;
  if (man.engine) ENGINE = man.engine;
  try { localStorage.setItem('jr.model', MODEL_ID); localStorage.setItem('jr.engine', ENGINE); } catch { /* */ }
  const appName = 'jr-app-' + man.version, heavyName = 'jr-heavy-' + man.heavyVersion;
  const appC = await caches.open(appName), heavyC = await caches.open(heavyName);
  // On garde une copie du manifeste pour pouvoir redémarrer sans réseau
  try { await appC.put(new URL('assets.json', location.href).href, new Response(JSON.stringify(man), { headers: { 'Content-Type': 'application/json' } })); } catch { /* */ }
  const missing = [];
  for (const f of man.files) { const c = f.heavy ? heavyC : appC; if (!(await c.match(new URL(f.path, location.href).href))) missing.push(f); }
  const olds = (await caches.keys()).filter((k) => (k.startsWith('jr-app-') && k !== appName) || (k.startsWith('jr-heavy-') && k !== heavyName));
  if (!missing.length) { for (const k of olds) await caches.delete(k); return 'ok'; }

  // Il faut télécharger : on demande confirmation sur iPad dans Safari (cache séparé de l'app)
  if (isIOS() && !isStandalone() && !ui.forceInstall) { ui.installMissing = missing; showInstall('ios'); return 'wait'; }

  const total = missing.reduce((s, f) => s + f.size, 0);
  let done = 0;
  showInstall('download', 0, total);
  for (const f of missing) {
    const c = f.heavy ? heavyC : appC;
    const url = new URL(f.path, location.href).href;
    const pieces = f.parts && f.parts.length ? f.parts : [f.path];
    const parts = []; let ctype = 'application/octet-stream';
    for (const pn of pieces) {
      let res;
      try { res = await fetch(new URL(pn, location.href).href, { cache: 'reload' }); } catch { return 'offline'; }
      if (!res.ok) return 'http';
      if (pn === f.path) ctype = res.headers.get('Content-Type') || ctype;
      const reader = res.body.getReader();
      for (;;) { const { done: d, value } = await reader.read(); if (d) break; parts.push(value); done += value.length; showInstall('download', done, total, true); }
    }
    const blob = new Blob(parts);
    const headers = { 'Content-Type': ctype, 'Content-Length': String(blob.size) };
    await c.put(url, new Response(blob, { headers }));
    if (f.path === 'index.html') await c.put(new URL('./', location.href).href, new Response(blob, { headers }));
  }
  const upgraded = olds.length > 0;
  for (const k of olds) await caches.delete(k);
  if (upgraded) { location.reload(); return 'reload'; }
  return 'ok';
}

let installPaintLock = 0;
function showInstall(mode, done = 0, total = 1, quiet = false) {
  ui.screen = 'install';
  if (quiet) { const now = performance.now(); if (now - installPaintLock < 120) return; installPaintLock = now; }
  const pct = Math.min(100, Math.round((done / total) * 100));
  let body;
  if (mode === 'ios') {
    body = `<div class="card"><h2>🦉 Bienvenue !</h2>
      <p>Pour que l’application marche <b>sans Internet</b>, installe-la sur l’écran d’accueil :</p>
      <ol class="steps"><li>Touche le bouton <b>Partager</b> ⬆️ de Safari</li><li>Choisis <b>« Sur l’écran d’accueil »</b></li><li>Ouvre l’application <b>depuis son icône</b> (avec le Wi-Fi) : elle se prépare une seule fois.</li></ol>
      <div class="btn-row"><button class="btn white small" data-act="installHere">Installer quand même ici</button></div></div>`;
  } else {
    body = `<div class="center"><div class="owl">🦉</div><div class="hello">Je prépare l’application…</div>
      <p class="hint-txt">Une seule fois, avec le Wi-Fi (${mb(total)} Mo). Ensuite, plus besoin d’Internet !</p>
      <div class="progress"><i style="width:${pct}%"></i></div><div class="hint-txt">${pct} %</div></div>`;
  }
  $app.innerHTML = `<header class="hud"><div class="side"></div><div class="title">Je récite !</div><div class="side right"></div></header><main>${body}</main>`;
  paintBadge();
}

function showFatal(msg, retry = true) {
  ui.screen = 'fatal';
  $app.innerHTML = `<header class="hud"><div class="side"></div><div class="title">Je récite !</div><div class="side right"></div></header>
  <main><div class="card"><h2>😕 Oups</h2><p>${msg}</p>${retry ? '<div class="btn-row"><button class="btn" data-act="reboot">Réessayer</button></div>' : ''}</div></main>`;
  paintBadge();
}

// ============================================================
//  Écrans
// ============================================================
function shell({ title = '', back = null, right = '', body = '', mainClass = '' }) {
  $app.innerHTML = `<header class="hud">
    <div class="side">${back ? `<button class="btn white round" data-act="${back}" aria-label="Retour">←</button>` : ''}</div>
    <div class="title">${title}</div>
    <div class="side right">${right}</div></header>
    <main class="${mainClass}">${body}</main>`;
  paintBadge();
}
const profilePill = () => {
  const p = profile(); if (!p) return '';
  const n = store.bravoCount(p.id);
  return `<div class="pill"><span class="av" style="background:${p.color}">${p.avatar}</span><span class="nm">${esc(p.name)}</span>${n ? `<span class="medals">⭐${n}</span>` : ''}</div>`;
};

function render() {
  const f = screens[ui.screen]; if (f) f();
}

const screens = {
  profiles() {
    const tiles = S.profiles.map((p, i) => `<button class="tile" style="animation-delay:${i * 35}ms" data-act="pickProfile" data-id="${p.id}">
      <span class="av" style="background:${p.color}">${p.avatar}</span><span class="nm">${esc(p.name)}</span></button>`).join('');
    shell({ title: 'Qui es-tu ?', body: `<div class="grid">${tiles}</div>
      <div style="text-align:center;margin-top:6px"><button class="btn small white" data-act="teacher">⚙️ Espace enseignant</button></div>` });
  },

  poems() {
    const p = profile();
    const cards = S.poems.map((raw, i) => {
      const info = store.poemInfo(raw);
      const best = store.bestScore(p.id, raw.id);
      const cls = best === null ? 'none' : best >= S.rules.bravoMin ? 'ok' : best >= 12 ? 'mid' : 'none';
      const badge = best === null ? '<span>–</span><small>pas encore</small>' : `<span>${fmt(best)}/${S.rules.outOf}</span><small>${best >= S.rules.bravoMin ? '⭐ réussi' : 'meilleur score'}</small>`;
      return `<button class="poem" style="animation-delay:${i * 40}ms" data-act="pickPoem" data-id="${raw.id}">
        <span class="ico">📜</span><span><div class="tt">${esc(info.title)}</div>${info.author ? `<div class="au">${esc(info.author)}</div>` : ''}</span>
        <span class="best ${cls}">${badge}</span></button>`;
    }).join('');
    shell({
      title: 'Quelle poésie ?', back: 'toProfiles', right: profilePill(),
      body: S.poems.length ? `<div class="poems">${cards}</div>` : `<div class="center"><div class="owl">🦉</div><div class="bubble">Il n’y a pas encore de poésie. Demande à ton maître ou ta maîtresse d’en ajouter !</div></div>`,
    });
  },

  countdown() {
    shell({ title: '', right: '', body: `<div class="center"><div class="count" id="count">${ui.count}</div>
      <div class="msg">Dis le titre, puis récite ta poésie !</div>
      <div class="btn-row"><button class="btn white small" data-act="cancelAttempt">✖ Annuler</button></div></div>` });
  },

  listening() {
    const bars = Array.from({ length: 9 }, () => '<i></i>').join('');
    shell({ title: '', body: `<div class="center"><div class="listen-txt">À toi ! Je t’écoute…</div>
      <div class="mic">🎤</div><div class="bars" id="bars">${bars}</div>
      <button class="btn red stop" data-act="stop">⏹ STOP</button>
      <div class="btn-row" style="margin-top:34px"><button class="btn white small" data-act="cancelAttempt">✖ Annuler</button></div></div>` });
  },

  thinking() {
    shell({ title: '', body: `<div class="center"><div class="owl">🦉</div><div class="hello" id="thk-title"></div>
      <div class="progress anim" id="thk-bar"><i></i></div><div class="hint-txt" id="thk-sub"></div><div id="thk-actions"></div></div>` });
    paintThinking();
  },

  error() {
    shell({ title: 'Oups…', back: 'toPoems', right: profilePill(), body: `<div class="center"><div class="owl">🙈</div>
      <div class="bubble">${esc(ui.error || 'Je n’ai pas réussi à analyser la récitation.')}</div>
      <div class="btn-row">${ui.audio ? '<button class="btn" data-act="retry">↻ Réessayer</button>' : ''}<button class="btn white" data-act="toPoems">Retour</button></div></div>` });
  },

  result() { renderResult(); },

  gate() {
    const g = ui.gate;
    shell({ title: 'Espace enseignant', back: 'toProfiles', body: `<div class="center"><div class="card" style="text-align:center">
      <p>Pour entrer, résous ce calcul :</p><div class="gate">${g.q} = ?</div>
      <input id="gate-in" class="t-num" inputmode="numeric" pattern="[0-9]*" autocomplete="off" style="width:190px;font-size:34px">
      <div id="gate-err" class="err" style="min-height:28px;margin-top:8px"></div>
      <div class="btn-row" style="margin-top:6px"><button class="btn purple" data-act="gateOk">Valider</button></div></div></div>` });
    setTimeout(() => $('#gate-in')?.focus(), 100);
  },

  teacher() { renderTeacher(); },
};

// ---------- Écran « J'écoute ton récit » ----------
const THINK_MSGS = ['Je tends l’oreille', 'Je compare avec la poésie', 'Je compte les mots', 'Je prépare ton bilan'];
let thinkTick = 0;
function paintThinking() {
  const t = $('#thk-title'), s = $('#thk-sub'), bar = $('#thk-bar');
  if (!t) return;
  if (W.state === 'loading' && W.progress < 1) {
    t.innerHTML = 'Je réveille mes oreilles<span class="dots"><span>.</span><span>.</span><span>.</span></span>';
    s.textContent = 'Première fois : ' + Math.round((W.progress || 0) * 100) + ' %';
  } else {
    t.innerHTML = THINK_MSGS[thinkTick % THINK_MSGS.length] + '<span class="dots"><span>.</span><span>.</span><span>.</span></span>';
    s.textContent = 'Ça peut prendre quelques secondes';
  }
}
setInterval(() => { if (ui.screen === 'thinking') { thinkTick++; paintThinking(); } }, 2400);

// ============================================================
//  Bilan
// ============================================================
function wordStatus(verse, matched) {
  // Associe chaque mot du vers (séparé par espaces) à ses jetons normalisés
  let k = 0; const out = [];
  for (const w of verse.words) {
    const n = tokenize(w).length;
    if (!n) { out.push({ w, ok: null }); continue; }
    let ok = true;
    for (let j = 0; j < n; j++) if (!matched[verse.idx[k + j]]) ok = false;
    k += n; out.push({ w, ok });
  }
  return out;
}
const startOf = (text, n = 3) => text.split(/\s+/).slice(0, n).join(' ');

function renderResult() {
  const r = ui.result, p = profile(), info = poemOf();
  const rules = r.rules;
  const bravo = r.bravo;
  const col = bravo ? '#3ecf6e' : r.score >= 12 ? '#ff9f45' : '#ff5d5d';
  const pct = Math.round((r.score / r.outOf) * 100);
  const rows = [];

  if (r.heardNothing) {
    rows.push(row('bad', '🔇', 'Je n’ai presque rien entendu', 'Vérifie que le micro n’est pas caché, parle un peu plus fort et recommence.'));
  } else {
    // Titre
    rows.push(r.titleOk
      ? row('good', '🏷️', 'Tu as dit le titre', 'Bravo, tu commences comme il faut.')
      : row('bad', '🏷️', 'Tu as oublié le titre', `C’était : <span class="q">${esc(info.title)}</span>${r.notes.includes('title') ? `<br>(−${fmt(rules.titlePenalty)} point)` : ''}`));

    // Où la récitation s'arrête
    if (r.stoppedEarly) {
      const last = r.lastVerseReached >= 0 ? r.verses[r.lastVerseReached] : null;
      const next = r.verses[Math.max(0, r.nextVerse)];
      if (!last) {
        rows.push(row('bad', '🛑', 'Je n’ai pas reconnu le début', `La poésie commence par : <span class="q">${esc(startOf(r.verses[0].text, 4))}…</span>`));
      } else {
        const mid = r.nextVerse === r.lastVerseReached;
        rows.push(row('bad', '🛑', `Ta récitation s’arrête au vers ${vnum(r.lastVerseReached)} sur ${r.nVerses}`,
          `${mid ? 'Tu t’es arrêté en plein milieu de ce vers' : 'Dernier vers récité'} : <span class="q">${esc(last.text)}</span><br>` +
          `${mid ? 'Il continue ainsi' : 'La suite commence par'} : <span class="q">${esc(startOf(next.text, 4))}…</span>`));
      }
    } else {
      rows.push(row('good', '🏁', 'Tu es allé jusqu’au bout !', `Tu as récité jusqu’au vers ${r.nVerses}.`));
    }

    // Vers sautés
    if (r.skippedVerses.length) {
      const list = r.skippedVerses.slice(0, 4).map((i) => `vers ${vnum(i)} : <span class="q">${esc(startOf(r.verses[i].text, 4))}…</span>`).join('<br>');
      rows.push(row('bad', '⏭️', r.skippedVerses.length > 1 ? 'Tu as sauté des vers' : 'Tu as sauté un vers', `${list}<br>(−${fmt(rules.versePenalty * r.skippedVerses.length)} point${r.skippedVerses.length * rules.versePenalty > 1 ? 's' : ''})`));
    }

    // Mots oubliés
    const partial = r.verses.filter((v) => v.missing > 0 && !r.skippedVerses.includes(v.index) && v.index <= Math.max(r.lastVerseReached, -1));
    if (partial.length) {
      const list = partial.slice(0, 4).map((v) => {
        const miss = wordStatus(v, r.matched).filter((w) => w.ok === false).map((w) => `« ${esc(w.w.replace(/[.,;:!?]/g, ''))} »`).join(', ');
        return `vers ${vnum(v.index)} : ${miss}`;
      }).join('<br>');
      rows.push(row('warn', '🔎', 'Quelques mots à revoir', list + (partial.length > 4 ? '<br>…' : '')));
    }

    // Hésitations
    if (!r.hesitations.length) {
      rows.push(row('good', '⏱️', 'Aucune hésitation', 'Tu récites sans t’arrêter. Super !'));
    } else {
      const lines = r.hesitations.slice(0, 5).map((h) => {
        const v = h.verse >= 0 ? ` (vers ${vnum(h.verse)})` : '';
        if (h.type === 'pause') {
          if (h.leading) return `Tu as attendu environ ${Math.round(h.dur)} secondes avant de commencer`;
          const vt = h.verse >= 0 && r.verses[h.verse] ? ` : <span class="q">${esc(r.verses[h.verse].text)}</span>` : '';
          return `Une pause d’environ ${Math.round(h.dur)} secondes pendant le vers ${vnum(Math.max(0, h.verse))}${vt}`;
        }
        if (h.type === 'filler') return `Un « ${esc(h.word)} »${v}`;
        return `Un mot répété : « ${esc(h.word)} »${v}`;
      }).join('<br>');
      rows.push(row('warn', '⏱️', `${r.hesitations.length} hésitation${r.hesitations.length > 1 ? 's' : ''}`, `${lines}${r.hesitations.length > 5 ? '<br>…' : ''}<br>Avec une hésitation, la note maximale est ${rules.hesitationCap}/${r.outOf}.`));
    }
  }

  const verdict = bravo ? 'Bravo !' : 'À recommencer';
  const sub = bravo ? 'Tu connais ta poésie par cœur !' : r.heardNothing ? 'On réessaie ensemble.' : r.score >= 16 ? 'Presque parfait, encore un petit effort !' : r.score >= 10 ? 'Tu y es presque, courage !' : 'Pas de panique : relis-la et recommence.';
  const bubble = bravo ? `Bravo ${esc(p.name)} ! Quelle belle récitation !` : `Courage ${esc(p.name)}, tu vas y arriver !`;

  const textView = ui.showText ? renderTextView(r, info) : '';
  const btns = bravo
    ? `<button class="btn" data-act="toPoems">🏠 Une autre poésie</button><button class="btn white" data-act="again">↻ Je la refais</button><button class="btn sun" data-act="toggleText">📖 ${ui.showText ? 'Cacher' : 'Voir'} le texte</button>`
    : `<button class="btn" data-act="again">↻ Je recommence</button><button class="btn sun" data-act="toggleText">📖 ${ui.showText ? 'Cacher' : 'Voir'} le texte</button><button class="btn white" data-act="toPoems">🏠 Autre poésie</button>`;

  shell({
    title: esc(info.title), right: profilePill(),
    body: `<div class="mascot"><div class="owl ${bravo ? 'jump' : ''}">🦉</div><div class="bubble">${bubble}</div></div>
    <div class="result">
      <div class="scorecard">
        <div class="ring" style="--p:${pct};--col:${col}"><div><b>${fmt(r.score)}</b><small>/ ${r.outOf}</small></div></div>
        <div class="verdict ${bravo ? 'ok' : 'ko'}">${verdict}</div><div class="verdict-sub">${sub}</div>
      </div>
      <div class="rows">${rows.join('')}</div>
    </div>
    <div class="btn-row">${btns}</div>${textView}`,
  });
  if (bravo && !ui.confettiDone) { confetti(); ui.confettiDone = true; }
}
const row = (cls, ic, hd, tx) => `<div class="row ${cls}"><div class="ic">${ic}</div><div><div class="hd">${hd}</div><div class="tx">${tx}</div></div></div>`;
function renderTextView(r, info) {
  let lastS = -1; let html = '';
  r.verses.forEach((v) => {
    const st = info.parsed.verses[v.index].strophe;
    if (st !== lastS) { if (lastS !== -1) html += '</div>'; html += '<div class="st">'; lastS = st; }
    const ws = wordStatus(v, r.matched).map((x) => `<span class="w ${x.ok === true ? 'ok' : x.ok === false ? 'no' : ''}">${esc(x.w)}</span>`).join(' ');
    html += `<div class="vs ${r.stoppedEarly && v.index === r.nextVerse ? 'stop' : ''}">${ws}</div>`;
  });
  html += '</div>';
  return `<div class="textview"><h3>${esc(info.title)}</h3>${info.author ? `<div class="au">${esc(info.author)}</div>` : ''}
    <div class="legend"><span style="color:var(--green-d)">vert : bien dit</span> · <span style="color:var(--red)">rouge ondulé : oublié</span>${r.stoppedEarly ? ' · <span style="color:var(--orange)">trait orange : là où tu t’es arrêté</span>' : ''}</div>${html}<div class="legend" style="margin-top:18px">🎧 Ce que l’iPad a entendu :</div><div style="font-size:21px;font-weight:700;color:var(--ink2);line-height:1.4;-webkit-user-select:text;user-select:text">${esc(ui.lastText || '(rien)')}</div></div>`;
}
function confetti() {
  const box = document.createElement('div'); box.className = 'confetti';
  const em = ['⭐', '🎉', '✨', '🎈', '🌟', '🎊'];
  for (let i = 0; i < 40; i++) {
    const e = document.createElement('i'); e.textContent = em[i % em.length];
    e.style.left = Math.random() * 100 + 'vw'; e.style.animationDuration = 2.4 + Math.random() * 2.2 + 's'; e.style.animationDelay = Math.random() * 1.2 + 's';
    e.style.fontSize = 28 + Math.random() * 28 + 'px'; box.appendChild(e);
  }
  document.body.appendChild(box); setTimeout(() => box.remove(), 6500);
}

// ============================================================
//  Déroulement d'une récitation
// ============================================================
async function startAttempt(poemId) {
  unlockSfx();
  ui.retried = false; ui.poemId = poemId; ui.result = null; ui.showText = false; ui.confettiDone = false; ui.audio = null;
  if (ENGINE === 'speech') {
    if (!SpeechEngine.supported()) { toast('Ce navigateur n’a pas de reconnaissance vocale. Ouvre l’application dans Safari.', 7000); return; }
    rec = new SpeechEngine('fr-FR', S.rules.pauseSec);
    rec.arm();                               // doit partir du geste de l'enfant (obligation d'iPadOS)
  } else {
  rec = new Recorder();
  try { await rec.init(); }
  catch (e) {
    rec.release(); rec = null;
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    ui.screen = 'poems'; render();
    toast(denied ? 'Le micro est bloqué. Autorise-le dans Réglages > Safari (ou l’app) > Micro.' : 'Je ne trouve pas de micro.', 6000);
    return;
  }
  }
  attempt = { cancel: false };
  const my = attempt;
  for (let n = 3; n >= 1; n--) {
    ui.count = n; ui.screen = 'countdown'; render(); sfx.tick();
    await sleep(1000);
    if (my.cancel) return;
  }
  ui.screen = 'listening'; render(); sfx.go();
  await sleep(380);
  if (my.cancel) return;
  await rec.start();
  levelLoop(my);
  if (ENGINE === 'speech') setTimeout(() => { if (rec && !my.cancel && rec.error) speechProblem(rec.error); }, 2500);
}
function levelLoop(my) {
  cancelAnimationFrame(levelRaf);
  const tick = () => {
    if (my.cancel || ui.screen !== 'listening' || !rec) return;
    const bars = document.querySelectorAll('#bars i');
    const lv = rec.level();
    bars.forEach((b, i) => { const k = 0.35 + 0.65 * Math.abs(Math.sin(performance.now() / 160 + i * 0.9)); b.style.height = 12 + lv * 78 * k + 'px'; });
    levelRaf = requestAnimationFrame(tick);
  };
  tick();
}
function speechProblem(code) {
  cancelAttempt();
  toast(SPEECH_ERRORS[code] || ('Reconnaissance vocale : ' + code), 10000);
}
function cancelAttempt() {
  if (attempt) attempt.cancel = true;
  cancelAnimationFrame(levelRaf);
  if (rec) { rec.release(); rec = null; }
  ui.screen = 'poems'; render();
}
async function stopAttempt() {
  if (!rec) return;
  attempt.cancel = true; cancelAnimationFrame(levelRaf);
  sfx.stop();
  if (ENGINE === 'speech') { const sp = await rec.stop(); rec = null; ui.audio = { speech: sp }; await analyseAudio(); return; }
  const { pcm, sr } = rec.stop(); rec = null;
  ui.audio = { pcm, sr };
  await analyseAudio();
}

async function analyseAudio() {
  ui.screen = 'thinking'; render();
  const info = poemOf();
  try {
    let an, hyp = { tokens: [], times: [] }, pcm = new Float32Array(0), sr = 16000;
    if (ui.audio.speech) {
      const sp = ui.audio.speech;
      if (!sp.tokens.length && sp.error) throw new Error(SPEECH_ERRORS[sp.error] || sp.error);
      hyp = { tokens: sp.tokens, times: sp.times }; ui.lastText = sp.text;
      an = { pauses: sp.pauses, hasSpeech: true, totalSpeech: 1, duration: 0 };
    } else {
    ({ pcm, sr } = ui.audio);
    const p16 = resample(pcm, sr, TARGET_SR);
    an = analyze(p16, TARGET_SR, { pauseSec: S.rules.pauseSec });
    if (window.__jrDebug) window.__jrPcm = p16;
    if (an.hasSpeech && an.totalSpeech > 0.8) {
      const out = await transcribe(an.compressed);
      const chunks = (out.chunks || []).map((c) => {
        const s = c.timestamp?.[0] ?? 0; const e = c.timestamp?.[1] ?? s;
        return { text: c.text, timestamp: [an.toOriginal(s), an.toOriginal(e)] };
      });
      hyp = hypFromChunks(chunks);
      ui.lastText = out.text;
    } else ui.lastText = '';
    }
    ui.dbg = { sr, samples: pcm.length, dur: an.duration, hasSpeech: an.hasSpeech, speech: an.totalSpeech, pauses: an.pauses, text: ui.lastText, words: hyp.tokens.length };
    const res = evaluate(info.parsed, hyp, an.pauses, S.rules);
    ui.result = res;
    store.addResult({
      t: Date.now(), profileId: ui.profileId, poemId: ui.poemId, score: res.score, bravo: res.bravo,
      titleOk: res.titleOk, lastVerse: res.lastVerseReached + 1, nVerses: res.nVerses, hes: res.hesitations.length, fid: Math.round(res.fidelity * 100),
    });
    ui.audio = null;                // on ne garde aucun enregistrement
    ui.screen = 'result'; render();
    res.bravo ? sfx.win() : sfx.retry();
    if (ENGINE !== 'speech') setTimeout(recycleWorker, 1500);      // moteur neuf pour l'essai suivant
  } catch (e) {
    console.error(e);
    if (!ui.retried && ui.audio) {            // 1re erreur (souvent mémoire) : on repart d'un moteur neuf et on réessaie
      ui.retried = true; recycleWorker(); await sleep(800); return analyseAudio();
    }
    killWorker();
    ui.error = 'Je n’ai pas réussi à analyser la récitation (' + (e && e.message ? e.message : 'erreur') + ').';
    ui.screen = 'error'; render();
  }
}

// ============================================================
//  Espace enseignant
// ============================================================
function renderTeacher() {
  const tabs = [['poems', '📜 Poésies'], ['students', '👧 Élèves'], ['results', '📊 Résultats'], ['rules', '⚙️ Réglages']];
  const t = ui.tab;
  let body = '';
  if (t === 'poems') body = teacherPoems();
  else if (t === 'students') body = teacherStudents();
  else if (t === 'results') body = teacherResults();
  else body = teacherRules();
  shell({
    title: 'Espace enseignant', back: 'toProfiles',
    body: `<div class="tabs">${tabs.map(([k, l]) => `<button class="tab ${k === t ? 'on' : ''}" data-act="tab" data-id="${k}">${l}</button>`).join('')}</div><div class="panel">${body}</div>`,
  });
}

function teacherPoems() {
  if (ui.edit) {
    const e = ui.edit;
    const stats = e.raw ? (() => { const info = store.poemInfo({ id: 'x', raw: e.raw }); return `${info.parsed.verses.length} vers · ${info.parsed.tokens.length} mots${info.author ? ' · auteur : ' + esc(info.author) : ''}`; })() : '';
    return `<h3>${e.id ? 'Modifier la poésie' : 'Ajouter une poésie'}</h3>
      <p class="help">1<sup>re</sup> ligne = <b>titre</b>. Un vers par ligne ; une ligne vide sépare les strophes. L’<b>auteur</b> peut être au début (<b>Auteur : Nom</b>) ou à la fin du texte (<b>Nom Prénom</b> seul sur la dernière ligne, ou <b>— Nom</b>) : il n’est jamais récité. Tu peux coller le texte depuis Word. Pour ajouter plusieurs poésies d’un coup, sépare-les par une ligne <b>====</b>.</p>
      <textarea id="poem-raw" class="t-area" spellcheck="false" placeholder="Titre de la poésie&#10;Auteur : Nom&#10;&#10;Premier vers&#10;Deuxième vers">${esc(e.raw)}</textarea>
      <div class="legend" id="poem-stats">${stats}</div>
      <div class="btn-row" style="margin-top:8px"><button class="btn purple small" data-act="savePoem">💾 Enregistrer</button><button class="btn white small" data-act="cancelEdit">Annuler</button></div>`;
  }
  const rows = S.poems.map((raw) => {
    const i = store.poemInfo(raw);
    return `<div class="list-row"><span>📜</span><span class="grow">${esc(i.title)}${i.author ? ` <small style="color:var(--ink2)">— ${esc(i.author)}</small>` : ''}</span>
      <span style="color:var(--ink2);font-size:16px">${i.parsed.verses.length} vers</span>
      <button class="btn white small" data-act="editPoem" data-id="${raw.id}">✏️</button><button class="btn white small" data-act="delPoem" data-id="${raw.id}">🗑️</button></div>`;
  }).join('') || '<p class="help">Aucune poésie pour le moment.</p>';
  return `<h3>Poésies (${S.poems.length})</h3><p class="help">Les poésies fournies en exemple sont libres de droits ; supprime-les si tu veux.</p>${rows}
    <div class="btn-row" style="justify-content:flex-start">
      <button class="btn purple small" data-act="newPoem">➕ Ajouter / coller un texte</button>
      <label class="btn white small" style="cursor:pointer">📂 Importer des fichiers .txt<input id="file-in" type="file" accept=".txt,text/plain" multiple hidden></label></div>`;
}

function teacherStudents() {
  const rows = S.profiles.map((p) => `<div class="list-row"><span class="av" style="background:${p.color}">${p.avatar}</span>
    <input class="t-input" data-pid="${p.id}" value="${esc(p.name)}" maxlength="18" autocomplete="off">
    <button class="btn white small" data-act="delStudent" data-id="${p.id}" aria-label="Supprimer">🗑️</button></div>`).join('');
  return `<h3>Élèves (${S.profiles.length})</h3>
    <p class="help">Modifie chaque prénom, ajoute un élève, ou colle ta liste (un prénom par ligne) dans la zone ci-dessous. Supprimer un élève efface aussi ses résultats.</p>${rows}
    <div class="btn-row" style="justify-content:flex-start;margin-top:14px"><button class="btn purple small" data-act="addStudent">➕ Ajouter un élève</button></div>
    <textarea id="names-paste" class="t-area" style="min-height:110px;margin-top:14px" placeholder="Colle ici une liste : un prénom par ligne"></textarea>
    <div class="btn-row" style="justify-content:flex-start"><button class="btn purple small" data-act="saveNames">💾 Enregistrer les prénoms</button></div>`;
}

function scoreCell(v) {
  if (v === null) return '<span class="cell-none">–</span>';
  const c = v >= S.rules.bravoMin ? 'cell-ok' : v >= 12 ? 'cell-mid' : 'cell-no';
  return `<span class="${c}">${fmt(v)}</span>`;
}
function teacherResults() {
  const poems = S.poems.map(store.poemInfo);
  if (!S.history.length) return '<h3>Résultats</h3><p class="help">Aucune récitation enregistrée pour le moment.</p>';
  const head = poems.map((p) => `<th>${esc(p.title)}</th>`).join('');
  const body = S.profiles.map((pr) => `<tr><td>${pr.avatar} ${esc(pr.name)}</td>${poems.map((po) => {
    const b = store.bestScore(pr.id, po.id), n = store.attempts(pr.id, po.id);
    return `<td>${scoreCell(b)}${n ? `<br><small style="color:var(--ink2)">${n} essai${n > 1 ? 's' : ''}</small>` : ''}</td>`;
  }).join('')}</tr>`).join('');
  return `<h3>Meilleure note par élève (sur ${S.rules.outOf})</h3><p class="help">Vert : ${S.rules.bravoMin} ou plus (bravo).</p>
    <div class="scroll-x"><table class="res"><thead><tr><th>Élève</th>${head}</tr></thead><tbody>${body}</tbody></table></div>
    <div class="btn-row" style="justify-content:flex-start"><button class="btn purple small" data-act="exportCsv">⬇️ Exporter tout (CSV)</button>
    <button class="btn white small" data-act="clearHistory" id="clear-btn">🗑️ Effacer les résultats</button></div>`;
}

function teacherRules() {
  const r = S.rules;
  const num = (k, step = 1) => `<input class="t-num" type="number" inputmode="decimal" step="${step}" data-rule="${k}" value="${r[k]}">`;
  return `<h3>Barème</h3><div class="set">
    <div>Note maximale</div>${num('outOf')}
    <div>Une pause compte à partir de (secondes)<small>Silence entre deux mots</small></div>${num('pauseSec', 0.5)}
    <div>Note maximale si hésitation<small>Pause, « euh » ou mot répété</small></div>${num('hesitationCap', 0.5)}
    <div>« Bravo » à partir de<small>Note arrondie au demi-point</small></div>${num('bravoMin', 0.5)}
    <div>Points retirés si le titre est oublié</div>${num('titlePenalty', 0.5)}
    <div>Points retirés par vers sauté</div>${num('versePenalty', 0.5)}</div>
    <div class="btn-row" style="justify-content:flex-start"><button class="btn purple small" data-act="saveRules">💾 Enregistrer</button><button class="btn white small" data-act="resetRules">Valeurs d’origine</button></div>
    ${ENGINE === 'speech' ? `<h3 style="margin-top:28px">Test de la reconnaissance iPadOS</h3><p class="help">Appuie, puis lis une phrase à voix haute (10 secondes). Refais le test en mode avion pour savoir si ça marche sans Internet.</p>
    <div class="btn-row" style="justify-content:flex-start"><button class="btn purple small" data-act="diagSpeech">🎤 Lancer le test</button></div>
    <pre id="diag-out" style="white-space:pre-wrap;font-size:17px;font-weight:700;background:#f3f8fc;border-radius:16px;padding:12px 16px;margin-top:12px;min-height:60px;-webkit-user-select:text;user-select:text">(pas encore lancé)</pre>` : ''}
    <h3 style="margin-top:28px">Mode hors ligne</h3><p class="help" id="offline-info">Vérification…</p>
    <div class="btn-row" style="justify-content:flex-start"><button class="btn white small" data-act="checkOffline">🔄 Vérifier</button></div>`;
}

async function csvExport() {
  const q = (s) => '"' + String(s ?? '').replace(/"/g, '""') + '"';
  const lines = [['Élève', 'Poésie', 'Date', 'Heure', 'Note', 'Sur', 'Résultat', 'Titre dit', 'Dernier vers', 'Nb vers', 'Hésitations', 'Fidélité %'].map(q).join(';')];
  for (const h of S.history) {
    const pr = S.profiles.find((p) => p.id === h.profileId); const po = S.poems.find((p) => p.id === h.poemId);
    const d = new Date(h.t);
    lines.push([pr?.name || '?', po ? store.poemInfo(po).title : '(supprimée)', d.toLocaleDateString('fr-FR'), d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      String(h.score).replace('.', ','), S.rules.outOf, h.bravo ? 'Bravo' : 'À recommencer', h.titleOk ? 'oui' : 'non', h.lastVerse, h.nVerses, h.hes, h.fid].map(q).join(';'));
  }
  const text = '﻿' + lines.join('\r\n');
  const name = 'resultats-recitations-' + new Date().toISOString().slice(0, 10) + '.csv';
  try {
    const file = new File([text], name, { type: 'text/csv' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function offlineReport() {
  const el = $('#offline-info'); if (!el) return;
  try {
    const man = await fetchManifest();
    const names = await caches.keys();
    let ok = 0; const all = man ? man.files.length : 0;
    if (man) for (const f of man.files) if (await caches.match(new URL(f.path, location.href).href)) ok++;
    const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
    const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
    el.innerHTML = `${ok === all && all ? '✅ <b>Tout est installé</b> : l’application fonctionne sans Internet.' : `⚠️ ${ok}/${all} fichiers installés.`}<br>
      Version ${esc(man?.version || '?')} · modèle : ${esc(man?.model || '?')}${est ? ` · espace utilisé : ${mb(est.usage || 0)} Mo` : ''}${persisted === false ? '<br>Le stockage n’est pas « protégé » : ouvre toujours l’app depuis son icône sur l’écran d’accueil.' : ''}<br>
      Mode actuel : ${isStandalone() ? 'application installée' : 'navigateur'} · cache : ${names.filter((n) => n.startsWith('jr-')).length} lot(s).`;
  } catch (e) { el.textContent = 'Impossible de vérifier : ' + e.message; }
}

function addProfile() {
  const n = S.profiles.length, av = store.AVATARS[n % store.AVATARS.length];
  const p = { id: store.newId(), name: 'Élève ' + (n + 1), avatar: av[0], color: av[1] };
  S.profiles.push(p); return p;
}
function saveNamesQuiet() {
  document.querySelectorAll('input[data-pid]').forEach((i) => { const p = S.profiles.find((x) => x.id === i.dataset.pid); if (p && i.value.trim()) p.name = i.value.trim(); });
}
function makeGate() {
  const a = 12 + Math.floor(Math.random() * 8), b = 6 + Math.floor(Math.random() * 4), c = 11 + Math.floor(Math.random() * 29);
  return { q: `${a} × ${b} + ${c}`, ans: a * b + c };
}

// ============================================================
//  Actions (clics)
// ============================================================
const confirmTimers = new Map();
function twoStep(el, label, fn) {
  if (confirmTimers.has(el.id || label)) { clearTimeout(confirmTimers.get(el.id || label)); confirmTimers.delete(el.id || label); fn(); return; }
  const old = el.innerHTML; el.innerHTML = 'Sûr ? Touche encore';
  confirmTimers.set(el.id || label, setTimeout(() => { el.innerHTML = old; confirmTimers.delete(el.id || label); }, 4000));
}

const acts = {
  pickProfile({ id }) { ui.profileId = id; S.lastProfile = id; store.save(); ui.screen = 'poems'; render(); },
  pickPoem({ id }) { startAttempt(id); },
  toProfiles() { ui.screen = 'profiles'; ui.edit = null; render(); },
  toPoems() { ui.screen = 'poems'; render(); },
  cancelAttempt() { cancelAttempt(); },
  stop() { stopAttempt(); },
  again() { ui.showText = false; startAttempt(ui.poemId); },
  retry() { ui.retried = false; recycleWorker(); analyseAudio(); },
  toggleText() { ui.showText = !ui.showText; renderResult(); if (ui.showText) $('.textview')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
  reboot() { location.reload(); },
  installHere() { ui.forceInstall = true; boot(); },

  teacher() { ui.gate = makeGate(); ui.screen = 'gate'; render(); },
  gateOk() {
    const v = parseInt($('#gate-in').value, 10);
    if (v === ui.gate.ans) { ui.screen = 'teacher'; ui.tab = 'poems'; ui.edit = null; render(); }
    else { $('#gate-err').textContent = 'Ce n’est pas le bon résultat.'; $('#gate-in').value = ''; }
  },
  tab({ id }) { ui.tab = id; ui.edit = null; render(); if (id === 'rules') offlineReport(); },

  newPoem() { ui.edit = { id: null, raw: '' }; render(); },
  editPoem({ id }) { ui.edit = { id, raw: S.poems.find((p) => p.id === id).raw }; render(); },
  cancelEdit() { ui.edit = null; render(); },
  savePoem() {
    const raw = $('#poem-raw').value.trim();
    if (!raw) { toast('Le texte est vide.'); return; }
    const parts = raw.split(/\n\s*={3,}\s*\n/).map((s) => s.trim()).filter(Boolean);
    if (ui.edit.id && parts.length === 1) S.poems.find((p) => p.id === ui.edit.id).raw = parts[0];
    else { if (ui.edit.id) S.poems = S.poems.filter((p) => p.id !== ui.edit.id); parts.forEach((t) => S.poems.push({ id: store.newId(), raw: t })); }
    store.save(); ui.edit = null; render(); toast('Poésie enregistrée ✔');
  },
  delPoem(d, el) { twoStep(el, 'del' + d.id, () => { S.poems = S.poems.filter((p) => p.id !== d.id); store.save(); render(); toast('Poésie supprimée'); }); },

  saveNames() {
    document.querySelectorAll('input[data-pid]').forEach((i) => { const p = S.profiles.find((x) => x.id === i.dataset.pid); if (p && i.value.trim()) p.name = i.value.trim(); });
    const list = ($('#names-paste').value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    list.slice(0, 60).forEach((n, i) => { if (i >= S.profiles.length) addProfile(); S.profiles[i].name = n.slice(0, 18); });
    store.save(); render(); toast(list.length ? 'Liste appliquée ✔' : 'Prénoms enregistrés ✔');
  },
  addStudent() { saveNamesQuiet(); const p = addProfile(); p.name = 'Nouvel élève'; store.save(); render(); toast('Élève ajouté : change son prénom ci-dessus'); setTimeout(() => { const i = document.querySelector(`input[data-pid="${p.id}"]`); if (i) { i.scrollIntoView({ block: 'center' }); i.select(); } }, 80); },
  delStudent(d, el) { twoStep(el, 'delst' + d.id, () => { S.profiles = S.profiles.filter((p) => p.id !== d.id); S.history = S.history.filter((h) => h.profileId !== d.id); store.save(); render(); toast('Élève supprimé'); }); },
  exportCsv() { csvExport(); },
  clearHistory(d, el) { twoStep(el, 'clr', () => { S.history = []; store.save(); render(); toast('Résultats effacés'); }); },
  saveRules() {
    document.querySelectorAll('input[data-rule]').forEach((i) => { const v = parseFloat(String(i.value).replace(',', '.')); if (Number.isFinite(v) && v >= 0) S.rules[i.dataset.rule] = v; });
    S.rules.outOf = Math.max(1, S.rules.outOf);
    store.save(); toast('Barème enregistré ✔');
  },
  resetRules() { S.rules = { ...DEFAULT_RULES }; store.save(); render(); offlineReport(); toast('Valeurs d’origine rétablies'); },
  checkOffline() { offlineReport(); },
  diagSpeech(d, el) {
    const out = $('#diag-out');
    if (!SpeechEngine.supported()) { out.textContent = 'Pas de reconnaissance vocale dans ce navigateur (webkitSpeechRecognition absent).\nMode : ' + (isStandalone() ? 'application installée' : 'navigateur') + ' · En ligne : ' + navigator.onLine; return; }
    const eng = new SpeechEngine('fr-FR', S.rules.pauseSec); eng.arm(); eng.start();
    el.disabled = true; let left = 10;
    const tick = setInterval(() => {
      left--; out.textContent = `Parle… ${left} s\n» ${eng.text() || '(rien entendu pour l’instant)'}`;
      if (left <= 0 || eng.error) {
        clearInterval(tick); eng.stop().then((r) => {
          el.disabled = false;
          out.textContent = `Mots reconnus : ${r.tokens.length}\nTexte : ${r.text || '(rien)'}\nErreur : ${r.error ? (SPEECH_ERRORS[r.error] || r.error) : 'aucune'}\nMode : ${isStandalone() ? 'application installée' : 'navigateur'} · En ligne : ${navigator.onLine}\nJournal :\n${r.events.join('\n')}`;
        });
      }
    }, 1000);
    out.textContent = 'Parle… 10 s';
  },
};

$app.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]'); if (!el) return;
  const a = acts[el.dataset.act]; if (!a) return;
  if (!['stop'].includes(el.dataset.act)) { unlockSfx(); sfx.tap(); }
  a({ ...el.dataset }, el);
});
$app.addEventListener('input', (ev) => {
  if (ev.target.id === 'poem-raw') {
    const info = store.poemInfo({ id: 'x', raw: ev.target.value }); const s = $('#poem-stats');
    if (s) s.textContent = `${info.parsed.verses.length} vers · ${info.parsed.tokens.length} mots${info.author ? ' · auteur : ' + info.author : ''}`;
  }
});
$app.addEventListener('change', async (ev) => {
  if (ev.target.id !== 'file-in') return;
  let n = 0;
  for (const f of ev.target.files) {
    try {
      const text = (await f.text()).replace(/^﻿/, '').trim(); if (!text) continue;
      const parts = text.split(/\n\s*={3,}\s*\n/).map((s) => s.trim()).filter(Boolean);
      for (const t of parts) { S.poems.push({ id: store.newId(), raw: t }); n++; }
    } catch { /* fichier illisible */ }
  }
  store.save(); render(); toast(n ? n + ' poésie(s) importée(s) ✔' : 'Aucun texte importé');
});
$app.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.id === 'gate-in') acts.gateOk(); });

// ============================================================
//  Démarrage
// ============================================================
async function boot() {
  if (location.protocol !== 'https:' && location.protocol !== 'http:') {
    ui.screen = 'fatal'; showFatal('Cette application doit être ouverte depuis son adresse web (pas depuis un fichier). Consulte le fichier LISEZMOI pour la mettre en ligne en 2 minutes.', false); return;
  }
  S = store.load();
  try { navigator.storage?.persist?.(); } catch { /* facultatif */ }
  if ('serviceWorker' in navigator) { try { await navigator.serviceWorker.register('sw.js'); } catch (e) { console.warn('SW', e); } }
  ui.screen = 'install'; $app.innerHTML = '<div class="center"><div class="owl">🦉</div></div>';
  const st = await ensureInstalled();
  if (st === 'wait' || st === 'reload') return;
  if (st === 'nomanifest' || st === 'offline' || st === 'http') { showFatal('Je n’arrive pas à charger l’application. Connecte l’iPad au Wi-Fi pour la première installation, puis réessaie.'); return; }
  startWorker();
  ui.screen = 'profiles'; render();
  if (ENGINE === 'speech' && isStandalone()) toast('Attention : iPadOS bloque souvent la reconnaissance vocale dans l’app de l’écran d’accueil. Ouvre plutôt l’adresse dans Safari.', 9000);
}
window.addEventListener('pagehide', () => { if (rec) rec.release(); });
window.__jr = { ui };
boot();
