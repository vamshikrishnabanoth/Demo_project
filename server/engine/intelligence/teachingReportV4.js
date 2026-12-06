/**
 * server/engine/intelligence/teachingReportV4.js — teaching report v4 (6 Dec).
 *
 * v3 counted features ("is there an example?"), so every test lecture scored 100 on examples. v4 judges QUALITY the way
 * classroom-observation tools do (World Bank TEACH, Danielson): every core point the teacher taught gets a level 1-4 on
 * clarity, examples and depth, from a rubric written in plain words, judged on the teacher's own words around that point.
 *  - A level of 3 or 4 must be backed by a verbatim quote from the excerpt; a quote that is not in the excerpt caps the
 *    level at 2 (no evidence, no credit).
 *  - Two model families judge independently. The score is their mean; when they differ the report shows the range, and a
 *    point where they differ by 2+ levels is marked uncertain.
 *  - Score = mean over points of level value (1 → 0, 2 → 35, 3 → 70, 4 → 100). 100 needs level 4 on every point; a
 *    lecture of solid level-3 teaching gets 70. Each dimension says what the levels mean, shows the best and weakest
 *    moments with times, and gives one concrete improvement.
 * Structure is judged once for the lecture (opening, closing, order of points). Pace and statements to double-check come
 * from v3; questions to the class stay a count (not scored).
 */
'use strict';

const v3 = require('./teachingReportV3');

const LEVEL_VALUE = { 1: 0, 2: 35, 3: 70, 4: 100 };
const POINT_DIMS = ['clarity', 'examples', 'depth'];
const LABEL = { clarity: 'Clarity of explanation', examples: 'Examples and worked practice', depth: 'Depth and reasoning', structure: 'Structure and flow' };

// Plain-words rubric, shared by the judge prompt and the report (the teacher sees the same words the judge used).
const RUBRIC = {
  clarity: {
    1: 'The idea is only named, or the explanation is confusing or jumps steps.',
    2: 'The idea is stated or defined, but without saying why or how it fits.',
    3: 'A clear definition plus the reason or intuition behind it.',
    4: 'Clear, with the why, and connected to something students already know or contrasted with a related idea.'
  },
  examples: {
    1: 'No example.',
    2: 'An example is mentioned in passing but not worked through.',
    3: 'One concrete example worked through.',
    4: 'Worked step by step, plus a second varied example, an edge case or non-example, or students apply it themselves.'
  },
  depth: {
    1: 'Only what it is.',
    2: 'What it is and briefly how it works.',
    3: 'How and why it works (mechanism or reasoning).',
    4: 'How and why, plus a common mistake, a limitation, a trade-off or when to use it.'
  },
  structure: {
    1: 'No visible organisation: no outline, no recap, points in no clear order.',
    2: 'Some organisation: an outline or a recap, but not both, or an order that jumps around.',
    3: 'An outline at the start, a recap at the end, and a mostly logical order.',
    4: 'Outline and recap, clear transitions between parts, prerequisites taught before they are used, and the recap ties back to the goals.'
  }
};

// What counts as an "example" depends on the kind of lecture.
const TYPE_NOTE = {
  THEORY: 'In a theory lecture an example is a concrete case or scenario.',
  CODING: 'In a coding lecture an example is code written, traced or run, with its output or behaviour explained.',
  MATHS: 'In a maths/derivation lecture an example is a worked derivation or a numeric problem solved step by step.',
  PROBLEM_SOLVING: 'In a problem-solving or revision lecture an example is a problem solved with the reasoning shown.',
  LAB: 'In a lab or demo an example is the demonstration itself, with what it shows explained.'
};

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clampLevel = (x) => { const n = Math.round(Number(x)); return n >= 1 && n <= 4 ? n : null; };
const pct = (x) => Math.round(x);
const fmtTime = (sec) => { if (sec == null || !Number.isFinite(Number(sec))) return null; const s = Math.max(0, Math.round(Number(sec))); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** A quote counts as evidence when at least 6 of its words (or all, if shorter) appear in order in the excerpt. */
function quoteInExcerpt(quote, excerpt) {
  const q = norm(quote), e = norm(excerpt);
  if (!q || !e) return false;
  if (e.includes(q)) return true;
  const w = q.split(' ');
  if (w.length < 6) return false;
  for (let i = 0; i + 6 <= w.length; i++) if (e.includes(w.slice(i, i + 6).join(' '))) return true;
  return false;
}

/** Core points with the teacher's words around each (the text of its speech blocks). */
function corePoints(lm, max = parseInt(process.env.TEACHING_V4_POINTS, 10) || 20) {
  const blocks = new Map((lm.blocks || []).filter(b => b.source === 'SPEECH').map(b => [b.id, b]));
  const isCore = (u) => u.role === 'CORE' || u.importance === 'CORE' || (!u.role && !u.importance);
  const pts = (lm.units || []).filter(u => (u.source === 'SPOKEN' || u.source === 'BOTH' || !u.source) && isCore(u))
    .map(u => {
      const bs = (u.blocks || []).map(id => blocks.get(id)).filter(Boolean);
      const excerpt = bs.map(b => b.text).join(' ').slice(0, 2400) || String(u.quote || '');
      const start = bs.length ? Math.min(...bs.map(b => Number(b.start) || 0)) : null;
      return { id: u.id, topic: u.topic || '', subtopic: u.subtopic || '', statement: u.statement || '', excerpt, start: u.time != null ? u.time : start };
    }).filter(p => p.excerpt.split(/\s+/).length >= 8);
  if (pts.length <= max) return pts;
  // Spread the sample over the whole lecture.
  const step = pts.length / max;
  return Array.from({ length: max }, (_, i) => pts[Math.floor(i * step)]);
}

/** Lecture type from the reading (no model call). */
function lectureType(lm) {
  const units = lm.units || [];
  const n = units.length || 1;
  const code = units.filter(u => u.hasCode).length / n;
  const formula = units.filter(u => u.hasFormula).length / n;
  const t = norm(lm.title);
  if (code >= 0.3 || /\b(code|coding|program|implementation|java|python|c\+\+)\b/.test(t)) return 'CODING';
  if (formula >= 0.3 || /\b(derivation|theorem|proof|calculus|equation)\b/.test(t)) return 'MATHS';
  if (/\b(revision|problems?|practice|solving|tutorial|gate)\b/.test(t)) return 'PROBLEM_SOLVING';
  if (/\b(lab|demo)\b/.test(t)) return 'LAB';
  return 'THEORY';
}

const rubricText = (dims) => dims.map(d => `${d.toUpperCase()}:\n${[1, 2, 3, 4].map(l => `  ${l} = ${RUBRIC[d][l]}`).join('\n')}`).join('\n');

function pointPrompt(batch, type) {
  const list = batch.map((p, i) => `P${i + 1} [${p.topic} / ${p.subtopic}] point: "${p.statement.slice(0, 200)}"\nTeacher's words: """${p.excerpt}"""`).join('\n\n');
  return `${list}\n\nYou are a trained classroom observer. For each point above, rate how the TEACHER taught it, using only the teacher's words shown (speech recognition may misspell words: ignore spelling and filler). ${TYPE_NOTE[type]}\n\n${rubricText(POINT_DIMS)}\n\nBe strict: 4 is for excellent teaching only; typical competent teaching is 2-3. Restating the point in one or two sentences is at most level 2 for clarity and depth, however correct it is: level 3 needs an explanation in the teacher's own words (why it is so, or how it works), not just a definition. For each dimension give the level, a short verbatim quote (8-25 words copied exactly from the teacher's words) that best supports the level, and for levels below 4 one concrete improvement for this point (under 25 words).\nReturn {"points":[{"p":1,"clarity":{"level":3,"quote":"","fix":""},"examples":{"level":2,"quote":"","fix":""},"depth":{"level":3,"quote":"","fix":""}}]}`;
}

function structurePrompt(lm, points, found = {}) {
  const speech = (lm.blocks || []).filter(b => b.source === 'SPEECH').map(b => b.text).join(' ').split(/\s+/);
  const open = speech.slice(0, 450).join(' '), close = speech.slice(-450).join(' ');
  const order = points.map((p, i) => `${i + 1}. ${fmtTime(p.start) || '?'} ${p.topic} / ${p.subtopic}`).join('\n');
  const facts = `Measured: outline sentence near the start: ${found.outline ? `"${found.outline}"` : 'none found'}; recap sentence near the end: ${found.recap ? `"${found.recap}"` : 'none found'}.`;
  return `${facts}\n\nOpening of the lecture: """${open}"""\n\nClosing of the lecture: """${close}"""\n\nOrder in which the core points were taught:\n${order}\n\nYou are a trained classroom observer. Rate the STRUCTURE of this lecture. Without an outline AND a recap the level is at most 2; level 4 also needs clear transitions and a logical order of the core points:\n${rubricText(['structure'])}\n\nBe strict: 4 is for excellent organisation only. Give the level, a verbatim quote (8-25 words copied exactly from the opening or closing) as evidence, and for levels below 4 one concrete improvement (under 25 words).\nReturn {"structure":{"level":2,"quote":"","fix":""}}`;
}

function parseJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  const t = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return JSON.parse(t); } catch (_) { /* fall through */ }
  try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch (_) { return null; }
}

/** The two judges: Gemini (Google) and gpt-oss-120b (OpenAI, on Groq); Qwen on Groq stands in when Gemini is unavailable. */
function defaultJudges() {
  const router = () => require('../adapter/llmRouter');
  const groq = (model) => async (prompt, sys, maxTokens) => ({ family: model, data: parseJson(await router().complete({ prompt, systemPrompt: sys, model, groqModels: [model], maxTokens, operation: 'TEACHING_SCORE', noGeminiFallback: true, reasoningEffort: model.includes('gpt-oss') ? 'medium' : undefined })) });
  const gemini = async (prompt, sys, maxTokens) => {
    const res = await require('./lectureModel')._internal.callJson({ systemPrompt: sys, prompt, maxTokens, operation: 'TEACHING_SCORE', noGroqFallback: true });
    return { family: res.model || 'gemini', data: res.data };
  };
  const second = async (prompt, sys, maxTokens) => { try { return await gemini(prompt, sys, maxTokens); } catch (_) { return groq(process.env.TEACHING_V4_ALT_MODEL || 'qwen/qwen3.8-27b')(prompt, sys, maxTokens); } };
  return [groq('openai/gpt-oss-120b'), second];
}

const SYS = 'You are a trained classroom observer rating teaching quality from a lecture transcript. Return JSON only.';

/** One judge over all points (batches of 4); returns Map pointId -> {dim: {level, quote, fix}}. */
async function judgePoints(judge, points, type) {
  const out = new Map(); let family = null;
  const batches = [];
  for (let i = 0; i < points.length; i += 4) batches.push(points.slice(i, i + 4));
  await Promise.all(batches.map(async (b) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await judge(pointPrompt(b, type), SYS, 3500);
        family = r.family || family;
        const arr = Array.isArray(r.data) ? r.data : (r.data && Array.isArray(r.data.points) ? r.data.points : []);
        arr.forEach(x => { const p = b[Number(x && x.p) - 1]; if (p) out.set(p.id, x); });
        if (b.every(p => out.has(p.id))) break;
      } catch (_) { /* retry once */ }
    }
  }));
  return { family, ratings: out };
}

/** Evidence rule: a level of 3+ whose quote is not in the excerpt is capped at 2; so is any level when the teacher said
 *  fewer than SHORT_WORDS words about the point (a one-line statement cannot explain why). */
const SHORT_WORDS = parseInt(process.env.TEACHING_V4_SHORT_WORDS, 10) || 40;
function evidenced(rating, excerpt) {
  let level = clampLevel(rating && rating.level);
  if (level != null && level > 2 && String(excerpt || '').split(/\s+/).filter(Boolean).length < SHORT_WORDS) level = 2;
  if (level == null) return null;
  const quote = String((rating && rating.quote) || '').trim();
  const ok = quote && quoteInExcerpt(quote, excerpt);
  return { level: level >= 3 && !ok ? 2 : level, capped: level >= 3 && !ok, quote: ok ? quote : '', fix: String((rating && rating.fix) || '').slice(0, 200) };
}

function dimensionFromPoints(dim, points, perJudge) {
  const rows = points.map(p => {
    const levels = perJudge.map(j => evidenced(j.ratings.get(p.id) && j.ratings.get(p.id)[dim], p.excerpt)).filter(Boolean);
    if (!levels.length) return null;
    const mean = levels.reduce((s, l) => s + l.level, 0) / levels.length;
    const spread = Math.max(...levels.map(l => l.level)) - Math.min(...levels.map(l => l.level));
    const best = levels.find(l => l.quote) || levels[0];
    const fix = levels.map(l => l.fix).find(Boolean) || '';
    return { point: p, mean, spread, levels: levels.map(l => l.level), quote: best.quote, fix, capped: levels.some(l => l.capped) };
  }).filter(Boolean);
  if (!rows.length) return null;
  const valueOf = (lv) => { const lo = Math.floor(lv), hi = Math.ceil(lv); return LEVEL_VALUE[lo] + (LEVEL_VALUE[hi] - LEVEL_VALUE[lo]) * (lv - lo); };
  const judgeScores = perJudge.map((j, ji) => {
    const ls = rows.map(r => r.levels[ji]).filter(x => x != null);
    return ls.length ? ls.reduce((s, l) => s + LEVEL_VALUE[l], 0) / ls.length : null;
  }).filter(x => x != null);
  const score = rows.reduce((s, r) => s + valueOf(r.mean), 0) / rows.length;
  const dist = [1, 2, 3, 4].map(l => rows.filter(r => Math.round(r.mean) === l).length);
  const sorted = [...rows].sort((a, b) => b.mean - a.mean);
  const weakest = [...rows].sort((a, b) => a.mean - b.mean).filter(r => r.mean < 4);
  const uncertain = rows.filter(r => r.spread >= 2).length;
  return {
    id: dim, label: LABEL[dim], value: score / 100, percent: pct(score),
    range: judgeScores.length > 1 ? [pct(Math.min(...judgeScores)), pct(Math.max(...judgeScores))] : null,
    levels: RUBRIC[dim], distribution: { level1: dist[0], level2: dist[1], level3: dist[2], level4: dist[3] },
    reason: `${rows.length} core points rated: ${dist[3]} at level 4, ${dist[2]} at level 3, ${dist[1]} at level 2, ${dist[0]} at level 1 (100 needs level 4 on every point).${uncertain ? ` The two judges disagreed by 2+ levels on ${uncertain}.` : ''}`,
    best: sorted.filter(r => r.quote).slice(0, 2).map(r => ({ time: fmtTime(r.point.start), topic: r.point.subtopic || r.point.topic, quote: r.quote, level: Math.round(r.mean) })),
    weakest: weakest.slice(0, 2).map(r => ({ time: fmtTime(r.point.start), topic: r.point.subtopic || r.point.topic, level: Math.round(r.mean), fix: r.fix })),
    improve: weakest[0] && weakest[0].fix ? `${fmtTime(weakest[0].point.start) ? `At ${fmtTime(weakest[0].point.start)} ` : ''}(${weakest[0].point.subtopic || weakest[0].point.topic}): ${weakest[0].fix}` : null,
    uncertainPoints: uncertain
  };
}

async function structureDim(lm, points, judges, measured) {
  const found = {};
  for (const e of (measured && measured.evidence) || []) { if (e.note === 'Outline') found.outline = e.quote; if (e.note === 'Recap') found.recap = e.quote; }
  const speech = (lm.blocks || []).filter(b => b.source === 'SPEECH').map(b => b.text).join(' ');
  const rs = (await Promise.all(judges.map(async (j) => { try { const r = await j(structurePrompt(lm, points, found), SYS, 1500); return r.data && r.data.structure; } catch (_) { return null; } })))
    .map(r => evidenced(r, speech)).filter(Boolean)
    .map(r => (!found.outline || !found.recap) && r.level > 2 ? { ...r, level: 2, capped: true } : r);
  if (!rs.length) return null;
  const mean = rs.reduce((s, r) => s + r.level, 0) / rs.length;
  const lo = Math.floor(mean), hi = Math.ceil(mean);
  const score = LEVEL_VALUE[lo] + (LEVEL_VALUE[hi] - LEVEL_VALUE[lo]) * (mean - lo);
  const q = rs.find(r => r.quote);
  const fix = rs.map(r => r.fix).find(Boolean);
  return {
    id: 'structure', label: LABEL.structure, value: score / 100, percent: pct(score),
    range: rs.length > 1 ? [LEVEL_VALUE[Math.min(...rs.map(r => r.level))], LEVEL_VALUE[Math.max(...rs.map(r => r.level))]] : null,
    levels: RUBRIC.structure,
    reason: `Rated level ${rs.map(r => r.level).join(' and ')} by ${rs.length} judge${rs.length > 1 ? 's' : ''}: ${RUBRIC.structure[Math.round(mean)]}`,
    best: q ? [{ time: null, quote: q.quote, level: Math.round(mean) }] : [], weakest: [], improve: mean < 4 ? fix || null : null
  };
}

async function teachingReportV4(lm, opts = {}, deps = {}) {
  if (!lm || !lm.ok) return { available: false, version: 'teaching-v4', reason: 'No lecture reading.' };
  const base = await v3.teachingReportV3(lm, opts, deps.v3 || {});
  if (!base.available) return { ...base, version: 'teaching-v4' };
  const points = corePoints(lm);
  if (!points.length) return { available: false, version: 'teaching-v4', reason: 'No core points with enough of the teacher\'s words to judge.' };
  const type = lectureType(lm);
  const judges = deps.judges || defaultJudges();
  const perJudge = (await Promise.all(judges.map(j => judgePoints(j, points, type)))).filter(j => j.ratings.size);
  if (!perJudge.length) return { available: false, version: 'teaching-v4', reason: 'The teaching judges are busy right now; try again later.' };
  const quality = POINT_DIMS.map(d => dimensionFromPoints(d, points, perJudge)).filter(Boolean);
  const struct = await structureDim(lm, points, judges, base.components.find(c => c.id === 'structure'));
  const keepV3 = base.components.filter(c => ['coverage', 'material', 'pace', 'checks'].includes(c.id));
  const components = [...quality, struct, ...keepV3].filter(Boolean);
  const scored = components.filter(c => c.value != null);
  return {
    available: true, version: 'teaching-v4', lectureType: type,
    judges: perJudge.map(j => j.family), pointsRated: points.length,
    // 6 Dec stability test: with one judge a part moved up to 14 points between runs; with two, about 5.
    confidence: perJudge.length >= 2 ? 'two judges' : perJudge.length === 1 ? 'one judge only: scores can move by about 10 points between runs' : 'no judge answered',
    components,
    statementsToCheck: base.statementsToCheck,
    profileAverage: scored.length ? pct(100 * scored.reduce((s, c) => s + c.value, 0) / scored.length) : null,
    method: 'Clarity, examples and depth: each core point is rated 1-4 against a written rubric by two AI judges from different companies, on the teacher\'s own words; a level of 3 or 4 needs a verbatim quote. Level values 0/35/70/100 are averaged. Structure is rated the same way for the whole lecture. Pace, coverage and material come from measurements. Statements to double-check are confirmed by both judges\' families.',
    totalLabel: 'Average of the rated parts; a guide for the teacher, not a measure of teaching effectiveness.'
  };
}

module.exports = { teachingReportV4, corePoints, lectureType, quoteInExcerpt, evidenced, dimensionFromPoints, RUBRIC, LEVEL_VALUE };
