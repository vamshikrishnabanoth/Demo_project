import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import api from '../utils/api';
import AttemptQuiz from './AttemptQuiz';
import WaitingRoomLoader from '../components/loaders/WaitingRoomLoader';
import { Check, Trophy, Zap, Puzzle } from 'lucide-react';
import { pickGame, GAMES } from '../utils/gameFit';

export default function QuizAttemptSelector() {
    const { id } = useParams();
    const navigate = useNavigate();
    const [quiz, setQuiz] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    useEffect(() => {
        const fetchQuiz = async () => {
            try {
                const res = await api.get(`/quiz/${id}`);
                setQuiz(res.data);
            } catch (err) {
                console.error(err);
                setError(err.response?.data?.msg || 'Could not open this quiz.');
            } finally {
                setLoading(false);
            }
        };
        fetchQuiz();
    }, [id]);

    

    if (loading) return <WaitingRoomLoader message="Opening the quiz…" />;
    
    if (error || !quiz) {
        return (
            <div className="min-h-screen bg-[var(--bg-primary)] flex flex-col items-center justify-center p-6 text-center">
                <div className="w-16 h-16 bg-red-500/10 border border-red-500/20 text-red-400 rounded-2xl flex items-center justify-center mb-6 font-bold text-xl">!</div>
                <h2 className="text-2xl font-black text-white italic uppercase tracking-tight mb-2">Could not open the quiz</h2>
                <p className="text-white/40 font-bold uppercase tracking-widest text-xs max-w-sm leading-relaxed mb-6">
                    {error || 'Please go back and try again.'}
                </p>
                <button
                    onClick={() => navigate('/student-dashboard')}
                    className="bg-white/5 border border-white/10 text-white px-8 py-4 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-white/10 transition-all btn-press"
                >
                    Back to dashboard
                </button>
            </div>
        );
    }

    if (quiz.isLive) {
        return <AttemptQuiz />;
    }

    const isCompleted = quiz.isAlreadyCompleted || (quiz.isAssessment && quiz.previousResult?.status === 'completed');
    if (isCompleted) {
        return (
            <div className="min-h-screen bg-[#07090e] text-white flex flex-col items-center justify-center p-6 text-center font-inter relative overflow-hidden">
                <div className="absolute top-0 right-0 w-[500px] h-[500px] bg-emerald-500/10 rounded-full blur-[160px] pointer-events-none" />
                <div className="absolute bottom-0 left-0 w-[500px] h-[500px] bg-cyan-500/10 rounded-full blur-[160px] pointer-events-none" />

                <div className="max-w-lg w-full bg-white/[0.02] backdrop-blur-2xl border border-emerald-500/20 rounded-[2.5rem] p-10 shadow-[0_30px_100px_rgba(16,185,129,0.15)] relative z-10 space-y-6">
                    <div className="w-20 h-20 bg-emerald-500/10 border-2 border-emerald-500/30 text-emerald-400 rounded-full flex items-center justify-center mx-auto shadow-[0_0_30px_rgba(16,185,129,0.2)] font-black text-2xl">
                        <Check size={16} aria-hidden="true" />
                    </div>

                    <div className="space-y-2">
                        <span className="px-3 py-1 text-[9px] font-black uppercase tracking-widest rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400">
                            One attempt only
                        </span>
                        <h2 className="text-3xl font-black italic uppercase tracking-tight text-white mt-2">
                            Already submitted
                        </h2>
                        <p className="text-slate-400 font-bold uppercase tracking-wider text-xs max-w-sm mx-auto leading-relaxed">
                            You already submitted <span className="text-emerald-400">{quiz.title}</span>. This quiz allows one attempt.
                        </p>
                    </div>

                    {quiz.previousResult && (
                        <div className="p-4 rounded-2xl bg-white/5 border border-white/5 max-w-xs mx-auto text-center">
                            <p className="text-[10px] text-slate-500 font-black uppercase tracking-widest">Your score</p>
                            <p className="text-3xl font-mono font-black text-emerald-400 mt-1">{quiz.previousResult.score} pts</p>
                        </div>
                    )}

                    <div className="flex flex-col sm:flex-row gap-3 pt-2">
                        <button
                            onClick={() => navigate(`/report/${quiz.id}`)}
                            className="flex-1 py-4 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs uppercase tracking-widest transition-all shadow-[0_10px_25px_rgba(16,185,129,0.25)] cursor-pointer"
                        >
                            See your answers
                        </button>
                        <button
                            onClick={() => navigate('/assessments')}
                            className="flex-1 py-4 px-6 rounded-2xl bg-white/5 border border-white/10 hover:bg-white/10 text-white font-black text-xs uppercase tracking-widest transition-all cursor-pointer"
                        >
                            Back to quizzes
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    
    // Game picker for assignments. Each game measures something different; the recommendation comes from the
    // questions themselves (utils/gameFit) or from the teacher's choice. Every game saves the same quiz score.
    const statePayload = { questions: quiz.questions, title: quiz.title, quizId: quiz.id };
    const fit = pickGame(quiz.gameType, quiz.questions || []);
    const CARDS = [
        { id: 'cyber_quest', path: '/cyber-quest', Icon: Trophy, cls: ['hover:border-amber-500 hover:bg-amber-500/10', 'bg-amber-500/20 text-amber-500'], how: 'Every question in order. A wrong answer costs one of 3 lives; harder questions are worth more.' },
        { id: 'sprint_arena', path: '/sprint-arena', Icon: Zap, cls: ['hover:border-cyan-500 hover:bg-cyan-500/10', 'bg-cyan-500/20 text-cyan-500'], how: 'Answer as many as you can before the clock runs out. The clock is set from how long the questions take to read.' },
        { id: 'match_up', path: '/match-up-arena', Icon: Puzzle, cls: ['hover:border-emerald-500 hover:bg-emerald-500/10', 'bg-emerald-500/20 text-emerald-500'], how: 'Turn cards to match each question with its answer.' }
    ].sort((a, b) => (b.id === fit.recommended) - (a.id === fit.recommended));

    return (
        <div className="min-h-screen bg-[var(--bg-primary)] p-6 sm:p-10 font-inter text-white">
            <div className="max-w-4xl mx-auto space-y-8">
                <div className="text-center space-y-2">
                    <h1 className="text-3xl font-black italic uppercase tracking-tighter">Pick a game</h1>
                    <p className="text-slate-400 font-bold uppercase tracking-widest text-xs">{quiz.title} · every game saves the same score</p>
                    <p className="text-slate-300 font-semibold text-xs">Recommended: {GAMES[fit.recommended].name}. {fit.reason}</p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                    {CARDS.map(({ id, path, Icon, cls, how }) => {
                        const ok = fit.fits[id].ok;
                        return (
                            <button key={id} type="button" disabled={!ok}
                                onClick={() => navigate(path, { replace: true, state: statePayload })}
                                className={`bg-white/5 border ${id === fit.recommended ? 'border-white/40' : 'border-white/10'} p-6 rounded-3xl ${ok ? cls[0] + ' cursor-pointer' : 'opacity-40 cursor-not-allowed'} transition-all text-center flex flex-col items-center gap-4 group`}
                            >
                                <div className={`w-16 h-16 ${cls[1]} rounded-2xl flex items-center justify-center group-hover:scale-110 transition-transform shadow-2xs`}>
                                    <Icon size={32} />
                                </div>
                                <div>
                                    {id === fit.recommended && <span className="inline-block mb-2 px-2 py-0.5 rounded-full text-[9px] font-black uppercase tracking-widest bg-white/10 border border-white/20">Recommended</span>}
                                    <h3 className="font-black text-xl italic uppercase tracking-tight text-white mb-1">{GAMES[id].name}</h3>
                                    <p className="text-[11px] font-black uppercase tracking-wider text-slate-300 mb-1">{GAMES[id].measures.split(':')[0]}</p>
                                    <p className="text-xs font-medium text-slate-400">{ok ? how : fit.fits[id].why}</p>
                                </div>
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );

}
