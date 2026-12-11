/**
 * Question bank (10 Dec): questions are written and proven in the background as soon as a lecture is read, so the
 * recommended count is a promise the system keeps instead of a 2-minute race at Generate.
 *
 * - After the preview reads a lecture, fill() queues it: for each banked difficulty, rounds of the normal pipeline
 *   (same agents, same quality gate, same key proof; nothing is skipped) run with a long budget until the bank holds
 *   min(recommended, cap) questions or two rounds in a row add nothing.
 * - take() serves a teacher's request from the bank (questions are consumed: a second quiz on the same lecture gets
 *   new ones); the controller writes only the remainder live, steering it away from points already served.
 * - One fill runs at a time, and a fill waits while a teacher's live generation is running, so a waiting teacher
 *   always has the keys first.
 * - Stored as JSON per lecture next to the lecture-model cache. BANK=off disables it.
 *
 * Caps (free-tier tokens): BANK_TARGETS, default "hard:10,balanced:15" (Hard is filled first whatever the order). Easy and Medium are written live (they pass
 * the checks quickly), unless listed here.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'storage', 'question_bank');
const VERSION = 'bank-v1';
// Opt-in: the bank spends ~100-300K tokens per lecture in the background, which a server on a few free keys cannot
// afford (11 Dec: 14 lectures used every key's daily quota by 08:00). On with BANK=on, or when BANK_TARGETS is set
// (the experiment harness); BANK=off always wins.
const enabled = () => process.env.BANK !== 'off' && (process.env.BANK === 'on' || Boolean(process.env.BANK_TARGETS));
const targets = () => Object.fromEntries(String(process.env.BANK_TARGETS || 'hard:10,balanced:15').split(',')
  .map(x => x.split(':')).filter(x => x.length === 2).map(([k, v]) => [k.trim().toLowerCase(), Math.max(0, parseInt(v, 10) || 0)]));
const FILL_BUDGET_MS = () => parseInt(process.env.BANK_FILL_BUDGET_MS, 10) || 600000;

let live = 0;            // teacher generations running now
const queue = [];        // lecture ids waiting to be filled
let running = null;      // id being filled
const filling = new Map(); // id -> promise of the current fill

const file = (id) => path.join(DIR, `${String(id).replace(/[^a-f0-9]/gi, '').slice(0, 64)}.json`);
function load(id) {
  try { const b = JSON.parse(fs.readFileSync(file(id), 'utf8')); if (b.version === VERSION) return b; } catch (_) {}
  return { version: VERSION, id, items: {}, served: 0, rounds: [] };
}
function save(b) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(file(b.id), JSON.stringify(b)); } catch (e) { console.warn('[QuestionBank] save failed:', e.message); }
}
const key = (d) => String(d || 'balanced').toLowerCase();
const unitOf = (q) => (q && q.lectureSource && q.lectureSource.unitId) || null;
const stemKey = (q) => String((q && (q.question || q.stem || q.text)) || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 160);

/** What the bank holds now, per difficulty. */
function status(id) {
  const b = load(id);
  return { counts: Object.fromEntries(Object.entries(b.items).map(([k, v]) => [k, v.length])), filling: running === id || queue.includes(id), rounds: b.rounds.slice(-6) };
}

/** Bank target per difficulty for this lecture: the recommendation, capped for free-tier cost. */
function targetFor(lm, d) {
  const cap = targets()[d];
  if (!cap) return 0;
  const rec = lm && lm.capacity && lm.capacity.recommended ? lm.capacity.recommended[d] : 0;
  return Math.max(0, Math.min(cap, Number(rec) || 0));
}

/**
 * Queues a background fill. deps.generate(count, difficulty, { avoidUnits, budgetMs }) runs the normal pipeline
 * and returns the delivered questions.
 */
function fill(lm, deps) {
  if (!enabled() || !lm || !lm.ok || !lm.id || !Array.isArray(lm.units) || !lm.units.length) return;
  if (running === lm.id || queue.includes(lm.id)) return;
  queue.push(lm.id);
  filling.set(lm.id, { lm, deps });
  pump();
}

async function pump() {
  if (running || !queue.length) return;
  running = queue.shift();
  const { lm, deps } = filling.get(running) || {};
  try { await fillOne(lm, deps); } catch (e) { console.warn('[QuestionBank] fill failed:', e.message); }
  filling.delete(running);
  running = null;
  setImmediate(pump);
}

const waitForTeachers = async () => { while (live > 0) await new Promise(r => setTimeout(r, 3000)); };

async function fillOne(lm, deps) {
  // Hard first: it is the scarce level (one reasoning model, ~8K tokens/min); Easy and Medium are written live in
  // seconds. Filling Balanced first spent the shared keys before any Hard was banked (11 Dec run).
  const order = Object.keys(targets()).sort((a, b) => (b === 'hard') - (a === 'hard'));
  for (const d of order) {
    const target = targetFor(lm, d);
    let idle = 0;
    for (let round = 0; round < 6 && idle < 2; round++) {
      const b = load(lm.id);
      // Questions banked at another level before 10 Dec do not count towards this one.
      if (d !== 'balanced' && b.items[d]) { const n0 = b.items[d].length; b.items[d] = b.items[d].filter(q => String(q.difficulty || '').toLowerCase() === d.toLowerCase()); if (b.items[d].length !== n0) save(b); }
      const have = (b.items[d] || []).length;
      if (have >= target) break;
      await waitForTeachers();
      const t0 = Date.now();
      const avoidUnits = [...new Set((b.items[d] || []).map(unitOf).filter(Boolean))];
      let got = [];
      try { got = (await deps.generate(target - have, d, { avoidUnits, budgetMs: FILL_BUDGET_MS() })) || []; } catch (e) { console.warn(`[QuestionBank] ${lm.id.slice(0, 10)} ${d} round ${round + 1}: ${e.message}`); }
      const fresh = load(lm.id);
      const list = fresh.items[d] || (fresh.items[d] = []);
      const seen = new Set(list.map(stemKey));
      let added = 0, moved = 0;
      // A single-difficulty bucket keeps only questions that are still that difficulty after checking. The gate's
      // replacement pass relabels a one-step "Hard" question Medium and keeps it; on 10 Dec such questions were banked
      // as Hard and served as Hard (31 of 72 "Hard" questions were Hard). They go to the Balanced bucket instead.
      const want = d === 'balanced' ? null : d.toLowerCase();
      const other = fresh.items.balanced || (fresh.items.balanced = []);
      const seenOther = new Set(other.map(stemKey));
      for (const q of (Array.isArray(got) ? got : [])) {
        const k = stemKey(q);
        if (!k || seen.has(k)) continue;
        if (want && String(q.difficulty || '').toLowerCase() !== want) {
          if (!seenOther.has(k) && targets().balanced) { seenOther.add(k); other.push({ ...q, bankedAt: new Date().toISOString() }); moved++; }
          continue;
        }
        seen.add(k); list.push({ ...q, bankedAt: new Date().toISOString() }); added++;
      }
      if (moved) console.log(`[QuestionBank] ${lm.id.slice(0, 10)} ${d}: ${moved} question(s) relabelled below ${d} after checking moved to balanced`);
      fresh.rounds.push({ d, round: round + 1, asked: target - have, added, ms: Date.now() - t0, at: new Date().toISOString() });
      save(fresh);
      console.log(`[QuestionBank] ${lm.id.slice(0, 10)} ${d}: round ${round + 1} added ${added} (now ${list.length}/${target}) in ${Math.round((Date.now() - t0) / 1000)} s`);
      idle = added ? 0 : idle + 1;
    }
  }
}

/**
 * Takes up to `count` questions of difficulty `d` for a teacher. If a fill of this lecture is running, waits up to
 * waitMs for it to reach the count. Questions on unticked topics are left in the bank.
 */
async function take(lm, d, count, { excludeTopics = [], waitMs = 0 } = {}) {
  if (!enabled() || !lm || !lm.id) return [];
  d = key(d);
  const topicOf = new Map((lm.units || []).map(u => [u.id, u.topic]));
  const ex = new Set((excludeTopics || []).map(String));
  const level = d === 'balanced' ? null : d;
  const ok = (q) => (!level || String(q.difficulty || '').toLowerCase() === level) && (!ex.size || !ex.has(String(topicOf.get(unitOf(q)) || '')));
  const until = Date.now() + waitMs;
  while (Date.now() < until && (running === lm.id || queue.includes(lm.id)) && (load(lm.id).items[d] || []).filter(ok).length < count) {
    await new Promise(r => setTimeout(r, 3000));
  }
  const b = load(lm.id);
  const list = b.items[d] || [];
  const out = []; const keep = [];
  for (const q of list) (out.length < count && ok(q) ? out : keep).push(q);
  if (!out.length) return [];
  b.items[d] = keep; b.served += out.length; save(b);
  return out.map(q => ({ ...q, fromBank: true }));
}

const beginLive = () => { live++; };
const endLive = () => { live = Math.max(0, live - 1); };

module.exports = { fill, take, status, targetFor, beginLive, endLive, enabled, _internal: { load, save, file, targets } };
