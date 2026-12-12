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
      const src = q.lectureSource || {};
      const tt = Number(a && a.timeTaken);
      rows.push({
        quizId: r.quizId, qIndex: i, studentId: r.studentId, group, at,
        topic: topicOf(q, entry.quiz), subtopic: subtopicOf(q),
        difficulty: String(q.difficulty || 'Medium'),
        correct: isCorrect(a), option: optionIndex(q, a && a.selectedOption),
        lmId: src.lectureModelId || null, unitId: src.unitId || null,
        teacherId: entry.quiz.createdById || null, teacher: (entry.quiz.createdBy && entry.quiz.createdBy.name) || null,
        time: Number.isFinite(tt) && tt > 0 ? tt : null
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
      const qObj = questionsOf(latest)[qi] || {};
      const optText = (Array.isArray(qObj.options) ? qObj.options : [])[Number(opt)];
      alerts.push({ kind: 'misconception', severity: 'medium', quizId: latest.id || runs[0], questionIndex: qi, topic: rs[0].topic,
        share: Math.round(100 * xs.length / rs.length), question: String(qObj.questionText || qObj.question || '').slice(0, 300),
        wrongOption: optText == null ? null : (typeof optText === 'string' ? optText : optText.text || String(optText)),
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


/** Spearman rank correlation of paired values (null below 5 pairs). */
function spearman(xs, ys) {
  const n = xs.length;
  if (n < 5) return null;
  const rank = (v) => { const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]); const r = new Array(n); let i = 0;
    while (i < n) { let j = i; while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1; i = j + 1; } return r; };
  const rx = rank(xs), ry = rank(ys);
  const mx = rx.reduce((a, b) => a + b, 0) / n, my = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx && dy ? Math.round(100 * num / Math.sqrt(dx * dy)) / 100 : null;
}

const LEVEL_NAME = { 1: 'only named or confusing', 2: 'stated, no why', 3: 'clear with the why', 4: 'clear, why, and connected' };

/**
 * Teaching meets learning. Every question written from a lecture names the point (unit) it came from, and the teaching
 * report rated how that point was explained (clarity, examples, depth: levels 1-4). So for each taught point we have
 * how it was explained and how students answered questions on it. Grouped across points, this shows whether points
 * explained better were understood better, by explanation level, depth, delivery (demo / conceptual / example),
 * whether the teacher gave their own example, and minutes spent. It is an association across points, not proof of cause.
 */
function buildTeachingLearning({ quizzes, results, lectureById = () => null }) {
  const rows = flatten(quizzes, results).filter(r => r.lmId && r.unitId);
  const lms = new Map();
  const lmOf = (id) => { if (!lms.has(id)) lms.set(id, lectureById(id) || null); return lms.get(id); };
  const points = [];
  // One point per lecture point and teacher (two teachers may use the same lecture with their own classes).
  for (const [k, rs] of groupBy(rows, r => `${r.lmId}#${r.unitId}#${r.teacherId || ''}`)) {
    const m = measure(rs);
    if (!m.enough) continue;
    const [lmId, unitId] = k.split('#');
    const lm = lmOf(lmId);
    if (!lm) continue;
    const unit = (lm.units || []).find(u => u.id === unitId) || null;
    const seg = (lm.segments || []).find(sg => (sg.unitIds || []).includes(unitId)) || null;
    const levelOf = (key) => {
      const d = ((lm.teaching && lm.teaching.dimensions) || []).find(x => x.key === key);
      const p = d && Array.isArray(d.pointLevels) ? d.pointLevels.find(x => x.id === unitId) : null;
      return p && p.level != null ? Number(p.level) : null;
    };
    points.push({
      lectureId: lmId, lecture: lm.title || null, unitId, teacherId: rs[0].teacherId, teacher: rs[0].teacher, topic: (unit && unit.topic) || rs[0].topic, subtopic: (unit && unit.subtopic) || rs[0].subtopic,
      time: seg ? seg.time || null : null, delivery: seg ? seg.delivery || null : null,
      minutes: seg && Number.isFinite(seg.start) && Number.isFinite(seg.end) ? Math.round((seg.end - seg.start) / 6) / 10 : null,
      depth: unit ? unit.depth || null : null, example: Boolean(unit && unit.teacherExample), shown: unit ? unit.source === 'BOTH' : null,
      clarity: levelOf('clarity'), examples: levelOf('examples'), depthLevel: levelOf('depth'),
      quote: unit && unit.quote ? String(unit.quote).slice(0, 200) : null,
      ...m
    });
  }
  // Each point counts once (its own share correct), so a point answered by 200 students does not outweigh the rest.
  const summarise = (key, label, order) => {
    const by = groupBy(points.filter(p => p[key] != null), p => (typeof p[key] === 'number' ? Math.round(p[key]) : p[key]));
    const out = [...by.entries()].map(([v, ps]) => ({ value: v, label: label(v), points: ps.length, understanding: Math.round(ps.reduce((n, p) => n + p.understanding, 0) / ps.length) }));
    return order ? out.sort((a, b) => order(a.value) - order(b.value)) : out;
  };
  const DEPTH_ORDER = { MENTIONED: 0, DEFINED: 1, EXPLAINED: 2, DEMONSTRATED: 3, APPLIED: 4, DERIVED: 4 };
  const rated = points.filter(p => p.clarity != null);
  const groups = {
    clarity: summarise('clarity', v => `Level ${v}: ${LEVEL_NAME[v] || ''}`, v => v),
    examples: summarise('examples', v => `Level ${v}`, v => v),
    depthLevel: summarise('depthLevel', v => `Level ${v}`, v => v),
    depth: summarise('depth', v => String(v).toLowerCase(), v => (DEPTH_ORDER[v] != null ? DEPTH_ORDER[v] : 9)),
    delivery: summarise('delivery', v => String(v).toLowerCase()),
    example: summarise('example', v => (v ? "teacher gave their own example" : 'no example of their own')),
    shown: summarise('shown', v => (v ? 'said and shown on a slide' : 'said only'))
  };
  const withEx = points.filter(p => p.examples != null), withMin = points.filter(p => p.minutes != null);
  const corrN = { clarity: rated.length, examples: withEx.length, minutes: withMin.length };
  const corr = {
    clarity: spearman(rated.map(p => p.clarity), rated.map(p => p.understanding)),
    examples: spearman(points.filter(p => p.examples != null).map(p => p.examples), points.filter(p => p.examples != null).map(p => p.understanding)),
    minutes: spearman(points.filter(p => p.minutes != null).map(p => p.minutes), points.filter(p => p.minutes != null).map(p => p.understanding))
  };
  // Where to help: a weakly explained point that students also missed (revisit the explanation), and a well explained
  // point that students still missed (look elsewhere: prerequisites, the question, practice).
  const revisit = rated.filter(p => p.clarity <= 2.5 && p.understanding < 50).sort((a, b) => a.understanding - b.understanding).slice(0, 10);
  const otherCause = rated.filter(p => p.clarity >= 3 && p.understanding < 50).sort((a, b) => a.understanding - b.understanding).slice(0, 10);
  // Per teacher, in one sentence: points they explained clearly (level 3-4) vs briefly (1-2), share correct on each.
  const byTeacher = [...groupBy(rated, p => p.teacher || 'Unknown').entries()].map(([name, ps]) => {
    const avg = (xs) => (xs.length ? Math.round(xs.reduce((n, p) => n + p.understanding, 0) / xs.length) : null);
    const clear = ps.filter(p => p.clarity >= 3), brief = ps.filter(p => p.clarity < 3);
    return { teacher: name, points: ps.length, clear: avg(clear), clearPoints: clear.length, brief: avg(brief), briefPoints: brief.length };
  }).sort((a, b) => a.teacher.localeCompare(b.teacher));
  return { points: points.length, ratedPoints: rated.length, groups, correlation: corr, correlationN: corrN, revisit, otherCause, byTeacher,
    note: 'Each taught point counts once. Points with fewer than 5 students are left out. An association across points, not proof that one causes the other.' };
}

/**
 * Students: participation per section (students who took at least one quiz / registered students), students who
 * need support (3+ quizzes, under 40% overall, or falling 20+ points between their first and last three quizzes), and
 * answers given in under 5 seconds that were wrong (likely guessing).
 */
function buildStudents({ quizzes, results, sectionSizes = {} }) {
  const rows = flatten(quizzes, results);
  const info = new Map(results.map(r => [r.studentId, r.student || {}]));
  const bySec = groupBy(rows.filter(r => r.group), r => r.group);
  const participation = [...new Set([...Object.keys(sectionSizes), ...bySec.keys()])].sort().map(g => {
    const rs = bySec.get(g) || [];
    const took = new Set(rs.map(r => r.studentId)).size;
    const size = sectionSizes[g] || null;
    const quizIds = new Set(rs.map(r => r.quizId));
    // Average share of the section that took each quiz the section was given.
    const perQuiz = [...groupBy(rs, r => r.quizId).values()].map(x => new Set(x.map(r => r.studentId)).size);
    return { section: g, registered: size, tookAny: took, quizzes: quizIds.size,
      participation: size ? Math.min(100, Math.round(100 * took / size)) : null,
      avgPerQuiz: size && perQuiz.length ? Math.min(100, Math.round(100 * perQuiz.reduce((a, b) => a + b, 0) / perQuiz.length / size)) : null };
  });
  const support = [];
  for (const [sid, rs] of groupBy(rows, r => r.studentId)) {
    const perQuiz = [...groupBy(rs, r => r.quizId).entries()].map(([id, x]) => ({ at: Math.min(...x.map(r => r.at)), p: x.filter(r => r.correct).length / x.length })).sort((a, b) => a.at - b.at);
    if (perQuiz.length < 3) continue;
    const overall = Math.round(100 * rs.filter(r => r.correct).length / rs.length);
    const avg = (xs) => Math.round(100 * xs.reduce((n, x) => n + x.p, 0) / xs.length);
    const first = avg(perQuiz.slice(0, 3)), last = avg(perQuiz.slice(-3));
    const reasons = [];
    if (overall < 40) reasons.push(`${overall}% correct over ${perQuiz.length} quizzes`);
    if (perQuiz.length >= 6 && first - last >= 20) reasons.push(`fell from ${first}% to ${last}%`);
    if (!reasons.length) continue;
    // Topics this student missed most (2+ answers on the topic).
    const weak = [...groupBy(rs, r => r.topic).entries()].map(([t, x]) => ({ t, n: x.length, p: x.filter(r => r.correct).length / x.length }))
      .filter(x => x.n >= 2).sort((a, b) => a.p - b.p).slice(0, 3).map(x => `${x.t} (${Math.round(100 * x.p)}%)`);
    const st = info.get(sid) || {};
    support.push({ studentId: sid, name: st.name || st.username || null, roll: st.username || null, section: groupOf(st), quizzes: perQuiz.length, overall, reasons, weakTopics: weak });
  }
  support.sort((a, b) => a.overall - b.overall);
  const timed = rows.filter(r => r.time != null);
  const fastWrong = timed.filter(r => r.time < 5 && !r.correct).length;
  return {
    participation, support: support.slice(0, 200), supportCount: support.length,
    supportBySection: [...groupBy(support, x => x.section || 'No section').entries()].map(([g, xs]) => ({ section: g, students: xs.length })).sort((a, b) => b.students - a.students),
    speed: timed.length ? { answers: timed.length, medianSeconds: (() => { const v = timed.map(r => r.time).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; })(), fastWrongShare: Math.round(100 * fastWrong / timed.length) } : null
  };
}

/**
 * Teachers: one profile each, alphabetical (never ranked): lectures and quizzes, sections and students reached, how
 * their classes answered, the quiz difficulty mix (an easy quiz makes any class look good), the delivery-score parts
 * over time (first vs latest lecture), how teaching time was spent (conceptual / demo / example ...), and checks for
 * understanding and pace from the teaching report.
 */
function buildTeachers({ quizzes, results, lectureById = () => null, fullTeaching = false }) {
  const rows = flatten(quizzes, results);
  const out = [];
  for (const [tid, qs] of groupBy(quizzes, q => q.createdById || (q.createdBy && q.createdBy.name) || 'unknown')) {
    const name = (qs[0].createdBy && qs[0].createdBy.name) || 'Unknown';
    const ids = new Set(qs.map(q => q.id));
    const rs = rows.filter(r => ids.has(r.quizId));
    const mix = { Easy: 0, Medium: 0, Hard: 0 };
    for (const q of qs) for (const x of questionsOf(q)) { const d = String(x.difficulty || 'Medium'); const k = /easy/i.test(d) ? 'Easy' : /hard/i.test(d) ? 'Hard' : 'Medium'; mix[k]++; }
    const totalQ = mix.Easy + mix.Medium + mix.Hard;
    const lectures = [];
    const seenLm = new Set();
    for (const q of qs.slice().sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))) {
      const id = questionsOf(q).map(x => x.lectureSource && x.lectureSource.lectureModelId).find(Boolean);
      if (!id || seenLm.has(id)) continue;
      seenLm.add(id);
      const lm = lectureById(id);
      if (lm) lectures.push({ date: q.createdAt, lm });
    }
    const minutesBy = {};
    for (const { lm } of lectures) for (const sg of lm.segments || []) {
      if (!Number.isFinite(sg.start) || !Number.isFinite(sg.end)) continue;
      const k = String(sg.delivery || 'other').toLowerCase();
      minutesBy[k] = (minutesBy[k] || 0) + (sg.end - sg.start) / 60;
    }
    const totalMin = Object.values(minutesBy).reduce((a, b) => a + b, 0);
    const reports = lectures.map(x => ({ date: x.date, title: x.lm.title, t: teachingSummary(x.lm, true), raw: x.lm.teaching })).filter(x => x.t);
    const measured = (key) => { const v = reports.map(x => ((x.raw.dimensions || []).find(d => d.key === key) || {}).percent).filter(n => n != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; };
    const avgOf = (key) => { const v = reports.map(x => (x.t.dimensions.find(d => d.key === key) || {}).percent).filter(n => n != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; };
    const parts = ['clarity', 'examples', 'depth', 'structure'].map(k => ({ key: k, label: ((reports[0] && reports[0].t.dimensions.find(d => d.key === k)) || {}).label || k, average: avgOf(k),
      first: reports.length >= 2 ? (reports[0].t.dimensions.find(d => d.key === k) || {}).percent ?? null : null,
      latest: reports.length >= 2 ? (reports[reports.length - 1].t.dimensions.find(d => d.key === k) || {}).percent ?? null : null }));
    out.push({
      teacherId: tid, name, quizzes: qs.length, lectures: lectures.length, reports: reports.length,
      sections: [...new Set(rs.filter(r => r.group).map(r => r.group))].sort(), students: new Set(rs.map(r => r.studentId)).size,
      understanding: measure(rs),
      difficultyMix: totalQ ? { Easy: Math.round(100 * mix.Easy / totalQ), Medium: Math.round(100 * mix.Medium / totalQ), Hard: Math.round(100 * mix.Hard / totalQ) } : null,
      delivery: reports.length ? { average: Math.round(reports.reduce((n, x) => n + (x.t.overall || 0), 0) / reports.length), parts } : null,
      timeSpent: totalMin ? Object.entries(minutesBy).map(([k, v]) => ({ kind: k, share: Math.round(100 * v / totalMin) })).sort((a, b) => b.share - a.share) : [],
      checksForUnderstanding: measured('checks'), pace: measured('pace'),
      topics: [...groupBy(rs, r => r.topic).entries()].map(([t, x]) => ({ topic: t, ...measure(x) })).sort((a, b) => a.topic.localeCompare(b.topic)),
      latestImprovements: fullTeaching && reports.length ? (reports[reports.length - 1].t.improvements || []).slice(0, 2) : undefined
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { MIN_GROUP, buildTeachingLearning, buildStudents, buildTeachers, spearman, buildOverview, buildItems, buildCompare, buildTopicSearch, buildLectures, minutesOnTopic, teachingSummary,
  _internal: { flatten, measure, groupOf, topicOf, optionIndex, weekly, weekStart } };
