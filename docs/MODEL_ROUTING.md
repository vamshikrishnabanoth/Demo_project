# Model routing: which model does what, its fallback, and why

All models are free tier. Free tiers rate-limit per minute and per day, so every model step has a primary and a
fallback on another provider. Two rules hold everywhere:

1. **Code decides, models do language work.** Capacity, difficulty mix, blueprint, duplicate checks, the
   closed-world rule, sandbox execution and delivery are code. No model can override a code check.
2. **A checker never prefers the model that wrote the question.** Each question records `metadata.writerModel`.
   Every check orders its models with the writer last; if a check still ends on the writer's model (all others
   busy), the verdict is marked `sameAsWriter`. Reason: models repeat their own mistakes, so a model agreeing with
   itself is weak evidence. Until 11 Dec 2026 gpt-oss-120b wrote most Hard questions and also solved them blind.

| Step | Primary | Fallback | Why this model | Code |
|---|---|---|---|---|
| Transcription | Whisper large-v3 (Groq), 5-minute chunks in parallel | Gemini | Long recordings, Indian English and code-mixed speech | `services/` transcription |
| Reading windows (12,000 chars) | Gemini 3.5 / 3.1 Flash-Lite | gpt-oss-120b (Groq) | Long context, fast, ~500 requests/day on Flash-Lite | `engine/intelligence/lectureModel.js` `callJson` |
| A window that fails twice | Read again as two halves | — | Groq counts prompt + reply in ~8,000 tokens/min; a dense window's reply was cut off | `lectureModel.js` (split pass) |
| Embeddings (linkage, merging, duplicates) | gemini-embedding-001, 768-d, batched, paced, cached on disk | Word overlap, logged | Multilingual; ranked a Hinglish sentence with its English meaning (0.94). Local small models ranked wrong pairs higher | `engine/utils/semanticEmbedder.js` |
| Easy / Medium writer | qwen3.8-27b | Router's next Groq model, then Gemini | Fast and good enough for one-step questions | `engine/agents/agent2Generator.js` |
| Hard writer | gpt-oss-120b, high reasoning (medium if the answer came back empty) | qwen3.8-27b when 120b's daily quota is used; Gemini 3.5/3.6 Flash; last, the fast model (labelled, teacher told) | Multi-step questions need a reasoning model | `agent2Generator.js` |
| Quality gate | Gemini Flash-Lite (retried twice when busy) | Groq, never the writer: qwen3.8-27b for gpt-oss-120b's questions | A different family from the main Hard writer | `engine/validators/finalQualityGate.js` |
| Key proof (programs or quotation) | gpt-oss-20b / Gemini Flash-Lite | Retried 3 times, 30 s apart, before "not validated" | Different from the writers; writes the first program | `engine/validators/keyProof.js` |
| Second key program, second lecture verdict | Writer last of gpt-oss-120b, qwen3.8-27b | — | Two independently written programs must agree | `keyProof.js` `otherThanWriter` |
| Blind solve | Writer last of gpt-oss-120b, qwen3.8-27b | Doubtful verdicts on gpt-oss-120b questions go to Gemini 3.5 Flash first | Key-blind answer must match the key | `engine/validators/blindAnswerCheck.js` |

## Fallbacks removed

- **Local "fine-tuned AI" service and the older engine** (`generateFallbackQuestions`, removed 11 Dec). Reached only
  when the lecture pipeline returned nothing; it called a service that is not deployed. Now a clear error.

## Fallbacks kept on purpose

- **Embeddings → word overlap.** Rare since batching and caching; logged every time.
- **Hard writer → fast model.** Last resort when every reasoning model is at its daily limit; such questions carry
  `hardWriter: 'fallback'`, and the teacher is told. It did not fire in the 10 Dec runs.

## What the question bank stores

`server/storage/question_bank/<lecture>.json` (git-ignored). A Hard bucket holds only questions still Hard after
checking; relabelled ones go to Balanced. A teacher's notice says how many questions are below the level asked.
Cost: about 300K tokens per lecture at 10 Balanced + 5 Hard; keep `BANK_TARGETS` small on shared free keys.
