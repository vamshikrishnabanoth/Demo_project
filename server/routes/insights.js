/**
 * Management insights API (read-only). See services/insights.js and docs/MANAGEMENT_DASHBOARD.md.
 *
 * Who sees what:
 *  - admin (management: HOD, principal): every quiz; teaching shown as a summary (overall + four parts).
 *  - teacher: only their own quizzes; their full teaching report with quotes.
 *  - students: nothing.
 */
const express = require('express');
const router = express.Router();
const auth = require('../middleware/authMiddleware');
const prisma = require('../lib/prisma');
const insights = require('../services/insights');
const lectureModel = require('../engine/intelligence/lectureModel');

// Academic leadership only. Operations accounts (role 'admin': student records, perk desk, lunch-pass scanning by
// security staff) do not see academic data.
const MANAGEMENT = new Set(['management']);
const allowed = (req, res, next) => {
  const role = req.user && req.user.role;
  if (MANAGEMENT.has(role) || role === 'teacher') return next();
  return res.status(403).json({ msg: 'Insights are for teachers and management.' });
};
const isManagement = (req) => MANAGEMENT.has(req.user.role);

const days = (req) => Math.min(365, Math.max(7, parseInt(req.query.days, 10) || 120));
const MAX_RESULTS = 20000;
// In-process cache (the raw rows are too large for the shared Redis cache).
const memo = new Map();
const TTL_MS = 300000;

/**
 * Quizzes and completed results in scope for this user and window, cached 5 minutes.
 * - teacher: their own quizzes.
 * - management with a department (studentBranch, e.g. "CSE"): an HOD; answers from that department's students, on
 *   any quiz, plus quizzes made by that department's teachers.
 * - management without one: the whole college (academic director).
 */
async function load(req) {
  const d = days(req);
  let dept = null;
  if (isManagement(req)) {
    const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { studentBranch: true } }).catch(() => null);
    const b = me && String(me.studentBranch || '').trim().toUpperCase();
    dept = b && b !== 'ALL' ? b : null;
  }
  const scope = isManagement(req) ? (dept ? `d:${dept}` : 'all') : `t:${req.user.id}`;
  const key = `insights:${scope}:${d}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  const since = new Date(Date.now() - d * 86400000);
  const quizWhere = { isTemplate: false, createdAt: { gte: since }, ...(scope.startsWith('t:') ? { createdById: req.user.id } : {}) };
  let quizzes = await prisma.quiz.findMany({
    where: quizWhere,
    select: { id: true, title: true, topic: true, questions: true, createdAt: true, templateId: true, createdById: true, assignedGroups: true, createdBy: { select: { name: true, username: true, studentBranch: true } } },
    orderBy: { createdAt: 'desc' }, take: 2000
  });
  const ids = quizzes.map(q => q.id);
  let results = ids.length ? await prisma.result.findMany({
    where: { quizId: { in: ids }, status: 'completed' },
    select: { quizId: true, studentId: true, answers: true, completedAt: true, startedAt: true, student: { select: { name: true, username: true, studentBranch: true, section: true, year: true } } },
    take: MAX_RESULTS
  }) : [];
  if (dept) {
    results = results.filter(r => r.student && String(r.student.studentBranch || '').toUpperCase() === dept);
    const withAnswers = new Set(results.map(r => r.quizId));
    quizzes = quizzes.filter(q => withAnswers.has(q.id) || String((q.createdBy && q.createdBy.studentBranch) || '').toUpperCase() === dept);
  }
  for (const q of quizzes) if (q.createdBy && !q.createdBy.name) q.createdBy.name = q.createdBy.username;
  // Section sizes (registered students) for participation.
  const sizes = await prisma.user.groupBy({ by: ['studentBranch', 'year', 'section'], where: { role: 'student', ...(dept ? { studentBranch: dept } : {}) }, _count: { id: true } }).catch(() => []);
  const sectionSizes = {};
  for (const r of sizes) { const g = insights._internal.groupOf(r); if (g) sectionSizes[g] = (sectionSizes[g] || 0) + r._count.id; }
  const data = { quizzes, results, sectionSizes, department: dept, days: d, truncated: results.length >= MAX_RESULTS };
  memo.set(key, { at: Date.now(), data });
  if (memo.size > 50) memo.delete(memo.keys().next().value);
  return data;
}

const lectureById = (id) => { try { return lectureModel.getById(id); } catch (_) { return null; } };
const fail = (res, e) => { console.error('[insights]', e.message); res.status(500).json({ msg: 'Could not build the insights.' }); };
const meta = (req, data) => ({ scope: isManagement(req) ? 'management' : 'teacher', department: data.department || null, days: data.days, truncated: data.truncated });

// Screens A + E: sections, section x topic map, hardest topics, alerts, weekly trend.
router.get('/overview', auth, allowed, async (req, res) => {
  try { const data = await load(req); res.json({ ...meta(req, data), ...insights.buildOverview(data) }); } catch (e) { fail(res, e); }
});

// Screen B: who taught a topic, when and how, and how each section answered.
router.get('/topic', auth, allowed, async (req, res) => {
  try {
    const data = await load(req);
    res.json({ ...meta(req, data), ...insights.buildTopicSearch({ ...data, query: String(req.query.q || '').slice(0, 80), lectureById, fullTeaching: !isManagement(req) }) });
  } catch (e) { fail(res, e); }
});

// Screen C: the same questions across sections.
router.get('/compare', auth, allowed, async (req, res) => {
  try {
    const data = await load(req);
    const byId = new Map(data.quizzes.map(q => [q.id, q]));
    // Minutes the lecture behind a section's run of this quiz spent on a topic.
    const lectureOf = (section, famKey, topic) => {
      const runIds = new Set(data.results.filter(r => insights._internal.groupOf(r.student) === section).map(r => r.quizId));
      for (const id of runIds) {
        const q = byId.get(id);
        if (!q || (q.templateId || q.id) !== famKey) continue;
        const qs = Array.isArray(q.questions) ? q.questions : [];
        const lmId = (qs.find(x => x && x.lectureSource && x.lectureSource.lectureModelId) || {}).lectureSource?.lectureModelId;
        const lm = lmId ? lectureById(lmId) : null;
        if (lm) return { minutes: insights.minutesOnTopic(lm, topic) };
      }
      return null;
    };
    res.json({ ...meta(req, data), minGroup: insights.MIN_GROUP, comparisons: insights.buildCompare({ ...data, lectureOf }) });
  } catch (e) { fail(res, e); }
});

// Screen D: item analysis for one quiz.
router.get('/quiz/:id', auth, allowed, async (req, res) => {
  try {
    const data = await load(req);
    const quiz = data.quizzes.find(q => q.id === req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Quiz not found in your scope.' });
    res.json({ ...meta(req, data), ...insights.buildItems({ quiz, results: data.results.filter(r => r.quizId === quiz.id) }) });
  } catch (e) { fail(res, e); }
});

// Quizzes in scope with response counts (for the question-insight picker).
router.get('/quizzes', auth, allowed, async (req, res) => {
  try {
    const data = await load(req);
    const n = new Map();
    for (const r of data.results) n.set(r.quizId, (n.get(r.quizId) || 0) + 1);
    res.json({ ...meta(req, data), quizzes: data.quizzes.filter(q => n.get(q.id)).map(q => ({ id: q.id, title: q.title, createdAt: q.createdAt, teacher: q.createdBy && q.createdBy.name, responses: n.get(q.id) })) });
  } catch (e) { fail(res, e); }
});

// Screen F: lectures with their teaching report (summary for management, full for the teacher).
router.get('/lectures', auth, allowed, async (req, res) => {
  try { const data = await load(req); res.json({ ...meta(req, data), lectures: insights.buildLectures({ ...data, lectureById, fullTeaching: !isManagement(req) }) }); } catch (e) { fail(res, e); }
});

// Teaching meets learning: how each point was explained against how students answered questions on it.
router.get('/teaching-learning', auth, allowed, async (req, res) => {
  try { const data = await load(req); res.json({ ...meta(req, data), ...insights.buildTeachingLearning({ ...data, lectureById }) }); } catch (e) { fail(res, e); }
});

// Students: participation per section, students who need support, answering speed.
router.get('/students', auth, allowed, async (req, res) => {
  try { const data = await load(req); res.json({ ...meta(req, data), ...insights.buildStudents(data) }); } catch (e) { fail(res, e); }
});

// Teachers: one profile per teacher (alphabetical, never ranked). A teacher gets only their own.
router.get('/teachers', auth, allowed, async (req, res) => {
  try { const data = await load(req); res.json({ ...meta(req, data), teachers: insights.buildTeachers({ ...data, lectureById, fullTeaching: !isManagement(req) }) }); } catch (e) { fail(res, e); }
});

module.exports = router;
