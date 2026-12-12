/**
 * Management insights: synthetic classes with planted problems; each must be found, and nothing else flagged.
 * Run: node test/test_insights.js
 */
const assert = require('assert');
const I = require('../services/insights');

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } };

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 12);
const opts = ['alpha', 'beta', 'gamma', 'delta'];
const Q = (topic, correct = 'alpha', extra = {}) => ({ questionText: `${topic} question`, options: opts, correctAnswer: correct, difficulty: 'Medium', lectureSource: { topic, lectureModelId: 'a'.repeat(64) }, ...extra });

// students: section -> ids
const students = {};
const mk = (branch, year, section, n) => Array.from({ length: n }, (_, i) => ({ id: `${branch}${year}${section}${i}`, studentBranch: branch, year, section }));
const A = mk('CSE', '3', 'A', 10), B = mk('CSE', '3', 'B', 10), C = mk('CSM', '2', 'C', 3); // C is too small to show
for (const s of [...A, ...B, ...C]) students[s.id] = s;

// One quiz template given to A and B: topic "Regression" (fine), "Classification" (planted: low in both).
const tpl = { id: 'tpl', title: 'ML week 3', createdAt: new Date(NOW - 10 * DAY), templateId: null, createdBy: { name: 'T1' },
  questions: [Q('Regression'), Q('Classification'), Q('Classification', 'alpha'), Q('Regression', 'alpha')] };
const runA = { ...tpl, id: 'runA', templateId: 'tpl' }, runB = { ...tpl, id: 'runB', templateId: 'tpl', createdBy: { name: 'T2' } };

function answer(q, pickIdx, i) { return { questionIndex: i, selectedOption: opts[pickIdx], isCorrect: opts[pickIdx] === q.correctAnswer }; }
function result(quiz, s, picks, at) { return { quizId: quiz.id, studentId: s.id, student: s, completedAt: new Date(at), answers: quiz.questions.map((q, i) => answer(q, picks(i, s), i)) }; }

const results = [];
// Regression: right for 8/10; Classification Q1: 7/10 pick option C (shared mistake), Q2: 6/10 wrong spread out.
const pickFor = (sec) => (i, s) => {
  const k = Number(s.id.slice(-1));
  if (i === 0 || i === 3) return k < 8 ? 0 : 1;
  if (i === 1) return k < 7 ? 2 : 0;
  return k < 6 ? 1 + (k % 3) : 0;
};
for (const s of A) results.push(result(runA, s, pickFor('A'), NOW - 9 * DAY));
for (const s of B) results.push(result(runB, s, pickFor('B'), NOW - 8 * DAY));
for (const s of C) results.push(result(runA, s, () => 0, NOW - 8 * DAY));

// Section A drop: six later quizzes, 90% then 50%.
const quizzes = [runA, runB];
for (let k = 0; k < 6; k++) {
  const qz = { id: `drop${k}`, title: `Weekly ${k}`, createdAt: new Date(NOW - (7 - k) * DAY), templateId: null, createdBy: { name: 'T1' }, questions: [Q('Trees'), Q('Trees')] };
  quizzes.push(qz);
  const good = k < 3 ? 9 : 5;
  for (const s of A) results.push(result(qz, s, (i, st) => (Number(st.id.slice(-1)) < good ? 0 : 3), NOW - (7 - k) * DAY + 3600000));
}

// Item-analysis quiz with a reversed key (strong students pick B, key says A) and a dead option D.
const bad = { id: 'bad', title: 'Key check', createdAt: new Date(NOW - 2 * DAY), createdBy: { name: 'T1' },
  questions: [Q('Graphs'), Q('Graphs'), Q('Graphs'), Q('Graphs', 'alpha')] };
const badResults = A.concat(B).map((s, n) => {
  const strong = n % 2 === 0; // half the class strong
  return { quizId: 'bad', studentId: s.id, student: s, completedAt: new Date(NOW - DAY), answers: bad.questions.map((q, i) => {
    if (i < 3) return answer(q, strong ? 0 : (n % 4 === 1 ? 1 : 2), i);   // strong answer right
    return answer(q, strong ? 1 : 0, i);                                   // Q4: weak students "right": reversed key
  }) };
});

console.log('insights');
const ov = I.buildOverview({ quizzes, results, now: NOW });

t('groups students by branch, year and section', () => assert.deepStrictEqual(ov.sections.map(s => s.section), ['CSE 3-A', 'CSE 3-B', 'CSM 2-C']));
t('a group under 5 students shows no number', () => {
  const c = ov.sections.find(s => s.section === 'CSM 2-C');
  assert.strictEqual(c.understanding, null); assert.strictEqual(c.enough, false);
  assert.strictEqual(ov.heatmap.cells['Regression']['CSM 2-C'].understanding, null);
});
t('planted weak topic: Classification flagged below 40% in two sections', () => {
  const a = ov.alerts.filter(x => x.kind === 'topic_low');
  assert.strictEqual(a.length, 1); assert.strictEqual(a[0].topic, 'Classification');
});
t('Regression is not flagged (80% correct)', () => assert.strictEqual(ov.heatmap.cells['Regression']['CSE 3-A'].understanding, 80));
t('planted shared mistake: option C, one alert for both runs of the same quiz', () => {
  const m = ov.alerts.filter(x => x.kind === 'misconception' && x.topic === 'Classification');
  assert.strictEqual(m.length, 1, JSON.stringify(m.map(x => x.text)));
  assert.ok(/61% chose option C .* across 2 runs in 3 sections/.test(m[0].text), m[0].text);
  assert.ok(!m.some(x => x.topic === 'Regression'));
});
t('planted drop: CSE 3-A last three quizzes fell 90% -> 50%', () => {
  const d = ov.alerts.filter(x => x.kind === 'section_drop');
  assert.strictEqual(d.length, 1); assert.strictEqual(d[0].section, 'CSE 3-A'); assert.ok(/90% to 50%/.test(d[0].text), d[0].text);
});
t('hardest topics lists Classification first', () => assert.strictEqual(ov.hardestTopics[0].topic, 'Classification'));
t('no section is flagged idle within 21 days', () => assert.ok(!ov.alerts.some(x => x.kind === 'section_idle')));

const items = I.buildItems({ quiz: bad, results: badResults });
t('planted reversed key: negative discrimination flagged', () => {
  const q4 = items.items[3];
  assert.ok(q4.discrimination < 0, String(q4.discrimination));
  assert.ok(q4.flags.some(f => /check the answer key/.test(f)));
});
t('good question has positive discrimination and no key flag', () => {
  assert.ok(items.items[0].discrimination > 0);
  assert.ok(!items.items[0].flags.some(f => /answer key/.test(f)));
});
t('planted dead option: D never chosen is flagged', () => assert.ok(items.items[0].flags.some(f => /Option D is almost never chosen/.test(f))));
t('a quiz taken by under 5 students shows no option shares', () => {
  const small = I.buildItems({ quiz: bad, results: badResults.slice(0, 4) });
  assert.ok(small.items[0].options.every(o => o.picked === null)); assert.strictEqual(small.items[0].flags.length, 0);
});
t('option shares add up to 100', () => assert.strictEqual(items.items[0].options.reduce((n, o) => n + o.picked, 0), 100));

const cmp = I.buildCompare({ quizzes, results, lectureOf: (s) => ({ minutes: s === 'CSE 3-A' ? 15 : 4 }) });
t('same quiz in two sections is comparable; the 3-student section is left out', () => {
  assert.strictEqual(cmp.length, 1); assert.deepStrictEqual(cmp[0].sections.map(s => s.section).sort(), ['CSE 3-A', 'CSE 3-B']);
});
t('quizzes seen by one section only are not compared', () => assert.ok(!cmp.some(c => c.key.startsWith('drop'))));
t('teacher names come from the run each section took', () => assert.deepStrictEqual(cmp[0].sections.map(s => s.teacher).sort(), ['T1', 'T2']));

// Comparison facts: plant a 20-point gap on one topic.
const gapResults = results.filter(r => r.quizId === 'runA' || r.quizId === 'runB').map(r => r.quizId === 'runB'
  ? { ...r, answers: r.answers.map((a, i) => (i === 0 || i === 3 ? { ...a, isCorrect: Number(r.studentId.slice(-1)) < 5 } : a)) } : r);
const cmp2 = I.buildCompare({ quizzes: [runA, runB], results: gapResults, lectureOf: (s) => ({ minutes: s === 'CSE 3-A' ? 15 : 4 }) });
t('a 30-point gap is stated as a fact with lecture minutes, without blame', () => {
  const f = cmp2[0].facts.join(' ');
  assert.ok(/CSE 3-B scored 50% on "Regression", CSE 3-A 80%/.test(f), f);
  assert.ok(/4 min on it, against 15 min/.test(f), f);
  assert.ok(!/(worse|bad|poor|fault)/i.test(f));
});

const lm = { title: 'ML week 3', durationLabel: '50 min', segments: [{ title: 'Logistic classification', topics: ['Classification'], start: 600, end: 1500, time: '10:00–25:00', delivery: 'DEMO' }],
  units: [{ topic: 'Classification', subtopic: 'Sigmoid', depth: 'EXPLAINED', quote: 'the sigmoid squashes any value into zero to one' }],
  teaching: { available: true, overall: 62, confidence: 'HIGH', lectureType: 'CONCEPT', dimensions: [{ key: 'clarity', kind: 'judged', label: 'Clarity', percent: 70, evidence: [{ quote: 'q' }] }], strengths: ['s'], improvements: ['i'] } };
const search = I.buildTopicSearch({ query: 'classification', quizzes: [runA], results, lectureById: () => lm, fullTeaching: false });
t('topic search finds the class, when and how it was taught', () => {
  const c = search.classes[0];
  assert.strictEqual(search.classes.length, 1); assert.strictEqual(c.taught[0].time, '10:00–25:00'); assert.strictEqual(c.points[0].depth, 'EXPLAINED');
  assert.strictEqual(c.questions, 2);
});
t('management sees a teaching summary without quotes', () => {
  const tch = search.classes[0].teaching;
  assert.strictEqual(tch.overall, 62); assert.ok(!('evidence' in tch)); assert.ok(!('improvements' in tch));
});
t('the teacher sees their full report', () => {
  const full = I.buildTopicSearch({ query: 'classification', quizzes: [runA], results, lectureById: () => lm, fullTeaching: true });
  assert.ok(full.classes[0].teaching.evidence.length); assert.deepStrictEqual(full.classes[0].teaching.improvements, ['i']);
});
t('runs of one saved quiz are one class card, with every section', () => {
  const r = I.buildTopicSearch({ query: 'classification', quizzes: [runA, runB], results, lectureById: () => lm });
  assert.strictEqual(r.classes.length, 1); assert.strictEqual(r.classes[0].runs, 2);
  assert.deepStrictEqual(r.classes[0].bySection.map(s => s.section), ['CSE 3-A', 'CSE 3-B', 'CSM 2-C']);
  assert.strictEqual(r.classes[0].teacher, 'T1, T2');
});
t('lecture points are linked through the questions\' unit ids, even when the words differ', () => {
  const lm2 = { ...lm, units: [{ id: 'U07', topic: 'Logistic models', subtopic: 'Decision boundary', depth: 'DEMONSTRATED', quote: 'q' }], segments: [{ title: 'Boundaries', topics: [], unitIds: ['U07'], time: '30:00–35:00', start: 1800, end: 2100 }] };
  const quiz = { ...runA, id: 'u1', templateId: null, questions: [Q('Classification', 'alpha', { lectureSource: { topic: 'Classification', unitId: 'U07', lectureModelId: 'a'.repeat(64) } })] };
  const r = I.buildTopicSearch({ query: 'classification', quizzes: [quiz], results: [], lectureById: () => lm2 });
  assert.strictEqual(r.classes[0].points[0].depth, 'DEMONSTRATED'); assert.strictEqual(r.classes[0].taught[0].time, '30:00–35:00');
});
t('teaching summary shows only the four scored parts', () => {
  const t2 = I.teachingSummary({ teaching: { ...lm.teaching, dimensions: [...lm.teaching.dimensions, { key: 'pace', kind: 'measured', percent: 100 }, { key: 'checks', kind: 'measured', percent: null }] } }, false);
  assert.deepStrictEqual(t2.dimensions.map(d => d.key), ['clarity']);
});
t('minutes on a topic come from the lecture segments', () => assert.strictEqual(I.minutesOnTopic(lm, 'Classification'), 15));
t('lectures are listed by date, not by score', () => {
  const ls = I.buildLectures({ quizzes, results, lectureById: () => lm });
  assert.ok(ls.length >= 1);
  const dates = ls.map(x => new Date(x.date).getTime());
  assert.deepStrictEqual(dates, [...dates].sort((a, b) => b - a));
});
t('answers without questionIndex align by position; letters map to options', () => {
  const rows = I._internal.flatten([tpl], [{ quizId: 'tpl', studentId: 'x', student: A[0], answers: [{ selectedOption: 'B', isCorrect: false }, { selectedOption: 'alpha', isCorrect: true }] }]);
  assert.strictEqual(rows[0].option, 1); assert.strictEqual(rows[1].qIndex, 1); assert.strictEqual(rows[1].correct, true);
});
t('a quiz with no results gives an empty overview, not an error', () => {
  const e = I.buildOverview({ quizzes: [tpl], results: [], now: NOW });
  assert.strictEqual(e.totals.students, 0); assert.strictEqual(e.alerts.length, 0);
});

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
