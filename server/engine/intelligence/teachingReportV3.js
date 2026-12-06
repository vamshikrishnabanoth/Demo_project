'use strict';
/**
 * server/engine/intelligence/teachingReportV3.js — teaching report v3 (final calculation, 5 Dec 2026).
 *
 * The report judges only what the lecture itself shows; every mark carries its reason and quoted evidence. Student
 * quiz results never enter it.
 *
 * Changes from v2 (teachingScoreV2.js):
 *  - Accuracy is no longer points. v2 deducted 5 of 15 per wrong statement, so planted errors barely moved the total
 *    (83 → 72). v3 lists "statements to double-check" separately, uncapped, and shows a flag only when a model of a
 *    second family agrees (the answer-key proof's rule), so one model's mistake cannot accuse a teacher.
 *  - "Assessable content" is dropped: it measures quiz capacity, not teaching.
 *  - v2's "structure" mixed four signals; v3 splits it into checks for understanding (questions the teacher asked the
 *    class), structure (outline, recap, stressed points) and pace.
 *  - Coverage of the plan is new: when a syllabus unit or lesson plan is given, the share of planned topics taught,
 *    weighted by depth.
 *  - No single total by default: the report is a profile. `profileAverage` is computed for a caller that is configured
 *    to show one (TEACHING_SHOW_TOTAL=1), labelled as measured lecture features, not teaching effectiveness.
 * A component the input cannot show is left out, never scored zero.
 */

const v2 = require('./teachingScoreV2');

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const pct = (x) => Math.round(100 * x);
const DEPTH = { DEMONSTRATED: 1, EXPLAINED: 0.75, MENTIONED: 0.25 };
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [];
const STOP = new Set('a an the of and or to in on for with by is are was be as at from into its it this that these those how what why when which using use vs'.split(' '));
const content = (s) => words(s).filter(w => w.length > 2 && !STOP.has(w));

function fmtTime(sec) {
  if (!isFinite(sec)) return null;
  const s = Math.max(0, Math.round(sec)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function speechBlocks(lm) {
  return (lm.blocks || []).filter(b => b.source === 'SPEECH' && String(b.text || '').trim());
}

/** Sentences with the start time of the block they came from. */
function sentences(blocks) {
  const out = [];
  for (const b of blocks) {
    for (const s of String(b.text).split(/(?<=[.?!])\s+/)) if (s.trim()) out.push({ text: s.trim(), start: Number(b.start) });
  }
  return out;
}

// ── Coverage of the plan ─────────────────────────────────────────────────────────────────────────────────────────
/** A planned topic counts as taught by a unit when most of its content words appear in the unit's topic/subtopic/statement. */
function matchPlan(planTopics, units) {
  return planTopics.map(topic => {
    const want = [...new Set(content(topic))];
    let best = null, bestScore = 0;
    for (const u of units) {
      const have = new Set(content(`${u.topic || ''} ${u.subtopic || ''} ${u.statement || ''}`));
      const hit = want.length ? want.filter(w => have.has(w) || have.has(w.replace(/s$/, ''))).length / want.length : 0;
      const val = hit >= 0.6 ? (DEPTH[u.depth] ?? 0.5) : 0;
      if (val > bestScore || (val === bestScore && val > 0 && hit > (best ? best.hit : 0))) { bestScore = val; best = { unit: u, hit }; }
    }
    return { topic, value: bestScore, unit: best && bestScore > 0 ? best.unit : null };
  });
}

function coverage(lm, plan) {
  const topics = (plan || []).map(t => String(t || '').trim()).filter(Boolean);
  if (!topics.length) return null;
  const m = matchPlan(topics, v2Taught(lm));
  const score = m.reduce((s, x) => s + x.value, 0) / topics.length;
  const missing = m.filter(x => !x.value).map(x => x.topic);
  const shallow = m.filter(x => x.value > 0 && x.value < 0.5).map(x => x.topic);
  return {
    id: 'coverage', label: 'Coverage of the plan', value: clamp01(score),
    reason: `${topics.length - missing.length} of ${topics.length} planned topics taught (weighted by depth)${missing.length ? `; not taught: ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''}` : ''}${shallow.length ? `; only mentioned: ${shallow.slice(0, 4).join(', ')}` : ''}.`,
    evidence: m.filter(x => x.unit).slice(0, 3).map(x => ({ time: x.unit.time || null, quote: String(x.unit.quote || x.unit.statement || '').slice(0, 160), note: `Planned: ${x.topic}` })),
    missing
  };
}

function v2Taught(lm) {
  return (lm.units || []).filter(u => u.source === 'SPOKEN' || u.source === 'BOTH' || (!u.source && u.depth));
}

// ── Checks for understanding ─────────────────────────────────────────────────────────────────────────────────────
const TAG_ONLY = /^(right|okay|ok|yes|no|isn't it|is it|correct|understood|clear|fine|got it|everyone|all right|alright|any doubts?|any questions?)\??$/i;
/** Candidate questions to the class: sentences ending in "?", not a bare tag ("right?", "okay?"). */
function candidateQuestions(lm) {
  // "…, right?" / "…, isn't it?" / "…, okay?" are confirmation tags on a statement, not questions to the class.
  const TAG_END = /(,|\s)(right|okay|ok|isn't it|is it not|na|no|correct|yes|fine|clear|understood|got it)\s*\?$/i;
  return sentences(speechBlocks(lm))
    .filter(s => /\?$/.test(s.text) && words(s.text).length >= 4 && words(s.text).length <= 45
      && !TAG_ONLY.test(s.text.replace(/[^a-z' ?]/gi, '').trim()) && !TAG_END.test(s.text));
}

async function checksForUnderstanding(lm, deps = {}) {
  if (!lm.hasTiming || !lm.durationSec) return null;
  const minutes = Math.max(1, speechMinutes(lm));
  const all = sentences(speechBlocks(lm));
  const idx = new Map(all.map((s, i) => [s, i]));
  let qs = candidateQuestions(lm);
  // 6 Dec: most "?" sentences in a lecture are rhetorical ("so what is the value now? the value is 3"). A model sees each
  // question WITH the sentence that follows it, so a question the teacher answers at once is not counted. Without that
  // model answer the component is not scored (the raw "?" count overstated it 2-5 times).
  if (qs.length && deps.classify !== false) {
    const callJson = deps.callJson || require('./lectureModel')._internal.callJson;
    const kept = [];
    let answered = 0;
    const BATCH = 25;
    for (let start = 0; start < Math.min(qs.length, 150); start += BATCH) {
      const part = qs.slice(start, Math.min(start + BATCH, 150));
      const list = part.map((q, i) => { const nx = all[(idx.get(q) ?? -2) + 1]; return `Q${i + 1}: "${q.text.slice(0, 200)}"\n   next: "${nx ? nx.text.slice(0, 160) : ''}"`; }).join('\n');
      try {
        const res = await callJson({
          systemPrompt: 'You classify questions a teacher said in a lecture transcript. Return JSON only.',
          prompt: `${list}\n\nEach question is shown with the sentence the teacher said next. Mark ASKS_CLASS only when the teacher genuinely puts it to the students to answer or attempt (asks them by name or as a group, asks them to try or guess, or the next sentence reacts to a student answer or gives them time). Mark RHETORICAL when the teacher answers it themselves in the next sentence or uses it as a lead-in, and FILLER for tags like "right?" or "okay?". Return {"q":[{"i":1,"kind":"RHETORICAL"}]}`,
          maxTokens: 2000, operation: 'TEACHING_SCORE'
        });
        const qd = res && res.data; const kinds = new Map((Array.isArray(qd) ? qd : Array.isArray(qd && qd.q) ? qd.q : []).map(x => [Number(x.i), String(x.kind || '')]));
        if (kinds.size >= part.length * 0.8) { answered += part.length; part.forEach((q, i) => { if (kinds.get(i + 1) === 'ASKS_CLASS') kept.push(q); }); }
      } catch (_) { /* batch unanswered */ }
    }
    if (!answered) return { id: 'checks', label: 'Checks for understanding', value: null, percent: null, reason: 'Not scored this time: the question check could not run.', evidence: [] };
    // Scale to all candidates when a batch went unanswered.
    const scaled = kept.length * (Math.min(qs.length, 150) / answered);
    qs = kept; qs.estimated = scaled;
  }
  const count = qs.estimated != null ? qs.estimated : qs.length;
  const per10 = count / (minutes / 10);
  return {
    // 6 Dec: shown, not scored. Two model families disagreed completely on the same lecture (78 vs 0), so the count
    // is a pointer for the teacher, outside the average, until it is checked against real classroom recordings.
    id: 'checks', label: 'Questions put to the class', value: null, informational: true, count: Math.round(count), per10: Math.round(per10 * 10) / 10,
    reason: `${Math.round(count)} question${Math.round(count) === 1 ? '' : 's'} put to the class in ${Math.round(minutes)} minutes, ${per10.toFixed(1)} per 10 minutes; questions the teacher answered at once are not counted. Shown for reference, not scored.`,
    evidence: qs.slice(0, 3).map(q => ({ time: fmtTime(q.start), quote: q.text.slice(0, 160) }))
  };
}

// ── Examples ─────────────────────────────────────────────────────────────────────────────────────────────────
/** 6 Dec: v2 gave full marks at 60% of all points (every test lecture scored 100). Here only core points count, a
 *  point needs a concrete example or code (a formula alone is not an example), and full marks need 80%. */
function examples(lm) {
  const core = v2Taught(lm).filter(u => u.role === 'CORE' || !u.role);
  if (!core.length) return null;
  const withEx = core.filter(u => String(u.teacherExample || '').trim() || u.hasCode);
  const share = withEx.length / core.length;
  return { id: 'examples', label: 'Examples and practice', value: clamp01(share / 0.8),
    reason: `${withEx.length} of ${core.length} core points came with a concrete example or code (full marks at 80%).`,
    evidence: withEx.slice(0, 2).map(u => ({ time: u.time || null, quote: String(u.teacherExample || u.quote || '').slice(0, 160) })) };
}

// ── Structure: outline at the start, recap at the end, stressed points ──────────────────────────────────────────
const OUTLINE = /\b(today|in this (lecture|class|session|video)|we (will|are going to|'re going to|shall) (learn|see|discuss|cover|look|study)|agenda|outline|topics? (for|of) today)\b/i;
const RECAP = /\b(to summari[sz]e|in summary|summary|recap|to conclude|in conclusion|so today we|what we (learned|learnt|saw|discussed|covered)|key takeaways?|that's all for today|let us revise|quick revision)\b/i;

function structure(lm) {
  const blocks = speechBlocks(lm);
  if (!blocks.length) return null;
  const ss = sentences(blocks);
  const n = ss.length;
  const head = ss.slice(0, Math.max(3, Math.ceil(n * 0.1)));
  const tail = ss.slice(Math.max(0, n - Math.max(3, Math.ceil(n * 0.1))));
  const outline = head.find(s => OUTLINE.test(s.text));
  const recap = tail.find(s => RECAP.test(s.text));
  const stressed = (lm.units || []).filter(u => u.stressed);
  const parts = [outline ? 1 : 0, recap ? 1 : 0, clamp01(stressed.length / 3)];
  return {
    id: 'structure', label: 'Structure', value: parts.reduce((s, x) => s + x, 0) / parts.length,
    reason: `${outline ? 'outline given at the start' : 'no outline at the start'}; ${recap ? 'recap at the end' : 'no recap at the end'}; ${stressed.length} stressed or revisited point${stressed.length === 1 ? '' : 's'} (full at 3).`,
    evidence: [outline && { time: fmtTime(outline.start), quote: outline.text.slice(0, 160), note: 'Outline' }, recap && { time: fmtTime(recap.start), quote: recap.text.slice(0, 160), note: 'Recap' },
      ...stressed.filter(u => u.stressQuote).slice(0, 1).map(u => ({ time: u.time || null, quote: String(u.stressQuote).slice(0, 160), note: 'Stressed' }))].filter(Boolean)
  };
}

/** Minutes of the recording and words actually spoken (6 Dec: wordCount also counted slide/PDF words, giving 290 wpm). */
function speechMinutes(lm) { return (Number(lm.durationSec) || 0) / 60; }
function spokenWords(lm) { return speechBlocks(lm).reduce((s, b) => s + words(b.text).length, 0); }

function pace(lm) {
  if (!lm.hasTiming || !lm.durationSec) return null;
  const spoken = spokenWords(lm);
  if (!spoken) return null;
  const wpm = spoken / Math.max(1, speechMinutes(lm));
  const v = wpm >= 100 && wpm <= 180 ? 1 : wpm < 100 ? clamp01(wpm / 100) : clamp01(1 - (wpm - 180) / 120);
  return { id: 'pace', label: 'Pace', value: v, reason: `${Math.round(wpm)} words per minute (full between 100 and 180).`, evidence: [] };
}

// ── Statements to double-check (second-family confirmation) ───────────────────────────────────────────────────────
async function statementsToCheck(lm, deps = {}) {
  const first = await v2.accuracy(lm, deps);
  if (!first || first.unavailable) return { checked: 0, flags: [], unconfirmed: 0, unavailable: first ? first.unavailable : 'no core statements' };
  if (!first.wrong.length) return { checked: first.checked, unchecked: first.unchecked || 0, flags: [], unconfirmed: 0, model: first.model };
  const confirm = deps.confirm || defaultConfirm;
  let verdicts = null;
  try { verdicts = await confirm(first.wrong, first.model); } catch (_) { verdicts = null; }
  if (!Array.isArray(verdicts)) return { checked: first.checked, unchecked: first.unchecked || 0, flags: [], unconfirmed: first.wrong.length, model: first.model, note: 'second check unavailable: flags held back' };
  const flags = first.wrong.filter((_, i) => verdicts[i] === true);
  return { checked: first.checked, unchecked: first.unchecked || 0, flags, unconfirmed: first.wrong.length - flags.length, model: first.model };
}

/** A model of the other family re-checks each flagged quote. Returns booleans (true = also wrong), or null. */
async function defaultConfirm(flags, firstModel) {
  const prompt = `${flags.map((f, i) => `S${i + 1}: "${String(f.quote).slice(0, 400)}"`).join('\n')}\n\nThese are verbatim quotes from a classroom lecture (speech recognition may misspell words: ignore spelling, grammar and filler). For each, is it technically WRONG for this subject (a false fact, rule, value or reversed relation)? Simplifications for beginners are not wrong. Return {"checks":[{"s":1,"wrong":true}]}`;
  const sys = 'You are a subject expert checking statements a teacher said in class. Return JSON only.';
  const parse = (raw) => { try { const t = typeof raw === 'string' ? raw.trim().replace(/^```(?:json)?s*|s*```$/g, '') : null; const j = t == null ? raw : (t.startsWith('[') ? JSON.parse(t) : JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))); return Array.isArray(j) ? j : Array.isArray(j && j.checks) ? j.checks : null; } catch (_) { return null; } };
  let checks = null;
  if (/gemini/i.test(String(firstModel || ''))) {
    const router = require('../adapter/llmRouter');
    checks = parse(await router.complete({ prompt, systemPrompt: sys, model: 'openai/gpt-oss-120b', groqModels: ['openai/gpt-oss-120b'], maxTokens: 3000, operation: 'TEACHING_SCORE', noGeminiFallback: true }));
  } else {
    const res = await require('./lectureModel')._internal.callJson({ systemPrompt: sys, prompt, maxTokens: 3000, operation: 'TEACHING_SCORE', noGroqFallback: true });
    checks = parse(res && res.data);
  }
  if (!checks) return null;
  return flags.map((_, i) => { const c = checks.find(x => Number(x.s) === i + 1); return Boolean(c && c.wrong === true); });
}

// ── Report ─────────────────────────────────────────────────────────────────────────────────────────────────────
async function teachingReportV3(lm, opts = {}, deps = {}) {
  if (!lm || !lm.ok) return { available: false, version: 'teaching-v3', reason: 'No lecture reading.' };
  if (lm.isTopicNotes) return { available: false, version: 'teaching-v3', reason: 'A topic name has no lecture to judge; the teaching report needs the class itself.' };
  if (lm.calibration && lm.calibration.teachable === false) return { available: false, version: 'teaching-v3', reason: 'This input does not teach a subject.' };
  if (!v2Taught(lm).length) return { available: false, version: 'teaching-v3', reason: 'The input has no teaching by the teacher (only material); upload the lecture recording or transcript.' };

  // Depth, examples and material are measured as in v2 (no model call); assessable content and v2 structure are dropped.
  const keep = { depth: 'Depth', examples: 'Examples and practice', material: 'Use of the material' };
  const fromV2 = v2.measure(lm).filter(c => keep[c.id]).map(c => ({ id: c.id, label: keep[c.id], value: c.score / c.max, reason: c.reason, evidence: c.evidence || [] }));
  const [checks, acc] = await Promise.all([checksForUnderstanding(lm, deps), statementsToCheck(lm, deps)]);
  const components = [coverage(lm, opts.plan), ...fromV2.map(c => c.id === 'examples' ? examples(lm) || c : c), checks, structure(lm), pace(lm)].filter(Boolean)
    .map(c => c.value == null ? { ...c, value: null, percent: null } : { ...c, value: Math.round(1000 * c.value) / 1000, percent: pct(c.value) });
  // Informational components (value null) are shown but stay out of the average.
  const scored = components.filter(c => c.value != null);
  const profileAverage = scored.length ? pct(scored.reduce((s, c) => s + c.value, 0) / scored.length) : null;
  return {
    available: true, version: 'teaching-v3',
    components,
    statementsToCheck: { checked: acc.checked, unchecked: acc.unchecked || 0, count: acc.flags.length, items: acc.flags.map(f => ({ time: f.time, quote: f.quote, why: f.why, correct: f.correct })), heldBack: acc.unconfirmed, note: acc.note || acc.unavailable || null },
    profileAverage,
    showTotal: process.env.TEACHING_SHOW_TOTAL === '1',
    method: 'Each component is computed from the lecture reading (shares, counts and rates, with the rule in its reason). Statements to double-check are the teacher\'s own verbatim quotes on core points flagged by one model and confirmed by a model of another family. No student results are used.',
    totalLabel: 'Average of measured lecture features; not a measure of teaching effectiveness.'
  };
}

module.exports = { teachingReportV3, examples, spokenWords, coverage, matchPlan, candidateQuestions, checksForUnderstanding, structure, pace, statementsToCheck };
