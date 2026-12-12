# Question bank: what it is and how to switch it on

For the person who manages the production server's `.env`. Code: `server/services/questionBank.js`, which is called from
`server/controllers/quizController.js` (the `startQuestionBank` and `generateQuestions` wrappers). It has been deployed since `cbdd64c` and is **off** until it is switched on.

## 1. The idea in one paragraph

Today, when a teacher presses **Generate**, every question is written and checked in the ~2 minutes the teacher waits.
Easy and Medium questions pass easily in that time. Hard questions often don't, because they need the one free reasoning model
(gpt-oss-120b, ~8K tokens/minute) and several checks each. So a teacher who asks for 10 Hard can get fewer.
The bank moves that work earlier. **When the lecture is read in the preview step, the server starts writing and
proving questions in the background.** By the time the teacher presses Generate, proven questions are waiting, and only
the shortfall is written live.

Nothing is skipped. Banked questions go through the same writer, quality gate, answer-key proof and blind
solve as live questions.

## 2. How it works (architecture)

```
Teacher uploads lecture ──► Preview reads it (lecture model) ──► startQuestionBank(lm)
                                                                       │  queue (one lecture at a time)
                                                                       ▼
                                             fillOne: for Hard, then Balanced:
                                               rounds of the normal pipeline (10-min budget each)
                                               until bank = min(recommended count, cap)
                                               or 2 rounds in a row add nothing
                                                                       │
                                             storage/question_bank/<lectureId>.json
                                                                       │
Teacher presses Generate ──► take(): serve from the bank (questions are used up, so a 2nd quiz gets new ones)
                          └─► only the remainder is written live, avoiding topics already served
                          └─► refill starts again in the background
```

Rules built in:
- **Teachers always come first.** A fill pauses while any teacher's live generation is running, so a waiting teacher
  gets the keys first.
- **One fill at a time**, so the background work never runs several lectures in parallel on the shared keys.
- **Hard is filled first** because it is the slow, scarce level.
- **A Hard bucket holds only questions that are still Hard after checking.** If the checks downgrade a question to Medium,
  it moves to the Balanced bucket. It is never served as Hard.
- **Unticked topics are left in the bank.** If the teacher unticks a topic, questions on it are not served.
- **Storage** is one JSON file per lecture in `server/storage/question_bank/`, next to the lecture-model cache. It needs no database change.

## 3. Cost: why it is off by default

Each lecture costs about **100K–300K tokens of background work**. On 11 Dec, 14 lectures used up every key's daily
quota by 08:00, and live teachers were starved. **Switch it on only if the server has enough keys** (rule of thumb: at least 8–10 working
Groq keys with gpt-oss-120b access, plus Gemini), or lower the caps (section 4).

## 4. How to switch it on

Add these to the **production** server `.env` (`server/.env` on EC2), then restart the backend (`pm2 restart quiz-backend`, the same command the
deploy workflow uses):

```
BANK=on
# Optional (defaults shown):
BANK_TARGETS=hard:10,balanced:15     # cap per lecture per bucket; lower = cheaper, e.g. hard:5,balanced:10
BANK_FILL_BUDGET_MS=600000           # time budget of one background round (10 min)
BANK_WAIT_MS=25000                   # at Generate, wait up to 25 s for a running fill to catch up
```

- Switch off: `BANK=off` (this always wins), then restart. Existing bank files are simply ignored.
- Hard only (the cheapest useful setting): `BANK_TARGETS=hard:10`. Easy, Medium and Balanced stay live.

## 5. How to check it is working

1. Server log after a lecture preview:
   `[QuestionBank] <id> hard: round 1 added 4 (now 4/10) in 212 s`
2. At Generate:
   `[QuestionBank] <id>: served 8 of 10 from the bank; writing 2 now`
   and the teacher sees: "8 of 10 questions were prepared and checked after the lecture was read; 2 were written now."
3. Files appear in `server/storage/question_bank/`.

If the log shows `round N added 0` repeatedly, or live generations start failing with rate-limit errors, the keys are out
of quota. In that case, lower `BANK_TARGETS` or set `BANK=off`.

## 6. What it does not do

- It does not use any key the live path doesn't already use, and it needs no new key.
- It does not change any question's content or checks. It only changes *when* they are written.
- It does not survive a server **rebuild that wipes `storage/`**. The bank is then refilled the next time each lecture is previewed.
