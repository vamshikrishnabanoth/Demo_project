# Management dashboard ("Insights")

**Question it answers:** *Is what our teachers teach reaching our students, and where should we help?*
**For:** Academic Leadership (HODs and academic directors) and every teacher (their own classes only).
**Built:** 12 Dec. Page `/insights`. Academic Leadership logs straight into it; teachers see it as **My Classes**.

## 0. Roles

| Shown as | Stored role | Who | Sees |
|---|---|---|---|
| Student | `student` | students | quizzes, perks |
| Teacher | `teacher` | faculty | their quizzes; Insights for their own classes, with their full teaching report |
| **Operations** | `admin` (unchanged, so existing accounts keep working) | office staff, perks desk, security guards scanning lunch passes | student records, perks, scanners. **No academic insights** |
| **Academic Leadership** | `management` (new) | HOD (a department set on the account) or academic director (whole college) | Insights for their department or the college; teaching as summaries |

Operations creates Academic Leadership accounts from the admin dashboard (new **Academic Leadership** tab). The
**Insights scope** field takes either a department (an HOD) or "Whole college" (an academic director).

## 1. Ground rules (built into the code, not just the UI)

| Rule | Where it is enforced |
|---|---|
| No teacher rankings. Lectures are listed by date, never sorted by a score | `buildLectures` sorts by date; no endpoint returns a ranking |
| A group smaller than 5 students shows "n<5", not a number (this includes option shares) | `measure()` in `server/services/insights.js`, `MIN_GROUP = 5` |
| Quiz results describe a class's understanding, never the teacher | Alert and comparison texts are facts ("CSM 2-A scored 35% on X, CSE 2-A 58%"); a test checks they contain no blame words |
| Sections are compared only on the same questions (runs of one saved quiz) | `buildCompare` groups by `templateId` |
| Management sees a teaching **summary** (overall + 4 parts); the teacher sees the full report with quotes and tips | `teachingSummary(lm, full)`; `full` is true only for the teacher's own scope |
| Teachers see only their own quizzes | `routes/insights.js` filters `createdById = me` for teachers |
| Read-only | No endpoint writes anything; no new table or migration |

## 2. Screens (simplified 12 Dec: few views, plain sentences)

**Academic Leadership**
| View | Answers |
|---|---|
| **Overview** | 4 numbers (students who took quizzes and the share of registered students, quizzes, answers correct, students who may need support); **Needs attention** (a topic weak in 2+ sections, a section dropping, a section with no quiz in 21 days); **Sections** (took part, answers correct, last 4 weeks up/steady/down, students needing support); the 5 hardest topics |
| **Teachers** | One card per teacher, alphabetical: teaching score and students correct; strongest and weakest part of teaching; *"points explained clearly were X% correct, points explained briefly Y%"*; a note when most quiz questions were Easy; topics on demand |
| **Find a topic** | Who taught it, when, how (lecture minutes, depth, the teacher's words), and how each section answered |

**Teacher (My Classes)**
| View | Answers |
|---|---|
| **What to do next** | Topics to revisit (under 50%); common wrong answers (the question and the wrong option most students chose); points to go over again (*explained briefly and missed*: explain again; *explained clearly, still missed*: practice or a worked example); students who may need help, with their weakest topics |
| **My lectures** | Each lecture's full teaching report and how students answered each topic |
| **Check my questions** | Per question: share correct, which options were picked, warnings only where needed (a likely wrong key, an option nobody picks) |

The server still computes section comparisons, weekly trends and correlations (`/api/insights/compare`, `overview.trend`, `teaching-learning.groups`) for the paper; they are not shown on screen.

## 3. Architecture

```
Supabase (read-only use)                       EC2 disk
  Quiz (questions JSON: topic, lectureSource)    storage/lecture_model_cache/<id>.json
  Result (answers JSON: selectedOption,            (segments, units with depth + quotes,
          isCorrect, questionIndex)                 teaching report v4)
  User (studentBranch, year, section)
        │                                                 │
        └──────► routes/insights.js ◄────── lectureModel.getById(lectureSource.lectureModelId)
                 (auth, scope, 5-min in-memory cache, ≤ 20,000 results, window 7–365 days)
                        │
                 services/insights.js (pure functions, unit-tested)
                   flatten → one row per answered question
                     {quiz, question, student, section, topic, subtopic, difficulty, correct, option, time}
                   buildOverview / buildTopicSearch / buildCompare / buildItems / buildLectures
                        │
                 client/src/pages/Insights.jsx (six tabs)
```

**API** (all `GET`, teacher or admin token):
- `/api/insights/overview?days=120`
- `/api/insights/topic?q=deadlock`
- `/api/insights/compare`
- `/api/insights/quizzes`
- `/api/insights/quiz/:id`
- `/api/insights/lectures`

**The key link:** every question made from a lecture carries `lectureSource` (lecture id, unit id, topic, subtopic, time).
This is how a wrong answer traces back to the minute of the lecture, the point the teacher made, and the teaching report.
That chain, from institution to section, topic, question, lecture minute and the teacher's quote, is paper 2's main contribution.

## 4. Tested

- `server/test/test_insights.js`: 38 tests on synthetic classes with **planted problems**. Each one is found, and nothing
  else is flagged:
  - a weak topic in two sections;
  - one shared mistake;
  - a reversed answer key (negative separation);
  - an option nobody picks;
  - a section that drops 90% → 50%;
  - a 3-student group that must show no number;
  - explanation level rising with marks;
  - one well-explained point that is still missed;
  - one struggling student;
  - participation against section size.
- Checked in the browser on a mock API serving the real route code with synthetic data, as both management and a teacher.
- **Not yet seen with real KMIT data.** Students need `studentBranch`, `year` and `section` recorded (they are, for imported
  students), and quizzes need to have been taken.

## 5. Known gaps (next steps)

1. **Subject.** A quiz has no subject field; topics come from the lecture reading. A subject list would let the HOD filter "ML" across teachers.
2. **Teacher → subject → section mapping.** "Who teaches CSE 2-A ML" is only inferred from who made the quiz.
3. **Teaching → learning needs new reports.** Per-point ratings are saved only in reports made after 12 Dec (`pointLevels`); older reports show in the other tabs only.
4. **Exam calendar and timetable** for the before/after exams and morning/evening trends.
5. **Common topic names across teachers.** "Linked list insertion" and "Inserting nodes" are separate rows until a shared topic list or embedding grouping exists.
