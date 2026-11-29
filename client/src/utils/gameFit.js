// Which game fits a quiz, decided in code from the quiz's own questions (no model).
//
// Each game measures a different thing, so the fit follows from what the items ask:
//   Match-Up    RECALL      pairs a short question with a short answer; works only when every item is short
//                           (a code trace or a long scenario cannot be read on a card).
//   Sprint      FLUENCY     as many as possible against a clock; time is scaled to reading length so that a long
//                           item is not lost to reading speed, and fits best when most items are Easy.
//   Cyber Quest MASTERY     every item in order, nothing skipped by speed; fits Medium/Hard, code and scenario items.
// The teacher may pick a different game; students still see the recommendation and why.

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
const hasCode = (s) => /\n|[{};]|=>|\(\)|`/.test(String(s || ''));

// Seconds a student needs to read one item: 4 s to orient + about 4 words a second over stem and options.
export function readingSeconds(q) {
    const w = words(q.questionText || q.question) + (q.options || []).reduce((n, o) => n + words(o), 0);
    return Math.round(4 + w / 4);
}

// Sprint's starting clock: the reading time of the first five items (or all, if fewer), 30–120 s.
// It used to be a fixed 45 s whatever the items were (a 60-word code trace and a 6-word recall item alike).
export function sprintBudget(questions) {
    const first = (questions || []).slice(0, 5);
    if (!first.length) return 45;
    return Math.max(30, Math.min(120, first.reduce((s, q) => s + readingSeconds(q), 0)));
}

export const GAMES = {
    match_up: { name: 'Match-Up', measures: 'Recall: link each question to its answer' },
    sprint_arena: { name: 'Sprint Arena', measures: 'Fluency: how many you answer correctly against the clock' },
    cyber_quest: { name: 'Cyber Quest', measures: 'Mastery: every question in order, with 3 lives' }
};

/**
 * @param {Array<{questionText?:string, question?:string, options?:string[], correctAnswer?:string, difficulty?:string}>} questions
 * @returns {{recommended:string, fits:Record<string,{ok:boolean, why:string}>, reason:string}}
 */
export function gameFit(questions) {
    const qs = Array.isArray(questions) ? questions : [];
    const n = qs.length || 1;
    // A card holds about 25 words of question and 8 of answer. Measured on 304 generated questions (29 Nov): 64 fit,
    // and 0 of 52 generated quizzes are all-short, so Match-Up mostly suits short teacher-written recall quizzes.
    const shortItem = (q) => words(q.questionText || q.question) <= 25 && words(q.correctAnswer) <= 8 && !hasCode(q.questionText || q.question);
    const shortShare = qs.filter(shortItem).length / n;
    const deep = qs.filter(q => /^(medium|hard)$/i.test(q.difficulty || '') || hasCode(q.questionText || q.question)).length / n;
    const longRead = qs.filter(q => readingSeconds(q) > 25).length / n;

    const fits = {
        match_up: qs.length >= 3 && shortShare === 1
            ? { ok: true, why: 'Every question and answer is short enough for a card.' }
            : { ok: false, why: qs.length < 3 ? 'Needs at least 3 questions.' : 'Some questions or answers are too long (or contain code) for a card.' },
        sprint_arena: { ok: true, why: longRead > 0.5 ? 'Works, but many questions take long to read.' : 'Time is scaled to how long the questions take to read.' },
        cyber_quest: { ok: true, why: 'Every question is answered in order.' }
    };

    let recommended, reason;
    if (!qs.length) {
        recommended = 'cyber_quest';
        reason = 'Add questions to get a recommendation.';
    } else if (deep >= 0.4 || longRead > 0.5) {
        recommended = 'cyber_quest';
        reason = 'Most questions need reasoning (Medium/Hard, code or long scenarios), so every question should get full attention.';
    } else if (fits.match_up.ok && shortShare === 1 && qs.length <= 12) {
        recommended = 'match_up';
        reason = 'All questions are short recall items, so matching tests recall directly.';
    } else {
        recommended = 'sprint_arena';
        reason = 'Mostly short Easy questions, which suit a quick fluency round.';
    }
    return { recommended, fits, reason };
}

// The teacher's pick wins when it is a real game that fits; otherwise the computed recommendation.
export function pickGame(teacherGame, questions) {
    const f = gameFit(questions);
    if (GAMES[teacherGame] && f.fits[teacherGame]?.ok) return { ...f, recommended: teacherGame, byTeacher: true, reason: 'Chosen by your teacher.' };
    return { ...f, byTeacher: false };
}
