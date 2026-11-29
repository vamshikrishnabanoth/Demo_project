# Website audit, 29 Nov 2026 (live site https://kmit-khaoot.vercel.app, teacher account, phone-width layout)

Fixed in code on the branch (reaches the live site with the next deploy):

| Page | Problem | Fix |
|---|---|---|
| Every page (phone layout) | Opening the navigation menu crashed the page: "activeLiveQuiz is not defined" | `DashboardLayout.jsx` fetches the teacher's running live quiz itself |
| Crash screen | "SYSTEM INTERRUPTED · Session stability compromised · Emergency recovery active · Primary anomaly" | "Something went wrong · refresh to try again · Error · Show details" |
| Browser tab title | "Tactical Assessment & Arena" | "Quizzes from your lectures" |
| Login | "Roll Number" for everyone, lowercase "password"/"sign in", footer "Academic Management Infrastructure v1.0" | "Roll number, username or email", "Password", "Sign in", footer "KMIT · Quizzes from your lectures" |
| Loading screen | "Securing session… Connecting to Arena Session" | "Loading… Signing you in" |
| Teacher dashboard | "Universal AI Assessment Engine · All-in-one multimodal input studio · comprehensive assessments" | "Create a quiz · Quiz from your lecture" + one plain sentence |
| Create quiz (mode) | Claimed "Bloom's taxonomy & difficulty calibration (Level 1–5)" — not what the system does | Easy/Medium/Hard against your lecture; answer shows its lecture line or computation; you confirm before students see it |
| Lecture upload | Default count jumped to the lecture's capacity (30): the slow path | Starts at 10 (or fewer if the lecture supports fewer); capacity still shown as "up to N" |
| Lecture upload | "Ground-truth AI MCQ generator…", "4h memory-safe", "Docket materials — persisted to account", "Clear docket", "Target count" | Plain wording |
| Quiz review | "AI Intel Loaded", "command title", "Add New Data Point", "Network Link Failure", "Deployed to Games Arena" | Plain wording; per-question confirmation with evidence; "Confirm all" removed |
| My Quizzes | Titles were raw file names ("CN_UNIT_1_NOTES.docx.pdf", "….mp3") | Extensions and underscores removed when shown |
| Profile | "Back to system", "Roll Number" for a teacher, internal database ID shown | "Back to dashboard", "Username", ID hidden |
| Quiz analytics | "Tactical Memory Map", internal student database IDs under roll numbers | "Answers by student", IDs hidden |

| Student · Assessments | "Assessment Arena · Select a tactical trial to initiate your progression"; "LIVE COMPLETED" next to "Start assessment" | "Quizzes your teachers shared with you"; "Played live · practice again" |
| Student · History | "Quiz History & Yields · comprehensive repository of your tactical evolution and performance yields"; missed quizzes showed times "00:00:00 XX" | "Quiz History · every quiz you played…"; missed times show "—" |

| Rank (History vs quiz review) | Two rules: score only (History "#47") vs score-then-time strict position (review "#189") for the same attempt | One rule everywhere, as on the end-of-quiz screen: higher score first, then less time; only an exact tie on both shares a rank (`quizController.getStudentHistory`, `analyticsController` leaderboard) |
| Admin · overview | "System Operational" and the status cards ("PostgreSQL Operational", "WebSocket Connected", "JWT Active") were hard-coded green whatever the real state | Status from real state: database = the dashboard numbers loaded; live connection = the socket's state; JWT card removed |
| Admin · activity log | Every entry read "USER SUSPENDED: USER" (the entity type, not the account) | Shows the affected account from the log details |
| Admin · wording | "Admin Command Center — Enterprise Controls", "Total entities", "Enrolled degree candidates", "Super administrators", "System audit trail", "Infrastructure integrity" | Plain wording |

Admin side checked and working: overview counts (2,661 students, 12 teachers, 3 admins), year breakdown, student
directory with filters, import and promote entry points (opened, not used).

| Live room | Works end to end: PIN join → lobby → start → live answer tracking → security monitor (tab switch, split screen) → end → results | — |
| Match-Up | A 3-question quiz was padded to 8 pairs with unassigned demo questions (SQL injection, HTTPS, ransomware…); jargon footer "Active 3D hardware deflection stabilized" | Only the quiz's own questions (demo set only without a quiz); real pair count shown; plain wording |
| Cyber Quest | Points ladder inverted: Level 1 paid 5000, Level 5 paid 100; picker said "10-level" while the game has one level per question; lose screen "SYSTEM CRASH! Your neural matrix connection has collapsed" reads like a site error | Points rise with the level (100 → 5000); picker text fixed; "Game over — a wrong answer ends Cyber Quest" |
| Sprint Arena | Works; end screen "Your survival matrix has consolidated · correct splits" | Plain wording |
| Quiz builder | After publishing an assignment, teachers were sent to the students' page and bounced; audience label "All years • all branches • all sections (+1)" when only 1 student gets it; tabs "Manual Matrix / AIKEN Uplink", "Campaign title" | Back to My Quizzes; "Only 1 picked student"; "Write questions / Upload Aiken file / Paste Aiken text", "Quiz title" |

Still open (minor): Match-Up's game screen shows game points (2408) while the saved report shows quiz points (30) and
0 s time; the student can pick any game although the teacher chose one (decide if intended).

Student side checked and working: dashboard (PIN entry, Missions & Perks with points), navigation menu (no crash for
students), Assessments (11 shared quizzes), History, quiz review (score, time, per-question result), Profile.

Checked and working: dashboard, My Quizzes (140 quizzes, filters, preview/analytics links), Create quiz, lecture upload
with lecture reading, Profile, Quiz analytics (difficulty p, discrimination D, non-functioning distractors per question —
usable for the paper). Every API endpoint the dashboards call exists on the server.

Open — needs the owner:
1. Lecture upload shows a saved file titled "Autoencoders for Data Compression (1h 15m)" whose reading says
   "Introduction to Large Language Models". Either the file is misnamed or a stale reading is shown (a stale-cache bug
   was fixed on 28 Nov by bumping MODEL_VERSION). Owner (29 Nov): the file is an LLM lecture with the wrong name — the
   reading is correct; no bug.
2. (Done) Teaching score stuck on "Preparing…": live (old code) computes it in the background and loses it on a
   server restart; the page polled 2 minutes and then waited silently. Branch code computes it on request; the page
   now says the report is not ready instead of hanging.
3. Many test quizzes in the library ("load-testing-1", "test12", …) — owner's data, not touched.
4. (Done: one rank rule, see table.)
5. Students see internal test quizzes ("Deepa_mam_hardquestions_generation", "Phase 3 Acceptance: L08…",
   "Architecture E Validated Quiz…") and one quiz twice — teachers can unpublish them (data, not touched).
6. (Done 29 Nov 12:20–12:50) Live room and all three games played end to end with test quizzes given to the owner's
   own student account only (one live quiz, a Match-Up and a Sprint assignment, all titled "Audit test … please ignore").
   (Done) Admin department chart: renders on wide screens but had no labels; a legend (department · count) added.
7. All of these changes are compiled with esbuild but not yet run in a browser: they reach the site with the deploy.

## Games, 29 Nov afternoon (owner: each game tests a different aspect; the system recommends one; the teacher may choose)

| Area | Problem | Fix |
|---|---|---|
| Assignments | With the builder's game choice removed, assignments were saved as 'standard', and the server strips keys for 'standard' quizzes, so every game would have marked every answer wrong | Assignments always get their keys (`getQuizById`); only live quizzes keep keys server-side. The builder now saves a real game |
| Game choice | No reason to pick one game over another | `utils/gameFit.js` (code only): Match-Up = recall (only when every item fits a card: ≤25-word question, ≤8-word answer, no code), Sprint = fluency, Cyber Quest = mastery (recommended when ≥40% Medium/Hard/code or most items are long). Teacher sees the recommendation and may pick another; students see it first and may still practise in any game |
| Cyber Quest | One wrong answer ended an assignment, so the rest was never answered | 3 lives; a wrong answer costs one and the quest moves on; end screens show correct / total |
| Sprint | Fixed 45 s start for a 6-word recall item and a code trace alike; only the first 10 questions were used | Starting clock = reading time of the first five items (30–120 s); every question used; duration saved as real seconds |
| All games | Normalisers dropped each question's points, so the screen showed 10 per answer whatever the quiz gave | Points kept |

Measured on the 52 quizzes delivered at 13:30: Cyber Quest recommended for 36, Sprint for 16, Match-Up for none (64 of
304 generated items fit a card; generated items are mostly application questions). Match-Up therefore mainly suits
short teacher-written recall quizzes.
