/**
 * server/engine/adapter/llmRouter.js
 *
 * Universal LLM Router supporting multi-tier Groq failover and strict production safety:
 * 1. Tier-1 Groq Cloud: llama-3.3-70b-versatile (High Quality)
 * 2. Tier-2 Groq Cloud: llama-3.1-8b-instant (High Throughput / 30x higher RPM limit on 429)
 * 3. Local Fine-Tuned Llama 3 8B: Ollama 'quiz-expert' / FastAPI ai_service :8000
 * 4. Local vLLM Endpoint
 * 5. Production Rule: No Provider -> Throw NO_LLM_PROVIDER_AVAILABLE (Zero fabricated MCQs in production).
 */

'use strict';

const path = require('path');
try {
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
} catch (_) {}

const axios = require('axios');
const providerConfig = require('../../config/providerConfig');
const productionMetrics = require('../../utils/productionMetrics');

// Total time a single call may spend waiting for provider rate limits to reset before giving up.
const RATE_LIMIT_WAIT_BUDGET_MS = parseInt(process.env.LLM_RATE_LIMIT_WAIT_BUDGET_MS, 10) || 90000;
// Reasoning effort for reasoning models (gpt-oss). 'low' avoids empty answers caused by the
// completion budget being consumed by hidden reasoning, and roughly halves token use.
const GPT_OSS_REASONING_EFFORT = process.env.GPT_OSS_REASONING_EFFORT || 'low';

/** Parse Groq reset values such as "1.5s", "2m3.2s", "250ms" into seconds. */
function parseResetSeconds(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (/^\d+(\.\d+)?$/.test(str)) return parseFloat(str);
  let sec = 0;
  const ms = str.match(/(\d+(?:\.\d+)?)\s*ms/);
  if (ms) return parseFloat(ms[1]) / 1000;
  const m = str.match(/(\d+)\s*m(?!s)/);
  if (m) sec += parseInt(m[1], 10) * 60;
  const sMatch = str.match(/(\d+(?:\.\d+)?)\s*s/);
  if (sMatch) sec += parseFloat(sMatch[1]);
  return sec > 0 ? sec : null;
}

class LLMRouter {
  constructor() {
    this.groqApiKey = process.env.GROQ_API_KEY || null;
    this.geminiApiKey = process.env.GEMINI_API_KEY || null;
    this.geminiCooldownUntil = 0;
    this.aiServiceUrl = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
    this.ollamaUrl = process.env.OLLAMA_URL || 'http://127.0.0.1:11434/api/generate';
    this.vllmUrl = process.env.VLLM_URL || null;
    this.activeProvider = process.env.DEFAULT_LLM_PROVIDER || (process.env.GROQ_API_KEY ? 'groq' : (process.env.GEMINI_API_KEY ? 'gemini' : 'local_ollama'));
    this.keyCooldowns = new Map();
    this.modelCooldowns = new Map();
    // Process-local in-memory cache for daily token limits (12h TTL).
    // Intentionally process-local: prevents repeated quota burn during instance lifecycle,
    // while process restarts safely clear the cache to probe for refreshed daily quotas.
    this.tpdExhaustedRoutes = new Map();
    this.invalidKeys = new Set();
    this.currentKeyIndex = 0;
    // Per key+model token budget learned from x-ratelimit-* response headers:
    // { remaining, resetAt }. Used to pace requests instead of firing into a 429.
    this.routeTokenBudget = new Map();
  }

  /** Estimate tokens a request will consume (prompt ~3.5 chars/token + a realistic completion share). */
  _estimateRequestTokens(systemPrompt, prompt, maxTokens) {
    const chars = String(systemPrompt || '').length + String(prompt || '').length;
    return Math.ceil(chars / 3.5) + Math.min(maxTokens || 1000, 1500);
  }

  /** Record the remaining-token budget reported by Groq for a route. */
  _recordRouteBudget(routeKey, headers) {
    if (!headers) return;
    const remaining = parseInt(headers['x-ratelimit-remaining-tokens'], 10);
    const resetSec = parseResetSeconds(headers['x-ratelimit-reset-tokens']);
    if (!isNaN(remaining)) {
      this.routeTokenBudget.set(routeKey, {
        remaining,
        resetAt: Date.now() + Math.ceil((resetSec || 0) * 1000)
      });
    }
  }

  /**
   * If the route's known remaining budget cannot cover this request, return how long to wait (ms);
   * otherwise reserve the estimate locally (so concurrent callers do not overshoot) and return 0.
   */
  _reserveRouteBudget(routeKey, estimate) {
    const state = this.routeTokenBudget.get(routeKey);
    if (!state) return 0;
    const now = Date.now();
    if (now >= state.resetAt) {
      this.routeTokenBudget.delete(routeKey);
      return 0;
    }
    if (state.remaining < estimate) {
      return state.resetAt - now + 250;
    }
    state.remaining -= estimate;
    return 0;
  }

  /** Sleep helper for exponential backoff on rate limits */
  _sleep(ms, signal = null) {
    if (signal?.aborted) {
      return Promise.reject(new Error('Operation aborted during cooldown'));
    }
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const handle = setTimeout(() => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
        }
        resolve();
      }, ms);
      if (signal) {
        onAbort = () => {
          clearTimeout(handle);
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
          reject(new Error('Operation aborted during cooldown'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Route completion request to active LLM provider with intelligent failover.
   * @param {Object} params - { prompt, systemPrompt, temperature, responseFormat, model, sessionId }
   */
  /** Which provider/model actually answered, per operation (the requested model is not always the one that served). */
  _recordServed(operation, provider, model) {
    if (!this.servedStats) this.servedStats = {};
    const op = operation || 'OTHER';
    const key = `${provider}:${model || '?'}`;
    this.servedStats[op] = this.servedStats[op] || {};
    this.servedStats[op][key] = (this.servedStats[op][key] || 0) + 1;
  }

  getServedStats() { return JSON.parse(JSON.stringify(this.servedStats || {})); }

  resetServedStats() { this.servedStats = {}; }

  /** Short human-readable reason for the current outage (null when providers are answering). */
  getOutage() {
    return this.outage && this.outage.until > Date.now() ? this.outage : null;
  }

  async complete(params) {
    // Circuit breaker: when every provider has just failed, further calls fail at once for a short window instead
    // of each walking the whole key/model cascade again (which used to burn every key's quota in minutes).
    const outage = this.getOutage();
    // Any open circuit (quota or busy) is waited out, then the call is tried again: failing at once made a whole quiz's
    // targets fail in a burst during a one-minute window, although other keys and models recovered seconds later.
    if (outage) {
      // A short "busy" outage usually clears in seconds: wait it out (without hammering the providers), then try.
      const sig = params && (params.signal || params.abortSignal);
      await this._sleep(Math.max(0, outage.until - Date.now()), sig);
    }
    try {
      return await this._complete(params);
    } catch (err) {
      // A call limited to particular models (e.g. Hard writing on gpt-oss-120b only, no Gemini) failing says nothing
      // about the other models, so it never opens the circuit for everyone.
      const restricted = Boolean(params && ((Array.isArray(params.groqModels) && params.groqModels.length) || params.noGeminiFallback));
      // A request too large for a provider is a property of that request, not an outage of every provider.
      const tooLarge = /413|too large|TOO_LARGE/i.test(String(err && err.message));
      if (err && err.code === 'NO_LLM_PROVIDER_AVAILABLE' && !restricted && !tooLarge) {
        const reset = String(err.message).match(/retry in ([\dhms.]+)/i);
        // Only a daily limit with a long reset counts as a quota outage; per-minute throttling (429 with a short
        // retry) and "busy" errors are transient.
        const longReset = reset && /h|[1-9]\d+m/.test(reset[1]);
        const quota = /per day|TPD|daily/i.test(err.message) || Boolean(longReset);
        const windowMs = quota
          ? Math.max(5000, parseInt(process.env.LLM_OUTAGE_WINDOW_MS, 10) || 60000)
          : Math.max(3000, parseInt(process.env.LLM_BUSY_WINDOW_MS, 10) || 15000);
        this.outage = {
          quota,
          until: Date.now() + windowMs,
          message: quota ? `Daily AI usage limits are reached on every configured model${reset ? `; the first resets in about ${reset[1].replace(/\.\d+s$/, 's')}` : ''}.` : 'Every AI provider failed just now (service busy or unreachable).',
          at: new Date().toISOString()
        };
        console.error(`⛔ [LLMRouter] Circuit open for ${Math.round(windowMs / 1000)}s: ${this.outage.message}`);
      }
      throw err;
    }
  }

  async _complete({ prompt, systemPrompt = '', temperature = 0.3, responseFormat = 'json', model = null, sessionId = null, maxTokens = null, operation = null, signal = null, abortSignal = null, reasoningEffort = null, groqModels = null, noGeminiFallback = false, rateLimitWaitMs = null, meta = null }) {
    const effectiveSignal = signal || abortSignal;
    if (!this.groqApiKey && process.env.GROQ_API_KEY) {
      this.groqApiKey = process.env.GROQ_API_KEY;
    }
    if (!this.geminiApiKey && process.env.GEMINI_API_KEY) {
      this.geminiApiKey = process.env.GEMINI_API_KEY;
    }

    const errors = [];
    const groqSleepBudget = { spent: 0, max: rateLimitWaitMs || RATE_LIMIT_WAIT_BUDGET_MS };

    // Resolve model cleanly: use active models on user key
    let primaryModel = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
    let fallbackModel = process.env.GROQ_FALLBACK_MODEL || (primaryModel === 'qwen/qwen3.8-27b' ? 'openai/gpt-oss-120b' : 'qwen/qwen3.8-27b');
    if (model) {
      primaryModel = model;
    }

    const preferredProvider = process.env.DEFAULT_LLM_PROVIDER || (this.groqApiKey ? 'groq' : (this.geminiApiKey ? 'gemini' : 'local_ollama'));

    // 0. If preferred provider is Gemini, try Gemini first
    if (process.env.DISABLE_GEMINI !== 'true' && preferredProvider === 'gemini' && (this.geminiApiKey || process.env.GEMINI_API_KEY)) {
      try {
        return await this._callGemini({
          prompt,
          systemPrompt,
          temperature,
          responseFormat,
          model: (model && String(model).startsWith('gemini')) ? model : (process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite'),
          sessionId,
          maxTokens,
          operation,
          meta,
          signal: effectiveSignal
        });
      } catch (err) {
        errors.push(`Gemini (${err.message})`);
        console.warn(`⚠️ [LLMRouter] Primary Gemini provider failed: ${err.message}. Trying Groq fallback...`);
      }
    }

    // 1. Try Primary Groq Cloud (bounded retry on 429, with high-quality fallback)
    if (this.groqApiKey) {
      try {
        return await this._callGroqWithRetry({
          prompt,
          systemPrompt,
          temperature,
          primaryModel,
          fallbackModel,
          sessionId,
          maxTokens,
          operation,
          signal: effectiveSignal,
          groqSleepBudget,
          reasoningEffort,
          groqModels,
          noGeminiFallback,
          meta
        });
      } catch (err) {
        // A cancelled request must not be re-sent to another provider.
        if (err && err.code === 'REQUEST_CANCELLED' || (effectiveSignal && effectiveSignal.aborted)) throw err;
        errors.push(`Groq (${err.message})`);
        console.warn(`⚠️ [LLMRouter] Groq provider failed: ${err.message}. Trying Gemini fallback...`);
      }
    }

    // 2. Try Gemini Provider (Cloud Fallback for Groq 429 / failure)
    // noGeminiFallback: a caller that pinned a strong model (e.g. Hard questions) must not be served by a light one.
    if (!noGeminiFallback && process.env.DISABLE_GEMINI !== 'true' && preferredProvider !== 'gemini' && (this.geminiApiKey || process.env.GEMINI_API_KEY)) {
      // Explicit fallback-size check: prevent submitting an unbounded oversized payload
      const totalPromptBytes = Buffer.byteLength(String(prompt || '') + String(systemPrompt || ''), 'utf8');
      const MAX_FALLBACK_PAYLOAD_BYTES = 500000; // 500 KB absolute sanity ceiling
      if (totalPromptBytes > MAX_FALLBACK_PAYLOAD_BYTES) {
        const payloadFatal = new Error(`FALLBACK_PAYLOAD_TOO_LARGE: Serialized payload size (${totalPromptBytes} bytes) exceeds cloud fallback ceiling (${MAX_FALLBACK_PAYLOAD_BYTES} bytes). Halting dispatch.`);
        payloadFatal.code = 'FALLBACK_PAYLOAD_TOO_LARGE';
        throw payloadFatal;
      }

      try {
        return await this._callGemini({
          prompt,
          systemPrompt,
          temperature,
          responseFormat,
          model,
          sessionId,
          maxTokens,
          operation,
          meta
        });
      } catch (err) {
        errors.push(`Gemini (${err.message})`);
        console.warn(`⚠️ [LLMRouter] Gemini provider failed: ${err.message}. Checking Groq rolling cooldown...`);
        // If Gemini failed and Groq is throttled with a short rolling reset, wait and retry Groq
        if (this.groqApiKey) {
          const now = Date.now();
          const cooldowns = [...this.modelCooldowns.values(), ...this.tpdExhaustedRoutes.values()].map(t => t - now).filter(t => t > 0);
          if (cooldowns.length > 0) {
            const minWait = Math.min(...cooldowns) + 500;
            const remainingAllowance = Math.max(0, groqSleepBudget.max - groqSleepBudget.spent);
            if (minWait <= 30000 && remainingAllowance > 0) {
              const waitMs = Math.min(minWait, remainingAllowance);
              groqSleepBudget.spent += waitMs;
              console.warn(`⏳ [LLMRouter] Waiting ${Math.round(waitMs / 1000)}s (cumulative: ${Math.round(groqSleepBudget.spent / 1000)}s/${Math.round(groqSleepBudget.max / 1000)}s) for Groq rolling reset after Gemini failure...`);
              await this._sleep(waitMs, effectiveSignal);
              try {
                return await this._callGroqWithRetry({
                  prompt,
                  userPrompt: prompt,
                  systemPrompt,
                  temperature,
                  primaryModel,
                  fallbackModel,
                  sessionId,
                  maxTokens,
                  operation,
                  signal: effectiveSignal,
                  groqSleepBudget,
                  meta
                });
              } catch (retryErr) {
                errors.push(`GroqRetry (${retryErr.message})`);
              }
            }
          }
        }
      }
    }

    // 3. Try Local Ollama / FastAPI AI service (Dev-only / Explicitly enabled)
    const isLocalLlmEnabled = process.env.ENABLE_LOCAL_LLM === 'true' || process.env.LOCAL_AI_ENABLED === 'true';
    if (isLocalLlmEnabled) {
      try {
        return await this._callOllama({ prompt, systemPrompt, temperature, model: model || 'quiz-expert', sessionId });
      } catch (err) {
        errors.push(`Local Ollama (${err.message})`);
      }

      // 4. Try Local vLLM if configured
      if (this.vllmUrl) {
        try {
          return await this._callVLLM({ prompt, systemPrompt, temperature, sessionId });
        } catch (err) {
          errors.push(`vLLM (${err.message})`);
        }
      }
    }

    // 5. Check for mock test mode ONLY if explicitly enabled for unit tests and NOT in production or staging
    const isMockPermitted = (process.env.ALLOW_MOCK_FALLBACK === 'true' || process.env.NODE_ENV === 'test') &&
                            process.env.NODE_ENV !== 'production' &&
                            process.env.APP_ENV !== 'staging';
    if (isMockPermitted) {
      console.warn('⚠️ [LLMRouter] Using test mock fallback because ALLOW_MOCK_FALLBACK is enabled in non-production.');
      return this._getMockResponse(prompt, systemPrompt);
    }

    // 6. PRODUCTION SAFETY RULE: No provider -> Fail honestly! NEVER return fabricated mock MCQs!
    const errMsg = `NO_LLM_PROVIDER_AVAILABLE: All AI providers failed [${errors.join('; ')}]. Please verify your API key or try again in a few moments.`;
    console.error(`❌ [LLMRouter] ${errMsg}`);
    const fatalError = new Error(errMsg);
    fatalError.code = 'NO_LLM_PROVIDER_AVAILABLE';
    throw fatalError;
  }

  _getGroqKeys() {
    const foundKeys = [];
    if (process.env.GROQ_API_KEY && typeof process.env.GROQ_API_KEY === 'string') {
      foundKeys.push(process.env.GROQ_API_KEY.trim());
    }
    // Dynamically collect all available keys configured across environments
    for (const [name, val] of Object.entries(process.env)) {
      if ((name.startsWith('GROQ_API_KEY') || name.startsWith('GROQ_KEY')) && typeof val === 'string' && val.trim().length > 10) {
        if (val.includes(',')) {
          foundKeys.push(...val.split(',').map(k => k.trim()));
        } else {
          foundKeys.push(val.trim());
        }
      }
    }
    if (this.groqApiKey) foundKeys.push(this.groqApiKey);
    if (process.env.GROQ_API_KEYS) {
      foundKeys.push(...process.env.GROQ_API_KEYS.split(',').map(k => k.trim()));
    }
    return Array.from(new Set(foundKeys.filter(Boolean)));
  }

  /** Call Groq Cloud API with configured model, multi-key pool, and bounded rate-limit backoff */
  async _callGroqWithRetry({ prompt, userPrompt, systemPrompt, temperature, primaryModel, fallbackModel, sessionId = null, maxTokens = null, operation = null, signal = null, abortSignal = null, groqSleepBudget = null, reasoningEffort = null, groqModels = null, noGeminiFallback = false, meta = null }) {
    prompt = prompt || userPrompt || '';
    const effectiveSignal = signal || abortSignal;
    const sleepBudget = groqSleepBudget || { spent: 0, max: RATE_LIMIT_WAIT_BUDGET_MS };
    let resolvedMaxTokens = parseInt(maxTokens, 10);
    if (isNaN(resolvedMaxTokens) || resolvedMaxTokens <= 0) {
      if (operation === 'LECTURE_INTELLIGENCE') {
        resolvedMaxTokens = 4096;
      } else if (operation === 'ASSESSMENT_PLANNING') {
        resolvedMaxTokens = 2500;
      } else if (operation === 'QUESTION_GENERATION') {
        resolvedMaxTokens = 1600;
      } else if (operation === 'EVALUATION' || prompt.includes('[PEDAGOGICAL & FACTUAL TRUTHFULNESS EVALUATION]')) {
        resolvedMaxTokens = 4096;
      } else
      if (prompt.includes('[ASSESSMENT TARGET]') || prompt.includes('candidate MCQ') || prompt.includes('single multiple-choice') || prompt.includes('single grounded')) {
        resolvedMaxTokens = 1100; // Calibrated for single MCQ to reduce Groq TPM reservation
      } else if (prompt.includes('Assessment Planner') || prompt.includes('[ACADEMIC TOPIC CURRICULUM SPECIFICATION]') || prompt.includes('[TEACHING EVIDENCE PACKAGE]')) {
        resolvedMaxTokens = 2500;
      } else {
        resolvedMaxTokens = 2048;
      }
    }
    const keys = this._getGroqKeys();
    if (keys.length === 0) throw new Error('GROQ_API_KEY is missing');

    // High-performance model cascade across available Groq keys:
    // 1. Primary (e.g. openai/gpt-oss-120b)
    // 2. High-speed reasoning model (qwen/qwen3.8-27b - ~1.0s latency, distinct daily quota)
    // 3. Fallback (openai/gpt-oss-20b)
    const configuredModels = process.env.GROQ_MODELS ? process.env.GROQ_MODELS.split(',').map(m => m.trim()).filter(Boolean) : [];
    const baseModels = configuredModels.length > 0
      ? configuredModels
      : ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
    // A caller can pin the model list (e.g. Hard questions: only the strong reasoning model).
    const modelsToTry = Array.isArray(groqModels) && groqModels.length > 0 ? groqModels : configuredModels.length > 0
      ? configuredModels
      : Array.from(new Set([primaryModel, ...baseModels, fallbackModel].filter(Boolean)));
    const totalKeys = keys.length;
    const groqTimeoutMs = parseInt(process.env.GROQ_TIMEOUT_MS, 10) || 15000;
    let lastErr = null;

    // Distribute concurrent calls evenly across available keys by advancing starting key index per invocation
    const startKeyOffset = (this.currentKeyIndex++) % totalKeys;

    // Up to 20 passes across the pool with bounded cooldown sleep if keys are temporarily throttled
    const cancelSignal = signal || abortSignal;
    for (let poolAttempt = 0; poolAttempt < 20; poolAttempt++) {
      // Smart key use: the requested model is tried on EVERY key before another model is considered, keys with the
      // most known token budget first. A model busy on all keys is waited for (short resets) rather than swapped:
      // a question is written by the model that was chosen for it, not by whichever model happens to be free.
      const routeFree = (k, m) => !this.invalidKeys.has(k)
        && !(Date.now() < (this.tpdExhaustedRoutes.get(`${k}_${m}`) || 0))
        && !(Date.now() < (this.modelCooldowns.get(`${k}_${m}`) || 0) - 50)
        && !(Date.now() < (this.keyCooldowns.get(k) || 0) - 50);
      let passModels = modelsToTry;
      const firstFree = modelsToTry.find(m => keys.some((_, k) => routeFree(k, m)));
      const primary = modelsToTry[0];
      if (firstFree === primary) {
        passModels = [primary];
      } else {
        // The primary model is busy on every key: wait for its earliest reset when that is short.
        const resets = keys.map((_, k) => Math.max(this.modelCooldowns.get(`${k}_${primary}`) || 0, this.keyCooldowns.get(k) || 0))
          .filter((t, k) => !this.invalidKeys.has(k) && !(Date.now() < (this.tpdExhaustedRoutes.get(`${k}_${primary}`) || 0)));
        const waitMs = resets.length ? Math.max(0, Math.min(...resets) - Date.now() + 300) : Infinity;
        const allowance = Math.max(0, sleepBudget.max - sleepBudget.spent);
        if (waitMs <= Math.min(30000, allowance)) {
          sleepBudget.spent += waitMs;
          console.warn(`⏳ [LLMRouter] ${primary} busy on all ${totalKeys} keys; waiting ${Math.round(waitMs / 1000)}s for its reset instead of switching model.`);
          await this._sleep(waitMs, effectiveSignal);
          poolAttempt--; // a wait is not a failed pass
          if (sleepBudget.spent >= sleepBudget.max) break;
          continue;
        }
        passModels = firstFree ? modelsToTry.slice(modelsToTry.indexOf(firstFree)) : modelsToTry;
      }
      const passModel = passModels[0];
      const budgetOf = (k) => { const b = this.routeTokenBudget.get(`${k}_${passModel}`); return b && Date.now() < b.resetAt ? b.remaining : Infinity; };
      const keyOrder = keys.map((_, k) => k).sort((a, b) => (budgetOf(b) - budgetOf(a)) || (((a - startKeyOffset + totalKeys) % totalKeys) - ((b - startKeyOffset + totalKeys) % totalKeys)));
      for (let offset = 0; offset < totalKeys; offset++) {
        // A cancelled request (its caller timed out or the teacher cancelled) stops here. Without this check every
        // remaining key x model was tried with the dead signal, each failing instantly, for up to 20 passes.
        if (cancelSignal && cancelSignal.aborted) {
          const cancelled = new Error('canceled: the request was cancelled by its caller');
          cancelled.code = 'REQUEST_CANCELLED';
          throw cancelled;
        }
        const keyIdx = keyOrder[offset];
        const key = keys[keyIdx];
        // Check if key was permanently invalidated (e.g. 401/403)
        if (this.invalidKeys.has(keyIdx)) {
          continue;
        }

        // Check if key is currently in cooldown (with 50ms tolerance for clock jitter)
        const cooldownUntil = this.keyCooldowns.get(keyIdx) || 0;
        const now = Date.now();
        if (now < cooldownUntil - 50) {
          continue; // Key is in cooldown, check next key
        }

        let keySucceeded = false;
        for (let mIdx = 0; mIdx < passModels.length; mIdx++) {
          const currentModel = passModels[mIdx];
          const isLastModel = mIdx === passModels.length - 1;
          if (cancelSignal && cancelSignal.aborted) {
            const cancelled = new Error('canceled: the request was cancelled by its caller');
            cancelled.code = 'REQUEST_CANCELLED';
            throw cancelled;
          }

          // Check if this specific model is currently in short-term cooldown on this key
          // Check if route is in 12-hour TPD exhaustion
          const tpdUntil = this.tpdExhaustedRoutes.get(`${keyIdx}_${currentModel}`) || 0;
          if (Date.now() < tpdUntil) {
            continue; // Skip directly: TPD route unavailable for 12 hours
          }

          const modelCooldownUntil = this.modelCooldowns.get(`${keyIdx}_${currentModel}`) || 0;
          if (Date.now() < modelCooldownUntil - 50) {
            continue; // Skip directly to fallback model without network delay
          }

          let attempts = 0;
          const maxAttempts = 1; // 1 attempt per model, then fail over to fallback model or next key immediately

          while (attempts < maxAttempts) {
            attempts++;
            const combinedPromptText = `${systemPrompt || ''} ${prompt || ''}`.toLowerCase();
            const hasJsonWord = combinedPromptText.includes('json');
            const sanitizedSystemPrompt = systemPrompt
              ? (hasJsonWord ? systemPrompt : `${systemPrompt}\nOutput valid JSON format.`)
              : 'Output valid JSON format.';
            const wantsArray = /json array/i.test(`${systemPrompt || ''} ${prompt}`);
            const finalUserPrompt = prompt.toLowerCase().includes('strictly a valid json')
              ? prompt
              : (wantsArray
                ? `${prompt}\n\nTask: Output strictly a single valid JSON array matching the required schema. Do not include markdown code fences or text outside JSON.`
                : `${prompt}\n\nTask: Output strictly a single valid JSON object matching the required schema. Do not include markdown code fences or text outside JSON.`);

            const routeKey = `${keyIdx}_${currentModel}`;
            const paceWaitMs = this._reserveRouteBudget(routeKey, this._estimateRequestTokens(sanitizedSystemPrompt, finalUserPrompt, resolvedMaxTokens));
            if (paceWaitMs > 0) {
              // Not enough token budget left on this route right now: treat as a short cooldown so the
              // pool tries another model first and otherwise waits for the reset.
              this.modelCooldowns.set(routeKey, Date.now() + paceWaitMs);
              lastErr = new Error(`Groq route ${currentModel} paced: waiting ${Math.round(paceWaitMs / 1000)}s for token budget reset`);
              break;
            }

            const requestPayload = {
              model: currentModel,
              messages: [
                ...(sanitizedSystemPrompt ? [{ role: 'system', content: sanitizedSystemPrompt }] : []),
                { role: 'user', content: finalUserPrompt }
              ],
              temperature: temperature,
              max_tokens: resolvedMaxTokens || 2500
            };
            if (currentModel.startsWith('openai/gpt-oss')) {
              requestPayload.reasoning_effort = reasoningEffort || GPT_OSS_REASONING_EFFORT;
            }
            // Groq json_object is only officially supported on llama models; qwen and gpt-oss models fail validation if response_format is passed
            if (currentModel.includes('llama')) {
              requestPayload.response_format = { type: 'json_object' };
            }

            try {
              const post = () => axios.post(
                'https://api.groq.com/openai/v1/chat/completions',
                requestPayload,
                {
                  headers: {
                    Authorization: `Bearer ${key}`,
                    'Content-Type': 'application/json'
                  },
                  timeout: groqTimeoutMs,
                  signal: effectiveSignal || undefined
                }
              );
              let response = await post();
              this._recordRouteBudget(routeKey, response.headers);
              // gpt-oss spends its reasoning tokens first: on a long Hard prompt "high" can use the whole max_tokens
              // budget and return no answer (finish_reason "length"). The same request on another key fails the same
              // way (5 Dec: 46 empty answers in one M03 run, 25 in S04, 40 in D05 on 29 Nov), so step the effort down
              // on this key instead (high → medium → low). The answer is still judged by the gate and the proof.
              const EFFORT_DOWN = { high: 'medium', medium: 'low' };
              while (requestPayload.reasoning_effort && EFFORT_DOWN[requestPayload.reasoning_effort] && process.env.REASONING_STEP_DOWN !== 'off') {
                const c0 = response.data.choices[0];
                if (c0.message.content && String(c0.message.content).trim()) break;
                if (c0.finish_reason !== 'length') break;
                const from = requestPayload.reasoning_effort;
                requestPayload.reasoning_effort = EFFORT_DOWN[from];
                console.warn(`⚠️ [LLMRouter] ${currentModel} used its whole budget on reasoning (${from}); retrying on Key-${keyIdx + 1} with reasoning ${requestPayload.reasoning_effort}.`);
                if (meta) meta.reasoningSteppedDown = requestPayload.reasoning_effort;
                response = await post();
                this._recordRouteBudget(routeKey, response.headers);
              }
              const choice = response.data.choices[0];
              const content = choice.message.content;
              if (!content || typeof content !== 'string' || !content.trim()) {
                // Mark route on temporary cooldown so subsequent attempts do not hammer empty-yielding model
                this.modelCooldowns.set(`${keyIdx}_${currentModel}`, Date.now() + 60000);
                throw new Error(`Groq model '${currentModel}' returned empty content.`);
              }
              if (choice.finish_reason === 'length') {
                console.warn(`⚠️ [LLMRouter] Completion truncated by max_tokens limit (${resolvedMaxTokens}). Returning received content for resilient parser extraction.`);
              }

              // Record production metrics
              productionMetrics.inc('llm_requests_total');
              if (response.data.usage) {
                productionMetrics.recordTokens(
                  response.data.usage.prompt_tokens || 0,
                  response.data.usage.completion_tokens || 0
                );
                // Per-model token tally (cost per quiz; the free tier's daily budget is per account and per model).
                this.tokensByModel = this.tokensByModel || {};
                this.tokensByModel[currentModel] = (this.tokensByModel[currentModel] || 0) + (response.data.usage.total_tokens || ((response.data.usage.prompt_tokens || 0) + (response.data.usage.completion_tokens || 0)));
              }

              // Success! Clear cooldowns for this key and model
              this.keyCooldowns.delete(keyIdx);
              this.modelCooldowns.delete(`${keyIdx}_${currentModel}`);
              this.currentKeyIndex = (keyIdx + 1) % totalKeys;
              keySucceeded = true;

              // Record structured metadata for caller inspection (model that actually succeeded and provider usage)
              // Per-call record of the model that actually answered (the shared field below is overwritten by parallel calls).
              if (meta) { meta.model = currentModel; meta.provider = 'groq'; }
              this.lastCompletionMetadata = {
                model: currentModel,
                provider: 'groq',
                usage: response.data.usage || null,
                requestId: response.data.id || null
              };

              if (sessionId) {
                try {
                  const telemetryLedger = require('../observability/telemetryLedger');
                  telemetryLedger.recordCallUsage(sessionId, {
                    prompt,
                    completion: content,
                    usage: response.data.usage,
                    requestId: response.data.id,
                    model: currentModel,
                    provider: 'groq'
                  });
                } catch (_) {}
              }

              this._recordServed(operation, 'groq', currentModel);
              return content;
            } catch (err) {
              lastErr = err;
              const status = err.response?.status;
              const errorMsg = err.response?.data?.error?.message || err.message || '';
              const isPayloadTooLarge = status === 413 ||
                errorMsg.includes('Request Entity Too Large') ||
                errorMsg.includes('request entity too large') ||
                errorMsg.includes('payload too large') ||
                errorMsg.includes('exceeded maximum context length') ||
                errorMsg.includes('maximum context length is') ||
                (status === 413 && (errorMsg.includes('tokens per minute') || errorMsg.includes('TPM')));
              const isTPM = !isPayloadTooLarge && (errorMsg.includes('on tokens per minute') || errorMsg.includes('on requests per minute'));
              const isTPD = !isTPM && !isPayloadTooLarge && (errorMsg.includes('tokens per day') || errorMsg.includes('requests per day') || (errorMsg.includes('TPD') && !errorMsg.includes('TPM')));
              const isRateLimit = !isPayloadTooLarge && (status === 429 || errorMsg.includes('429') || errorMsg.includes('Rate limit') || isTPD || isTPM);
              const isTimeout = err.code === 'ECONNABORTED' || errorMsg.includes('timeout') || err.message?.includes('timeout');
              if (isTimeout) {
                console.warn(`⏳ [LLMRouter] Groq Key-${keyIdx + 1} model '${currentModel}' client request timed out after ${groqTimeoutMs}ms. Failing over to alternative model or key...`);
                productionMetrics.inc('provider_timeout_count');
              }

              if (isPayloadTooLarge) {
                console.warn(`⚠️ [LLMRouter] Groq request payload exceeded limits (HTTP ${status || 413}): ${errorMsg}. Halting retries on identical oversized payload and failing over to cloud fallback provider immediately.`);
                productionMetrics.inc('provider_failure_count');
                const payloadErr = new Error(`Groq request payload too large (${status || 413}): ${errorMsg}`);
                payloadErr.code = 'PAYLOAD_TOO_LARGE';
                payloadErr.status = 413;
                throw payloadErr;
              }

              if ((errorMsg.includes('Failed to validate JSON') || errorMsg.includes('Failed to generate JSON')) && attempts === 1) {
                console.warn(`⚠️ [LLMRouter] Groq strict JSON validator rejected '${currentModel}'. Retrying with relaxed JSON prompt...`);
                try {
                  const retryResp = await axios.post(
                    'https://api.groq.com/openai/v1/chat/completions',
                    {
                      model: currentModel,
                      messages: [
                        ...(sanitizedSystemPrompt ? [{ role: 'system', content: `${sanitizedSystemPrompt}\nReturn pure JSON only.` }] : []),
                        { role: 'user', content: prompt }
                      ],
                      temperature: temperature,
                      max_tokens: resolvedMaxTokens || 1000
                    },
                    {
                      headers: {
                        Authorization: `Bearer ${key}`,
                        'Content-Type': 'application/json'
                      },
                      timeout: groqTimeoutMs
                    }
                  );
                  const content = retryResp.data.choices[0].message.content;
                  if (!content || typeof content !== 'string' || !content.trim()) {
                    throw new Error(`Groq relaxed JSON retry on '${currentModel}' returned empty content.`);
                  }
                  this.keyCooldowns.delete(keyIdx);
                  this.modelCooldowns.delete(`${keyIdx}_${currentModel}`);
                  this.currentKeyIndex = (keyIdx + 1) % totalKeys;
                  keySucceeded = true;
                  this._recordServed(operation, 'groq', currentModel);
                  return content;
                } catch (retryErr) {
                  console.warn(`⚠️ [LLMRouter] Relaxed JSON retry failed: ${retryErr.message}`);
                }
              }

              if (isRateLimit) {
                // Parse standard RFC Retry-After header supporting both integer seconds and HTTP-date formats
                let retryAfterSec = null;
                const rawRetryAfter = err.response?.headers?.['retry-after'];
                if (rawRetryAfter) {
                  const asNum = parseFloat(rawRetryAfter);
                  if (!isNaN(asNum)) {
                    retryAfterSec = asNum;
                  } else {
                    const parsedDate = Date.parse(rawRetryAfter);
                    if (!isNaN(parsedDate)) {
                      retryAfterSec = Math.max(0, Math.ceil((parsedDate - Date.now()) / 1000));
                    }
                  }
                }

                // Check provider-specific reset headers (e.g., x-ratelimit-reset-tokens, x-ratelimit-reset-requests)
                const parseResetVal = (val) => {
                  if (!val) return null;
                  const str = String(val).trim();
                  const num = parseFloat(str);
                  if (!isNaN(num) && /^\d+(\.\d+)?s?$/.test(str)) return num;
                  let sec = 0;
                  const m = str.match(/(\d+)\s*m/);
                  if (m) sec += parseInt(m[1], 10) * 60;
                  const s = str.match(/(\d+(?:\.\d+)?)\s*s/);
                  if (s) sec += parseFloat(s[1]);
                  return sec > 0 ? sec : null;
                };

                const resetHeaderSec = parseResetVal(err.response?.headers?.['x-ratelimit-reset-tokens']) ||
                  parseResetVal(err.response?.headers?.['x-ratelimit-reset-requests']);

                const msgMatch = errorMsg.match(/try again in ([^.\n]+(?:\.\d+s)?)/i);
                const extractedMsgSec = msgMatch ? parseResetVal(msgMatch[1]) : null;
                const extractedWaitSec = retryAfterSec !== null ? retryAfterSec : (resetHeaderSec !== null ? resetHeaderSec : extractedMsgSec);
                const parsedWaitMs = extractedWaitSec ? Math.ceil(extractedWaitSec * 1000) + 400 : null;

                if (isTPD) {
                  // Prefer actual quota-reset information over assumed fixed duration
                  // A spent daily quota does not come back in 30 s: honour Groq's own reset time (up to an hour)
                  // so every later call stops paying a round-trip to a route that will refuse it.
                  const tpdDurationMs = parsedWaitMs ? Math.min(Math.max(parsedWaitMs, 3000), 60 * 60000) : 10 * 60000;
                  this.tpdExhaustedRoutes.set(`${keyIdx}_${currentModel}`, Date.now() + tpdDurationMs);
                  this.modelCooldowns.set(`${keyIdx}_${currentModel}`, Date.now() + tpdDurationMs);
                  console.warn(`⚡ [LLMRouter] Groq Key-${keyIdx + 1} model '${currentModel}' daily token quota exhausted (TPD). Route marked unavailable for ${Math.round(tpdDurationMs / 1000)}s.`);
                  continue; // Fail over immediately to next model in cascade on this key
                } else {
                  // Short-term RPM/TPM limit: apply bounded dynamic backoff to key and route
                  // Groq TPM/RPM limits are per model: cool down only this model and try the next one.
                  const cooldownMs = parsedWaitMs ? Math.min(Math.max(parsedWaitMs, 1000), 60000) : 3000;
                  this.modelCooldowns.set(`${keyIdx}_${currentModel}`, Date.now() + cooldownMs);
                  this.routeTokenBudget.set(`${keyIdx}_${currentModel}`, { remaining: 0, resetAt: Date.now() + cooldownMs });
                  console.warn(`⚠️ [LLMRouter] Groq Key-${keyIdx + 1} model '${currentModel}' rate-limited (${extractedWaitSec !== null ? extractedWaitSec : 'N/A'}s). Trying next model...`);
                  continue;
                }
              } else if (status === 413) {
                console.warn(`⚠️ [LLMRouter] Groq Key-${keyIdx + 1} request payload exceeded limits (413). Failing over to cloud fallback provider immediately.`);
                throw new Error('Groq request payload too large (413)');
              } else if (status === 401 || status === 403) {
                // Auth/Permission failures invalidate only this specific key; do not treat as daily quota or invalidate whole organization
                console.warn(`🚨 [LLMRouter] Groq Key-${keyIdx + 1} authentication/permission failed (${status}). Marking only Key-${keyIdx + 1} invalid.`);
                this.invalidKeys.add(keyIdx);
                productionMetrics.inc('provider_failure_count');
                break;
              } else if (status === 404) {
                console.warn(`⚠️ [LLMRouter] Model '${currentModel}' not found (404). Marking model unavailable on Key-${keyIdx + 1}.`);
                this.modelCooldowns.set(`${keyIdx}_${currentModel}`, Date.now() + 3600000);
                productionMetrics.inc('provider_failure_count');
                break;
              } else if (status >= 500 && status < 600) {
                // Transient server error: brief cooldown on route, immediate failover to alternative key
                console.warn(`⚠️ [LLMRouter] Groq Key-${keyIdx + 1} upstream server error (${status}). Immediate failover to next key...`);
                this.modelCooldowns.set(`${keyIdx}_${currentModel}`, Date.now() + 5000);
                productionMetrics.inc('provider_failure_count');
                break;
              } else {
                console.warn(`⚠️ [LLMRouter] Groq Key-${keyIdx + 1} model '${currentModel}' error (${status}): ${errorMsg}`);
                productionMetrics.inc('provider_failure_count');
                break;
              }
            }
          }
          if (keySucceeded) break;
        }
      }

      // Route accounting across all eligible routes for this operation:
      let unattemptedCount = 0;
      let tpmBackoffCount = 0;
      let tpdExhaustedCount = 0;
      const nowCheck = Date.now();

      for (let kIdx = 0; kIdx < totalKeys; kIdx++) {
        if (this.invalidKeys.has(kIdx)) continue;
        for (const m of modelsToTry) {
          const routeKey = `${kIdx}_${m}`;
          const isTpd = this.tpdExhaustedRoutes.has(routeKey) && nowCheck < this.tpdExhaustedRoutes.get(routeKey);
          const isTpm = this.modelCooldowns.has(routeKey) && nowCheck < this.modelCooldowns.get(routeKey);

          if (isTpd) tpdExhaustedCount++;
          else if (isTpm) tpmBackoffCount++;
          else unattemptedCount++;
        }
      }

      // A caller that forbids the Gemini fallback (Hard questions, the blind check) waits out Groq's per-minute limit
      // within its rateLimitWaitMs budget instead of failing fast to a provider it will never use.
      const hasGemini = !noGeminiFallback && process.env.DISABLE_GEMINI !== 'true' && Boolean((this.geminiApiKey || process.env.GEMINI_API_KEY) && (!this.geminiCooldownUntil || Date.now() >= this.geminiCooldownUntil));

      // 1. ALL ELIGIBLE ROUTES TPD-EXHAUSTED
      if (unattemptedCount === 0 && tpmBackoffCount === 0 && tpdExhaustedCount > 0) {
        const now = Date.now();
        const tpdCooldowns = Array.from(this.tpdExhaustedRoutes.values()).filter(t => t - now > 0);
        const minWaitMs = tpdCooldowns.length > 0 ? (Math.min(...tpdCooldowns) - now + 800) : 0;
        if (minWaitMs > 0 && minWaitMs <= 30000 && poolAttempt < 18) {
          const remainingAllowance = Math.max(0, sleepBudget.max - sleepBudget.spent);
          if (remainingAllowance <= 0) {
            console.warn('⚡ [LLMRouter] Cumulative rate-limit wait budget exhausted. Breaking retry loop.');
            break;
          }
          const waitMs = Math.min(Math.max(minWaitMs, 2000), remainingAllowance);
          sleepBudget.spent += waitMs;
          console.warn(`⏳ [LLMRouter] Groq rolling token reset in ${Math.round(minWaitMs / 1000)}s. Waiting ${Math.round(waitMs / 1000)}s (cumulative: ${Math.round(sleepBudget.spent / 1000)}s/${Math.round(sleepBudget.max / 1000)}s) before retry pass ${poolAttempt + 2}...`);
          await this._sleep(waitMs, effectiveSignal);
          continue;
        }
        if (hasGemini) {
          console.warn('⚡ [LLMRouter] All eligible Groq routes for this operation are TPD-exhausted. Fast-failing over to Gemini immediately (0ms delay).');
          break; // Exits Loop 1 -> _callGroq throws -> fallback catches -> calls _callGemini()
        }
        // The daily allowance of every eligible route is used up and the reset is minutes away: waiting cannot help,
        // so the caller is told at once (it can use its stated fallback) instead of after the whole wait budget.
        if (minWaitMs > 60000) {
          const daily = new Error(`DAILY_LIMIT: ${modelsToTry.join(', ')} daily token allowance used on all ${totalKeys} keys (resets in ${Math.round(minWaitMs / 60000)} min)`);
          daily.code = 'DAILY_LIMIT';
          throw daily;
        }
        if (poolAttempt < 18 && tpdCooldowns.length > 0) {
          const remainingAllowance = Math.max(0, sleepBudget.max - sleepBudget.spent);
          if (remainingAllowance <= 0) {
            console.warn('⚡ [LLMRouter] Cumulative rate-limit wait budget exhausted. Breaking retry loop.');
            break;
          }
          const waitMs = Math.min(Math.max(minWaitMs, 3000), remainingAllowance);
          sleepBudget.spent += waitMs;
          console.warn(`⏳ [LLMRouter] Groq rolling token reset in ${Math.round(minWaitMs / 1000)}s. Waiting ${Math.round(waitMs / 1000)}s (cumulative: ${Math.round(sleepBudget.spent / 1000)}s/${Math.round(sleepBudget.max / 1000)}s) before retry pass ${poolAttempt + 2}...`);
          await this._sleep(waitMs, effectiveSignal);
          continue;
        }
        break;
      }

      // 2. UNATTEMPTED ROUTES EXIST -> CONTINUE IMMEDIATELY WITHOUT SLEEP
      if (unattemptedCount > 0) {
        continue;
      }

      // 3. TRANSIENT TPM COOLDOWNS -> SLEEP SHORTEST TPM AND RETRY
      if (tpmBackoffCount > 0) {
        if (process.env.ALLOW_MOCK_FALLBACK === 'true' && process.env.NODE_ENV !== 'production') {
          break;
        }
        const now = Date.now();
        const pendingCooldowns = Array.from(this.modelCooldowns.values()).filter(t => t - now > 0);
        // A per-minute reset is short: wait for it (same provider, same model). Gemini only if the reset is long.
        const shortest = pendingCooldowns.length ? Math.min(...pendingCooldowns) - now : 0;
        if (hasGemini && shortest > 30000) {
          console.warn(`⚡ [LLMRouter] Groq keys throttled for ${Math.round(shortest / 1000)}s. Failing over to Gemini.`);
          break;
        }
        const rawWaitMs = pendingCooldowns.length > 0 ? Math.min(Math.min(...pendingCooldowns) - now + 300, 60000) : 3000;
        const remainingAllowance = Math.max(0, sleepBudget.max - sleepBudget.spent);
        if (remainingAllowance <= 0) {
          console.warn('⚡ [LLMRouter] Cumulative rate-limit wait budget exhausted. Breaking retry loop.');
          break;
        }
        const waitMs = Math.min(rawWaitMs, remainingAllowance);
        sleepBudget.spent += waitMs;
        console.warn(`⏳ [LLMRouter] Transient TPM rate limit. Provider-aware wait ${waitMs}ms (cumulative: ${Math.round(sleepBudget.spent / 1000)}s/${Math.round(sleepBudget.max / 1000)}s) before pool pass ${poolAttempt + 2}...`);
        await this._sleep(waitMs, effectiveSignal);
      }
    }

    throw lastErr || new Error('Configured Groq models failed across all available keys in pool');
  }

  /**
   * Call Google Gemini API as cloud fallback when Groq hits 429/failures.
   */
  async _callGemini({ prompt, systemPrompt = '', temperature = 0.3, responseFormat = 'json', model = null, sessionId = null, maxTokens = null, signal = null, abortSignal = null, operation = null, meta = null }) {
    const effectiveSignal = signal || abortSignal;
    let resolvedMaxTokens = parseInt(maxTokens, 10);
    if (isNaN(resolvedMaxTokens) || resolvedMaxTokens <= 0) {
      if (prompt.includes('[ASSESSMENT TARGET]') || prompt.includes('candidate MCQ') || prompt.includes('single multiple-choice') || prompt.includes('single grounded')) {
        resolvedMaxTokens = 2048; // Gemini has generous token windows; allow full MCQ without truncation
      } else if (prompt.includes('Assessment Planner') || prompt.includes('[ACADEMIC TOPIC CURRICULUM SPECIFICATION]') || prompt.includes('[TEACHING EVIDENCE PACKAGE]')) {
        resolvedMaxTokens = 3500;
      } else {
        resolvedMaxTokens = 4096;
      }
    }
    // Gemini key pool (engine/utils/geminiKeys.js): a quota or key error on one key moves to the next.
    const geminiKeys = require('../utils/geminiKeys');
    let apiKey = (geminiKeys.key() || this.geminiApiKey || '').trim();
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is missing or empty');
    }

    if (this.geminiCooldownUntil && Date.now() < this.geminiCooldownUntil) {
      const remainingSec = Math.round((this.geminiCooldownUntil - Date.now()) / 1000);
      throw new Error(`Gemini provider is in quota cooldown (${remainingSec}s remaining)`);
    }

    let GoogleGenerativeAI;
    try {
      GoogleGenerativeAI = require('@google/generative-ai').GoogleGenerativeAI;
    } catch (e) {
      throw new Error(`@google/generative-ai SDK not available: ${e.message}`);
    }

    let genAI = new GoogleGenerativeAI(apiKey);

    // Configurable model cascade: verified supported models from Google ModelService API
    const candidateModels = Array.from(new Set([
      process.env.GEMINI_MODEL,
      'gemini-flash-lite-latest',
      'gemini-3.5-flash-lite'
    ].filter(Boolean)));

    let lastErr = null;

    for (let attempt = 0; attempt < 6; attempt++) {
      for (const geminiModelName of candidateModels) {
        try {
          const modelConfig = {
          model: geminiModelName,
          generationConfig: {
            temperature: typeof temperature === 'number' ? temperature : 0.3,
            maxOutputTokens: Math.max(resolvedMaxTokens || 2048, 2048)
          }
        };

        if (responseFormat === 'json') {
          modelConfig.generationConfig.responseMimeType = 'application/json';
        }

        // For Gemini 2.5 thinking models, disable hidden thinking tokens so full output budget is preserved for structured JSON
        if (geminiModelName.includes('2.5') || geminiModelName.includes('thinking')) {
          modelConfig.generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }

        if (systemPrompt && typeof systemPrompt === 'string' && systemPrompt.trim()) {
          modelConfig.systemInstruction = systemPrompt.trim();
        }

        const generativeModel = genAI.getGenerativeModel(modelConfig);

        const result = await generativeModel.generateContent(prompt);
        const response = await result.response;
        const text = response.text();

        if (!text || !text.trim()) {
          throw new Error('Gemini returned an empty response');
        }

        productionMetrics.inc('llm_requests_total');

        if (sessionId) {
          try {
            const telemetryLedger = require('../observability/telemetryLedger');
            telemetryLedger.recordCallUsage(sessionId, {
              prompt,
              completion: text,
              model: geminiModelName,
              provider: 'gemini'
            });
          } catch (_) {}
        }

        if (meta) { meta.model = geminiModelName; meta.provider = 'gemini'; }
        this._recordServed(operation, 'gemini', geminiModelName);
        return text.trim();
      } catch (err) {
        lastErr = err;
        const msg = err.message || '';
        const status = err.status || (msg.includes('429') ? 429 : (msg.includes('403') ? 403 : (msg.includes('404') ? 404 : 500)));

        if ((status === 429 || msg.includes('RESOURCE_EXHAUSTED')) && geminiKeys.report(err, apiKey)) {
          apiKey = geminiKeys.key();
          genAI = new GoogleGenerativeAI(apiKey);
          console.warn(`⚡ [LLMRouter] Gemini key limit reached on '${geminiModelName}'. Switching to the next Gemini key (${geminiKeys.count()} in pool)...`);
          continue;
        }
        if (status === 429 || msg.includes('RESOURCE_EXHAUSTED')) {
          if (msg.includes('PerDay') || msg.includes('limit: 20') || msg.includes('per day')) {
            console.warn(`⚡ [LLMRouter] Gemini model '${geminiModelName}' daily limit reached. Fast-failing over to next candidate model...`);
            continue;
          }
          const retryMatch = msg.match(/retry(?:Delay| in)\D+(\d+(?:\.\d+)?)\s*s?/i);
          const dynamicWaitSec = retryMatch ? parseFloat(retryMatch[1]) : null;
          const cooldownMs = dynamicWaitSec ? Math.ceil(dynamicWaitSec * 1000) + 600 : 5000;
          this.geminiCooldownUntil = Date.now() + cooldownMs;
          console.warn(`⚠️ [LLMRouter] Gemini model '${geminiModelName}' hit transient rate limit (429). Bounded cooldown ${cooldownMs}ms...`);
          await this._sleep(cooldownMs);
          continue;
        } else if (status === 403 || msg.includes('PERMISSION_DENIED') || msg.includes('leaked') || msg.includes('API key')) {
          if (geminiKeys.report(new Error(`quota: key unusable (${status}) per day`), apiKey)) {
            apiKey = geminiKeys.key();
            genAI = new GoogleGenerativeAI(apiKey);
            console.warn('🚨 [LLMRouter] A Gemini key was refused; switching to the next Gemini key.');
            continue;
          }
          this.geminiCooldownUntil = Date.now() + 3600000;
          console.warn(`🚨 [LLMRouter] Gemini authentication error (${msg}). Marking key unavailable.`);
          break;
        } else if (status === 404 || msg.includes('not found') || msg.includes('is not supported')) {
          console.warn(`⚠️ [LLMRouter] Gemini model '${geminiModelName}' not found or unsupported. Trying next candidate model...`);
          continue;
        } else {
          console.warn(`⚠️ [LLMRouter] Gemini call failed for '${geminiModelName}': ${msg}`);
          await this._sleep(1500);
          continue;
        }
      }
    }
  }

    throw lastErr || new Error('All Gemini candidate models failed');
  }

  /** Call local FastAPI / Ollama backend */
  async _callOllama({ prompt, systemPrompt, temperature, model, sessionId = null }) {
    try {
      const resp = await axios.post(`${this.aiServiceUrl}/generate_quiz`, {
        topic: prompt,
        count: 5,
        difficulty: 'Medium'
      }, { timeout: 3000 });

      if (resp.data && resp.data.questions) {
        const text = JSON.stringify(resp.data.questions);
        if (sessionId) {
          try {
            const telemetryLedger = require('../observability/telemetryLedger');
            telemetryLedger.recordCallUsage(sessionId, { prompt, completion: text, model: model || 'quiz-expert', provider: 'fastapi' });
          } catch (_) {}
        }
        return text;
      }
    } catch (e) {
      const fullPrompt = `${systemPrompt}\n\n${prompt}`;
      const resp = await axios.post(this.ollamaUrl, {
        model: model || 'quiz-expert',
        prompt: fullPrompt,
        stream: false,
        options: { temperature: temperature }
      }, { timeout: 4000 });

      if (resp.data && resp.data.response) {
        const text = resp.data.response;
        if (sessionId) {
          try {
            const telemetryLedger = require('../observability/telemetryLedger');
            telemetryLedger.recordCallUsage(sessionId, { prompt: fullPrompt, completion: text, model: model || 'quiz-expert', provider: 'ollama' });
          } catch (_) {}
        }
        return text;
      }
      throw e;
    }
  }

  /** Call local vLLM API */
  async _callVLLM({ prompt, systemPrompt, temperature, sessionId = null }) {
    if (!this.vllmUrl) throw new Error('VLLM_URL is missing');
    const resp = await axios.post(`${this.vllmUrl}/v1/completions`, {
      prompt: `${systemPrompt}\n\n${prompt}`,
      temperature: temperature,
      max_tokens: 1024
    }, { timeout: 10000 });
    const text = resp.data.choices[0].text;
    if (sessionId) {
      try {
        const telemetryLedger = require('../observability/telemetryLedger');
        telemetryLedger.recordCallUsage(sessionId, { prompt, completion: text, model: 'vllm-local', provider: 'vllm' });
      } catch (_) {}
    }
    return text;
  }

  /** Deterministic Mock Response ONLY for unit testing */
  _getMockResponse(prompt = '', systemPrompt = '') {
    const combined = (systemPrompt + ' ' + prompt).toLowerCase();

    if (combined.includes('agent 1') || combined.includes('assessmentplan')) {
      return JSON.stringify({
        subject: 'Computer Science',
        mainTopic: 'Core Lecture Topic',
        subtopics: ['Concept A', 'Concept B'],
        teachingEmphasis: { conceptual: 'HIGH', application: 'HIGH', syntax: 'MEDIUM', calculation: 'LOW' },
        targetCount: 3,
        assessmentTargets: [
          {
            targetId: 'T01',
            concept: 'Primary Concept Analysis',
            dimension: 'Conceptual',
            cognitiveLevel: 'Understand',
            targetDifficulty: 'Medium',
            evidenceType: 'VOICE + DOCUMENT',
            requiresExactArtifact: false,
            instruction: 'Test primary understanding.'
          }
        ],
        reserveTargets: []
      });
    }

    if (combined.includes('agent 3') || combined.includes('evaluat')) {
      return JSON.stringify({
        status: 'PASS',
        failureReason: null,
        repairInstruction: null,
        groundingScore: 0.95
      });
    }

    return JSON.stringify({
      targetId: 'T01',
      questionText: 'Which statement accurately reflects the lecture concept?',
      options: [
        'The primary definition presented in the session evidence',
        'An unsupported contradictory claim',
        'An unrelated alternative',
        'A superficial misconception'
      ],
      correctAnswer: 'The primary definition presented in the session evidence',
      explanation: 'Supported directly by session evidence.',
      metadata: {
        dimension: 'Conceptual',
        cognitiveLevel: 'Understand',
        targetDifficulty: 'Medium'
      }
    });
  }

  getLastCompletionMetadata() {
    return this.lastCompletionMetadata || null;
  }
}

const routerInstance = new LLMRouter();
routerInstance.LLMRouter = LLMRouter;
module.exports = routerInstance;
