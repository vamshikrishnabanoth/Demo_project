/**
 * Management insights (12 Dec): "Is what our teachers teach reaching our students, and where should we help?"
 *
 * Read-only aggregation over Quiz + Result + User, plus the lecture reading saved on disk (lecture-model cache,
 * which also holds the teaching report). No new tables; nothing here writes.
 *
 * Ground rules (docs/MANAGEMENT_DASHBOARD.md):
 *  - No teacher rankings. Lectures are listed by date, never sorted by a score.
 *  - A group smaller than MIN_GROUP students shows "not enough data", not a number.
 *  - Quiz results describe how a class understood a topic; they are never a verdict on the teacher.
 *  - Sections are compared only on the same questions (same quiz or same template); otherwise "not comparable".
 *  - Management sees a teaching summary (overall + four parts); the teacher sees their full report.
 *
 * Everything below `build*` is a pure function of plain rows, so it is tested without a database.
 */

const MIN_GROUP = 5;
const DAY = 86400000;

const pct = (c, n) => (n ? Math.round((100 * c) / n) : null);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function answersOf(r) {
  let a = r.answers;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (_) { a = []; } }
  return Array.isArray(a) ? a : [];
}
function questionsOf(q) {
  let a = q.questions;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (_) { a = []; } }
  return Array.isArray(a) ? a.filter(Boolean) : [];
}
const isCorrect = (a) => a && (a.isCorrect === true || a.isCorrect === 'true' || a.isCorrect === 1);

/** "CSE 3-A": branch, year and section of a student; null when the student has none recorded. */
function groupOf(student) {
  if (!student) return null;
  const b = String(student.studentBranch || '').trim().toUpperCase();
  const y = String(student.year || '').trim();
  const s = String(student.section || '').trim().toUpperCase();
  if (!b && !s) return null;
  return `${b || '?'}${y ? ' ' + y : ''}${s ? '-' + s : ''}`;
}

/** Topic of a question: the lecture reading's topic, else the question's or the quiz's own. */
function topicOf(q, quiz) {
  const src = (q && q.lectureSource) || {};
  return String(src.topic || q.topic || (quiz && quiz.topic) || (quiz && quiz.title) || 'Untitled').trim();
}
function subtopicOf(q) {
  const src = (q && q.lectureSource) || {};
  return String(src.subtopic || q.subtopic || '').trim() || null;
}

/** Index of the chosen option (text match, or letter A-D), or -1. */
function optionIndex(q, selected) {
  const opts = Array.isArray(q.options) ? q.options.map(o => (typeof o === 'string' ? o : (o && (o.text || o.label)) || String(o))) : [];
  const s = String(selected || '').trim();
  if (!s) return -1;
  let i = opts.findIndex(o => String(o).trim() === s);
  if (i >= 0) return i;
  const m = /^\(?([A-Da-d])[).:]?$/.exec(s);
  if (m) return m[1].toUpperCase().charCodeAt(0) - 65;
  i = opts.findIndex(o => norm(o) === norm(s));
  return i;
}

/**
 * Flattens results into one row per answered question:
 * { quizId, qIndex, studentId, group, topic, subtopic, difficulty, correct, at, option }
 */
function flatten(quizzes, results) {
  const byId = new Map(quizzes.map(q => [q.id, { quiz: q, qs: questionsOf(q) }]));
  const rows = [];
  for (const r of results) {
    const entry = byId.get(r.quizId);
    if (!entry) continue;
    const group = groupOf(r.student);
    const at = new Date(r.completedAt || r.startedAt || entry.quiz.createdAt).getTime();
    answersOf(r).forEach((a, pos) => {
      const i = Number.isInteger(Number(a && a.questionIndex)) && a.questionIndex !== null && a.questionIndex !== '' ? Number(a.questionIndex) : pos;
      const q = entry.qs[i];
      if (!q) return;
      rows.push({
        quizId: r.quizId, qIndex: i, studentId: r.studentId, group, at,
        topic: topicOf(q, entry.quiz), subtopic: subtopicOf(q),
        difficulty: String(q.difficulty || 'Medium'),
        correct: isCorrect(a), option: optionIndex(q, a && a.selectedOption)
      });
    });
  }
  return rows;
}

/** correct/attempts and distinct students for a set of rows; pct is null below MIN_GROUP students. */
function measure(rows) {
  const students = new Set(rows.map(r => r.studentId));
  const c = rows.filter(r => r.correct).length;
  const enough = students.size >= MIN_GROUP;
  return { understanding: enough ? pct(c, rows.length) : null, attempts: rows.length, students: students.size, enough };
}

function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) { const k = key(r); if (k == null) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
}

const weekStart = (t) => { const d = new Date(t); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };

/** Weekly understanding of a set of rows (weeks with too few students are null). */
function weekly(rows, weeks, now) {
  const out = [];
  const first = weekStart(now - (weeks - 1) * 7 * DAY);
  const byW = groupBy(rows, r => weekStart(r.at));
  for (let i = 0; i < weeks; i++) {
    const w = weekStart(new Date(first).getTime() + i * 7 * DAY);
    const m = measure(byW.get(w) || []);
    out.push({ week: w, understanding: m.understanding, students: m.students });
  }
  return out;
}

/**
 * Overview (screens A + E): sections, the section x topic map, hardest topics, alerts and weekly trends.
 */
function buildOverview({ quizzes, results, now = Date.now(), weeks = 12 }) {
  const rows = flatten(quizzes, results);
  const quizById = new Map(quizzes.map(q => [q.id, q]));
  const grouped = rows.filter(r => r.group);
  const byGroup = groupBy(grouped, r => r.group);
  const byTopic = groupBy(rows, r => r.topic);

  const sections = [...byGroup.entries()].map(([g, rs]) => {
    const quizIds = new Set(rs.map(r => r.quizId));
    const last = Math.max(...rs.map(r => r.at));
    return { section: g, quizzes: quizIds.size, ...measure(rs), lastQuizAt: new Date(last).toISOString(), trend: weekly(rs, weeks, now) };
  }).sort((a, b) => a.section.localeCompare(b.section));

  // Map: topics taught to 1+ section with enough students somewhere; cells below MIN_GROUP stay null.
  const topics = [...byTopic.keys()].sort();
  const cells = {};
  for (const t of topics) {
    cells[t] = {};
    for (const [g, rs] of groupBy((byTopic.get(t) || []).filter(r => r.group), r => r.group)) cells[t][g] = measure(rs);
  }

  const topicStats = topics.map(t => {
    const rs = byTopic.get(t);
    const secs = new Set(rs.filter(r => r.group).map(r => r.group));
    return { topic: t, ...measure(rs), sections: secs.size, quizzes: new Set(rs.map(r => r.quizId)).size };
  });
  const hardestTopics = topicStats.filter(t => t.enough && t.attempts >= 10).sort((a, b) => a.understanding - b.understanding).slice(0, 10);

  const alerts = [];
  // A topic below 40% in two or more sections.
  for (const t of topics) {
    const low = Object.entries(cells[t]).filter(([, m]) => m.enough && m.understanding < 40).map(([g, m]) => `${g} (${m.understanding}%)`);
    if (low.length >= 2) alerts.push({ kind: 'topic_low', severity: 'high', topic: t, text: `"${t}" is below 40% correct in ${low.length} sections: ${low.join(', ')}.` });
  }
  for (const s of sections) {
    // A drop of 15+ points: the last three quizzes against the three before, for this section.
    const perQuiz = [...groupBy(byGroup.get(s.section), r => r.quizId).entries()]
      .map(([id, rs]) => ({ at: Math.min(...rs.map(r => r.at)), m: measure(rs), title: (quizById.get(id) || {}).title }))
      .filter(x => x.m.enough).sort((a, b) => a.at - b.at);
    if (perQuiz.length >= 6) {
      const avg = (xs) => Math.round(xs.reduce((n, x) => n + x.m.understanding, 0) / xs.length);
      const before = avg(perQuiz.slice(-6, -3)), after = avg(perQuiz.slice(-3));
      if (before - after >= 15) alerts.push({ kind: 'section_drop', severity: 'high', section: s.section, text: `${s.section} dropped from ${before}% to ${after}% correct over its last 3 quizzes.` });
    }
    const idle = Math.floor((now - new Date(s.lastQuizAt).getTime()) / DAY);
    if (idle >= 21) alerts.push({ kind: 'section_idle', severity: 'low', section: s.section, text: `${s.section} has had no quiz for ${idle} days.` });
  }
  // A question most students answer wrong in a way that names one mistake: one wrong option picked by 40%+.
  // Runs of the same saved quiz count as one question (otherwise one question gives one alert per section).
  const famOf = (id) => { const q = quizById.get(id); return (q && (q.templateId || q.id)) || id; };
  for (const [k, rs] of groupBy(rows, r => `${famOf(r.quizId)}#${r.qIndex}`)) {
    const m = measure(rs);
    if (!m.enough) continue;
    const wrong = rs.filter(r => !r.correct && r.option >= 0);
    for (const [opt, xs] of groupBy(wrong, r => r.option)) {
      if (xs.length / rs.length < 0.4) continue;
      const qi = Number(k.split('#').pop());
      const runs = [...new Set(rs.map(r => r.quizId))];
      const latest = runs.map(id => quizById.get(id)).filter(Boolean).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || {};
      const secs = new Set(rs.filter(r => r.group).map(r => r.group)).size;
      alerts.push({ kind: 'misconception', severity: 'medium', quizId: latest.id || runs[0], questionIndex: qi, topic: rs[0].topic,
        text: `${Math.round(100 * xs.length / rs.length)}% chose option ${String.fromCharCode(65 + Number(opt))} on question ${qi + 1} of "${latest.title || 'a quiz'}" (${rs[0].topic})${runs.length > 1 ? `, across ${runs.length} runs in ${secs} section${secs === 1 ? '' : 's'}` : ''}: one shared mistake.` });
    }
  }

  const all = measure(rows);
  return {
    minGroup: MIN_GROUP,
    totals: { quizzes: new Set(rows.map(r => r.quizId)).size, responses: new Set(results.map(r => `${r.quizId}#${r.studentId}`)).size, students: all.students, sections: sections.length, understanding: all.understanding, ungrouped: rows.length - grouped.length },
    sections, heatmap: { topics, sections: sections.map(s => s.section), cells }, topicStats, hardestTopics,
    alerts: alerts.sort((a, b) => ({ high: 0, medium: 1, low: 2 }[a.severity] - { high: 0, medium: 1, low: 2 }[b.severity])),
    trend: weekly(rows, weeks, now)
  };
}

/**
 * Question insight (screen D): per question, share correct (difficulty), discrimination (top 27% minus bottom 27% of
 * the quiz's scorers) and how often each option was picked. Distractors picked by under 5% are flagged.
 */
function buildItems({ quiz, results }) {
  const qs = questionsOf(quiz);
  const rows = flatten([quiz], results);
  const totals = new Map();
  for (const r of rows) totals.set(r.studentId, (totals.get(r.studentId) || 0) + (r.correct ? 1 : 0));
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const k = Math.max(1, Math.round(ranked.length * 0.27));
  const top = new Set(ranked.slice(0, k)), bottom = new Set(ranked.slice(-k));
  const byQ = groupBy(rows, r => r.qIndex);
  const items = qs.map((q, i) => {
    const rs = byQ.get(i) || [];
    const m = measure(rs);
    const share = (set) => { const xs = rs.filter(r => set.has(r.studentId)); return xs.length ? xs.filter(r => r.correct).length / xs.length : null; };
    const disc = ranked.length >= 2 * MIN_GROUP && share(top) != null && share(bottom) != null ? Math.round(100 * (share(top) - share(bottom))) / 100 : null;
    const opts = (Array.isArray(q.options) ? q.options : []).map((o, j) => {
      const n = rs.filter(r => r.option === j).length;
      // Option shares follow the same small-group rule as every other number.
      return { label: String.fromCharCode(65 + j), text: typeof o === 'string' ? o : (o && (o.text || o.label)) || String(o), picked: m.enough && rs.length ? Math.round(100 * n / rs.length) : null };
    });
    const correctIdx = optionIndex(q, q.correctAnswer || q.correct_answer);
    const flags = [];
    if (m.enough && disc != null && disc < 0) flags.push('Weaker students did better than stronger ones: check the answer key and wording.');
    if (m.enough && m.understanding != null && m.understanding < 30) flags.push('Most of the class missed this: the topic may need a revisit, or the question may be unclear.');
    if (m.enough) opts.forEach((o, j) => { if (j !== correctIdx && o.picked < 5) flags.push(`Option ${o.label} is almost never chosen (${o.picked}%): it does not test a real mistake.`); });
    const rationale = Array.isArray(q.distractorRationale) ? q.distractorRationale : [];
    return {
      index: i, question: String(q.questionText || q.question || '').slice(0, 400), topic: topicOf(q, quiz), subtopic: subtopicOf(q),
      difficulty: q.difficulty || 'Medium', correctOption: correctIdx >= 0 ? String.fromCharCode(65 + correctIdx) : null,
      ...m, discrimination: disc, options: opts, flags,
      misconceptions: rationale.slice(0, 4).map(x => (typeof x === 'string' ? x : x && (x.rationale || x.reason || x.misconception)) || null).filter(Boolean),
      lectureTime: (q.lectureSource && q.lectureSource.time) || null
    };
  });
  const bySection = [...groupBy(rows.filter(r => r.group), r => r.group).entries()].map(([g, rs]) => ({ section: g, ...measure(rs) }));
  return { quizId: quiz.id, title: quiz.title, createdAt: quiz.createdAt, students: ranked.length, minGroup: MIN_GROUP, items, bySection };
}

/**
 * Same questions across sections (screen C). Quizzes are grouped by their template (a live run cloned from a saved
 * quiz shares its questions); only groups seen by 2+ sections with enough students each are comparable.
 */
function buildCompare({ quizzes, results, lectureOf = () => null }) {
  const famOf = (q) => q.templateId || q.id;
  const fam = groupBy(quizzes, famOf);
  const rows = flatten(quizzes, results).filter(r => r.group);
  const quizFam = new Map(quizzes.map(q => [q.id, famOf(q)]));
  const out = [];
  for (const [key, qs] of fam) {
    const rs = rows.filter(r => quizFam.get(r.quizId) === key);
    const bySec = groupBy(rs, r => r.group);
    const secs = [...bySec.entries()].map(([g, x]) => ({ section: g, ...measure(x), teacher: teacherOfRows(x, qs) })).filter(s => s.enough);
    if (secs.length < 2) continue;
    const topics = [...new Set(rs.map(r => r.topic))].sort();
    const table = topics.map(t => ({ topic: t, sections: Object.fromEntries(secs.map(s => [s.section, measure(bySec.get(s.section).filter(r => r.topic === t))])) }));
    // Facts from the lecture readings (minutes on a topic), never a judgement.
    const facts = [];
    for (const t of topics) {
      const vals = secs.map(s => ({ s: s.section, m: table.find(x => x.topic === t).sections[s.section] })).filter(x => x.m.enough);
      if (vals.length < 2) continue;
      vals.sort((a, b) => a.m.understanding - b.m.understanding);
      const lo = vals[0], hi = vals[vals.length - 1];
      if (hi.m.understanding - lo.m.understanding >= 15) {
        const lmLo = lectureOf(lo.s, key, t), lmHi = lectureOf(hi.s, key, t);
        const mins = (x) => (x && x.minutes != null ? `${x.minutes} min` : null);
        const timeNote = mins(lmLo) && mins(lmHi) && lmLo.minutes !== lmHi.minutes ? ` The lecture for ${lo.s} spent ${mins(lmLo)} on it, against ${mins(lmHi)} for ${hi.s}.` : '';
        facts.push(`${lo.s} scored ${lo.m.understanding}% on "${t}", ${hi.s} ${hi.m.understanding}%.${timeNote}`);
      }
    }
    const head = qs.find(q => q.id === key) || qs[0];
    out.push({ key, title: head.title, runs: qs.length, sections: secs, topics: table, facts });
  }
  return out;
}
function teacherOfRows(rows, qs) {
  const ids = new Set(rows.map(r => r.quizId));
  const names = [...new Set(qs.filter(q => ids.has(q.id)).map(q => (q.createdBy && q.createdBy.name) || null).filter(Boolean))];
  return names.join(', ') || null;
}

/** Minutes the lecture spent on a topic: segments whose topics name it (by word overlap). */
function minutesOnTopic(lm, topic) {
  if (!lm || !Array.isArray(lm.segments)) return null;
  const t = new Set(norm(topic).split(' ').filter(w => w.length > 3));
  if (!t.size) return null;
  let sec = 0, hit = false;
  for (const s of lm.segments) {
    const words = new Set(norm([s.title, ...(s.topics || [])].join(' ')).split(' '));
    const overlap = [...t].filter(w => words.has(w)).length / t.size;
    if (overlap >= 0.5 && Number.isFinite(s.start) && Number.isFinite(s.end)) { sec += Math.max(0, s.end - s.start); hit = true; }
  }
  return hit ? Math.round(sec / 60) : null;
}

/** Teaching summary for management (overall + four parts) or the teacher's full report. */
function teachingSummary(lm, full) {
  const t = lm && lm.teaching;
  if (!t || !t.available) return null;
  // The score is the mean of the four judged parts; measured extras (pace, checks) are not part of it.
  const scored = (t.dimensions || []).filter(d => d.kind === 'judged' || ['clarity', 'examples', 'depth', 'structure'].includes(d.key));
  const dims = scored.filter(d => d.percent != null).map(d => ({ key: d.key, label: d.label, percent: d.percent }));
  const base = { overall: t.overall, confidence: t.confidence, lectureType: t.lectureType, dimensions: dims };
  if (!full) return base;
  return { ...base, strengths: t.strengths || [], improvements: t.improvements || [], statementsToCheck: t.statementsToCheck || [],
    evidence: scored.map(d => ({ key: d.key, label: d.label, evidence: (d.evidence || []).slice(0, 2), improvement: d.improvement || null })) };
}

/**
 * Topic search (screen B): every class whose questions or lecture reading match the query: who taught it, when, how
 * (segments with time and delivery, units with depth), the teacher's own words, and how each section answered.
 */
function buildTopicSearch({ query, quizzes, results, lectureById = () => null, fullTeaching = false }) {
  const qn = norm(query);
  if (qn.length < 2) return { query, classes: [] };
  const words = qn.split(' ').filter(Boolean);
  const matches = (s) => { const n = norm(s); return words.every(w => n.includes(w)); };
  const rows = flatten(quizzes, results);
  // Runs of one saved quiz (one per section) are one class: one card, with every section that took it.
  const fams = groupBy(quizzes, q => q.templateId || q.id);
  const classes = [];
  for (const [, runs] of fams) {
    const quiz = runs.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
    const qs = questionsOf(quiz);
    const lmIds = [...new Set(qs.map(q => q.lectureSource && q.lectureSource.lectureModelId).filter(Boolean))];
    const lm = lmIds.length ? lectureById(lmIds[0]) : null;
    const qHits = qs.map((q, i) => ({ q, i })).filter(({ q }) => matches(`${topicOf(q, quiz)} ${subtopicOf(q) || ''} ${q.questionText || q.question || ''}`));
    // The lecture points the matching questions were written from, plus any point or segment that names the topic.
    const hitUnits = new Set(qHits.map(({ q }) => q.lectureSource && q.lectureSource.unitId).filter(Boolean));
    const units = lm && Array.isArray(lm.units) ? lm.units.filter(u => hitUnits.has(u.id) || matches(`${u.topic} ${u.subtopic} ${u.statement || ''}`)) : [];
    const unitIds = new Set(units.map(u => u.id));
    const segs = lm && Array.isArray(lm.segments) ? lm.segments.filter(s => (s.unitIds || []).some(id => unitIds.has(id)) || matches(`${s.title} ${(s.topics || []).join(' ')} ${s.description || ''}`)) : [];
    if (!qHits.length && !segs.length && !units.length && !matches(quiz.title)) continue;
    const idx = new Set(qHits.map(x => x.i));
    const runIds = new Set(runs.map(r => r.id));
    const rs = rows.filter(r => runIds.has(r.quizId) && (idx.size ? idx.has(r.qIndex) : true));
    const teachers = [...new Set(runs.map(r => r.createdBy && r.createdBy.name).filter(Boolean))];
    const dates = runs.map(r => new Date(r.createdAt).getTime());
    classes.push({
      quizId: quiz.id, title: quiz.title, date: new Date(Math.max(...dates)).toISOString(), firstDate: new Date(Math.min(...dates)).toISOString(), runs: runs.length,
      teacher: teachers.join(', ') || null,
      lecture: lm ? { title: lm.title, duration: lm.durationLabel || null, style: lm.teachingStyle ? (lm.teachingStyle.label || lm.teachingStyle.primary || null) : null } : null,
      taught: segs.slice(0, 6).map(s => ({ time: s.time || null, title: s.title, delivery: s.delivery || null })),
      points: units.slice(0, 6).map(u => ({ subtopic: u.subtopic, depth: u.depth || null, quote: u.quote ? String(u.quote).slice(0, 220) : null, example: u.teacherExample ? String(u.teacherExample).slice(0, 160) : null })),
      questions: qHits.length,
      understanding: measure(rs),
      bySection: [...groupBy(rs.filter(r => r.group), r => r.group).entries()].map(([g, x]) => ({ section: g, ...measure(x) })).sort((a, b) => a.section.localeCompare(b.section)),
      teaching: teachingSummary(lm, fullTeaching)
    });
  }
  classes.sort((a, b) => new Date(b.date) - new Date(a.date));
  return { query, classes };
}

/** Lectures with a reading (screen F for a teacher; summaries for management). Listed by date, never by score. */
function buildLectures({ quizzes, results, lectureById = () => null, fullTeaching = false }) {
  const rows = flatten(quizzes, results);
  const seen = new Map();
  for (const quiz of quizzes) {
    const id = questionsOf(quiz).map(q => q.lectureSource && q.lectureSource.lectureModelId).find(Boolean);
    if (!id) continue;
    const cur = seen.get(id) || { lectureId: id, quizIds: [], teacher: (quiz.createdBy && quiz.createdBy.name) || null, date: quiz.createdAt };
    cur.quizIds.push(quiz.id);
    if (new Date(quiz.createdAt) < new Date(cur.date)) cur.date = quiz.createdAt;
    seen.set(id, cur);
  }
  return [...seen.values()].map(x => {
    const lm = lectureById(x.lectureId);
    const rs = rows.filter(r => x.quizIds.includes(r.quizId));
    const byTopic = [...groupBy(rs, r => r.topic).entries()].map(([t, y]) => ({ topic: t, ...measure(y) }));
    return { ...x, title: lm ? lm.title : null, duration: lm ? lm.durationLabel || null : null,
      teaching: teachingSummary(lm, fullTeaching), understanding: measure(rs), topics: byTopic };
  }).sort((a, b) => new Date(b.date) - new Date(a.date));
}

module.exports = { MIN_GROUP, buildOverview, buildItems, buildCompare, buildTopicSearch, buildLectures, minutesOnTopic, teachingSummary,
  _internal: { flatten, measure, groupOf, topicOf, optionIndex, weekly, weekStart } };
