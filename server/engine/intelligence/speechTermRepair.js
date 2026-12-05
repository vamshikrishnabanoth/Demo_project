'use strict';
/**
 * speechTermRepair.js — fix speech-recognition slips in technical terms before the lecture is read.
 *
 * Whisper gets no vocabulary hint, so a term it does not know becomes ordinary words that sound alike:
 * "claim edge" → "climb edge" (S04), "head" → "headphone" (D01), "autoregressive decoding" → "aggressive decoding"
 * (live, 29 Nov: a question was written about "aggressive decoding"). The writer was told to spell terms correctly
 * (ISSUES #5), but the lecture model, its quotes and the proof step all read the slipped text, so slips kept
 * reaching questions (ISSUES J, P, Z).
 *
 * A model proposes repairs; code decides. A repair is applied only when
 *   1. the heard phrase occurs in the transcript as whole words,
 *   2. the two phrases sound alike (consonant skeleton, code below), and
 *   3. the meant term is supported: it occurs in the teacher's material, elsewhere in the speech, or the model is
 *      sure and the heard phrase is not itself in the material.
 * Numbers and code are never changed. Every repair is reported to the teacher. SPEECH_TERM_REPAIR=off disables it.
 */

const crypto = require('crypto');

const WINDOW_CHARS = 12000;
const MAX_REPAIRS = 40;

const SYSTEM = 'You correct speech-recognition errors in lecture transcripts. You only report technical terms that the ' +
  'recogniser clearly misheard as ordinary words that sound alike. You never rephrase, never fix grammar, and never ' +
  'change a word that makes sense where it stands. Return JSON only.';

function prompt(window, ctx) {
  return `${ctx}

Transcript excerpt (automatic speech recognition, may contain misheard technical terms):
"""
${window}
"""

List technical terms of this lecture's subject that the recogniser misheard as similar-sounding words, for example
"climb edge" heard for "claim edge" in a lecture on deadlocks, or "aggressive decoding" for "autoregressive decoding"
in a lecture on language models. Rules:
- "heard" must be copied exactly from the excerpt (1 to 5 words).
- "meant" is the term the teacher actually said; it must sound like "heard".
- Only report an error when the heard words make no sense in context and the meant term clearly does.
- Do not report names, numbers, code, filler words, grammar, or spelling variants (colour/color).
- "sure": true only if you are certain.
Return {"repairs":[{"heard":"...","meant":"...","sure":true,"why":"short reason"}]} (empty list if none).`;
}

// ── Sound-alike test (code, not a model) ───────────────────────────────────────────────────────────────────────
// Consonant skeleton: similar-sounding letters merged, vowels dropped, repeats collapsed.
function skeleton(phrase) {
  let s = String(phrase || '').toLowerCase().replace(/[^a-z ]/g, ' ');
  s = s.replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/qu/g, 'kw').replace(/x/g, 'ks').replace(/wh/g, 'w')
       .replace(/th/g, 't').replace(/sh|ch/g, 's').replace(/gh/g, '');
  s = s.replace(/[cq]/g, 'k').replace(/z/g, 's').replace(/v/g, 'f').replace(/[dt]/g, 't').replace(/[bp]/g, 'p')
       .replace(/[gj]/g, 'k').replace(/\bh/g, 'H').replace(/[aeiouyhw ]/g, '');
  return s.toLowerCase().replace(/(.)\1+/g, '$1');
}

function lev(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

/** True when two phrases sound alike: close skeletons, or one skeleton is a large part of the other's start or end. */
function soundsAlike(heard, meant) {
  const a = skeleton(heard), b = skeleton(meant);
  if (!a || !b || a === b && String(heard).toLowerCase() === String(meant).toLowerCase()) return false;
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length >= 2 && s.length / l.length >= 0.4 && (l.startsWith(s) || l.endsWith(s))) return true;
  return lev(a, b) / Math.max(a.length, b.length) <= 0.34;
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (phrase) => new RegExp(`(?<![A-Za-z0-9_])${esc(phrase).replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_])`, 'gi');
const count = (text, phrase) => (String(text || '').match(wordRe(phrase)) || []).length;
const looksLikeCode = (s) => /[(){}\[\];=<>_.\/\\]|\d/.test(s);

/** Keep the case pattern of the heard text: "Climb edge" → "Claim edge", "CLIMB" → "CLAIM". */
function matchCase(found, meant) {
  if (found === found.toUpperCase() && /[A-Z]/.test(found)) return meant.toUpperCase();
  if (/^[A-Z]/.test(found)) return meant.charAt(0).toUpperCase() + meant.slice(1);
  return meant;
}

function applyAll(text, repairs) {
  let out = String(text || '');
  for (const r of repairs) out = out.replace(wordRe(r.heard), (m) => matchCase(m, r.meant));
  return out;
}

/**
 * Decide which proposed repairs to apply (pure; tested in D55).
 * @returns {{accepted: object[], refused: object[]}}
 */
function decide(proposals, { speech, material }) {
  const accepted = [], refused = [];
  const seen = new Set();
  for (const p of proposals || []) {
    const heard = String(p && p.heard || '').trim().replace(/\s+/g, ' ');
    const meant = String(p && p.meant || '').trim().replace(/\s+/g, ' ');
    const key = heard.toLowerCase();
    const refuse = (why) => refused.push({ heard, meant, why });
    if (!heard || !meant || seen.has(key)) continue;
    if (heard.split(' ').length > 5 || meant.split(' ').length > 6) { refuse('too long'); continue; }
    if (heard.toLowerCase() === meant.toLowerCase()) { refuse('no change'); continue; }
    if (looksLikeCode(heard) || looksLikeCode(meant)) { refuse('numbers or code'); continue; }
    const n = count(speech, heard);
    if (!n) { refuse('not in the transcript'); continue; }
    if (!soundsAlike(heard, meant)) { refuse('does not sound alike'); continue; }
    const inMaterial = count(material, meant) > 0;
    const elsewhere = count(speech, meant) > 0;
    const heardInMaterial = count(material, heard) > 0;
    if (heardInMaterial) { refuse('the material itself uses the heard words'); continue; }
    if (!(inMaterial || elsewhere || p.sure === true)) { refuse('unsupported'); continue; }
    seen.add(key);
    accepted.push({ heard, meant, count: n, support: inMaterial ? 'material' : elsewhere ? 'speech' : 'model' });
    if (accepted.length >= MAX_REPAIRS) break;
  }
  // Longer phrases first, so "climb edge" is replaced before a lone "climb".
  accepted.sort((a, b) => b.heard.length - a.heard.length);
  return { accepted, refused };
}

const cache = new Map();

/**
 * Repair the speech before reading. Returns the same shape with text/segments corrected and `repairs` listed.
 * Never throws: on any failure the input is returned unchanged.
 */
async function repairSpeech({ text = '', segments = [], documents = [], title = '' }, deps = {}) {
  const none = { text, segments, repairs: [], refused: [] };
  if (process.env.SPEECH_TERM_REPAIR === 'off') return none;
  // Only timed speech is speech: untimed text is read as material (notes, documents) and is never changed.
  const timed = Array.isArray(segments) && segments.some(s => s && isFinite(Number(s.start)) && String(s.text || '').trim());
  if (!timed) return none;
  const speech = segments.map(s => s.text || '').join(' ');
  if (speech.trim().length < 200) return none;
  const material = (documents || []).map(d => (typeof d === 'string' ? d : (d && (d.text || d.content)) || '')).join('\n');

  const id = crypto.createHash('sha1').update(speech).update('\0').update(material).update('repair:v1').digest('hex');
  let proposals = cache.get(id);
  if (!proposals && deps.readCache) { const hit = deps.readCache(`repair-${id}`); if (hit && Array.isArray(hit.proposals)) proposals = hit.proposals; }
  if (!proposals) {
    const callJson = deps.callJson || require('./lectureModel')._internal.callJson;
    const windows = [];
    for (let i = 0; i < speech.length; i += WINDOW_CHARS) windows.push(speech.slice(i, i + WINDOW_CHARS + 200));
    const ctx = `${title ? `Lecture: "${title}". ` : ''}${material ? `The teacher's material mentions: ${topTerms(material).join(', ')}.` : ''}`;
    const out = await Promise.all(windows.map(w => callJson({ systemPrompt: SYSTEM, prompt: prompt(w, ctx), maxTokens: 2000, operation: 'SPEECH_TERM_REPAIR' })
      .then(r => (r && r.data && Array.isArray(r.data.repairs) ? r.data.repairs : []))
      .catch(e => { console.warn(`[SpeechRepair] window skipped: ${String(e.message).slice(0, 120)}`); return []; })));
    proposals = out.flat();
    if (deps.writeCache) deps.writeCache(`repair-${id}`, { version: deps.version, proposals });
  }
  cache.set(id, proposals);
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  const { accepted, refused } = decide(proposals, { speech, material });
  if (!accepted.length) return { ...none, refused };
  console.log(`[SpeechRepair] ${accepted.length} repair(s): ${accepted.map(r => `"${r.heard}"→"${r.meant}" ×${r.count}`).join('; ')}${refused.length ? `; ${refused.length} refused` : ''}`);
  return {
    text: applyAll(text, accepted),
    segments: segments.map(s => ({ ...s, text: applyAll(s.text, accepted) })),
    repairs: accepted,
    refused
  };
}

/** A few distinctive words of the material, to tell the model what the lecture is about. */
function topTerms(material, n = 40) {
  const freq = new Map();
  for (const w of String(material).match(/\b[A-Za-z][A-Za-z-]{3,}\b/g) || []) {
    const k = w.toLowerCase();
    freq.set(k, (freq.get(k) || 0) + 1);
  }
  return [...freq.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}

/** One sentence for the teacher. */
function describeRepairs(repairs) {
  if (!repairs || !repairs.length) return '';
  const shown = repairs.slice(0, 5).map(r => `"${r.heard}" → "${r.meant}"`).join(', ');
  return `Corrected likely speech-recognition errors in the recording: ${shown}${repairs.length > 5 ? ` and ${repairs.length - 5} more` : ''}.`;
}

module.exports = { repairSpeech, decide, soundsAlike, skeleton, applyAll, describeRepairs };
