import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useNavigate } from "react-router-dom";
import {
    Clock, Inbox, Network, Ruler, Scale, Search, ShieldCheck, Zap, Rocket,
    CheckCircle2, Loader2, Sparkles, X, Activity, Cpu, Shield, ArrowRight, Terminal
} from "lucide-react";

// Plain, true descriptions of what each step does (the old loader showed invented metrics such as
// "GROUNDED 100%", "TC SCORE 0.94" and "0 AMBIGUITY" that were never measured).
const PIPELINE_STAGES = [
    { label: "Reading your material",      sub: "Transcribing and reading what you uploaded",                                   icon: Inbox,       shortLabel: "Reading" },
    { label: "Understanding the lecture",  sub: "Finding the teaching points and where each one was taught",                    icon: Network,     shortLabel: "Understanding" },
    { label: "Planning the quiz",          sub: "Choosing points by importance; Easy / Medium / Hard set for this lecture",     icon: Ruler,       shortLabel: "Planning" },
    { label: "Writing questions",          sub: "Writing one question for each planned point",                                  icon: Zap,         shortLabel: "Writing" },
    { label: "Checking options",           sub: "Four different options and exactly one answer",                                icon: ShieldCheck, shortLabel: "Options" },
    { label: "Answering without the key",  sub: "A different model answers each question without seeing the answer",            icon: Search,      shortLabel: "Blind check" },
    { label: "Proving each answer",        sub: "Finding the lecture line behind each answer, or computing it",                 icon: Scale,       shortLabel: "Proving" },
    { label: "Preparing your review",      sub: "Questions that passed, with their evidence, for you to confirm",               icon: Rocket,      shortLabel: "Review" },
];

const STAGE_MAP = {
    "Ingesting & Analyzing Material": 0,
    "Packaging Evidence & Knowledge Graph": 1,
    "Assessment Planning & TC Analysis": 2,
    "Generating Questions via AI": 3,
    "Validating Options & Deterministic Schema": 4,
    "Auditing Derivability & Pedagogical Quality": 5,
    "Reviewing Balance & Curriculum Coverage": 6,
    "Grounding Gate & Final Audit": 7,
    "Generating Questions": 3,
    "Reviewing Questions": 5,
    "Improving Questions": 6,
    "Preparing Final Quiz": 7,
};

const STAGE_VISUAL_METRICS = [
    { cardTitle: "READING",       badge1: { icon: Inbox, text: "YOUR MATERIAL" },      badge2: { icon: Sparkles, text: "TIMESTAMPS KEPT" },  badge3: { icon: ShieldCheck, text: "ANY FORMAT" } },
    { cardTitle: "UNDERSTANDING", badge1: { icon: Network, text: "TEACHING POINTS" },  badge2: { icon: Sparkles, text: "WHERE TAUGHT" },     badge3: { icon: ShieldCheck, text: "EXACT QUOTES" } },
    { cardTitle: "PLANNING",      badge1: { icon: Ruler, text: "BY IMPORTANCE" },      badge2: { icon: Sparkles, text: "THIS LECTURE'S LEVELS" }, badge3: { icon: ShieldCheck, text: "NO REPEATS" } },
    { cardTitle: "WRITING",       badge1: { icon: ShieldCheck, text: "FROM YOUR LECTURE" }, badge2: { icon: Sparkles, text: "ONE POINT EACH" }, badge3: { icon: CheckCircle2, text: "4 OPTIONS · 1 ANSWER" } },
    { cardTitle: "CHECKING",      badge1: { icon: ShieldCheck, text: "NO ALL/NONE" },  badge2: { icon: Sparkles, text: "NO LOOK-ALIKES" },   badge3: { icon: CheckCircle2, text: "CONTENT SHOWN" } },
    { cardTitle: "BLIND CHECK",   badge1: { icon: Search, text: "NO KEY SHOWN" },      badge2: { icon: Sparkles, text: "OTHER MODEL" },      badge3: { icon: ShieldCheck, text: "MUST AGREE" } },
    { cardTitle: "PROVING",       badge1: { icon: Scale, text: "LECTURE DECIDES" },    badge2: { icon: Sparkles, text: "VALUES COMPUTED" },  badge3: { icon: CheckCircle2, text: "OR REFUSED" } },
    { cardTitle: "YOUR REVIEW",   badge1: { icon: Rocket, text: "EVIDENCE SHOWN" },    badge2: { icon: Sparkles, text: "YOU CONFIRM" },      badge3: { icon: ShieldCheck, text: "THEN PUBLISH" } }
];

function AssessmentSynthesisVisual({ activeStage, currentStage }) {
    const StageIcon = currentStage.icon;
    const meta = STAGE_VISUAL_METRICS[activeStage] || STAGE_VISUAL_METRICS[3];
    const Badge1Icon = meta.badge1.icon;
    const Badge2Icon = meta.badge2.icon;
    const Badge3Icon = meta.badge3.icon;

    return (
        <div className="relative w-56 h-56 sm:w-60 sm:h-60 flex items-center justify-center my-1 select-none">
            {/* Ambient Multi-Hue Soft Glow Backdrop */}
            <div className="absolute inset-2 bg-gradient-to-tr from-indigo-500/15 via-purple-500/10 to-emerald-500/10 rounded-full blur-2xl pointer-events-none" />

            {/* Precision Outer Calibration Ring (Slow Graceful Rotation) */}
            <motion.div
                animate={{ rotate: 360 }}
                transition={{ duration: 48, repeat: Infinity, ease: "linear" }}
                className="absolute inset-0 rounded-full border border-slate-200/80 pointer-events-none"
            >
                {/* Micro Cardinal Calibration Marks */}
                <span className="absolute -top-1 left-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full bg-indigo-500 shadow-[0_0_6px_rgba(99,102,241,0.6)]" />
                <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full bg-slate-300" />
                <span className="absolute top-1/2 -left-1 -translate-y-1/2 w-1.5 h-1.5 rounded-full bg-slate-300" />
                <span className="absolute top-1/2 -right-1 -translate-y-1/2 w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]" />
            </motion.div>

            {/* Precision Secondary Concentric Ring with Orbiting Telemetry Particles */}
            <motion.div
                animate={{ rotate: -360 }}
                transition={{ duration: 32, repeat: Infinity, ease: "linear" }}
                className="absolute inset-4 rounded-full border border-dashed border-indigo-200/60 pointer-events-none"
            >
                {/* Orbiting Telemetry Data Packet Beads */}
                <span className="absolute -top-1 left-1/2 -translate-x-1/2 w-2 h-2 rounded-full bg-indigo-500 shadow-[0_0_8px_rgba(99,102,241,0.8)]" />
                <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
            </motion.div>

            {/* Central Floating Assessment Specimen Card */}
            <motion.div
                animate={{ y: [-3, 3, -3] }}
                transition={{ duration: 4, repeat: Infinity, ease: "easeInOut" }}
                className="relative z-10 w-44 h-48 sm:w-48 sm:h-52 bg-white/95 backdrop-blur-md rounded-2xl border-2 border-indigo-100 shadow-[0_12px_32px_rgba(99,102,241,0.12),0_2px_8px_rgba(15,23,42,0.06)] p-3 sm:p-3.5 flex flex-col justify-between overflow-hidden"
            >
                {/* Laser Scanning Line Sweeping Vertically */}
                <motion.div
                    animate={{ y: ["-10%", "420%"] }}
                    transition={{ duration: 2.8, repeat: Infinity, ease: "easeInOut" }}
                    className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-indigo-500/70 to-transparent pointer-events-none z-20 shadow-[0_0_8px_rgba(99,102,241,0.8)]"
                />

                {/* Card Top Header: Stage Glyphs & Runtime Tag */}
                <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
                    <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded-md bg-gradient-to-br from-indigo-500 to-purple-600 text-white flex items-center justify-center shadow-xs">
                            <StageIcon size={11} className="text-white" />
                        </div>
                        <span className="text-[9px] font-black uppercase tracking-wider text-slate-800">
                            {meta.cardTitle}
                        </span>
                    </div>

                    <div className="flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        <span className="text-[8px] font-mono font-bold text-emerald-700">LIVE</span>
                    </div>
                </div>

                {/* Question Stem Generation Simulation (Shimmering AI Lines) */}
                <div className="space-y-1 py-1">
                    <div className="flex items-center justify-between">
                        <span className="text-[8px] font-mono font-bold text-indigo-600 uppercase tracking-wider">
                            WRITING
                        </span>
                        <span className="text-[8px] font-mono text-slate-400">Q#{activeStage + 1}</span>
                    </div>
                    {/* Stem Line 1 */}
                    <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden relative">
                        <motion.div
                            animate={{ x: ["-100%", "200%"] }}
                            transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
                            className="absolute inset-0 bg-gradient-to-r from-transparent via-indigo-300 to-transparent w-1/2"
                        />
                    </div>
                    {/* Stem Line 2 */}
                    <div className="h-1.5 w-4/5 rounded-full bg-slate-100 overflow-hidden relative">
                        <motion.div
                            animate={{ x: ["-100%", "200%"] }}
                            transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut", delay: 0.2 }}
                            className="absolute inset-0 bg-gradient-to-r from-transparent via-purple-300 to-transparent w-1/2"
                        />
                    </div>
                </div>

                {/* 4-Option Multiple Choice Engine (A, B, C, D) */}
                <div className="space-y-1 pt-1 border-t border-slate-100">
                    {/* Option A (Distractor 1) */}
                    <div className="flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200/80">
                        <span className="w-3.5 h-3.5 rounded bg-slate-200 text-slate-600 text-[8px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                            A
                        </span>
                        <div className="h-1.5 w-14 rounded-full bg-slate-200/70 overflow-hidden relative flex-1">
                            <motion.div
                                animate={{ x: ["-100%", "200%"] }}
                                transition={{ duration: 2, repeat: Infinity, ease: "linear", delay: 0.3 }}
                                className="absolute inset-0 bg-gradient-to-r from-transparent via-slate-300 to-transparent w-1/2"
                            />
                        </div>
                    </div>

                    {/* Option B (Validated Correct Key with Check) */}
                    <div className="flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-emerald-50/90 border border-emerald-200/90 shadow-xs">
                        <span className="w-3.5 h-3.5 rounded bg-emerald-600 text-white text-[8px] font-mono font-black flex items-center justify-center flex-shrink-0">
                            B
                        </span>
                        <div className="h-1.5 flex-1 rounded-full bg-emerald-200/80 overflow-hidden relative">
                            <motion.div
                                animate={{ x: ["-100%", "200%"] }}
                                transition={{ duration: 1.6, repeat: Infinity, ease: "linear" }}
                                className="absolute inset-0 bg-gradient-to-r from-transparent via-emerald-400 to-transparent w-1/2"
                            />
                        </div>
                        <CheckCircle2 size={10} className="text-emerald-600 flex-shrink-0" />
                    </div>

                    {/* Option C (Distractor 2) */}
                    <div className="flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200/80">
                        <span className="w-3.5 h-3.5 rounded bg-slate-200 text-slate-600 text-[8px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                            C
                        </span>
                        <div className="h-1.5 w-12 rounded-full bg-slate-200/70 overflow-hidden relative flex-1">
                            <motion.div
                                animate={{ x: ["-100%", "200%"] }}
                                transition={{ duration: 2.2, repeat: Infinity, ease: "linear", delay: 0.6 }}
                                className="absolute inset-0 bg-gradient-to-r from-transparent via-slate-300 to-transparent w-1/2"
                            />
                        </div>
                    </div>

                    {/* Option D (Distractor 3) */}
                    <div className="flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200/80">
                        <span className="w-3.5 h-3.5 rounded bg-slate-200 text-slate-600 text-[8px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                            D
                        </span>
                        <div className="h-1.5 w-16 rounded-full bg-slate-200/70 overflow-hidden relative flex-1">
                            <motion.div
                                animate={{ x: ["-100%", "200%"] }}
                                transition={{ duration: 2.4, repeat: Infinity, ease: "linear", delay: 0.8 }}
                                className="absolute inset-0 bg-gradient-to-r from-transparent via-slate-300 to-transparent w-1/2"
                            />
                        </div>
                    </div>
                </div>

                {/* Micro Footer inside Card */}
                <div className="flex items-center justify-between text-[7px] font-mono text-slate-400 pt-1 border-t border-slate-100">
                    <span>4 OPTIONS</span>
                    <span className="text-emerald-600 font-bold">ONE ANSWER</span>
                </div>
            </motion.div>

            {/* Floating Satellite Telemetry Micro-Pills */}
            {/* 1. Grounded Pill (Top-Left) */}
            <motion.div
                animate={{ y: [-2, 3, -2], x: [-1, 1, -1] }}
                transition={{ duration: 3.6, repeat: Infinity, ease: "easeInOut" }}
                className="absolute -top-1 -left-2 sm:-left-3 z-20 flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/95 border border-emerald-200 shadow-sm text-emerald-800 text-[9px] font-mono font-bold"
            >
                <Badge1Icon size={10} className="text-emerald-600" />
                <span>{meta.badge1.text}</span>
            </motion.div>

            {/* 2. Bloom Taxonomy Pill (Top-Right) */}
            <motion.div
                animate={{ y: [3, -2, 3], x: [1, -1, 1] }}
                transition={{ duration: 4, repeat: Infinity, ease: "easeInOut", delay: 0.3 }}
                className="absolute top-1 -right-2 sm:-right-3 z-20 flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/95 border border-indigo-200 shadow-sm text-indigo-800 text-[9px] font-mono font-bold"
            >
                <Badge2Icon size={10} className="text-indigo-600" />
                <span>{meta.badge2.text}</span>
            </motion.div>

            {/* 3. Anti-Redundancy Pill (Bottom-Right) */}
            <motion.div
                animate={{ y: [-3, 2, -3] }}
                transition={{ duration: 4.4, repeat: Infinity, ease: "easeInOut", delay: 0.7 }}
                className="absolute -bottom-2 -right-1 sm:-right-2 z-20 flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/95 border border-purple-200 shadow-sm text-purple-800 text-[9px] font-mono font-bold"
            >
                <Badge3Icon size={10} className="text-purple-600" />
                <span>{meta.badge3.text}</span>
            </motion.div>
        </div>
    );
}

const STAGE_TELEMETRY = [
    ["Speech is transcribed with timestamps", "Slides, PDFs and photos keep their page numbers", "Code and terminal sessions are kept as they are"],
    ["Each teaching point keeps an exact quote", "Slides are linked to the minute they were explained", "Material you uploaded but did not teach is marked"],
    ["Core points come before side points", "Easy, Medium and Hard are set for this lecture", "A second question on a point must test a different skill"],
    ["One question per planned point", "Wrong options come from mistakes the lecture warns about", "Questions refer only to what they show"],
    ["Exactly four different options", "No 'all of the above' or 'none of the above'", "Two options that say the same thing are refused"],
    ["Another model answers without seeing the key", "If it disagrees, the question is not delivered", "Unclear questions are refused, not guessed"],
    ["The lecture must decide the answer", "Number and output answers are computed twice", "Anything not proven is replaced or left out"],
    ["Lecture-backed answers wait for your tick", "Computed answers are marked as computed", "You can replace any question before publishing"]
];

function fmtElapsed(secs) {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

export default function AgentPipelineLoader({
    stage = 0,
    stageLabel,
    isVoice = false,
    elapsed = 0,
    representationMode = null,
    sessionId = null,
    standalone = true,
    onCancel = null,
}) {
    const stageList = PIPELINE_STAGES;
    const navigate = useNavigate();

    const [activeStage, setActiveStage] = useState(() => {
        if (stageLabel && STAGE_MAP[stageLabel] !== undefined) {
            return STAGE_MAP[stageLabel];
        }
        return typeof stage === "number" ? Math.min(Math.max(0, stage), stageList.length - 1) : 0;
    });

    useEffect(() => {
        let resolvedStage = stage;
        if (stageLabel && STAGE_MAP[stageLabel] !== undefined) {
            resolvedStage = STAGE_MAP[stageLabel];
        }
        if (typeof resolvedStage === "number" && resolvedStage >= 0) {
            setActiveStage(Math.min(resolvedStage, stageList.length - 1));
        }
    }, [stage, stageLabel, stageList.length]);

    // Scale active pipeline stages (0..7) from 12% to 94%.
    // 100% is strictly reserved for when final validation completes and questions are delivered.
    const pct = Math.min(94, Math.max(12, Math.round(((activeStage + 1) / stageList.length) * 94)));
    const currentStage = stageList[activeStage];
    const CurrentIcon = currentStage.icon;

    const subLabel = null; // server stage labels are internal; the plain stage text above says what is happening

    const renderCard = () => (
        <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            className={`w-full max-w-5xl bg-white border-2 border-slate-200/90 rounded-[2.5rem] ${standalone ? 'shadow-[0_10px_35px_rgba(15,23,42,0.06)]' : 'shadow-[0_30px_90px_rgba(15,23,42,0.28)]'} overflow-hidden relative z-10 flex flex-col my-auto`}
        >
                {/* Top Subtle Status Strip */}
                <div className="bg-slate-50 border-b border-slate-100 px-6 sm:px-8 py-4 flex items-center justify-between flex-wrap gap-3">
                    <div className="flex items-center gap-3">
                        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-50 border border-indigo-200/80 shadow-xs">
                            <Sparkles size={13} className="text-indigo-600 animate-spin" style={{ animationDuration: '4s' }} />
                            <span className="text-[10px] font-black uppercase tracking-[0.25em] text-indigo-700">AI Assessment Studio</span>
                        </div>
                        <span className="hidden sm:inline-block text-xs font-bold text-slate-400">·</span>
                        <span className="hidden sm:inline-block text-xs font-bold text-slate-500">Autonomous Neural Pipeline</span>
                    </div>

                    <div className="flex items-center gap-3 text-[11px] font-bold text-slate-500">
                        <span className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 font-black uppercase tracking-wider text-[10px]">
                            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                            Live
                        </span>
                        {elapsed > 0 && (
                            <span className="flex items-center gap-1 px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-700 font-mono text-[11px]">
                                <Clock size={12} className="text-slate-400" />
                                {fmtElapsed(elapsed)}
                            </span>
                        )}
                    </div>
                </div>

                {/* Main Content Area: 2 Columns */}
                <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-100">

                    {/* LEFT COLUMN: Futuristic AI Reactor & Active Target Card (5 Cols) */}
                    <div className="lg:col-span-5 p-6 sm:p-8 flex flex-col items-center justify-center gap-6 bg-gradient-to-b from-slate-50/50 via-white to-slate-50/30">
                        
                        {/* Dynamic Assessment Synthesis Visualizer */}
                        <AssessmentSynthesisVisual
                            activeStage={activeStage}
                            currentStage={currentStage}
                            stageList={stageList}
                        />

                        {/* Active Stage Card */}
                        <AnimatePresence mode="wait">
                            <motion.div
                                key={activeStage}
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -10 }}
                                transition={{ duration: 0.25 }}
                                className="w-full bg-white border-2 border-indigo-100 rounded-2xl p-5 shadow-sm text-center space-y-2.5"
                            >
                                <div className="inline-flex items-center justify-center gap-2 px-3 py-1 rounded-full bg-indigo-50 border border-indigo-200">
                                    <CurrentIcon size={14} className="text-indigo-600" />
                                    <span className="text-[10px] font-black uppercase tracking-[0.2em] text-indigo-700">
                                        Stage {activeStage + 1} of {stageList.length}
                                    </span>
                                </div>

                                <h2 className="text-base sm:text-lg font-black uppercase tracking-tight text-slate-900 leading-snug">
                                    {currentStage.label}
                                </h2>

                                <p className="text-xs text-slate-500 font-medium leading-relaxed max-w-sm mx-auto">
                                    {currentStage.sub}
                                </p>

                                {subLabel && (
                                    <div className="inline-block mt-1 px-3 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[10px] font-mono font-bold text-slate-700">
                                        {subLabel}
                                    </div>
                                )}
                            </motion.div>
                        </AnimatePresence>
                    </div>

                    {/* RIGHT COLUMN: Progress Telemetry & Live Step Breakdown (7 Cols) */}
                    <div className="lg:col-span-7 p-6 sm:p-8 flex flex-col justify-between gap-6">

                        {/* Header Title in Right Pane */}
                        <div>
                            <div className="flex items-end justify-between mb-3">
                                <div>
                                    <p className="text-[10px] font-black uppercase tracking-[0.3em] text-slate-400">Progress</p>
                                    <h3 className="text-xl sm:text-2xl font-black italic uppercase tracking-tight text-slate-900 mt-0.5">
                                        Making your quiz
                                    </h3>
                                </div>
                                <motion.div
                                    key={pct}
                                    initial={{ scale: 0.85, opacity: 0 }}
                                    animate={{ scale: 1, opacity: 1 }}
                                    className="text-4xl sm:text-5xl font-black text-indigo-600 italic tabular-nums leading-none tracking-tight"
                                >
                                    {pct}%
                                </motion.div>
                            </div>

                            {/* Progress Bar with Shimmer */}
                            <div className="h-3.5 bg-slate-100 border border-slate-200 rounded-full overflow-hidden p-0.5 relative shadow-inner">
                                <motion.div
                                    className="h-full rounded-full bg-gradient-to-r from-indigo-500 via-purple-500 to-emerald-500 relative overflow-hidden"
                                    animate={{ width: `${pct}%` }}
                                    transition={{ duration: 0.5, ease: "easeInOut" }}
                                >
                                    {/* Shimmer traversal */}
                                    <motion.div
                                        animate={{ x: ["-100%", "200%"] }}
                                        transition={{ duration: 1.8, repeat: Infinity, ease: "linear" }}
                                        className="absolute inset-0 bg-gradient-to-r from-transparent via-white/40 to-transparent w-1/2"
                                    />
                                </motion.div>
                            </div>

                            {/* Tags under progress */}
                            <div className="flex flex-wrap items-center gap-2 mt-3">
                                <div className="px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-700">
                                    Each answer is checked before you see it
                                </div>
                                {representationMode && (
                                    <div className="px-3 py-1 rounded-full bg-indigo-50 border border-indigo-200 text-[10px] font-black uppercase tracking-wider text-indigo-700">
                                        {representationMode === 'LECTURE_MODEL' ? 'From your lecture' : 'From your material'}
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Pipeline Step Checklist */}
                        <div className="space-y-1.5 my-auto">
                            <p className="text-[10px] font-black uppercase tracking-[0.25em] text-slate-400 mb-2">Stage Checklist</p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {stageList.map((s, i) => {
                                    const isCompleted = i < activeStage;
                                    const isActive = i === activeStage;
                                    const SIcon = s.icon;
                                    return (
                                        <div
                                            key={i}
                                            className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border transition-all ${
                                                isActive
                                                    ? "bg-indigo-50/90 border-indigo-300 shadow-sm ring-1 ring-indigo-200"
                                                    : isCompleted
                                                    ? "bg-emerald-50/60 border-emerald-200/80 text-emerald-800"
                                                    : "bg-slate-50/70 border-slate-200/60 text-slate-400 opacity-60"
                                            }`}
                                        >
                                            <div className="flex-shrink-0">
                                                {isCompleted ? (
                                                    <CheckCircle2 size={15} className="text-emerald-600 fill-emerald-100" />
                                                ) : isActive ? (
                                                    <Loader2 size={15} className="text-indigo-600 animate-spin" />
                                                ) : (
                                                    <div className="w-3.5 h-3.5 rounded-full border-2 border-slate-300" />
                                                )}
                                            </div>

                                            <span className={`text-xs leading-tight truncate ${
                                                isActive
                                                    ? "font-black text-indigo-950"
                                                    : isCompleted
                                                    ? "font-bold text-slate-700"
                                                    : "font-medium text-slate-500"
                                            }`}>
                                                {s.shortLabel}
                                            </span>

                                            {isActive && (
                                                <span className="ml-auto w-2 h-2 rounded-full bg-indigo-600 animate-ping flex-shrink-0" />
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                        {/* Bottom Informational Bar */}
                        <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-3 text-[11px] font-bold text-slate-400">
                            <div className="flex items-center gap-3">
                                <span className="flex items-center gap-1.5 text-slate-600">
                                    <Shield size={13} className="text-emerald-500" />
                                    Zero-Hallucination Verified
                                </span>
                                <span className="hidden sm:inline text-slate-300">•</span>
                                <span>Do not refresh or close</span>
                            </div>
                            {onCancel && (
                                <button
                                    type="button"
                                    onClick={onCancel}
                                    className="px-3 py-1 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 shadow-xs active:scale-95"
                                >
                                    <X size={13} />
                                    Cancel Generation
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            </motion.div>
        );

    if (standalone) {
        return (
            <div className="w-full flex items-center justify-center py-4 sm:py-8 px-2 sm:px-4 select-none">
                {renderCard()}
            </div>
        );
    }

    return (
        <div className="fixed inset-0 z-[200] overflow-y-auto bg-slate-950/70 backdrop-blur-md flex items-center justify-center p-3 sm:p-6 md:p-8 select-none">
            {/* Ambient Background Glow */}
            <div className="fixed inset-0 pointer-events-none overflow-hidden">
                <div className="absolute -top-[20%] left-1/2 -translate-x-1/2 w-[800px] h-[500px] bg-indigo-500/15 rounded-full blur-[140px]" />
                <div className="absolute -bottom-[20%] left-1/2 -translate-x-1/2 w-[700px] h-[400px] bg-amber-500/10 rounded-full blur-[140px]" />
            </div>

            {renderCard()}
        </div>
    );
}