# Where models are used, and why (29 Nov 2026)

Rule of the design: **a model writes and judges; code decides.** Every model output that the pipeline relies on is
re-checked in code (a quote must be found verbatim, a computation must run and match, a rule must hold). Models are
never the last word on a delivered key: computation is, for values, and the teacher is, for everything else.

## Stage by stage

| # | Stage | Kind | Model (test runs) | Model (live `.env` today) | Why this model | If it is unavailable |
|---|---|---|---|---|---|---|
| 1a | Transcribe speech | model (speech) | whisper-large-v3-turbo (Groq) | same | fastest free speech model; timed segments | whisper-large-v3 |
| 1b | Translate code-mixed speech (Telugu/Hindi + English) | model (speech) | whisper-large-v3 | same | turbo does not translate | — (original kept) |
| 1c | Read photos, scans, handwriting | model (vision) | Gemini Flash-Lite vision | same | free multimodal OCR quality | OCR |
| 1d | Read PDF / PPTX / DOCX / code / terminal | **code** | — | — | text is already there; slide numbers kept | — |
| 2a | Cut into citable blocks | **code** | — | — | exact, repeatable boundaries | — |
| 2b | Link slides to the talk | **code** + embeddings | gemini-embedding-001 | same | multilingual, free | word overlap only |
| 2c | Teaching points per window | model | Gemini 3.5 / 3.1 Flash-Lite | same | long context, free ~500 requests/day | gpt-oss-20b (tests) / gpt-oss-120b (live) |
| 2c′ | Keep a point only if its quote is verbatim in the block | **code** | — | — | stops invented points | — |
| 2d | Merge repeated points | model | Gemini Flash-Lite | same | sees the whole lecture at once | as 2c |
| 2e | Calibrate difficulty for this class | model | Gemini Flash-Lite | same | judges against the whole lecture | window labels stand |
| 2f | Capacity per difficulty | **code** | — | — | counts, not opinions | — |
| 3 | Plan (blueprint, coverage, forms) | **code** | — | — | repeatable, explainable | — |
| 4 | Write Easy/Medium | model | qwen3.8-27b | **gpt-oss-120b** | fast; separate daily quota | gpt-oss-120b |
| 4′ | Write Hard | model | gpt-oss-120b (high reasoning) | same | strongest free reasoning model | Gemini 3.5 Flash when its ~20/day allow; then qwen |
| 5 | Rule checks (format, key in options, distractors, code shown) | **code** | — | — | cheap, no false confidence | — |
| 5′ | Reviewer + one repair | model | gpt-oss-20b | **gpt-oss-120b** | cheap second opinion | heuristics → re-check later |
| 6a | Final Quality Gate (13 criteria) | model | Gemini Flash-Lite | same | different family from the writer | gpt-oss-120b |
| 6a′ | Code checks no model can talk past (shown data, same options, invented output, unnamed algorithm, …) | **code** | — | — | measured on 2,200 delivered questions | — |
| 6b | Key-blind solve | model | gpt-oss-20b, doubtful → gpt-oss-120b | **gpt-oss-120b** | independent of the writer | retried, never skipped |
| 6c | Closed world (invented measured scenarios) | **code** | — | — | most visible invention | — |
| 6c | Prover: quote, lecture verdict, second correct option, solve() | model | Gemini Flash-Lite | same | different family from the writer | gpt-oss-20b |
| 6c | Quote is verbatim; solve() runs in a sandbox and matches only the key | **code** | — | — | the proof itself | — |
| 6c | Second computation / second lecture verdict | model | gpt-oss-120b | same | other model family | not delivered |
| 7 | Replace rejected slots, 2-minute budget | **code** | — | — | — | — |
| 8 | Notice to the teacher | **code** | — | — | — | — |
| 9 | Teacher confirms lecture-backed keys | **human** | — | — | the guarantee for non-computed keys | quiz cannot be published |

## Counts

- Stages: 27 rows above. **Code: 16. Model: 11** (of which 3 are speech/vision/embedding, not text generation). Human: 1.
- Every model-written question passes at least **6 code checks** before a teacher sees it.

## Known gaps (honest)

1. **Live configuration does not match the tests.** Live `.env` puts every Groq role on gpt-oss-120b, so on live
   the writer and the checkers are the same model family for Easy/Medium, and the 3 live Groq keys share one model's
   daily quota. Before deploying: writer qwen3.8-27b, checkers gpt-oss (as tested). Needs the owner's OK (production `.env`).
2. **Model choice is practical, not benchmarked.** Reasons above are free-tier availability, context length, speed,
   and keeping writer and checker in different families. A small comparison (same 50 questions, two writers, two
   provers) would let the paper defend the choice; not run yet.
3. **All are free tiers.** Daily token limits ran out after about 4 full test matrices (28 Nov); live use by many
   teachers needs paid quota or more keys.
