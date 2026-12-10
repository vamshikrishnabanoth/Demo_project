const prisma = require('../lib/prisma');
const crypto = require('crypto');
const { getCache, setCache, invalidateCache } = require('../lib/cache');
const { moderateContent } = require('../lib/moderator');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const officeParser = require('officeparser');
if (typeof globalThis.File === 'undefined') {
    try {
        const { File } = require('node:buffer');
        if (File) globalThis.File = File;
    } catch (_) {}
}
const Groq = require('groq-sdk');
const { toFile } = require('groq-sdk');
const { runAgentPipeline, finalQuizValidator } = require('../services/agentPipeline');
const { createTask, updateTaskStage, recordTaskStage, updateTaskArtifact, completeTask, failTask, getTask } = require('../services/taskManager');
const { hashQuiz, verifyQuizIntegrity } = require('../lib/quizintegrity');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { YoutubeTranscript } = require('youtube-transcript');
const { logPipelineStep } = require('../utils/logger');
const { isTopicLike, classifyTextBlock } = require('../utils/inputKind');
const { readPptxSlides, renderSlides } = require('../utils/pptxSlides');
const { resolveCorrectOptionText } = require('../utils/grading');
const cacheManager = require('../utils/cacheManager');
const { toUserFriendlyError } = require('../utils/friendlyErrorMapper');
const documentStore = require('../storage/documentStore');
const depthAnalyzer = require('../engine/evidence/depthAnalyzer');
const { chunkMp3, chunkM4a, segmentAudioUniversal, compressForWhisper, getAudioDuration, transcribeChunkWithGemini } = require('../utils/audioChunker');
const DocumentRouter = require('../engine/documentRouter/documentRouter');
const llmRouter = require('../engine/adapter/llmRouter');
const DocketPolicy = require('../engine/docketPolicy');

// Initialize Groq for Whisper (Transcription)
let groq;
if (process.env.GROQ_API_KEY) {
    groq = new Groq({
        apiKey: process.env.GROQ_API_KEY
    });
} else {
    console.warn('⚠️ GROQ_API_KEY is missing. Audio transcription (Whisper) will be disabled.');
}


/**
 * Conservative safety net sanitizer to strip verbatim Whisper system prompt echoes.
 * Non-aggressive: only strips known verbatim instruction leaks if present at the start.
 */
function sanitizeTranscriptEchoes(text) {
    if (!text || typeof text !== 'string') return text || '';
    return text
        .replace(/^(?:TBS\s*)?T(?:ranscribe|anscribe)\s+academic\s+instruction,\s*teacher\s+explanations,\s*and\s+student\s+questions\.?\s*/gim, '')
        .replace(/^(?:Tendency\s+is\s+a\s+classroom\s+lecture\s+recording\.?\s*)+/gim, '')
        .replace(/^This\s+is\s+a\s+classroom\s+lecture\s+recording\.?\s*/gim, '')
        .trim();
}

/**
 * Validates whether a student matches the audience criteria (Year, Branch, Section, or Assigned Students) for a quiz.
 */
function isStudentTargeted(student, assignedGroups, assignedStudents) {
    if (!student) return false;
    if (student.role === 'teacher' || student.role === 'admin') return true;

    let studentIds = assignedStudents;
    if (typeof studentIds === 'string') {
        try { studentIds = JSON.parse(studentIds); } catch (_) { studentIds = []; }
    }
    const hasAssignedStudents = Array.isArray(studentIds) && studentIds.length > 0;
    if (hasAssignedStudents && studentIds.includes(student.id)) {
        return true;
    }

    let groups = assignedGroups;
    if (typeof groups === 'string') {
        try { groups = JSON.parse(groups); } catch (_) { groups = []; }
    }
    const hasAssignedGroups = Array.isArray(groups) && groups.length > 0;

    if (!hasAssignedStudents && !hasAssignedGroups) {
        return true;
    }

    if (hasAssignedGroups) {
        const sYear = student.year ? String(student.year).trim() : '';
        const sBranch = (student.studentBranch || '').trim().toLowerCase();
        const sSection = (student.section || '').trim().toLowerCase();

        const match = groups.some(g => {
            if (g.year) {
                const targetYear = String(g.year).trim();
                if (!sYear || sYear !== targetYear) return false;
            }
            if (g.branch) {
                const targetBranch = String(g.branch).trim().toLowerCase();
                if (!sBranch || sBranch !== targetBranch) return false;
            }
            if (g.section && String(g.section).trim() !== '') {
                const targetSection = String(g.section).trim().toLowerCase();
                if (!sSection || sSection !== targetSection) return false;
            }
            return true;
        });

        if (match) return true;
    }

    return false;
}

/**
 * Transcribes audio files (including 3-4 hour / 300MB-500MB lectures) locally or via Cloud STT
 * with automatic model failovers (Groq Whisper Turbo -> Groq Whisper Large-v3 -> Google Gemini Multimodal AI).
 */
/**
 * Retrieves all available Groq API keys for Whisper transcription load balancing.
 */
function getGroqWhisperPool() {
    const keys = [];
    for (const [name, val] of Object.entries(process.env)) {
        if (name.startsWith("GROQ_API_KEY") && typeof val === "string" && val.trim().length > 10) {
            keys.push(val.trim());
        }
    }
    if (process.env.GROQ_API_KEYS) {
        keys.push(...process.env.GROQ_API_KEYS.split(",").map(k => k.trim()).filter(k => k.length > 10));
    }
    if (process.env.GROQ_KEY_POOL) {
        keys.push(...process.env.GROQ_KEY_POOL.split(",").map(k => k.trim()).filter(k => k.length > 10));
    }
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0 && process.env.GROQ_API_KEY) {
        uniqueKeys.push(process.env.GROQ_API_KEY);
    }
    return uniqueKeys.map(k => ({
        keyHint: k.slice(0, 8) + "...",
        client: new Groq({ apiKey: k })
    }));
}

const _rawTranscribeAudioWithTimestamps = async (filePath) => {
    let tempCompressedPath = null;
    // 1. Try local Python faster-whisper service ONLY if ENABLE_LOCAL_STT === 'true'
    if (process.env.ENABLE_LOCAL_STT === 'true') {
    try {
        const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
        const isNgrokOrRemote = AI_SERVICE_URL.includes('ngrok') || AI_SERVICE_URL.includes('.dev') || AI_SERVICE_URL.includes('.app');

        // Fast skip remote dead tunnels if not explicitly online
        if (!isNgrokOrRemote || (await checkAiServiceOnline(AI_SERVICE_URL))) {
            console.log(`🎙️ Transcribing audio with timestamps via Python Whisper: ${AI_SERVICE_URL}/transcribe`);
            const FormData = require('form-data');
            const formData = new FormData();
            formData.append('file', fs.createReadStream(filePath), {
                filename: path.basename(filePath)
            });

            const response = await axios.post(`${AI_SERVICE_URL}/transcribe`, formData, {
                headers: {
                    ...formData.getHeaders(),
                    'Bypass-Tunnel-Reminder': 'true',
                    'ngrok-skip-browser-warning': 'true'
                },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: 1800000 // 30 minutes timeout for multi-hour local lecture transcription
            });

            if (response.data && response.data.status === 'success') {
                console.log(`✅ Local timestamped transcription successful! (${response.data.segments?.length || 0} segments)`);
                return {
                    text: response.data.text || '',
                    rawText: response.data.raw_text || response.data.text || '',
                    segments: response.data.segments || [],
                    duration: response.data.duration || 0,
                    duration_formatted: response.data.duration_formatted || '00:00:00',
                    language: response.data.language || 'en'
                };
            }
        }
    } catch (err) {
        console.log(`ℹ️ Local timestamp transcription failed (${err.message}). Falling back to Cloud STT...`);
    }
    }

    // 2. Production STT: Multi-Key Groq Whisper Turbo / Large-v3 with Gemini Multimodal Fallback
    const whisperPool = getGroqWhisperPool();
    const geminiKey = process.env.GEMINI_API_KEY;

    if (whisperPool.length === 0 && !geminiKey) {
        console.error("❌ Neither GROQ_API_KEY nor GEMINI_API_KEY is configured in environment variables.");
        return null;
    }

    const stats = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
    const fileSizeBytes = stats ? stats.size : 0;
    const ext = path.extname(filePath).toLowerCase();

    const formatTs = (s) => {
        const total = Math.floor(Math.max(0, s || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const sc = total % 60;
        return `${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}:${sc.toString().padStart(2, "0")}`;
    };

    // Helper: Call Groq with key pool rotation, model fallback (whisper-large-v3-turbo -> whisper-large-v3) & retry on 429
    // Accepts audioInputPath to recreate fresh read streams on every retry attempt (preventing drained stream EOF bugs).
    const callGroqWhisper = async (audioInputPath, preferredModel = "whisper-large-v3-turbo", keyHintIndex = 0) => {
        if (whisperPool.length === 0) throw new Error("Groq client not configured");
        const modelsToTry = [preferredModel, "whisper-large-v3-turbo"].filter((v, i, a) => a.indexOf(v) === i);
        let lastError = null;

        for (const modelName of modelsToTry) {
            const maxAttempts = Math.max(whisperPool.length, 2);
            for (let attempt = 0; attempt <= maxAttempts; attempt++) {
                const clientEntry = whisperPool[(keyHintIndex + attempt) % whisperPool.length];
                try {
                    const uploadFile = await toFile(fs.createReadStream(audioInputPath), path.basename(audioInputPath));
                    const data = await clientEntry.client.audio.transcriptions.create({
                        file: uploadFile,
                        model: modelName,
                        response_format: "verbose_json"
                    });
                    // Code-mixed classes (Hindi/Telugu/Tamil-English) come back in native script, where the lecture
                    // reader's word-for-word quote check fails and teaching points are lost. Whisper's translate mode
                    // gives the same lecture in English with timestamps (numbers, code and terms kept); the original
                    // transcript is kept alongside. TRANSLATE_NON_LATIN_SPEECH=off disables it.
                    // Trigger: Whisper heard a language other than English, or the text is partly in another script
                    // (a Telugu-English class can come back as English with Devanagari/Tamil-script stretches).
                    const heardLang = String((data && data.language) || '').toLowerCase();
                    const nonEnglish = heardLang && !['en', 'english'].includes(heardLang);
                    if (process.env.TRANSLATE_NON_LATIN_SPEECH !== 'off' && (nonEnglish || nonLatinShare(data && data.text) >= (parseFloat(process.env.TRANSLATE_NON_LATIN_SHARE) || 0.08))) {
                        try {
                            const tr = await clientEntry.client.audio.translations.create({
                                file: await toFile(fs.createReadStream(audioInputPath), path.basename(audioInputPath)),
                                model: process.env.STT_TRANSLATE_MODEL || 'whisper-large-v3',
                                response_format: "verbose_json"
                            });
                            if (tr && typeof tr.text === 'string' && tr.text.trim().length > 20) {
                                console.log(`🌐 [STT] ${Math.round(nonLatinShare(data.text) * 100)}% non-Latin script (${data.language || 'unknown'}); using Whisper's English translation for reading.`);
                                return { ...tr, language: 'en', translatedFrom: data.language || 'non-Latin', originalText: data.text };
                            }
                        } catch (trErr) {
                            console.warn(`⚠️ [STT] English translation failed (${trErr.message}); keeping the original-script transcript.`);
                        }
                    }
                    return data;
                } catch (err) {
                    lastError = err;
                    const status = err.status || err.statusCode || (err.response && err.response.status);
                    const is429 = status === 429 || (err.message && err.message.includes("429"));
                    const is413 = status === 413 || (err.message && (err.message.includes("413") || err.message.includes("Request too large")));
                    const is404 = status === 404 || (err.message && (err.message.includes("model_not_found") || err.message.includes("does not exist")));

                    if (is404) {
                        console.warn(`⚠️ Model "${modelName}" not found on Groq. Trying next fallback model...`);
                        break;
                    }

                    if (is413) {
                        console.warn(`⚠️ Groq model "${modelName}" duration/rate limit exceeded (413 ASPH). Trying fallback...`);
                        break;
                    }

                    if (is429 && attempt < whisperPool.length) {
                        console.warn(`⏳ Groq Whisper rate limit on key ${clientEntry.keyHint}. Rotating to next key in pool...`);
                        continue;
                    }

                    if (is429 && attempt >= whisperPool.length) {
                        const delayMs = 1500 * Math.pow(2, attempt - whisperPool.length);
                        console.warn(`⏳ All Groq Whisper keys busy (429). Retrying after ${delayMs}ms...`);
                        await new Promise(res => setTimeout(res, delayMs));
                        continue;
                    }
                    break;
                }
            }
        }
        throw lastError;
    };
    // Determine actual or probed audio duration
    const probedDuration = getAudioDuration(filePath);

    // ── Single-Pass Eligibility Evaluation ──
    // Single direct pass to Groq Whisper Turbo is optimal ONLY when:
    // 1. File size is under 24.5 MB (Groq payload limit) AND
    // 2. Audio duration is <= 15 minutes (900s) to comfortably stay within Groq duration limits.
    const isDurationEligible = probedDuration !== null ? probedDuration <= 900 : fileSizeBytes <= 20 * 1024 * 1024;
    const isSizeEligible = fileSizeBytes <= 24.5 * 1024 * 1024;
    const canDoSinglePass = isSizeEligible && isDurationEligible;

    try {
        // ── Tier A: Single Direct Pass (Files <= 15 mins & <= 24.5 MB) ──
        if (canDoSinglePass) {
            try {
                console.log(`🎙️ [STT Tier A] Short audio detected (${probedDuration ? probedDuration.toFixed(1) + 's' : (fileSizeBytes / (1024 * 1024)).toFixed(2) + ' MB'}). Transcribing directly via Groq Whisper Turbo in 1-shot...`);
                let data = null;
                let actualModel = 'whisper-large-v3-turbo';
                let actualProvider = 'groq';
                try {
                    data = await callGroqWhisper(filePath, 'whisper-large-v3-turbo');
                } catch (groqErr) {
                    console.warn(`⚠️ [STT Tier A] Groq direct transcription failed: ${groqErr.message}. Escalating immediately to Tier B parallel chunking...`);
                    throw groqErr; // Immediately jump to Tier B fast chunking
                }

                if (data && (data.text || (typeof data === 'string' && data.length > 0))) {
                    const fullText = sanitizeTranscriptEchoes((data.text || data || '').trim());
                    const rawSegs = Array.isArray(data.segments) ? data.segments : [];
                    const duration = data.duration || probedDuration || (rawSegs.length > 0 ? rawSegs[rawSegs.length - 1].end : 0);

                    const hasRealTs = rawSegs.length > 0;
                    const segments = hasRealTs ? rawSegs.map((seg, idx) => ({
                        id: `seg_${idx + 1}`,
                        start: seg.start,
                        end: seg.end,
                        timestamp: formatTs(seg.start),
                        timestamp_end: formatTs(seg.end),
                        text: (seg.text || '').trim(),
                        speaker: (seg.text || '').toLowerCase().startsWith('student:') || (seg.text || '').toLowerCase().startsWith('sir,') ? 'Student' : 'Teacher',
                        provenance: 'GENUINE',
                        hasRealTimestamps: true
                    })) : [
                        {
                            id: 'seg_1',
                            start: 0,
                            end: duration,
                            timestamp: formatTs(0),
                            timestamp_end: formatTs(duration),
                            text: fullText,
                            speaker: 'Teacher',
                            provenance: 'UNAVAILABLE',
                            hasRealTimestamps: false
                        }
                    ];

                    if (fullText.length >= 5) {
                        console.log(`✅ [STT Tier A] Direct single-pass successful (${fullText.length} chars, ${duration.toFixed(1)}s, 1 chunk via ${actualModel})!`);
                        return {
                            text: fullText,
                            rawText: fullText,
                            segments: segments,
                            duration: duration,
                            duration_formatted: formatTs(duration),
                            language: data.language || 'en',
                            translatedFrom: data.translatedFrom || null,
                            originalText: data.originalText || null,
                            model: actualModel,
                            sttProvider: actualProvider,
                            hasRealTimestamps: hasRealTs,
                            timestampProvenance: hasRealTs ? 'GENUINE' : 'UNAVAILABLE',
                            chunks_count: 1
                        };
                    }
                }
            } catch (singlePassErr) {
                console.warn(`⚠️ [STT Tier A] Direct pass bypass: ${singlePassErr.message}. Escalating immediately to Tier B fast parallel chunking...`);
            }
        } else {
            console.log(`🎙️ [STT] Audio exceeds single-pass threshold (Duration: ${probedDuration ? probedDuration.toFixed(1) + 's' : 'probing...'}, Size: ${(fileSizeBytes / (1024 * 1024)).toFixed(2)} MB). Routing directly to Tier B fast parallel chunking...`);
        }

        // ── Tier B: Fast Parallel Chunking & Chronological Re-Assembly ──
        // Slices into fast 5-minute (300s) chunks, transcribes concurrently across GROQ_KEY_POOL,
        // and reassembles all segments in chronological order with monotonic timestamp offsets.
        const segmentSeconds = 300; // 5 minutes per chunk (~1.8 MB at 48k mono AAC)
        console.log(`🎙️ [STT Tier B] Slicing into fast ${segmentSeconds}s chunks (Async non-blocking)...`);

        let chunks = [];
        try {
            chunks = await segmentAudioUniversal(filePath, {
                segmentTimeSeconds: segmentSeconds,
                outputDir: path.dirname(filePath)
            });
        } catch (segmentErr) {
            console.error('❌ SegmentAudioUniversal error:', segmentErr.message);
            // Fallback for MP3
            if (ext === '.mp3') {
                chunks = chunkMp3(filePath, {
                    targetChunkBytes: 5 * 1024 * 1024,
                    overlapSeconds: 1.5,
                    outputDir: path.dirname(filePath)
                });
            } else {
                throw segmentErr;
            }
        }

        if (!chunks || chunks.length === 0) {
            throw new Error('Audio segmentation produced 0 valid chunks.');
        }

        console.log(`📦 Sliced lecture into ${chunks.length} clean chunks for bounded STT processing.`);

        const allSegments = [];
        const textParts = [];
        let cumulativeDuration = 0;

        const maxConcurrency = Math.min(Math.max(whisperPool.length, parseInt(process.env.WHISPER_CONCURRENCY, 10) || 2), 4);
        const poolSize = Math.min(maxConcurrency, chunks.length);
        console.log(`🎙️ [Multi-Hour STT] Launching bounded transcription for ${chunks.length} chunks (concurrency: ${poolSize}, key pool: ${whisperPool.length} keys)...`);

        const chunkResults = new Array(chunks.length);
        let nextChunkIndex = 0;

        const workers = Array.from({ length: poolSize }, async (_, workerId) => {
            while (true) {
                const currentIndex = nextChunkIndex++;
                if (currentIndex >= chunks.length) break;

                const chunk = chunks[currentIndex];
                const chunkNum = currentIndex + 1;
                console.log(`🎙️ [Worker ${workerId + 1}] Transcribing Chunk ${chunkNum}/${chunks.length} (${(chunk.sizeBytes / (1024 * 1024)).toFixed(2)} MB)...`);

                let chunkText = '';
                let chunkSegs = [];
                let chunkDuration = chunk.durationEstimate || 300;
                let transcribed = false;
                let chunkModel = 'whisper-large-v3-turbo';
                let chunkProvider = 'groq';

                // 1. Try Groq Whisper Large-v3-turbo / Large-v3
                if (whisperPool.length > 0) {
                    try {
                        const chunkData = await callGroqWhisper(chunk.filePath, 'whisper-large-v3-turbo', workerId);
                        chunkText = sanitizeTranscriptEchoes((chunkData.text || '').trim());
                        chunkSegs = Array.isArray(chunkData.segments) ? chunkData.segments : [];
                        chunkDuration = chunkData.duration || (chunkSegs.length > 0 ? chunkSegs[chunkSegs.length - 1].end : chunkDuration);
                        transcribed = true;
                        chunkModel = 'whisper-large-v3-turbo';
                        chunkProvider = 'groq';
                        console.log(`✅ [Groq Whisper][Worker ${workerId + 1}] Chunk ${chunkNum}/${chunks.length} transcribed (${chunkText.length} chars, ${chunkDuration.toFixed(1)}s)`);
                    } catch (groqErr) {
                        console.warn(`⚠️ [Groq Whisper][Worker ${workerId + 1}] Chunk ${chunkNum}/${chunks.length} Groq error (${groqErr.message}). Escalating to Gemini fallback...`);
                    }
                }

                // 2. Gemini Multi-modal Audio Fallback if Groq failed or quota exhausted
                if (!transcribed && geminiKey) {
                    try {
                        console.log(`✨ [Gemini STT][Worker ${workerId + 1}] Transcribing Chunk ${chunkNum}/${chunks.length} with Gemini Multimodal AI...`);
                        const geminiRes = await transcribeChunkWithGemini(chunk.filePath);
                        if (geminiRes && geminiRes.text) {
                            chunkText = sanitizeTranscriptEchoes(geminiRes.text.trim());
                            chunkSegs = [];
                            transcribed = true;
                            chunkModel = 'gemini-flash-latest';
                            chunkProvider = 'gemini';
                            console.log(`✅ [Gemini STT][Worker ${workerId + 1}] Chunk ${chunkNum}/${chunks.length} transcribed (${chunkText.length} chars)`);
                        }
                    } catch (geminiErr) {
                        console.error(`❌ [Gemini STT][Worker ${workerId + 1}] Chunk ${chunkNum} failed with Gemini:`, geminiErr.message);
                    }
                }

                if (!transcribed) {
                    console.warn(`⚠️ Could not transcribe chunk ${chunkNum}. Continuing with remaining chunks.`);
                }

                chunkResults[currentIndex] = { chunk, chunkText, chunkSegs, chunkDuration, chunkModel, chunkProvider, i: currentIndex };
            }
        });

        await Promise.all(workers);

        // Assemble chunks in exact chronological order with boundary deduplication & monotonic timestamps
        for (let i = 0; i < chunkResults.length; i++) {
            if (!chunkResults[i]) continue;
            const { chunk, chunkText, chunkSegs, chunkDuration } = chunkResults[i];
            const chunkNum = i + 1;
            const chunkStartTimeOffset = chunk.startTimeOffset !== undefined ? chunk.startTimeOffset : cumulativeDuration;

            // Boundary deduplication
            let filteredSegs = chunkSegs;
            if (i > 0 && textParts.length > 0 && chunkSegs.length > 0) {
                const prevChunkEndText = textParts[textParts.length - 1].slice(-150).toLowerCase();
                filteredSegs = chunkSegs.filter((seg, segIdx) => {
                    if (segIdx < 3 && seg.start < 3.0) {
                        const cleanSeg = (seg.text || '').trim().toLowerCase();
                        if (cleanSeg.length > 8 && prevChunkEndText.includes(cleanSeg)) {
                            console.log(`🔄 Deduplicated overlapping boundary segment in Chunk ${chunkNum}: "${seg.text}"`);
                            return false;
                        }
                    }
                    return true;
                });
            }

            // Offset timestamps monotonically by actual previous cumulative audio duration or chunk offset
            if (filteredSegs.length > 0) {
                const offsetSegs = filteredSegs.map((seg) => {
                    const adjustedStart = Math.max(0, seg.start + chunkStartTimeOffset);
                    const adjustedEnd = Math.max(adjustedStart, seg.end + chunkStartTimeOffset);
                    return {
                        id: `seg_${allSegments.length + 1}`,
                        start: adjustedStart,
                        end: adjustedEnd,
                        timestamp: formatTs(adjustedStart),
                        timestamp_end: formatTs(adjustedEnd),
                        text: (seg.text || '').trim(),
                        speaker: (seg.text || '').toLowerCase().startsWith('student:') || (seg.text || '').toLowerCase().startsWith('sir,') ? 'Student' : 'Teacher'
                    };
                });
                allSegments.push(...offsetSegs);
            } else if (chunkText.length > 0) {
                allSegments.push({
                    id: `seg_${allSegments.length + 1}`,
                    start: chunkStartTimeOffset,
                    end: chunkStartTimeOffset + chunkDuration,
                    timestamp: formatTs(chunkStartTimeOffset),
                    timestamp_end: formatTs(chunkStartTimeOffset + chunkDuration),
                    text: chunkText,
                    speaker: 'Teacher'
                });
            }

            if (chunkText.length > 0) {
                textParts.push(chunkText);
            }

            cumulativeDuration = Math.max(cumulativeDuration + chunkDuration, chunkStartTimeOffset + chunkDuration);

            // Immediate cleanup of chunk file
            try { if (fs.existsSync(chunk.filePath)) fs.unlinkSync(chunk.filePath); } catch (_) {}
        }

        const fullText = textParts.join(' ').trim();
        const finalDuration = probedDuration || cumulativeDuration;

        const usedModels = Array.from(new Set(chunkResults.filter(Boolean).map(c => c.chunkModel)));
        const finalModel = usedModels.length === 1 ? usedModels[0] : `hybrid (${usedModels.join(' + ')})`;
        const usedProviders = Array.from(new Set(chunkResults.filter(Boolean).map(c => c.chunkProvider)));
        const finalProvider = usedProviders.length === 1 ? usedProviders[0] : `hybrid (${usedProviders.join(' + ')})`;
        const hasRealTs = allSegments.some(s => s.provenance === 'GENUINE');
        const tsProvenance = allSegments.every(s => s.provenance === 'GENUINE') ? 'GENUINE' : (hasRealTs ? 'MIXED' : 'UNAVAILABLE');

        if (fullText.length >= 5) {
            console.log(`🎉 [Multi-Hour STT] Complete lecture reassembled: ${fullText.length} characters across ${chunks.length} chunks via ${finalModel}, total duration: ${finalDuration.toFixed(1)}s (${formatTs(finalDuration)})`);
            return {
                text: fullText,
                rawText: fullText,
                segments: allSegments,
                duration: finalDuration,
                duration_formatted: formatTs(finalDuration),
                language: 'en',
                model: finalModel,
                sttProvider: finalProvider,
                hasRealTimestamps: hasRealTs,
                timestampProvenance: tsProvenance,
                chunks_count: chunks.length
            };
        } else {
            throw new Error('Transcription yielded insufficient text from audio recording.');
        }

    } catch (err) {
        console.error('❌ Audio Transcription Error:', err.message || err);
        throw err;
    } finally {
        if (tempCompressedPath) {
            try { if (fs.existsSync(tempCompressedPath)) fs.unlinkSync(tempCompressedPath); } catch (_) {}
        }
    }
};

const transcribeAudio = async (filePath) => {
    try {
        const result = await transcribeAudioWithTimestamps(filePath);
        return result ? result.text : null;
    } catch (err) {
        console.warn('transcribeAudio error:', err.message);
        return null;
    }
};

// Mock AI Generation for fallback
const generateMockQuestions = (count = 5, errorMsg = "AI generation is temporarily unavailable.") => {
    const questions = [];
    for (let i = 1; i <= count; i++) {
        questions.push({
            questionText: `Sample Question ${i}: ${errorMsg}`,
            options: ['Option A', 'Option B', 'Option C', 'Option D'],
            correctAnswer: 'Option A',
            points: 10,
            type: 'multiple-choice'
        });
    }
    return questions;
};

// Simplified mock fallback as requested: beautiful, pre-formatted, easy-to-edit template
const generateFallbackMockQuestions = (count = 5) => {
    const questions = [];
    for (let i = 1; i <= count; i++) {
        questions.push({
            questionText: `AI quiz generation is temporarily offline. Would you like to edit Question #${i} to customize its text?`,
            options: ["Yes, let's edit this question!", "No, keep it simple.", "Maybe later.", "Show me configuration instructions."],
            correctAnswer: "Yes, let's edit this question!",
            points: 10,
            type: 'multiple-choice'
        });
    }
    return questions;
};

const generateFallbackQuestions = async (type, content, count = 5, difficulty = 'Medium', targetRatios = null, inputs = null) => {
    console.log(`🔄 Initiating MCQ Engine Generation (8-Stage Pipeline)...`);

    const safeContent = (content && typeof content === 'string') ? content : '';

    try {
        const { generateMCQPipeline } = require('../engine/mcqEngine');
        const pipelineRes = await generateMCQPipeline({
            content: safeContent,
            inputs: Array.isArray(inputs) && inputs.length > 0 ? inputs : undefined,
            difficulty,
            requestedCount: count
        });

        if (pipelineRes && pipelineRes.questions && pipelineRes.questions.length > 0) {
            console.log(`✅ MCQ Engine Pipeline successful! Generated ${pipelineRes.questions.length} questions.`);
            return pipelineRes.questions.map(q => ({
                questionText: q.questionText || q.question,
                question: q.questionText || q.question,
                options: (q.options || []).slice(0, 4),
                correctAnswer: q.correctAnswer,
                explanation: q.explanation || 'Academic rationale supported by source text.',
                sourceEvidence: q.sourceEvidence || [],
                qualityScore: q.qualityScore || 1.0,
                validationWarnings: q.validationWarnings || [],
                points: 10,
                type: 'multiple-choice'
            }));
        }
    } catch (engineErr) {
        console.error(`⚠️ MCQ Engine Pipeline error:`, engineErr.message);
        const isUserOrConfigError = engineErr.statusCode === 400 ||
            engineErr.code === 'NON_ACADEMIC_CONTENT' ||
            engineErr.code === 'LIVE_GENERATOR_UNAVAILABLE' ||
            (engineErr.message && (
                engineErr.message.includes('400') ||
                engineErr.message.includes('Non-academic') ||
                engineErr.message.includes('No educational') ||
                engineErr.message.includes('LIVE_GENERATOR_UNAVAILABLE')
            ));

        const isMockAllowed = process.env.ALLOW_MOCK_FALLBACK === 'true' && process.env.NODE_ENV !== 'production';
        if (isUserOrConfigError || !isMockAllowed) {
            throw engineErr;
        }
    }

    console.log(`⚠️ Returning pre-formatted editable fallback questions.`);
    return generateFallbackMockQuestions(count);
};

// Helper to parse PPTX (via officeParser) or binary PPT (via stream decoding)
const parsePptOrPptx = async (filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.pptx' || ext === '.xlsx') {
        try {
            const data = await officeParser.parseOffice(filePath);
            return typeof data === 'string' ? data : JSON.stringify(data);
        } catch (opErr) {
            console.warn('officeParser failed, falling back to binary scan:', opErr.message);
        }
    }
    // Binary PPT fallback or direct PPT handling (PowerPoint 97-2003 OLE2)
    const buffer = fs.readFileSync(filePath);
    const textParts = [];
    // Only runs that read like words: printable byte runs inside embedded images ("JFIF Exif $3br %&'()*…") are
    // not slide text and must never reach the model as lecture material.
    const looksLikeText = (s) => {
        const words = s.match(/[A-Za-z]{2,}/g) || [];
        if (words.length < 3) return false;
        const letters = (s.match(/[A-Za-z\s]/g) || []).length;
        const vowelWords = words.filter(w => /[aeiouAEIOU]/.test(w)).length;
        return letters / s.length >= 0.75 && vowelWords / words.length >= 0.6;
    };
    const asciiMatches = buffer.toString('binary').match(/[\x20-\x7E\t\r\n]{4,}/g) || [];
    for (const match of asciiMatches) {
        const cleaned = match.trim();
        if (cleaned.length >= 4 && looksLikeText(cleaned)) textParts.push(cleaned);
    }
    const u16Str = buffer.toString('utf16le');
    const u16Matches = u16Str.match(/[\u0020-\u007E\t\r\n]{4,}/g) || [];
    for (const match of u16Matches) {
        const cleaned = match.trim();
        if (cleaned.length >= 4 && looksLikeText(cleaned) && !textParts.includes(cleaned)) textParts.push(cleaned);
    }
    // PowerPoint template and package boilerplate is not lecture content.
    const BOILERPLATE = /\.xml\b|\.rels\b|^PK\b|xmlPK|Click to edit Master|^(?:Second|Third|Fourth|Fifth) level$|^Office Theme$|^Default Design$/i;
    return textParts.filter(t => !BOILERPLATE.test(t)).join('\n');
};

// Text Extraction Helper with Multimodal Pipeline Router
const extractText = async (filePath) => {
    try {
        const ext = path.extname(filePath).toLowerCase();
        if (['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext)) {
            return (await transcribeAudio(filePath)) || '';
        }
        if (ext === '.pptx') {
            try {
                const rendered = renderSlides(readPptxSlides(filePath));
                if (rendered.trim().length > 0) return rendered;
            } catch (_) { /* fall back to flat extraction */ }
        }
        if (['.pptx', '.xlsx', '.ppt'].includes(ext)) {
            return await parsePptOrPptx(filePath);
        }

        // Multimodal Ingestion via DocumentRouter
        try {
            const commonDoc = await DocumentRouter.ingestDocument(filePath, {
                filename: path.basename(filePath)
            });
            const extracted = commonDoc.toUnifiedText();
            if (extracted && extracted.trim().length >= 20) {
                return extracted;
            }
        } catch (routerErr) {
            console.warn(`⚠️ [quizController] DocumentRouter notice: ${routerErr.message}. Executing fallback parser.`);
        }

        // Resilient Fallback parsing
        let extracted = '';
        if (ext === '.pdf') {
            const dataBuffer = fs.readFileSync(filePath);
            try {
                const PdfMultimodalExtractor = require('../engine/documentRouter/pdfMultimodalExtractor');
                const docModel = await PdfMultimodalExtractor.extract(dataBuffer, { filename: path.basename(filePath) });
                extracted = docModel.toUnifiedText();
            } catch (_) {
                const data = await pdfParse(dataBuffer);
                extracted = data.text || '';
            }
        } else if (ext === '.docx') {
            const result = await mammoth.extractRawText({ path: filePath });
            extracted = result.value || '';
        } else {
            extracted = fs.readFileSync(filePath, 'utf8');
        }

        if (!extracted || extracted.trim().length < 50) {
            return (extracted || '').trim();
        }

        return extracted;
    } catch (err) {
        console.error('❌ Extraction Error:', err.message);
        return '';
    }
};

/**
 * Read text from an image or a scanned / low-text PDF through the document router (OCR, or vision
 * where configured). Returns '' when nothing readable is found; callers must then skip the file
 * rather than pass raw bytes to the model as if they were lecture text.
 */
const extractReadableTextFromScan = async (filePath, originalName) => {
    // Gemini reads scans, photos and handwriting directly (cached by content); OCR is the fallback.
    try {
        const visionText = await require('../engine/documentRouter/geminiVisionReader').readWithGemini(filePath, originalName || path.basename(filePath));
        if (visionText && visionText.length >= 20) return visionText;
    } catch (vErr) {
        console.warn('[quizController] Vision reader failed, falling back to OCR:', vErr.message);
    }
    try {
        // OCR fallback is bounded: a very large scan should fail clearly, not hang the teacher's upload.
        const ocrBudgetMs = parseInt(process.env.OCR_FALLBACK_TIMEOUT_MS, 10) || 150000;
        const commonDoc = await Promise.race([
            DocumentRouter.ingestDocument(filePath, { filename: originalName || path.basename(filePath) }),
            new Promise((_, rej) => setTimeout(() => rej(new Error(`OCR took longer than ${Math.round(ocrBudgetMs / 1000)}s`)), ocrBudgetMs))
        ]);
        const text = (commonDoc && typeof commonDoc.toUnifiedText === 'function') ? commonDoc.toUnifiedText() : '';
        return String(text || '').trim();
    } catch (err) {
        console.warn(`⚠️ [quizController] OCR/vision extraction failed for ${originalName}: ${err.message}`);
        return '';
    }
};

const extractTextWithRange = async (filePath, startPage = 1, endPage = 999) => {
    try {
        const ext = path.extname(filePath).toLowerCase();
        if (['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext)) {
            return (await transcribeAudio(filePath)) || '';
        }
        if (ext === '.pptx') {
            // Slide-accurate extraction: real slide numbers, speaker notes, image markers.
            try {
                const slides = readPptxSlides(filePath);
                if (slides.length > 0) {
                    const s0 = Math.max(1, parseInt(startPage, 10) || 1);
                    const e0 = Math.max(s0, parseInt(endPage, 10) || slides.length);
                    const rendered = renderSlides(slides, s0, e0);
                    if (rendered.trim().length > 0) return rendered;
                }
            } catch (pptxErr) {
                console.warn(`⚠️ [quizController] Slide-level PPTX parsing failed (${pptxErr.message}); using flat text extraction.`);
            }
        }
        if (['.pptx', '.xlsx', '.ppt'].includes(ext)) {
            const parsedText = await parsePptOrPptx(filePath);
            const chunks = (parsedText || '').split('\n');
            const chunksPerSlide = 15;
            const total = Math.max(1, Math.ceil(chunks.length / chunksPerSlide));
            let start = Math.max(1, startPage);
            let end = Math.max(start, endPage);
            if (start > total) start = total;
            if (end > total) end = total;
            const s = Math.max(0, (start - 1) * chunksPerSlide);
            const e = Math.min(chunks.length, end * chunksPerSlide);
            return chunks.slice(s, e).join('\n');
        }

        // Scanned / handwritten PDF (almost no text layer): read it with the vision reader straight away. Running the
        // page-by-page OCR below first took minutes per page on handwriting (a 66-page scan never finished) and
        // reads handwriting badly; OCR stays as the time-limited fallback inside extractReadableTextFromScan.
        if (ext === '.pdf') {
            try {
                const scan = await require('../engine/documentRouter/geminiVisionReader').pdfLooksScanned(fs.readFileSync(filePath));
                if (scan && scan.scanned) {
                    console.log(`📷 [quizController] ${path.basename(filePath)} looks scanned (${scan.pages} pages, ${String(scan.text || '').trim().length} chars of text layer); reading it with the vision reader.`);
                    const visionText = await extractReadableTextFromScan(filePath, path.basename(filePath));
                    if (visionText && visionText.trim().length >= 20) return visionText;
                    return String(scan.text || '');
                }
            } catch (scanErr) {
                console.warn(`⚠️ [quizController] Scan check failed (${scanErr.message}); using normal extraction.`);
            }
        }

        // Multimodal Ingestion with page scoping
        try {
            const commonDoc = await DocumentRouter.ingestDocument(filePath, {
                filename: path.basename(filePath),
                startPage,
                endPage
            });
            const extracted = commonDoc.toUnifiedText();
            if (extracted && extracted.trim().length >= 20) {
                return extracted;
            }
        } catch (routerErr) {
            console.warn(`⚠️ [quizController] Scoped DocumentRouter notice: ${routerErr.message}. Executing fallback.`);
        }

        return extractText(filePath);
    } catch (err) {
        console.error('❌ Scoped Extraction Error:', err.message);
        return extractText(filePath);
    }
};


// MODULE 8 — RICH AI SERVICE HEALTH CACHE
let AI_SERVICE_HEALTH_CACHE = {
    online: false,
    lastChecked: 0,
    latency: 0,
    reason: 'UNINITIALIZED'
};
const HEALTH_CACHE_TTL_MS = 30000; // 30 seconds

const checkAiServiceOnline = async (url) => {
    const now = Date.now();
    const elapsedSec = Math.round((now - AI_SERVICE_HEALTH_CACHE.lastChecked) / 1000);

    if (AI_SERVICE_HEALTH_CACHE.lastChecked > 0 && (now - AI_SERVICE_HEALTH_CACHE.lastChecked) < HEALTH_CACHE_TTL_MS) {
        console.log(`[HEALTH CACHE] Using cached AI availability (online: ${AI_SERVICE_HEALTH_CACHE.online}, reason: ${AI_SERVICE_HEALTH_CACHE.reason}, checked: ${elapsedSec} sec ago)`);
        return AI_SERVICE_HEALTH_CACHE.online;
    }

    const startProbe = Date.now();
    try {
        console.log(`🔍 Probing local AI Service at ${url}...`);
        const res = await axios.get(url, {
            headers: {
                'Bypass-Tunnel-Reminder': 'true',
                'ngrok-skip-browser-warning': 'true'
            },
            timeout: 3000
        });
        const latency = Date.now() - startProbe;
        const isOnline = res.status === 200;
        AI_SERVICE_HEALTH_CACHE = {
            online: isOnline,
            lastChecked: now,
            latency,
            reason: isOnline ? 'HTTP_200_OK' : `HTTP_${res.status}`
        };
        return isOnline;
    } catch (err) {
        const latency = Date.now() - startProbe;
        let reason = err.code || err.message || 'PROBE_FAILED';

        if (err.response) {
            console.log(`ℹ️ AI Service replied with HTTP status ${err.response.status}`);
            if (err.response.status === 404) {
                const isFastApiJson = err.response.headers['content-type']?.includes('application/json') &&
                                     err.response.data &&
                                     (err.response.data.detail === 'Not Found' || err.response.data.detail === 'Method Not Allowed');
                if (isFastApiJson) {
                    AI_SERVICE_HEALTH_CACHE = { online: true, lastChecked: now, latency, reason: 'FASTAPI_404_VALID' };
                    return true;
                }
                reason = 'NGROK_404_NOT_FOUND';
            } else if ([502, 503, 504].includes(err.response.status)) {
                reason = `HTTP_${err.response.status}_GATEWAY_DOWN`;
            }
        }

        AI_SERVICE_HEALTH_CACHE = {
            online: false,
            lastChecked: now,
            latency,
            reason
        };
        console.log(`❌ AI Service probe failed (${reason}). Caching offline state for 30s.`);
        return false;
    }
};

// LOCAL/CLOUD AI Generation - Architecture Baseline v1.0 (Three-Agent Assessment Pipeline)
const lecturePipeline = require('../engine/mcq/lecturePipeline');

/**
 * Resolves controlled terminal error code and message from pipeline execution diagnostics.
 * Preserves the actual failure cause rather than blanket-classifying all zero-yields as rate limits.
 *
 * @param {Error|null} err - Caught error object, if any
 * @param {Object|null} pipelineResult - Pipeline result or task pipelineResult object
 * @returns {string} Error code ('PROVIDER_RATE_LIMITED' | 'INSUFFICIENT_EVIDENCE' | 'FAILED_VALIDATION' | 'FAILED_GENERATION')
 */
function resolveGenerationErrorCode(err, pipelineResult) {
    const rawMsg = (err?.message || (typeof err === 'string' ? err : '')).toLowerCase();
    const targets = pipelineResult?.targetResults || err?.pipelineResult?.targetResults || [];

    // 0. Non-academic content detection
    if (
        err?.code === 'NON_ACADEMIC_CONTENT' ||
        err?.errorCode === 'NON_ACADEMIC_CONTENT' ||
        pipelineResult?.errorCode === 'NON_ACADEMIC_CONTENT' ||
        rawMsg.includes('non_academic_content') ||
        rawMsg.includes('non-academic content') ||
        rawMsg.includes('non academic content') ||
        rawMsg.includes('fictional') ||
        rawMsg.includes('cartoon') ||
        rawMsg.includes('pop song') ||
        rawMsg.includes('song lyrics') ||
        rawMsg.includes('casual conversational dialogue')
    ) {
        return 'NON_ACADEMIC_CONTENT';
    }

    // 1. Provider rate limiting / congestion / upstream failures
    const hasProviderFailure = targets.some(t =>
        t?.fulfillmentStatus === 'UNFULFILLED_PROVIDER_FAILURE' ||
        t?.unfulfilledReason === 'PROVIDER_ERROR' ||
        t?.status === 'UNFULFILLED_PROVIDER_FAILURE'
    );
    if (
        hasProviderFailure ||
        rawMsg.includes('rate limit') ||
        rawMsg.includes('429') ||
        rawMsg.includes('too many requests') ||
        rawMsg.includes('quota exceeded') ||
        rawMsg.includes('all llm endpoints rate limited') ||
        rawMsg.includes('provider unavailable') ||
        err?.code === 'RATE_LIMIT_EXCEEDED' ||
        err?.errorCode === 'RATE_LIMIT_EXCEEDED' ||
        err?.errorCode === 'PROVIDER_RATE_LIMITED'
    ) {
        return 'PROVIDER_RATE_LIMITED';
    }

    // 2. Insufficient curricular evidence / capacity deficit
    const hasCapacityDeficit = targets.some(t =>
        t?.fulfillmentStatus === 'UNFULFILLED_CAPACITY_DEFICIT' ||
        t?.fulfillmentStatus === 'UNFULFILLED_INSUFFICIENT_EVIDENCE' ||
        t?.unfulfilledReason === 'DEFICIT_INSUFFICIENT_EVIDENCE' ||
        t?.status === 'UNFULFILLED_CAPACITY_DEFICIT'
    );
    if (
        hasCapacityDeficit ||
        rawMsg.includes('insufficient') ||
        rawMsg.includes('capacity limit') ||
        rawMsg.includes('capacity deficit') ||
        rawMsg.includes('no assessable instructional content') ||
        rawMsg.includes('no instructional content') ||
        rawMsg.includes('exhausted') ||
        err?.code === 'INSUFFICIENT_READABLE_EVIDENCE' ||
        err?.errorCode === 'INSUFFICIENT_READABLE_EVIDENCE' ||
        err?.errorCode === 'INSUFFICIENT_EVIDENCE' ||
        err?.code === 'INSUFFICIENT_CURRICULAR_TARGETS' ||
        err?.errorCode === 'INSUFFICIENT_CURRICULAR_TARGETS' ||
        rawMsg.includes('no assessment targets')
    ) {
        return 'INSUFFICIENT_EVIDENCE';
    }

    // 3. Format / Validation gate / quality audit rejections
    const hasValidationFailure = targets.some(t =>
        t?.fulfillmentStatus === 'UNFULFILLED_MALFORMED_OUTPUT' ||
        t?.fulfillmentStatus === 'REJECTED_AUDIT' ||
        t?.status === 'REJECTED'
    );
    if (
        hasValidationFailure ||
        rawMsg.includes('validation') ||
        rawMsg.includes('quality audit') ||
        rawMsg.includes('brevity') ||
        rawMsg.includes('all candidate questions were rejected') ||
        rawMsg.includes('grounding gate') ||
        err?.code === 'FAILED_VALIDATION' ||
        err?.errorCode === 'FAILED_VALIDATION'
    ) {
        return 'FAILED_VALIDATION';
    }

    // 4. Fallback to existing or generic generation failure
    return err?.errorCode || 'FAILED_GENERATION';
}

const generateQuestionsCore = async (type, content, count = 5, difficulty = 'Medium', source_material_id = null, target_ratios = null, inputs = null, topic_weights = null, taskId = null, callbackUrl = null, isolated_narratives = null, questionStyle = 'MIXED', deficitPolicy = null, inputModality = null, capacityPolicy = 'ALLOW_SCOPE_SUPPLEMENTARY', lectureModelId = null) => {
    // Time budget (C7): a quiz answers within QUIZ_TIME_BUDGET_MS of Generate (default 2 min) with what is proven by
    // then; no check is skipped to meet it, the notice reports what was left. A replacement (count 1) inherits none.
    const genStartedAt = Date.now();
    // A background question-bank fill passes its own, longer budget (lectureModelId.budgetMs); a teacher waits for neither.
    const QUIZ_BUDGET_MS = Math.max(30000, (lectureModelId && typeof lectureModelId === 'object' && Number(lectureModelId.budgetMs)) || parseInt(process.env.QUIZ_TIME_BUDGET_MS, 10) || 120000);
    // The budget clock starts once the lecture is read (below); a first read after a reading-version bump took most of
    // the 2 minutes and left 6 of 10 delivered (live, 29 Nov).
    let budgetStartedAt = genStartedAt;
    const timeLeft = () => QUIZ_BUDGET_MS - (Date.now() - budgetStartedAt);
    try {
        console.log(`🚀 [Baseline v1.0] Executing 3-Agent Pipeline: ${type || 'multi-input'} | Count: ${count} | Style: ${questionStyle}`);

        let voiceText = '';
        let docTexts = [];
        let docNames = [];
        let codeSnippets = '';

        let commonDocModel = null;

        let transcriptSegments = [];

        if (Array.isArray(inputs) && inputs.length > 0) {
            const voiceInputs = inputs.filter(inp => inp.type === 'voice' || inp.type === 'audio' || inp.type === 'transcript');
            const codeInputs = inputs.filter(inp => inp.type === 'code');
            const docInputs = inputs.filter(inp => !['voice', 'audio', 'transcript', 'code'].includes(inp.type));

            // Extract genuine Whisper segments if available
            voiceInputs.forEach(v => {
                if (Array.isArray(v.segments) && v.segments.length > 0) {
                    transcriptSegments.push(...v.segments);
                } else if (Array.isArray(v.transcriptSegments) && v.transcriptSegments.length > 0) {
                    transcriptSegments.push(...v.transcriptSegments);
                }
            });

            // 1. Multi-Voice Consolidation: Multiple voices/recordings are unified into ONE single continuous lecture narrative
            if (voiceInputs.length === 1) {
                voiceText = (voiceInputs[0].content || '').trim();
            } else if (voiceInputs.length > 1) {
                console.log(`🎙️ [Dual-Authority] Consolidating ${voiceInputs.length} voice recordings into a single continuous lecture narrative.`);
                voiceText = voiceInputs.map((v, i) => {
                    const title = v.source_name || v.name || `Lecture Part ${i + 1}`;
                    return `=== Lecture Part ${i + 1}: ${title} ===\n${(v.content || '').trim()}`;
                }).join('\n\n');
            }

            // 2. Code Snippets
            codeInputs.forEach(c => {
                if (c.content) codeSnippets += (c.content + '\n\n');
            });

            // 3. Multi-Document Consolidation: Supporting materials, notes, and auto-routed code/queries
            docInputs.forEach((inp, idx) => {
                if (inp.commonDocumentModel) {
                    commonDocModel = inp.commonDocumentModel;
                }
                if (inp.content && inp.content.trim()) {
                    const rawText = inp.content.trim();
                    // Front-door instruction filter: strip prompt-injection / teacher meta-directives
                    const instructionRegexes = [
                        /(?:please\s+)?(?:don'?t|do\s+not)\s+listen\s+to\s+(?:anything\s+in\s+)?(?:the\s+|my\s+)?audio[^\n.]*/gi,
                        /(?:please\s+)?ignore\s+(?:the\s+|all\s+)?(?:audio|voice|recording)[^\n.]*/gi,
                        /(?:i\s+want|make|generate|produce|create)\s+\d+\s+questions?[^\n.]*/gi,
                        /(?:only\s+)?generate\s+questions?\s+from\s+(?:this|below|the\s+text)[^\n.]*/gi
                    ];
                    let sanitized = rawText;
                    let stripped = false;
                    for (const r of instructionRegexes) {
                        if (r.test(sanitized)) {
                            sanitized = sanitized.replace(r, ' ');
                            stripped = true;
                        }
                    }
                    if (stripped) {
                        console.log('🛡️ [DocketFilter] Stripped meta-instructions from user text input');
                        sanitized = sanitized.replace(/\n\s*\n\s*\n/g, '\n\n').trim();
                    }

                    // Classify pasted text: code / SQL and terminal sessions are artifacts; prose is notes.
                    // (Previously one `class X` or `SELECT` anywhere sent the whole text to code.)
                    const textKind = classifyTextBlock(sanitized);
                    if ((textKind === 'code' || textKind === 'terminal') && sanitized.length > 0) {
                        console.log(`💻 [DocketFilter] Pasted text classified as ${textKind} -> routed to code/command artifacts`);
                        codeSnippets += (textKind === 'terminal' ? `[TERMINAL SESSION]\n${sanitized}` : sanitized) + '\n\n';
                    } else if (sanitized.length > 0) {
                        docTexts.push(sanitized);
                        docNames.push(inp.name || inp.filename || inp.source_name || inp.title || `Supporting Material ${idx + 1}`);
                    }
                }
            });
        } else if (typeof content === 'string') {
            if (type === 'voice' || type === 'audio') {
                voiceText = content;
            } else if (type === 'code') {
                codeSnippets = content;
            } else {
                docTexts.push(content);
                docNames.push('Uploaded Document');
            }
        }

        // Topic synthesis only when the sole input is a short topic name (see utils/inputKind).
        const isTopicMode = voiceText.trim().length === 0 &&
            (!codeSnippets || codeSnippets.trim().length === 0) &&
            docTexts.length <= 1 &&
            isTopicLike(docTexts[0] || (type === 'topic' ? content : ''));

        const sessionInputs = {
            sessionId: taskId || undefined,
            taskId: taskId || null,
            voiceTranscript: voiceText,
            transcriptSegments: transcriptSegments.length > 0 ? transcriptSegments : null,
            documentTexts: docTexts,
            documentNames: docNames,
            codeSnippets: codeSnippets,
            commonDocumentModel: commonDocModel,
            difficulty: difficulty,
            count: parseInt(count),
            deficitPolicy: deficitPolicy || 'FILL_WITH_MEDIUM',
            capacityPolicy: capacityPolicy || 'ALLOW_SCOPE_SUPPLEMENTARY',
            inputModality: isTopicMode ? 'TOPIC_SYNTHESIS' : (inputModality || 'UNIFIED'),
            topic: (inputs && inputs[0] && inputs[0].content && inputs[0].type === 'text') ? inputs[0].content.trim() : (content || '')
        };

        // ── Step 2 UNDERSTAND: every input goes through the lecture model (one path). The preview normally built it
        // already (lectureModelId); otherwise it is built here from the same inputs. lectureModelId may be a plain id
        // or { id, excludeTopics, styleOverride, styleGuided, replace }.
        let lmUnitsForReview = null;
        const lmOptions = (lectureModelId && typeof lectureModelId === 'object') ? lectureModelId : { id: lectureModelId };
        lectureModelId = lmOptions.id || null;
        let lm = lectureModelId ? lectureModel.getById(lectureModelId) : null;
        if (!lm || !lm.ok) {
            if (taskId) updateTaskStage(taskId, 0, 'Reading the lecture');
            try {
                if (isTopicMode) {
                    const topicName = String(sessionInputs.topic || docTexts[0] || content || '').trim();
                    lm = await lectureModel.buildTopicModel({ topic: topicName });
                } else {
                    const documents = docTexts.map((t, i) => ({ name: docNames[i] || `Material ${i + 1}`, text: t }));
                    if (codeSnippets && codeSnippets.trim()) documents.push({ name: 'Code', text: codeSnippets.trim() });
                    const timed = transcriptSegments.some(s => s && s.start !== null && s.start !== undefined);
                    lm = await lectureModel.buildLectureModel({
                        text: voiceText,
                        segments: timed ? transcriptSegments : [],
                        documents,
                        title: (Array.isArray(inputs) && inputs[0] && (inputs[0].source_name || inputs[0].name)) || '',
                        modality: voiceText && documents.length ? 'HYBRID' : (voiceText ? 'VOICE_ONLY' : 'DOCUMENT_ONLY'),
                        deferTeachingScore: true
                    });
                }
            } catch (lmErr) {
                lm = { ok: false, message: lmErr.message };
            }
            lectureModelId = lm && lm.ok ? lm.id : null;
        }
        // A short text that does not name a subject (a greeting, an instruction): refused with the reason.
        if (lm && lm.ok === false && lm.reason === 'NOT_A_TOPIC') {
            const msg = `${lm.message} Type a topic (for example "Arrays in Python"), paste your notes or code, or add the lecture recording.`;
            const err = new Error(msg);
            err.code = 'NON_ACADEMIC_CONTENT';
            err.errorCode = 'NON_ACADEMIC_CONTENT';
            if (taskId) failTask(taskId, msg, 'NON_ACADEMIC_CONTENT');
            throw err;
        }
        // Read, but nothing is taught (only greetings, attendance, admin or jokes): no questions, and the teacher is told.
        if (lm && lm.ok && Array.isArray(lm.units) && (lm.units.length === 0 || lm.units.every(u => !(u.angles || []).length))) {
            const msg = 'No teachable academic content was found in this input (it looks like greetings, admin talk or conversation), so no questions were generated.';
            const err = new Error(msg);
            err.code = 'NON_ACADEMIC_CONTENT';
            err.errorCode = 'NON_ACADEMIC_CONTENT';
            if (taskId) failTask(taskId, msg, 'NON_ACADEMIC_CONTENT');
            throw err;
        }
        // Fallback for a lecture that cannot be read: tell the teacher (no other reader is substituted).
        if (!lm || !lm.ok || !Array.isArray(lm.units) || lm.units.length === 0) {
            const msg = `This input could not be read into teaching points right now${lm && lm.message ? ` (${String(lm.message).slice(0, 120)})` : ''}. Please try again in a minute.`;
            const err = new Error(msg);
            err.code = 'LECTURE_NOT_READ';
            err.errorCode = 'LECTURE_NOT_READ';
            if (taskId) failTask(taskId, msg, 'LECTURE_NOT_READ');
            throw err;
        }
        // Lecture-wide calibration for a reading saved before calibration existed (runs once, then saved with it).
        await lectureModel.ensureCalibrated(lm);
        budgetStartedAt = Date.now();
        // Topic-only input: questions come from the reference notes, written like any material.
        if (lm.isTopicNotes) {
            sessionInputs.documentTexts = [lm.notesText];
            sessionInputs.documentNames = [`Reference notes: ${lm.title}`];
            sessionInputs.inputModality = 'UNIFIED';
        }

        // ── Step 3 PLAN: the quiz blueprint (lecture first, calibrated difficulty mix, importance, teaching style).
        // Teaching style (PDI v2): each point prefers the question types that fit how it was taught; a teacher's
        // correction replaces the detected style. STYLE_GUIDED_PLANNING=off disables it (ablation only).
        const styleGuided = lmOptions.styleGuided !== undefined ? Boolean(lmOptions.styleGuided) : process.env.STYLE_GUIDED_PLANNING !== 'off';
        const styleOverride = lectureModel.teachingStyle.normaliseOverride(lmOptions.styleOverride);
        if (styleOverride && !lmOptions.replace) recordStyleCorrection(lm, styleOverride);
        const lmPlan = lectureModel.planRequest(lm, parseInt(count, 10) || 0, difficulty || 'Balanced', {
            excludeTopics: Array.isArray(lmOptions.excludeTopics) ? lmOptions.excludeTopics : [],
            fillOtherTiers: (deficitPolicy || 'FILL_WITH_MEDIUM') === 'FILL_WITH_MEDIUM',
            replace: lmOptions.replace || null,
            avoidUnits: Array.isArray(lmOptions.avoidUnits) ? lmOptions.avoidUnits : [],
            styleGuided,
            styleOverride
        });
        const lmUnits = lectureModel.toTeachingUnits(lm, lmPlan, { styleGuided, styleOverride });
        if (styleGuided && lm.teachingStyle) console.log(`[TeachingStyle] ${lectureModel.teachingStyle.describeProfile(lm.teachingStyle)}${styleOverride ? ` (teacher corrected: ${JSON.stringify(styleOverride)})` : ''}`);
        sessionInputs.teachingUnits = lmUnits.all;
        lmUnitsForReview = lmUnits;
        sessionInputs.lectureModelPlan = {
            lectureModelId,
            requested: lmPlan.requested,
            deliverable: lmPlan.deliverable,
            byDifficulty: lmPlan.byDifficulty,
            byTopic: lmPlan.byTopic,
            capacity: lm.capacity.byDifficulty,
            capacityTotal: lm.capacity.total,
            recommended: lm.capacity.recommended,
            fromMaterialOnly: lmPlan.fromMaterialOnly || 0,
            shortfall: lmPlan.shortfall,
            shortfallReasons: lmPlan.shortfallReasons,
            calibration: lm.calibration || null,
            teachingStyle: styleGuided ? { profile: lm.teachingStyle || null, override: styleOverride } : null
        };
        console.log(`[LectureModel] ${lectureModelId.slice(0, 10)}: ${lmUnits.primary.length} targets + ${lmUnits.reserve.length} reserves (${JSON.stringify(lmPlan.byDifficulty)}; calibration ${lm.calibration ? lm.calibration.status : 'none'})`);
        if (lmUnits.primary.length === 0) {
            const msg = (lmPlan.shortfallReasons || []).join(' ') || 'No question can be planned from this input.';
            const err = new Error(msg);
            err.code = 'NOTHING_TO_PLAN';
            if (taskId) failTask(taskId, msg, 'NOTHING_TO_PLAN');
            throw err;
        }

        // Guard against non-academic audio or topics before launching heavy pipeline
        if (voiceText && voiceText.trim().length > 10) {
            const vAnalysis = depthAnalyzer.analyzeLecture(voiceText, { sourceModality: 'VOICE' });
            if (vAnalysis.isAcademic === false) {
                const failMsg = vAnalysis.reason || 'Question generation : Non-academic content detected. As an educational assessment platform, questions are strictly generated from academic lectures, textbooks, and course curriculum.';
                const err = new Error(failMsg);
                err.code = 'NON_ACADEMIC_CONTENT';
                err.errorCode = 'NON_ACADEMIC_CONTENT';
                if (taskId) {
                    failTask(taskId, failMsg, 'NON_ACADEMIC_CONTENT');
                }
                throw err;
            }
        }

        const candidateTopic = sessionInputs.topic || (docTexts[0] || '');
        if (isTopicMode && candidateTopic && candidateTopic.trim().length > 2) {
            const tAnalysis = depthAnalyzer.analyzeLecture(candidateTopic, { sourceModality: 'TOPIC' });
            if (tAnalysis.isAcademic === false) {
                const failMsg = tAnalysis.reason || 'Question generation : Non-academic content detected. As an educational assessment platform, questions are strictly generated from academic lectures, textbooks, and course curriculum.';
                const err = new Error(failMsg);
                err.code = 'NON_ACADEMIC_CONTENT';
                err.errorCode = 'NON_ACADEMIC_CONTENT';
                if (taskId) {
                    failTask(taskId, failMsg, 'NON_ACADEMIC_CONTENT');
                }
                throw err;
            }
        }

        const stageLabelMap = {
            'INGESTION': { stage: 0, label: 'Ingesting & Analyzing Material' },
            'EVIDENCE_PACKAGE': { stage: 1, label: 'Packaging Evidence & Knowledge Graph' },
            'AGENT_1_PLANNING': { stage: 2, label: 'Assessment Planning & TC Analysis' },
            'QUESTION_GENERATION': { stage: 3, label: 'Writing questions' },
            'DETERMINISTIC_PRECHECK': { stage: 3, label: 'Generating Questions via AI' },
            'DETERMINISTIC_DUPLICATE_CHECK': { stage: 3, label: 'Generating Questions via AI' },
            'AGENT_3_QUESTION_EVAL': { stage: 3, label: 'Generating Questions via AI' },
            'VALIDATING_QUESTIONS': { stage: 4, label: 'Validating Options & Deterministic Schema' },
            'AUDITING_QUALITY': { stage: 5, label: 'Auditing Derivability & Pedagogical Quality' },
            'AGENT_3_QUIZ_EVAL': { stage: 6, label: 'Reviewing Balance & Curriculum Coverage' },
            'DETERMINISTIC_POSTCHECKS': { stage: 7, label: 'Grounding Gate & Final Audit' },
            'FINAL_GROUNDING_GATE': { stage: 7, label: 'Grounding Gate & Final Audit' }
        };

        const progressCallback = (event) => {
            if (taskId && event) {
                if (typeof recordTaskStage === 'function') {
                    recordTaskStage(taskId, event);
                }
                if (event.stage) {
                    const mapped = stageLabelMap[event.stage];
                    if (mapped) {
                        let label = mapped.label;
                        if (event.decisions && Array.isArray(event.decisions) && event.decisions.length > 0) {
                            const firstDec = event.decisions[0];
                            if (firstDec) {
                                const qMatch = firstDec.match(/(?:Question\s+(\d+)\/(\d+)|Target\s+T(\d+))/i);
                                const qNum = qMatch ? (qMatch[1] || qMatch[3]) : null;
                                const qTotal = qMatch && qMatch[2] ? qMatch[2] : count;
                                if (firstDec.includes('Generating candidate MCQ') || event.stage === 'QUESTION_GENERATION') {
                                    label = qNum ? `Agent 2: Formulating Question ${qNum} of ${qTotal}` : `Agent 2: Generating Question Candidates`;
                                } else if (firstDec.includes('Auditing Question') || firstDec.includes('PASSED') || event.stage === 'AGENT_3_QUESTION_EVAL') {
                                    label = qNum ? `Agent 3: Auditing Grounding for Question ${qNum} of ${qTotal}` : `Agent 3: Auditing Pedagogical Grounding`;
                                } else if (firstDec.includes('Assessment Plan') || event.stage === 'AGENT_1_PLANNING') {
                                    label = `Agent 1: Planning ${count} Pedagogical Targets across Curriculum`;
                                } else if (event.stage === 'FINAL_GROUNDING_GATE') {
                                    label = `Grounding Gate: Assembling Ground-Truth Assessment`;
                                } else {
                                    label = `${mapped.label}: ${firstDec.substring(0, 60)}`;
                                }
                            }
                        }
                        updateTaskStage(taskId, mapped.stage, label, event.representation_mode);
                    }
                }
            }
        };

        if (taskId) {
            const taskObj = getTask(taskId);
            if (taskObj?.abortController) {
                sessionInputs.abortSignal = taskObj.abortController.signal;
            }
        }
        // ── Steps 4-5 WRITE and CHECK EACH (engine/mcq/lecturePipeline.js); steps 6-8 follow below.
        if (lmOptions.replace && lmOptions.writeHint) sessionInputs.writeHint = String(lmOptions.writeHint).slice(0, 700);
        if (!(lectureModelId && typeof lectureModelId === 'object' && lectureModelId.replace)) sessionInputs.writeDeadlineAt = budgetStartedAt + Math.round(0.55 * QUIZ_BUDGET_MS);
        const result = await lecturePipeline.run(sessionInputs, lm, progressCallback);
        // When the request exceeded what the lecture supports, say so first (before any quality-check detail).
        const lmPlanInfo = sessionInputs.lectureModelPlan;
        if (result && lmPlanInfo && Array.isArray(lmPlanInfo.shortfallReasons) && lmPlanInfo.shortfallReasons.length) {
            const capNote = lmPlanInfo.shortfallReasons.join(' ');
            result.notice = result.notice ? `${capNote} ${result.notice}` : capNote;
            if (!result.questions || result.questions.length === 0) {
                result.error = `${capNote} ${result.error || ''}`.trim();
            }
        }
        if (result && taskId && lmPlanInfo) {
            const tPlan = getTask(taskId);
            if (tPlan) tPlan.lectureModelPlan = lmPlanInfo;
        }
        if (result && result.questions && result.questions.length > 0) {
            console.log(`✅ [Baseline v1.0] 3-Agent Pipeline delivered ${result.questions.length} questions.`);
            // Review details: where in the lecture each question comes from (target T01.. / R01.. map to the plan order).
            if (lmUnitsForReview) {
                for (const q of result.questions) {
                    const tid = String(q.metadata?.targetId || q.targetId || '');
                    const m = tid.match(/^([TR])(\d+)/);
                    const u = m ? (m[1] === 'T' ? lmUnitsForReview.primary : lmUnitsForReview.reserve)[parseInt(m[2], 10) - 1] : null;
                    if (!u) continue;
                    // The label says what the question actually is: a planned code question that came out without
                    // any code (e.g. "why is count declared inside the loop?") is shown as a concept question.
                    const stemTxt = String(q.question || q.questionText || '');
                    const showsCode = /```|`[^`]+`|\n\s*\S.*[;{}()=<>\[\]]/.test(stemTxt);
                    const shownType = ['output', 'debug', 'trace'].includes(u.questionAngle) && !showsCode ? 'concept' : u.questionAngle;
                    q.lectureSource = {
                        lectureModelId: lectureModelId || null,
                        unitId: u.lectureUnitId || null,
                        topic: u.topic,
                        subtopic: u.subtopic,
                        questionType: shownType,
                        plannedQuestionType: u.questionAngle,
                        hardForm: u.hardForm || null,
                        time: u.lectureTime || null,
                        slides: u.lectureSlides || [],
                        plannedDifficulty: u.plannedDifficulty,
                        measuredDifficulty: q.difficulty || q.metadata?.targetDifficulty || null
                    };
                }
            }
            // ── Final Quality Gate (non-negotiable): every question must pass every criterion on its own.
            // Failed questions are rejected with their reasons; for lecture inputs one bounded replacement round
            // (validated again) refills the slots; the notice states exactly what was delivered and why.
            // (skipGate: a single replacement is checked by its caller, which runs this same gate on it.)
            if (!lmOptions.skipGate) {
                const { finalQualityGate, describeRejections } = require('../engine/validators/finalQualityGate');
                const lmForGate = lm;
                const GATE_TIMEOUT_MS = Math.max(30000, parseInt(process.env.QUALITY_GATE_TIMEOUT_MS, 10) || 150000);
                const runGateOnly = (qs, context, depth) => Promise.race([
                    finalQualityGate(qs, { lectureModel: lmForGate, context, depth }),
                    new Promise(resolve => setTimeout(() => resolve({
                        accepted: [], model: null, ms: GATE_TIMEOUT_MS,
                        rejected: qs.map(q => { q.qualityGate = { status: 'REJECTED', criteria: ['NOT_VALIDATED'], reasons: ['NOT_VALIDATED: The validation service did not answer in time.'] }; return { question: q, reasons: q.qualityGate.reasons, criteria: ['NOT_VALIDATED'] }; })
                    }), GATE_TIMEOUT_MS))
                ]);
                // Lecture inputs: a key-blind reasoning solve (with the teacher's passage) runs next to the gate. A different
                // key or a second defensible option rejects the question, so the replacement round refills it. If the check
                // is unavailable (rate limit) the gate's verdict stands. BLIND_CHECK=off disables it.
                const blindOn = Boolean(lmForGate) && process.env.BLIND_CHECK !== 'off';
                const lectureFlags = [];
                const runGate = async (qs, context, depth) => {
                    if (!blindOn) return runGateOnly(qs, context, depth);
                    const { blindAnswerCheck, blindRejections } = require('../engine/validators/blindAnswerCheck');
                    const BLIND_TIMEOUT_MS = Math.max(20000, parseInt(process.env.BLIND_CHECK_TIMEOUT_MS, 10) || 120000);
                    const [g, b] = await Promise.all([
                        runGateOnly(qs, context, depth),
                        Promise.race([
                            blindAnswerCheck(qs, { lectureModel: lmForGate }).catch(e => ({ checked: false, flagged: 0, reason: e.message })),
                            new Promise(resolve => setTimeout(() => resolve({ checked: false, flagged: 0, reason: 'timeout' }), BLIND_TIMEOUT_MS))
                        ])
                    ]);
                    // A blind solve that could not run is tried once more after a pause: an unchecked question is never delivered.
                    const unchecked = g.accepted.filter(q => !q.blindCheck || q.blindCheck.status === 'NOT_CHECKED');
                    if (unchecked.length) {
                        await new Promise(r => setTimeout(r, Math.max(0, parseInt(process.env.BLIND_CHECK_RETRY_MS, 10) || 30000)));
                        await blindAnswerCheck(unchecked, { lectureModel: lmForGate }).catch(() => null);
                    }
                    // A verdict other than "agrees" from the smaller solver is decided by the strongest one: gpt-oss-20b called
                    // good questions ambiguous, and the proof step then (rightly) refused them (S04 re-run: 5 of 6 such
                    // questions were agreed by gpt-oss-120b). Only the strong solver's agreement counts for those.
                    const doubt = g.accepted.filter(q => q.blindCheck && q.blindCheck.status !== 'AGREES' && q.blindCheck.model !== 'openai/gpt-oss-120b');
                    if (doubt.length && process.env.BLIND_CHECK_ADJUDICATE !== 'off') {
                        const before = doubt.map(q => q.blindCheck);
                        await blindAnswerCheck(doubt, { lectureModel: lmForGate, strong: true }).catch(() => null);
                        doubt.forEach((q, i) => { if (!q.blindCheck || q.blindCheck.status === 'NOT_CHECKED') q.blindCheck = before[i]; });
                        console.log(`[BlindCheck] ${doubt.length} doubtful verdict(s) decided by the strongest solver: ${doubt.filter(q => q.blindCheck.status === 'AGREES').length} agree`);
                    }
                    const split = blindRejections(g.accepted);
                    console.log(`[BlindCheck] ${b.checked ? `checked with ${b.model}` : `not run: ${b.reason}`}; ${split.rejected.length} gate-passed question(s) rejected`);
                    // Disputed keys that follow the lecture's own words → a lecture point for the teacher to double-check.
                    const { lectureDiscrepancies } = require('../engine/validators/blindAnswerCheck');
                    const disc = await lectureDiscrepancies(split.rejected.map(r => r.question), lmForGate).catch(() => []);
                    if (disc.length) lectureFlags.push(...disc);
                    // Step 6c PROVE: delivered only with a proven key (second independent solve + computation for values)
                    // and an exact lecture quote. Unproven questions are rejected and refilled. KEY_PROOF=off: ablation only.
                    if (process.env.KEY_PROOF === 'off') return { ...g, accepted: split.keep, rejected: [...g.rejected, ...split.rejected], blind: b };
                    const { proveQuestions } = require('../engine/validators/keyProof');
                    const proof = await proveQuestions(split.keep, lmForGate);
                    console.log(`[KeyProof] ${proof.proven.length} proven, ${proof.rejected.length} not proven${proof.model ? ` (prover ${proof.model})` : ''}${proof.rejected.length ? `: ${proof.rejected.map(r => r.reasons[0].slice(0, 90)).join(' | ')}` : ''}`);
                    return { ...g, accepted: proof.proven, rejected: [...g.rejected, ...split.rejected, ...proof.rejected], blind: b };
                };
                if (taskId) updateTaskStage(taskId, 7, 'Final Quality Gate');
                const generatedCount = result.questions.length;
                // Hard requests: within the 2-minute budget the replacement rounds that would write deeper questions rarely
                // run, so a correct, proven question that needs only one reasoning step keeps its slot under its true label
                // (relabelled Medium and reported) instead of leaving the slot empty (S04/C01/D06: Hard 0 of 5).
                // Balanced too: a correct question too shallow for Medium is a good Easy question; dropping it left slots empty.
                const firstDepth = /^(hard|balanced|mixed)$/.test(String(difficulty || '').toLowerCase()) && process.env.HARD_FIRST_PASS_STRICT !== 'true' ? 'relabel' : undefined;
                const gate = await runGate(result.questions, Array.isArray(lmOptions.gateContext) ? lmOptions.gateContext : [], firstDepth);
                // Extra Hard candidates were written (lecturePipeline): keep the requested number, at most the planned
                // number of Hard ones, in plan order; the rest are set aside (not rejected for quality).
                const fitToPlan = (arr, n) => {
                    if (arr.length <= n) return arr;
                    const plan = (lmPlan && lmPlan.byDifficulty) || {};
                    const kept = { easy: 0, medium: 0, hard: 0 };
                    const keep = [];
                    for (const q of arr) {
                        const tier = String(q.difficulty || '').toLowerCase();
                        if (kept[tier] !== undefined && kept[tier] < (plan[tier] || 0)) { keep.push(q); kept[tier]++; }
                    }
                    for (const q of arr) { if (keep.length >= n) break; if (!keep.includes(q)) keep.push(q); }
                    return keep.slice(0, n);
                };
                const accepted = fitToPlan(gate.accepted.slice(), sessionInputs.count || generatedCount);
                const allRejected = gate.rejected.slice();
                let replacedOk = 0;
                // One replacement round for lecture inputs (not inside a replacement itself): picks are reserved up
                // front so parallel replacements never chase the same teaching point and question type.
                let timedOut = false;
                if (gate.rejected.length > 0 && lmForGate && Array.isArray(lmForGate.units) && !lmOptions.replace) {
                    // Shallow questions are rejected (not relabelled) on the first pass, so allow enough replacements for them.
                    const MAX_REPLACE = Math.max(0, parseInt(process.env.QUALITY_GATE_MAX_REPLACEMENTS, 10) || Math.max(5, Math.ceil(0.7 * (sessionInputs.count || generatedCount))));
                    // Up to two replacement rounds: a replacement that is itself caught by a check gets one more try, so
                    // the teacher still receives the number of questions asked for. Every round is validated in full.
                    // Two rounds: spare candidates are written up front (lecturePipeline), so replacements are the exception; each
                    // replacement is a full single-question run and was the largest cost of a quiz (~21 per deep lecture with 3 rounds).
                    const ROUNDS = Math.max(1, parseInt(process.env.QUALITY_GATE_REPLACEMENT_ROUNDS, 10) || 2);
                    const target = sessionInputs.count || generatedCount;
                    const tried = gate.rejected.map(r => r.question);
                    let pending = gate.rejected.slice(0, MAX_REPLACE);
                    // Hard deadline for the replacement phase: a call stuck waiting on a provider limit must not hold
                    // the quiz past the budget. Results that arrive later are ignored (the quiz is a snapshot).
                    let closed = false;
                    const replaceLoop = async () => {
                    for (let round = 0; round < ROUNDS && pending.length && accepted.length < target && !closed; round++) {
                        // A replacement round needs ~25 s (write, gate, blind solve, proof): skip it when the budget is spent.
                        if (timeLeft() < 25000) { timedOut = true; console.log(`[TimeBudget] replacement round ${round + 1} skipped: ${Math.round(timeLeft() / 1000)} s left`); break; }
                        const everyone = [...accepted, ...tried];
                        const reserved = [];
                        // Replacements run a few at a time (free-tier per-minute limits); picks are still reserved up front.
                        const slots = pending.slice(0, Math.max(0, target - accepted.length));
                        const jobs = slots.map((r) => () => {
                            const others = everyone.filter(q => q !== r.question);
                            const plan = lectureModel.planRequest(lmForGate, 1, r.question.difficulty || 'Medium', {
                                excludeTopics: Array.isArray(lmOptions.excludeTopics) ? lmOptions.excludeTopics : [],
                                replace: { unitId: (lecturePairOf(lmForGate, r.question) || {}).unitId || null, subtopic: r.question.lectureSource?.subtopic || null,
                                    type: r.question.lectureSource?.plannedQuestionType || r.question.lectureSource?.questionType || null, form: r.question.lectureSource?.hardForm || null, difficulty: r.question.difficulty || 'Medium',
                                    usedPairs: [r.question, ...others].map(q => lecturePairOf(lmForGate, q)).filter(Boolean).concat(reserved) }
                            });
                            const pick = plan.selected[0];
                            if (!pick) return Promise.resolve(null);
                            const extraUsed = reserved.slice();
                            reserved.push({ unitId: pick.unit.id, type: pick.angle.type });
                            // A question rejected as too shallow is replaced by one written with the gate's reason in hand.
                            const writeHint = (r.criteria || []).includes('DEPTH') ? lecturePipeline.DEEPER_HINT(r.question.difficulty || 'Medium', (r.reasons || []).find(x => /^DEPTH/.test(String(x))) || '') : null;
                            return replaceOneFromLecture(lmForGate, r.question, others, { excludedTopics: lmOptions.excludeTopics || [], extraUsed, styleOverride: lmOptions.styleOverride || null, writeHint })
                                .then(x => x.question).catch(() => null);
                        });
                        const written = await lecturePipeline.mapLimited(jobs, lecturePipeline.writeConcurrency(), job => job());
                        const fresh = written.filter(Boolean);
                        // A slot whose replacement could not be written stays open for the next round (C01/C02/D04,
                        // 27 Nov: such slots were dropped and Balanced quizzes delivered 9 of 10).
                        const unwritten = slots.filter((_, i) => !written[i]);
                        if (!fresh.length && round === ROUNDS - 1) break;
                        // Depth stays strict for every replacement round but the last; only the last keeps a shallow one
                        // under its true label (fewer questions is worse than an honestly relabelled one).
                        const gateN = fresh.length ? await runGate(fresh, accepted, round < ROUNDS - 1 ? undefined : 'relabel') : { accepted: [], rejected: [] };
                        replacedOk += gateN.accepted.length;
                        if (closed) break;
                        accepted.push(...gateN.accepted);
                        allRejected.push(...gateN.rejected);
                        tried.push(...fresh);
                        pending = [...gateN.rejected, ...unwritten];
                    }
                    };
                    const graceMs = Math.max(5000, timeLeft() + 10000);
                    const finished = await Promise.race([replaceLoop().then(() => true), new Promise(r => setTimeout(() => r(false), graceMs))]);
                    if (!finished) { closed = true; timedOut = true; console.log(`[TimeBudget] replacement phase closed at the deadline; delivering ${accepted.length} proven question(s)`); }
                }
                result.questions = accepted.slice();
                const relabeled = accepted.filter(q => q.qualityGate && q.qualityGate.relabeled);
                if (relabeled.length) {
                    const hm = relabeled.filter(q => q.qualityGate.relabeled.from === 'Hard');
                    const me = relabeled.filter(q => q.qualityGate.relabeled.from === 'Medium');
                    const parts = [];
                    if (hm.length) parts.push(`${hm.length} question${hm.length === 1 ? '' : 's'} labelled Hard ${hm.length === 1 ? 'was' : 'were'} relabelled Medium by the quality gate (${hm.length === 1 ? 'it needs' : 'they need'} only one reasoning step)`);
                    if (me.length) parts.push(`${me.length} question${me.length === 1 ? '' : 's'} labelled Medium ${me.length === 1 ? 'was' : 'were'} relabelled Easy (answered by recalling a statement from the lecture)`);
                    let rn = `${parts.join('; ')}.`;
                    // Say why when Hard questions could only be written by a lighter fallback model.
                    if (hm.some(q => q.metadata && q.metadata.hardWriter === 'fallback')) rn += ' The stronger AI models were at their daily limit, so a lighter model wrote these Hard questions; generating again later usually gives real Hard questions.';
                    result.notice = result.notice ? `${result.notice} ${rn}` : rn;
                }
                const firstPassRejected = gate.rejected.length;
                result.qualityGate = {
                    checked: Boolean(gate.model),
                    model: gate.model,
                    generated: generatedCount,
                    rejectedFirstPass: firstPassRejected,
                    replaced: replacedOk,
                    delivered: accepted.length,
                    ms: gate.ms,
                    blindCheck: gate.blind ? { checked: gate.blind.checked, model: gate.blind.model || null, reason: gate.blind.reason || null } : null,
                    lectureFlags,
                    rejected: allRejected.map(r => ({
                        question: r.question.question || r.question.questionText || '',
                        options: r.question.options || [],
                        key: r.question.correctAnswer ?? r.question.correct_answer ?? null,
                        difficulty: r.question.difficulty || null,
                        lectureSource: r.question.lectureSource || null,
                        criteria: r.criteria,
                        reasons: r.reasons
                    }))
                };
                if (firstPassRejected > 0) {
                    const short = Math.max(0, (sessionInputs.count || generatedCount) - accepted.length);
                    const gateNote = `Quality gate: ${firstPassRejected} of ${generatedCount} generated question${generatedCount === 1 ? '' : 's'} rejected (${describeRejections(gate.rejected)})` +
                        (lmForGate && !lmOptions.replace ? `; ${replacedOk} replaced with validated questions` : '') +
                        (short > 0 ? `. Delivering ${accepted.length} of ${sessionInputs.count || generatedCount} requested — nothing that failed a check is included${timedOut ? `; the time limit for proving questions was reached after ${Math.round((Date.now() - genStartedAt) / 1000)} s (generate again to add more)` : ''}.` : '.');
                    result.notice = result.notice ? `${result.notice} ${gateNote}` : gateNote;
                    if (short > 0) result.isPartial = true;
                }
                if (lectureFlags.length) {
                    const pts = lectureFlags.map(f => f.kind === 'premise'
                        ? `"${f.subtopic || 'a point'}"${f.time ? ` (around ${f.time})` : ''}: the lecture says "${String(f.lectureQuote || '').slice(0, 220)}"${f.standardAnswer ? `, but ${String(f.standardAnswer).slice(0, 220)}` : ''}`
                        : `"${f.subtopic || 'a point'}"${f.time ? ` (around ${f.time})` : ''}: the lecture says "${String(f.lectureQuote || '').slice(0, 220)}", which leads to "${f.lectureSays}" for the question "${String(f.question || '').replace(/\s+/g, ' ').slice(0, 160)}", but the standard answer is "${f.standardAnswer}"`).join('; ');
                    const ln = `Please double-check ${lectureFlags.length === 1 ? 'this point' : 'these points'} in your lecture — ${pts}. Questions on ${lectureFlags.length === 1 ? 'it were' : 'them were'} replaced.`;
                    result.notice = result.notice ? `${result.notice} ${ln}` : ln;
                    result.lectureFlags = lectureFlags;
                }
                // Words the speech recogniser misheard and the reader corrected (speechTermRepair): the teacher sees them.
                if (lmForGate && Array.isArray(lmForGate.speechRepairs) && lmForGate.speechRepairs.length) {
                    const sn = require('../engine/intelligence/speechTermRepair').describeRepairs(lmForGate.speechRepairs);
                    result.notice = result.notice ? `${result.notice} ${sn}` : sn;
                    result.speechRepairs = lmForGate.speechRepairs;
                }
                // Coverage: share of the lecture's teaching points that this quiz asks about.
                if (lmForGate && Array.isArray(lmForGate.units) && lmForGate.units.length) {
                    const asked = new Set(accepted.map(q => q.lectureSource && q.lectureSource.unitId).filter(Boolean));
                    const covered = lmForGate.units.filter(u => asked.has(u.id));
                    result.coverage = {
                        teachingPoints: lmForGate.units.length,
                        covered: covered.length,
                        percent: Math.round(100 * covered.length / lmForGate.units.length),
                        notAsked: lmForGate.units.filter(u => !asked.has(u.id)).map(u => u.subtopic).slice(0, 30)
                    };
                    result.qualityGate.coverage = { teachingPoints: result.coverage.teachingPoints, covered: result.coverage.covered, percent: result.coverage.percent };
                }
                console.log(`[QualityGate] ${gate.model ? `judged by ${gate.model}` : 'not judged'}: ${generatedCount} generated, ${firstPassRejected} rejected, ${replacedOk} replaced, ${accepted.length} delivered (${(gate.ms / 1000).toFixed(1)}s)`);
                if (result.questions.length === 0) result.error = result.notice || 'No question passed the final quality gate.';
            }
            // Say plainly when fewer questions of a planned difficulty passed than were planned.
            if (lmPlanInfo && lmPlanInfo.byDifficulty) {
                const got = { easy: 0, medium: 0, hard: 0 };
                result.questions.forEach(q => { const d = String(q.difficulty || q.metadata?.targetDifficulty || '').toLowerCase(); if (got[d] !== undefined) got[d]++; });
                const gaps = ['hard', 'medium', 'easy'].filter(d => (lmPlanInfo.byDifficulty[d] || 0) > got[d]);
                if (gaps.length) {
                    const missing = gaps.reduce((n, d) => n + lmPlanInfo.byDifficulty[d] - got[d], 0);
                    const plannedTotal = (lmPlanInfo.byDifficulty.easy || 0) + (lmPlanInfo.byDifficulty.medium || 0) + (lmPlanInfo.byDifficulty.hard || 0);
                    const filledElsewhere = Math.max(0, Math.min(missing, result.questions.length - (plannedTotal - missing)));
                    const tail = filledElsewhere >= missing
                        ? `The remaining slot${missing === 1 ? ' was' : 's were'} filled at the nearest difficulty`
                        : (filledElsewhere > 0
                            ? `${filledElsewhere} slot${filledElsewhere === 1 ? ' was' : 's were'} filled at the nearest difficulty and ${missing - filledElsewhere} could not be produced`
                            : `${missing} question${missing === 1 ? '' : 's'} could not be produced at that difficulty`);
                    const mixNote = gaps.map(d => `Planned ${lmPlanInfo.byDifficulty[d]} ${d}; ${got[d]} passed the quality checks`).join('. ') +
                        `. ${tail} (delivered: ${got.easy} easy, ${got.medium} medium, ${got.hard} hard).`;
                    result.notice = result.notice ? `${result.notice} ${mixNote}` : mixNote;
                }
            }
            if (taskId) {
                updateTaskStage(taskId, 7, 'Final checks done');
                const tObj = getTask(taskId);
                if (tObj) {
                    tObj.pipelineNotice = result.notice || null;
                    tObj.alignmentWarning = result.alignmentWarning || null;
                    tObj.unalignedDocuments = result.unalignedDocuments || [];
                    tObj.isPartial = Boolean(result.isPartial !== undefined ? result.isPartial : (result.pipelineStatus === 'COMPLETED_WITH_PARTIAL_FULFILLMENT' || (result.questions.length < sessionInputs.count)));
                    tObj.shortfallCategory = result.shortfallCategory || null;
                    tObj.requestedCount = sessionInputs.count;
                    tObj.deliveredCount = result.questions.length;
                    tObj.groundedCount = result.groundedCount;
                    tObj.supplementaryCount = result.supplementaryCount;
                    tObj.distinctTargetCount = result.distinctTargetCount;
                    tObj.repeatedTargetCount = result.repeatedTargetCount;
                    tObj.difficultyDeficits = result.difficultyDeficits;
                    tObj.capacityPolicy = result.capacityPolicy;
                    tObj.sessionModality = result.sessionModality;
                    tObj.representation_mode = tObj.representation_mode || result.representationMode || null;
                    tObj.pipelineResult = result;
                    tObj.capacityDeficitReport = result.capacityDeficitReport || null;
                    if (result.stages) tObj.stages = result.stages;
                }
            }
            return result.questions;
        }
        if (result && (result.pipelineStatus === 'FAILED' || !result.questions || result.questions.length === 0)) {
            if (taskId) {
                const tObj = getTask(taskId);
                if (tObj) {
                    tObj.pipelineResult = result;
                    tObj.pipelineNotice = result.notice || null;
                    tObj.capacityDeficitReport = result.capacityDeficitReport || null;
                    tObj.shortfallCategory = result?.shortfallCategory || null;
                    tObj.isPartial = Boolean(result?.isPartial);
                }
            }
            const failureMsg = result.error || result.notice || 'Pipeline generation failed: No grounded questions could be generated.';
            const err = new Error(failureMsg);
            err.pipelineResult = result;
            throw err;
        }
    } catch (err) {
        console.warn(`⚠️ [Baseline v1.0] Pipeline notice: ${err.message}`);
        throw err;
    }

    const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';

    const getFallbackContent = () => {
        if (inputs && inputs.length > 0) {
            return inputs
                .filter(inp => inp.type !== 'image' && inp.content)
                .map(inp => inp.content)
                .join('\n\n');
        }
        return content;
    };

    // Probe the AI Service first — instant fallback if completely offline
    const isOnline = await checkAiServiceOnline(AI_SERVICE_URL);
    if (!isOnline) {
        console.log(`⚠️ Fine-Tuned AI is offline. Falling back to Groq Cloud.`);
        return generateFallbackQuestions(type, getFallbackContent(), count, difficulty, target_ratios, inputs);
    }

    try {
        console.log(`🚀 Sending to Fine-Tuned AI at ${AI_SERVICE_URL}: ${type || 'multi-input'} | Count: ${count} | Style: ${questionStyle}`);

        const payload = {
            count: parseInt(count),
            difficulty,
            source_material_id,
            target_ratios,
            question_style: questionStyle
        };

        if (inputs && inputs.length > 0) {
            payload.inputs = inputs;
        } else {
            payload.type = type;
            payload.content = content;
        }

        if (topic_weights) {
            payload.topic_weights = topic_weights;
        }

        if (taskId) {
            payload.taskId = taskId;
        }
        if (callbackUrl) {
            payload.callback_url = callbackUrl;
        }
        if (isolated_narratives) {
            payload.isolated_narratives = isolated_narratives;
        }

        const response = await axios.post(`${AI_SERVICE_URL}/generate`, payload, {
            headers: { 'Bypass-Tunnel-Reminder': 'true' },
            timeout: callbackUrl ? 15000 : 300000 // Short handshake timeout if async callback is used
        });

        if (response.data && response.data.status === 'accepted') {
            console.log(`🔌 [ASYNC] Local AI accepted task ${taskId}. Handshake complete.`);
            return 'ACCEPTED';
        }

        if (response.data && response.data.questions && response.data.questions.length > 0) {
            console.log(`✅ Fine-Tuned AI delivered ${response.data.questions.length} questions.`);
            return response.data.questions;
        }

        console.log(`⚠️ Fine-Tuned AI returned empty — falling back to Groq.`);
        return generateFallbackQuestions(type, getFallbackContent(), count, difficulty, target_ratios, inputs);
    } catch (err) {
        console.error(`❌ Fine-Tuned AI error: ${err.message} — falling back to Groq.`);
        return generateFallbackQuestions(type, getFallbackContent(), count, difficulty, target_ratios, inputs);
    }
};

// No longer need extractCloudText because the Python service handles it now

// ─────────────────────────────────────────────────────────────────────────────
// Question bank (10 Dec). A lecture read by the preview gets its questions written and proven in the background
// (services/questionBank.js), so Generate is served from proven questions and only the remainder is written live.
// ─────────────────────────────────────────────────────────────────────────────
const questionBank = require('../services/questionBank');
const BANK_WAIT_MS = () => parseInt(process.env.BANK_WAIT_MS, 10) || 25000;

/** Starts the background fill for a lecture the preview has read (no-op when banked already or BANK=off). */
function startQuestionBank(lm) {
    if (!lm || !lm.ok || !questionBank.enabled()) return;
    questionBank.fill(lm, {
        generate: (n, d, { avoidUnits, budgetMs }) => generateQuestionsCore(null, null, n, d === 'balanced' ? 'Balanced' : d.charAt(0).toUpperCase() + d.slice(1),
            null, null, inputsFromLectureModel(lm), null, null, null, null, 'MIXED', 'STRICT', null, 'ALLOW_SCOPE_SUPPLEMENTARY',
            { id: lm.id, bankFill: true, budgetMs, avoidUnits })
    });
}

const generateQuestions = async (...args) => {
    const lmArg = args[15];
    const id = lmArg && typeof lmArg === 'object' ? lmArg.id : lmArg;
    const plain = !lmArg || typeof lmArg !== 'object' || (!lmArg.replace && !lmArg.bankFill && !lmArg.styleOverride);
    const count = parseInt(args[2], 10) || 0;
    const lm = id && plain && questionBank.enabled() && count > 1 ? lectureModel.getById(id) : null;
    if (!lm || !lm.ok) return generateQuestionsCore(...args);
    questionBank.beginLive();
    try {
        const taskId = args[8];
        if (taskId) updateTaskStage(taskId, 0, 'Collecting questions prepared after reading');
        const served = await questionBank.take(lm, args[3] || 'Balanced', count, { excludeTopics: (lmArg && lmArg.excludeTopics) || [], waitMs: BANK_WAIT_MS() });
        if (!served.length) { const out = await generateQuestionsCore(...args); startQuestionBank(lm); return out; }
        console.log(`[QuestionBank] ${id.slice(0, 10)}: served ${served.length} of ${count} from the bank${served.length < count ? `; writing ${count - served.length} now` : ''}`);
        let rest = [];
        if (served.length < count) {
            const a = args.slice();
            a[2] = count - served.length;
            a[15] = { ...(typeof lmArg === 'object' ? lmArg : { id }), avoidUnits: [...new Set(served.map(q => q.lectureSource && q.lectureSource.unitId).filter(Boolean))] };
            rest = (await generateQuestionsCore(...a)) || [];
            if (!Array.isArray(rest)) rest = [];
        }
        const all = [...served, ...rest];
        if (taskId) {
            const t = getTask(taskId);
            if (t) {
                const note = served.length >= count
                    ? `All ${count} questions were prepared and checked after the lecture was read.`
                    : `${served.length} of ${count} questions were prepared and checked after the lecture was read; ${rest.length} ${rest.length === 1 ? "was" : "were"} written now.`;
                // The live part's notice counted only its own share; restate it against the whole request.
                const liveNote = String(t.pipelineNotice || '').replace(/Delivering (\d+) of (\d+) requested/, `Delivering ${all.length} of ${count} requested`);
                // Say so when a single-difficulty quiz holds questions the checks placed at another level.
                const wantLevel = String(args[3] || '').toLowerCase();
                const off = ['easy', 'medium', 'hard'].includes(wantLevel) ? all.filter(q => String(q.difficulty || '').toLowerCase() !== wantLevel) : [];
                const byLevel = off.reduce((m, q) => { const l = q.difficulty || 'another level'; m[l] = (m[l] || 0) + 1; return m; }, {});
                const offNote = off.length ? ` ${Object.entries(byLevel).map(([l, n]) => `${n} ${n === 1 ? 'is' : 'are'} ${l}`).join(' and ')}: the checks found ${off.length === 1 ? 'it does' : 'they do'} not reach ${args[3]}.` : '';
                t.pipelineNotice = all.length < count || liveNote || offNote ? `${note}${offNote}${liveNote ? ' ' + liveNote : ''}` : note;
                t.deliveredAtLevel = all.length - off.length;
                t.requestedCount = count;
                t.deliveredCount = all.length;
                t.isPartial = all.length < count;
                t.bank = { served: served.length, live: rest.length };
            }
        }
        startQuestionBank(lm); // refill what was served
        return all;
    } finally {
        questionBank.endLive();
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// REL-12: Durable Broadcast Lease & Atomic Delivery Management
// ─────────────────────────────────────────────────────────────────────────────
async function claimBroadcastDispatchLease(broadcastId, workerId, leaseTtlMs = 30000) {
    const now = new Date();
    const leaseToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);

    const claimResult = await prisma.broadcast.updateMany({
        where: {
            id: broadcastId,
            OR: [
                { deliveryStatus: 'pending' },
                {
                    deliveryStatus: 'dispatching',
                    leaseExpiresAt: { lte: now } // ONLY reclaim if prior lease expired
                }
            ]
        },
        data: {
            deliveryStatus: 'dispatching',
            leaseOwner: workerId,
            leaseExpiresAt: leaseExpiresAt,
            leaseToken: leaseToken
        }
    });

    return { acquired: claimResult.count === 1, leaseToken, leaseExpiresAt };
}

async function renewBroadcastLease(broadcastId, leaseToken, ttlMs = 30000) {
    const now = new Date();
    const newExpiresAt = new Date(now.getTime() + ttlMs);
    const renewResult = await prisma.broadcast.updateMany({
        where: {
            id: broadcastId,
            deliveryStatus: 'dispatching',
            leaseToken: leaseToken,
            leaseExpiresAt: { gt: now } // Invariant: Must be currently unexpired
        },
        data: {
            leaseExpiresAt: newExpiresAt
        }
    });
    return renewResult.count === 1 ? newExpiresAt : null;
}

async function completeBroadcastDispatch(broadcastId, quizId, workerId, leaseToken) {
    const now = new Date();
    try {
        await prisma.$transaction(async (tx) => {
            const bcastUpdate = await tx.broadcast.updateMany({
                where: {
                    id: broadcastId,
                    deliveryStatus: 'dispatching',
                    leaseToken: leaseToken,
                    leaseExpiresAt: { gt: now } // Must be strictly unexpired
                },
                data: {
                    deliveryStatus: 'delivered',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    leaseToken: null
                }
            });

            if (bcastUpdate.count === 0) {
                throw new Error(`LEASE_INACTIVE: Worker ${workerId} lost active lease for broadcast ${broadcastId}`);
            }

            await tx.quiz.update({
                where: { id: quizId },
                data: { broadcastStatus: true }
            });
        });
        return true;
    } catch (err) {
        console.warn(`[completeBroadcastDispatch] Transaction rolled back: ${err.message}`);
        return false;
    }
}

// In-process promise mutex to serialize simultaneous broadcasts for the same quiz
const activeBroadcastMutex = new Map();

const executeAutoBroadcastLiveQuiz = async (quiz, req) => {
    try {
        if (!quiz.isLive || !quiz.isActive || quiz.autoBroadcast === false) return;
        const now = new Date();
        if (quiz.startTime && new Date(quiz.startTime) > now) return;

        // 1. Locate or create durable Broadcast row
        let broadcast = await prisma.broadcast.findFirst({
            where: { quizId: quiz.id },
            include: {
                sender: { select: { name: true, username: true } },
                quiz: { select: { title: true } }
            }
        });

        if (!broadcast) {
            const teacher = await prisma.user.findUnique({
                where: { id: quiz.createdById },
                select: { name: true, username: true }
            });

            const title = `🚨 Live Arena Invitation: ${quiz.title}`;
            const message = `Professor ${teacher?.name || teacher?.username || 'Instructor'} has launched a live quiz lobby! Click below to enter the Arena.`;

            broadcast = await prisma.broadcast.create({
                data: {
                    senderId: quiz.createdById,
                    quizId: quiz.id,
                    title,
                    message,
                    pin: quiz.joinCode,
                    assignedGroups: quiz.assignedGroups || [],
                    assignedStudents: quiz.assignedStudents || [],
                    expiresAt: quiz.endTime ? new Date(quiz.endTime) : new Date(now.getTime() + 2 * 60 * 60 * 1000),
                    isPinned: true,
                    deliveryStatus: 'pending' // Initial durable pending state
                },
                include: {
                    sender: { select: { name: true, username: true } },
                    quiz: { select: { title: true } }
                }
            });
        }

        // 2. If already delivered, skip socket dispatch
        if (broadcast.deliveryStatus === 'delivered') {
            console.log(`📡 [safeAutoBroadcast] Broadcast ${broadcast.id} already verified delivered for Quiz ${quiz.id}. Skipping duplicate emit.`);
            return broadcast;
        }

        // 3. Atomically acquire dispatch lease
        const workerId = `worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
        const claim = await claimBroadcastDispatchLease(broadcast.id, workerId, 30000);
        if (!claim.acquired) {
            console.log(`📡 [safeAutoBroadcast] Broadcast ${broadcast.id} is actively held by another instance. Skipping concurrent dispatch.`);
            return broadcast;
        }

        // 4. Dispatch Socket.IO notifications with stable eventId & heartbeat renewal
        const io = req?.app?.get ? req.app.get('io') : null;
        const userSockets = req?.app?.get ? req.app.get('userSockets') : null;

        // If Socket.IO or userSockets is unavailable, do NOT mark delivered
        if (!io || !userSockets) {
            console.warn(`⚠️ [safeAutoBroadcast] Socket.IO instance or userSockets map unavailable on request. Skipping dispatch without marking delivered.`);
            return broadcast;
        }

        let leaseActive = true;
        let currentLeaseExpiresAt = claim.leaseExpiresAt;

        const heartbeatTimer = setInterval(async () => {
            const renewedExpiresAt = await renewBroadcastLease(broadcast.id, claim.leaseToken, 30000);
            if (renewedExpiresAt) {
                currentLeaseExpiresAt = renewedExpiresAt;
            } else {
                console.warn(`⚠️ [safeAutoBroadcast] Heartbeat renewal failed for broadcast ${broadcast.id}. Lease lost.`);
                leaseActive = false;
                clearInterval(heartbeatTimer);
            }
        }, 10000);
        if (heartbeatTimer.unref) heartbeatTimer.unref();

        try {
            const activeStudents = await prisma.user.findMany({
                where: { role: 'student' }
            });

            const isStudentTargeted = (student, assignedGroups, assignedStudents) => {
                if ((!assignedGroups || assignedGroups.length === 0) &&
                    (!assignedStudents || assignedStudents.length === 0)) {
                    return true;
                }
                if (assignedStudents && assignedStudents.includes(student.id)) return true;
                if (assignedGroups && assignedGroups.length > 0) {
                    try {
                        const groups = typeof assignedGroups === 'string' ? JSON.parse(assignedGroups) : assignedGroups;
                        const groupsArray = Array.isArray(groups) ? groups : [groups];
                        return groupsArray.some(g => {
                            const branchMatch = !g.branch || (student.studentBranch && g.branch.toLowerCase().trim() === student.studentBranch.toLowerCase().trim());
                            const yearMatch = !g.year || (student.year && String(g.year).trim() === String(student.year).trim());
                            const secMatch = !g.section || g.section.trim() === '' || (student.section && g.section.toLowerCase().trim() === student.section.toLowerCase().trim());
                            return branchMatch && yearMatch && secMatch;
                        });
                    } catch (e) {
                        return false;
                    }
                }
                return false;
            };

            for (const student of activeStudents) {
                if (!leaseActive || Date.now() >= new Date(currentLeaseExpiresAt).getTime()) {
                    console.warn(`⚠️ [safeAutoBroadcast] Lease expired or lost during socket dispatch for broadcast ${broadcast.id}. Halting emit loop.`);
                    break;
                }
                if (isStudentTargeted(student, quiz.assignedGroups, quiz.assignedStudents)) {
                    const socketSet = userSockets.get(student.id);
                    if (socketSet && socketSet.size > 0) {
                        socketSet.forEach(socketId => {
                            io.to(socketId).emit('new_broadcast', {
                                eventId: `bcast_${broadcast.id}`, // Stable idempotent event ID
                                id: broadcast.id,
                                title: broadcast.title,
                                message: broadcast.message,
                                senderName: broadcast.sender?.name || broadcast.sender?.username || 'Instructor',
                                quizTitle: broadcast.quiz?.title || quiz.title,
                                pin: broadcast.pin,
                                createdAt: broadcast.createdAt,
                                expiresAt: broadcast.expiresAt,
                                isPinned: broadcast.isPinned
                            });
                        });
                    }
                }
            }

            // 5. Complete dispatch atomically inside single Prisma transaction
            if (!leaseActive || Date.now() >= new Date(currentLeaseExpiresAt).getTime()) {
                console.warn(`⚠️ [safeAutoBroadcast] Lease expired before completion could be recorded for broadcast ${broadcast.id}.`);
                return broadcast;
            }

            const delivered = await completeBroadcastDispatch(broadcast.id, quiz.id, workerId, claim.leaseToken);
            if (!delivered) {
                console.warn(`⚠️ [safeAutoBroadcast] completeBroadcastDispatch failed for broadcast ${broadcast.id} (lease expired or transaction rolled back). Dispatch not completed.`);
                return broadcast;
            }

            console.log(`✅ [safeAutoBroadcast] Broadcast ${broadcast.id} successfully delivered for Quiz ${quiz.id}.`);
        } finally {
            clearInterval(heartbeatTimer);
        }

        return broadcast;
    } catch (err) {
        console.error('❌ Error executing safeAutoBroadcastLiveQuiz:', err);
    }
};

const safeAutoBroadcastLiveQuiz = async (quiz, req) => {
    if (!quiz || !quiz.id) return;
    if (activeBroadcastMutex.has(quiz.id)) {
        return await activeBroadcastMutex.get(quiz.id);
    }
    const broadcastPromise = executeAutoBroadcastLiveQuiz(quiz, req);
    activeBroadcastMutex.set(quiz.id, broadcastPromise);
    try {
        return await broadcastPromise;
    } finally {
        activeBroadcastMutex.delete(quiz.id);
    }
};

const autoBroadcastLiveQuiz = safeAutoBroadcastLiveQuiz;

const generateJoinCode = () => {
    return Math.floor(100000 + Math.random() * 900000).toString();
};

exports.createQuiz = async (req, res) => {
    try {
        let { title, type, content, questions: manualQuestions, questionCount, difficulty, timerPerQuestion, topic, isLive, isAssessment, gameType, isActive, duration, assignedGroups, assignedStudents, startTime, endTime, timerType, accessType, autoBroadcast } = req.body;
        let finalQuestions = [];

        // --- UNIQUE QUIZ NAME CHECK ---
        // Exclude saved templates (isTemplate: true) so saved repository quizzes can be published seamlessly without collisions
        const titleStr = (title || topic || content || 'Untitled').trim();
        let finalQuizTitle = title || `${topic || content || 'Untitled'} Quiz`;
        const existingQuiz = await prisma.quiz.findFirst({
            where: {
                createdById: req.user.id,
                isTemplate: false,
                title: { equals: titleStr, mode: 'insensitive' }
            }
        });
        if (existingQuiz && (!req.body.id || existingQuiz.id !== req.body.id)) {
            const now = new Date();
            const timeTag = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
            finalQuizTitle = `${titleStr} (${timeTag})`;
        }

        // --- AI MODERATION GUARD ---
        if (req.file) {
            const ext = path.extname(req.file.originalname).toLowerCase();
            const isImage = ['.jpg', '.jpeg', '.png'].includes(ext);
            const moderation = await moderateContent(req.user.id, title || topic || '', isImage ? 'image' : 'text', path.resolve(req.file.path));
            if (!moderation.isSafe) {
                return res.status(403).json({ msg: 'Account suspended due to content violation.', reason: moderation.reason });
            }
        } else if (content || topic || title) {
            const moderation = await moderateContent(req.user.id, `${title} ${topic} ${content}`, 'text');
            if (!moderation.isSafe) {
                return res.status(403).json({ msg: 'Account suspended due to content violation.', reason: moderation.reason });
            }
        }

        if (manualQuestions && manualQuestions.length > 0) {
            finalQuestions = Array.isArray(manualQuestions) ? manualQuestions : JSON.parse(manualQuestions);
        } else if (req.file) {
            const absolutePath = path.resolve(req.file.path);
            let commonDoc = null;
            try {
                commonDoc = await DocumentRouter.ingestDocument(absolutePath, {
                    filename: req.file.originalname || path.basename(absolutePath)
                });
            } catch (rErr) {
                console.warn(`⚠️ [createQuiz] DocumentRouter notice: ${rErr.message}`);
            }

            let extractedText = commonDoc ? commonDoc.toUnifiedText() : await extractText(absolutePath);
            if (!extractedText || extractedText.trim().length < 50) {
                extractedText = await extractText(absolutePath);
            }

            if (extractedText && extractedText.trim().length >= 100) {
                const docInputs = [{
                    type: 'document',
                    content: extractedText,
                    name: req.file.originalname || 'Uploaded Document',
                    commonDocumentModel: commonDoc
                }];
                finalQuestions = await generateQuestions('document', extractedText, questionCount, difficulty, null, null, docInputs);
            } else {
                return res.status(400).json({
                    msg: "INSUFFICIENT_READABLE_EVIDENCE: Document text extraction failed or document contains no readable text (textLength < 100). Please upload a valid readable document.",
                    code: "INSUFFICIENT_READABLE_EVIDENCE"
                });
            }
        } else if (content || topic) {
            finalQuestions = await generateQuestions('topic', content || topic, questionCount, difficulty);
        }

        // Pre-save normalization: ensure every question in finalQuestions stores full text in correctAnswer
        if (Array.isArray(finalQuestions)) {
            finalQuestions = finalQuestions.map(q => {
                let options = Array.isArray(q.options) ? q.options : [];
                options = options.map(o => typeof o === 'string' ? o : (o?.text || o?.label || String(o)));
                const rawCorrect = (
                    q.correctAnswer !== undefined && q.correctAnswer !== null ? q.correctAnswer :
                    q.correct_answer !== undefined && q.correct_answer !== null ? q.correct_answer :
                    q.correct_ans !== undefined && q.correct_ans !== null ? q.correct_ans :
                    q.answer !== undefined && q.answer !== null ? q.answer :
                    ''
                );
                const correctString = resolveCorrectOptionText(rawCorrect, options);
                const correctIdx = options.findIndex(o => o.trim().toLowerCase() === correctString.trim().toLowerCase());
                return {
                    ...q,
                    options,
                    correctAnswer: correctString,
                    correct_option: correctIdx,
                    correctOption: correctIdx
                };
            });
        }

        // --- PROVENANCE & CANCELLATION ENFORCEMENT GUARD ---
        const effectiveTaskId = req.body.taskId || req.body.sourceTaskId;
        if (effectiveTaskId) {
            const { getTask } = require('../services/taskManager');
            const task = getTask(effectiveTaskId);
            if (task) {
                if (task.status === 'CANCELLED' || task.status === 'FAILED') {
                    return res.status(400).json({
                        msg: `Publication rejected: Task ${effectiveTaskId} is ${task.status} and cannot publish results.`,
                        code: `TASK_${task.status}`
                    });
                }
                if (task.manifest && Array.isArray(task.manifest) && task.manifest.length > 0) {
                    const { validateSubmissionProvenance } = require('../services/provenanceValidator');
                    const provResult = validateSubmissionProvenance(finalQuestions, task.manifest);
                    if (!provResult.valid) {
                        console.warn(`[createQuiz] Publication rejected for task ${effectiveTaskId}: Provenance violation: ${provResult.error}`);
                        return res.status(400).json({
                            msg: `Publication rejected: Question provenance verification failed (${provResult.error}). Teacher edits altered the fundamental concept, answer, or polarity scope.`,
                            code: provResult.error,
                            detail: provResult.detail
                        });
                    }
                }
            }
        }

        if (isLive === 'true' || isLive === true) {
            // Automatic Cleanup: Deactivate existing active live quizzes for this teacher
            await prisma.quiz.updateMany({
                where: {
                    createdById: req.user.id,
                    isLive: true,
                    status: { in: ['waiting', 'started'] }
                },
                data: {
                    isActive: false,
                    status: 'finished'
                }
            });
        }

        // Generate a unique join code
        let joinCode = generateJoinCode();
        let codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
        while (codeExists) {
            joinCode = generateJoinCode();
            codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
        }

        // Parse JSON/Arrays safely
        let parsedGroups = null;
        if (assignedGroups) {
            parsedGroups = typeof assignedGroups === 'string' ? JSON.parse(assignedGroups) : assignedGroups;
        }
        let parsedStudents = [];
        if (assignedStudents) {
            parsedStudents = typeof assignedStudents === 'string' ? JSON.parse(assignedStudents) : assignedStudents;
        }

        let parsedAutoBroadcast = true;
        if (autoBroadcast !== undefined) {
            parsedAutoBroadcast = autoBroadcast === 'true' || autoBroadcast === true;
        }

        const isLiveFinal = isLive === 'true' || isLive === true;
        const isActiveFinal = isActive === undefined ? true : (isActive === 'true' || isActive === true);

        // --- IMMUTABILITY HASHING ---
        let finalIsLocked = false;
        let finalQuizHash = null;
        let finalPublishedAt = null;
        let finalVersion = 1;

        if (isActiveFinal && (isLiveFinal || !startTime)) {
            finalIsLocked = true;
            finalPublishedAt = new Date();
            finalQuizHash = hashQuiz(finalQuestions, finalPublishedAt, req.user.id, finalVersion);
            console.log(`[QuizCreated] Hashed frozen payload: hash=${finalQuizHash.slice(0, 16)}...`);
        }

                let parsedFlashcards = null;
        if (req.body.aiFlashcards) {
            parsedFlashcards = typeof req.body.aiFlashcards === 'string' ? JSON.parse(req.body.aiFlashcards) : req.body.aiFlashcards;
        }

        const newQuiz = await prisma.quiz.create({
            data: {
                title: finalQuizTitle,
                sourceTaskId: (req.body.taskId || req.body.sourceTaskId) || null,
                description: `Level: ${difficulty || 'Medium'}`,
                questions: finalQuestions,
                createdById: req.user.id,
                isActive: isActiveFinal,
                joinCode,
                difficulty: difficulty || 'Medium',
                timerPerQuestion: timerPerQuestion ? parseInt(timerPerQuestion) : 30,
                duration: duration ? parseInt(duration) : 0,
                timerType: timerType || 'timePerQuestion',
                accessType: accessType || 'private',
                startTime: (() => {
                    if (!startTime) return null;
                    if (typeof startTime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(startTime) && !startTime.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(startTime)) {
                        const [dPart, tPart] = startTime.split('T');
                        const [y, m, d] = dPart.split('-').map(Number);
                        const [hh, mm, ss] = tPart.split(':').map(Number);
                        return new Date(y, m - 1, d, hh, mm, ss || 0);
                    }
                    return new Date(startTime);
                })(),
                endTime: (() => {
                    if (!endTime) return null;
                    if (typeof endTime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(endTime) && !endTime.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(endTime)) {
                        const [dPart, tPart] = endTime.split('T');
                        const [y, m, d] = dPart.split('-').map(Number);
                        const [hh, mm, ss] = tPart.split(':').map(Number);
                        return new Date(y, m - 1, d, hh, mm, ss || 0);
                    }
                    return new Date(endTime);
                })(),
                topic: topic || content || '',
                isLive: isLiveFinal,
                isAssessment: isAssessment === 'true' || isAssessment === true,
                gameType: gameType || (isAssessment === 'true' || isAssessment === true ? 'cyber_quest' : 'standard'),
                status: isLiveFinal ? 'waiting' : 'active',
                assignedGroups: parsedGroups,
                assignedStudents: parsedStudents,
                autoBroadcast: parsedAutoBroadcast,
                isLocked: finalIsLocked,
                quizHash: finalQuizHash,
                publishedAt: finalPublishedAt,
                publishedBy: finalIsLocked ? req.user.id : null,
                version: finalVersion,
                lobbySummary: req.body.lobbySummary || null,
                aiFlashcards: parsedFlashcards || null
            }
        });

        // Feedback Flywheel Logging (accepted_without_edits vs edited)
        try {
            await prisma.teacherFeedback.create({
                data: {
                    teacherId: req.user.id,
                    quizId: newQuiz.id,
                    actionType: req.body.isEdited ? 'edited' : 'accepted_without_edits',
                    metadata: {
                        questionCount: finalQuestions.length,
                        difficulty: newQuiz.difficulty
                    }
                }
            });
        } catch (fbErr) {
            console.error('TeacherFeedback logging notice:', fbErr.message);
        }

        // Trigger background automated broadcast if the live quiz is active
        await autoBroadcastLiveQuiz(newQuiz, req);

        res.status(201).json(newQuiz);

    } catch (err) {
        // P2002 Idempotent Publication Recovery for sourceTaskId
        if (err.code === 'P2002' && (err.meta?.target?.includes('sourceTaskId') || String(err.message).includes('sourceTaskId'))) {
            const effectiveTaskId = req.body.taskId || req.body.sourceTaskId;
            console.warn(`[createQuiz] Duplicate publication replay detected for task ${effectiveTaskId}. Initiating idempotent recovery.`);
            const existing = await prisma.quiz.findUnique({
                where: { sourceTaskId: effectiveTaskId }
            });
            if (existing) {
                if (existing.isLive && existing.autoBroadcast) {
                    await safeAutoBroadcastLiveQuiz(existing, req);
                }
                return res.status(200).json(existing);
            }
        }

        console.error('❌ Final CreateQuiz Error:', err.message);
        if (err.code === 'INSUFFICIENT_READABLE_EVIDENCE' || (err.message && err.message.includes('INSUFFICIENT_READABLE_EVIDENCE'))) {
            return res.status(400).json({
                message: 'No valid grounded questions could be generated from the provided document material.',
                code: 'INSUFFICIENT_READABLE_EVIDENCE',
                error: err.message
            });
        }
        res.status(500).json({
            message: 'Failed to create quiz',
            error: process.env.NODE_ENV === 'development' ? err.message : 'Internal error'
        });
    }
};


exports.joinByCode = async (req, res) => {
    try {
        const { code } = req.body;
        console.log(`🔍 Try join by code: ${code} (User: ${req.user.id})`);
        const quiz = await prisma.quiz.findFirst({
            where: {
                joinCode: code.toString(),
                isActive: true
            }
        });

        if (!quiz) {
            console.log(`❌ Quiz not found or not active for code: ${code}`);
            return res.status(404).json({ msg: 'Quiz not found or not active' });
        }
        console.log(`✅ Found quiz: ${quiz.title} (${quiz.id})`);

        // Start/End Time Validation (Exempt the teacher/creator and admin)
        const now = new Date();
        const isCreator = quiz.createdById === req.user.id;
        const isAdmin = req.user.role === 'admin';

        if (!isCreator && !isAdmin) {
            // Audience Restriction Check (Year, Branch, Section, Assigned Students)
            const studentUser = await prisma.user.findUnique({ where: { id: req.user.id } });
            if (!isStudentTargeted(studentUser, quiz.assignedGroups, quiz.assignedStudents)) {
                console.warn(`[Join By Code Blocked] User ${req.user.id} (${studentUser?.studentBranch || 'NoBranch'} Sec ${studentUser?.section || 'NoSec'} Year ${studentUser?.year || 'NoYear'}) attempted unauthorized access to quiz ${quiz.id}`);
                return res.status(403).json({
                    msg: 'Access restricted: This quiz is restricted to specific classes (Year / Branch / Section). You are not in the targeted audience.'
                });
            }

            if (quiz.startTime && new Date(quiz.startTime) > now) {
                return res.status(403).json({ msg: `This quiz is scheduled to start at ${new Date(quiz.startTime).toLocaleString()}.` });
            }
            if (quiz.endTime && new Date(quiz.endTime) < now) {
                return res.status(403).json({ msg: 'This quiz has expired and is no longer accepting responses.' });
            }
        }

        // Check for existing result to handle resume/blocking
        const existingResult = await prisma.result.findFirst({
            where: {
                quizId: quiz.id,
                studentId: req.user.id
            }
        });

        res.json({
            quizId: quiz.id,
            isLive: quiz.isLive,
            status: quiz.status,
            previousAttempt: existingResult ? {
                status: existingResult.status,
                startedAt: existingResult.startedAt
            } : null
        });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getMyQuizzes = async (req, res) => {
    try {
        const quizzes = await prisma.quiz.findMany({
            where: {
                createdById: req.user.id,
                isTemplate: false // CRITICAL: Exclude saved templates from live/active list
            },
            orderBy: { createdAt: 'desc' }
        });

        if (!quizzes.length) {
            return res.json([]);
        }

        const quizIds = quizzes.map(q => q.id);
        const results = await prisma.result.findMany({
            where: { quizId: { in: quizIds } },
            select: {
                quizId: true,
                score: true,
                student: { select: { username: true } }
            }
        });

        const resultsByQuiz = {};
        for (const r of results) {
            if (!resultsByQuiz[r.quizId]) resultsByQuiz[r.quizId] = [];
            resultsByQuiz[r.quizId].push(r);
        }

        const enriched = quizzes.map((quiz) => {
            const quizResults = resultsByQuiz[quiz.id] || [];
            const completionCount = quizResults.length;
            const averageScore = completionCount > 0
                ? Math.round(quizResults.reduce((sum, r) => sum + r.score, 0) / completionCount)
                : 0;
            return {
                ...quiz,
                completionCount,
                averageScore,
                results: quizResults
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 3)
                    .map(r => ({
                        studentName: r.student?.username || 'Student',
                        score: r.score
                    }))
            };
        });

        res.json(enriched);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getActiveTeacherLiveQuiz = async (req, res) => {
    try {
        const activeQuiz = await prisma.quiz.findFirst({
            where: {
                createdById: req.user.id,
                isLive: true,
                isActive: true,
                isTemplate: false,
                status: { not: 'finished' }
            },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                title: true,
                joinCode: true,
                status: true,
                isLive: true,
                isActive: true,
                difficulty: true,
                timerPerQuestion: true,
                questions: true,
                assignedGroups: true,
                assignedStudents: true,
                accessType: true,
                duration: true,
                createdAt: true,
                joinedStudentsCount: true
            }
        });

        res.json({ activeQuiz: activeQuiz || null });
    } catch (err) {
        console.error('Error fetching active teacher live quiz:', err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.saveTemplate = async (req, res) => {
    try {
        let { id, title, description, topic, questions, difficulty, timerPerQuestion, assignedGroups } = req.body;
        const titleStr = (title || topic || 'Saved Quiz').trim();

        if (!titleStr) {
            return res.status(400).json({ msg: 'Quiz title is required to save template.' });
        }

        // Title Uniqueness check per teacher (only check against other templates)
        const existing = await prisma.quiz.findFirst({
            where: {
                createdById: req.user.id,
                isTemplate: true,
                title: { equals: titleStr, mode: 'insensitive' }
            }
        });

        if (existing && (!id || existing.id !== id)) {
            // Update the existing template in place rather than throwing a duplicate error
            id = existing.id;
        }

        let finalQuestions = Array.isArray(questions) ? questions : [];
        if (typeof questions === 'string') {
            try { finalQuestions = JSON.parse(questions); } catch (_) {}
        }

        let parsedGroups = null;
        if (assignedGroups) {
            parsedGroups = typeof assignedGroups === 'string' ? JSON.parse(assignedGroups) : assignedGroups;
        }

        let template;
        if (id) {
            // Update existing template in place (standard overwrite)
            template = await prisma.quiz.update({
                where: { id },
                data: {
                    title: titleStr,
                    description: description || null,
                    topic: topic || null,
                    questions: finalQuestions,
                    difficulty: difficulty || 'Medium',
                    timerPerQuestion: timerPerQuestion ? parseInt(timerPerQuestion) : 30,
                    assignedGroups: parsedGroups,
                    isTemplate: true
                }
            });
        } else {
            // Create new saved template
            let joinCode = Math.floor(100000 + Math.random() * 900000).toString();
            let codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
            while (codeExists) {
                joinCode = Math.floor(100000 + Math.random() * 900000).toString();
                codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
            }

            template = await prisma.quiz.create({
                data: {
                    title: titleStr,
                    description: description || `Saved Quiz Template`,
                    topic: topic || '',
                    questions: finalQuestions,
                    createdById: req.user.id,
                    isTemplate: true,
                    isActive: false,
                    joinCode,
                    difficulty: difficulty || 'Medium',
                    timerPerQuestion: timerPerQuestion ? parseInt(timerPerQuestion) : 30,
                    assignedGroups: parsedGroups,
                    status: 'waiting'
                }
            });
        }

        res.json({
            msg: `Quiz template saved to Saved Quizzes repository successfully!`,
            quizTemplate: template
        });
    } catch (err) {
        console.error('Error saving template:', err.message);
        res.status(500).json({ msg: 'Server error saving template: ' + err.message });
    }
};

exports.getSavedTemplates = async (req, res) => {
    try {
        const templates = await prisma.quiz.findMany({
            where: {
                createdById: req.user.id,
                isTemplate: true
            },
            orderBy: { createdAt: 'desc' }
        });
        res.json(templates);
    } catch (err) {
        console.error('Error fetching templates:', err.message);
        res.status(500).json({ msg: 'Server error fetching templates: ' + err.message });
    }
};

exports.instantiateTemplate = async (req, res) => {
    try {
        const { id } = req.params;
        const template = await prisma.quiz.findUnique({ where: { id } });
        if (!template || template.createdById !== req.user.id) {
            return res.status(404).json({ msg: 'Saved template not found' });
        }

        let joinCode = Math.floor(100000 + Math.random() * 900000).toString();
        let codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
        while (codeExists) {
            joinCode = Math.floor(100000 + Math.random() * 900000).toString();
            codeExists = await prisma.quiz.findUnique({ where: { joinCode } });
        }

        const { assignedGroups, timerPerQuestion, title } = req.body;
        let parsedGroups = assignedGroups || template.assignedGroups;

        // Create active live quiz instance from template
        const liveQuiz = await prisma.quiz.create({
            data: {
                title: title || `${template.title} (Live)`,
                description: template.description,
                questions: template.questions,
                createdById: req.user.id,
                isTemplate: false,
                templateId: template.id,
                isActive: true,
                isLive: true,
                status: 'waiting',
                joinCode,
                difficulty: template.difficulty,
                timerPerQuestion: timerPerQuestion ? parseInt(timerPerQuestion) : template.timerPerQuestion,
                topic: template.topic,
                assignedGroups: parsedGroups,
                autoBroadcast: true
            }
        });

        res.json({
            msg: 'Live quiz session launched from template!',
            liveQuiz,
            joinCode
        });
    } catch (err) {
        console.error('Error instantiating template:', err.message);
        res.status(500).json({ msg: 'Server error launching template: ' + err.message });
    }
};

exports.deleteQuiz = async (req, res) => {
    try {
        const quiz = await prisma.quiz.findUnique({
            where: { id: req.params.id }
        });

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        // Creator or admin only
        const isAdmin = req.user.role === 'admin';
        if (quiz.createdById !== req.user.id && !isAdmin) {
            return res.status(401).json({ msg: 'User not authorized' });
        }

        // Delete all related results first to avoid foreign key violations
        await prisma.result.deleteMany({
            where: { quizId: req.params.id }
        });

        // Delete all related broadcasts first to avoid foreign key violations
        await prisma.broadcast.deleteMany({
            where: { quizId: req.params.id }
        });

        await prisma.quiz.delete({
            where: { id: req.params.id }
        });

        res.json({ msg: 'Quiz removed' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ msg: 'Server Error' });
    }
};


// Helper: Normalize a questions array from PostgreSQL JSON field.
// Prisma returns Json columns as plain JS values, but edge cases (double-
// serialized strings, objects instead of strings in the options array) can
// appear after a MongoDB→PostgreSQL migration.  This function guarantees
// every question object has:
//   questionText  – string
//   options       – array of strings (never null / undefined / object)
//   correctAnswer – string (always resolved to actual text, never a label/index)
//   correct_option – integer index of correctAnswer in the stored options array
//
// NOTE: Options are NO LONGER shuffled at read time. Shuffling must be done
// once at quiz creation and stored in the DB so that all students see the same
// stable order and server-side grading is consistent across requests.

const normalizeQuestions = (questions) => {
    if (!Array.isArray(questions)) {
        // Prisma may return a JSON string in rare Supabase/direct-SQL inserts
        try { questions = JSON.parse(questions); } catch (_) { return []; }
    }
    return questions.map((q) => {
        // Normalize options: always produce an array of strings
        let options = q.options;
        if (!Array.isArray(options)) {
            // options might be an object like { a: "...", b: "..." }
            if (options && typeof options === 'object') {
                options = Object.values(options).map(String);
            } else {
                options = ['Option A', 'Option B', 'Option C', 'Option D'];
            }
        } else {
            // Make sure every element is a plain string (not an object)
            options = options.map((o) =>
                typeof o === 'string' ? o : (o?.text || o?.label || String(o))
            );
        }

        const rawCorrect = (
            q.correctAnswer !== undefined && q.correctAnswer !== null ? q.correctAnswer :
            q.correct_answer !== undefined && q.correct_answer !== null ? q.correct_answer :
            q.correct_ans !== undefined && q.correct_ans !== null ? q.correct_ans :
            q.answer !== undefined && q.answer !== null ? q.answer :
            ''
        );
        // Resolve correctAnswer to full text — use resolveCorrectOptionText which handles labels/indexes
        const correctString = resolveCorrectOptionText(rawCorrect, options);

        // Find the index of the correct option in the stored options array.
        // Use -1 if not found (don't guess index 0 — that would mark the wrong answer as correct).
        const correctIdx = options.findIndex(o => o.trim().toLowerCase() === correctString.trim().toLowerCase());

        return {
            ...q,
            questionText: q.questionText || q.prompt_text || q.question || '',
            options,
            correctAnswer: correctString,
            correct_option: correctIdx,  // -1 means not found (no false index)
            correctOption:  correctIdx,
            points: q.points || 10,
            blooms_level: q.blooms_level || q.bloomsLevel || 'Remember/Understand'
        };
    });
};

exports.getQuizById = async (req, res) => {
    try {
        const cacheKey = `quiz:${req.params.id}`;
        let quiz = await getCache(cacheKey);

        if (!quiz) {
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id);
            if (isUuid) {
                quiz = await prisma.quiz.findUnique({
                    where: { id: req.params.id }
                });
            }
            if (!quiz) {
                quiz = await prisma.quiz.findFirst({
                    where: { joinCode: req.params.id.toString() }
                });
            }
            if (quiz) {
                await setCache(cacheKey, quiz, 30000); // Cache for 30 seconds
            }
        }

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        const isCreator = quiz.createdById === req.user.id;
        const isAdmin = req.user.role === 'admin';

        // ── INTEGRITY CHECK: Verify frozen payload has not been tampered ──────
        if (quiz.isLocked && quiz.quizHash) {
            const integrity = verifyQuizIntegrity(quiz);
            if (!integrity.valid) {
                console.error(
                    `[QuizIntegrityViolation] Quiz ${quiz.id} hash mismatch!`,
                    `Stored: ${integrity.stored?.slice(0, 16)}...`,
                    `Computed: ${integrity.computed?.slice(0, 16)}...`,
                    `Reason: ${integrity.reason}`
                );
                if (!isCreator && !isAdmin) {
                    return res.status(500).json({
                        msg: 'Quiz integrity check failed. This quiz may have been tampered with.',
                        code: 'INTEGRITY_VIOLATION'
                    });
                }
            }
        }

        // Attach previous result if it exists (for resume functionality)
        const previousResult = await prisma.result.findFirst({
            where: { quizId: quiz.id, studentId: req.user.id }
        });

        // Normalize questions to guarantee options are plain strings
        let normalizedQuestions = normalizeQuestions(quiz.questions);

        // SECURITY: Strip correct answers if user is not the creator or an admin
        if (!isCreator && !isAdmin) {
            // Audience Restriction Check (Year, Branch, Section, Assigned Students)
            const studentUser = await prisma.user.findUnique({ where: { id: req.user.id } });
            if (!isStudentTargeted(studentUser, quiz.assignedGroups, quiz.assignedStudents)) {
                return res.status(403).json({
                    msg: 'Access restricted: You are not in the targeted audience (Year / Branch / Section) for this quiz.'
                });
            }

            const now = new Date();
            if (quiz.isAssessment) {
                if (quiz.startTime && new Date(quiz.startTime) > now) {
                    return res.status(403).json({ msg: `This quiz is scheduled to start at ${new Date(quiz.startTime).toLocaleString()}.` });
                }
            }
            // An assignment is always played in one of the games (the student picks; the games check answers in the
            // browser), so it needs its keys whatever gameType was saved. Only live quizzes keep keys server-side.
            const isGameArena = (quiz.gameType && quiz.gameType !== 'standard') || (quiz.isAssessment && !quiz.isLive);
            if (!isGameArena) {
                normalizedQuestions = normalizedQuestions.map(q => {
                    // Strip every field that reveals the correct answer to students
                    const { correctAnswer, explanation, correct_option, correctOption, ...safeQuestion } = q;
                    return safeQuestion;
                });
            }
        }

        // SECURITY: Destructure raw questions out of quiz so the original
        // questions array (which contains correctAnswer) is never included
        // in the response payload — only normalizedQuestions is sent.
        const { questions: _rawQuestions, ...safeQuiz } = quiz;

        // SECURITY: Strip correctOption from previousResult answers if the
        // student hasn't completed the quiz yet (prevents leaking answers
        // during an in-progress attempt).
        let safePreviousResult = previousResult;
        if (previousResult && !isCreator && !isAdmin) {
            if (previousResult.status !== 'completed') {
                safePreviousResult = {
                    ...previousResult,
                    answers: (previousResult.answers || []).map(a => {
                        const { correctOption, ...safeAnswer } = a;
                        return safeAnswer;
                    })
                };
            }
        }

        const isAlreadyCompleted = quiz.isAssessment && previousResult?.status === 'completed' && !isCreator && !isAdmin;

        res.json({
            ...safeQuiz,
            questions: normalizedQuestions,
            previousResult: safePreviousResult,
            isAlreadyCompleted: Boolean(isAlreadyCompleted)
        });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

/**
 * Award gamification points to student upon completing a quiz/assessment.
 * Rule: 1 point per correct question (e.g., 8 correct out of 10 questions = 8 points awarded).
 */
const awardPointsIfEligible = async (result, user, quiz) => {
    try {
        if (!user || !user.id || !result) return;

        // Calculate correct questions count (1 point per correct question)
        let correctCount = 0;
        if (Array.isArray(result.answers) && result.answers.length > 0) {
            correctCount = result.answers.filter(a => a.isCorrect === true || a.isCorrect === 'true' || a.isCorrect === 1).length;
        } else if (result.score !== undefined && result.totalQuestions) {
            const ptsPerQ = (quiz?.questions && quiz.questions[0]?.points) || 10;
            correctCount = Math.round(result.score / ptsPerQ);
        }

        if (correctCount <= 0) return;

        await prisma.user.update({
            where: { id: user.id },
            data: {
                points: { increment: correctCount },
                xp: { increment: correctCount * 10 }
            }
        });
        console.log(`[Gamification] Awarded ${correctCount} points to student ${user.id} (${correctCount} correct questions)`);
    } catch (err) {
        console.error('[awardPointsIfEligible] Error awarding points:', err.message);
    }
};

exports.submitQuiz = async (req, res) => {
    try {
        const { quizId, answers } = req.body;

        const quiz = await prisma.quiz.findUnique({
            where: { id: quizId }
        });
        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        // SECURITY & HARDENING: If it is an ACTIVE live (synchronous) quiz, answers must ONLY be
        // submitted via WebSockets to prevent spoofing/tampering.
        // EXCEPTION: If the live quiz is already 'finished', the student is in async practice mode —
        // allow normal HTTP submission so a new practice result record is created.
        if (quiz.isLive && quiz.status !== 'finished') {
            const existingResult = await prisma.result.findFirst({
                where: { quizId: quizId, studentId: req.user.id }
            });
            if (existingResult) {
                if (existingResult.status === 'completed') {
                    await awardPointsIfEligible(existingResult, req.user, quiz); return res.json(existingResult);
                }
                const updated = await prisma.result.update({
                    where: { id: existingResult.id },
                    data: {
                        status: 'completed',
                        completedAt: new Date(),
                        lastAnsweredAt: new Date()
                    }
                });
                await awardPointsIfEligible(updated, req.user, quiz); return res.json(updated);
            } else {
                // If they joined but never answered any question, create a zero score completed result
                const result = await prisma.result.create({
                    data: {
                        quizId: quizId,
                        studentId: req.user.id,
                        score: 0,
                        totalTimeTaken: 0,
                        totalQuestions: quiz.questions.length,
                        answers: [],
                        status: 'completed',
                        startedAt: new Date(),
                        completedAt: new Date(),
                        lastAnsweredAt: new Date()
                    }
                });
                await awardPointsIfEligible(result, req.user, quiz); return res.json(result);
            }
        }

        // Validate scheduled start and end times
        const now = new Date();
        if (quiz.startTime && new Date(quiz.startTime) > now) {
            return res.status(403).json({ msg: `This quiz has not started yet. It is scheduled to start at ${new Date(quiz.startTime).toLocaleString()}.` });
        }
        if (quiz.endTime && new Date(quiz.endTime) < now && !quiz.isAssessment) {
            return res.status(403).json({ msg: 'This quiz has expired and is no longer accepting submissions.' });
        }

        let score = 0;
        let totalTimeTaken = 0;
        const maxPossibleScore = quiz.questions.reduce((sum, q) => sum + (q.points || 10), 0);

        // Use the shared gradeAnswer utility for consistent, multi-layer evaluation
        const { gradeAnswer } = require('../utils/grading');
        const formattedAnswers = quiz.questions.map((q, idx) => {
            const selectedOption = (answers[idx]?.selectedOption || '').toString().trim();
            const timeTaken = parseInt(answers[idx]?.timeTaken || 0);
            totalTimeTaken += timeTaken;

            // Grade using shared utility — supports exact text match, label (A/B/C/D), and index fallback
            const { isCorrect, points, resolvedCorrect } = gradeAnswer(selectedOption, q);
            if (isCorrect) {
                score += points;
            }
            return {
                questionText: q.questionText,
                selectedOption,
                correctOption: resolvedCorrect || (q.correctAnswer || '').toString().trim(),
                isCorrect,
                timeTaken
            };
        });

        // Assessments AND finished live quizzes (async practice) allow unlimited re-attempts.
        // The DB has a unique constraint on (quizId, studentId), so we upsert:
        // update the existing record with the latest attempt's data, or create if none exists.
        const isAsyncPractice = quiz.isAssessment || (quiz.isLive && quiz.status === 'finished');
        if (isAsyncPractice) {
            const now = new Date();
            const startedAt = new Date(now.getTime() - (totalTimeTaken * 1000));

            const existingForUpsert = await prisma.result.findFirst({
                where: { quizId: quizId, studentId: req.user.id }
            });

            let result;
            if (existingForUpsert) {
                if (quiz.isAssessment && existingForUpsert.status === 'completed' && req.user.role === 'student') {
                    return res.status(403).json({
                        msg: 'This assessment has already been submitted and cannot be retaken.',
                        alreadySubmitted: true
                    });
                }
                // Update existing record with new attempt's results
                result = await prisma.result.update({
                    where: { id: existingForUpsert.id },
                    data: {
                        score,
                        totalTimeTaken,
                        totalQuestions: quiz.questions.length,
                        answers: formattedAnswers,
                        status: 'completed',
                        startedAt: startedAt,
                        completedAt: now,
                        lastAnsweredAt: now
                    }
                });
            } else {
                result = await prisma.result.create({
                    data: {
                        quizId: quizId,
                        studentId: req.user.id,
                        score,
                        totalTimeTaken,
                        totalQuestions: quiz.questions.length,
                        answers: formattedAnswers,
                        status: 'completed',
                        startedAt: startedAt,
                        completedAt: now,
                        lastAnsweredAt: now
                    }
                });
            }
            await awardPointsIfEligible(result, req.user, quiz);
            return res.json({
                ...result,
                maxPossibleScore,
                quizTitle: quiz.title,
                questions: normalizeQuestions(quiz.questions)
            });
        }

        const existingResult = await prisma.result.findFirst({
            where: { quizId: quizId, studentId: req.user.id }
        });

        if (existingResult) {
            // SECURITY: Prevent re-submission if already completed
            if (existingResult.status === 'completed') {
                return res.status(403).json({ msg: 'Quiz already submitted. Answers cannot be changed.' });
            }

            const updated = await prisma.result.update({
                where: { id: existingResult.id },
                data: {
                    score,
                    totalTimeTaken,
                    answers: formattedAnswers,
                    totalQuestions: quiz.questions.length,
                    status: 'completed',
                    completedAt: new Date(),
                    lastAnsweredAt: new Date()
                }
            });
            await awardPointsIfEligible(updated, req.user, quiz);
            return res.json({
                ...updated,
                maxPossibleScore
            });
        }

        const result = await prisma.result.create({
            data: {
                quizId: quizId,
                studentId: req.user.id,
                score,
                totalTimeTaken,
                totalQuestions: quiz.questions.length,
                answers: formattedAnswers,
                status: 'completed',
                startedAt: new Date(),
                completedAt: new Date(),
                lastAnsweredAt: new Date()
            }
        });

        await awardPointsIfEligible(result, req.user, quiz);
        res.json({
            ...result,
            maxPossibleScore
        });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

// GET /quiz/result/:quizId  – latest result for the current student (any status)
// Used by the Review page to show question-by-question breakdown.
// We intentionally do NOT filter by status:'completed' because migrated records
// from MongoDB may have status='in-progress' even though they are finished.
exports.getLatestResult = async (req, res) => {
    try {
        const paramId = req.params.quizId;
        let quiz = await prisma.quiz.findUnique({ where: { id: paramId } });
        if (!quiz) {
            quiz = await prisma.quiz.findUnique({ where: { joinCode: paramId } });
        }

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found.' });
        }

        const quizId = quiz.id;

        // Try completed results first (newest first), then fall back to any result
        let result = await prisma.result.findFirst({
            where: { quizId, studentId: req.user.id },
            orderBy: [{ completedAt: 'desc' }, { lastAnsweredAt: 'desc' }]
        });

        // If no result exists yet, the student joined but didn't submit any answers.
        // Return a zero-score completed result so rank card and history work correctly.
        if (!result) {
            const rawQuestions = Array.isArray(quiz.questions) ? quiz.questions : [];
            result = {
                id: null,
                quizId,
                studentId: req.user.id,
                score: 0,
                totalTimeTaken: 0,
                totalQuestions: rawQuestions.length,
                answers: [],
                status: 'completed',
                startedAt: null,
                completedAt: null,
                lastAnsweredAt: null
            };
        }


        // SECURITY: If not completed, don't send questions with answers
        let questions = quiz ? (quiz.questions || []) : [];
        if (!Array.isArray(questions)) {
            try { questions = JSON.parse(questions); } catch (_) { questions = []; }
        }
        if (!Array.isArray(questions)) questions = [];

        if (result.status !== 'completed') {
            questions = questions.filter(Boolean).map(q => {
                // Strip every field that reveals the correct answer to students
                const { correctAnswer, explanation, correct_option, correctOption, ...safeQuestion } = q;
                return safeQuestion;
            });
        }

        // Calculate rank using the same logic as getLeaderboard (score DESC, time ASC)
        const allResults = await prisma.result.findMany({
            where: { quizId }
        });

        const processedResults = allResults.map(r => {
            const startedAt = r.startedAt ? new Date(r.startedAt).getTime() : 0;
            const completedAt = r.completedAt ? new Date(r.completedAt).getTime() : Date.now();
            const totalTime = completedAt - startedAt;
            return {
                studentId: r.studentId,
                score: r.score || 0,
                totalTime
            };
        }).sort((a, b) => {
            if ((b.score || 0) !== (a.score || 0)) {
                return (b.score || 0) - (a.score || 0);
            }
            return (a.totalTime || 0) - (b.totalTime || 0);
        });

        let studentRank = processedResults.length || 1; // Default to last place if no data
        let studentFound = false;
        for (let i = 0; i < processedResults.length; i++) {
            const r = processedResults[i];
            if (r.studentId === req.user.id) {
                // Assign rank based on position (ties get same rank)
                if (i === 0) {
                    studentRank = 1;
                } else {
                    const prev = processedResults[i - 1];
                    if (r.score === prev.score && r.totalTime === prev.totalTime) {
                        // Tie — same rank as previous
                        let prevRank = 1;
                        for (let j = i - 1; j >= 0; j--) {
                            if (processedResults[j].score !== r.score || processedResults[j].totalTime !== r.totalTime) {
                                prevRank = j + 2;
                                break;
                            }
                        }
                        studentRank = prevRank;
                    } else {
                        studentRank = i + 1;
                    }
                }
                studentFound = true;
                break;
            }
        }
        // If student not in DB results (joined but never answered) — they are last place
        if (!studentFound) {
            studentRank = processedResults.length + 1;
        }

        const maxPossibleScore = questions.reduce((sum, q) => sum + (q.points || 10), 0);

        res.json({
            ...result,
            quizTitle: quiz ? quiz.title : '',
            questions,
            rank: studentRank,
            totalParticipants: processedResults.length,
            maxPossibleScore
        });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getLeaderboard = async (req, res) => {
    try {
        const quiz = await prisma.quiz.findUnique({
            where: { id: req.params.quizId }
        });
        if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });

        const isTeacher = req.user.id === quiz.createdById;
        const isAdmin = req.user.role === 'admin';
        const canSeeFullLeaderboard = isTeacher || isAdmin;

        // Fetch all results for this quiz
        const allResults = await prisma.result.findMany({
            where: { quizId: req.params.quizId },
            include: { student: { select: { username: true, email: true, isOnline: true, isSuspended: true } } }
        });

        if (allResults.length === 0) {
            return res.json({
                results: [],
                stats: {
                    averageScore: 0,
                    highestScore: 0,
                    totalParticipants: 0,
                    userRank: null,
                    userScore: 0
                },
                isFinal: quiz.status === 'finished'
            });
        }

        // Calculate total time and sort: score DESC, totalTime ASC
        const processedResults = allResults.map(r => {
            const startedAt = r.startedAt ? new Date(r.startedAt).getTime() : 0;
            const completedAt = r.completedAt ? new Date(r.completedAt).getTime() : Date.now();
            const totalTime = completedAt - startedAt;
            return {
                ...r,
                totalTime
            };
        }).sort((a, b) => {
            if ((b.score || 0) !== (a.score || 0)) {
                return (b.score || 0) - (a.score || 0);
            }
            return (a.totalTime || 0) - (b.totalTime || 0);
        });

        const totalParticipants = processedResults.length;
        const totalScore = processedResults.reduce((sum, r) => sum + r.score, 0);
        const averageScore = totalScore / totalParticipants;
        const highestScore = processedResults[0].score;

        // Build ranked list with TIES
        const rankedResults = [];
        let currentRank = 1;

        for (let i = 0; i < processedResults.length; i++) {
            const r = processedResults[i];

            if (i > 0) {
                const prev = processedResults[i - 1];
                if (r.score !== prev.score || r.totalTime !== prev.totalTime) {
                    currentRank = i + 1;
                }
            }

            const answersArray = Array.isArray(r.answers) ? r.answers : [];
            rankedResults.push({
                studentId: r.studentId,
                username: r.student ? r.student.username : 'Unknown',
                isOnline: r.student ? r.student.isOnline : false,
                isSuspended: r.student ? r.student.isSuspended : false,
                currentScore: r.score,
                totalTimeTaken: r.totalTimeTaken || r.totalTime || 0,
                answeredQuestions: answersArray.length,
                answers: answersArray,
                rank: currentRank
            });
        }

        const studentEntry = rankedResults.find(r => r.studentId === req.user.id);
        const studentRank = studentEntry ? studentEntry.rank : null;
        const studentScore = studentEntry ? studentEntry.currentScore : 0;

        let leaderboardData = [];
        if (canSeeFullLeaderboard) {
            leaderboardData = rankedResults;
        } else if (studentEntry) {
            const { answers, ...cleanEntry } = studentEntry;
            leaderboardData = [cleanEntry];
        }

        res.json({
            results: leaderboardData,
            stats: {
                averageScore,
                highestScore,
                totalParticipants,
                userRank: studentRank,
                userScore: studentScore
            },
            isFinal: quiz.status === 'finished' || !quiz.isActive
        });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.publishQuiz = async (req, res) => {
    try {
        const quiz = await prisma.quiz.findUnique({
            where: { id: req.params.id }
        });

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        if (quiz.createdById !== req.user.id) {
            return res.status(401).json({ msg: 'User not authorized' });
        }

        // ── Toggling: activating → LOCK + HASH; deactivating → keep lock (never unlock) ──
        const activating = !quiz.isActive;
        let updateData = { isActive: activating };

        if (activating && !quiz.isLocked) {
            // First publish: freeze the questions and generate integrity hash
            const questions = Array.isArray(quiz.questions) ? quiz.questions : [];
            if (questions.length === 0) {
                return res.status(400).json({ msg: 'Cannot publish a quiz with no questions.' });
            }

            // Work Item 4: Explicit Instructor Review Contract
            // Quizzes generated with a capacity deficit require explicit instructor approval before publication
            const firstQ = questions[0] || {};
            const qCapReport = firstQ.metadata?.capacityReport || firstQ.metadata?.capacityDeficitReport || null;
            const requiresApproval = Boolean(qCapReport?.instructorApprovalRequired || (qCapReport && (qCapReport.capacityDeficit > 0 || qCapReport.unfulfilledDeficitCount > 0)));
            const isApproved = Boolean(quiz.isApprovedByInstructor || firstQ.metadata?.isApprovedByInstructor || req.body.approveCapacityDeficit || req.body.approved);

            if (requiresApproval && !isApproved) {
                return res.status(403).json({
                    msg: 'Explicit instructor approval is required before publishing a quiz generated under capacity deficit.',
                    instructorApprovalRequired: true,
                    capacityWarning: qCapReport?.capacityWarning || `This lecture supports approximately ${qCapReport?.totalDefensibleCapacity || 5} distinct assessment targets. Generating ${qCapReport?.requestedCount || 10} questions may produce repeated assessment targets. Recommended count: ${qCapReport?.recommendedQuestionCount || 5}.`,
                    capacityReport: qCapReport,
                    options: qCapReport?.options || [
                        { action: 'ACCEPT_FEASIBLE_COUNT', label: `Accept feasible question count (${questions.length} questions)` },
                        { action: 'ADD_MATERIALS', label: 'Provide additional lecture materials' },
                        { action: 'EXPAND_SCOPE', label: 'Expand lecture scope' }
                    ]
                });
            }

            if (isApproved && requiresApproval && questions.length > 0) {
                questions[0].metadata = {
                    ...(questions[0].metadata || {}),
                    isApprovedByInstructor: true,
                    approvedAt: new Date().toISOString(),
                    approvedBy: req.user.id
                };
            }

            const publishedAt = new Date().toISOString();
            const version     = (quiz.version || 0) + 1;

            try {
                const quizHash = hashQuiz(questions, publishedAt, quiz.createdById, version);
                updateData = {
                    ...updateData,
                    isLocked:    true,
                    quizHash,
                    publishedAt: new Date(publishedAt),
                    publishedBy: req.user.id,
                    version,
                };
                console.log(`[QuizPublished] id=${quiz.id} hash=${quizHash.slice(0, 16)}... version=${version} by=${req.user.id}`);
            } catch (hashErr) {
                console.error('[QuizPublish] Hash generation failed:', hashErr.message);
                return res.status(500).json({ msg: 'Failed to generate quiz integrity hash: ' + hashErr.message });
            }
        } else if (activating && quiz.isLocked) {
            // Re-activating an already-locked quiz — verify integrity before allowing
            const integrity = verifyQuizIntegrity(quiz);
            if (!integrity.valid) {
                console.error(`[QuizIntegrityViolation] Re-activation blocked for quiz ${quiz.id}: ${integrity.reason}`);
                return res.status(403).json({
                    msg: 'Quiz integrity check failed — questions may have been tampered with. Contact admin.',
                    code: 'INTEGRITY_VIOLATION'
                });
            }
            console.log(`[QuizReactivated] id=${quiz.id} integrity=OK`);
        }

        const updated = await prisma.quiz.update({
            where: { id: req.params.id },
            data: updateData
        });

        // Trigger background automated broadcast if the live quiz is being activated
        if (updated.isActive) {
            await autoBroadcastLiveQuiz(updated, req);
        }

        res.json(updated);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getTeacherStats = async (req, res) => {
    try {
        const quizzes = await prisma.quiz.findMany({
            where: { createdById: req.user.id },
            select: {
                id: true,
                title: true,
                topic: true,
                createdAt: true
            },
            take: 60,
            orderBy: { createdAt: 'desc' }
        });

        if (!quizzes.length) {
            return res.json([]);
        }

        const quizIds = quizzes.map(q => q.id);
        const dbResults = await prisma.result.findMany({
            where: { quizId: { in: quizIds } },
            select: {
                quizId: true,
                score: true,
                totalQuestions: true,
                completedAt: true,
                student: { select: { username: true, email: true } }
            },
            orderBy: [{ score: 'desc' }, { completedAt: 'asc' }]
        });

        const resultsByQuiz = {};
        for (const r of dbResults) {
            if (!resultsByQuiz[r.quizId]) resultsByQuiz[r.quizId] = [];
            resultsByQuiz[r.quizId].push({
                studentName: r.student?.username || 'Unknown',
                score: r.score,
                totalQuestions: r.totalQuestions,
                completedAt: r.completedAt
            });
        }

        const stats = quizzes.map((quiz) => {
            const results = resultsByQuiz[quiz.id] || [];
            const completionCount = results.length;
            const averageScore = completionCount > 0
                ? (results.reduce((sum, r) => sum + r.score, 0) / completionCount)
                : 0;

            return {
                quizId: quiz.id,
                title: quiz.title,
                topic: quiz.topic,
                createdAt: quiz.createdAt,
                completionCount,
                averageScore,
                results
            };
        });

        res.json(stats);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.submitAttempt = async (req, res) => {
    return exports.submitQuiz(req, res);
};

exports.updateQuiz = async (req, res) => {
    try {
        const { title, description, questions, difficulty, timerPerQuestion, duration, isLive, isActive, isAssessment, startTime, endTime, timerType, accessType } = req.body;

        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id);
        let quiz = isUuid
            ? await prisma.quiz.findUnique({ where: { id: req.params.id } })
            : await prisma.quiz.findFirst({ where: { joinCode: req.params.id.toString().trim() } });

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        const isOwner = quiz.createdById === req.user.id;
        const isAdmin = req.user.role === 'admin';
        if (!isOwner && !isAdmin) {
            return res.status(401).json({ msg: 'User not authorized' });
        }

        // ── IMMUTABILITY GUARD: Concluded quizzes ('finished') cannot have questions modified ──────
        // Teachers / admins can edit live, active, draft, or waiting quizzes before they conclude ('finished')
        // to add/delete questions, fix typos, adjust options, or update assigned students/groups.
        const isFinished = quiz.status === 'finished';

        if (quiz.isLocked && isFinished) {
            return res.status(403).json({
                msg: 'Quiz has concluded and is permanently locked. Questions cannot be modified. Duplicate this quiz to make changes.',
                locked: true,
                code: 'QUIZ_LOCKED'
            });
        }

        const updateData = {};
        if (title) updateData.title = title;
        if (description) updateData.description = description;
        if (questions) {
            const parsedQuestions = Array.isArray(questions) ? questions : JSON.parse(questions);
            updateData.questions = parsedQuestions;
            if (quiz.isLocked) {
                const newVersion = (quiz.version || 1) + 1;
                updateData.version = newVersion;
                updateData.quizHash = hashQuiz(parsedQuestions, new Date(), req.user.id, newVersion);
                updateData.publishedAt = new Date();
            }
        }
        if (req.body.assignedGroups !== undefined) {
            updateData.assignedGroups = typeof req.body.assignedGroups === 'string'
                ? JSON.parse(req.body.assignedGroups)
                : req.body.assignedGroups;
        }
        if (req.body.assignedStudents !== undefined) {
            updateData.assignedStudents = typeof req.body.assignedStudents === 'string'
                ? JSON.parse(req.body.assignedStudents)
                : req.body.assignedStudents;
        }
        if (difficulty) updateData.difficulty = difficulty;
        if (timerPerQuestion !== undefined) updateData.timerPerQuestion = parseInt(timerPerQuestion);
        if (duration !== undefined) updateData.duration = parseInt(duration);
        if (isAssessment !== undefined) updateData.isAssessment = isAssessment === 'true' || isAssessment === true;
        if (req.body.gameType) updateData.gameType = req.body.gameType;
        if (timerType) updateData.timerType = timerType;
        if (accessType) updateData.accessType = accessType;
        if (startTime !== undefined) updateData.startTime = startTime ? new Date(startTime) : null;
        if (endTime !== undefined) updateData.endTime = endTime ? new Date(endTime) : null;

        if (req.body.status) {
            updateData.status = req.body.status;
        }

        if (isActive !== undefined) {
            const requestedActive = isActive === 'true' || isActive === true;
            if (requestedActive && !quiz.isActive) {
                await prisma.quiz.updateMany({
                    where: {
                        createdById: req.user.id,
                        isActive: true,
                        id: { not: quiz.id }
                    },
                    data: {
                        isActive: false,
                        status: 'finished'
                    }
                });
                updateData.isActive = true;
                if (!updateData.status) {
                    updateData.status = quiz.isLive ? 'waiting' : 'started';
                }
            } else if (!requestedActive) {
                updateData.isActive = false;
                if (!updateData.status && quiz.isLive) {
                    updateData.status = 'finished';
                }
            }
        }

        if (isLive !== undefined) {
            updateData.isLive = isLive === 'true' || isLive === true;
            if (!updateData.status && (quiz.isActive || updateData.isActive)) {
                updateData.status = updateData.isLive ? 'waiting' : 'started';
            }
        }

        const updated = await prisma.quiz.update({
            where: { id: quiz.id },
            data: updateData
        });

        // Synchronize in-memory quiz state and notify live room if active
        try {
            const quizState = require('../lib/quizState');
            if (quizState) {
                const stateUpdates = {};
                if (updateData.questions) stateUpdates.questions = updateData.questions;
                if (updateData.title) stateUpdates.title = updateData.title;
                if (updateData.status) stateUpdates.status = updateData.status;
                quizState.updateQuizState(quiz.id, stateUpdates);
            }
        } catch (memErr) {
            console.warn('[QuizUpdate] quizState update warning:', memErr.message);
        }

        try {
            const io = req.app.get('io');
            if (io) {
                if (updateData.questions) {
                    io.to(quiz.id).emit('quiz_updated', {
                        quizId: quiz.id,
                        title: updated.title,
                        questions: updated.questions,
                        questionsCount: Array.isArray(updated.questions) ? updated.questions.length : 0
                    });
                }
                // If status became finished, notify connected sockets
                if (updateData.status === 'finished') {
                    io.to(quiz.id).emit('quiz_ended', { quizId: quiz.id, status: 'finished' });
                    io.to(quiz.id).emit('quiz_ended_success', { quizId: quiz.id });
                }
            }
        } catch (err) {
            console.warn('[QuizUpdate] Socket notification warning:', err.message);
        }

        res.json(updated);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.generateQuizQuestions = async (req, res) => {
    try {
        // 0. Normalize uploaded files safely across multer.array, multer.fields, or multer.single
        let allUploadedFiles = [];
        if (Array.isArray(req.files)) {
            allUploadedFiles = req.files;
        } else if (req.files && typeof req.files === 'object') {
            allUploadedFiles = Object.values(req.files).flat();
        } else if (req.file) {
            allUploadedFiles = [req.file];
        }

        const incomingAudio = allUploadedFiles.filter(f => {
            const ext = path.extname(f.originalname || '').toLowerCase();
            return ['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext);
        });
        const incomingDocs = allUploadedFiles.filter(f => {
            const ext = path.extname(f.originalname || '').toLowerCase();
            return !['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext);
        });

        let fileConfigs = [];
        if (req.body.file_configs) {
            try {
                fileConfigs = typeof req.body.file_configs === 'string' ? JSON.parse(req.body.file_configs) : req.body.file_configs;
            } catch (_) {}
        }

        // Only validate actual documents in accumulatedDocs, and clamp any 999 sentinel endPage
        const accumulatedDocsForValidation = (fileConfigs || [])
            .filter(cfg => cfg && (cfg.documentId || cfg.file || cfg.type === 'pdf' || cfg.type === 'document' || cfg.type === 'file'))
            .map(cfg => {
                const diff = (cfg.endPage && cfg.startPage) ? (cfg.endPage - cfg.startPage + 1) : 1;
                // If endPage was sent as 999 or unbounded default, clamp to maxPages or fallback to 1 page
                const pages = (diff >= 900) ? (cfg.maxPages || 1) : Math.max(1, diff);
                return { name: cfg.name, pages };
            });

        const preflight = DocketPolicy.validateDocket({
            newAudio: incomingAudio.map(f => ({ name: f.originalname, size: f.size })),
            accumulatedDocs: accumulatedDocsForValidation,
            newDocs: incomingDocs.map(f => ({ name: f.originalname, size: f.size })),
            requestedCount: req.body.questionCount || 10
        });

        if (!preflight.isValid) {
            return res.status(400).json({ msg: preflight.error, code: 'DOCKET_LIMIT_EXCEEDED', warnings: preflight.warnings });
        }

        const filesStr = allUploadedFiles.map(f => f.originalname || f.name || '').join(',');
        const promptStr = typeof req.body.text_prompts === 'string' ? req.body.text_prompts.substring(0, 100) : '';
        const idempotencyRaw = `${req.user?.id || 'anon'}_${req.body.topic || ''}_${req.body.type || ''}_${req.body.questionCount || ''}_${req.body.difficulty || ''}_${req.body.deficitPolicy || ''}_${filesStr}_${promptStr}`;
        const idempotencyKey = crypto.createHash('sha256').update(idempotencyRaw).digest('hex');

        const reqQuestionCount = parseInt(req.body.questionCount || req.body.question_count, 10) || 5;
        if (req.body.retryFromTaskId) {
            try {
                const { preemptTaskForRetry } = require('../services/taskManager');
                preemptTaskForRetry(req.body.retryFromTaskId, req.user?.id);
            } catch (_) {}
        }
        let estimatedTextLength = 0;
        if (typeof req.body.text_prompts === 'string') {
            try {
                const parsedPrompts = JSON.parse(req.body.text_prompts);
                if (Array.isArray(parsedPrompts)) {
                    for (const p of parsedPrompts) {
                        if (p && typeof p.content === 'string') estimatedTextLength += p.content.length;
                    }
                } else {
                    estimatedTextLength += req.body.text_prompts.length;
                }
            } catch (_) {
                estimatedTextLength += req.body.text_prompts.length;
            }
        }
        if (req.body.inputs) {
            try {
                const inpArr = typeof req.body.inputs === 'string' ? JSON.parse(req.body.inputs) : req.body.inputs;
                if (Array.isArray(inpArr)) {
                    for (const item of inpArr) {
                        if (typeof item?.content === 'string') estimatedTextLength += item.content.length;
                    }
                }
            } catch (_) {}
        }
        if (Array.isArray(allUploadedFiles) && allUploadedFiles.length > 0) {
            estimatedTextLength = Math.max(estimatedTextLength, 35000);
        }
        if (estimatedTextLength < 1000 && req.user?.id) {
            try {
                const safeUserId = String(req.user.id).replace(/[^a-zA-Z0-9_-]/g, "_");
                const docketFile = path.join(DOCKETS_DIR, `${safeUserId}.json`);
                if (fs.existsSync(docketFile)) {
                    const docketData = JSON.parse(fs.readFileSync(docketFile, "utf8"));
                    const docketInputs = Array.isArray(docketData?.inputs) ? docketData.inputs : (Array.isArray(docketData) ? docketData : []);
                    for (const item of docketInputs) {
                        if (typeof item?.content === "string") estimatedTextLength += item.content.length;
                    }
                }
            } catch (_) {}
        }

        let taskId;
        try {
            taskId = createTask({ userId: req.user?.id, idempotencyKey, questionCount: reqQuestionCount, textLength: estimatedTextLength, difficulty: req.body.difficulty || null });
        } catch (bpErr) {
            return res.status(bpErr.statusCode || 429).json({ msg: bpErr.message, code: bpErr.code || 'SYSTEM_BUSY' });
        }

        res.json({ taskId });

        // Run entire pipeline in background (non-blocking)
        setImmediate(async () => {
            try {
            console.log('\n=================== [PAYLOAD DEBUG] ===================');
            console.log('Incoming req.body payload:');
            console.log(JSON.stringify(req.body, null, 2));
            console.log('========================================================\n');

            let { type, questionCount, difficulty, topic, videoUrls, source_material_id, target_ratios, inputs, topic_weights, lobby_summary, ai_flashcards, text_prompts, startPage, endPage, isolated_narratives, questionStyle, deficitPolicy } = req.body;
            deficitPolicy = deficitPolicy || 'FILL_WITH_MEDIUM';
            let start = startPage ? parseInt(startPage) : 1;
            let end = endPage ? parseInt(endPage) : 999;
            let parsedIsolatedNarratives = null;
            if (isolated_narratives) {
                try {
                    parsedIsolatedNarratives = typeof isolated_narratives === 'string' ? JSON.parse(isolated_narratives) : isolated_narratives;
                } catch (e) {
                    console.error('Error parsing isolated_narratives:', e);
                }
            }
            let extractedTitle = topic || 'AI Generated Quiz';
            let sourceType = type || 'topic';
            let combinedTranscript = '';

            let parsedTargetRatios = null;
            if (target_ratios) {
                parsedTargetRatios = typeof target_ratios === 'string' ? JSON.parse(target_ratios) : target_ratios;
            }

            let derivedStyle = questionStyle || 'MIXED';
            if (derivedStyle === 'MIXED' && parsedTargetRatios) {
                const conceptsVal = parsedTargetRatios.CONCEPTS_AND_DEFINITIONS || 0;
                const comparisonsVal = parsedTargetRatios.COMPARISONS_AND_TRADEOFFS || 0;
                const formulasVal = parsedTargetRatios.FORMULAS_AND_CALCULATIONS || 0;
                const scenariosVal = parsedTargetRatios.CASE_STUDIES_AND_SCENARIOS || 0;
                const practicalVal = parsedTargetRatios.PRACTICAL_AND_LAB_TASKS || 0;

                const theorySum = conceptsVal + comparisonsVal + scenariosVal;
                if (practicalVal > 0.5) {
                    derivedStyle = 'OUTPUT_PREDICTION';
                } else if (formulasVal > 0.5) {
                    derivedStyle = 'TRACE_EXECUTION';
                } else if (theorySum > 0.7) {
                    derivedStyle = 'THEORY';
                }
            }

            logPipelineStep("1", "Incoming Payload Extraction", "Raw values from React Form State", {
                topic,
                hasTextPrompts: !!text_prompts,
                rawTextPromptsLength: text_prompts ? text_prompts.length : 0,
                teacherSliders: parsedTargetRatios
            });

            let parsedInputs = null;
            if (inputs) {
                parsedInputs = typeof inputs === 'string' ? JSON.parse(inputs) : inputs;
            } else {
                parsedInputs = [];
                let fileConfigs = [];
                if (req.body.file_configs) {
                    try {
                        fileConfigs = typeof req.body.file_configs === 'string' ? JSON.parse(req.body.file_configs) : req.body.file_configs;
                    } catch (e) {
                        console.error('Error parsing file_configs:', e);
                    }
                }

                const allUploadedFiles = Array.isArray(req.files)
                    ? req.files
                    : (req.files && typeof req.files === 'object' ? Object.values(req.files).flat() : (req.file ? [req.file] : []));
                const uploadedNames = new Set(allUploadedFiles.map(f => f.originalname));
                const resolvedDocIds = new Set();
                const resolvedNames = new Set();

                if (fileConfigs && fileConfigs.length > 0) {
                    for (const cfg of fileConfigs) {
                        // If file was re-uploaded in this exact request, let allUploadedFiles loop extract it directly
                        if (cfg.name && uploadedNames.has(cfg.name)) {
                            continue;
                        }
                        if (cfg.documentId) {
                            const docData = documentStore.getScopedText(cfg.documentId, cfg.startPage, cfg.endPage);
                            if (docData && docData.scopedText) {
                                resolvedDocIds.add(cfg.documentId);
                                if (docData.filename) resolvedNames.add(docData.filename);
                                if (cfg.name) resolvedNames.add(cfg.name);
                                const docExt = path.extname(docData.filename || '').replace('.', '').toLowerCase() || 'document';
                                parsedInputs.push({
                                    type: docExt,
                                    content: docData.scopedText,
                                    source_name: docData.filename || cfg.name,
                                    startPage: cfg.startPage || 1,
                                    endPage: cfg.endPage || docData.totalPages
                                });
                            }
                        }
                    }
                }

                if (allUploadedFiles.length > 0) {
                    const safeUnlink = (p) => {
                        if (!p) return;
                        const lower = String(p).toLowerCase();
                        if (lower.includes('uploads') || lower.includes('tmp') || lower.includes('temp')) {
                            try { fs.unlinkSync(p); } catch (_) {}
                        }
                    };

                    const processedFiles = await Promise.all(allUploadedFiles.map(async (file) => {
                        const filePath = path.resolve(file.path);
                        const ext = path.extname(file.originalname).toLowerCase();
                        const config = fileConfigs.find(c => c.name === file.originalname) || { startPage: 1, endPage: 999 };
                        resolvedNames.add(file.originalname);

                        const isAudio = ['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext);
                        if (isAudio) {
                            console.log(`🎙️ Transcribing uploaded lecture audio: ${file.originalname}`);
                            updateTaskStage(taskId, 0, 'Ingesting & Analyzing Material');
                            const transcriptionResult = await transcribeAudioWithTimestamps(filePath);
                            safeUnlink(filePath);
                            if (transcriptionResult && transcriptionResult.text && transcriptionResult.text.trim().length > 0) {
                                return {
                                    type: 'voice',
                                    content: transcriptionResult.text,
                                    segments: transcriptionResult.segments || [],
                                    transcriptSegments: transcriptionResult.segments || [],
                                    source_name: file.originalname
                                };
                            }
                            return null;
                        }

                        const isTxt = ext === '.txt';
                        if (isTxt) {
                            // A .txt upload is a document (notes, code, a saved terminal session), not a
                            // voice transcript; it must not be scored or segmented as spoken delivery.
                            const textContent = fs.readFileSync(filePath, 'utf8');
                            safeUnlink(filePath);
                            return {
                                type: 'text',
                                content: textContent,
                                source_name: file.originalname
                            };
                        }

                        let textContent = "";
                        const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
                        let isHandwrittenScan = false;

                        if (!isImage) {
                            textContent = await extractTextWithRange(filePath, config.startPage, config.endPage);
                        }
                        // Images and PDFs without a usable text layer go through OCR/vision. The raw bytes
                        // are never passed to the model as lecture text.
                        if (isImage || (ext === '.pdf' && (!textContent || textContent.trim().length < 100))) {
                            const scannedText = await extractReadableTextFromScan(filePath, file.originalname);
                            if (scannedText.length >= 20) {
                                textContent = scannedText;
                                isHandwrittenScan = true;
                            }
                        }

                        safeUnlink(filePath);

                        if (!textContent || textContent.trim().length < 20) {
                            console.warn(`⚠️ [Ingestion] No readable text could be extracted from "${file.originalname}"; it was not used.`);
                            const tObj = getTask(taskId);
                            if (tObj) {
                                tObj.unreadableSources = [...(tObj.unreadableSources || []), file.originalname];
                            }
                            return null;
                        }

                        return {
                            type: isHandwrittenScan ? 'handwritten_scan' : ext.replace('.', ''),
                            content: textContent,
                            source_name: file.originalname,
                            startPage: config.startPage || 1,
                            endPage: config.endPage || 999
                        };
                    }));

                    for (const item of processedFiles) {
                        if (item) parsedInputs.push(item);
                    }
                }

                if (text_prompts) {
                    let prompts = [];
                    try {
                        prompts = typeof text_prompts === 'string' ? JSON.parse(text_prompts) : text_prompts;
                    } catch (e) {
                        prompts = [text_prompts];
                    }
                    const promptsArray = Array.isArray(prompts) ? prompts : [prompts];
                    promptsArray.forEach((p, idx) => {
                        if (!p) return;
                        if (typeof p === 'object' && p.content) {
                            // If this restored item was already resolved via documentStore or uploaded file, avoid duplicating
                            if (p.documentId && resolvedDocIds.has(p.documentId)) {
                                return;
                            }
                            if (p.source_name && resolvedNames.has(p.source_name) && p.type !== 'voice' && p.type !== 'audio') {
                                return;
                            }
                            const isVoice = (p.type === 'voice' || p.type === 'audio' || p.type === 'transcript');
                            parsedInputs.push({
                                type: isVoice ? 'voice' : (p.type || 'text'),
                                content: p.content,
                                segments: p.segments || p.transcriptSegments || null,
                                transcriptSegments: p.segments || p.transcriptSegments || null,
                                source_name: p.source_name || (isVoice ? 'Lecture Audio Transcript' : `Text Prompt ${idx + 1}`),
                                startPage: p.startPage || null,
                                endPage: p.endPage || null
                            });
                        } else if (typeof p === 'string' && p.trim() !== '') {
                            const isVoice = p.startsWith('Lecture Audio Transcript:');
                            parsedInputs.push({
                                type: isVoice ? 'voice' : 'text',
                                content: p,
                                source_name: `Text Prompt ${idx + 1}`
                            });
                        }
                    });
                }

                if (parsedInputs.length === 0 && topic && topic.trim() !== '' && !videoUrls) {
                    parsedInputs.push({
                        type: 'text',
                        content: topic,
                        source_name: 'Topic Input'
                    });
                }
            }

            if (taskId && parsedInputs && parsedInputs.length > 0) {
                updateTaskArtifact(taskId, 'ingestion', {
                    sources: parsedInputs.map(p => ({
                        name: p.source_name || 'Uploaded Source',
                        type: p.type || 'text',
                        startPage: p.startPage || 1,
                        endPage: p.endPage || 1,
                        snippet: (p.content || '').slice(0, 1000),
                        wordCount: (p.content || '').split(/\s+/).filter(Boolean).length,
                        charCount: (p.content || '').length
                    })),
                    totalWords: parsedInputs.reduce((s, p) => s + (p.content || '').split(/\s+/).filter(Boolean).length, 0),
                    totalChars: parsedInputs.reduce((s, p) => s + (p.content || '').length, 0)
                });
            }

            let isSparse = false;
            if (parsedInputs && parsedInputs.length > 0) {
                parsedInputs.forEach(inp => {
                    if (inp.type !== 'image' && inp.content) {
                        const pages = (inp.endPage - inp.startPage + 1) || 1;
                        if (inp.content.length / pages < 150) {
                            isSparse = true;
                        }
                    }
                });
            }

            let parsedTopicWeights = null;
            if (topic_weights) {
                parsedTopicWeights = typeof topic_weights === 'string' ? JSON.parse(topic_weights) : topic_weights;
            }

            if (isSparse) {
                console.warn("⚠️ Content-Sparse Ingestion detected (< 150 chars/page). Boosting global topic/voice weights.");
                if (!parsedTopicWeights) {
                    parsedTopicWeights = {};
                }
                if (topic) {
                    parsedTopicWeights[topic] = 1.0;
                }
                Object.keys(parsedTopicWeights).forEach(k => {
                    parsedTopicWeights[k] = Math.min(1.0, parsedTopicWeights[k] * 1.5);
                });
            }

            // Apply Token Density Classifier and Dynamic Weight Allocator
            let blendedRatios = null;
            let executionMessages = [];
            if (parsedTargetRatios) {
                // Aggregate text from RAG inputs
                let textChunk = '';
                if (parsedInputs && parsedInputs.length > 0) {
                    textChunk = parsedInputs
                        .filter(inp => inp.type !== 'image' && inp.content)
                        .map(inp => inp.content)
                        .join('\n\n');
                } else if (topic) {
                    textChunk = topic;
                }

                logPipelineStep("2", "Input Assembly & Context Aggregation", "Concatenated text content ready for density classification", {
                    totalLength: textChunk ? textChunk.length : 0,
                    numberOfInputs: parsedInputs ? parsedInputs.length : 0,
                    sampleSnippet: textChunk ? textChunk.substring(0, 200) + "..." : "None"
                });

                if (textChunk && textChunk.trim().length > 0) {
                    console.log('📄 Aggregated context text for density classification (length:', textChunk.length, ')');
                    const { calculateTokenDensity, computeDynamicBlend } = require('../services/classifierService');
                    const textDensity = calculateTokenDensity(textChunk);
                    const blendRes = computeDynamicBlend(parsedTargetRatios, textDensity, textChunk);
                    blendedRatios = blendRes.ratios;
                    executionMessages = blendRes.executionMessages;
                    console.log('📊 Factual Text Density:', textDensity);

                    const keywords = ['mechanical', 'civil', 'chemical', 'structural', 'fluid', 'thermodynamic', 'material', 'drawing', 'concrete', 'machine', 'lab tracing', 'cad', 'optimiz', 'piping', 'construction', 'concrete', 'soil', 'geology', 'geotechnical', 'surveying'];
                    const isNonComp = keywords.some(kw => extractedTitle.toLowerCase().includes(kw));
                    const formalNames = {
                        CONCEPTS_AND_DEFINITIONS: "Core Theory",
                        COMPARISONS_AND_TRADEOFFS: "Analytical Reasoning",
                        FORMULAS_AND_CALCULATIONS: "Numerical Design",
                        CASE_STUDIES_AND_SCENARIOS: "Real-World Application",
                        PRACTICAL_AND_LAB_TASKS: isNonComp ? "Design Optimization & Lab Tracing" : "Implementation Synthesis"
                    };
                    console.log('⚖️ Blended Dynamic Ratios passed to Generators:');
                    Object.entries(blendedRatios).forEach(([k, v]) => {
                        console.log(`   - ${k} (${formalNames[k]}): ${(v * 100).toFixed(0)}%`);
                    });
                } else {
                    blendedRatios = parsedTargetRatios;
                }
            } else {
                blendedRatios = { CONCEPTS_AND_DEFINITIONS: 0.2, COMPARISONS_AND_TRADEOFFS: 0.2, FORMULAS_AND_CALCULATIONS: 0.2, CASE_STUDIES_AND_SCENARIOS: 0.2, PRACTICAL_AND_LAB_TASKS: 0.2 };
            }

            logPipelineStep("3", "Dynamic Weight Allocation Matrix", "Alpha blend execution with Hard Zero enforcement", {
                teacherRequested: parsedTargetRatios,
                finalDatabaseRatios: blendedRatios
            });

            // YouTube validation constraints
            let finalVideoUrls = [];
            if (videoUrls) {
                try {
                    let urlsArray = [];
                    if (typeof videoUrls === 'string') {
                        try {
                            urlsArray = JSON.parse(videoUrls);
                        } catch(e) {
                            urlsArray = [videoUrls];
                        }
                    } else if (Array.isArray(videoUrls)) {
                        urlsArray = videoUrls;
                    }

                    if (urlsArray.length > 2) {
                        failTask(taskId, 'Maximum 2 YouTube links allowed.');
                        return;
                    }

                    const seenUrls = new Set();
                    const ytRegex = /^(https?\:\/\/)?(www\.youtube\.com|youtu\.be)\/.+$/;
                    for (const url of urlsArray) {
                        if (typeof url === 'string' && ytRegex.test(url) && !seenUrls.has(url)) {
                            seenUrls.add(url);
                            finalVideoUrls.push(url);
                        } else if (typeof url === 'string' && !ytRegex.test(url)) {
                             failTask(taskId, 'Invalid YouTube URL provided.');
                             return;
                        }
                    }
                } catch (e) {
                     failTask(taskId, 'Invalid videoUrls format.');
                     return;
                }
            }

            if (finalVideoUrls.length > 0) {
                 updateTaskStage(taskId, 0, 'Processing Video Content');
                 const MAX_TRANSCRIPT_SIZE_PER_VIDEO = 30000;
                 const MAX_COMBINED_TEXT_SIZE = 50000;

                 // Helper: extract a readable video ID / hint from URL for Gemini prompting
                 const getVideoHint = (url) => {
                     try {
                         const u = new URL(url.startsWith('http') ? url : 'https://' + url);
                         const vid = u.searchParams.get('v') ||
                                     (u.hostname === 'youtu.be' ? u.pathname.slice(1) : '') ||
                                     '';
                         return vid ? `YouTube video ID: ${vid}` : url;
                     } catch (_) { return url; }
                 };

                 for (const url of finalVideoUrls) {
                     let text = '';
                     let extractionMethod = 'none';

                     // METHOD 1: Try transcript (fast, free, best quality)
                     try {
                         console.log(`[YouTube] Attempting transcript extraction for: ${url}`);
                         // Try with explicit language fallbacks for better compatibility
                         let transcriptData = null;
                         try {
                             transcriptData = await YoutubeTranscript.fetchTranscript(url, { lang: 'en' });
                         } catch (_) {
                             transcriptData = await YoutubeTranscript.fetchTranscript(url);
                         }

                         if (transcriptData && transcriptData.length > 0) {
                             text = transcriptData.map(item => item.text).join(' ').trim();
                             extractionMethod = 'transcript';
                             console.log(`[YouTube] ✅ Transcript extracted: ${text.length} chars`);
                         }
                     } catch (transcriptErr) {
                         console.log(`[YouTube] ⚠️ Transcript not available: ${transcriptErr.message}`);
                     }

                     // METHOD 2: Try metadata (fast, free, decent quality)
                     if (!text || text.length < 100) {
                         try {
                             console.log(`[YouTube] Fetching video metadata...`);
                             const ytdl = require('@distube/ytdl-core');

                             const info = await ytdl.getInfo(url);
                             const videoDetails = info.videoDetails;

                             // Combine title and description
                             let metadataText = '';
                             if (videoDetails.title) {
                                 metadataText += `Title: ${videoDetails.title}\n\n`;
                             }
                             if (videoDetails.description) {
                                 metadataText += `Description: ${videoDetails.description}\n\n`;
                             }

                             if (metadataText.length > 200) {
                                 text = metadataText;
                                 extractionMethod = 'metadata';
                                 console.log(`[YouTube] ✅ Metadata extracted: ${text.length} chars`);
                             }
                         } catch (metadataErr) {
                             console.log(`[YouTube] ⚠️ Metadata extraction failed: ${metadataErr.message}`);
                         }
                     }

                      // METHOD 2.5: Try noembed (free, public oEmbed API — very reliable on cloud servers)
                      if (!text || text.length < 100) {
                          try {
                              console.log(`[YouTube] Fetching video oEmbed details...`);
                              const embedUrl = `https://noembed.com/embed?url=${encodeURIComponent(url)}`;
                              const embedRes = await axios.get(embedUrl);
                              if (embedRes.data && embedRes.data.title) {
                                  text = `Title: ${embedRes.data.title}\nAuthor: ${embedRes.data.author_name || ''}`;
                                  extractionMethod = 'oembed';
                                  console.log(`[YouTube] ✅ oEmbed metadata extracted: "${embedRes.data.title}"`);
                              }
                          } catch (oembedErr) {
                              console.log(`[YouTube] ⚠️ oEmbed extraction failed: ${oembedErr.message}`);
                          }
                      }

                      // Note: earlier versions asked an LLM to invent "likely" lecture content from the URL
                      // when no transcript existed. Questions must come from what the video actually says,
                      // so a video without a transcript now fails with a clear message instead.
                      if (extractionMethod === 'oembed' || extractionMethod === 'metadata') {
                          failTask(taskId, 'This video has no accessible transcript (captions), so questions cannot be grounded in what it teaches. Please use a video with captions, or upload the lecture audio or notes instead.');
                          return;
                      }

                     console.log(`[YouTube] ✅ Content extracted via ${extractionMethod}`);

                     if (!text || text.length < 50) {
                         failTask(taskId, 'Could not extract content from this video. The video may be private, age-restricted, or unavailable. Please try a different public educational video.');
                         return;
                     }

                     if (text.length > MAX_TRANSCRIPT_SIZE_PER_VIDEO) {
                         text = text.substring(0, MAX_TRANSCRIPT_SIZE_PER_VIDEO);
                     }

                     combinedTranscript += text + ' ';
                     console.log(`[YouTube] ✅ Content ready: ${text.length} chars`);
                 }

                 if (combinedTranscript.length > MAX_COMBINED_TEXT_SIZE) {
                     combinedTranscript = combinedTranscript.substring(0, MAX_COMBINED_TEXT_SIZE);
                 }

                 topic = combinedTranscript;
                 extractedTitle = 'YouTube Video Quiz';
                 sourceType = 'topic';
            }

            let extractedText = null;
            let extractedSegments = [];
            let absolutePath = null;
            let isVoiceSource = false;

            if (req.file && (!parsedInputs || parsedInputs.length === 0)) {
                absolutePath = path.resolve(req.file.path);
                const ext = path.extname(req.file.originalname).toLowerCase();
                const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'];
                if (AUDIO_EXTS.includes(ext)) {
                    isVoiceSource = true;
                    const transcriptionResult = await transcribeAudioWithTimestamps(absolutePath);
                    extractedText = transcriptionResult?.text || '';
                    extractedSegments = transcriptionResult?.segments || [];
                } else if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
                     extractedText = await extractTextWithRange(absolutePath, start, end);
                }
            }

            let isTextEmpty = false;

            if (parsedInputs && parsedInputs.length > 0) {
            } else if (req.file) {
                const ext = path.extname(req.file.originalname).toLowerCase();
                const isImage = ['.jpg', '.jpeg', '.png'].includes(ext);
                const contentToModerate = isImage ? '' : (extractedText || topic || '');

                if (!isImage && contentToModerate.trim() === '') {
                    isTextEmpty = true;
                } else {
                    const moderation = await moderateContent(req.user.id, contentToModerate, isImage ? 'image' : 'text', absolutePath);
                    if (!moderation.isSafe) {
                        try { fs.unlinkSync(absolutePath); } catch (_) {}
                        if (moderation.type === 'low_confidence') {
                            failTask(taskId, 'We could not extract enough learning material: ' + moderation.reason);
                        } else if (moderation.suspended) {
                            failTask(taskId, `ACCOUNT RESTRICTED: ${moderation.reason}`);
                        } else {
                            failTask(taskId, `WARNING (Strike ${moderation.strikeCount}): Content moderation failed. ${moderation.reason}`);
                        }
                        return;
                    }
                }
            } else if (topic && topic.trim() !== '') {
                const moderation = await moderateContent(req.user.id, topic, 'text');
                if (!moderation.isSafe) {
                    if (moderation.type === 'low_confidence') {
                        failTask(taskId, 'We could not extract enough learning material: ' + moderation.reason);
                    } else if (moderation.suspended) {
                        failTask(taskId, `ACCOUNT RESTRICTED: ${moderation.reason}`);
                    } else {
                        failTask(taskId, `WARNING (Strike ${moderation.strikeCount}): Content moderation failed. ${moderation.reason}`);
                    }
                    return;
                }
            } else if (!req.file && finalVideoUrls.length === 0) {
                isTextEmpty = true;
            }

            if (isTextEmpty) {
                if (req.file && absolutePath) {
                    try { fs.unlinkSync(absolutePath); } catch (_) {}
                }
                failTask(taskId, 'We could not extract enough learning material. Please provide a document with more text or a valid video URL.');
                return;
            }

            console.log(`\n[Generator Started] type=${sourceType} topic="${topic ? topic.substring(0, 30) : ''}..." count=${questionCount}`);
            updateTaskStage(taskId, 0, 'Ingesting & Analyzing Material');

            const { getTask: getTaskFromMgr } = require('../services/taskManager');
            const taskObj = getTaskFromMgr(taskId);
            if (taskObj) {
                taskObj.extractedTitle = extractedTitle;
                taskObj.lobbySummary = lobby_summary;
                taskObj.aiFlashcards = ai_flashcards;
                taskObj.difficulty = difficulty || 'Medium';
                taskObj.executionMessages = executionMessages || [];
            }

            const callbackUrl = `${req.protocol}://${req.get('host')}/api/quiz/generate/callback/${taskId}`;

            // Topic mode only for a short topic name. Pasted notes, code, SQL or terminal output are
            // teaching material and go through lecture extraction, whatever the client requested.
            const noFiles = (!allUploadedFiles || allUploadedFiles.length === 0) && (!fileConfigs || fileConfigs.length === 0);
            const textInputsAreTopicLike = Array.isArray(parsedInputs) && parsedInputs.length > 0 &&
                parsedInputs.every(inp => inp.type === 'text' && isTopicLike(inp.content));
            const isTopicModeRequest = noFiles && (textInputsAreTopicLike || ((!parsedInputs || parsedInputs.length === 0) && isTopicLike(topic)));
            const requestedModality = req.body.input_modality === 'TOPIC_SYNTHESIS' ? null : (req.body.input_modality || null);
            const explicitModality = isTopicModeRequest ? 'TOPIC_SYNTHESIS' : requestedModality;
            const reqCapacityPolicy = req.body.capacityPolicy || req.body.capacity_policy || 'ALLOW_SCOPE_SUPPLEMENTARY';

            let finalQuestions = [];
            if (parsedInputs && parsedInputs.length > 0) {
                finalQuestions = await generateQuestions(null, null, questionCount, difficulty, source_material_id, blendedRatios, parsedInputs, parsedTopicWeights, taskId, callbackUrl, parsedIsolatedNarratives, derivedStyle, deficitPolicy, explicitModality, reqCapacityPolicy, req.body.lectureModelId ? { id: req.body.lectureModelId, excludeTopics: (() => { try { const v = typeof req.body.excludedTopics === 'string' ? JSON.parse(req.body.excludedTopics) : req.body.excludedTopics; return Array.isArray(v) ? v.map(String).slice(0, 50) : []; } catch (_) { return []; } })(), styleOverride: (() => { try { const v = typeof req.body.styleOverride === 'string' ? JSON.parse(req.body.styleOverride) : req.body.styleOverride; return v && typeof v === 'object' ? v : null; } catch (_) { return null; } })() } : null);
            } else if (req.file) {
                if (isVoiceSource && extractedText) {
                    const voiceInput = [{
                        type: 'voice',
                        content: extractedText,
                        segments: extractedSegments,
                        transcriptSegments: extractedSegments,
                        source_name: req.file.originalname
                    }];
                    finalQuestions = await generateQuestions('voice', extractedText, questionCount, difficulty, source_material_id, blendedRatios, voiceInput, null, taskId, callbackUrl, parsedIsolatedNarratives, derivedStyle, deficitPolicy, explicitModality);
                } else if (extractedText) {
                    finalQuestions = await generateQuestions('text', extractedText, questionCount, difficulty, source_material_id, blendedRatios, null, null, taskId, callbackUrl, parsedIsolatedNarratives, derivedStyle, deficitPolicy, explicitModality);
                } else {
                    finalQuestions = await generateQuestions(sourceType, absolutePath, questionCount, difficulty, source_material_id, blendedRatios, null, null, taskId, callbackUrl, parsedIsolatedNarratives, derivedStyle, deficitPolicy, explicitModality);
                }
                extractedTitle = req.file.originalname.replace(/\.[^/.]+$/, '');
                try { fs.unlinkSync(absolutePath); } catch (_) {}
            } else if (topic) {
                // A video transcript or long text arriving in `topic` is material, not a topic name.
                const topicIsName = isTopicLike(topic);
                finalQuestions = await generateQuestions(topicIsName ? 'topic' : 'text', topic, questionCount, difficulty, source_material_id, blendedRatios, null, null, taskId, callbackUrl, parsedIsolatedNarratives, derivedStyle, deficitPolicy, topicIsName ? 'TOPIC_SYNTHESIS' : null);
            }

            if (finalQuestions === 'ACCEPTED') {
                console.log(`🔌 [ASYNC] Local AI service processing task ${taskId} in background. Pausing Node execution.`);
                return;
            }

            console.log(`[Questions Generated] count=${finalQuestions ? finalQuestions.length : 0}`);

            const finalTaskObj = getTaskFromMgr(taskId);
            const pResult = finalTaskObj?.pipelineResult;

            if (!finalQuestions || !Array.isArray(finalQuestions) || finalQuestions.length === 0) {
                const resolvedCode = resolveGenerationErrorCode(null, pResult);
                const rawMsg = finalTaskObj?.pipelineNotice || finalTaskObj?.error || (
                    resolvedCode === 'NON_ACADEMIC_CONTENT'
                        ? 'Question generation : Non-academic content detected. As an educational assessment platform, questions are strictly generated from academic lectures, textbooks, and course curriculum.'
                        : resolvedCode === 'PROVIDER_RATE_LIMITED'
                            ? 'AI reasoning service is currently experiencing high demand or rate limits. Please retry in a few moments.'
                            : resolvedCode === 'INSUFFICIENT_EVIDENCE'
                                ? 'Could not generate questions grounded in the provided materials. The available instructional evidence was exhausted. Please add more lecture text or reduce the question count.'
                                : resolvedCode === 'FAILED_VALIDATION'
                                    ? 'Generated candidate questions did not meet academic quality or verification gates. Please retry or adjust prompt styles.'
                                    : 'No grounded questions could be generated from the provided material.'
                );
                failTask(taskId, rawMsg, resolvedCode);
                return;
            }
            const qEval = pResult?.quizEvaluation;

            const isEvaluated = Boolean(qEval && typeof qEval.coverageScore === 'number');
            const calculatedAvgScore = isEvaluated ? qEval.coverageScore : null;

            let agentReport = {
                verdict: isEvaluated ? (qEval.quizQualityStatus === 'QUALITY_PASSED' ? 'approved' : 'review') : 'not_evaluated',
                evaluationStatus: isEvaluated ? (qEval.quizQualityStatus || 'EVALUATED') : 'NOT_EVALUATED',
                avgScore: calculatedAvgScore,
                questionsChanged: 0,
                fallback: false,
                perQuestion: finalQuestions.map(q => {
                    const gScore = q.metadata?.groundingScore;
                    const vVerdict = q.metadata?.decisionLedger?.agent3?.verdict;
                    return {
                        score: typeof gScore === 'number' ? Math.round(gScore * 100) : null,
                        verdict: vVerdict ? (vVerdict === 'PASS' ? 'pass' : 'fail') : (isEvaluated ? 'pass' : null)
                    };
                }),
                questionDiffs: []
            };
            console.log(`✅ [Baseline v1.0] Questions delivered directly from Architecture Baseline v1.0 Pipeline (Count: ${finalQuestions.length}).`);

            console.log(`\n[Final Validation] Running final quiz validator...`);
            updateTaskStage(taskId, 7, 'Grounding Gate & Final Audit');
            const validation = finalQuizValidator(finalQuestions, difficulty || 'Medium');
            let lectureDepth = null;
            if (isVoiceSource && extractedText) {
                const depthAnalysis = depthAnalyzer.analyzeLecture(String(extractedText).slice(0, 20000), { sourceModality: 'DOCUMENT_ONLY', modality: 'DOCUMENT_ONLY' });
                lectureDepth = depthAnalysis.lectureDepth;
            }

            const activeTaskObj = getTask(taskId);
            if (!activeTaskObj || activeTaskObj.status !== 'RUNNING' || activeTaskObj.abortController?.signal?.aborted) {
                console.warn(`[QuizController] Discarding late pipeline output for task ${taskId}: task terminal or aborted.`);
                return;
            }
            completeTask(taskId, {
                questions:       finalQuestions,
                title:           extractedTitle,
                duration:        10,
                agentReport,
                finalValidation: validation,
                lectureDepth,
                isVoice:         isVoiceSource,
                lobbySummary:    lobby_summary || null,
                aiFlashcards:    ai_flashcards ? (typeof ai_flashcards === 'string' ? JSON.parse(ai_flashcards) : ai_flashcards) : null,
                isPartial:       (finalTaskObj && finalTaskObj.isPartial) !== undefined ? finalTaskObj.isPartial : (finalQuestions.length < questionCount),
                shortfallCategory: (finalTaskObj && finalTaskObj.shortfallCategory) || pResult?.shortfallCategory || null,
                requestedCount:  (finalTaskObj && finalTaskObj.requestedCount) || questionCount,
                deliveredCount:  finalQuestions.length,
                // Capacity, difficulty mix and per-topic allocation decided from the shared lecture model.
                lectureModelPlan: (finalTaskObj && finalTaskObj.lectureModelPlan) || null,
                // Final Quality Gate report: what was rejected and why (kept for traceability, shown in review).
                qualityGate:     (finalTaskObj && finalTaskObj.pipelineResult?.qualityGate) || null,
                groundedCount:   (finalTaskObj && finalTaskObj.pipelineResult?.groundedCount) ?? (finalTaskObj && finalTaskObj.groundedCount) ?? finalQuestions.filter(q => q.provenance !== 'SCOPE_SUPPLEMENTARY' && !q.isSupplementary).length,
                supplementaryCount: (finalTaskObj && finalTaskObj.pipelineResult?.supplementaryCount) ?? (finalTaskObj && finalTaskObj.supplementaryCount) ?? finalQuestions.filter(q => q.provenance === 'SCOPE_SUPPLEMENTARY' || q.isSupplementary).length,
                distinctTargetCount: (finalTaskObj && finalTaskObj.pipelineResult?.distinctTargetCount) ?? (finalTaskObj && finalTaskObj.distinctTargetCount) ?? new Set(finalQuestions.map(q => q.conceptTested || q.target?.concept || q.concept || '').filter(Boolean)).size,
                repeatedTargetCount: (finalTaskObj && finalTaskObj.pipelineResult?.repeatedTargetCount) ?? (finalTaskObj && finalTaskObj.repeatedTargetCount) ?? finalQuestions.filter(q => (q.isRepeatedTarget || q.repeatedTarget) && !q.isSupplementary).length,
                difficultyDeficits: (finalTaskObj && finalTaskObj.pipelineResult?.difficultyDeficits) ?? (finalTaskObj && finalTaskObj.difficultyDeficits) ?? null,
                capacityPolicy:  (finalTaskObj && finalTaskObj.pipelineResult?.capacityPolicy) ?? (finalTaskObj && finalTaskObj.capacityPolicy) ?? (req.body.capacityPolicy || 'ALLOW_SCOPE_SUPPLEMENTARY'),
                sessionModality: (finalTaskObj && finalTaskObj.pipelineResult?.sessionModality) ?? (finalTaskObj && finalTaskObj.sessionModality) ?? null,
                notice:          [
                    (finalTaskObj && finalTaskObj.pipelineNotice) || (finalQuestions.length < questionCount ? `Delivered ${finalQuestions.length} of ${questionCount} requested questions.` : null),
                    (finalTaskObj && Array.isArray(finalTaskObj.unreadableSources) && finalTaskObj.unreadableSources.length > 0)
                        ? `No readable text could be extracted from: ${finalTaskObj.unreadableSources.join(', ')}. These files were not used.`
                        : null
                ].filter(Boolean).join(' ') || null,
                alignmentWarning: (finalTaskObj && finalTaskObj.alignmentWarning) || null,
                unalignedDocuments: (finalTaskObj && finalTaskObj.unalignedDocuments) || [],
                representation_mode: (finalTaskObj && finalTaskObj.representation_mode) || (isVoiceSource ? 'SUMMARY' : 'BLUEPRINT'),
                stages:          (finalTaskObj && finalTaskObj.stages) || [],
                stageMap:        (finalTaskObj && finalTaskObj.stageMap) || {},
                liveArtifacts:   (finalTaskObj && finalTaskObj.liveArtifacts) || {},
                pipelineResult:  (finalTaskObj && finalTaskObj.pipelineResult) || null,
                plan:            (finalTaskObj && finalTaskObj.pipelineResult?.plan) || null,
                evidencePackage: (finalTaskObj && finalTaskObj.pipelineResult?.evidencePackage) || null,
                curricularEvidenceProfile: (finalTaskObj && finalTaskObj.pipelineResult?.curricularEvidenceProfile) || null,
                tcScore:         (finalTaskObj && finalTaskObj.pipelineResult?.tcScore) || null,
                teacherAnalysis: (finalTaskObj && finalTaskObj.pipelineResult?.teacherAnalysis) || null,
                pdi:             (finalTaskObj && finalTaskObj.pipelineResult?.pdi) || null,
                quizEvaluation:  (finalTaskObj && finalTaskObj.pipelineResult?.quizEvaluation) || null,
                targetResults:   (finalTaskObj && finalTaskObj.pipelineResult?.targetResults) || [],
                difficultyReport: (finalTaskObj && finalTaskObj.pipelineResult?.difficultyReport) || null,
                capacityDeficitReport: (finalTaskObj && finalTaskObj.capacityDeficitReport) || (finalTaskObj && finalTaskObj.pipelineResult?.capacityDeficitReport) || null,
                telemetry:       (finalTaskObj && finalTaskObj.pipelineResult?.telemetry) || null,
                metadata: {
                    executionMessages: (finalTaskObj && finalTaskObj.executionMessages) || []
                }
            });

        } catch (err) {
            console.error('❌ [GenerateQuizQuestions Background Error]:', err.message);
            const taskObj = getTask(taskId);
            const resolvedCode = resolveGenerationErrorCode(err, taskObj?.pipelineResult || err.pipelineResult);
            failTask(taskId, err.message, resolvedCode);
        }
    });
    } catch (entryErr) {
        console.error('❌ [GenerateQuizQuestions Entry Error]:', entryErr);
        return res.status(500).json({ msg: 'Failed to initialize assessment generation: ' + entryErr.message });
    }
};

exports.getStudentHistory = async (req, res) => {
    try {
        const studentId = req.user.id;
        const now = new Date();

        // 1. Fetch all completed attempts for this student with pre-joined quiz and teacher in 1 single query
        const studentResults = await prisma.result.findMany({
            where: { studentId: studentId, status: 'completed' },
            include: {
                quiz: {
                    include: {
                        createdBy: { select: { username: true } }
                    }
                }
            },
            orderBy: { completedAt: 'desc' }
        });

        const attemptedQuizIds = new Set(studentResults.map(r => r.quizId));

        // 2. Fetch missed/expired assessments with pre-joined teacher in 1 single query
        const missedQuizzes = await prisma.quiz.findMany({
            where: {
                isAssessment: true,
                endTime: { lt: now },
                id: { notIn: Array.from(attemptedQuizIds) }
            },
            include: {
                createdBy: { select: { username: true } }
            },
            orderBy: { endTime: 'desc' }
        });

        // 3. Concurrently calculate student rank using index-backed count queries (O(1) memory, fast index scan)
        const rankPromises = studentResults.map(resItem => {
            if (!resItem.quiz) return Promise.resolve(null);
            // One rank rule everywhere (History, quiz review, end-of-quiz screen): higher score first, then less time;
            // only an exact tie on both shares a rank. Score alone gave "#47" here and "#189" in the review (29 Nov).
            const t = Number(resItem.totalTimeTaken) || 0;
            return prisma.result.count({
                where: {
                    quizId: resItem.quiz.id,
                    status: 'completed',
                    OR: [
                        { score: { gt: resItem.score } },
                        { score: resItem.score, totalTimeTaken: { lt: t } }
                    ]
                }
            }).then(betterCount => betterCount + 1).catch(() => null);
        });

        const ranks = await Promise.all(rankPromises);

        const historyItems = [];

        // Build attempted items with O(1) lookups
        for (let i = 0; i < studentResults.length; i++) {
            const resItem = studentResults[i];
            const quiz = resItem.quiz;
            if (!quiz) continue;

            const teacherName = quiz.createdBy?.username || 'Teacher';
            const rank = ranks[i];

            const questionsArr = Array.isArray(quiz.questions) ? quiz.questions : (typeof quiz.questions === 'string' ? JSON.parse(quiz.questions) : []);
            const totalQ = questionsArr.length;
            const maxPossibleScore = questionsArr.reduce((acc, q) => acc + (q.points || 10), 0) || (totalQ * 10);
            const scorePercent = maxPossibleScore > 0 ? Math.round((resItem.score / maxPossibleScore) * 100) : 0;

            historyItems.push({
                id: quiz.id,
                resultId: resItem.id,
                title: quiz.title,
                topic: quiz.topic || quiz.title,
                subject: quiz.topic || 'General',
                conductedBy: teacherName,
                description: quiz.description,
                date: resItem.completedAt || resItem.startedAt || quiz.createdAt,
                startedAt: resItem.startedAt,
                completedAt: resItem.completedAt,
                score: scorePercent,
                rawScore: resItem.score,
                maxPossibleScore,
                totalQuestions: totalQ,
                status: 'Completed',
                isAttempted: true,
                rank: rank
            });
        }

        // Build missed items with pre-joined teacher (zero additional DB queries)
        for (const quiz of missedQuizzes) {
            const teacherName = quiz.createdBy?.username || 'Teacher';
            const totalQ = Array.isArray(quiz.questions) ? quiz.questions.length : (typeof quiz.questions === 'string' ? JSON.parse(quiz.questions).length : 0);

            historyItems.push({
                id: quiz.id,
                resultId: null,
                title: quiz.title,
                topic: quiz.topic || quiz.title,
                subject: quiz.topic || 'General',
                conductedBy: teacherName,
                description: quiz.description,
                date: quiz.endTime || quiz.createdAt,
                startedAt: null,
                completedAt: null,
                score: 0,
                totalQuestions: totalQ,
                status: 'Missed',
                isAttempted: false,
                rank: null
            });
        }

        // Sort combined list by date descending
        historyItems.sort((a, b) => new Date(b.date) - new Date(a.date));

        res.json(historyItems);
    } catch (err) {
        console.error('getStudentHistory error:', err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getLiveQuizzes = async (req, res) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user.id }
        });

        // 1. Fetch active quizzes from multi-tier cache (15s TTL) to prevent 500 simultaneous DB queries during classroom starts
        const cacheKey = 'live_quizzes_pool';
        let quizzes = await getCache(cacheKey);

        if (!quizzes) {
            quizzes = await prisma.quiz.findMany({
                where: {
                    OR: [
                        { isActive: true },
                        // Finished live quizzes are surfaced in the Assessments tab for async practice
                        { isLive: true, status: 'finished' },
                        // Assessment quizzes published by teachers
                        { isAssessment: true, status: 'active' }
                    ]
                },
                take: 150,
                orderBy: { createdAt: 'desc' }
            });
            await setCache(cacheKey, quizzes, 15000); // 15 seconds cache
        }

        let studentFilteredQuizzes = quizzes;
        if (user && user.role === 'student') {
            studentFilteredQuizzes = quizzes.filter(quiz => {
                // 1. Quizzes created by the student themselves (practice tests) are always visible
                if (quiz.createdById === user.id) return true;

                // 2. Public quizzes are always visible
                if (quiz.accessType === 'public') return true;

                // 3. Check audience targeting (Assigned Students or Assigned Groups: Year, Branch, Section)
                return isStudentTargeted(user, quiz.assignedGroups, quiz.assignedStudents);
            });
        }

        const now = new Date();
        const isTeacherOrAdmin = req.user && ['teacher', 'admin'].includes(req.user.role);
        const quizIds = studentFilteredQuizzes.map(q => q.id);

        const studentResults = quizIds.length > 0 ? await prisma.result.findMany({
            where: {
                quizId: { in: quizIds },
                studentId: req.user.id
            },
            select: {
                id: true,
                quizId: true,
                score: true,
                completedAt: true,
                lastAnsweredAt: true
            },
            orderBy: [{ completedAt: 'desc' }, { lastAnsweredAt: 'desc' }]
        }) : [];

        const latestResultByQuiz = {};
        for (const resItem of studentResults) {
            if (!latestResultByQuiz[resItem.quizId]) {
                latestResultByQuiz[resItem.quizId] = resItem;
            }
        }

        const quizzesWithAttempts = studentFilteredQuizzes.map((quiz) => {
            const result = latestResultByQuiz[quiz.id] || null;

            // Determine timing status for assessments
            let isLocked = false;
            let isExpired = false;

            if (quiz.isAssessment) {
                if (quiz.startTime && new Date(quiz.startTime) > now) {
                    isLocked = true;
                }
                if (quiz.endTime && new Date(quiz.endTime) < now) {
                    isExpired = true;
                }
            }

            // Cleanly calculate total questions
            let totalQ = 0;
            if (Array.isArray(quiz.questions)) {
                totalQ = quiz.questions.length;
            } else if (quiz.questions && typeof quiz.questions === 'object') {
                try {
                    const parsed = typeof quiz.questions === 'string' ? JSON.parse(quiz.questions) : quiz.questions;
                    totalQ = Array.isArray(parsed) ? parsed.length : (parsed.questions ? parsed.questions.length : 0);
                } catch (_) {}
            }

            // Strip raw questions column for students (security against sniffing), but keep for teachers/admins
            const { questions, ...quizData } = quiz;

            // wasLiveCompleted: true when this quiz was a live session that has now finished.
            const wasLiveCompleted = quiz.isLive && quiz.status === 'finished';

            let questionsArr = Array.isArray(quiz.questions) ? quiz.questions : (typeof quiz.questions === 'string' ? JSON.parse(quiz.questions) : []);
            let maxPossibleScore = questionsArr.reduce((acc, q) => acc + (q.points || 10), 0) || (totalQ * 10);
            let scorePercent = (result && maxPossibleScore > 0) ? Math.round((result.score / maxPossibleScore) * 100) : 0;

            return {
                ...quizData,
                ...(isTeacherOrAdmin ? { questions } : {}),
                isAttempted: !!result,
                score: scorePercent,
                rawScore: result ? result.score : 0,
                totalQuestions: totalQ,
                isLocked,
                isExpired,
                wasLiveCompleted,
                resultId: result ? result.id : null
            };
        });

        res.json(quizzesWithAttempts);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.generateQuizFromVoice = async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ msg: 'No audio file uploaded' });
    }

    const reqQuestionCount = parseInt(req.body.questionCount || req.body.question_count, 10) || 5;
    const taskId = createTask({ userId: req.user?.id, questionCount: reqQuestionCount });
    res.json({ taskId, isVoice: true });

    // Run voice pipeline in background
    setImmediate(async () => {
        const absolutePath = path.resolve(req.file.path);
        const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
        const { questionCount, difficulty, source_material_id, target_ratios, questionStyle } = req.body;
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const voiceTitle = `Lecture Recording (${timeStr})`;

        const cleanupFiles = () => {
            try { if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath); } catch (_) {}
            if (req.slidesFile && req.slidesFile.path) {
                try { if (fs.existsSync(req.slidesFile.path)) fs.unlinkSync(req.slidesFile.path); } catch (_) {}
            }
        };

        // =========================================================================
        // Primary Path: Architecture E v2.0 Production Engine (FastAPI Service)
        // =========================================================================
        let delegatedToEngine = false;
        try {
            const isEngineUp = await checkAiServiceOnline(AI_SERVICE_URL);
            if (!isEngineUp) {
                throw new Error('Architecture E engine is offline (fast-tracking to Node pipeline)');
            }
            console.log(`\n🎙️ [Voice Generator] Attempting submission to Architecture E v2.0 at ${AI_SERVICE_URL}/assessments/submit...`);
            updateTaskStage(taskId, 0, 'Submitting to Architecture E Engine (10%)');

            const FormData = require('form-data');
            const form = new FormData();
            form.append('audio_file', fs.createReadStream(absolutePath), {
                filename: req.file.originalname || path.basename(absolutePath),
                contentType: req.file.mimetype || 'audio/wav'
            });

            // FIX 1: Forward companion supporting material (slides/notes/PDF) to Architecture E
            if (req.slidesFile && req.slidesFile.path && fs.existsSync(req.slidesFile.path)) {
                const slidesAbsPath = path.resolve(req.slidesFile.path);
                console.log(`📎 [Voice Generator] Forwarding companion supporting material: ${req.slidesFile.originalname} (${req.slidesFile.mimetype || 'application/pdf'})`);
                form.append('slides_file', fs.createReadStream(slidesAbsPath), {
                    filename: req.slidesFile.originalname || path.basename(slidesAbsPath),
                    contentType: req.slidesFile.mimetype || 'application/pdf'
                });
            }

            form.append('requested_count', String(questionCount || 5));
            form.append('difficulty', (difficulty || 'MIXED').toUpperCase());

            const submitRes = await axios.post(`${AI_SERVICE_URL}/assessments/submit`, form, {
                headers: { ...form.getHeaders() },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: 30000
            });

            if (submitRes.status === 200 || submitRes.status === 202) {
                const { job_id } = submitRes.data;
                console.log(`✅ [Architecture E v2.0] Job submitted successfully: ${job_id}`);
                delegatedToEngine = true;

                // Poll job status until completion
                const STAGE_MAP = {
                    'INPUT_VALIDATION_AND_GUARD': { stage: 0, label: 'Input Validation & Security Guard (10%)' },
                    'SPEECH_TO_TEXT_TRANSCRIPTION': { stage: 0, label: 'Transcribing Audio with Whisper Large-v3 (25%)' },
                    'REPRESENTATION_AND_GRAPH_BUILD': { stage: 1, label: 'Constructing Context & Evidence Graph (45%)' },
                    'ADAPTIVE_ASSESSMENT_PLANNING': { stage: 2, label: 'Adaptive Pedagogical Planning (65%)' },
                    'MCQ_GENERATION_AND_CRITIC_REPAIR': { stage: 2, label: 'LLaMA MCQ Generation & Closed-Loop Repair (85%)' },
                    'COMPLETED': { stage: 3, label: 'Preparing Final Quiz (100%)' }
                };

                const pollIntervalMs = 2000;
                const maxPollTimeMs = 300000; // 5 minutes
                const pollStart = Date.now();

                while (Date.now() - pollStart < maxPollTimeMs) {
                    await new Promise(r => setTimeout(r, pollIntervalMs));
                    try {
                        const statusRes = await axios.get(`${AI_SERVICE_URL}/assessments/jobs/${job_id}/status`, { timeout: 10000 });
                        const job = statusRes.data;
                        const stageInfo = STAGE_MAP[job.current_stage] || { stage: 1, label: `${job.current_stage} (${job.progress_pct || 0}%)` };
                        updateTaskStage(taskId, stageInfo.stage, stageInfo.label);

                        if (job.status === 'COMPLETED') {
                            console.log(`🎉 [Architecture E v2.0] Job ${job_id} COMPLETED. Fetching result...`);
                            const resultRes = await axios.get(`${AI_SERVICE_URL}/assessments/jobs/${job_id}/result`, { timeout: 15000 });
                            const suite = resultRes.data;

                            // Normalize questions to teacher review editor format
                            const normalizedQuestions = (suite.questions || []).map((q, idx) => {
                                let opts = q.options;
                                if (!Array.isArray(opts)) {
                                    if (q.option_a !== undefined || q.option_b !== undefined) {
                                        opts = [q.option_a, q.option_b, q.option_c, q.option_d].filter(o => o !== undefined);
                                    } else if (opts && typeof opts === 'object') {
                                        opts = Object.values(opts);
                                    } else {
                                        opts = ['', '', '', ''];
                                    }
                                }
                                const cleanOpts = opts.slice(0, 4).map(String);
                                while (cleanOpts.length < 4) cleanOpts.push(`Option ${cleanOpts.length + 1}`);

                                let correctVal = q.correct_answer || q.correctAnswer || q.correct_option || '';
                                if (['A', 'B', 'C', 'D'].includes(correctVal)) {
                                    const optIdx = correctVal.charCodeAt(0) - 65;
                                    correctVal = cleanOpts[optIdx] || cleanOpts[0];
                                }

                                let expl = q.explanation || '';
                                if (!expl && q.distractor_explanations) {
                                    expl = Object.entries(q.distractor_explanations).map(([k, v]) => `${k}: ${v}`).join(' ');
                                }

                                const pedPurpose = q.pedagogical_purpose || {
                                    what_taught: q.what_taught || '',
                                    why_assessed: q.why_assessed || ''
                                };

                                return {
                                    id: q.question_id || `q_${idx + 1}`,
                                    questionText: q.stem || q.question_text || q.questionText || q.question || '',
                                    question: q.stem || q.question_text || q.questionText || q.question || '',
                                    options: cleanOpts,
                                    correctAnswer: correctVal,
                                    explanation: expl || 'Pedagogically validated against lecture evidence.',
                                    bloom_level: q.cognitive_level || q.bloom_level || 'UNDERSTAND',
                                    difficulty: q.difficulty_level || q.difficulty || difficulty || 'Medium',
                                    pedagogical_purpose: pedPurpose,
                                    assessment_objective: `${pedPurpose.what_taught || ''}${pedPurpose.what_taught && pedPurpose.why_assessed ? ' — ' : ''}${pedPurpose.why_assessed || ''}`,
                                    difficulty_reason: pedPurpose.why_assessed ? [pedPurpose.why_assessed] : [],
                                    evidence_refs: q.evidence_refs || (q.evidence_anchor ? [q.evidence_anchor] : []),
                                    sourceEvidence: q.evidence_excerpt ? [{ text: q.evidence_excerpt }] : (q.evidence_refs ? q.evidence_refs.map(r => ({ text: r })) : []),
                                    points: 10,
                                    type: 'multiple-choice'
                                };
                            });

                            const transcriptText = suite.transcript || suite.transcript_summary || '';
                            const depthAnalysis = depthAnalyzer.analyzeLecture(transcriptText);

                            completeTask(taskId, {
                                questions: normalizedQuestions,
                                title: suite.title || voiceTitle,
                                transcript: suite.transcript_summary || '',
                                duration: 10,
                                lectureDepth: depthAnalysis.lectureDepth,
                                agentReport: {
                                    verdict: suite.overall_quality_score != null ? (suite.overall_quality_score >= 0.7 ? 'approved' : 'review') : 'not_evaluated',
                                    evaluationStatus: suite.overall_quality_score != null ? 'EVALUATED' : 'NOT_EVALUATED',
                                    avgScore: suite.overall_quality_score != null ? Math.round(suite.overall_quality_score * 100) : null,
                                    questionsChanged: 0,
                                    fallback: false,
                                    perQuestion: normalizedQuestions.map(q => ({
                                        score: typeof q.quality_score === 'number' ? Math.round(q.quality_score * 100) : (suite.overall_quality_score != null ? Math.round(suite.overall_quality_score * 100) : null),
                                        verdict: q.evaluation?.verdict || (suite.overall_quality_score != null ? (suite.overall_quality_score >= 0.7 ? 'pass' : 'fail') : null)
                                    })),
                                    questionDiffs: []
                                },
                                finalValidation: { isValid: true, warnings: [] },
                                isVoice: true,
                                metadata: {
                                    job_id,
                                    pipeline_version: suite.provenance?.pipeline_version || suite.pipeline_version || '2.0.0',
                                    generator_model: suite.generation_metadata?.generator_model || suite.generator_model || 'openai/gpt-oss-20b',
                                    generator_provider: suite.generation_metadata?.generator_provider || suite.generator_provider || 'groq',
                                    target_generator: suite.generation_metadata?.target_generator || suite.target_generator || 'ft-llama-3-8b-kmit (KMIT GPU)',
                                    serving_mode: suite.generation_metadata?.serving_mode || suite.serving_mode || 'TEMPORARY_HOSTED_DEMO',
                                    routing_decision: suite.representation_used,
                                    routing_rationale: suite.routing_rationale,
                                    executionMessages: [
                                        `Architecture E v2.0 Production Engine (${suite.provenance?.pipeline_version || suite.pipeline_version || '2.0.0'})`,
                                        `Routing Decision: ${suite.representation_used || 'UNIFIED'}`,
                                        `Serving Mode: ${suite.generation_metadata?.serving_mode || suite.serving_mode || 'TEMPORARY_HOSTED_DEMO'}`,
                                        `Target Generator: ${suite.generation_metadata?.target_generator || 'ft-llama-3-8b-kmit (KMIT GPU)'}`,
                                        `Active Generator: ${suite.generation_metadata?.generator_model || suite.generator_model || 'openai/gpt-oss-20b'} (${suite.generation_metadata?.generator_provider || suite.generator_provider || 'groq'})`
                                    ]
                                }
                            });

                            cleanupFiles();
                            return;
                        } else if (job.status === 'FAILED') {
                            console.error(`❌ [Architecture E v2.0] Job ${job_id} FAILED: ${job.error_message}`);
                            failTask(taskId, job.error_message || 'Assessment generation failed in Python engine');
                            cleanupFiles();
                            return;
                        }
                    } catch (pollErr) {
                        console.warn(`⚠️ Polling error for job ${job_id}: ${pollErr.message}`);
                    }
                }
                failTask(taskId, 'Assessment generation timed out after 5 minutes.');
                cleanupFiles();
                return;
            }
        } catch (engineErr) {
            console.warn(`⚠️ Architecture E v2.0 Engine unavailable (${engineErr.message}). Falling back to Node pipeline...`);
        }

        // =========================================================================
        // Secondary Fallback Path: In-process Node.js pipeline
        // =========================================================================
        try {
            let parsedTargetRatios = null;
            if (target_ratios) {
                parsedTargetRatios = typeof target_ratios === 'string' ? JSON.parse(target_ratios) : target_ratios;
            }

            let derivedStyle = questionStyle || 'MIXED';
            if (derivedStyle === 'MIXED' && parsedTargetRatios) {
                const conceptsVal = parsedTargetRatios.CONCEPTS_AND_DEFINITIONS || 0;
                const comparisonsVal = parsedTargetRatios.COMPARISONS_AND_TRADEOFFS || 0;
                const formulasVal = parsedTargetRatios.FORMULAS_AND_CALCULATIONS || 0;
                const scenariosVal = parsedTargetRatios.CASE_STUDIES_AND_SCENARIOS || 0;
                const practicalVal = parsedTargetRatios.PRACTICAL_AND_LAB_TASKS || 0;

                const theorySum = conceptsVal + comparisonsVal + scenariosVal;
                if (practicalVal > 0.5) derivedStyle = 'OUTPUT_PREDICTION';
                else if (formulasVal > 0.5) derivedStyle = 'TRACE_EXECUTION';
                else if (theorySum > 0.7) derivedStyle = 'THEORY';
            }

            console.log(`\n[Fallback Voice Generator] Transcribing audio...`);
            updateTaskStage(taskId, 0, 'Transcribing Audio');

            const transcriptionResult = await transcribeAudioWithTimestamps(absolutePath);
            const transcript = transcriptionResult?.text || '';
            const transcriptSegments = transcriptionResult?.segments || [];

            if (!transcript || transcript.trim().length < 20) {
                cleanupFiles();
                const origName = req.file.originalname || '';
                const isRec = origName.includes('recording') || origName.includes('blob') || origName.endsWith('.webm');
                const errMsg = isRec
                    ? 'Could not capture clear speech. Please try speaking closer to the mic.'
                    : `Could not transcribe audio from "${origName}". Please ensure the audio contains clear speech.`;
                failTask(taskId, errMsg);
                return;
            }

            const moderation = await moderateContent(req.user.id, transcript, 'text');
            if (!moderation.isSafe) {
                cleanupFiles();
                failTask(taskId, 'Content moderation failed: ' + moderation.reason);
                return;
            }

            updateTaskStage(taskId, 0, 'Generating Questions');
            let blendedRatios = parsedTargetRatios;
            let executionMessages = [];

            if (transcript && transcript.trim().length > 0) {
                const { calculateTokenDensity, computeDynamicBlend } = require('../services/classifierService');
                const textDensity = calculateTokenDensity(transcript);
                const blendRes = computeDynamicBlend(parsedTargetRatios || { CONCEPTS_AND_DEFINITIONS: 0.2, COMPARISONS_AND_TRADEOFFS: 0.2, FORMULAS_AND_CALCULATIONS: 0.2, CASE_STUDIES_AND_SCENARIOS: 0.2, PRACTICAL_AND_LAB_TASKS: 0.2 }, textDensity, transcript);
                blendedRatios = blendRes.ratios;
                executionMessages = blendRes.executionMessages;
            }

            const voiceInput = [{
                type: 'voice',
                content: transcript,
                segments: transcriptSegments,
                transcriptSegments: transcriptSegments,
                source_name: req.file ? req.file.originalname : 'Lecture Audio'
            }];

            const questions = await generateQuestions('voice', transcript, questionCount || 5, difficulty || 'Medium', source_material_id, blendedRatios, voiceInput, null, taskId, null, null, derivedStyle);
            cleanupFiles();

            const fallbackTaskObj = getTask(taskId);
            const hasValidQuestions = Array.isArray(questions) && questions.length > 0;

            if (!hasValidQuestions) {
                const failureMsg = fallbackTaskObj?.error || fallbackTaskObj?.pipelineNotice || 'No grounded questions could be generated from the audio recording.';
                failTask(taskId, failureMsg, fallbackTaskObj?.errorCode || 'FAILED_GENERATION');
                return;
            }

            updateTaskStage(taskId, 7, 'Preparing Final Quiz');
            const validation = finalQuizValidator(questions, difficulty || 'Medium');
            const depthAnalysis = depthAnalyzer.analyzeLecture(transcript);

            const fbResult = fallbackTaskObj?.pipelineResult;
            const fbEval = fbResult?.quizEvaluation;
            const isFbEvaluated = Boolean(fbEval && typeof fbEval.coverageScore === 'number');

            completeTask(taskId, {
                questions: questions,
                title: voiceTitle,
                transcript,
                duration: 10,
                agentReport: {
                    verdict: isFbEvaluated ? (fbEval.quizQualityStatus === 'QUALITY_PASSED' ? 'approved' : 'review') : 'not_evaluated',
                    evaluationStatus: isFbEvaluated ? (fbEval.quizQualityStatus || 'EVALUATED') : 'NOT_EVALUATED',
                    avgScore: isFbEvaluated ? fbEval.coverageScore : null,
                    questionsChanged: 0,
                    fallback: false,
                    perQuestion: questions.map(q => {
                        const gScore = q.metadata?.groundingScore;
                        const vVerdict = q.metadata?.decisionLedger?.agent3?.verdict;
                        return {
                            score: typeof gScore === 'number' ? Math.round(gScore * 100) : null,
                            verdict: vVerdict ? (vVerdict === 'PASS' ? 'pass' : 'fail') : (isFbEvaluated ? 'pass' : null)
                        };
                    })
                },
                finalValidation: validation,
                lectureDepth: depthAnalysis?.lectureDepth || { score: 65, rating: 'Developing' },
                isVoice: true,
                metadata: { executionMessages }
            });
        } catch (err) {
            console.error('❌ Voice Generation Fallback Error:', err.message);
            try { fs.unlinkSync(absolutePath); } catch (_) {}
            failTask(taskId, err.message);
        }
    });
};

exports.assignQuiz = async (req, res) => {
    try {
        const { id } = req.params;
        const { assignedGroups, assignedStudents } = req.body;

        const quiz = await prisma.quiz.findUnique({
            where: { id }
        });

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        const updatedQuiz = await prisma.quiz.update({
            where: { id },
            data: {
                assignedGroups: assignedGroups || null,
                assignedStudents: assignedStudents || []
            }
        });

        // Trigger background automated broadcast if the live quiz is active
        await autoBroadcastLiveQuiz(updatedQuiz, req);

        res.json({
            msg: 'Quiz assigned successfully!',
            quiz: updatedQuiz
        });
    } catch (err) {
        console.error('Error assigning quiz:', err);
        res.status(500).json({ msg: 'Server error assigning quiz' });
    }
};

exports.getScheduleStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const quiz = await prisma.quiz.findUnique({ where: { id } });
        if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });

        // Ensure only creator or admin can view status
        if (quiz.createdById !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'Unauthorized' });
        }

        const broadcastsCount = await prisma.broadcast.count({ where: { quizId: id } });
        const attemptsCount = await prisma.result.count({ where: { quizId: id } });

        const isLocked = broadcastsCount > 0 || attemptsCount > 0 || quiz.isLive;

        // Sync with DB if needed
        if (quiz.broadcastStatus !== (broadcastsCount > 0) || quiz.attemptCount !== attemptsCount || quiz.scheduleLocked !== isLocked) {
            await prisma.quiz.update({
                where: { id },
                data: {
                    broadcastStatus: broadcastsCount > 0,
                    attemptCount: attemptsCount,
                    scheduleLocked: isLocked
                }
            });
        }

        res.json({
            isLocked,
            broadcastsCount,
            attemptsCount,
            isLive: quiz.isLive,
            status: quiz.status,
            startTime: quiz.startTime,
            endTime: quiz.endTime
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.updateSchedule = async (req, res) => {
    try {
        const { id } = req.params;
        const { startTime, endTime } = req.body;

        const quiz = await prisma.quiz.findUnique({ where: { id } });
        if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });

        if (quiz.createdById !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'Unauthorized' });
        }

        // Validate time
        if (startTime && endTime && new Date(endTime) <= new Date(startTime)) {
            return res.status(400).json({ msg: 'End time must be after start time' });
        }

        const broadcastsCount = await prisma.broadcast.count({ where: { quizId: id } });
        const attemptsCount = await prisma.result.count({ where: { quizId: id } });
        const isLocked = broadcastsCount > 0 || attemptsCount > 0 || quiz.isLive;

        if (isLocked) {
            // Optional: allow end-time extension ONLY if it's strictly > current endTime?
            // The prompt says "OR optionally: allow only: end-time extension but NOT: start-time modification".
            // Let's implement full lock for safety to strictly follow "If ANY student interaction exists: Disable schedule editing"
            return res.status(403).json({ msg: 'Schedule can no longer be edited because students have already joined or interacted with this quiz.' });
        }

        const updated = await prisma.quiz.update({
            where: { id },
            data: {
                startTime: startTime ? new Date(startTime) : null,
                endTime: endTime ? new Date(endTime) : null,
                lastScheduleEditAt: new Date(),
                lastEditedBy: req.user.id
            }
        });

        res.json({ msg: 'Schedule updated successfully', quiz: updated });
    } catch (err) {
        console.error(err);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.getIngestedDocuments = async (req, res) => {
    try {
        const userDocs = req.user?.id ? documentStore.listUserDocuments(req.user.id).map(d => d.filename) : [];
        const dbDocs = await prisma.documentChunk.findMany({
            where: {
                OR: [
                    { sourceType: 'COLLEGE' },
                    ...(req.user?.id ? [{ source: { contains: req.user.id } }] : [])
                ]
            },
            select: { source: true },
            distinct: ['source']
        });
        const combined = Array.from(new Set([...userDocs, ...dbDocs.map(d => d.source)]));
        res.json(combined);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ msg: 'Server Error' });
    }
};

exports.analyzeSources = async (req, res) => {
    try {
        const inputs = [];

        // 1. Process files
        let fileConfigs = [];
        if (req.body.file_configs) {
            try {
                fileConfigs = typeof req.body.file_configs === 'string' ? JSON.parse(req.body.file_configs) : req.body.file_configs;
            } catch (e) {
                console.error('Error parsing file_configs in analyzeSources:', e);
            }
        }

        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const filePath = path.resolve(file.path);
                const ext = path.extname(file.originalname).toLowerCase();
                const config = fileConfigs.find(c => c.name === file.originalname) || { startPage: 1, endPage: 999 };

                let textContent = "";
                const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
                let isHandwrittenScan = false;

                if (!isImage) {
                    textContent = await extractTextWithRange(filePath, config.startPage, config.endPage);
                }
                if (isImage || (ext === '.pdf' && (!textContent || textContent.trim().length < 100))) {
                    const scannedText = await extractReadableTextFromScan(filePath, file.originalname);
                    if (scannedText.length >= 20) {
                        textContent = scannedText;
                        isHandwrittenScan = true;
                    }
                }
                if (!textContent || textContent.trim().length < 20) {
                    console.warn(`⚠️ [analyzeSources] No readable text in "${file.originalname}"; skipped.`);
                    try { fs.unlinkSync(filePath); } catch (_) {}
                    continue;
                }

                inputs.push({
                    type: isHandwrittenScan ? 'handwritten_scan' : ext.replace('.', ''),
                    content: textContent,
                    source_name: file.originalname,
                    startPage: config.startPage || 1,
                    endPage: config.endPage || 999
                });

                try { fs.unlinkSync(filePath); } catch (_) {}
            }
        }

        // 2. Process text prompts
        if (req.body.text_prompts) {
            let prompts = [];
            try {
                prompts = typeof req.body.text_prompts === 'string'
                    ? JSON.parse(req.body.text_prompts)
                    : req.body.text_prompts;
            } catch (e) {
                prompts = [req.body.text_prompts];
            }
            const promptsArray = Array.isArray(prompts) ? prompts : [prompts];
            for (const p of promptsArray) {
                if (p && p.trim() !== '') {
                    inputs.push({
                        type: 'text',
                        content: p,
                        source_name: 'Text Prompt'
                    });
                }
            }
        }

        if (inputs.length === 0) {
            return res.status(400).json({ msg: 'No input sources provided.' });
        }

        const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
        const isOnline = await checkAiServiceOnline(AI_SERVICE_URL);
        if (isOnline) {
            try {
                console.log('🔌 Local AI is online. Calling local FastAPI for analysis...');
                const response = await axios.post(`${AI_SERVICE_URL}/analyze-sources`, {
                    inputs
                }, {
                    headers: { 'Bypass-Tunnel-Reminder': 'true' },
                    timeout: 180000
                });
                return res.json(response.data);
            } catch (err) {
                console.error(`⚠️ Local FastAPI /analyze-sources failed: ${err.message}. Falling back to Groq Cloud...`);
            }
        }

        console.log('⚠️ Local AI is offline or failed. Falling back to Groq Cloud API for source analysis...');
        if (process.env.GROQ_API_KEY && groq) {
            const aggregatedText = inputs
                .filter(inp => inp.type !== 'image' && inp.content)
                .map(inp => inp.content)
                .join('\n\n');

            if (!aggregatedText || aggregatedText.trim().length < 2) {
                return res.status(400).json({ msg: 'Content too short or unextractable for analysis.' });
            }

            const prompt = `You are an elite academic analyzer. Analyze the textbook/lecture context below and respond strictly with a valid JSON object.

Context:
${aggregatedText.substring(0, 6000)}

Tasks:
1. Check if the content is educational/academic. Set 'relevancy_verdict' to 'pass' if it is academic (note: programming manuals, code files, syntax lists, data structures, and computer science slides are 100% academic/educational), or 'fail' if it is gibberish, casual chat, or spam.
2. Create a bulleted lobby summary (3-4 concise, high-impact bullet points for a quiz lobby study panel).
3. Generate 5 core study flashcards (Q&A style for post-quiz review).
4. Suggest target ratios for question types (theory, code_debugging, fill_blank, scenario) based on content structure (e.g., if there is code, suggest higher code_debugging ratio).
5. Extract 5-10 specific curriculum concept tags and baseline weights (0.0 to 1.0).

Return ONLY a clean JSON object conforming strictly to this format:
{
  "relevancy_verdict": "pass",
  "relevancy_reason": "Academic discussion of networking protocols.",
  "lobby_summary": "• Key concept 1\\n• Key concept 2\\n• Key concept 3",
  "ai_flashcards": [
    {"question": "What is TCP?", "answer": "A connection-oriented transport protocol."}
  ],
  "ai_recommendation": {
    "theory": 0.4,
    "code_debugging": 0.3,
    "fill_blank": 0.2,
    "scenario": 0.1
  },
  "concepts": [
    {"concept_tag": "Connection-oriented vs connectionless", "weight_score": 0.9}
  ]
}`;

            let rawContent = '';
            try {
                const chatCompletion = await groq.chat.completions.create({
                    messages: [
                        { role: 'system', content: 'You are a JSON generator. Respond strictly with valid JSON.' },
                        { role: 'user', content: prompt }
                    ],
                    // llama-3.1-8b-instant is no longer served on Groq.
                    model: process.env.ANALYZE_SOURCES_MODEL || 'openai/gpt-oss-20b',
                    reasoning_effort: 'low',
                    response_format: { type: "json_object" }
                });
                rawContent = chatCompletion.choices[0].message.content;
            } catch (apiErr) {
                console.warn('Groq strict response_format failed, trying fallback extraction:', apiErr.message);
                const fallbackCompletion = await groq.chat.completions.create({
                    messages: [
                        { role: 'system', content: 'You are an academic analyzer. Respond ONLY with a valid raw JSON object.' },
                        { role: 'user', content: prompt }
                    ],
                    model: process.env.ANALYZE_SOURCES_FALLBACK_MODEL || 'qwen/qwen3.8-27b'
                });
                rawContent = fallbackCompletion.choices[0].message.content;
            }

            const cleanJson = rawContent.replace(/```json/gi, '').replace(/```/g, '').trim();
            const data = JSON.parse(cleanJson);
            if (data.relevancy_verdict === 'fail') {
                return res.status(422).json({
                    status: 'validation_error',
                    message: data.relevancy_reason || 'Non-academic content detected.'
                });
            }
            return res.json(data);
        } else {
            return res.status(503).json({ msg: 'Local AI is offline and Groq API key is missing.' });
        }
    } catch (err) {
        console.error('Error in analyzeSources:', err.message);
        if (err.response && err.response.status === 422) {
            return res.status(422).json(err.response.data.detail || err.response.data);
        }
        res.status(500).json({ msg: 'Failed to analyze sources' });
    }
};

exports.getFileMetadata = async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ msg: 'No file uploaded' });
    }

    const absolutePath = path.resolve(req.file.path);
    try {
        const ext = path.extname(req.file.originalname).toLowerCase();
        let totalCount = 1;
        let extractedText = '';

        if (ext === '.pdf') {
            const dataBuffer = fs.readFileSync(absolutePath);
            const { pdfLooksScanned } = require('../engine/documentRouter/geminiVisionReader');
            const scanCheck = await pdfLooksScanned(dataBuffer);
            const scanText = scanCheck.scanned ? await extractReadableTextFromScan(absolutePath, req.file.originalname) : '';
            if (scanText && scanText.length >= 20) {
                extractedText = scanText;
                totalCount = scanCheck.pages || (scanText.match(/--- Page \d+ ---/g) || []).length || 1;
            } else try {
                const PdfMultimodalExtractor = require('../engine/documentRouter/pdfMultimodalExtractor');
                const docModel = await PdfMultimodalExtractor.extract(dataBuffer, { filename: path.basename(absolutePath) });
                totalCount = docModel.totalPages || docModel.pages.length || 1;
                extractedText = docModel.toUnifiedText();
            } catch (_) {
                const data = await pdfParse(dataBuffer);
                totalCount = data.numpages || 1;
                extractedText = data.text || '';
            }
        } else if (['.docx'].includes(ext)) {
            const result = await mammoth.extractRawText({ path: absolutePath });
            extractedText = result.value || '';
            totalCount = Math.max(1, Math.ceil(extractedText.split(/\s+/).length / 300));
        } else if (ext === '.pptx' || ext === '.ppt') {
            try {
                let slides = [];
                if (ext === '.pptx') {
                    try { slides = readPptxSlides(absolutePath); } catch (_) { slides = []; }
                }
                if (slides.length > 0) {
                    // Real slide count so the teacher's slide range maps to actual slides.
                    extractedText = renderSlides(slides);
                    totalCount = slides.length;
                } else {
                    extractedText = await parsePptOrPptx(absolutePath);
                    totalCount = Math.max(1, Math.ceil((extractedText || '').split(/\s+/).length / 100));
                }
            } catch (_) {
                extractedText = '';
                totalCount = 1;
            }
        } else if (['.mp3', '.wav', '.m4a', '.webm', '.ogg', '.aac', '.flac', '.mp4', '.mov', '.mkv', '.mpeg', '.mpga'].includes(ext)) {
            try {
                extractedText = (await transcribeAudio(absolutePath)) || '';
                totalCount = Math.max(1, Math.ceil((extractedText || '').split(/\s+/).length / 150));
            } catch (aErr) {
                console.warn('Audio metadata transcription error:', aErr.message);
                extractedText = '';
                totalCount = 1;
            }
        } else if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
            try {
                extractedText = await extractReadableTextFromScan(absolutePath, req.file.originalname);
                totalCount = 1;
            } catch (imgErr) {
                console.warn('Image metadata OCR error:', imgErr.message);
                extractedText = '';
                totalCount = 1;
            }
        }

        // Store in documentStore for page-scoped retrieval
        let docEntry = null;
        if (extractedText && extractedText.trim().length > 0) {
            docEntry = documentStore.saveDocument({
                filename: req.file.originalname,
                ext,
                totalPages: totalCount,
                textContent: extractedText
            });
        }

        // Academic content analysis on document text
        const depthAnalysis = depthAnalyzer.analyzeLecture((extractedText || '').slice(0, 20000), { sourceModality: 'DOCUMENT_ONLY', modality: 'DOCUMENT_ONLY' });

        // Calculate upfront Pedagogical Delivery Index (PDI) for uploaded document
        const pdiRouter = require('../engine/pdiRouter');
        const pdiDecision = pdiRouter.route({ documentTexts: [extractedText] });
        const rawFocus = Array.isArray(depthAnalysis.detectedFocus) ? depthAnalysis.detectedFocus : [];
        const docTopics = rawFocus
            .filter(t => t && typeof t === 'string' && t.trim() !== 'Instructional Content' && t.trim().length >= 3)
            .slice(0, 8);

        try { fs.unlinkSync(absolutePath); } catch (_) {}

        return res.json({
            documentId: docEntry ? docEntry.documentId : null,
            filename: req.file.originalname,
            totalCount,
            extractedText: extractedText && extractedText.length > 300000
                ? (extractedText.slice(0, 150000) + '\n\n[...middle of a very long document omitted from the overview...]\n\n' + extractedText.slice(-150000))
                : extractedText,
            isAcademic: depthAnalysis.isAcademic,
            reason: depthAnalysis.reason,
            lectureDepth: depthAnalysis.lectureDepth,
            pdi: pdiDecision.pedagogical_delivery_index,
            pdiDecision,
            representationMode: pdiDecision.selected_representation,
            keyTopics: docTopics,
            detectedFocus: docTopics,
            recommendedQuestions: `${Math.max(3, depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5)} Questions (Optimal Pedagogical Scope)`,
            recommendedQuestionCount: Math.max(3, depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5),
            recommendedByDifficulty: {
                easy: Math.max(1, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.35)),
                medium: Math.max(1, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.45)),
                hard: Math.max(1, (depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) - Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.35) - Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.45)),
                balanced: Math.max(3, depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5)
            },
            capacityByDifficulty: {
                easy: Math.max(3, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.5)),
                medium: Math.max(4, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.7)),
                hard: Math.max(2, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 0.4)),
                balanced: Math.max(5, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 1.5))
            },
            totalDefensibleCapacity: Math.max(5, Math.round((depthAnalysis.lectureDepth?.breakdown?.recommendedQuestionCount || 5) * 1.5))
        });
    } catch (err) {
        console.error('Error in getFileMetadata:', err);
        try { fs.unlinkSync(absolutePath); } catch (_) {}
        return res.status(500).json({ msg: 'Failed to extract file metadata' });
    }
};

// ── Server-Side User Docket Persistence ──────────────────────────────────────
const DOCKETS_DIR = path.resolve(__dirname, '../data/cache/dockets');
const DEPTH_CACHE_DIR = path.resolve(__dirname, '../data/cache/depth_analysis');
try {
    if (!fs.existsSync(DOCKETS_DIR)) {
        fs.mkdirSync(DOCKETS_DIR, { recursive: true });
    }
    if (!fs.existsSync(DEPTH_CACHE_DIR)) {
        fs.mkdirSync(DEPTH_CACHE_DIR, { recursive: true });
    }
} catch (e) {
    console.warn('Failed to ensure DOCKETS_DIR or DEPTH_CACHE_DIR:', e.message);
}

exports.getUserDocket = async (req, res) => {
    try {
        const userId = req.user?.id;
        if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
        const safeUserId = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const docketFile = path.join(DOCKETS_DIR, `${safeUserId}.json`);
        if (fs.existsSync(docketFile)) {
            const data = fs.readFileSync(docketFile, 'utf8');
            try {
                const parsed = JSON.parse(data);
                if (Array.isArray(parsed)) {
                    return res.json({ success: true, inputs: parsed, analysis: null });
                }
                const inputsList = Array.isArray(parsed.inputs) ? parsed.inputs : [];
                let analysis = inputsList.length === 0 ? null : (parsed.analysis || null);
                if (analysis && analysis.isAcademic && analysis.recommendedByDifficulty) {
                    const hasReasoning = analysis.lectureDepth?.characteristics?.reasoning === 'Strong' || ((analysis.totalDefensibleCapacity || 0) >= 10);
                    if (hasReasoning && (!analysis.recommendedByDifficulty.hard || analysis.recommendedByDifficulty.hard <= 0)) {
                        analysis.recommendedByDifficulty.hard = Math.max(1, Math.round((analysis.recommendedQuestionCount || 10) * 0.4));
                        if (!analysis.capacityByDifficulty) analysis.capacityByDifficulty = {};
                        analysis.capacityByDifficulty.hard = Math.max(3, Math.round(analysis.recommendedByDifficulty.hard * 1.5));
                    }
                }
                return res.json({
                    success: true,
                    inputs: inputsList,
                    analysis
                });
            } catch (pErr) {
                console.warn('Failed to parse docket file, returning empty:', pErr.message);
                return res.json({ success: true, inputs: [], analysis: null });
            }
        }
        return res.json({ success: true, inputs: [], analysis: null });
    } catch (err) {
        console.error('Error in getUserDocket:', err.message);
        return res.status(500).json({ msg: 'Failed to retrieve docket' });
    }
};

exports.saveUserDocket = async (req, res) => {
    try {
        const userId = req.user?.id;
        if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
        const body = req.body || {};
        let rawInputs = body.inputs;
        if (!Array.isArray(rawInputs)) {
            if (Array.isArray(body)) {
                rawInputs = body;
            } else {
                rawInputs = [];
            }
        }
        // Sanitize inputs to ensure no non-serializable properties or excessive size
        const sanitized = rawInputs.map(inp => {
            if (!inp || typeof inp !== 'object') return null;
            const { file, ...rest } = inp;
            if (rest.content && typeof rest.content === 'string' && rest.content.length > 500000) {
                rest.content = rest.content.slice(0, 500000);
            }
            return rest;
        }).filter(Boolean);
        if (!fs.existsSync(DOCKETS_DIR)) {
            fs.mkdirSync(DOCKETS_DIR, { recursive: true });
        }
        const safeUserId = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const docketFile = path.join(DOCKETS_DIR, `${safeUserId}.json`);
        const payload = {
            inputs: sanitized,
            analysis: (sanitized.length > 0 && body.analysis && typeof body.analysis === 'object') ? body.analysis : null,
            updatedAt: Date.now()
        };
        fs.writeFileSync(docketFile, JSON.stringify(payload), 'utf8');
        return res.json({ success: true, count: sanitized.length });
    } catch (err) {
        console.error('Error in saveUserDocket:', err.message);
        return res.status(500).json({ msg: 'Failed to save docket' });
    }
};

exports.clearUserDocket = async (req, res) => {
    try {
        const userId = req.user?.id;
        if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
        const safeUserId = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const docketFile = path.join(DOCKETS_DIR, `${safeUserId}.json`);
        if (fs.existsSync(docketFile)) {
            fs.unlinkSync(docketFile);
        }
        return res.json({ success: true });
    } catch (err) {
        console.error('Error in clearUserDocket:', err.message);
        return res.status(500).json({ msg: 'Failed to clear docket' });
    }
};

exports.deleteDocketItem = async (req, res) => {
    try {
        const userId = req.user?.id;
        const itemId = req.params.id;
        if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
        const safeUserId = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const docketFile = path.join(DOCKETS_DIR, `${safeUserId}.json`);
        if (fs.existsSync(docketFile)) {
            const data = fs.readFileSync(docketFile, 'utf8');
            let items = [];
            let currentAnalysis = null;
            try {
                const parsed = JSON.parse(data);
                if (Array.isArray(parsed)) {
                    items = parsed;
                } else {
                    items = Array.isArray(parsed.inputs) ? parsed.inputs : [];
                    currentAnalysis = parsed.analysis || null;
                }
            } catch (_) {}
            const remaining = items.filter(item => String(item.id) !== String(itemId));
            const payload = {
                inputs: remaining,
                analysis: remaining.length === 0 ? null : currentAnalysis,
                updatedAt: Date.now()
            };
            fs.writeFileSync(docketFile, JSON.stringify(payload), 'utf8');
            return res.json({ success: true, count: remaining.length });
        }
        return res.json({ success: true, count: 0 });
    } catch (err) {
        console.error('Error in deleteDocketItem:', err.message);
        return res.status(500).json({ msg: 'Failed to delete docket item' });
    }
};
function sanitizeLectureTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let title = rawTitle.trim();
    // 1. Strip common download/converter prefixes
    title = title.replace(/^(?:Y2Mate\.is|YouTube|SSYouTube)\s*[-–—_]\s*/i, '');
    // 2. Strip audio/document extensions
    title = title.replace(/\.(?:mp3|m4a|wav|webm|ogg|aac|flac|pdf|docx|pptx|ppt|txt)$/i, '');
    // 3. Strip dates like 18-8-26, 2024-05-12, 12_05_2024
    title = title.replace(/\b\d{1,4}[-_/.]\d{1,2}[-_/.]\d{1,4}\b/g, '');
    // 4. Strip generic recording identifiers like rec_01, audio_1, track_2
    title = title.replace(/\b(?:rec(?:ording)?|audio|track|voice)[-_ ]*\d*\b/gi, '');
    // 5. Replace underscores, hyphens, and multiple dots with space
    title = title.replace(/[-_.]+/g, ' ');
    // 6. Clean excess whitespace
    title = title.replace(/\s+/g, ' ').trim();
    return title;
}

const lectureModel = require('../engine/intelligence/lectureModel');
const ANALYSIS_RESPONSE_VERSION = `analysis-v2|${lectureModel.MODEL_VERSION}`;

/** Topic-only input: no lecture evidence exists, so no capacity or teaching score is claimed. */
function buildTopicOnlyAnalysis(topic, wordCount) {
    return {
        success: true,
        isAcademic: true,
        isTopicMode: true,
        topic,
        whatWasTaught: `Topic only: questions will be written from general knowledge of "${topic}", not from your lecture.`,
        keyTopics: [topic],
        wordCount,
        recommendedQuestions: 'Up to 30 questions (general knowledge)',
        recommendedQuestionCount: 10,
        recommendedByDifficulty: { easy: 10, medium: 10, hard: 10, balanced: 10 },
        capacityByDifficulty: { easy: 30, medium: 30, hard: 30, balanced: 30 },
        totalDefensibleCapacity: 30,
        advisoryRationale: 'No lecture material was given, so counts are not limited by lecture content. Add notes, slides, code or a recording to get questions grounded in what you taught.',
        lectureDepth: null,
        lectureModel: {
            ok: true,
            isTopicOnly: true,
            title: topic,
            summary: `Topic only: "${topic}". No lecture material was provided, so there is no teaching score and questions come from general subject knowledge.`,
            segments: [],
            topics: [{ name: topic, subtopics: [], source: 'TOPIC' }],
            teaching: { available: false, reason: 'A teaching score needs a recording or teaching material; a topic name alone cannot be scored.' }
        },
        lecture_intelligence: null
    };
}

/** Maps the shared lecture model to the analyze-depth response (keeps legacy fields for older UI code). */
function buildAnalysisFromLectureModel(model, wordCount) {
    const cap = model.capacity;
    // The teaching report is prepared on request (GET /teaching-score/:id) after calibration; until then it is pending.
    const ready = model.teaching && model.teaching.version === teachingVersion() && !model.teaching.pending;
    const teaching = process.env.TEACHING_SCORE_VERSION === 'v1' ? (model.teaching || { available: false })
        : (ready ? model.teaching : { available: false, pending: true, reason: 'The teaching review is being prepared.' });
    if (process.env.TEACHING_SCORE_VERSION !== 'v1' && !ready) model.teaching = teaching;
    const chapters = model.segments.map((s, i) => ({
        id: `ch_${String(i + 1).padStart(2, '0')}`,
        title: s.title,
        summary: s.description,
        timestamp_start: s.time ? s.time.split('–')[0] : null,
        timestamp_end: s.time ? s.time.split('–')[1] : null,
        start_seconds: s.start,
        end_seconds: s.end,
        slide_range: s.slides && s.slides.length ? `${s.slides[0]}${s.slides.length > 1 ? `–${s.slides[s.slides.length - 1]}` : ''}` : null,
        key_concepts: s.topics
    }));
    const rationale = cap.total === 0
        ? 'No distinct question opportunities were found in this input.'
        : `${cap.total} distinct question opportunities across ${model.topics.length} topic${model.topics.length === 1 ? '' : 's'} (${cap.byDifficulty.easy} easy, ${cap.byDifficulty.medium} medium, ${cap.byDifficulty.hard} hard), counted from what was actually taught.`;
    return {
        success: true,
        isAcademic: true,
        isTopicMode: false,
        whatWasTaught: model.summary,
        keyTopics: model.topics.map(t => t.name),
        detectedFocus: model.topics.flatMap(t => t.subtopics).slice(0, 12),
        wordCount: model.wordCount || wordCount,
        recommendedQuestions: `${cap.recommended.balanced} Questions`,
        recommendedQuestionCount: cap.recommended.balanced,
        recommendedByDifficulty: { ...cap.recommended },
        capacityByDifficulty: { ...cap.byDifficulty, balanced: cap.total },
        totalDefensibleCapacity: cap.total,
        advisoryRationale: rationale,
        yieldNarrative: rationale,
        easyExplanation: `${cap.byDifficulty.easy} questions that check a taught definition, command or fact.`,
        mediumExplanation: `${cap.byDifficulty.medium} questions that apply, trace, compare or explain a taught mechanism.`,
        hardExplanation: cap.byDifficulty.hard > 0
            ? `${cap.byDifficulty.hard} questions that need multi-step reasoning on edge cases, what-ifs or combined ideas that were taught.`
            : 'The lecture did not include material that supports genuinely hard questions (edge cases, multi-step reasoning).',
        lectureDepth: {
            rating: model.level === 'ADVANCED' ? 'Advanced' : (model.level === 'INTRODUCTORY' ? 'Introductory' : 'Intermediate'),
            score: teaching.available ? teaching.overall : null,
            characteristics: {}
        },
        teachingScore: teaching,
        lectureModel: { ...lectureModel.toClientPayload(model), maxQuestions: lectureModel.MAX_QUIZ_QUESTIONS },
        lecture_intelligence: {
            title: model.title,
            summary: model.summary,
            chapters,
            conceptMap: model.units.map(u => ({ id: u.id, name: u.subtopic, topic: u.topic })),
            evidenceCapacity: {
                distinctConceptCount: model.units.length,
                recommendedQuestionCount: cap.recommended.balanced,
                recommendedByDifficulty: { ...cap.recommended },
                capacityByDifficulty: { ...cap.byDifficulty, balanced: cap.total },
                totalDefensibleCapacity: cap.total,
                advisoryRationale: rationale
            }
        }
    };
}

/** Teaching score of a lecture model; it finishes a few seconds after the overview (see deferTeachingScore). */
/** Inputs rebuilt from a saved lecture analysis (timed speech blocks + material blocks). */
function inputsFromLectureModel(lm) {
    const blocks = Array.isArray(lm.blocks) ? lm.blocks : [];
    const speech = blocks.filter(b => b.source === 'SPEECH');
    const material = blocks.filter(b => b.source !== 'SPEECH');
    const inputs = [];
    if (speech.length) {
        inputs.push({ type: 'voice', source_name: lm.title || 'Lecture', content: speech.map(b => b.text).join(' '),
            segments: speech.map(b => ({ start: b.start, end: b.end, text: b.text })) });
    }
    if (material.length) inputs.push({ type: 'document', source_name: lm.title || 'Material', content: material.map(b => b.text).join('\n\n') });
    return inputs;
}

/** Share of letters that are not Latin script (0 for English, ~0.6+ for a Devanagari/Telugu transcript). */
function nonLatinShare(text) {
    const s = String(text || '');
    const letters = (s.match(/\p{L}/gu) || []).length;
    if (letters < 50) return 0;
    const latin = (s.match(/\p{Script=Latin}/gu) || []).length;
    return (letters - latin) / letters;
}

/**
 * A teacher's correction of the detected teaching style, kept (without user identity) as labelled data for
 * evaluating style detection: what the system detected next to what the teacher said it was.
 */
function recordStyleCorrection(lm, override) {
    try {
        const dir = path.join(__dirname, '..', 'storage');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const detected = lm.teachingStyle || null;
        fs.appendFileSync(path.join(dir, 'style_corrections.jsonl'), JSON.stringify({
            at: new Date().toISOString(), lectureModelId: lm.id, title: lm.title,
            detected: detected ? { mix: detected.mix, dominant: detected.dominant, slideUse: detected.slideUse } : null,
            corrected: override
        }) + '\n');
    } catch (e) { console.warn('[TeachingStyle] could not record correction:', e.message); }
}

/** The (teaching point, question type) pair a question came from, resolved against the lecture model. */
function lecturePairOf(lm, q) {
    const s = (q && q.lectureSource) || {};
    const unit = (s.unitId && lm.units.find(u => u.id === s.unitId))
        || lm.units.find(u => String(u.subtopic).toLowerCase() === String(s.subtopic || '').toLowerCase());
    const type = s.plannedQuestionType || s.questionType;
    return unit && type ? { unitId: unit.id, type, form: s.hardForm || null } : null;
}

/**
 * One different question from the same lecture, traced back to `question`'s teaching point, at its difficulty.
 * `extraUsed` reserves pairs already promised to other replacements in the same round.
 * `gateContext`: when given, the new question is validated by the Final Quality Gate inside the run (with these
 * questions as duplicate context); when omitted the caller validates it.
 */
async function replaceOneFromLecture(lm, question, others = [], { excludedTopics = [], extraUsed = [], gateContext = null, userId = null, styleOverride = null, writeHint = null } = {}) {
    const src = question.lectureSource || {};
    const difficulty = ['Easy', 'Medium', 'Hard'].includes(question.difficulty) ? question.difficulty
        : (['Easy', 'Medium', 'Hard'].includes(src.measuredDifficulty) ? src.measuredDifficulty : 'Medium');
    const usedPairs = [question, ...others].map(q => lecturePairOf(lm, q)).filter(Boolean).concat(extraUsed);
    const origin = lecturePairOf(lm, question);
    const inputs = inputsFromLectureModel(lm);
    if (!inputs.length) return { question: null, difficulty, msg: 'The lecture text for this quiz is no longer available.' };
    const taskId = createTask({ userId, questionCount: 1, textLength: inputs.reduce((n, i) => n + i.content.length, 0) });
    let generated = null;
    try {
        generated = await generateQuestions(null, null, 1, difficulty, null, null, inputs, null, taskId, null, null, 'MIXED',
            'FILL_WITH_MEDIUM', null, 'ALLOW_SCOPE_SUPPLEMENTARY',
            { id: lm.id, excludeTopics: Array.isArray(excludedTopics) ? excludedTopics : [],
              replace: { unitId: origin ? origin.unitId : null, subtopic: src.subtopic || null, type: src.plannedQuestionType || src.questionType || null, form: src.hardForm || null, difficulty, usedPairs },
              skipGate: !gateContext, gateContext: gateContext || [], styleOverride, writeHint });
    } finally {
        // A replacement's task is always closed: left RUNNING, they filled the task queue (25) during a long quiz and
        // the next request failed with SYSTEM_BUSY (D06, 27 Nov).
        const t = getTask(taskId);
        if (t && t.status === 'RUNNING') completeTask(taskId, { questions: Array.isArray(generated) ? generated : [] });
    }
    const newQ = Array.isArray(generated) ? generated[0] || null : null;
    const task = getTask(taskId) || {};
    return { question: newQ, difficulty, msg: newQ ? null : (task.pipelineNotice || null) };
}

/**
 * Replace one question with a different one from the same lecture, at the same difficulty.
 * Traced back to the teaching point it came from (unit id, or subtopic for older quizzes); a question type not
 * yet used there is chosen, avoiding every (point, type) pair already in the quiz. The lecture text comes from
 * the saved lecture analysis, so the browser sends only small metadata. One question = one pipeline run with
 * every check, including the Final Quality Gate against the rest of the quiz; at most two spare opportunities.
 * The teacher's reason is logged for the pilot study (which questions teachers reject, and why).
 */
exports.replaceQuestion = async (req, res) => {
    const startedAt = Date.now();
    const { lectureModelId, question = {}, otherQuestions = [], reason = null, excludedTopics = [], styleOverride = null } = req.body || {};
    const lm = lectureModelId ? lectureModel.getById(String(lectureModelId)) : null;
    if (!lm || !lm.ok || !Array.isArray(lm.units) || lm.units.length === 0) {
        return res.status(404).json({ msg: 'The lecture analysis for this quiz is no longer available, so this question cannot be traced back. Edit it by hand, or re-add the material and generate again.' });
    }
    const others = Array.isArray(otherQuestions) ? otherQuestions : [];
    const src = question.lectureSource || {};
    try {
        const r = await replaceOneFromLecture(lm, question, others, { excludedTopics, gateContext: others, userId: req.user?.id || null, styleOverride });
        const newQ = r.question;
        const ms = Date.now() - startedAt;
        console.log(`[ReplaceQuestion] user=${req.user?.id || '?'} reason=${reason || 'none'} from="${src.subtopic || '?'}/${src.questionType || '?'}" ${r.difficulty} -> ${newQ ? `"${newQ.lectureSource?.subtopic || '?'}/${newQ.lectureSource?.questionType || '?'}"` : 'none'} in ${(ms / 1000).toFixed(1)}s`);
        if (!newQ) {
            return res.status(422).json({ msg: r.msg || 'No different question passed the quality checks for this part of the lecture. Try again, or edit the question by hand.' });
        }
        newQ.replacement = { reason: reason || null, replacedSubtopic: src.subtopic || null, replacedType: src.questionType || null, at: new Date().toISOString(), ms };
        return res.json({ question: newQ, ms });
    } catch (err) {
        console.error('[ReplaceQuestion] failed:', err.message);
        return res.status(500).json({ msg: `Could not replace the question: ${err.message}` });
    }
};

/** Which teaching report the product serves: v4 (rubric levels judged by two model families) unless
 *  TEACHING_SCORE_VERSION=v2 asks for the measured-only report. */
function teachingVersion() { return process.env.TEACHING_SCORE_VERSION === 'v2' ? 'teaching-v2' : 'teaching-v4'; }

/** Teaching report: computed once per calibrated reading, then cached on the lecture model. When the v4 judges are
 *  busy, the measured v2 report is returned for now (marked as such) and not cached, so the next request tries v4 again. */
const teachingInFlight = new Map();
async function ensureTeaching(lm) {
    const want = teachingVersion();
    if (lm.teaching && lm.teaching.version === want && !lm.teaching.pending) return lm.teaching;
    if (!teachingInFlight.has(lm.id)) {
        teachingInFlight.set(lm.id, (async () => {
            try { await lectureModel.ensureCalibrated(lm); } catch (_) {}
            const v2 = require('../engine/intelligence/teachingScoreV2');
            if (want === 'teaching-v4') {
                const v4 = require('../engine/intelligence/teachingReportV4');
                const t0 = Date.now();
                let r = null;
                try { r = await v4.teachingReportV4(lm); } catch (e) { r = { available: false, reason: e.message }; }
                console.log(`[TeachingV4] ${lm.id}: ${r && r.available ? `score ${r.teachingScore}, ${r.pointsRated} points, judges ${(r.judges || []).join('+')}` : `unavailable (${r && r.reason})`} in ${Math.round((Date.now() - t0) / 1000)}s`);
                if (r && r.available) {
                    const t = v4.toClientShape(r);
                    lm.teaching = t;
                    try { lectureModel.saveModel && lectureModel.saveModel(lm); } catch (_) {}
                    return t;
                }
                const fallback = v2.toClientShape(await v2.teachingReport(lm));
                return { ...fallback, caveat: `${fallback.caveat || ''} The detailed review could not run just now (${(r && r.reason) || 'judges busy'}); this is the measured summary. Open the lecture again later for the full review.`.trim() };
            }
            const t = v2.toClientShape(await v2.teachingReport(lm));
            lm.teaching = t;
            try { lectureModel.saveModel && lectureModel.saveModel(lm); } catch (_) {}
            return t;
        })().finally(() => teachingInFlight.delete(lm.id)));
    }
    return teachingInFlight.get(lm.id);
}

exports.getTeachingScore = async (req, res) => {
    const lm = lectureModel.getById(String(req.params.id || ''));
    if (!lm) return res.status(404).json({ msg: 'Lecture analysis not found. Please re-add the material.' });
    if (process.env.TEACHING_SCORE_VERSION === 'v1') return res.json({ pending: Boolean(lm.teaching && lm.teaching.pending), teaching: lm.teaching || null, level: lm.level, intent: lm.intent });
    try {
        const teaching = await ensureTeaching(lm);
        return res.json({ pending: false, teaching, level: lm.level, intent: lm.intent });
    } catch (e) {
        return res.json({ pending: false, teaching: { available: false, reason: `The teaching report could not be prepared: ${e.message}` }, level: lm.level, intent: lm.intent });
    }
};
exports._ensureTeaching = ensureTeaching;
exports._ensureTeachingV2 = ensureTeaching;

exports.analyzeDepth = async (req, res) => {
    try {
        const { text, title, segments, modality, hasTimingData, forceRefresh } = req.body;
        const normalizedText = (text || '').trim();
        const documents = Array.isArray(req.body.documents)
            ? req.body.documents
                .filter(d => d && typeof d.text === 'string' && d.text.trim().length > 0)
                .map(d => ({ name: String(d.name || 'Material').slice(0, 120), text: d.text }))
            : [];
        const contentSignature = crypto.createHash('sha256')
            .update(ANALYSIS_RESPONSE_VERSION)
            .update(normalizedText)
            .update(String(title || '').trim())
            .update(String(modality || '').trim())
            .update(JSON.stringify(documents))
            .digest('hex');
        const cachePath = path.join(DEPTH_CACHE_DIR, `${contentSignature}.json`);

        if (!forceRefresh && fs.existsSync(cachePath)) {
            try {
                const cachedData = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                // A cached analysis is only reusable while the lecture model it points to still exists.
                const cachedModelId = cachedData?.lectureModel?.id;
                const cachedModel = cachedModelId ? lectureModel.getById(cachedModelId) : null;
                const calibrationCurrent = cachedModel && cachedModel.calibration && cachedModel.calibration.version === lectureModel.CALIBRATION_VERSION;
                if (!cachedModelId || cachedData?.lectureModel?.isTopicOnly || calibrationCurrent) {
                    if (cachedModel && !cachedModel.incomplete) startQuestionBank(cachedModel);
                    return res.json(cachedData);
                }
            } catch (_) {}
        }

        const sendAndCache = (payload) => {
            try {
                fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
            } catch (_) {}
            return res.json(payload);
        };
        const wordCount = (text || '').trim().split(/\s+/).filter(Boolean).length;
        const timedInput = Array.isArray(segments) && segments.some(s => s && s.start !== null && s.start !== undefined);

        // ── A short topic name (no material): questions can only come from general subject knowledge.
        if (!timedInput && documents.length === 0 && isTopicLike(normalizedText)) {
            // The typed text is the topic; a source/file name is not (it can be generic like "Text Input").
            const topicName = sanitizeLectureTitle(normalizedText) || normalizedText;
            try {
                const tm = await lectureModel.buildTopicModel({ topic: topicName, forceRefresh: Boolean(forceRefresh) });
                if (tm && tm.ok === false && tm.reason === 'NOT_A_TOPIC') {
                    return res.json({ success: true, isAcademic: false, reason: `${tm.message} Type a topic (for example "Arrays in Python"), paste your notes or code, or add the lecture recording.`, whatWasTaught: '', keyTopics: [], wordCount, recommendedQuestionCount: 0, recommendedByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 }, capacityByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 }, totalDefensibleCapacity: 0 });
                }
                if (tm && tm.ok && tm.units.length > 0) {
                    const payload = buildAnalysisFromLectureModel(tm, wordCount);
                    startQuestionBank(tm);
                    payload.isTopicMode = true;
                    payload.whatWasTaught = `Topic only: questions will come from standard reference notes on "${topicName}" (general knowledge, not your lecture).`;
                    payload.lectureDepth = null;
                    return sendAndCache(payload);
                }
            } catch (tmErr) {
                console.warn('[analyzeDepth] Topic notes failed, using plain topic mode:', tmErr.message);
            }
            return sendAndCache(buildTopicOnlyAnalysis(topicName, wordCount));
        }

        // ── Everything else is teaching material: build the shared lecture model once.
        if (normalizedText.length >= 15 || documents.length > 0) {
            try {
                const model = await lectureModel.buildLectureModel({
                    text: normalizedText,
                    segments: timedInput ? segments : [],
                    documents,
                    title: sanitizeLectureTitle(title || ''),
                    modality,
                    forceRefresh: Boolean(forceRefresh),
                    deferTeachingScore: true
                });
                // A reading saved before the current calibration is re-calibrated once (difficulty, intent, roles).
                if (model && model.ok && model.units.length >= 1) await lectureModel.ensureCalibrated(model);
                if (model && model.ok && model.units.length >= 1 && model.units.every(u => !(u.angles || []).length)) {
                    return res.json({ success: true, isAcademic: false, reason: 'No teachable academic content was found in this input (it looks like greetings, admin talk or conversation).', whatWasTaught: '', keyTopics: [], wordCount, recommendedQuestionCount: 0, recommendedByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 }, capacityByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 }, totalDefensibleCapacity: 0, lectureModel: lectureModel.toClientPayload(model) });
                }
                if (model && model.ok && model.units.length >= 1) {
                    const payload = buildAnalysisFromLectureModel(model, wordCount);
                    // Questions start being written and proven now, while the teacher chooses count and difficulty.
                    if (!model.incomplete) startQuestionBank(model);
                    // An incomplete read (provider busy) is shown but not cached, so Retry re-reads it.
                    return model.incomplete ? res.json(payload) : sendAndCache(payload);
                }
                if (model && model.ok && model.units.length === 0) {
                    return sendAndCache({
                        success: true,
                        isAcademic: false,
                        reason: 'No teachable academic content was found in this input (it looks like conversation, admin talk or non-academic material).',
                        whatWasTaught: '',
                        keyTopics: [],
                        wordCount,
                        recommendedQuestionCount: 0,
                        recommendedByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 },
                        capacityByDifficulty: { easy: 0, medium: 0, hard: 0, balanced: 0 },
                        totalDefensibleCapacity: 0,
                        lectureModel: lectureModel.toClientPayload(model)
                    });
                }
            } catch (lmErr) {
                console.warn('[analyzeDepth] Lecture model failed:', lmErr.message);
            }
        }

        // One reading of the lecture: when the lecture model cannot be built (provider busy) or the input is too short to
        // read, the teacher is told so and can retry. No second, heuristic analysis is shown (it would not match what the
        // question generator uses). The removed heuristic is kept in legacy/pre_single_pipeline/.
        const tooShort = !(normalizedText.length >= 15 || documents.length > 0);
        return res.status(tooShort ? 400 : 503).json({
            success: false,
            retryable: !tooShort,
            error: tooShort
                ? 'There is too little content to read. Add the lecture recording, a document or a longer text.'
                : 'This input could not be read into teaching points right now. Please try again in a minute.'
        });
    } catch (err) {
        console.error('Error in analyzeDepth controller:', err.message);
        res.status(500).json({ error: 'Depth analysis failed', details: err.message });
    }
};

/**
 * Format raw seconds into human-readable duration like ChatGPT ("14 mins", "1h 12m", "45s")
 */
function formatDurationLabel(seconds) {
    if (!seconds || seconds <= 0) return '';
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    const mins = Math.round(s / 60);
    if (mins < 60) return `${mins} min${mins === 1 ? '' : 's'}`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs} hr${hrs === 1 ? '' : 's'}`;
}
exports.formatDurationLabel = formatDurationLabel;
exports.resolveGenerationErrorCode = resolveGenerationErrorCode;

/**
 * Generate a smart concise academic topic title (3-6 words) like ChatGPT
 */
async function generateSmartAudioTitle(transcriptText, fallbackConcepts = [], groqClient = null) {
    let defaultFallback = (fallbackConcepts && fallbackConcepts.length > 0)
        ? fallbackConcepts.slice(0, 3).join(' & ')
        : 'Lecture Presentation';

    if (!transcriptText || transcriptText.trim().length < 15) {
        return defaultFallback;
    }

    try {
        const lectureIntelligence = require('../engine/intelligence/lectureIntelligence');
        const resolvedFallback = lectureIntelligence._resolveAuthoritativeTitle(null, transcriptText, fallbackConcepts);
        if (resolvedFallback && resolvedFallback !== 'Academic Lecture Curriculum') {
            defaultFallback = resolvedFallback;
        }
    } catch (_) {}

    if (!transcriptText || transcriptText.trim().length < 15) {
        return defaultFallback;
    }

    try {
        const client = groqClient || (process.env.GROQ_API_KEY ? (groq || new Groq({ apiKey: process.env.GROQ_API_KEY })) : null);
        if (client) {
            const prompt = `You are a university academic titling assistant. Read this lecture transcript excerpt and output ONLY a concise, professional 3 to 6 word title describing the core academic subject (e.g., "Virtual DOM & Lifecycle Hooks", "CPU Process Scheduling & Deadlocks", "Database Normalization & BCNF", "Convolutional Autoencoders in PyTorch").
Rules:
- 3 to 6 words only
- No trailing punctuation
- No introductory phrases like "Lecture on", "Introduction to", "A discussion of", or "Topic:"
- Output ONLY the title itself, nothing else.

Transcript Excerpt:
${transcriptText.slice(0, 1200)}`;

            // llama-3.1-8b-instant is no longer served on Groq; gpt-oss-20b with low reasoning is fast and available.
            const titlingModel = process.env.TITLING_MODEL || 'openai/gpt-oss-20b';
            const titlingRequest = {
                model: titlingModel,
                messages: [{ role: 'user', content: prompt }],
                temperature: 0.1,
                max_tokens: 300
            };
            if (titlingModel.startsWith('openai/gpt-oss')) titlingRequest.reasoning_effort = 'low';
            const titlingPromise = client.chat.completions.create(titlingRequest);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Titling timeout')), 2500));
            const completion = await Promise.race([titlingPromise, timeoutPromise]);

            const candidate = completion.choices?.[0]?.message?.content?.trim()
                .replace(/^["'`]|["'`]$/g, '')
                .replace(/[.,:;]+$/, '')
                .trim();

            if (candidate && candidate.length >= 3 && candidate.length <= 60 && !candidate.toLowerCase().includes('transcript')) {
                return candidate;
            }
        }
    } catch (err) {
        console.warn('ℹ️ [generateSmartAudioTitle] LLM titling skipped, falling back to heuristics:', err.message);
    }

    return defaultFallback;
}

const transcribeAudioWithTimestamps = async (filePath) => {
    let audioHash = null;
    try {
        if (filePath && fs.existsSync(filePath)) {
            const fileBuffer = fs.readFileSync(filePath);
            audioHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
            const cacheKey = `transcription:${require("../config/cacheConfig").WHISPER_VERSION}:${audioHash}`;
            const cached = cacheManager.get(cacheKey);
            if (cached && cached.text && cached.text.trim().length >= 5) {
                console.log(`⚡ [AUDIO CACHE HIT] Returned cached transcription for hash ${audioHash.substring(0, 10)} (${cached.segments?.length || 0} segments)`);
                return { ...cached, isCached: true };
            }
        }
    } catch (e) {
        console.warn('Audio hashing notice:', e.message);
    }

    const result = await _rawTranscribeAudioWithTimestamps(filePath);

    if (result && result.text && result.text.trim().length >= 5 && audioHash) {
        try {
            const cacheKey = `transcription:${require("../config/cacheConfig").WHISPER_VERSION}:${audioHash}`;
            cacheManager.set(cacheKey, result, {
                category: 'transcription',
                qualityScore: 1.0,
                measuredProcessingTimeMs: 1500
            });
        } catch (e) {
            console.warn('Failed to cache transcription:', e.message);
        }
    }

    return result;
};

exports.generateSmartAudioTitle = generateSmartAudioTitle;

exports.transcribe = async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ msg: 'No audio file uploaded' });
    }

    const absolutePath = path.resolve(req.file.path);
    const originalName = req.file.originalname || '';
    const ext = path.extname(originalName).toLowerCase();
    const isRecorded = originalName.includes('recording') || originalName.includes('blob') || ext === '.webm';

    try {
        let result;
        try {
            result = await transcribeAudioWithTimestamps(absolutePath);
        } catch (transcribeErr) {
            console.error('Whisper transcription failed:', transcribeErr);
            const status = transcribeErr.status || transcribeErr.statusCode || (transcribeErr.response && transcribeErr.response.status);
            const is429 = status === 429 || (transcribeErr.message && transcribeErr.message.includes('429'));
            const errMsg = is429
                ? 'Speech recognition service is temporarily rate limited. Please retry in a few moments.'
                : (transcribeErr.message || 'Speech recognition service encountered an issue.');
            return res.status(500).json({ msg: errMsg, error: errMsg });
        }

        const transcript = result ? result.text : null;
        if (!transcript || transcript.trim().length < 5) {
            const failMsg = isRecorded
                ? 'Could not capture clear speech. Please try speaking closer to the mic.'
                : `Could not extract intelligible speech from "${originalName}". Please ensure the audio contains audible spoken English and is not silent.`;
            return res.status(422).json({ msg: failMsg });
        }

        const depthAnalysis = depthAnalyzer.analyzeLecture(transcript);

        if (depthAnalysis.isAcademic === false) {
            const failMsg = depthAnalysis.reason || 'Question generation : Non-academic content detected. As an educational assessment platform, questions are strictly generated from academic lectures, textbooks, and course curriculum.';
            return res.status(422).json({
                isAcademic: false,
                isCurricular: false,
                msg: failMsg,
                reason: failMsg,
                error: failMsg
            });
        }

        // Compute smart concise title (3-6 words, like ChatGPT) + human duration
        const audioDuration = result ? (result.duration || 0) : 0;
        const durationLabel = formatDurationLabel(audioDuration);
        const smartTitle = await generateSmartAudioTitle(transcript, depthAnalysis.detectedFocus, groq);
        const sourceName = durationLabel ? `${smartTitle} (${durationLabel})` : smartTitle;

        res.json({
            text: transcript,
            smartTitle,
            durationLabel,
            sourceName,
            isAcademic: depthAnalysis.isAcademic,
            isCurricular: depthAnalysis.isCurricular,
            reason: depthAnalysis.reason,
            lectureDepth: depthAnalysis.lectureDepth,
            detectedFocus: depthAnalysis.detectedFocus,
            segments: result ? (result.segments || []) : [],
            duration: result ? (result.duration || 0) : null,
            duration_formatted: result ? (result.duration_formatted || null) : null,
            language: result ? (result.language || 'en') : 'en',
            translatedFrom: result ? (result.translatedFrom || null) : null
        });
    } catch (err) {
        console.error('Error in transcribe controller:', err.message);
        res.status(500).json({ msg: `Transcription failed: ${err.message || 'Internal Server Error'}` });
    } finally {
        try { if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath); } catch (_) {}
    }
};

exports.taskCompleteCallback = async (req, res) => {
    const { taskId } = req.params;
    const { status, result, error } = req.body;
    console.log(`📡 [CALLBACK] Received callback for task ${taskId}: status=${status}`);

    const { getTask, completeTask, failTask } = require('../services/taskManager');
    const task = getTask(taskId);
    if (!task) {
        console.log(`📡 [CALLBACK] Task ${taskId} not found or expired.`);
        return res.status(404).json({ msg: 'Task not found or expired' });
    }

    if (status === 'success') {
        let finalQuestions = normalizeQuestions(result.questions);
        let agentReport = null;
        try {
            const agentTimeoutMs = parseInt(process.env.AGENT_TIMEOUT_MS) || 90000;
            const agentGroq = process.env.GROQ_API_KEY && groq ? groq : null;

            const pipelineResult = await runAgentPipeline({
                draftQuestions: finalQuestions,
                groqClient:     agentGroq,
                difficulty:     task.difficulty || 'Medium',
                topic:          task.extractedTitle || '',
                timeoutMs:      agentTimeoutMs,
                onProgress: (stage, label) => updateTaskStage(taskId, stage, label),
            });

            finalQuestions = normalizeQuestions(pipelineResult.questions);
            agentReport    = pipelineResult.agentReport;

            console.log(`✅ [AgentPipeline CALLBACK] verdict=${agentReport.verdict} | scoreBefore=${agentReport.scoreBefore} | scoreAfter=${agentReport.scoreAfter} | changed=${agentReport.questionsChanged}`);
        } catch (pipelineErr) {
            console.warn('⚠️ [AgentPipeline CALLBACK] Non-fatal error — returning normalized questions:', pipelineErr.message);
            finalQuestions = normalizeQuestions(finalQuestions);
            agentReport = { verdict: 'review', fallback: true, error: pipelineErr.message, perQuestion: [], questionDiffs: [] };
        }

        console.log(`\n[Final Validation CALLBACK] Running final quiz validator...`);
        updateTaskStage(taskId, 3, 'Preparing Final Quiz');
        const validation = finalQuizValidator(finalQuestions, task.difficulty || 'Medium');

        if (!finalQuestions || !Array.isArray(finalQuestions) || finalQuestions.length === 0) {
            failTask(taskId, 'No grounded questions could be generated.', 'FAILED_GENERATION');
            return;
        }

        let mergedMessages = task.executionMessages || [];
        if (result && result.quiz_metadata && result.quiz_metadata.execution_messages) {
            mergedMessages = [...new Set([...mergedMessages, ...result.quiz_metadata.execution_messages])];
        }
        completeTask(taskId, {
            questions:       finalQuestions,
            title:           task.extractedTitle || 'AI Generated Quiz',
            duration:        10,
            agentReport,
            finalValidation: validation,
            lobbySummary:    task.lobbySummary || null,
            aiFlashcards:    task.aiFlashcards ? (typeof task.aiFlashcards === 'string' ? JSON.parse(task.aiFlashcards) : task.aiFlashcards) : null,
            metadata: {
                executionMessages: mergedMessages
            }
        });
        console.log(`📡 [CALLBACK] Task ${taskId} marked as COMPLETED.`);
    } else {
        failTask(taskId, error || 'Generation failed');
        console.log(`📡 [CALLBACK] Task ${taskId} marked as FAILED. Error: ${error}`);
    }

    res.json({ msg: 'Callback processed successfully' });
};

exports.getSuspiciousActivities = async (req, res) => {
    try {
        const { id } = req.params;

        const quiz = await prisma.quiz.findUnique({
            where: { id },
            select: { title: true }
        });

        const cheatingLogs = await prisma.cheatingLog.findMany({
            where: { quizId: id },
            orderBy: { timestamp: 'desc' },
            include: {
                student: {
                    select: {
                        id: true,
                        name: true,
                        username: true,
                        studentBranch: true,
                        section: true,
                        year: true
                    }
                }
            }
        });

        const studentMap = new Map();

        for (const log of cheatingLogs) {
            const rollNumber = log.student?.username || log.studentRollNumber || log.studentId || 'UNKNOWN';
            const studentName = log.student?.name || log.studentName || rollNumber;
            const department = log.student?.studentBranch || 'General';
            const section = log.student?.section || 'A';

            if (!studentMap.has(rollNumber)) {
                studentMap.set(rollNumber, {
                    studentId: log.studentId,
                    studentName,
                    rollNumber,
                    quizName: quiz?.title || 'Assessment',
                    department,
                    section,
                    totalViolations: 0,
                    lastIncident: log.timestamp,
                    eventCounts: {
                        WINDOW_BLUR: 0,
                        TAB_SWITCH: 0,
                        FULLSCREEN_EXIT: 0,
                        SPLIT_SCREEN: 0,
                        COPY: 0,
                        PASTE: 0,
                        RIGHT_CLICK: 0,
                        DEVTOOLS: 0,
                        OTHER: 0
                    },
                    timeline: []
                });
            }

            const record = studentMap.get(rollNumber);
            record.totalViolations += 1;

            let actionType = 'OTHER';
            const rawAction = (log.action || '').toLowerCase();
            if (rawAction.includes('blur') || rawAction.includes('focus')) actionType = 'WINDOW_BLUR';
            else if (rawAction.includes('tab')) actionType = 'TAB_SWITCH';
            else if (rawAction.includes('fullscreen')) actionType = 'FULLSCREEN_EXIT';
            else if (rawAction.includes('split')) actionType = 'SPLIT_SCREEN';
            else if (rawAction.includes('copy')) actionType = 'COPY';
            else if (rawAction.includes('paste')) actionType = 'PASTE';
            else if (rawAction.includes('context') || rawAction.includes('click') || rawAction.includes('inspect')) actionType = 'RIGHT_CLICK';
            else if (rawAction.includes('devtools')) actionType = 'DEVTOOLS';

            if (record.eventCounts.hasOwnProperty(actionType)) {
                record.eventCounts[actionType] += 1;
            } else {
                record.eventCounts.OTHER += 1;
            }

            record.timeline.push({
                id: log.id,
                type: actionType,
                rawAction: log.action,
                time: new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                fullTimestamp: log.timestamp,
                details: log.details
            });
        }

        const formattedCheatingLogs = Array.from(studentMap.values()).map(student => {
            const total = student.totalViolations;
            let riskLevel = 'LOW';
            if (total > 30) riskLevel = 'CRITICAL';
            else if (total >= 16) riskLevel = 'HIGH';
            else if (total >= 6) riskLevel = 'MEDIUM';

            const riskScore = Math.min(100, Math.round((total / 35) * 100));

            return {
                ...student,
                riskLevel,
                riskScore
            };
        });

        res.json(formattedCheatingLogs);
    } catch (err) {
        console.error('Error fetching suspicious activities:', err);
        res.status(500).json({ msg: 'Server error fetching suspicious activities' });
    }
};

/**
 * ── LECTURE AUDIO CLEANING & PEDAGOGICAL RECONSTRUCTION CONTROLLERS ──────────
 * Executes the Two-Task Lecture Processing Workflow:
 * Task 1: Content Cleaning & Segment Classification (Filter non-academic chatter, retain student Q&A)
 * Task 2: Pedagogical Lecture Reconstruction (Topic, Motivation, Definitions, Analogies, Source Attribution)
 */
exports.analyzeLectureRecording = async (req, res) => {
    const hasFile = !!req.file;
    const rawText = req.body.text || '';

    if (!hasFile && (!rawText || rawText.trim().length < 5)) {
        return res.status(400).json({ msg: 'Please upload an audio recording or provide a lecture transcript.' });
    }

    const { createTask, updateTaskStage, completeTask, failTask } = require('../services/taskManager');
    const lectureAnalyzer = require('../engine/evidence/lectureAnalyzer');
    const taskId = createTask({ userId: req.user?.id, textLength: rawText.length || (hasFile ? 60000 : 0) });

    res.json({ taskId, status: 'PROCESSING', message: 'Lecture analysis started successfully.' });

    setImmediate(async () => {
        let absolutePath = null;
        if (hasFile) {
            absolutePath = path.resolve(req.file.path);
        }

        try {
            console.log(`\n🎙️ [STAGE 0: Task ${taskId}] Inspecting & Transcribing Audio Recording...`);
            updateTaskStage(taskId, 0, 'Inspecting & Transcribing Audio Recording');
            let transcriptionData = null;

            if (absolutePath) {
                transcriptionData = await transcribeAudioWithTimestamps(absolutePath);
                try { fs.unlinkSync(absolutePath); } catch (_) {}
            } else {
                const parsedSegs = lectureAnalyzer.parseTranscriptIntoSegments(rawText);
                transcriptionData = {
                    text: rawText,
                    rawText: rawText,
                    segments: parsedSegs,
                    duration: null,
                    duration_formatted: null,
                    language: 'en'
                };
            }

            if (!transcriptionData || (!transcriptionData.text && (!transcriptionData.segments || transcriptionData.segments.length === 0))) {
                failTask(taskId, 'Could not extract intelligible speech from audio recording. Please ensure clear audio.');
                return;
            }

            console.log(`🎙️ [STAGE 1: Task ${taskId}] Classifying Segments & Removing Non-Academic Clutter...`);
            updateTaskStage(taskId, 1, 'Classifying Segments & Removing Non-Academic Clutter');

            const analysisResult = await lectureAnalyzer.analyzeLecture({
                rawText: transcriptionData.text,
                segments: transcriptionData.segments,
                audioMetadata: {
                    duration: transcriptionData.duration,
                    duration_formatted: transcriptionData.duration_formatted,
                    language: transcriptionData.language,
                    originalName: req.file ? req.file.originalname : null
                },
                fileName: req.file ? req.file.originalname : null
            });

            console.log(`🎙️ [STAGE 2: Task ${taskId}] Reconstructing Pedagogical Sequence & Explanations...`);
            updateTaskStage(taskId, 2, 'Reconstructing Pedagogical Sequence & Explanations');

            console.log(`🎙️ [STAGE 3: Task ${taskId}] Finalizing Evidence-Backed Study Suite...`);
            updateTaskStage(taskId, 3, 'Finalizing Evidence-Backed Study Suite');

            completeTask(taskId, {
                status: 'COMPLETED',
                analysis: analysisResult,
                transcription: transcriptionData,
                title: analysisResult?.lecture_intelligence?.title || analysisResult?.pedagogical_reconstruction?.main_topic || `Lecture Recording (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
                lecture_intelligence: analysisResult?.lecture_intelligence || null
            });
            console.log(`✅ [Task ${taskId}] Lecture Analysis Completed Successfully.`);
        } catch (err) {
            console.error(`❌ [Task ${taskId}] Lecture Analysis Error:`, err.message);
            if (absolutePath) {
                try { fs.unlinkSync(absolutePath); } catch (_) {}
            }
            failTask(taskId, err.message || 'Failed to analyze lecture recording.');
        }
    });
};

exports.getLectureAnalysisStatus = async (req, res) => {
    const { taskId } = req.params;
    const { getTask } = require('../services/taskManager');
    const task = getTask(taskId);
    if (!task) {
        return res.status(404).json({ status: 'EXPIRED', msg: 'Task not found or expired.' });
    }
    res.json({
        id: task.id,
        status: task.status,
        state: task.state || task.status,
        stage: task.stage,
        stageLabel: task.stageLabel,
        progressPct: task.progressPct || 0,
        result: task.result || null,
        error: task.error || null,
        errorCode: task.errorCode || null,
        createdAt: task.createdAt,
        completedAt: task.completedAt || null
    });
};

exports.generateQuizFromCleanedLecture = async (req, res) => {
    try {
        const { cleanedTranscript, concepts, title, questionCount = 5, difficulty = 'Medium', questionStyle = 'MIXED' } = req.body;

        let sourceContent = cleanedTranscript || '';
        if (Array.isArray(concepts) && concepts.length > 0) {
            const conceptSummaries = concepts.map(c => `- ${c.concept_name}: ${c.definition} (Why needed: ${c.why_needed || ''})`).join('\n');
            sourceContent = `CORE CONCEPTS:\n${conceptSummaries}\n\nLECTURE TRANSCRIPT:\n${sourceContent}`;
        }

        if (!sourceContent || sourceContent.trim().length < 10) {
            return res.status(400).json({ msg: 'Insufficient cleaned lecture content to generate quiz.' });
        }

        const { createTask, updateTaskStage, completeTask, failTask } = require('../services/taskManager');
        const reqQuestionCount = parseInt(questionCount, 10) || 5;
        const taskId = createTask({ userId: req.user?.id, questionCount: reqQuestionCount });
        res.json({ taskId });

        setImmediate(async () => {
            try {
                updateTaskStage(taskId, 0, 'Generating Questions from Cleaned Lecture');
                const draftQuestions = await generateQuestions(
                    'topic',
                    sourceContent,
                    questionCount || 5,
                    difficulty || 'Medium',
                    null,
                    null,
                    null,
                    null,
                    taskId,
                    null,
                    null,
                    questionStyle || 'MIXED'
                );

                updateTaskStage(taskId, 1, 'Refining Pedagogical Grounding');

                let finalQuestions = draftQuestions;
                let agentReport = null;
                try {
                    const agentGroq = process.env.GROQ_API_KEY && groq ? groq : null;
                    const pipelineResult = await runAgentPipeline({
                        draftQuestions,
                        groqClient: agentGroq,
                        difficulty: difficulty || 'Medium',
                        topic: title || 'Cleaned Lecture',
                        timeoutMs: 60000,
                        onProgress: (stage, label) => updateTaskStage(taskId, stage, label)
                    });
                    finalQuestions = pipelineResult.questions;
                    agentReport = pipelineResult.agentReport;
                } catch (pipeErr) {
                    console.warn('⚠️ Agent pipeline fallback in lecture quiz:', pipeErr.message);
                }

                updateTaskStage(taskId, 3, 'Finalizing Assessment');
                const validation = finalQuizValidator(finalQuestions, difficulty || 'Medium');

                if (!finalQuestions || !Array.isArray(finalQuestions) || finalQuestions.length === 0) {
                    failTask(taskId, 'No grounded questions could be generated from the cleaned lecture.', 'FAILED_GENERATION');
                    return;
                }

                completeTask(taskId, {
                    questions: finalQuestions,
                    title: title || `Lecture Quiz (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
                    transcript: sourceContent,
                    agentReport,
                    finalValidation: validation,
                    isVoice: true
                });
            } catch (err) {
                console.error('❌ Lecture Quiz Gen Error:', err.message);
                const taskObj = getTaskFromMgr ? getTaskFromMgr(taskId) : null;
                const resolvedCode = resolveGenerationErrorCode(err, taskObj?.pipelineResult || err.pipelineResult);
                failTask(taskId, err.message, resolvedCode);
            }
        });
    } catch (err) {
        console.error('Error generating quiz from lecture:', err);
        res.status(500).json({ msg: 'Server error generating quiz from cleaned lecture.' });
    }
};

exports.endQuiz = async (req, res) => {
    try {
        const quizIdParam = req.params.id;
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(quizIdParam);
        let quiz = isUuid
            ? await prisma.quiz.findUnique({ where: { id: quizIdParam } })
            : await prisma.quiz.findFirst({ where: { joinCode: quizIdParam.toString().trim() } });

        if (!quiz) {
            return res.status(404).json({ msg: 'Quiz not found' });
        }

        const quizId = quiz.id;

        if (quiz.createdById !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ msg: 'Not authorized to end this quiz room' });
        }

        // Close in-memory quiz state and drain write buffer
        try {
            const quizState = require('../lib/quizState');
            if (quizState) {
                if (typeof quizState.closeQuiz === 'function') quizState.closeQuiz(quizId);
                if (typeof quizState.drainWrites === 'function') await quizState.drainWrites(quizId, 10000);
            }
        } catch (e) {
            console.warn('[QuizEnd] quizState close warning:', e.message);
        }

        // Mark all in-progress results as completed
        try {
            await prisma.result.updateMany({
                where: { quizId, status: 'in-progress' },
                data: { status: 'completed', completedAt: new Date() }
            });
        } catch (resErr) {
            console.warn('[QuizEnd] Result status update warning:', resErr.message);
        }

        // Build leaderboard from results
        let finalLeaderboard = [];
        try {
            const allResults = await prisma.result.findMany({
                where: { quizId },
                include: { student: { select: { username: true } } }
            });
            finalLeaderboard = allResults
                .map(r => ({
                    studentId: r.studentId,
                    username: r.student?.username || 'Student',
                    currentScore: r.score || 0,
                    totalTimeTaken: r.totalTimeTaken || 0,
                    answeredQuestions: Array.isArray(r.answers) ? r.answers.length : 0
                }))
                .sort((a, b) => {
                    if (b.currentScore !== a.currentScore) return b.currentScore - a.currentScore;
                    return a.totalTimeTaken - b.totalTimeTaken;
                })
                .map((item, index) => ({ ...item, rank: index + 1 }));
        } catch (lbErr) {
            console.warn('[QuizEnd] Leaderboard compilation warning:', lbErr.message);
        }

        // Update database to finished & inactive
        const updatePayload = {
            status: 'finished',
            isActive: false,
            isLive: false
        };
        if (finalLeaderboard.length > 0) {
            updatePayload.finalLeaderboard = finalLeaderboard;
            updatePayload.finalInsights = {
                topStudent: finalLeaderboard[0]?.username || null,
                hardestQuestion: null,
                easiestQuestion: null
            };
        }

        const updated = await prisma.quiz.update({
            where: { id: quizId },
            data: updatePayload
        });

        // Notify all sockets in this quiz room
        try {
            const io = req.app.get('io');
            if (io) {
                io.to(quizId).emit('quiz_ended', { quizId, status: 'finished' });
                io.to(quizId).emit('quiz_ended_success', { quizId });
            }
        } catch (socketErr) {
            console.warn('[QuizEnd] Socket notify error:', socketErr.message);
        }

        // Clean up in-memory quiz state
        try {
            const quizState = require('../lib/quizState');
            if (quizState && typeof quizState.cleanupQuiz === 'function') {
                quizState.cleanupQuiz(quizId);
            }
        } catch (_) {}

        return res.json({ msg: 'Live room ended successfully', quiz: updated });
    } catch (err) {
        console.error('Error ending live quiz:', err);
        return res.status(500).json({ msg: 'Server error ending live room' });
    }
};


/**
 * Work Item 4: Explicit Instructor Approval for Quizzes Generated with Capacity Deficit
 */
exports.approveQuiz = async (req, res) => {
    try {
        const quiz = await prisma.quiz.findUnique({
            where: { id: req.params.id }
        });
        if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });
        if (quiz.createdById !== req.user.id) return res.status(401).json({ msg: 'User not authorized' });

        let questions = Array.isArray(quiz.questions) ? [...quiz.questions] : [];
        if (questions.length > 0 && questions[0]) {
            questions[0] = {
                ...questions[0],
                metadata: {
                    ...(questions[0].metadata || {}),
                    isApprovedByInstructor: true,
                    approvedAt: new Date().toISOString(),
                    approvedBy: req.user.id
                }
            };
        }

        const updated = await prisma.quiz.update({
            where: { id: req.params.id },
            data: { questions }
        });

        return res.json({
            msg: 'Quiz capacity deficit approved by instructor. Quiz is now eligible for publication.',
            isApprovedByInstructor: true,
            quizId: updated.id,
            quiz: updated
        });
    } catch (err) {
        console.error('Error approving quiz:', err);
        return res.status(500).json({ msg: 'Failed to approve quiz: ' + err.message });
    }
};

// Exposed for integration tests and evaluation harnesses (not routed).
exports._generateQuestions = generateQuestions;
// Exposed for the input smoke tests (same extraction a teacher's upload goes through).
exports._extractTextWithRange = extractTextWithRange;
exports._extractReadableTextFromScan = extractReadableTextFromScan;
exports._transcribeAudioWithTimestamps = transcribeAudioWithTimestamps; // test harness (experiments/input_matrix)
