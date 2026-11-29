/**
 * server/config/modelRoles.js — which model plays which role in the MCQ pipeline (one source of truth).
 *
 * The writer and its checkers come from different model families, so a checker does not share the writer's blind
 * spots (LLM judges from one family agree on the same mistakes), and no single model's free daily allowance carries a
 * whole quiz. This is the assignment every measured run used (experiments/input_matrix/run_case.js loads this file).
 * Before 29 Nov the live .env put every role on gpt-oss-120b, i.e. the writer checked its own work.
 *
 * The values here win over the .env so production runs what was tested. To try a different assignment on purpose,
 * set MODEL_ROLES_FROM_ENV=1 and the .env values are used instead.
 */
'use strict';

const MODEL_ROLES = Object.freeze({
  GROQ_MODEL: 'qwen/qwen3.8-27b',               // writer (Easy/Medium), lecture-reading fallback chain head
  GROQ_FALLBACK_MODEL: 'openai/gpt-oss-20b',
  AGENT1_MODEL: 'qwen/qwen3.8-27b',
  AGENT2_MODEL: 'qwen/qwen3.8-27b',              // generator
  GENERATOR_MODEL: 'qwen/qwen3.8-27b',
  AGENT3_MODEL: 'openai/gpt-oss-20b',            // critic: a different family from the writer
  BLIND_CHECK_MODELS: 'openai/gpt-oss-20b,openai/gpt-oss-120b', // blind solvers: different family from the writer
  LECTURE_MODEL_GROQ: 'openai/gpt-oss-20b'       // large-prompt steps when Gemini is out; gpt-oss-120b stays for Hard writing
});

function applyModelRoles(env = process.env) {
  if (env.MODEL_ROLES_FROM_ENV === '1') return { applied: false, roles: MODEL_ROLES };
  Object.assign(env, MODEL_ROLES);
  return { applied: true, roles: MODEL_ROLES };
}

module.exports = { MODEL_ROLES, applyModelRoles };
