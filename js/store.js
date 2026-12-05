// Données locales (profils, poésies, résultats, réglages) : tout reste sur l'iPad.
import { DEFAULT_RULES, parsePoem } from './scoring.js';

const KEY = 'jr.v1';

export const AVATARS = [
  ['🦊', '#ffb27a'], ['🐼', '#c9d3df'], ['🐯', '#ffd166'], ['🦁', '#ffc58a'], ['🐸', '#9be08b'],
  ['🐵', '#e0b48c'], ['🐰', '#ffb3c7'], ['🐨', '#cfd8e3'], ['🦄', '#d9b3ff'], ['🐧', '#8fd0f5'],
  ['🐙', '#ff9fc0'], ['🦋', '#9cc8ff'], ['🐢', '#8fdcb0'], ['🐬', '#7fd3ee'],
];

const SAMPLE_POEMS = [
  `Chanson d'automne
Auteur : Paul Verlaine

Les sanglots longs
Des violons
De l'automne
Blessent mon cœur
D'une langueur
Monotone.

Tout suffocant
Et blême, quand
Sonne l'heure,
Je me souviens
Des jours anciens
Et je pleure ;

Et je m'en vais
Au vent mauvais
Qui m'emporte
Deçà, delà,
Pareil à la
Feuille morte.`,
  `Le Dormeur du val
Auteur : Arthur Rimbaud

C'est un trou de verdure où chante une rivière
Accrochant follement aux herbes des haillons
D'argent ; où le soleil, de la montagne fière,
Luit : c'est un petit val qui mousse de rayons.

Un soldat jeune, bouche ouverte, tête nue,
Et la nuque baignant dans le frais cresson bleu,
Dort ; il est étendu dans l'herbe, sous la nue,
Pâle dans son lit vert où la lumière pleut.

Les pieds dans les glaïeuls, il dort. Souriant comme
Sourirait un enfant malade, il fait un somme :
Nature, berce-le chaudement : il a froid.

Les parfums ne font pas frissonner sa narine ;
Il dort dans le soleil, la main sur sa poitrine
Tranquille. Il a deux trous rouges au côté droit.`,
];

let uid = 0;
export const newId = () => Date.now().toString(36) + (uid++).toString(36) + Math.random().toString(36).slice(2, 5);

function defaults() {
  return {
    profiles: AVATARS.map((a, i) => ({ id: 'p' + (i + 1), name: 'Élève ' + (i + 1), avatar: a[0], color: a[1] })),
    poems: SAMPLE_POEMS.map((raw) => ({ id: newId(), raw })),
    history: [],
    rules: { ...DEFAULT_RULES },
    lastProfile: null,
  };
}

let data;
export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    data = raw ? JSON.parse(raw) : defaults();
  } catch { data = defaults(); }
  data.rules = { ...DEFAULT_RULES, ...(data.rules || {}) };
  data.history = data.history || [];
  return data;
}
export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(data)); return true; }
  catch (e) { console.warn('Sauvegarde impossible', e); return false; }
}
export const get = () => data;

export function poemInfo(p) {
  const parsed = parsePoem(p.raw);
  return { id: p.id, title: parsed.title || 'Sans titre', author: parsed.author, parsed };
}

export function addResult(entry) { data.history.push(entry); save(); }

export function bestScore(profileId, poemId) {
  let best = null;
  for (const h of data.history) if (h.profileId === profileId && h.poemId === poemId) if (best === null || h.score > best) best = h.score;
  return best;
}
export function attempts(profileId, poemId) {
  return data.history.filter((h) => h.profileId === profileId && h.poemId === poemId).length;
}
export function bravoCount(profileId) {
  const s = new Set();
  for (const h of data.history) if (h.profileId === profileId && h.bravo) s.add(h.poemId);
  return s.size;
}
