/**
 * Semantic embeddings (meaning, not shared words) for linking speech to slides and for duplicate checks.
 *
 * Word overlap misses a teacher who explains a slide in their own words, and a code-mixed class whose speech was
 * translated to English (the translation rarely reuses the slide's wording). Multilingual embeddings compare meaning.
 *
 * - Model: Gemini gemini-embedding-001 (free tier, multilingual), 768 dimensions. EMBEDDING_MODEL overrides.
 * - Free tier allows ~100 texts and ~30,000 tokens a minute, so callers send at most MAX_TEXTS_PER_CALL texts in ONE request and
 *   group small pieces first. Nothing waits for the next minute: on any failure (quota, network, timeout) the
 *   result is null and the caller keeps its word-overlap method, so the pipeline never stalls or breaks.
 * - Vectors are cached in memory by text hash (repeat lectures and repeat questions cost nothing).
 * - SEMANTIC_LINKAGE=off disables all of it.
 */
const crypto = require('crypto');

const MODEL = process.env.EMBEDDING_MODEL || 'gemini-embedding-001';
const DIM = parseInt(process.env.EMBEDDING_DIM, 10) || 768;
const MAX_TEXTS_PER_CALL = parseInt(process.env.EMBEDDING_TEXTS_PER_CALL, 10) || 80;
const MAX_CHARS = 6000;
// Free tier also caps tokens (30,000 a minute). One request stays under ~20,000 tokens (~80,000 characters):
// each text is cut to an equal share of that budget (its opening part).
const CHAR_BUDGET = parseInt(process.env.EMBEDDING_CHAR_BUDGET, 10) || 80000;
const PER_TEXT_CHARS = parseInt(process.env.EMBEDDING_TEXT_CHARS, 10) || 2000;
const TIMEOUT_MS = parseInt(process.env.EMBEDDING_TIMEOUT_MS, 10) || 20000;
const cache = new Map(); // hash -> Float32Array
let blockedUntil = 0; // after a quota error, skip calls for a minute

const hash = (t) => crypto.createHash('sha1').update(`${MODEL}|${DIM}|${t}`).digest('hex');

function enabled() {
  return process.env.SEMANTIC_LINKAGE !== 'off' && require('./geminiKeys').hasKey() && Date.now() >= blockedUntil;
}

function cosine(a, b) {
  if (!a || !b) return null;
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : null;
}

function getCached(text) {
  return cache.get(hash(String(text || '').slice(0, MAX_CHARS))) || null;
}

// 10 Dec: vectors are also kept on disk (one line per text), so a lecture read again, a restart or a second quiz
// never pays for the same text twice. EMBEDDING_DISK_CACHE=off keeps them in memory only.
const fs = require('fs');
const path = require('path');
const DISK = path.join(__dirname, '..', '..', 'storage', 'embedding_cache', `${MODEL}-${DIM}.jsonl`.replace(/[^\w.-]/g, '_'));
let diskLoaded = false;
function loadDisk() {
  if (diskLoaded || process.env.EMBEDDING_DISK_CACHE === 'off') return;
  diskLoaded = true;
  try {
    for (const line of fs.readFileSync(DISK, 'utf8').split('\n')) {
      if (!line) continue;
      try { const { h, v } = JSON.parse(line); const b = Buffer.from(v, 'base64'); cache.set(h, new Float32Array(b.buffer, b.byteOffset, b.length / 4)); } catch (_) {}
    }
  } catch (_) { /* no cache yet */ }
}
function saveDisk(entries) {
  if (process.env.EMBEDDING_DISK_CACHE === 'off' || !entries.length) return;
  try {
    fs.mkdirSync(path.dirname(DISK), { recursive: true });
    fs.appendFileSync(DISK, entries.map(([h, v]) => JSON.stringify({ h, v: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') })).join('\n') + '\n');
  } catch (_) { /* the disk cache is an optimisation */ }
}

// Free tier: ~30,000 tokens a minute per key. Requests are paced so a burst (linkage + teaching points + duplicate
// checks of several quizzes) waits a few seconds instead of failing.
// Each text counts as one request against the per-minute limit (about 100 a minute per key), so texts are paced too.
const sent = []; // [time, chars, texts]
const TEXTS_PER_MINUTE = parseInt(process.env.EMBEDDING_TEXTS_PER_MINUTE, 10) || 90;
async function pace(chars, texts = 1) {
  const keys = Math.max(1, require('./geminiKeys').count());
  const perMinute = CHAR_BUDGET * keys;
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0][0] > 60000) sent.shift();
    const used = sent.reduce((s, x) => s + x[1], 0);
    const usedTexts = sent.reduce((s, x) => s + x[2], 0);
    if ((used + chars <= perMinute && usedTexts + texts <= TEXTS_PER_MINUTE * keys) || !sent.length) { sent.push([now, chars, texts]); return; }
    await new Promise(r => setTimeout(r, Math.min(15000, 60000 - (now - sent[0][0]) + 250)));
  }
}

/** One request of at most MAX_TEXTS_PER_CALL texts; retried on busy/network errors with a growing wait. */
async function requestBatch(batch, opts) {
  const { GoogleGenerativeAI } = require('@google/generative-ai');
  let lastErr = null;
  const tries = parseInt(process.env.EMBEDDING_TRIES, 10) || 4;
  for (let attempt = 0; attempt < tries; attempt++) {
    await pace(batch.reduce((s, t) => s + t.length, 0), batch.length);
    try {
      // Gemini key pool: a quota hit on one key moves to the next.
      const res = await require('./geminiKeys').withKey((apiKey) => {
        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: MODEL });
        const call = model.batchEmbedContents({
          requests: batch.map(t => ({ content: { role: 'user', parts: [{ text: t }] }, taskType: opts.taskType || 'SEMANTIC_SIMILARITY', outputDimensionality: DIM }))
        });
        return Promise.race([call, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS))]);
      });
      const embs = (res && res.embeddings) || [];
      if (embs.length !== batch.length) throw new Error(`got ${embs.length} of ${batch.length} vectors`);
      return embs.map(e => Float32Array.from(e.values));
    } catch (e) {
      lastErr = e;
      const msg = String(e.message || e);
      if (/API key|PERMISSION_DENIED|400 Bad Request|INVALID_ARGUMENT/i.test(msg)) break; // not transient
      const hinted = Number((msg.match(/retry in ([\d.]+)s/i) || [])[1]);
      const wait = Number.isFinite(hinted) && hinted <= 40 ? hinted * 1000 + 500 : [2000, 6000, 15000, 30000][attempt] || 30000;
      if (attempt < tries - 1) await new Promise(r => setTimeout(r, wait));
    }
  }
  throw lastErr || new Error('embedding failed');
}

/**
 * Embeds texts (any number: split into requests of MAX_TEXTS_PER_CALL, paced for the free tier, retried when the
 * service is busy). Returns vectors in the same order, or null when the service stays unavailable after retries.
 * @param {string[]} texts
 * @param {{taskType?: string, label?: string}} opts
 */
async function embedMany(texts, opts = {}) {
  const list = (texts || []).map(t => String(t || '').slice(0, PER_TEXT_CHARS));
  if (!list.length) return [];
  if (process.env.SEMANTIC_LINKAGE === 'off' || !require('./geminiKeys').hasKey()) return null;
  loadDisk();
  const missing = [...new Set(list.filter(t => t.trim() && !cache.has(hash(t))))];
  for (let i = 0; i < missing.length; i += MAX_TEXTS_PER_CALL) {
    const batch = missing.slice(i, i + MAX_TEXTS_PER_CALL);
    try {
      const vecs = await requestBatch(batch, opts);
      const entries = batch.map((t, j) => [hash(t), vecs[j]]);
      entries.forEach(([h, v]) => cache.set(h, v));
      saveDisk(entries);
    } catch (e) {
      const msg = String(e.message || e).replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
      console.warn(`[Semantic] ${opts.label || 'embed'} unavailable after retries (${msg.slice(0, 200)}); using word overlap.`);
      return null;
    }
  }
  if (cache.size > 200000) cache.delete(cache.keys().next().value);
  return list.map(t => (t.trim() ? cache.get(hash(t)) : null) || null);
}

/** Splits `items` into at most `maxGroups` runs of consecutive items (to fit one embedding request). */
function groupConsecutive(items, maxGroups) {
  if (items.length <= maxGroups) return items.map(x => [x]);
  const size = Math.ceil(items.length / Math.max(1, maxGroups));
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function zScores(arr) {
  const n = arr.length || 1;
  const mu = arr.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(arr.reduce((s, x) => s + (x - mu) ** 2, 0) / n) || 1;
  return arr.map(x => (x - mu) / sd);
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
}

module.exports = { embedMany, getCached, cosine, groupConsecutive, zScores, quantile, enabled, MAX_TEXTS_PER_CALL, MODEL };
