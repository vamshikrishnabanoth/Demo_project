# The MCQ pipeline

One path for every input: lecture audio, audio with supporting material, material only (PDF, slides, a photo of the
whiteboard, code, pasted text), or a topic name. Code: `server/engine/mcq/lecturePipeline.js` (overview and steps 4–5),
`server/engine/intelligence/lectureModel.js` (steps 2–3), `server/controllers/quizController.js` (steps 1, 6–8).
Removed earlier design: `legacy/pre_single_pipeline/README.md`.

## Steps

| # | Step | Intention | How |
|---|---|---|---|
| 1 | Read | Turn every input into text without losing where it came from | Whisper (timed segments; code-mixed speech translated to English, original kept); Gemini vision for photos, scans and handwriting (OCR as backup); PDF/PPTX/DOCX text with slide numbers; code and terminal sessions kept verbatim |
| 2a | Typed blocks | Units small enough to cite exactly | Speech ≤ 60 s or 170 words; one slide (≤ 220 words) keeping its number; code by construct (≤ 12 lines); 1–2 terminal commands. Every block keeps its source file |
| 2b | Linkage (only when speech and material both exist) | Read each slide beside the part of the talk that explains it | Each material block joins the speech window it matches best by shared words and by meaning (multilingual embeddings), each signal normalised across windows; a window that is full passes it to the next good match; material that matches nothing is read on its own |
| 2c | Teaching points | What was actually taught, nothing else | An LLM reads each window and lists points (topic, subtopic, kind, depth, emphasis, teacher's example, question angles with difficulty, misconceptions). A point is kept only if its quote appears word for word in the cited block |
| 2d | Merge repeats | A topic revisited at minute 40 is the same point as at minute 5 | One call groups duplicate points and topic names across the whole lecture; the revisit is counted and both timestamps kept |
| 2e | Calibrate | Judge every question angle against the whole lecture, not one window | One call returns the teacher's intent, what Easy/Medium/Hard mean for this class, each point's role (core/supporting/peripheral), each angle's difficulty and whether it fits the intent. Rules: a merely mentioned point stays Easy; no point loses all angles. If the call fails the window labels stand (recorded) |
| 2f | Capacity | How many questions this lecture can carry | Capacity = supported angles per difficulty; recommended = distinct taught points per difficulty (Balanced: non-peripheral taught points); material-only points reported as a supplement |
| 3 | Plan (blueprint) | Which points, how many, at which difficulty | Lecture first (material-only points only for what the lecture cannot fill); Balanced mix from the calibrated capacity; topics by capacity and teaching time; within a topic: unassessed points, teaching-style fit, type variety, then importance (role, depth, emphasis, revisits, time); a Hard form per Hard point; reserves ordered taught-first by importance |
| 4 | Write | One crisp question per target | The writer gets the teacher's passage for that point, the lecture's intent, what the difficulty means for this class, the question type, the Hard recipe and the lecture's misconceptions for distractors. Stems ≤ 45 words (55 for scenarios) |
| 5 | Check each | Catch broken questions cheaply, repair once | Rule checks (format, key, distractor plausibility and relatedness, code); a failing question gets the critic and one repair; still failing → a reserve of the same difficulty |
| 6 | Accept | Every question must pass every criterion | Final Quality Gate (13 criteria, judged against the same teacher passage) beside a key-blind solve by another model family; duplicates by meaning |
| 6c | Prove | Never deliver a wrong key or an ungrounded question | Delivered only if proven. **Closed world (code):** a non-computed question that sets up a scenario with measured quantities the lecture never used (latencies, costs, memory sizes) is refused (`closedWorld.js`). **Value answers (EXECUTED):** a JavaScript `solve()` written from the question's own data runs in a sandbox (fresh realm, no host objects, 1 s) and must match the key's option and no other; a second, independently written computation by another model family must agree. **All other answers (EVIDENCED):** the prover sees the planned passage plus lecture excerpts found by the stem and all options, gives an exact quote (≥75% of its 3-word sequences in the lecture) and names the option the **lecture itself** establishes, or NONE; the key is delivered only if that is the key. A NONE goes to a second model family with the same text, which must find the key with its own verbatim quote. Two key-blind solves must also agree. Unproven → rejected and refilled. `server/engine/validators/keyProof.js` |
| 7 | Replace | Keep the requested count without lowering the bar | Spare candidates are written in the first wave (Hard +40%, Easy/Medium +20%) and the planned number per level is kept; rejected slots are then refilled from reserves in up to two rounds (depth strict until the last), each checked and proven again. Time budget: a quiz answers within 2 minutes of Generate with what is proven by then |
| 8 | Deliver | Tell the teacher exactly what happened | Notice: delivered count and mix, shortfall and why, points from material only, coverage |
| 9 | Confirm | No wrong key reaches students | Each question shows its tier and evidence on the review screen: **Answer verified by computation** (EXECUTED) or **Answer backed by your lecture** with the quote and timestamp (EVIDENCED). A live quiz cannot be published until every EVIDENCED question is confirmed by the teacher (one click each, or "Confirm all checked"). Model checkers share blind spots, so the last word on a non-computed key is the teacher's. `client/src/pages/CreateQuizText.jsx` |

## Why this is better than pasting the lecture into ChatGPT (measured, 28 Nov 2026)

| | One prompt to a chatbot (same lectures, same model family) | This pipeline |
|---|---|---|
| Wrong or flawed keys in hand review | 0 of 40, almost all recall | 6 of 347 delivered (29 Nov overnight runs); 4 of them are now stopped in code (#55, #56, #58) or at the source (#54); the 2 left (a misread lecture detail, a second standard answer) are lecture-backed and wait for the teacher's confirmation (step 9). Executed (computed) keys: none wrong since the second computation was added |
| Depth | ~65% recall ("What are the four conditions…") | trace, compute, apply and diagnose questions from the lecture's own examples |
| Difficulty labels | meaningless ("Which embedding model was used?" labelled Hard) | relative to this lecture, measured by the gate; Hard relabelled when it is one step |
| Evidence per question | none | quote + timestamp, or the computation |
| Coverage | the first part of the lecture | blueprint over all taught points, lecture first |
| Teacher control | copy and paste | review screen, replace per question, confirm before publishing |

What fails and why: the errors appear exactly where the system goes beyond recall (an invented "what if", a scenario with
invented numbers, a teacher's own misstatement). Model judges share blind spots ("Nine Judges, Two Effective Votes";
Kim et al., ICML 2025), so they are not the guarantee: computation is, for values, and the teacher's confirmation is,
for everything else. Full analysis and sources: `experiments/input_matrix/REDESIGN_2026-11-28.md`.

## Fallbacks (each explicit and reported)

| When | Then |
|---|---|
| The lecture cannot be read (provider busy) | The teacher is told and can retry; no second reader is substituted |
| Embeddings unavailable (quota) | Linkage by shared words only; logged |
| Calibration unavailable | Window difficulty labels stand; `calibration.status = unavailable` |
| A writer batch fails | Its targets are written one by one |
| A question fails its checks | Replaced from reserves of the same difficulty (nearest difficulty only if none is left); any shortfall stated |
| The provider is busy | The same point is retried after a pause (twice at most); the model is not swapped for a short reset |
| The request exceeds what the lecture supports | Capped; the reason is stated; optional fill from the neighbouring difficulty |

## Integration check (Autoencoders lecture, 27 Nov 2026; same writer, keys and time for both)

| | Earlier pipeline | This pipeline |
|---|---|---|
| Balanced 10: delivered / time / tokens | 10/10, 47 s, 59k | 10/10, 46 s, 85k (stricter gate: 4 rejected, all 4 replaced) |
| Hard 5: delivered / truly Hard / time / tokens | 5/5, 0 Hard (all relabelled Medium), 62 s, 139k | 5/5, 3 Hard, 31 s, 70k |

Runs: `experiments/cmp/ab/`. Planning also treats two points with the same meaning (embedding similarity ≥ 0.92) as one.

## Design points and their tests

`server/test/test_mcq_pipeline_design.js` (no network; model calls stubbed). The full pipeline on one real lecture is
the integration check.

| # | Design point | Test |
|---|---|---|
| D1 | Audio only → no linkage | D1 |
| D2 | Audio + material linked (words; meaning when wording differs) | D2a, D2b |
| D3 | Material only (notes, code, terminal, photos via vision) | D3 |
| D4 | Several materials: source kept, equal priority | D4 |
| D5 | Lecture first; material-only points fill only the shortfall, and the notice says so | D5a, D5b |
| D6 | Teacher's intent understood and given to the writer (e.g. no code for a conceptual class) | D6a, D6b |
| D7 | Topics, time per topic, subtopics, revisits merged | D7 |
| D8 | How well it was taught | Teaching score (Paper 2) |
| D9 | Capacity and an honest recommended count | D9 |
| D10 | Difficulty relative to this lecture, with guards; failure fallback | D10, D10b |
| D11 | Balanced follows the lecture | D11 |
| D12 | Fewer questions → most important points kept | D12 |
| D13 | More questions than supported → capped, explained | D13 |
| D14 | Grounded = answerable from what was taught; writer and gate see the same passage | D14 |
| D15 | Not trivial: per-difficulty demands | D15 |
| D16 | Several ways to make a question Hard | D16 |
| D17 | Variety of question types | D17 |
| D18 | Crisp questions | D18 |
| D19 | Distractors from lecture misconceptions; throwaways caught | D19 |
| D20 | Write → check → replace → accept; duplicates by meaning; a busy provider retried on the same point | D20a, D20b, D20c |
| D21 | Smart key use: the chosen model on every key (most token budget first) before any other model; short resets waited for | D21 |
| D22 | Medium/Hard must give a concrete case to work on; a recall-only stem gets one rewrite | D22 |
| D23 | Only planned code questions (output/trace/debug) must show code | D23 |
| D24 | No wrong key, no ungrounded question: delivered only with an exact lecture quote, two agreeing independent solves, and (for values) a sandboxed computation that reproduces the key; unproven → refilled | D42, D43 |
| D25 | Code checks no model can talk past: invented tool output, a numeric key the working does not reach, a snippet named but not shown, an unnamed "taught algorithm" | D37, D38, D40 |
| D26 | The lecture itself must decide a non-computed key (excerpts by stem and options; a second model family for NONE) | D48 |
| D27 | "The following operations" / "given the matrix" with nothing shown is incomplete | D49 |
| D28 | A solve() returning undefined is refused, not a crash that loses the quiz | D50 |
| D29 | Closed world: invented measured scenarios refused in code; proven keys carry EXECUTED / EVIDENCED and EVIDENCED needs the teacher | D51 |
