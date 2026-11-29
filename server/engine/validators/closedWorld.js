/**
 * server/engine/validators/closedWorld.js — the closed-world check (code only, no model).
 *
 * A question may only rest on what the lecture contains or on what the question writes out. Model checkers share
 * blind spots (a panel of frontier judges carries about two independent votes, and the same items fail across
 * judges), so the invention a model makes most visibly is checked here in code:
 *
 *   MEASURED QUANTITIES: two or more quantities with a unit (3 s, $0.01, 2 GB, 50 ms) that the lecture never used,
 *   in a question whose key is not a value the student computes. Such numbers set up a scenario whose answer then
 *   rests on properties the lecture never taught (D04, 28 Nov: "latency 3 s, budget $0.03 → three agents executing
 *   tasks in parallel", although the email depends on the fetched price).
 *
 * Measured on the 28 Nov runs (607 delivered questions), rules that were NOT kept, because they flag correct
 * questions more often than defects: content words of the key absent from the lecture (162 of 305 keys, mostly
 * paraphrases), error names in the key (4 flags, 1 defect), code names in the key (3 flags, 0 defects: names spoken
 * with spaces, e.g. "show progress"). Semantic invention is caught by proof 1b and by the teacher's confirmation.
 */
'use strict';

// Units are compared in one spelling: a teacher says "90 megabytes", a stem writes "90MB".
const UNIT_WORDS = [[/\bmilliseconds?\b/g, 'ms'], [/\b(?:seconds?|secs?)\b/g, 's'], [/\b(?:minutes?|mins?)\b/g, 'min'], [/\b(?:hours?|hrs?)\b/g, 'h'],
  [/\bkilobytes?\b/g, 'kb'], [/\bmegabytes?\b/g, 'mb'], [/\bgigabytes?\b/g, 'gb'], [/\bterabytes?\b/g, 'tb'], [/\bkilowatts?\b/g, 'kw'], [/\b(?:characters?|chars?)\b/g, 'chars'], [/\btokens?\b/g, 'tokens'], [/\bbytes?\b/g, 'bytes'], [/\bdollars?\b|\busd\b/g, '$'], [/\brupees?\b|\binr\b/g, '₹']];
const norm = (t) => {
  let s = String(t || '').toLowerCase();
  for (const [re, u] of UNIT_WORDS) s = s.replace(re, u);
  // "$ 0.01" / "0.01 $" / "90 mb" / "90mb" all become "90mb", "$0.01".
  return s.replace(/([$₹€£])\s+(?=\d)/g, '$1').replace(/(\d)\s+(ms|s|min|h|kb|mb|gb|tb|kw|chars|tokens|bytes)\b/g, '$1$2').replace(/\s+/g, ' ');
};

function lectureText(lm) {
  if (!lm) return '';
  const blocks = Array.isArray(lm.blocks) ? lm.blocks.map(b => b.text).join('\n') : '';
  return `${blocks}\n${lm.notesText || ''}`;
}

// A number with a unit of time, money, size, rate, power or text length ("3 s", "$0.01", "2 GB", "50ms", "10 kW",
// "4096 characters", "512 tokens": D06, 29 Nov, an invented 4096-character embedding limit).
const QUANTITY = /(?:[$€₹£]\s?\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s?(?:ms|milliseconds?|s|sec|secs|seconds?|minutes?|mins?|hours?|hrs?|kb|mb|gb|tb|kbps|mbps|gbps|rps|qps|dollars?|rupees?|usd|inr|cents?|kw|mw|watts?|characters?|chars?|tokens?|bytes?)\b)/gi;

/**
 * @param {{question:string, options?:string[], correctAnswer:string}} q
 * @param {object} lm lecture model (blocks / notesText)
 * @param {{computed?:boolean}} [opts] computed: the key is a value proven by execution
 * @returns {Array<{code:string, detail:string}>}
 */
function closedWorldProblems(q, lm, opts = {}) {
  const lecture = norm(lectureText(lm));
  if (!lecture.trim()) return [];
  const stem = String(q.question || q.questionText || '');
  const key = String(q.correctAnswer ?? q.key ?? '');
  const keyIsValue = opts.computed || (/\d/.test(key) && key.trim().split(/\s+/).length <= 8);
  if (keyIsValue) return [];
  const qty = [...new Set((`${stem} ${key}`.match(QUANTITY) || []).map(s => s.trim()))].filter(s => !lecture.includes(norm(s)));
  if (qty.length < 2) return [];
  return [{ code: 'CLOSED_WORLD', detail: `It sets up a scenario with quantities the lecture never used (${qty.slice(0, 3).join(', ')}), so the answer rests on reasoning the lecture did not teach.` }];
}

module.exports = { closedWorldProblems, QUANTITY };
