import { useState, useEffect, useContext, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../utils/api';
import AuthContext from '../context/AuthContext';
import DashboardLayout from '../components/DashboardLayout';
import { cleanQuizTitle } from '../utils/cleanTitle';
import { BarChart3, Search, Columns, ListChecks, BookOpen, TrendingUp, AlertTriangle, Info, Loader2, Link2, Users, GraduationCap } from 'lucide-react';

/*
 * Insights (management dashboard, 12 Dec). One question: is what our teachers teach reaching our students, and where
 * should we help? Support, not ranking: no teacher league tables; groups under 5 students show no number; quiz results
 * describe a class's understanding, never a verdict on the teacher.
 */

const TABS = [
    { key: 'overview', label: 'Overview', icon: BarChart3 },
    { key: 'teaching', label: 'Teaching → learning', icon: Link2 },
    { key: 'students', label: 'Students', icon: Users },
    { key: 'teachers', label: 'Teachers', icon: GraduationCap },
    { key: 'topic', label: 'Topic search', icon: Search },
    { key: 'compare', label: 'Compare sections', icon: Columns },
    { key: 'questions', label: 'Question insight', icon: ListChecks },
    { key: 'lectures', label: 'Lectures & teaching', icon: BookOpen },
    { key: 'trends', label: 'Trends', icon: TrendingUp },
];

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

const Sparkline = ({ points }) => {
    const vals = points.map(p => p.understanding);
    const w = 120, h = 28;
    const xs = points.map((_, i) => (points.length > 1 ? (i / (points.length - 1)) * w : w / 2));
    const y = (v) => h - (v / 100) * h;
    const segs = [];
    let cur = [];
    vals.forEach((v, i) => { if (v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(`${xs[i].toFixed(1)},${y(v).toFixed(1)}`); });
    if (cur.length) segs.push(cur);
    return (
        <svg width={w} height={h} className="overflow-visible" aria-label="weekly understanding">
            <line x1="0" x2={w} y1={y(50)} y2={y(50)} stroke="#e2e8f0" strokeDasharray="2 3" />
            {segs.map((s, i) => s.length > 1
                ? <polyline key={i} points={s.join(' ')} fill="none" stroke="#ea580c" strokeWidth="2" />
                : <circle key={i} cx={s[0].split(',')[0]} cy={s[0].split(',')[1]} r="2.5" fill="#ea580c" />)}
        </svg>
    );
};

/* ── Overview ─────────────────────────────────────────────────────────────── */
function Overview({ days, onTopic, onQuiz }) {
    const { loading, data, error } = useInsights('/insights/overview', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    const { totals, sections, heatmap, hardestTopics, alerts } = data;
    const shownTopics = heatmap.topics.filter(t => Object.values(heatmap.cells[t] || {}).some(m => m.enough)).slice(0, 40);
    return (
        <div className="space-y-6">
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                {[['Quizzes', totals.quizzes], ['Student attempts', totals.responses], ['Students', totals.students], ['Sections', totals.sections], ['Answers correct', totals.understanding == null ? '—' : `${totals.understanding}%`]].map(([k, v]) => (
                    <Card key={k} className="!p-5"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">{k}</p><p className="text-2xl font-black text-slate-900 mt-1 tabular-nums">{v}</p></Card>
                ))}
            </div>

            <Card>
                <H note="Things worth a look this period. Each one is a fact from quiz answers, not a judgement of a teacher.">Alerts</H>
                {alerts.length === 0 ? <Empty>No alerts.</Empty> : (
                    <ul className="space-y-2">
                        {alerts.slice(0, 15).map((a, i) => (
                            <li key={i} className="flex items-start gap-3 text-sm">
                                <AlertTriangle size={16} className={a.severity === 'high' ? 'text-rose-600 mt-0.5 shrink-0' : a.severity === 'medium' ? 'text-amber-600 mt-0.5 shrink-0' : 'text-slate-400 mt-0.5 shrink-0'} />
                                <span className="text-slate-800">{a.text}
                                    {a.topic && <button className="ml-2 text-xs font-bold text-[#ea580c] hover:underline" onClick={() => onTopic(a.topic)}>see topic</button>}
                                    {a.quizId && <button className="ml-2 text-xs font-bold text-[#ea580c] hover:underline" onClick={() => onQuiz(a.quizId)}>see question</button>}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}
            </Card>

            <Card>
                <H note={`Share of answers correct, per section. Sections with fewer than ${data.minGroup} students show no number.`}>Sections</H>
                {sections.length === 0 ? <Empty>No quiz answers from students with a recorded section yet.</Empty> : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead><tr className="text-left text-[10px] uppercase tracking-widest text-slate-500"><th className="py-2">Section</th><th>Quizzes</th><th>Students</th><th>Correct</th><th>Last 12 weeks</th><th>Last quiz</th></tr></thead>
                            <tbody>{sections.map(s => (
                                <tr key={s.section} className="border-t border-slate-100">
                                    <td className="py-2.5 font-bold text-slate-900">{s.section}</td><td className="tabular-nums">{s.quizzes}</td><td className="tabular-nums">{s.students}</td>
                                    <td><Pct m={s} /></td><td><Sparkline points={s.trend} /></td><td className="text-slate-500">{fmtDate(s.lastQuizAt)}</td>
                                </tr>
                            ))}</tbody>
                        </table>
                    </div>
                )}
                {totals.ungrouped > 0 && <p className="text-xs text-slate-500 mt-3 flex items-center gap-1"><Info size={12} /> {totals.ungrouped} answers came from students with no section recorded; they count in the totals only.</p>}
            </Card>

            <Card>
                <H note="Which topics each section understood. Click a topic to see who taught it, when and how.">Section × topic</H>
                {shownTopics.length === 0 || heatmap.sections.length === 0 ? <Empty>Not enough data yet.</Empty> : (
                    <div className="overflow-x-auto">
                        <table className="text-sm">
                            <thead><tr><th className="text-left py-2 pr-4 text-[10px] uppercase tracking-widest text-slate-500">Topic</th>{heatmap.sections.map(s => <th key={s} className="px-2 text-[10px] uppercase tracking-widest text-slate-500 whitespace-nowrap">{s}</th>)}</tr></thead>
                            <tbody>{shownTopics.map(t => (
                                <tr key={t} className="border-t border-slate-100">
                                    <td className="py-1.5 pr-4"><button className="font-semibold text-slate-800 hover:text-[#ea580c] text-left" onClick={() => onTopic(t)}>{t}</button></td>
                                    {heatmap.sections.map(s => <td key={s} className="px-2 text-center">{heatmap.cells[t][s] ? <Pct m={heatmap.cells[t][s]} small /> : <span className="text-slate-300">·</span>}</td>)}
                                </tr>
                            ))}</tbody>
                        </table>
                    </div>
                )}
            </Card>

            <Card>
                <H note="Lowest share correct across all sections (at least 5 students and 10 answers).">Topics students find hardest</H>
                {hardestTopics.length === 0 ? <Empty>Not enough data yet.</Empty> : (
                    <ol className="space-y-2">{hardestTopics.map((t, i) => (
                        <li key={t.topic} className="flex items-center gap-3 text-sm">
                            <span className="w-5 text-slate-400 font-bold">{i + 1}</span><Pct m={t} />
                            <button className="font-semibold text-slate-800 hover:text-[#ea580c]" onClick={() => onTopic(t.topic)}>{t.topic}</button>
                            <span className="text-xs text-slate-500">{t.sections} section{t.sections === 1 ? '' : 's'} · {t.quizzes} quiz{t.quizzes === 1 ? '' : 'zes'}</span>
                        </li>
                    ))}</ol>
                )}
            </Card>
        </div>
    );
}

/* ── Topic search ─────────────────────────────────────────────────────────── */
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
function Compare({ days, management }) {
    const { loading, data, error } = useInsights('/insights/compare', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    return (
        <div className="space-y-6">
            <Card className="!p-4"><p className="text-xs text-slate-600 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" /><span>Sections are compared only when they answered the <b>same questions</b> (the same saved quiz), each with at least {data.minGroup} students. Differences are stated as facts from the answers and the lecture readings, not as a verdict on anyone.</span></p></Card>
            {data.comparisons.length === 0 ? <Card><Empty>No quiz has been given to two or more sections yet, so there is nothing fair to compare.</Empty></Card> : data.comparisons.map(c => (
                <Card key={c.key}>
                    <H note={`${c.runs} run${c.runs === 1 ? '' : 's'} of the same questions`}>{c.title}</H>
                    {c.facts.length > 0 && <ul className="mb-4 space-y-1">{c.facts.map((f, i) => <li key={i} className="text-sm text-slate-800 flex gap-2"><Info size={14} className="text-[#ea580c] shrink-0 mt-0.5" />{f}</li>)}</ul>}
                    <div className="overflow-x-auto">
                        <table className="text-sm">
                            <thead><tr><th className="text-left py-2 pr-4 text-[10px] uppercase tracking-widest text-slate-500">Topic</th>{c.sections.map(s => <th key={s.section} className="px-3 text-[10px] uppercase tracking-widest text-slate-500 whitespace-nowrap">{s.section}{management && s.teacher ? <span className="block normal-case tracking-normal font-semibold text-slate-400">{s.teacher}</span> : null}</th>)}</tr></thead>
                            <tbody>
                                <tr className="border-t border-slate-100"><td className="py-1.5 pr-4 font-black text-slate-900">All questions</td>{c.sections.map(s => <td key={s.section} className="px-3 text-center"><Pct m={s} small /></td>)}</tr>
                                {c.topics.map(t => <tr key={t.topic} className="border-t border-slate-100"><td className="py-1.5 pr-4 text-slate-800">{t.topic}</td>{c.sections.map(s => <td key={s.section} className="px-3 text-center"><Pct m={t.sections[s.section]} small /></td>)}</tr>)}
                            </tbody>
                        </table>
                    </div>
                </Card>
            ))}
        </div>
    );
}

/* ── Question insight ─────────────────────────────────────────────────────── */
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
                <p className="text-xs text-slate-500 mt-2">Per question: share correct, how well it separates stronger from weaker students, and which wrong option each student picked. A wrong option chosen by many names one shared mistake.</p>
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
                                <div className="text-right shrink-0"><Pct m={it} /><p className="text-[10px] text-slate-500 mt-1">separation {it.discrimination == null ? '—' : it.discrimination}</p></div>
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
function Trends({ days }) {
    const { loading, data, error } = useInsights('/insights/overview', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    const Bars = ({ points }) => (
        <div className="flex items-end gap-1 h-32">
            {points.map(p => (
                <div key={p.week} className="flex-1 flex flex-col items-center justify-end h-full" title={`${p.week}: ${p.understanding == null ? 'not enough data' : p.understanding + '%'} (${p.students} students)`}>
                    {p.understanding != null && <span className="text-[9px] font-bold text-slate-600 tabular-nums">{p.understanding}</span>}
                    <div className={`w-full rounded-t ${p.understanding == null ? 'bg-slate-100' : 'bg-[#fb923c]'}`} style={{ height: `${p.understanding == null ? 4 : Math.max(4, p.understanding)}%` }} />
                    <span className="text-[9px] text-slate-400 mt-1">{p.week.slice(5)}</span>
                </div>
            ))}
        </div>
    );
    return (
        <div className="space-y-6">
            <Card><H note="Share of answers correct per week, all sections (grey: fewer than 5 students that week).">All classes, last 12 weeks</H><Bars points={data.trend} /></Card>
            {data.sections.filter(s => s.enough).map(s => <Card key={s.section}><H>{s.section}</H><Bars points={s.trend} /></Card>)}
            <Card className="!p-4"><p className="text-xs text-slate-500 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" />Before/after exams and morning/evening comparisons need the exam calendar and class timetable, which are not in the system yet.</p></Card>
        </div>
    );
}


/* ── Teaching → learning ──────────────────────────────────────────────────── */
const GroupBars = ({ title, rows, note }) => (
    <div>
        <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">{title}</p>
        {rows.length === 0 ? <p className="text-xs text-slate-400">Not enough rated points yet.</p> : (
            <ul className="space-y-1.5">{rows.map(r => (
                <li key={String(r.value)} className="flex items-center gap-3 text-xs">
                    <span className="w-48 text-slate-700 truncate" title={r.label}>{r.label}</span>
                    <div className="flex-1 h-4 bg-slate-100 rounded-lg overflow-hidden"><div className="h-full bg-[#fb923c]" style={{ width: `${r.understanding}%` }} /></div>
                    <span className="w-10 text-right font-bold tabular-nums">{r.understanding}%</span>
                    <span className={`w-16 text-right ${r.points < 3 ? 'text-amber-600' : 'text-slate-400'}`} title={r.points < 3 ? 'Fewer than 3 points: indicative only' : ''}>{r.points} pt{r.points === 1 ? '' : 's'}</span>
                </li>
            ))}</ul>
        )}
        {note && <p className="text-[11px] text-slate-500 mt-1">{note}</p>}
    </div>
);
// Below 20 points a rank correlation is too unstable to call strong or weak.
const corrText = (r, n) => (r == null ? 'not enough points' : `${r > 0 ? '+' : ''}${r} (${n < 20 ? `${n} points: indicative only` : Math.abs(r) >= 0.5 ? 'strong' : Math.abs(r) >= 0.3 ? 'moderate' : 'weak'})`);
const PointList = ({ items, management }) => items.length === 0 ? <p className="text-xs text-slate-400">None.</p> : (
    <ul className="space-y-2">{items.map(p => (
        <li key={`${p.lectureId}${p.unitId}`} className="text-xs border-t border-slate-100 pt-2">
            <div className="flex items-center gap-2"><Pct m={p} small /><b className="text-slate-900">{p.subtopic || p.topic}</b><span className="text-slate-500">clarity level {Math.round(p.clarity)}{p.time ? ` · at ${p.time}` : ''}</span></div>
            <p className="text-slate-500 mt-0.5">{p.lecture}{management && p.teacher ? ` · ${p.teacher}` : ''}</p>
            {p.quote && <p className="text-slate-500 italic mt-0.5">“{p.quote}”</p>}
        </li>
    ))}</ul>
);
function TeachingLearning({ days, management }) {
    const { loading, data, error } = useInsights('/insights/teaching-learning', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    const g = data.groups;
    return (
        <div className="space-y-6">
            <Card className="!p-4"><p className="text-xs text-slate-600 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" /><span>Every question made from a lecture names the point it came from, and the teaching report rated how that point was explained. Here the two meet: <b>how each point was taught</b> against <b>how students answered questions on it</b>. {data.note}</span></p></Card>
            {data.points === 0 ? <Card><Empty>No quiz answers on questions made from a lecture yet.</Empty></Card> : (<>
                <div className="grid md:grid-cols-3 gap-4">
                    <Card className="!p-5"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Taught points with answers</p><p className="text-2xl font-black mt-1">{data.points}</p><p className="text-xs text-slate-500">{data.ratedPoints} with an explanation rating</p></Card>
                    <Card className="!p-5"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Clarity vs share correct</p><p className="text-2xl font-black mt-1">{corrText(data.correlation.clarity, data.correlationN.clarity)}</p><p className="text-xs text-slate-500">rank correlation across points</p></Card>
                    <Card className="!p-5"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Examples vs share correct</p><p className="text-2xl font-black mt-1">{corrText(data.correlation.examples, data.correlationN.examples)}</p><p className="text-xs text-slate-500">minutes spent: {corrText(data.correlation.minutes, data.correlationN.minutes)}</p></Card>
                </div>
                <Card>
                    <H note="Share of answers correct on points grouped by how they were taught (each point counts once).">How teaching relates to learning</H>
                    <div className="grid md:grid-cols-2 gap-6">
                        <GroupBars title="By clarity of explanation" rows={g.clarity} />
                        <GroupBars title="By examples and worked practice" rows={g.examples} />
                        <GroupBars title="By how deep the point went" rows={g.depth} />
                        <GroupBars title="By delivery" rows={g.delivery} />
                        <GroupBars title="Teacher's own example" rows={g.example} />
                        <GroupBars title="Said vs shown" rows={g.shown} />
                    </div>
                </Card>
                <div className="grid md:grid-cols-2 gap-6">
                    <Card><H note="Explained only briefly (clarity level 1–2) and under 50% correct: a fuller explanation is the likely help.">Revisit the explanation</H><PointList items={data.revisit} management={management} /></Card>
                    <Card><H note="Explained clearly (level 3–4) but still under 50% correct: look at prerequisites, practice or the question itself.">Explained well, still missed</H><PointList items={data.otherCause} management={management} /></Card>
                </div>
            </>)}
        </div>
    );
}

/* ── Students ─────────────────────────────────────────────────────────────── */
function Students({ days }) {
    const { loading, data, error } = useInsights('/insights/students', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    return (
        <div className="space-y-6">
            <Card>
                <H note="Registered students who took at least one quiz, and the average share of the section taking each quiz. Low participation explains many low scores.">Participation</H>
                {data.participation.length === 0 ? <Empty>No sections yet.</Empty> : (
                    <table className="w-full text-sm"><thead><tr className="text-left text-[10px] uppercase tracking-widest text-slate-500"><th className="py-2">Section</th><th>Registered</th><th>Took a quiz</th><th>Participation</th><th>Per quiz</th><th>Quizzes</th></tr></thead>
                        <tbody>{data.participation.map(p => (
                            <tr key={p.section} className="border-t border-slate-100"><td className="py-2 font-bold">{p.section}</td><td className="tabular-nums">{p.registered ?? '—'}</td><td className="tabular-nums">{p.tookAny}</td>
                                <td><span className={`px-2 py-0.5 rounded-lg text-xs font-black ${tone(p.participation)}`}>{p.participation == null ? '—' : `${p.participation}%`}</span></td>
                                <td className="tabular-nums">{p.avgPerQuiz == null ? '—' : `${p.avgPerQuiz}%`}</td><td className="tabular-nums">{p.quizzes}</td></tr>
                        ))}</tbody></table>
                )}
            </Card>
            {data.speed && <Card className="!p-5"><p className="text-sm text-slate-700">Median answer time <b>{data.speed.medianSeconds}s</b>. <b>{data.speed.fastWrongShare}%</b> of answers were wrong and given in under 5 seconds, which suggests guessing.</p></Card>}
            <Card>
                <H note="Students with 3+ quizzes who are under 40% correct overall, or fell 20+ points between their first and last three quizzes. For mentoring, not marks.">Students who may need support ({data.supportCount})</H>
                {data.supportBySection.length > 0 && <div className="flex flex-wrap gap-2 mb-4">{data.supportBySection.map(x => <span key={x.section} className="px-2.5 py-1 rounded-lg bg-slate-100 text-xs font-bold">{x.section}: {x.students}</span>)}</div>}
                {data.support.length === 0 ? <Empty>No student matches these signs.</Empty> : (
                    <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-[10px] uppercase tracking-widest text-slate-500"><th className="py-2">Student</th><th>Section</th><th>Quizzes</th><th>Correct</th><th>Why</th><th>Weakest topics</th></tr></thead>
                        <tbody>{data.support.map(x => (
                            <tr key={x.studentId} className="border-t border-slate-100 align-top"><td className="py-2"><b>{x.name}</b><span className="block text-xs text-slate-500">{x.roll}</span></td><td>{x.section || '—'}</td><td className="tabular-nums">{x.quizzes}</td>
                                <td><span className={`px-2 py-0.5 rounded-lg text-xs font-black ${tone(x.overall)}`}>{x.overall}%</span></td><td className="text-xs text-slate-600">{x.reasons.join('; ')}</td><td className="text-xs text-slate-600">{x.weakTopics.join(', ')}</td></tr>
                        ))}</tbody></table></div>
                )}
            </Card>
        </div>
    );
}

/* ── Teachers ─────────────────────────────────────────────────────────────── */
function Teachers({ days, management }) {
    const { loading, data, error } = useInsights('/insights/teachers', { days }, [days]);
    if (loading) return <Loading />;
    if (error) return <Empty>{error}</Empty>;
    return (
        <div className="space-y-6">
            <Card className="!p-4"><p className="text-xs text-slate-600 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" /><span>{management ? 'One profile per teacher, in alphabetical order. Read each one with its context: the quiz difficulty mix (easy quizzes raise any class’s marks), the sections taught, and how many lectures were rated. The Teaching → learning tab shows how explanation relates to marks.' : 'Your profile across your lectures and quizzes.'}</span></p></Card>
            {data.teachers.length === 0 ? <Card><Empty>No quizzes yet.</Empty></Card> : data.teachers.map(t => (
                <Card key={t.teacherId}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div><h3 className="font-black text-slate-900 text-lg">{t.name}</h3>
                            <p className="text-xs text-slate-500">{t.lectures} lecture{t.lectures === 1 ? '' : 's'} ({t.reports} rated) · {t.quizzes} quizzes · {t.students} students · {t.sections.join(', ') || 'no section recorded'}</p></div>
                        <div className="text-right"><Pct m={t.understanding} /><p className="text-[10px] text-slate-500 mt-1">students' answers correct</p></div>
                    </div>
                    <div className="grid md:grid-cols-3 gap-5 mt-4 text-xs">
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">Delivery (teaching report)</p>
                            {!t.delivery ? <p className="text-slate-400">No rated lecture yet.</p> : (<>
                                <p className="font-black text-slate-900 mb-1">Average {t.delivery.average}/100</p>
                                <ul className="space-y-1">{t.delivery.parts.map(p => <li key={p.key}>{p.label}: <b>{p.average ?? '—'}</b>{p.first != null && p.latest != null ? <span className="text-slate-500"> (first {p.first} → latest {p.latest})</span> : null}</li>)}</ul>
                                <p className="text-slate-500 mt-1">Checks for understanding: {t.checksForUnderstanding ?? '—'} · Pace: {t.pace ?? '—'}</p>
                            </>)}
                        </div>
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">How teaching time was spent</p>
                            {t.timeSpent.length === 0 ? <p className="text-slate-400">No lecture reading.</p> : <ul className="space-y-1">{t.timeSpent.map(x => <li key={x.kind} className="flex items-center gap-2"><span className="w-24">{x.kind}</span><div className="flex-1 h-3 bg-slate-100 rounded"><div className="h-full bg-[#fb923c] rounded" style={{ width: `${x.share}%` }} /></div><span className="w-8 text-right">{x.share}%</span></li>)}</ul>}
                            {t.difficultyMix && <p className="mt-3 text-slate-600">Quiz mix: Easy {t.difficultyMix.Easy}% · Medium {t.difficultyMix.Medium}% · Hard {t.difficultyMix.Hard}%</p>}
                        </div>
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">Topics: share correct</p>
                            <ul className="space-y-1">{t.topics.slice(0, 8).map(x => <li key={x.topic} className="flex items-center gap-2"><Pct m={x} small /><span>{x.topic}</span></li>)}</ul>
                            {t.latestImprovements && t.latestImprovements.length > 0 && <div className="mt-3"><p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1">From your latest report</p><ul className="list-disc ml-4 text-slate-600">{t.latestImprovements.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
                        </div>
                    </div>
                </Card>
            ))}
        </div>
    );
}

export default function Insights() {
    const { user } = useContext(AuthContext);
    const role = user?.role || 'teacher';
    const management = role === 'management';
    const [department, setDepartment] = useState(null);
    const [params, setParams] = useSearchParams();
    const tab = params.get('tab') || 'overview';
    const [days, setDays] = useState(120);
    const [topic, setTopic] = useState(params.get('q') || '');
    const [quizId, setQuizId] = useState(params.get('quiz') || '');
    const go = (k, extra = {}) => setParams({ tab: k, ...extra });
    // Scope label (an HOD's department), read once from the server.
    useEffect(() => { if (management) api.get('/insights/quizzes', { params: { days } }).then(r => setDepartment(r.data.department || null)).catch(() => {}); }, [management, days]);

    return (
        <DashboardLayout role={role}>
            <div className="max-w-[100rem] mx-auto px-6 py-6 space-y-6">
                <div className="bg-white border border-slate-200 rounded-3xl p-7 shadow-[0_8px_28px_rgba(15,23,42,0.06)] flex flex-col md:flex-row md:items-end justify-between gap-4">
                    <div>
                        <p className="text-xs font-black uppercase tracking-widest text-[#ea580c]">{management ? `Academic insights · ${department ? `${department} department` : 'whole college'}` : 'My classes'}</p>
                        <h1 className="text-3xl font-black tracking-tight text-slate-950 mt-1">Is what we teach reaching students?</h1>
                        <p className="text-sm text-slate-500 mt-1 max-w-3xl">From quiz answers and the lecture readings. For support, not ranking: groups under 5 students show no number, and quiz results describe a class's understanding, not the teacher.</p>
                    </div>
                    <select value={days} onChange={e => setDays(Number(e.target.value))} className="rounded-2xl border border-slate-200 px-4 py-2.5 text-sm font-semibold">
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

                {tab === 'overview' && <Overview days={days} onTopic={(t) => { setTopic(t); go('topic', { q: t }); }} onQuiz={(id) => { setQuizId(id); go('questions', { quiz: id }); }} />}
                {tab === 'teaching' && <TeachingLearning days={days} management={management} />}
                {tab === 'students' && <Students days={days} />}
                {tab === 'teachers' && <Teachers days={days} management={management} />}
                {tab === 'topic' && <TopicSearch days={days} initial={topic} management={management} />}
                {tab === 'compare' && <Compare days={days} management={management} />}
                {tab === 'questions' && <Questions days={days} quizId={quizId} setQuizId={setQuizId} management={management} />}
                {tab === 'lectures' && <Lectures days={days} management={management} />}
                {tab === 'trends' && <Trends days={days} />}
            </div>
        </DashboardLayout>
    );
}
