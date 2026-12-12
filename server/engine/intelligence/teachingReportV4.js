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

/** 8 Dec: structure is split into four observable checks instead of one overall level (the single level sat at 0-35 and
 *  did not move when the outline and recap were removed). Each check is judged on its own slice of the lecture:
 *  the opening, the closing, the moments where the teacher moves from one core topic to the next, and the order. */
const OPEN_WORDS = 600, BOUNDARY_WORDS = 70, MAX_BOUNDARIES = 6;
const STOP = new Set('about above after again also because before being between both could does doing during each every from have here into just like more most much only other over same should some such than that their them then there these they this those through under very what when where which while will with would your introduction basics overview part using used concept concepts example examples'.split(' '));
/** Content words, cut to a 5-letter stem so "insertion"/"inserting" and "nodes"/"node" match. */
function contentWords(t) { return norm(t).split(' ').filter(w => w.length >= 4 && !STOP.has(w)).map(w => w.slice(0, 5)); }
/** How many different core points a quote names. */
function pointsNamed(quote, keywords) {
  const q = new Set(contentWords(quote));
  return (keywords || []).filter(ks => ks.some(k => q.has(k))).length;
}
function structureSlices(lm, points) {
  const speech = (lm.blocks || []).filter(b => b.source === 'SPEECH');
  const all = speech.map(b => b.text).join(' ').split(/\s+/).filter(Boolean);
  const open = all.slice(0, OPEN_WORDS).join(' ');
  const close = all.slice(-OPEN_WORDS).join(' ');
  // Topic boundaries: consecutive core points (in teaching order) whose topic changes. Window = the words just before
  // and just after the first speech block of the next point.
  const idx = new Map(speech.map((b, i) => [b.id, i]));
  const unitBlocks = new Map((lm.units || []).map(u => [u.id, u.blocks || []]));
  const firstBlock = (p) => Math.min(...(unitBlocks.get(p.id) || []).map(id => idx.has(id) ? idx.get(id) : Infinity));
  const ordered = points.map(p => ({ p, i: firstBlock(p) })).filter(x => Number.isFinite(x.i)).sort((a, b) => a.i - b.i);
  const cands = [];
  for (let k = 1; k < ordered.length; k++) {
    const a = ordered[k - 1], b = ordered[k];
    if (norm(a.p.topic) === norm(b.p.topic) || b.i === 0) continue;
    const before = speech.slice(Math.max(0, b.i - 2), b.i).map(x => x.text).join(' ').split(/\s+/).filter(Boolean).slice(-BOUNDARY_WORDS).join(' ');
    const after = String(speech[b.i].text).split(/\s+/).filter(Boolean).slice(0, BOUNDARY_WORDS).join(' ');
    if (before && after) cands.push({ from: a.p.topic, to: b.p.topic, text: `${before} ${after}` });
  }
  const step = Math.max(1, cands.length / MAX_BOUNDARIES);
  const boundaries = cands.length <= MAX_BOUNDARIES ? cands : Array.from({ length: MAX_BOUNDARIES }, (_, i) => cands[Math.floor(i * step)]);
  const order = points.map((p, i) => `${i + 1}. ${p.topic} / ${p.subtopic}`);
  // Words that name each core point (title words excluded: naming the lecture's own topic is not an outline).
  const titleWords = new Set(contentWords(lm.title || ''));
  const raw = points.map(p => [...new Set(contentWords(`${p.topic} ${p.subtopic}`))].filter(w => !titleWords.has(w)));
  // A word shared by most points ("resources" in a Banker's lecture, "fundamentals" in every topic name) names none of them.
  const freq = new Map(); raw.forEach(ks => ks.forEach(w => freq.set(w, (freq.get(w) || 0) + 1)));
  const keywords = raw.map(ks => ks.filter(w => raw.length < 4 || freq.get(w) <= raw.length / 2));
  return { open, close, boundaries, order, keywords };
}

function structurePrompt(slices) {
  const b = slices.boundaries.map((x, i) => `B${i + 1} (from "${x.from}" to "${x.to}"): """${x.text}"""`).join('\n\n');
  return `Opening of the lecture: """${slices.open}"""\n\nClosing of the lecture: """${slices.close}"""\n\n${b ? `Moments where the teacher moves to a new topic:\n${b}\n\n` : ''}Order in which the core points were taught:\n${slices.order.join('\n')}\n\nYou are a trained classroom observer judging the ORGANISATION of this lecture (speech recognition may misspell words: ignore spelling and filler). Answer each check separately and strictly:
- "outline": does the OPENING look FORWARD over this lecture by naming at least one specific part it will cover or what students will be able to do (more than just naming the topic)? "This will be a long lecture, I will teach you a bunch of things" or "let's start with X" is NOT an outline. Quote it (8-25 words copied exactly from the opening).
- "recap": does the CLOSING look BACK and restate, by name, two or more points already taught in this lecture? A sentence about what comes next, a demo step, or "that's all for today" is NOT a recap; if the recording ends mid-explanation there is no recap. Quote it (8-25 words copied exactly from the closing).
- "transitions": for each B, does the teacher signal the move, by linking back to what was just covered or announcing what comes next and why? Quote the signal (copied exactly from that B).
- "order": rate the order of the core points 1-4: 1 = jumps around, ideas used before they are taught; 2 = some jumps; 3 = mostly logical; 4 = builds step by step, every prerequisite before it is used. Name the worst jump if any.
- "fix": the single most useful change to the organisation (under 25 words).
Return {"outline":{"present":false,"quote":""},"recap":{"present":false,"quote":""},"transitions":[{"b":1,"signposted":false,"quote":""}],"order":{"level":3,"problem":""},"fix":""}`;
}

/** One judge's answer -> checks with evidence enforced (a "present" without a quote found in its slice counts as absent). */
function structureChecks(data, slices) {
  if (!data || typeof data !== 'object') return null;
  const yes = (x, text) => !!(x && x.present && x.quote && quoteInExcerpt(x.quote, text));
  // 12 Dec: a borderline opening ("this lecture will be long, I'll teach a bunch of things") was an outline in one run
  // and not in the next, moving structure 31 <-> 59 on the same lecture. Code now decides what the quote must contain:
  // an outline names at least one specific part beyond the lecture's title; a recap restates at least two taught points.
  const kw = slices.keywords;
  const outline = yes(data.outline, slices.open) && (!kw || pointsNamed(data.outline.quote, kw) >= 1);
  // A judge sometimes accepts a forward-looking line ("next we are going to...") as a recap: such a quote counts only
  // when it also looks back (8 Dec, C05: a recording that ends mid-demo was credited with a recap).
  // Only phrases about a LATER class count as looking forward; a plain "will" inside a restated step ("maximum resources
  // will be given") does not (12 Dec, F11: that word flipped a real recap between yes and no).
  const FORWARD = /\b(next (class|lecture|session|video|time|topic|day|week)|in the next|next,? we|we('ll| will) (see|learn|cover|discuss|study|do|start)|tomorrow|upcoming|going to|gonna|let'?s (start|begin|move|see))\b/i;
  const BACK = /\b(we (saw|learn[te]d?|covered|discussed|studied|understood|did)|recap|summar|so far|to conclude|in conclusion|today we|what we|we have (seen|learn[te]d?|covered|discussed))/i;
  const recap = yes(data.recap, slices.close) && !(FORWARD.test(data.recap.quote) && !BACK.test(data.recap.quote))
    && (!kw || pointsNamed(data.recap.quote, kw) >= 2);
  const tr = Array.isArray(data.transitions) ? data.transitions : [];
  const signposted = slices.boundaries.map((bd, i) => { const t = tr.find(x => Number(x && x.b) === i + 1); return !!(t && t.signposted && t.quote && quoteInExcerpt(t.quote, bd.text)); });
  const orderLevel = clampLevel(data.order && data.order.level);
  if (orderLevel == null && !data.outline && !data.recap) return null;
  return {
    outline, recap, outlineQuote: outline ? data.outline.quote : '', recapQuote: recap ? data.recap.quote : '',
    transitions: slices.boundaries.length ? signposted.filter(Boolean).length / slices.boundaries.length : null, signposted,
    transitionQuote: (tr.find((t, i) => signposted[Number(t && t.b) - 1]) || {}).quote || '',
    order: orderLevel, orderProblem: String((data.order && data.order.problem) || '').slice(0, 200), fix: String(data.fix || '').slice(0, 200)
  };
}

/** Structure score = mean of the available checks: outline (0/1), recap (0/1), share of signposted transitions, order level value. */
function structureScore(c) {
  const parts = [Number(c.outline) || 0, Number(c.recap) || 0];
  if (c.transitions != null) parts.push(c.transitions);
  if (c.order != null) { const lo = Math.floor(c.order), hi = Math.ceil(c.order); parts.push((LEVEL_VALUE[lo] + (LEVEL_VALUE[hi] - LEVEL_VALUE[lo]) * (c.order - lo)) / 100); }
  return 100 * parts.reduce((s, x) => s + x, 0) / parts.length;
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

/** Tie-breaker: a third model, asked only about points where the two judges are 2+ levels apart. Qwen (Alibaba) when
 *  the second judge was Gemini; Gemini when Qwen already stood in for it. */
function defaultTieBreaker(familiesUsed) {
  const router = () => require('../adapter/llmRouter');
  const usedQwen = (familiesUsed || []).some(f => /qwen/i.test(String(f)));
  if (!usedQwen) {
    const model = process.env.TEACHING_V4_TIE_MODEL || 'qwen/qwen3.8-27b';
    return async (prompt, sys, maxTokens) => ({ family: model, data: parseJson(await router().complete({ prompt, systemPrompt: sys, model, groqModels: [model], maxTokens, operation: 'TEACHING_SCORE_TIE', noGeminiFallback: true })) });
  }
  return async (prompt, sys, maxTokens) => {
    const res = await require('./lectureModel')._internal.callJson({ systemPrompt: sys, prompt, maxTokens, operation: 'TEACHING_SCORE_TIE', noGroqFallback: true, models: ['gemini-3.5-flash', 'gemini-3.5-flash-lite'] });
    return { family: res.model || 'gemini', data: res.data };
  };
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
        const r = await judge(pointPrompt(b, type), SYS, 5000);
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

function dimensionFromPoints(dim, points, perJudge, tieRatings = null) {
  const rows = points.map(p => {
    const levels = perJudge.map(j => evidenced(j.ratings.get(p.id) && j.ratings.get(p.id)[dim], p.excerpt)).filter(Boolean);
    if (!levels.length) return null;
    let mean = levels.reduce((s, l) => s + l.level, 0) / levels.length;
    const spread = Math.max(...levels.map(l => l.level)) - Math.min(...levels.map(l => l.level));
    // Two judges 2+ levels apart: a third judge decides, and the point takes the median of the three (11 Dec: averaging
    // a 1 and a 3 gave 2, a level neither judge chose).
    const tie = tieRatings && spread >= 2 ? evidenced(tieRatings.get(p.id) && tieRatings.get(p.id)[dim], p.excerpt) : null;
    let resolved = false;
    if (tie && levels.length === 2) { mean = [levels[0].level, levels[1].level, tie.level].sort((a, b) => a - b)[1]; resolved = true; }
    const best = levels.find(l => l.quote) || levels[0];
    const fix = levels.map(l => l.fix).find(Boolean) || '';
    return { point: p, mean, spread: resolved ? 0 : spread, resolved, levels: levels.map(l => l.level), quote: best.quote, fix, capped: levels.some(l => l.capped) };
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
  const resolvedN = rows.filter(r => r.resolved).length;
  return {
    id: dim, label: LABEL[dim], value: score / 100, percent: pct(score),
    range: judgeScores.length > 1 ? [pct(Math.min(...judgeScores)), pct(Math.max(...judgeScores))] : null,
    levels: RUBRIC[dim], distribution: { level1: dist[0], level2: dist[1], level3: dist[2], level4: dist[3] },
    reason: `${rows.length} core points rated: ${dist[3]} at level 4, ${dist[2]} at level 3, ${dist[1]} at level 2, ${dist[0]} at level 1 (100 needs level 4 on every point).${resolvedN ? ` A third judge settled ${resolvedN} point${resolvedN === 1 ? '' : 's'} where the two judges were 2+ levels apart.` : ''}${uncertain ? ` The two judges disagreed by 2+ levels on ${uncertain} (no third judge was available).` : ''}`,
    best: sorted.filter(r => r.quote).slice(0, 2).map(r => ({ time: fmtTime(r.point.start), topic: r.point.subtopic || r.point.topic, quote: r.quote, level: Math.round(r.mean) })),
    weakest: weakest.slice(0, 2).map(r => ({ time: fmtTime(r.point.start), topic: r.point.subtopic || r.point.topic, level: Math.round(r.mean), fix: r.fix })),
    improve: weakest[0] && weakest[0].fix ? `${fmtTime(weakest[0].point.start) ? `At ${fmtTime(weakest[0].point.start)} ` : ''}(${weakest[0].point.subtopic || weakest[0].point.topic}): ${weakest[0].fix}` : null,
    uncertainPoints: uncertain, resolvedPoints: resolvedN,
    // Per-point levels (final, after evidence rule and tie-break): for validation against human raters and drill-down.
    pointLevels: rows.map(r => ({ id: r.point.id, level: r.mean, judges: r.levels }))
  };
}

async function structureDim(lm, points, judges, tieBreaker = null) {
  const slices = structureSlices(lm, points);
  const prompt = structurePrompt(slices);
  const families = [];
  const ask = async (j) => {
    // 3500 tokens: with 2000 the reasoning model sometimes spent them all thinking and returned no answer (12 Dec, D01).
    for (let attempt = 0; attempt < 2; attempt++) { try { const r = await j(prompt, SYS, 3500); const c = structureChecks(r.data, slices); if (c) { families.push(r.family); return c; } } catch (_) { /* retry once */ } }
    return null;
  };
  const rs = (await Promise.all(judges.map(ask))).filter(Boolean);
  if (!rs.length) return null;
  // Two judges that split on any check (outline, recap, a topic change) or are 2+ apart on order: a third judge is
  // asked and each check takes the majority (order: the median). A split that no third judge settles counts half.
  let third = null;
  // Only one judge answered: the third judge gives the second opinion, so one misquote cannot decide structure alone.
  if (rs.length === 1 && process.env.TEACHING_V4_TIE !== 'off') {
    const extra = await ask(tieBreaker || defaultTieBreaker(families)).catch(() => null);
    if (extra) { rs.push(extra); rs.tieUsed = true; }
  }
  const splits = rs.length === 2 && (rs[0].outline !== rs[1].outline || rs[0].recap !== rs[1].recap
    || (rs[0].signposted || []).some((x, i) => x !== (rs[1].signposted || [])[i])
    || (rs[0].order != null && rs[1].order != null && Math.abs(rs[0].order - rs[1].order) >= 2));
  // (The tie-breaker never votes twice: when it already gave the second opinion, a split counts half.)
  if (splits && !rs.tieUsed && process.env.TEACHING_V4_TIE !== 'off') {
    const tb = tieBreaker || defaultTieBreaker(families);
    third = await ask(tb).catch(() => null);
  }
  const votes = third ? [...rs, third] : rs;
  const vote = (get) => { const v = votes.map(get); const yes = v.filter(Boolean).length; return votes.length === 3 ? (yes >= 2 ? 1 : 0) : yes / v.length; };
  const nB = slices.boundaries.length;
  const ords = votes.map(r => r.order).filter(x => x != null).sort((a, b) => a - b);
  const consensus = {
    outline: vote(r => r.outline), recap: vote(r => r.recap),
    transitions: nB ? Array.from({ length: nB }, (_, i) => vote(r => (r.signposted || [])[i])).reduce((s, x) => s + x, 0) / nB : null,
    order: !ords.length ? null : (ords.length === 3 ? ords[1] : ords.reduce((s, x) => s + x, 0) / ords.length)
  };
  const scores = rs.map(structureScore);
  const score = structureScore(consensus);
  const share = (k) => (consensus[k] >= 1 ? rs.length : consensus[k] <= 0 ? 0 : 1);
  const tr = consensus.transitions != null ? [consensus.transitions] : [];
  const ord = consensus.order != null ? [consensus.order] : [];
  const outlineQ = (rs.find(r => r.outlineQuote) || {}).outlineQuote, recapQ = (rs.find(r => r.recapQuote) || {}).recapQuote;
  const trQ = (rs.find(r => r.transitionQuote) || {}).transitionQuote;
  const say = (n) => n === rs.length ? 'yes' : n === 0 ? 'no' : 'judges split';
  const missing = [!share('outline') && 'Start by telling students what they will learn today and why.', !share('recap') && 'End with a one-minute recap of the main points.',
    tr.length && tr.reduce((s, x) => s + x, 0) / tr.length < 0.5 && 'When moving to a new topic, link it to the last one ("now that we have X, we need Y because...").'].filter(Boolean);
  return {
    id: 'structure', label: LABEL.structure, value: score / 100, percent: pct(score),
    range: scores.length > 1 ? [pct(Math.min(...scores)), pct(Math.max(...scores))] : null,
    levels: RUBRIC.structure,
    checks: {
      outline: say(share('outline')), recap: say(share('recap')),
      transitionsSignposted: tr.length ? `${pct(100 * tr.reduce((s, x) => s + x, 0) / tr.length)}% of ${slices.boundaries.length} topic changes` : 'no topic changes found',
      orderLevel: ord.length ? Math.round(ord.reduce((s, x) => s + x, 0) / ord.length) : null
    },
    reason: `Outline at the start: ${say(share('outline'))}. Recap at the end: ${say(share('recap'))}. ${tr.length ? `Topic changes signposted: ${pct(100 * tr.reduce((s, x) => s + x, 0) / tr.length)}% of ${slices.boundaries.length}. ` : ''}${ord.length ? `Order of points: level ${Math.round(ord.reduce((s, x) => s + x, 0) / ord.length)} of 4.` : ''}`,
    best: [outlineQ && { time: null, topic: 'Outline', quote: outlineQ }, recapQ && { time: null, topic: 'Recap', quote: recapQ }, trQ && { time: null, topic: 'Transition', quote: trQ }].filter(Boolean).slice(0, 2),
    weakest: [], improve: score < 100 ? (missing[0] || rs.map(r => r.orderProblem || r.fix).find(Boolean) || null) : null,
    tieBreaker: third ? (families[families.length - 1] || 'third judge') : null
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
  // Points where the two judges are 2+ levels apart on any dimension go to a third judge (median of three).
  let tieRatings = null, tieFamily = null;
  if (perJudge.length === 2 && process.env.TEACHING_V4_TIE !== 'off') {
    const split = points.filter(p => POINT_DIMS.some(d => {
      const a = evidenced(perJudge[0].ratings.get(p.id) && perJudge[0].ratings.get(p.id)[d], p.excerpt);
      const b = evidenced(perJudge[1].ratings.get(p.id) && perJudge[1].ratings.get(p.id)[d], p.excerpt);
      return a && b && Math.abs(a.level - b.level) >= 2;
    }));
    if (split.length) {
      const tb = deps.tieBreaker || defaultTieBreaker(perJudge.map(j => j.family));
      try { const t = await judgePoints(tb, split, type); if (t.ratings.size) { tieRatings = t.ratings; tieFamily = t.family; } } catch (_) { /* reported as uncertain */ }
    }
  }
  const quality = POINT_DIMS.map(d => dimensionFromPoints(d, points, perJudge, tieRatings)).filter(Boolean);
  const struct = await structureDim(lm, points, judges, deps.tieBreaker || null);
  const keepV3 = base.components.filter(c => ['coverage', 'material', 'pace', 'checks'].includes(c.id));
  const components = [...quality, struct, ...keepV3].filter(Boolean);
  // 8 Dec: the headline score is the plain mean of the four judged teaching dimensions only. Pace, coverage, material
  // and questions-to-class are shown beside it as measurements: they depend on the timetable, the slides and the
  // recording (unrelated slides gave material 0 to a good lecture), so averaging them in kept a superb lecture near 60.
  const teaching = components.filter(c => [...POINT_DIMS, 'structure'].includes(c.id) && c.value != null);
  return {
    available: true, version: 'teaching-v4', lectureType: type,
    judges: perJudge.map(j => j.family), tieBreaker: tieFamily, pointsRated: points.length,
    // 6 Dec stability test: with one judge a part moved up to 14 points between runs; with two, about 5.
    confidence: perJudge.length >= 2 ? 'two judges' : perJudge.length === 1 ? 'one judge only: scores can move by about 10 points between runs' : 'no judge answered',
    components,
    statementsToCheck: base.statementsToCheck,
    teachingScore: teaching.length === 4 ? pct(100 * teaching.reduce((s, c) => s + c.value, 0) / 4) : null,
    teachingScoreParts: teaching.map(c => c.id),
    profileAverage: teaching.length ? pct(100 * teaching.reduce((s, c) => s + c.value, 0) / teaching.length) : null,
    measurements: keepV3.map(c => c.id),
    method: 'Clarity, examples and depth: each core point is rated 1-4 against a written rubric by two AI judges from different companies, on the teacher\'s own words; where they are two or more levels apart a third judge decides (median of three); a level of 3 or 4 needs a verbatim quote. Level values 0/35/70/100 are averaged. Structure is four checks, each needing a quote: an outline at the start, a recap at the end, signposted topic changes, and a logical order. The teaching score is the mean of these four dimensions. Pace, coverage and material are measurements shown beside it, not part of it. Statements to double-check are confirmed by both judges\' families.',
    totalLabel: 'Teaching score: mean of clarity, examples, depth and structure. 100 needs level 4 on every core point and every structure check. A guide for the teacher, not a measure of teaching effectiveness.'
  };
}

/** Rating 1-4 shown as dots: the level whose value is nearest the percent (0/35/70/100). */
const ratingOf = (p) => (p == null ? null : p < 17.5 ? 1 : p < 52.5 ? 2 : p < 85 ? 3 : 4);

/** The shape the teacher screen draws (same keys as v2's toClientShape, so the screen needs no special case). */
function toClientShape(r) {
  if (!r || !r.available) return { available: false, version: 'teaching-v4', reason: (r && r.reason) || 'No teaching report for this input.' };
  const judged = r.components.filter(c => [...POINT_DIMS, 'structure'].includes(c.id));
  const measured = r.components.filter(c => !judged.includes(c));
  const rows = judged.map(c => ({
    key: c.id, label: c.label, kind: 'judged', rating: ratingOf(c.percent), percent: c.percent, range: c.range || null,
    finding: c.reason,
    checks: c.checks || null,
    evidence: (c.best || []).map(b => ({ where: b.time || null, quote: b.quote, note: b.topic || null })),
    weakest: (c.weakest || []).map(w => ({ where: w.time || null, topic: w.topic, fix: w.fix })),
    improvement: c.improve || null,
    levels: c.levels || null,
    // Per-point final levels (unit id -> 1..4): links how each point was explained to how students answered it.
    pointLevels: Array.isArray(c.pointLevels) ? c.pointLevels.map(p => ({ id: p.id, level: p.level })) : null
  }));
  const measures = measured.map(c => ({
    key: c.id, label: c.label, kind: 'measured', rating: null, percent: c.value == null ? null : Math.round(100 * c.value),
    finding: c.reason || '', evidence: (c.evidence || []).map(e => ({ where: e.time || null, quote: e.quote, note: e.note || null })), improvement: null
  }));
  const byScore = [...rows].sort((a, b) => b.percent - a.percent);
  const st = r.statementsToCheck || {};
  return {
    available: true, version: 'teaching-v4', overall: r.teachingScore != null ? r.teachingScore : r.profileAverage,
    lectureType: r.lectureType, pointsRated: r.pointsRated,
    confidence: (r.judges || []).length >= 2 ? 'HIGH' : 'MEDIUM',
    confidenceReason: (r.judges || []).length >= 2 ? `two AI judges from different companies agreed within the ranges shown${r.tieBreaker ? `; a third (${r.tieBreaker}) settled the points where they were 2+ levels apart` : ''}; ${r.pointsRated} core points rated` : r.confidence,
    dimensions: [...rows, ...measures],
    strengths: byScore.filter(d => d.percent >= 70 && d.evidence.length).slice(0, 2).map(d => `${d.label}: "${d.evidence[0].quote}"${d.evidence[0].where ? ` (${d.evidence[0].where})` : ''}`),
    improvements: byScore.slice().reverse().filter(d => d.percent < 100 && d.improvement).slice(0, 2).map(d => d.improvement),
    statementsToCheck: { checked: st.checked || 0, unchecked: st.unchecked || 0, flags: (st.flags || []).slice(0, 5), note: st.note || st.unavailable || null },
    method: r.method, caveat: r.totalLabel
  };
}

module.exports = { _internal: { defaultJudges, structurePrompt, structureDim, SYS }, toClientShape, teachingReportV4, corePoints, lectureType, quoteInExcerpt, evidenced, dimensionFromPoints, structureSlices, structureChecks, structureScore, RUBRIC, LEVEL_VALUE };
