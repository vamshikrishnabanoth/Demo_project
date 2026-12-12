import { useState, useEffect, useContext, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../utils/api';
import AuthContext from '../context/AuthContext';
import DashboardLayout from '../components/DashboardLayout';
import { cleanQuizTitle } from '../utils/cleanTitle';
import { Search, ListChecks, BookOpen, AlertTriangle, Info, Loader2, Users, GraduationCap, LayoutDashboard, Target, ArrowUpRight, ArrowDownRight, ArrowRight } from 'lucide-react';

/*
 * Insights (12 Dec, simplified). Few views, each answering one question in plain words:
 *   Academic Leadership: Overview (where to help), Teachers (each teacher's teaching and their students' learning),
 *   Find a topic.
 *   Teacher (My Classes): What to do next, My lectures, Check my questions.
 * Rules: no rankings; groups under 5 students show no number; quiz results describe understanding, not the teacher.
 */

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

// Colour by share correct; "not enough data" is grey, never a colour that reads as a verdict.
const tone = (p) => (p == null ? 'bg-slate-100 text-slate-400' : p >= 75 ? 'bg-emerald-100 text-emerald-800' : p >= 55 ? 'bg-lime-100 text-lime-800' : p >= 40 ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800');

const Pct = ({ m, small }) => (
    <span title={m && m.enough ? `${m.attempts} answers from ${m.students} students` : `Fewer than 5 students (${m ? m.students : 0})`}
        className={`inline-block rounded-lg font-black tabular-nums ${small ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-1 text-xs'} ${tone(m && m.enough ? m.understanding : null)}`}>
        {m && m.enough ? `${m.understanding}%` : 'n<5'}
    </span>
);

const Card = ({ children, className = '' }) => <div className={`bg-white border border-slate-200 rounded-3xl p-6 shadow-[0_8px_28px_rgba(15,23,42,0.05)] ${className}`}>{children}</div>;
const H = ({ children, note }) => (
    <div className="mb-4">
        <h2 className="text-lg font-black text-slate-900">{children}</h2>
        {note && <p className="text-xs text-slate-500 mt-1">{note}</p>}
    </div>
);
const Empty = ({ children }) => <p className="text-sm text-slate-500 py-6 text-center">{children}</p>;
const Loading = () => <div className="flex items-center gap-2 text-slate-500 py-10 justify-center"><Loader2 className="animate-spin" size={18} /> Loading…</div>;

function useInsights(path, params, deps) {
    const [state, setState] = useState({ loading: true, data: null, error: null });
    const load = useCallback(async () => {
        setState(s => ({ ...s, loading: true, error: null }));
        try { const res = await api.get(path, { params }); setState({ loading: false, data: res.data, error: null }); }
        catch (e) { setState({ loading: false, data: null, error: e?.response?.data?.msg || e.message || 'Could not load.' }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
    useEffect(() => { if (path) load(); }, [load, path]);
    return state;
}


const TeachingSummary = ({ t, full }) => {
    if (!t) return <p className="text-xs text-slate-400">No teaching report for this lecture.</p>;
    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-black text-slate-900">Delivery {t.overall}/100</span>
                {t.dimensions.map(d => <span key={d.key} className="px-2 py-0.5 rounded-lg bg-slate-100 text-slate-700">{d.label}: {d.percent}</span>)}
                <span className="text-slate-400">confidence {String(t.confidence || '').toLowerCase()}</span>
            </div>
            {full && t.improvements && t.improvements.length > 0 && (
                <ul className="text-xs text-slate-600 list-disc ml-4">{t.improvements.slice(0, 3).map((x, i) => <li key={i}>{typeof x === 'string' ? x : x.text || x.fix || JSON.stringify(x)}</li>)}</ul>
            )}
            {full && t.evidence && t.evidence.some(e => e.evidence.length) && (
                <div className="text-xs text-slate-600 space-y-1">{t.evidence.filter(e => e.evidence.length).slice(0, 3).map(e => <p key={e.key}><b>{e.label}:</b> “{e.evidence[0].quote}”</p>)}</div>
            )}
        </div>
    );
};

function TopicSearch({ days, initial, management }) {
    const [q, setQ] = useState(initial || '');
    const [query, setQuery] = useState(initial || '');
    useEffect(() => { if (initial) { setQ(initial); setQuery(initial); } }, [initial]);
    const { loading, data, error } = useInsights(query.trim().length >= 2 ? '/insights/topic' : null, { q: query, days }, [query, days]);
    return (
        <div className="space-y-6">
            <Card>
                <form onSubmit={(e) => { e.preventDefault(); setQuery(q); }} className="flex gap-3">
                    <input value={q} onChange={e => setQ(e.target.value)} placeholder="Type a topic, e.g. deadlock, linked list, regression"
                        className="flex-1 rounded-2xl border border-slate-200 px-4 py-3 text-sm focus:outline-none focus:border-[#ea580c]" />
                    <button className="px-5 py-3 rounded-2xl bg-[#ea580c] text-white text-xs font-black uppercase tracking-wider">Search</button>
                </form>
                <p className="text-xs text-slate-500 mt-2">Shows every class that taught the topic: who, when, how it was taught (from the lecture), and how each section answered.</p>
            </Card>
            {query.trim().length < 2 ? null : loading ? <Loading /> : error ? <Empty>{error}</Empty> : data.classes.length === 0 ? <Empty>No class matched “{query}”.</Empty> : data.classes.map(c => (
                <Card key={c.quizId}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                            <h3 className="font-black text-slate-900">{cleanQuizTitle ? cleanQuizTitle(c.title) : c.title}</h3>
                            <p className="text-xs text-slate-500">{c.runs > 1 ? `${c.runs} runs, ${fmtDate(c.firstDate)} – ${fmtDate(c.date)}` : fmtDate(c.date)}{management && c.teacher ? ` · ${c.teacher}` : ''}{c.lecture ? ` · lecture “${c.lecture.title}”${c.lecture.duration ? `, ${c.lecture.duration}` : ''}` : ''}</p>
                        </div>
                        <div className="text-right"><Pct m={c.understanding} /><p className="text-[10px] text-slate-500 mt-1">{c.questions} question{c.questions === 1 ? '' : 's'} on it</p></div>
                    </div>
                    <div className="grid md:grid-cols-3 gap-5 mt-4">
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">How it was taught</p>
                            {c.taught.length === 0 && c.points.length === 0 ? <p className="text-xs text-slate-400">No lecture reading linked.</p> : (
                                <ul className="space-y-1.5 text-xs text-slate-700">
                                    {c.taught.map((s, i) => <li key={i}><b>{s.time || ''}</b> {s.title}{s.delivery ? <span className="ml-1 px-1.5 rounded bg-slate-100 text-slate-600">{String(s.delivery).toLowerCase()}</span> : null}</li>)}
                                    {c.points.map((p, i) => <li key={`p${i}`}>{p.subtopic} <span className="text-slate-400">({String(p.depth || '').toLowerCase()})</span>{p.quote ? <span className="block text-slate-500 italic">“{p.quote}”</span> : null}</li>)}
                                </ul>
                            )}
                        </div>
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">How sections answered</p>
                            {c.bySection.length === 0 ? <p className="text-xs text-slate-400">No section recorded.</p> : <ul className="space-y-1 text-xs">{c.bySection.map(s => <li key={s.section} className="flex items-center gap-2"><span className="w-24 font-semibold">{s.section}</span><Pct m={s} small /></li>)}</ul>}
                        </div>
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">{management ? 'Teaching summary' : 'Your teaching report'}</p>
                            <TeachingSummary t={c.teaching} full={!management} />
                        </div>
                    </div>
                </Card>
            ))}
        </div>
    );
}

/* ── Compare sections ─────────────────────────────────────────────────────── */

function Questions({ days, quizId, setQuizId, management }) {
    const list = useInsights('/insights/quizzes', { days }, [days]);
    const detail = useInsights(quizId ? `/insights/quiz/${quizId}` : null, { days }, [quizId, days]);
    return (
        <div className="space-y-6">
            <Card>
                <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Quiz</label>
                {list.loading ? <Loading /> : (
                    <select value={quizId || ''} onChange={e => setQuizId(e.target.value)} className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm">
                        <option value="">Choose a quiz…</option>
                        {(list.data?.quizzes || []).map(q => <option key={q.id} value={q.id}>{fmtDate(q.createdAt)} · {q.title}{management && q.teacher ? ` · ${q.teacher}` : ''} · {q.responses} students</option>)}
                    </select>
                )}
                <p className="text-xs text-slate-500 mt-2">For each question: how many got it right and which wrong answers they picked. Warnings appear only where something needs your attention.</p>
            </Card>
            {!quizId ? null : detail.loading ? <Loading /> : detail.error ? <Empty>{detail.error}</Empty> : (
                <>
                    {detail.data.students < 30 && <Card className="!p-4"><p className="text-xs text-amber-700 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" />Only {detail.data.students} students answered. Treat these numbers as indicative: about 30 are needed for stable question statistics.</p></Card>}
                    {detail.data.items.map(it => (
                        <Card key={it.index}>
                            <div className="flex items-start justify-between gap-4">
                                <div>
                                    <p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Q{it.index + 1} · {it.topic}{it.subtopic ? ` · ${it.subtopic}` : ''} · {it.difficulty}{it.lectureTime ? ` · taught at ${it.lectureTime}` : ''}</p>
                                    <p className="text-sm font-semibold text-slate-900 mt-1 whitespace-pre-line">{it.question}</p>
                                </div>
                                <div className="text-right shrink-0"><Pct m={it} /></div>
                            </div>
                            <div className="mt-3 space-y-1.5">
                                {it.options.map(o => (
                                    <div key={o.label} className="flex items-center gap-3 text-xs">
                                        <span className={`w-6 font-black ${o.label === it.correctOption ? 'text-emerald-700' : 'text-slate-500'}`}>{o.label}</span>
                                        <div className="flex-1 h-5 bg-slate-100 rounded-lg overflow-hidden relative">
                                            <div className={`h-full ${o.label === it.correctOption ? 'bg-emerald-400' : 'bg-slate-300'}`} style={{ width: `${o.picked || 0}%` }} />
                                            <span className="absolute inset-0 px-2 flex items-center text-slate-800 truncate">{o.text}</span>
                                        </div>
                                        <span className="w-10 text-right tabular-nums font-bold">{o.picked == null ? '—' : `${o.picked}%`}</span>
                                    </div>
                                ))}
                            </div>
                            {it.flags.length > 0 && <ul className="mt-3 space-y-1">{it.flags.map((f, i) => <li key={i} className="text-xs text-amber-700 flex gap-2"><AlertTriangle size={13} className="shrink-0 mt-0.5" />{f}</li>)}</ul>}
                        </Card>
                    ))}
                </>
            )}
        </div>
    );
}

/* ── Lectures & teaching ──────────────────────────────────────────────────── */

function Lectures({ days, management }) {
    const { loading, data, error } = useInsights('/insights/lectures', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    return (
        <div className="space-y-6">
            <Card className="!p-4"><p className="text-xs text-slate-600 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" />
                {management
                    ? 'Listed by date. The delivery score describes how a lecture was delivered (clarity, examples, depth, structure). It is not a measure of the teacher and is never ranked. Teachers see their full report with quotes; this view shows the summary.'
                    : 'Your lectures, listed by date, with your teaching report and how your classes answered each topic. Only you and management (as a summary) see this.'}
            </p></Card>
            {data.lectures.length === 0 ? <Card><Empty>No quiz made from a lecture recording yet.</Empty></Card> : data.lectures.map(l => (
                <Card key={l.lectureId}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                            <h3 className="font-black text-slate-900">{l.title || 'Lecture'}</h3>
                            <p className="text-xs text-slate-500">{fmtDate(l.date)}{management && l.teacher ? ` · ${l.teacher}` : ''}{l.duration ? ` · ${l.duration}` : ''} · {l.quizIds.length} quiz{l.quizIds.length === 1 ? '' : 'zes'}</p>
                        </div>
                        <Pct m={l.understanding} />
                    </div>
                    <div className="grid md:grid-cols-2 gap-5 mt-4">
                        <div><p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">{management ? 'Teaching summary' : 'Teaching report'}</p><TeachingSummary t={l.teaching} full={!management} /></div>
                        <div><p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">How students answered, by topic</p>
                            <ul className="space-y-1 text-xs">{l.topics.map(t => <li key={t.topic} className="flex items-center gap-2"><Pct m={t} small /><span>{t.topic}</span></li>)}</ul>
                        </div>
                    </div>
                </Card>
            ))}
        </div>
    );
}

/* ── Trends ───────────────────────────────────────────────────────────────── */

const pctOf = (m) => (m && m.enough ? m.understanding : null);
const Stat = ({ label, value, note }) => (
    <Card className="!p-5"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">{label}</p><p className="text-2xl font-black text-slate-900 mt-1 tabular-nums">{value}</p>{note && <p className="text-xs text-slate-500 mt-0.5">{note}</p>}</Card>
);
// Last 4 weeks against the 4 before, from the weekly trend.
function change(trend) {
    const avg = (xs) => { const v = xs.map(x => x.understanding).filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const now = avg(trend.slice(-4)), before = avg(trend.slice(-8, -4));
    return now == null || before == null ? null : Math.round(now - before);
}
const Change = ({ d }) => d == null ? <span className="text-slate-400 text-xs">—</span>
    : Math.abs(d) < 5 ? <span className="text-slate-500 text-xs flex items-center gap-1"><ArrowRight size={13} />steady</span>
    : d > 0 ? <span className="text-emerald-700 text-xs font-bold flex items-center gap-1"><ArrowUpRight size={13} />up {d}</span>
    : <span className="text-rose-700 text-xs font-bold flex items-center gap-1"><ArrowDownRight size={13} />down {-d}</span>;

/* ══ Academic Leadership ══════════════════════════════════════════════════ */
function LeadOverview({ days, onTopic }) {
    const ov = useInsights('/insights/overview', { days }, [days]);
    const st = useInsights('/insights/students', { days }, [days]);
    if (ov.loading || st.loading) return <Loading />;
    if (ov.error) return <Empty>{ov.error}</Empty>;
    const o = ov.data, s = st.data || { participation: [], supportBySection: [], supportCount: 0 };
    const part = new Map(s.participation.map(p => [p.section, p]));
    const support = new Map(s.supportBySection.map(x => [x.section, x.students]));
    const regs = s.participation.filter(p => p.registered);
    const tookPart = regs.length ? Math.round(100 * regs.reduce((n, p) => n + p.tookAny, 0) / regs.reduce((n, p) => n + p.registered, 0)) : null;
    const alerts = o.alerts.filter(a => a.kind !== 'misconception').slice(0, 6);
    return (
        <div className="space-y-6">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <Stat label="Students who took quizzes" value={o.totals.students} note={tookPart != null ? `${tookPart}% of registered students` : null} />
                <Stat label="Quizzes" value={o.totals.quizzes} />
                <Stat label="Answers correct" value={o.totals.understanding == null ? '—' : `${o.totals.understanding}%`} />
                <Stat label="Students who may need support" value={s.supportCount} />
            </div>
            <Card>
                <H note="Facts from quiz answers that are worth a look. Not a judgement of anyone.">Needs attention</H>
                {alerts.length === 0 ? <Empty>Nothing needs attention right now.</Empty> : (
                    <ul className="space-y-2.5">{alerts.map((a, i) => (
                        <li key={i} className="flex items-start gap-3 text-sm"><AlertTriangle size={16} className={`${a.severity === 'high' ? 'text-rose-600' : 'text-slate-400'} mt-0.5 shrink-0`} />
                            <span className="text-slate-800">{a.text}{a.topic && <button className="ml-2 text-xs font-bold text-[#ea580c] hover:underline" onClick={() => onTopic(a.topic)}>see topic</button>}</span></li>
                    ))}</ul>
                )}
            </Card>
            <Card>
                <H note={`Sections with fewer than ${o.minGroup} students who took quizzes show no number.`}>Sections</H>
                {o.sections.length === 0 ? <Empty>No quiz answers yet.</Empty> : (
                    <div className="overflow-x-auto"><table className="w-full text-sm">
                        <thead><tr className="text-left text-[10px] uppercase tracking-widest text-slate-500"><th className="py-2">Section</th><th>Took part</th><th>Answers correct</th><th>Last 4 weeks</th><th>May need support</th></tr></thead>
                        <tbody>{o.sections.map(x => { const p = part.get(x.section); return (
                            <tr key={x.section} className="border-t border-slate-100">
                                <td className="py-2.5 font-bold text-slate-900">{x.section}</td>
                                <td className="tabular-nums">{p && p.participation != null ? `${p.participation}%` : '—'}</td>
                                <td><Pct m={x} /></td>
                                <td><Change d={x.enough ? change(x.trend) : null} /></td>
                                <td className="tabular-nums">{support.get(x.section) || 0}</td>
                            </tr>); })}</tbody>
                    </table></div>
                )}
            </Card>
            <Card>
                <H note="Lowest share of correct answers across all classes.">Topics students find hardest</H>
                {o.hardestTopics.length === 0 ? <Empty>Not enough data yet.</Empty> : (
                    <ul className="space-y-2">{o.hardestTopics.slice(0, 5).map(t => (
                        <li key={t.topic} className="flex items-center gap-3 text-sm"><Pct m={t} /><button className="font-semibold text-slate-800 hover:text-[#ea580c] text-left" onClick={() => onTopic(t.topic)}>{t.topic}</button><span className="text-xs text-slate-500">{t.sections} section{t.sections === 1 ? '' : 's'}</span></li>
                    ))}</ul>
                )}
            </Card>
        </div>
    );
}

function LeadTeachers({ days }) {
    const tc = useInsights('/insights/teachers', { days }, [days]);
    const tl = useInsights('/insights/teaching-learning', { days }, [days]);
    const [open, setOpen] = useState(null);
    if (tc.loading || tl.loading) return <Loading />;
    if (tc.error) return <Empty>{tc.error}</Empty>;
    const link = new Map(((tl.data && tl.data.byTeacher) || []).map(x => [x.teacher, x]));
    return (
        <div className="space-y-4">
            <p className="text-xs text-slate-500 flex gap-2 px-1"><Info size={14} className="shrink-0 mt-0.5" />Alphabetical, never ranked. The teaching score describes how lectures were delivered; the student figure describes how their classes answered.</p>
            {tc.data.teachers.length === 0 ? <Card><Empty>No quizzes yet.</Empty></Card> : tc.data.teachers.map(t => {
                const parts = t.delivery ? t.delivery.parts.filter(p => p.average != null) : [];
                const best = parts.slice().sort((a, b) => b.average - a.average)[0];
                const weak = parts.slice().sort((a, b) => a.average - b.average)[0];
                const l = link.get(t.name);
                const easyHeavy = t.difficultyMix && t.difficultyMix.Easy >= 60;
                return (
                    <Card key={t.teacherId}>
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div><h3 className="font-black text-slate-900 text-lg">{t.name}</h3><p className="text-xs text-slate-500">{t.sections.join(', ') || 'No section recorded'} · {t.quizzes} quizzes · {t.reports} lecture{t.reports === 1 ? '' : 's'} rated</p></div>
                            <div className="flex gap-6 text-right">
                                <div><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Teaching</p><p className="text-xl font-black">{t.delivery ? `${t.delivery.average}/100` : '—'}</p></div>
                                <div><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Students correct</p><p className="text-xl font-black">{t.understanding.enough ? `${t.understanding.understanding}%` : 'n<5'}</p></div>
                            </div>
                        </div>
                        <ul className="mt-4 space-y-1.5 text-sm text-slate-700">
                            {best && weak && best.key !== weak.key && <li><b>Strongest:</b> {best.label} ({best.average}). <b>To work on:</b> {weak.label} ({weak.average}).</li>}
                            {l && l.clear != null && l.brief != null && <li><b>Explanation and learning:</b> points explained clearly were {l.clear}% correct; points explained briefly {l.brief}% ({l.points} points).</li>}
                            {easyHeavy && <li className="text-amber-700"><b>Note:</b> {t.difficultyMix.Easy}% of quiz questions were Easy, which raises the student figure.</li>}
                        </ul>
                        {t.topics.length > 0 && <button onClick={() => setOpen(open === t.teacherId ? null : t.teacherId)} className="mt-3 text-xs font-bold text-[#ea580c] hover:underline">{open === t.teacherId ? 'Hide topics' : 'Show topics'}</button>}
                        {open === t.teacherId && <ul className="mt-2 grid sm:grid-cols-2 gap-1 text-xs">{t.topics.map(x => <li key={x.topic} className="flex items-center gap-2"><Pct m={x} small /><span>{x.topic}</span></li>)}</ul>}
                    </Card>
                );
            })}
        </div>
    );
}

/* ══ Teacher ══════════════════════════════════════════════════════════════ */
function TeacherNext({ days, onQuiz }) {
    const ov = useInsights('/insights/overview', { days }, [days]);
    const tl = useInsights('/insights/teaching-learning', { days }, [days]);
    const st = useInsights('/insights/students', { days }, [days]);
    const [allStudents, setAllStudents] = useState(false);
    if (ov.loading || tl.loading || st.loading) return <Loading />;
    if (ov.error) return <Empty>{ov.error}</Empty>;
    const revisitTopics = ov.data.topicStats.filter(t => t.enough && t.understanding < 50).sort((a, b) => a.understanding - b.understanding).slice(0, 6);
    const mistakes = ov.data.alerts.filter(a => a.kind === 'misconception').slice(0, 6);
    const reexplain = (tl.data && tl.data.revisit) || [];
    const practice = (tl.data && tl.data.otherCause) || [];
    const support = (st.data && st.data.support) || [];
    const nothing = !revisitTopics.length && !mistakes.length && !reexplain.length && !practice.length && !support.length;
    if (nothing) return <Card><Empty>Nothing needs attention right now. Your classes are doing well on what you have quizzed so far.</Empty></Card>;
    return (
        <div className="space-y-6">
            {revisitTopics.length > 0 && <Card>
                <H note="Under half of the answers were correct.">Topics to revisit</H>
                <ul className="space-y-2">{revisitTopics.map(t => <li key={t.topic} className="flex items-center gap-3 text-sm"><Pct m={t} /><span className="font-semibold text-slate-800">{t.topic}</span><span className="text-xs text-slate-500">{t.sections} section{t.sections === 1 ? '' : 's'}</span></li>)}</ul>
            </Card>}
            {mistakes.length > 0 && <Card>
                <H note="Many students chose the same wrong answer, which points to one shared misunderstanding.">Common wrong answers</H>
                <ul className="space-y-3">{mistakes.map((m, i) => (
                    <li key={i} className="text-sm border-t border-slate-100 pt-3 first:border-0 first:pt-0">
                        <p className="text-slate-500 text-xs">{m.topic}</p>
                        <p className="text-slate-900 font-semibold">{m.question}</p>
                        <p className="text-rose-700 mt-1"><b>{m.share}%</b> chose: “{m.wrongOption}”</p>
                        <button className="text-xs font-bold text-[#ea580c] hover:underline mt-1" onClick={() => onQuiz(m.quizId)}>see the question</button>
                    </li>
                ))}</ul>
            </Card>}
            {(reexplain.length > 0 || practice.length > 0) && <Card>
                <H note="From your lecture: how each point was explained, next to how students answered questions on it.">Points to go over again</H>
                {reexplain.length > 0 && <><p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-2">Explained briefly, and students missed it: explain again with the why</p>
                    <ul className="space-y-1.5 mb-4 text-sm">{reexplain.map(p => <li key={p.unitId + p.lectureId} className="flex items-center gap-3"><Pct m={p} small /><span>{p.subtopic || p.topic}</span>{p.time && <span className="text-xs text-slate-500">at {p.time}</span>}</li>)}</ul></>}
                {practice.length > 0 && <><p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-2">Explained clearly, still missed: try practice or a worked example</p>
                    <ul className="space-y-1.5 text-sm">{practice.map(p => <li key={p.unitId + p.lectureId} className="flex items-center gap-3"><Pct m={p} small /><span>{p.subtopic || p.topic}</span>{p.time && <span className="text-xs text-slate-500">at {p.time}</span>}</li>)}</ul></>}
            </Card>}
            {support.length > 0 && <Card>
                <H note="Under 40% correct over 3 or more quizzes, or dropping sharply.">Students who may need help ({support.length})</H>
                <ul className="divide-y divide-slate-100">{(allStudents ? support : support.slice(0, 8)).map(x => (
                    <li key={x.studentId} className="py-2 flex flex-wrap items-center gap-3 text-sm">
                        <span className={`px-2 py-0.5 rounded-lg text-xs font-black ${tone(x.overall)}`}>{x.overall}%</span>
                        <span className="font-semibold">{x.name}</span><span className="text-xs text-slate-500">{x.roll} · {x.section}</span>
                        {x.weakTopics.length > 0 && <span className="text-xs text-slate-500">weakest: {x.weakTopics.join(', ')}</span>}
                    </li>
                ))}</ul>
                {support.length > 8 && <button onClick={() => setAllStudents(!allStudents)} className="mt-2 text-xs font-bold text-[#ea580c] hover:underline">{allStudents ? 'Show fewer' : `Show all ${support.length}`}</button>}
            </Card>}
        </div>
    );
}

const LEAD_TABS = [
    { key: 'overview', label: 'Overview', icon: LayoutDashboard },
    { key: 'teachers', label: 'Teachers', icon: GraduationCap },
    { key: 'topic', label: 'Find a topic', icon: Search },
];
const TEACHER_TABS = [
    { key: 'next', label: 'What to do next', icon: Target },
    { key: 'lectures', label: 'My lectures', icon: BookOpen },
    { key: 'questions', label: 'Check my questions', icon: ListChecks },
];

export default function Insights() {
    const { user } = useContext(AuthContext);
    const role = user?.role || 'teacher';
    const management = role === 'management';
    const TABS = management ? LEAD_TABS : TEACHER_TABS;
    const [params, setParams] = useSearchParams();
    const tab = TABS.some(t => t.key === params.get('tab')) ? params.get('tab') : TABS[0].key;
    const [days, setDays] = useState(120);
    const [topic, setTopic] = useState(params.get('q') || '');
    const [quizId, setQuizId] = useState(params.get('quiz') || '');
    const [department, setDepartment] = useState(null);
    const go = (k, extra = {}) => setParams({ tab: k, ...extra });
    useEffect(() => { if (management) api.get('/insights/quizzes', { params: { days } }).then(r => setDepartment(r.data.department || null)).catch(() => {}); }, [management, days]);

    return (
        <DashboardLayout role={role}>
            <div className="max-w-[90rem] mx-auto px-6 py-6 space-y-6">
                <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
                    <div>
                        <p className="text-xs font-black uppercase tracking-widest text-[#ea580c]">{management ? (department ? `${department} department` : 'Whole college') : 'My classes'}</p>
                        <h1 className="text-3xl font-black tracking-tight text-slate-950 mt-1">{management ? 'Is our teaching reaching students?' : 'How are my classes doing?'}</h1>
                    </div>
                    <select value={days} onChange={e => setDays(Number(e.target.value))} className="rounded-2xl border border-slate-200 px-4 py-2.5 text-sm font-semibold bg-white">
                        {[30, 60, 120, 365].map(d => <option key={d} value={d}>Last {d} days</option>)}
                    </select>
                </div>
                <div className="flex flex-wrap gap-2">
                    {TABS.map(t => (
                        <button key={t.key} onClick={() => go(t.key)}
                            className={`px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-wider flex items-center gap-2 border-2 transition-all ${tab === t.key ? 'bg-[#ea580c] border-[#ea580c] text-white' : 'bg-white border-slate-200 text-slate-700 hover:border-[#fdba74]'}`}>
                            <t.icon size={14} />{t.label}
                        </button>
                    ))}
                </div>
                {management && tab === 'overview' && <LeadOverview days={days} onTopic={(t) => { setTopic(t); go('topic', { q: t }); }} />}
                {management && tab === 'teachers' && <LeadTeachers days={days} />}
                {management && tab === 'topic' && <TopicSearch days={days} initial={topic} management />}
                {!management && tab === 'next' && <TeacherNext days={days} onQuiz={(id) => { setQuizId(id); go('questions', { quiz: id }); }} />}
                {!management && tab === 'lectures' && <Lectures days={days} management={false} />}
                {!management && tab === 'questions' && <Questions days={days} quizId={quizId} setQuizId={setQuizId} management={false} />}
            </div>
        </DashboardLayout>
    );
}
