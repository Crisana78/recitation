// Moteur « reconnaissance vocale d'iPadOS / Safari » (Web Speech API).
// Mêmes sorties que Whisper : mots entendus + instants approximatifs + pauses.
import { tokenize } from './scoring.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export const ERRORS = {
  'not-allowed': 'iPadOS refuse la reconnaissance vocale ou le micro. Ouvre l’adresse dans Safari (pas depuis l’icône de l’écran d’accueil) et autorise le micro. Vérifie aussi Réglages > Général > Clavier > Activer la dictée.',
  'service-not-allowed': 'La reconnaissance vocale est désactivée. Active la dictée : Réglages > Général > Clavier > Activer la dictée, et Siri.',
  'network': 'Safari n’a pas pu joindre le service de reconnaissance (Internet nécessaire pour cette langue sur cet iPad).',
  'language-not-supported': 'La langue française n’est pas disponible pour la dictée sur cet iPad.',
  'audio-capture': 'Je ne trouve pas de micro.',
};
const FATAL = new Set(['not-allowed', 'service-not-allowed', 'network', 'language-not-supported', 'audio-capture']);

export class SpeechEngine {
  static supported() { return !!SR; }

  constructor(lang = 'fr-FR', pauseSec = 2) {
    this.lang = lang; this.pauseSec = pauseSec;
    this.running = false; this.rec = null; this.error = null; this.t0 = 0;
    this.base = { words: [], times: [] }; this.cur = { words: [], times: [] };
    this.events = [];
    this.onUpdate = null;
  }
  log(s) { this.events.push((((performance.now() - this._log0) / 1000).toFixed(1)) + ' s : ' + s); }

  // À appeler directement dans le geste de l'enfant (obligation d'iPadOS)
  arm() {
    this._log0 = performance.now();
    this.running = true; this.error = null; this.t0 = performance.now();
    this._spawn();
  }
  // Appelé quand le décompte se termine : on repart de zéro
  start() {
    this.base = { words: [], times: [] }; this.cur = { words: [], times: [] };
    this.t0 = performance.now();
  }
  _spawn() {
    if (!this.running) return;
    const r = new SR();
    r.lang = this.lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
    r.onstart = () => this.log('écoute démarrée');
    r.onresult = (ev) => {
      let text = '';
      for (let i = 0; i < ev.results.length; i++) text += ' ' + ev.results[i][0].transcript;
      const words = text.trim().split(/\s+/).filter(Boolean);
      const now = (performance.now() - this.t0) / 1000;
      const c = this.cur;
      if (words.length < c.words.length) { c.words.length = words.length; c.times.length = words.length; }
      for (let i = 0; i < words.length; i++) { if (i >= c.words.length) { c.words.push(words[i]); c.times.push(now); } else c.words[i] = words[i]; }
      if (this.onUpdate) this.onUpdate(this.text());
    };
    r.onerror = (e) => {
      this.log('erreur : ' + e.error);
      if (FATAL.has(e.error)) { this.error = e.error; this.running = false; }
    };
    r.onend = () => {
      this.log('écoute terminée');
      this.base.words.push(...this.cur.words); this.base.times.push(...this.cur.times);
      this.cur = { words: [], times: [] };
      if (this.running) setTimeout(() => this._spawn(), 150);   // iPadOS coupe après un silence : on relance
      else if (this._resolveStop) this._resolveStop();
    };
    this.rec = r;
    try { r.start(); } catch (e) { this.log('start impossible : ' + e.message); this.error = this.error || 'not-allowed'; this.running = false; }
  }
  text() { return this.base.words.concat(this.cur.words).join(' '); }
  level() { return 0.45 + 0.4 * Math.sin(performance.now() / 180); }

  stop() {
    return new Promise((resolve) => {
      const done = () => resolve(this._result());
      this.running = false;
      this._resolveStop = done;
      try { this.rec && this.rec.stop(); } catch { /* */ }
      setTimeout(done, 1800);      // filet de sécurité : certaines versions n'envoient pas « end »
    });
  }
  release() { this.running = false; try { this.rec && this.rec.abort(); } catch { /* */ } }

  _result() {
    const words = this.base.words.concat(this.cur.words);
    const times = this.base.times.concat(this.cur.times);
    const tokens = [], tt = [];
    words.forEach((w, i) => { for (const t of tokenize(w)) { tokens.push(t); tt.push([times[i], times[i]]); } });
    // Pauses : écart entre deux arrivées de mots. La reconnaissance livre les mots par paquets, avec
    // un retard : on ajoute 1 s de tolérance pour ne pas accuser l'enfant d'une lenteur du moteur.
    const pauses = [];
    const uniq = [...new Set(times)].sort((a, b) => a - b);
    for (let i = 1; i < uniq.length; i++) {
      const gap = uniq[i] - uniq[i - 1];
      if (gap >= this.pauseSec + 1) pauses.push({ start: uniq[i - 1], end: uniq[i], dur: gap - 0.6 });
    }
    return { tokens, times: tt, pauses, text: words.join(' '), error: this.error, events: this.events };
  }
}
