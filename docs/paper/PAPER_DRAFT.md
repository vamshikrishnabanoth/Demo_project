# Proof-Gated Post-Class Quizzes from Real Lectures: Lecture-Relative Difficulty, Assessment Capacity, Teacher-Confirmed Evidence and Game Formats Matched to What They Measure

*Draft for the authors to rewrite in their own words. Numbers are from the 27–29 Nov 2026 runs (`experiments/input_matrix/`, hand review in `ISSUES.md`). References were found by web search; the authors must read and check each one. Scope (owner, 29 Nov): Paper 1 covers the teacher-side generation and the student-side games; the teaching report and management analytics are Paper 2.*

---

## Abstract

Teachers who want a short quiz after every class rarely have time to write one. Large language models (LLMs) can draft questions from a lecture in seconds, but a teacher cannot use them unread. Keys are sometimes wrong, questions drift outside what was taught, and "Hard" often only means "longer". We present a post-class quiz platform built on one rule: a question reaches students only when its key is backed by evidence, and the evidence decides who must look at it.

The system first turns any class input into a structured, citable reading of the lecture. Inputs include audio, video, slides, documents, handwriting, board photos, code, terminal sessions or a topic name. From that reading it computes, in code, what the lecture can be assessed on: an assessment capacity, an Easy/Medium/Hard scale relative to this lecture, and a blueprint chosen by importance. LLM-written questions are then accepted only through checks enforced in code:
- the lecture itself must decide the key;
- value keys must be reproduced by two independently written sandboxed programs;
- a closed-world rule refuses scenarios built on quantities the lecture never used.

Each delivered question carries a verification tier. EXECUTED questions are proven by computation. EVIDENCED questions are backed by a lecture quotation, and the teacher confirms them before students see them.

Students play the quiz in one of three games, each matched to what it measures: recall, fluency or mastery. The system recommends a game from the items themselves, and every game saves the same score.

We hand-reviewed all 651 delivered questions from 35 real cases (15+ input types, three languages, lectures up to two hours). 10 were defective (1.5%). Five of those are now refused in code. All five that remain are EVIDENCED, so they wait for the teacher's confirmation with the quotation shown. No EXECUTED key was wrong. Against a one-prompt chatbot on the same lectures, our questions asked students to apply or analyze about six times as often (29% vs 5%). The system runs on free-tier model APIs and returns a quiz from a two-hour lecture in about three minutes.

**Keywords:** automatic question generation, multiple-choice questions, verification, lecture understanding, human-in-the-loop, game-based assessment, educational technology

---

## 1. Introduction

A short quiz at the end of a class is one of the cheapest ways to see what students understood. In practice, writing one takes longer than giving the class, so it rarely happens. LLMs change the cost of drafting questions, and many tools now generate multiple-choice questions (MCQs) from a text [2]. Four problems keep a careful teacher from using such questions without reading every one.

1. **Correctness is assumed, not shown.** A distractor that is also correct, or a key that does not survive working the problem, is easy to miss. Most systems report correctness as a percentage after generation [2, 9], so a teacher still has to find the bad ones.
2. **Model checkers share blind spots.** Adding more LLM judges helps less than expected, because models from the same era make the same mistakes [20]. In our runs, every wrong key that reached delivery had passed two or more model checks.
3. **The lecture is not the source of truth.** A class is more than its slides. What the teacher spent twenty minutes on matters more than a slide shown for ten seconds, and material that was uploaded but never taught should not be examined.
4. **Difficulty and format are not tied to the class.** "Hard" for an introductory lecture is not "Hard" for a deep one. A game format that rewards speed measures something different from one that rewards working every question.

Our design rests on one rule: **a question is delivered only with evidence, and the kind of evidence decides whether the teacher must confirm it.** Our contributions are:

- **C1. Evidence-gated delivery with verification tiers.**
  - Every delivered question carries its evidence: a lecture verdict with an exact quotation, two agreeing key-blind solvers, and, for value answers, two independently written sandboxed programs that reproduce the key.
  - Questions proven by execution (EXECUTED) go straight to students.
  - Questions backed only by the lecture (EVIDENCED) are shown to the teacher with their quotation and must be confirmed before publishing.
  - This makes the residual risk explicit instead of hiding it in a percentage.
- **C2. Code checks for what models miss.** These rules run without any model:
  - a closed-world rule for invented measured quantities;
  - unshown-content checks ("the following commands…" with nothing shown);
  - an equivalent-option check.
  
  Each was measured over every delivered question of all runs, and each was kept only if it flagged real defects and almost nothing else.
- **C3. Lecture-relative difficulty and assessment capacity.** A reading of the lecture yields how many distinct questions each difficulty level can support, what Easy, Medium and Hard mean *for this class*, and a blueprint chosen by importance rather than lecture order.
- **C4. Game formats matched to the construct.**
  - Match-Up measures recall. It is offered only when every item fits a card.
  - Sprint measures fluency. Its clock is scaled to the items' reading load, so reading speed is not what is measured.
  - Cyber Quest measures mastery. Every item is answered in order, with three lives, so one slip does not end the measurement.
  - The recommendation is computed from the items. The teacher may override it, and every game saves the same quiz score.
- **C5. An evaluation on real, messy classroom input.** 35 cases covering more than fifteen input types and three languages, including same-topic lectures by two teachers. Every delivered key was hand-reviewed, and the results are compared with a one-prompt chatbot baseline.

## 2. Related work

**Automatic question generation.** Kurdi et al. reviewed 93 studies of automatic question generation for education [1]; a 2025 review notes that educational theory is still weakly integrated into generation [8]. Doughty et al. compared 651 GPT-4-generated with 449 human-written programming MCQs and found them well aligned with learning objectives [2].

**From lectures to questions.** Several systems generate questions from lectures:
- MCQs generated at scale from video-lecture transcripts and judged by humans, rules and LLMs [10];
- context selection from transcripts and keyframes for video-based question generation [11];
- agentic workflows targeting all Bloom levels on engineering-course transcripts [12];
- a self-hosted lecture-to-quiz pipeline with deterministic checks for duplicated options and multiple correct answers [13].

These systems generate from the lecture. None of them measures what the lecture can support, calibrates difficulty to this lecture, or makes the evidence behind each key decide whether a human must confirm it.

**Speech–slide alignment.** Aligning lecture speech with slides has a long history [14]. We use alignment to tell taught material from material that was only uploaded.

**Distractors and difficulty.** Surveys of distractor generation cover more than 100 methods [3, 7]. Difficulty has been estimated from text features, anchored to Bloom's taxonomy [1], or controlled with item response theory parameters [15]; LLM-assigned difficulty does not always match student performance [15]. We calibrate Easy, Medium and Hard against the depth of the specific lecture.

**Verification and LLM judges.**
- Self-consistency improves LLM reasoning [4].
- LLM judges approach human agreement but carry position, verbosity and self-enhancement biases [5].
- Programs can act as verifiers for math reasoning [16].
- LLMs' errors are strongly correlated across models and providers, which limits what a panel of model judges adds [20].

We therefore use execution where an answer can be computed, the lecture itself where it cannot, and the teacher for what neither settles.

**Game-based quizzes.** Reviews of game-based student response systems report gains in engagement and learning, with mixed effects across settings [21]. Test-speededness research shows that time limits change what a score measures [22]. We use these findings to match a game's rules to what it should measure, rather than offering one game for every quiz.

*(Authors: read each cited paper and check the details before submitting.)*

## 3. System overview

The platform has two roles in this paper:
- **Teachers** upload what they used in class (or type a topic), review the generated quiz with its evidence, and publish it live or as an assignment.
- **Students** play it live or as an assignment in one of three games.

The pipeline has nine steps (Fig. 1): **Read → Understand → Plan → Write → Check → Prove → Replace → Deliver → Confirm.**
- Only Write uses an LLM to create text.
- Understand uses an LLM to read meaning into small, citable units of the lecture.
- Prove uses LLMs only as solvers and judges, and their verdicts are cross-checked in code.
- Everything that decides **what** is asked and **whether** it is delivered is code.

Of 28 stages, 16 are code, 11 call a model, and 1 is the teacher (`docs/PIPELINE_LLM_MAP.md`). The writer and its checkers come from different model families, so a checker does not share the writer's blind spots. This assignment is fixed in code (`server/config/modelRoles.js`), so production runs what was tested.

*Fig. 1: `docs/paper1_architecture.svg`.*

## 4. Reading a lecture

**Input.**
- Speech is transcribed with timestamps. Code-mixed speech is translated to English, and the original is kept.
- Photos, scans and handwriting are read by a vision model, with OCR as backup.
- Slides, PDFs and documents keep their page or slide numbers.
- Code and terminal sessions are kept verbatim.

**Typed, citable blocks.**
- speech of at most 60 s or 170 words;
- one slide;
- one code construct;
- one or two terminal commands.

**Speech–material linkage.** Each material block is linked to the speech window that explains it. The link uses word overlap and multilingual embedding similarity, each z-normalised across windows, with a lecture-relative threshold. Unmatched material is read on its own, so taught material is told apart from material that was only uploaded.

**Teaching points.** An LLM lists the teaching points in each window: topic, depth (mentioned, explained, demonstrated), the teacher's example, question angles and misconceptions. A point is kept only if its quotation appears word for word in the cited block. For a typed topic, the system writes its own notes, and it states exact implementation details only when it is certain of them. A key that came from our own notes had claimed Python lists "double" their capacity, which is wrong.

**Calibration.** One blind pass over the whole lecture judges each point's role (core, supporting, peripheral) and each question angle's difficulty, relative to this lecture.

## 5. Assessment capacity and the blueprint

**Capacity.** For each difficulty level, capacity is the number of supported question angles. The recommendation is the number of distinct taught points at that level, and the teacher sees both before generating.

**Blueprint.** The plan picks points:
- lecture first, with material-only points used only when the lecture cannot fill the request;
- core before supporting before peripheral;
- by teaching time, depth, emphasis and revisits, not by lecture order.

A second question on the same point must test a different skill.

**Question types follow the class.** A code walkthrough yields trace and debug questions. A conceptual class yields no code questions.

## 6. Writing, checking and proving

**Writing and checking.** An LLM writes one question per planned target. It is given:
- the teacher's passage;
- what the difficulty means for this class;
- the question type;
- the lecture's misconceptions, for distractors.

Rule checks and one repair follow. A final quality gate then judges the question against the passage, and a key-blind solver from another model family answers it.

**Code checks.** A question is refused, with no model involved, if:
- it refers to content it does not show ("the following commands", "given the matrix", "this CREATE TABLE statement", "in the code snippet");
- two options say the same thing once quotes, escapes and spacing are ignored;
- its explanation's arithmetic does not reach the key;
- it sets up a scenario with **two or more measured quantities the lecture never used** (time, money, size, rate, text length), when the key is not a computed value. This is the closed-world rule.

Each rule was measured over every delivered question of all saved runs (up to about 2,200), and only rules that flagged real defects and nearly nothing else were kept. Two rules we tried and dropped were "key words absent from the lecture" (162 of 305 keys flagged, mostly paraphrases) and "error names in the key" (1 real defect in 4 flags).

**Proof.** A question is delivered only if all of the following hold:
1. **The lecture decides.** The prover receives lecture excerpts retrieved by the stem and by every option. It must name the option the lecture itself establishes, or NONE, and give a quotation, at least 75% of whose three-word sequences occur in the lecture. A non-computed key is delivered only if the lecture's verdict is the key. When the prover says NONE, a model from another family gives a second opinion.
2. **Independent agreement.** The prover and a key-blind solver from a different family must both choose the key.
3. **Computed.** When the answer is a value (a number, code output or a final state), two programs written independently by different model families must both reproduce the key's option and no other. They run in a sandbox with no I/O, no imports and a one-second limit. A program that returns a constant proves nothing.

**Verification tier.** Each proven question carries one of two tiers:
- **EXECUTED** (step 3 held): delivered as is.
- **EVIDENCED** (steps 1–2 only): on the review screen it shows its quotation, and the teacher ticks "I checked this question" before the quiz can be published. There is no "confirm all" button.

**Replacement.** Spare candidates, plus at most two replacement rounds, refill refused slots within a time budget. The notice states what was left and why.

## 7. Games matched to what they measure

Assignments are played in one of three games. Live quizzes use the classroom room. The rules follow the construct each game should measure:

| Game | Measures | Rule that makes it measure that | Offered when |
|---|---|---|---|
| Match-Up | Recall | Cards pair a short question with a short answer; a pair scores only if matched on the first try | Every item fits a card (≤25-word question, ≤8-word answer, no code) |
| Sprint Arena | Fluency | As many correct as possible before the clock runs out; the clock starts at the reading time of the first five items (4 s + about 4 words/s, 30–120 s), so reading load is not mistaken for slowness | Always |
| Cyber Quest | Mastery | Every item in order; a wrong answer costs one of three lives and the quest moves on, so one slip does not end the measurement | Always |

**Recommendation.** It is computed from the items (`client/src/utils/gameFit.js`):
- Cyber Quest when at least 40% of items are Medium, Hard or code, or most items take long to read;
- otherwise Match-Up when every item fits a card;
- otherwise Sprint.

The teacher sees the recommendation and the reason, and may pick another game. Students see it first and may still practise in any game.

**One score.** Every game saves the quiz's own points for each correct answer, which is the same number the report and the rank show. Rank is higher score first, then less time; only an exact tie on both shares a rank. Before this was unified, the same attempt showed game points (e.g. 2,408) on screen and quiz points (30) in the report, and two different ranks (#47 and #189).

## 8. Evaluation

**Inputs.** 35 cases:
- audio (mp3, m4a) and video (mp4);
- audio with a PDF, slides, an SQL terminal session or Java code;
- a PDF, slides or DOCX alone;
- handwritten notes and board photos;
- a code file, a terminal session, a topic name and three-line notes;
- Hindi and Telugu lectures, a noisy recording and two-hour lectures;
- three same-topic pairs taught by different teachers;
- three non-academic inputs (banter, a greeting, a prompt-injection attempt).

**Runs.** An overnight matrix on 28–29 Nov (347 delivered) and a fresh-quota matrix on 29 Nov at 13:30 IST (304 delivered). The second run used the live server's key count: 3 Groq and 1 Gemini free-tier keys.

**Hand review.** The authors read every delivered question against its lecture and recomputed every computed key by hand (651 questions).

**Baseline.** "Paste the lecture into a chatbot": the full lecture text in one prompt to a free model of the same class, asking for the same number of questions at the same difficulty.

**Judge.** A model used by neither system's checks judged both systems' questions. For each question it recorded blind-solve agreement, second-correct options, answerability from the lecture, Bloom level, triviality and duplicates.

**Faculty case study (planned, §9.7).** Two or three KMIT faculty each take one of their own lectures:
- Both our quiz and the chatbot's quiz are generated, with the same count.
- Faculty rate both sets blind to the source (1–5 each): correctness, grounding in the class, difficulty match, distractor quality and usefulness.
- They record the time spent confirming EVIDENCED questions and what they changed.
- Both quizzes go to their sections as post-class assignments, in counterbalanced order.
- Item analysis comes from the platform: difficulty p, discrimination D and non-functioning distractors per item.
- Students choose their game freely, and the platform logs the game, score, time per item and lives used.

## 9. Results

*Measured 27–29 Nov 2026 with free-tier models. Writer: qwen3.8-27b, with gpt-oss-120b for Hard items. Checkers: gpt-oss-20b and gpt-oss-120b. Reading, gate and prover: Gemini flash-lite. Transcription: whisper-large-v3-turbo.*

### 9.1 Every input type (Table 1)

| Input | Points read | Recommended (Balanced) | Balanced 10: delivered | Generate time |
|---|---|---|---|---|
| 2-hour OS lecture (audio) | 77 | 30 | 6–10 | 106–223 s |
| Handwritten notes (scanned PDF) | 22 | 19–30 | 6–10 | 96–220 s |
| DOCX (Git workflow) | 26 | 24–26 | 10 | 33–43 s |
| Hindi lecture (CI/CD) | 14 | 12–16 | 9–10 | 54–68 s |
| Telugu lecture (Docker) | — | 16 | 10 | 58 s |
| Audio + PPTX (binary trees) | 25 | 23 | 6–9 | 161 s |
| Video (mp4, PyTorch) | 7 | 6 | 6–7 | 130–141 s |
| Topic name only (SQL joins) | — | 10 | 10 | 79 s |
| Three-line notes (stacks) | 3 | 3 | 4–5 | 12 s |
| Greeting / banter / prompt injection | 0 | 0 | 0, refused with reason; the injected instruction was ignored | — |

*(Ranges span the 27 Nov and 29 Nov runs; authors: pick one run per row for the final table.)* When an input supports fewer questions than were asked for, the system delivers about the recommended number and says why.

### 9.2 Assessment capacity separates deep from introductory teaching (Table 4)

| Same topic, two teachers | Points | Demonstrated | Hard capacity |
|---|---|---|---|
| Linked lists, introductory (Neso) | 5 | 1 | 2 |
| Linked lists, deep (Striver) | 23 | 11 | 12 |
| RAG, beginners | 45 | 14 | 31 |
| RAG, complete 2-hour | 58 | 39 | 42 |

The reading measures depth as the teacher delivered it. **Delivered Hard questions do not yet follow capacity.** Free writer models often produce one-step "Hard" items, which the proof refuses or relabels (15 truly Hard of 304 delivered on 29 Nov; §10).

### 9.3 Hand review of every delivered question (Table 3)

| Run | Delivered | Defective | Now refused in code | Left, all EVIDENCED (teacher confirms) | Wrong EXECUTED keys |
|---|---|---|---|---|---|
| 28–29 Nov overnight | 347 | 6 | 4 | 2 | 0 |
| 29 Nov 13:30, fresh quota | 304 | 4 | 1 | 3 | 0 |
| **Total** | **651** | **10 (1.5%)** | **5** | **5** | **0** |

Defects that passed every model check, and what now stops them:

| Defect | Example | Now |
|---|---|---|
| Invented scenario quantities | "latency 3 s, cost $0.01 … three agents run in parallel"; "4097-character document, 4096-character model limit" | closed-world rule (code) |
| Content not shown | "the following SQL operations", "this CREATE TABLE statement", "in the code snippet" with nothing shown | unshown-content checks (code) |
| Equivalent options | `hello\n` vs `hello` (an EXECUTED-tier item) | equivalent-option check (code) |
| Wrong detail in our own topic notes | "Python lists double their capacity" | notes state details only when certain |
| Misread lecture detail | "DockerFile" vs "Dockerfile" capitalisation | teacher confirms (EVIDENCED) |
| Second standard answer | CI/CD "continuous delivery" keyed; "continuous deployment" also standard | teacher confirms |
| False presupposition | "what happens to the container's folder on the host?" (it never existed there) | teacher confirms |
| Untaught behaviour | an error message the lecture never showed | teacher confirms |

Earlier, before the lecture had to decide the key, the proof stopped other errors after the quality gate had passed them:
- a computed value matching no option (torque 4.71 vs key 1.82);
- a misconception shared by two models (binary tree of height 3: "min 7, max 8"; the second computation gives 4 and 15);
- invented tool output;
- false premises.

On 29 Nov the proof refused about 20% of candidates, and 304 of 455 requested questions were delivered.

### 9.4 Ours vs a chatbot (Table 2)

| | Ours | Chatbot (one prompt) |
|---|---|---|
| Questions judged | 41 | 40 |
| Wrong keys (judge) | 1 | 0 |
| Wrong keys (hand review) | — | 0 of 40 |
| Apply or analyze level | **12 (29%)** | 2 (5%) |
| Remember level | 10 (24%) | 25 (63%) |
| Input with no deliverable quiz | 0 | 1 (returned no questions) |

The chatbot is fast and, on these lectures, rarely wrong, because about two-thirds of its questions are recall. **The measurable difference is depth**, and with depth comes risk: the trace, compute and diagnose questions that make our quizzes useful are exactly where wrong keys appear. The chatbot gives the teacher no signal about which of its questions to check. Ours says which questions are proven by computation and which need a look.

### 9.5 Game recommendation on delivered quizzes

Over the 52 quizzes delivered on 29 Nov, the recommendation was Cyber Quest for 36 and Sprint for 16. It was Match-Up for none: only 64 of 304 generated items fit a card, because generated items are mostly application questions. Match-Up therefore suits short teacher-written recall quizzes. Sprint's starting clock ranged from 30 to 120 s, where the old fixed clock was 45 s. *(Student outcomes by game: §9.7.)*

### 9.6 Latency and cost

| Real lecture (end to end) | Transcribe | Read | Generate 10 | Total |
|---|---|---|---|---|
| Linked lists, 1 h (Striver) | 52 s | 20 s | 104 s | **176 s** |
| RAG, 2 h | 29 s | 61 s | 89 s | **180 s** |

These times were measured with the live server's free-tier key count. A deep two-hour lecture used about 110k tokens of gpt-oss-120b, plus about 350k of smaller models, for a Balanced and a Hard quiz together.

### 9.7 Faculty case study and student outcomes *(to be added)*

## 10. Discussion and limitations

**What the guarantee is.** No fully automatic system can promise zero wrong keys, because every model checker can share the writer's mistake [20]. Our guarantee is narrower and checkable:
- a value key is delivered only if two independent programs compute it;
- every other key reaches students only after the teacher has seen its lecture quotation and confirmed it.

In 651 delivered questions, every residual defect was in the second group.

| Limit | Cause | What would remove it |
|---|---|---|
| Teacher confirmation still needed for EVIDENCED questions | A model cannot be trusted to judge a key the lecture only implies | Measure confirmation time and what teachers catch (§9.7) |
| Fewer questions than requested, most often Hard | Free writer models produce one-step "Hard" items, which the proof refuses | A stronger writer, or a small writer fine-tuned on the pipeline's own proven questions |
| Good questions refused (paraphrased keys, the lecture verdict says NONE) | Quote support is checked by word overlap | An entailment model trained on the pipeline's quote–key pairs |
| A teacher's own misstatement can become a key | The lecture is the source of truth by design | The teacher's confirmation; a knowledge check only flags, never decides |
| Match-Up rarely fits generated quizzes | Generated items are long application questions | Short recall items written for Match-Up |
| Throughput | Free-tier daily token limits | Paid capacity or a self-hosted model |

## 11. Conclusion

A teacher does not need every generated question to be perfect. They need to know which ones to look at. Evidence-gated delivery gives them that:
- questions proven by computation go straight to students;
- questions backed by the lecture wait for one confirmation with the quotation shown;
- code rules stop the inventions that model checkers miss.

The same lecture reading yields an assessment capacity and a lecture-relative difficulty scale. On the student side, each game's rules are matched to what it should measure, and every game saves the same score.

**Future work:** the faculty case study; student outcomes by game; a fine-tuned writer. The teaching report and management analytics are Paper 2.

## Declarations

- **AI assistance:** AI tools were used in building the system and in drafting this manuscript. The authors reviewed, rewrote and take responsibility for all content. *(Adjust to the journal's policy.)*
- **Data:** classroom recordings were used with permission, and public lectures under their licences. *(Authors to confirm.)*
- **Code availability:** *(repository link)*. The evaluated pipeline is on `main` at commit 952fdf9 (deployed 29 Nov 2026; `GET /api/quiz/health` reports the running commit).

## References

*(Found by web search; authors must check each against the original and format it in the journal's style.)*

1. G. Kurdi, J. Leo, B. Parsia, U. Sattler, S. Al-Emari, "A Systematic Review of Automatic Question Generation for Educational Purposes," *International Journal of Artificial Intelligence in Education*, 30, 2020. doi:10.1007/s40593-019-00186-y
2. J. Doughty et al., "A Comparative Study of AI-Generated (GPT-4) and Human-crafted MCQs in Programming Education," *Proc. ACE 2024*, ACM. doi:10.1145/3636243.3636256 (arXiv:2312.03173)
3. E. Alhazmi et al., "Distractor Generation in Multiple-Choice Tasks: A Survey of Methods, Datasets, and Evaluation," *Proc. EMNLP 2024*. (arXiv:2402.01512)
4. X. Wang et al., "Self-Consistency Improves Chain of Thought Reasoning in Language Models," ICLR 2023 (arXiv:2203.11171).
5. L. Zheng et al., "Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena," *NeurIPS 2023 Datasets and Benchmarks* (arXiv:2306.05685).
6. *(moved to Paper 2: Demszky et al., automated feedback on teachers' uptake.)*
7. Awalurahman and Budi, "Automatic distractor generation in multiple-choice questions: a systematic literature review," *PeerJ Computer Science*, 2024.
8. Dong et al., "A literature review of research on question generation in education," *PeerJ Computer Science*, 2025 (article cs-3203).
9. *(Optional)* Systematic review and network meta-analysis of LLM-generated MCQs in health professions education (PMC12758716), 2026.
10. University of Michigan, "Generation and assessment of multiple-choice questions from video transcripts using large language models," 2024 (work in progress).
11. "Context Selection and Rewriting for Video-based Educational Question Generation," arXiv:2504.19406 (AAAI 2026).
12. "A Rigorous Evaluation of Agentic Large Language Model Workflows for Multiple Choice Question Generation in Advanced Engineering Courses," ASEE 2026 (peer.asee.org/59134).
13. "Self-hosted Lecture-to-Quiz: Local LLM MCQ Generation with Deterministic Quality Control," arXiv:2603.08729, 2026.
14. Anderer et al., "MaViLS, a Benchmark Dataset for Video-to-Slide Alignment," Interspeech 2024 (arXiv:2409.16765).
15. Difficulty control with Bloom conditioning or IRT, e.g. DiffiQG (arXiv:2505.07618). *(Authors: pick the one or two you read.)*
16. "Not All Votes Count! Programs as Verifiers Improve Self-Consistency of Language Models for Math Reasoning," arXiv:2410.12608, 2024.
17–19. *(moved to Paper 2: lecture-feature detection, lecture style assessment, LecEval.)*
20. E. Kim, A. Garg, K. Peng, N. Garg, "Correlated Errors in Large Language Models," ICML 2025. *(Authors: verify; we also cited a "nine judges, two effective votes" result in internal notes; find its source or drop it.)*
21. A. I. Wang, R. Tahir, "The effect of using Kahoot! for learning – A literature review," *Computers & Education*, 149, 2020.
22. Y. Lu, S. G. Sireci, "Validity issues in test speededness," *Educational Measurement: Issues and Practice*, 26(4), 2007.
