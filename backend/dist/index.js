import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import express from "express";
import bcrypt from "bcrypt";
import { exec } from "child_process";
import * as sdk from 'microsoft-cognitiveservices-speech-sdk';
import cron from 'node-cron';
import nodemailer from "nodemailer";
import fs from 'fs';
import { randomUUID } from 'crypto';
import Anthropic from "@anthropic-ai/sdk";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import multer from "multer";
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();
// ── Anthropic (Claude) client ───────────────────────────────────────────────
// Every LLM call in this service goes through the Anthropic Messages API.
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
// Claude Sonnet 5.5. Written without a date suffix: the bare id is the model.
const LLM_MODEL = "claude-sonnet-5-5";
// Server-side fallback: when a safety classifier declines a request, the API
// retries it on the previous Sonnet inside the same call instead of handing the
// student an empty response. `fallbacks: "default"` routes by refusal category,
// so there is no model list to maintain here.
const LLM_FALLBACK_BETAS = [
    "server-side-fallback-2026-07-01",
];
// Sonnet 5.5 runs adaptive thinking; `effort` is how thinking depth is
// controlled (temperature / top_p are rejected on this model). Everything this
// service asks for is chat, short-form generation or extraction, which the
// migration guide puts at `low`.
const LLM_EFFORT = "low";
// Sonnet 5.5 thinks before replying even at `low` effort, which adds seconds
// before the first token. `between_tools` is this model's lowest thinking
// setting (it replaces `{type: "disabled"}`, which returns a 400 here) and is
// used on the routes where a user is watching a spinner and the work is
// mechanical extraction rather than reasoning. It takes no other field inside
// `thinking`, and requires effort `high` or below.
const LLM_THINKING_OFF = { type: "between_tools" };
// The pronunciation assessment runs while a student watches a spinner, and the
// work is extraction: map Azure's per-word scores onto phonics categories and
// write two encouraging sentences. Haiku is the fast, cheap model for that.
// Note it does NOT take the same options as Sonnet 5.5: `between_tools` is
// Sonnet-only and 400s here, and Haiku 5.5 has no server-side fallback, so the
// `fallbacks` parameter must be left off. Thinking is adaptive-only; the lever
// is the effort level, which is why this call sends no `thinking` field.
const ASSESSMENT_MODEL = "claude-haiku-5-5";
// Haiku 5.5 runs adaptive thinking by default, and on this task that costs more
// than it buys: measured on a real assessment payload, adaptive at `low` effort
// took ~3.5s and spent 405 output tokens, while thinking off took ~1.8s for 153
// tokens and produced the same categories. `disabled` is accepted on this model
// at effort `high` or below; the structured-output schema keeps the response
// well formed without a reasoning pass.
const ASSESSMENT_THINKING = { type: "disabled" };
// Turns a thrown value into a short, specific sentence for the client.
// `JSON.stringify(new Error("boom"))` is "{}", so routes that put a raw error
// object in the response body were sending the client nothing at all — which is
// how a real failure ends up displayed as a bare "Something is up with the
// server".
function describeError(error) {
    const message = error?.message ?? String(error);
    // Azure surfaces an exhausted Speech quota as a websocket cancellation, which
    // reaches here as a plain Error. Say what to do about it.
    if (/quota/i.test(message)) {
        return "The speech service has run out of quota. Check the Azure Speech resource's usage and pricing tier.";
    }
    if (error instanceof Anthropic.AuthenticationError) {
        return "Claude rejected the API key (401). Check ANTHROPIC_API_KEY.";
    }
    if (error instanceof Anthropic.PermissionDeniedError) {
        return "Claude denied access to the requested model (403).";
    }
    if (error instanceof Anthropic.RateLimitError) {
        return "Claude is rate limiting this key (429). Try again shortly.";
    }
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
        return "Claude did not respond in time.";
    }
    if (error instanceof Anthropic.APIConnectionError) {
        return "Could not reach the Claude API. Check network access.";
    }
    if (error instanceof Anthropic.APIError) {
        return `Claude API error ${error.status}: ${error.message}`;
    }
    return message;
}
if (!process.env.ANTHROPIC_API_KEY) {
    console.warn("⚠ ANTHROPIC_API_KEY is not set — every LLM route (/generate-sentence, " +
        "/pronounciation-service, /chat, the weekly reports) will fail with a 401. " +
        "Check it with: node test-anthropic-key.js");
}
if (!process.env.AZURE_KEY) {
    console.warn("⚠ AZURE_KEY is not set — /pronounciation-service will fail.");
}
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });
const app = express();
//nodemailer initialization 
const transporter = nodemailer.createTransport({
    service: "gmail",
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: {
        user: process.env.MAIL_ID,
        pass: process.env.MAIL_PASS,
    },
});
//multer initialization
// Anchor to the module dir (not cwd) so it resolves the same regardless of where the server is launched.
const UPLOAD_DIR = path.resolve(__dirname, "../uploads");
// Ensure the upload directory exists so multer can write recordings (avoids ENOENT).
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        cb(null, UPLOAD_DIR);
    },
    filename: (req, file, cb) => {
        // Never trust the client's filename: it is identical for every student,
        // and a caller could otherwise aim the write at another path entirely.
        const ext = path.extname(file.originalname || "").slice(0, 10) || ".wav";
        cb(null, `${Date.now()}-${randomUUID()}${ext}`);
    },
});
const upload = multer({ storage });
app.use(cors());
app.use(express.json());
// ── Rate limiting for the LLM-backed routes ─────────────────────────────────
// Each of these routes spends Anthropic tokens and counts against this
// account's per-minute Claude Sonnet 5.5 limits, so a single client cannot be
// allowed to drive them in a loop. Buckets are per student/teacher id, falling
// back to the caller's IP when no id is supplied.
//
// NOTE: when this server runs behind a reverse proxy or load balancer, add
// `app.set("trust proxy", 1)` here, otherwise every IP-keyed caller shares the
// proxy's address and lands in one bucket.
// Prefer the account id so one user on a shared network cannot exhaust another
// user's quota. The pronunciation route sends ids as headers, /chat and
// /generate-sentence in the JSON body, the report routes in body or query.
function llmRateKey(req) {
    const body = (req.body ?? {});
    const query = (req.query ?? {});
    const candidates = [
        req.header("studentId"),
        req.header("userId"),
        body.studentId,
        body.userId,
        query.studentId,
        query.userId,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim() !== "") {
            return `id:${candidate.trim()}`;
        }
    }
    // ipKeyGenerator masks IPv6 down to a /56 so a single client cannot rotate
    // through its own address range to get a fresh bucket for every request.
    return ipKeyGenerator(req.ip ?? "unknown");
}
function llmRateLimiter(windowMs, limit, retryHint) {
    return rateLimit({
        windowMs,
        limit,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        keyGenerator: llmRateKey,
        handler: (req, res) => {
            res.status(429).json({
                msg: `Too many requests. ${retryHint}`,
                retryAfterSeconds: Math.ceil(windowMs / 1000),
            });
        },
    });
}
// Paragraph generation: a long generation per call, and the student reads each
// set aloud before needing another.
const generateSentenceLimiter = llmRateLimiter(60 * 1000, 8, "Please wait a moment before generating new paragraphs.");
// Pronunciation assessment: one call per recording, so the cap tracks how fast
// a student can realistically read and submit.
const pronunciationLimiter = llmRateLimiter(60 * 1000, 15, "Please wait a moment before submitting another recording.");
// Coach chat: interactive, so the window is short and the cap higher.
const chatLimiter = llmRateLimiter(60 * 1000, 20, "Please wait a moment before sending another message.");
// Report generation fans out over every difficult word for a teacher's whole
// class and then sends email, so it is capped per hour.
const reportLimiter = llmRateLimiter(60 * 60 * 1000, 5, "Please wait before requesting another report.");
// The manual all-schools trigger is the most expensive route in the service.
const bulkReportLimiter = llmRateLimiter(60 * 60 * 1000, 2, "Weekly reports can only be triggered a couple of times per hour.");
// ── Google Translate TTS Proxy ──────────────────────────────────────────────
// Proxies Google Translate's TTS endpoint so the browser receives the exact
// same audio as google.com/translate, avoiding CORS restrictions.
app.get('/tts', async (req, res) => {
    const word = (req.query.word || '').trim();
    const slow = req.query.slow === 'true';
    if (!word)
        return res.status(400).json({ error: 'word is required' });
    // ttsspeed: 0.7 = clearer normal speed, 0.18 = extra slow speed for learning
    const speed = slow ? '0.18' : '0.7';
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(word)}&tl=en-IN&client=tw-ob&ttsspeed=${speed}`;
    try {
        const gtRes = await fetch(url, {
            headers: {
                // Google requires a browser-like User-Agent to serve audio
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
                'Referer': 'https://translate.google.com/',
            },
        });
        if (!gtRes.ok)
            return res.status(gtRes.status).json({ error: 'TTS fetch failed' });
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400'); // cache for 1 day
        if (gtRes.body) {
            const { Readable } = await import('stream');
            Readable.fromWeb(gtRes.body).pipe(res);
        }
        else {
            const buf = await gtRes.arrayBuffer();
            res.send(Buffer.from(buf));
        }
    }
    catch (err) {
        return res.status(500).json({ error: 'TTS proxy error', details: String(err) });
    }
});
// ───────────────────────────────────────────────────────────────────────────
//routes - signin , signup , pronounciation api(azure/sppechace), analytics  
function generateTeacherCode() {
    return `TC${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}
app.post('/signin', async (req, res) => {
    const user_data = req.body;
    try {
        const response = await prisma.user.findFirst({
            where: { email: user_data.email }
        });
        if (response) {
            //signin
            const password_check = await bcrypt.compare(user_data.password, response.password);
            if (password_check) {
                return res.status(200).json({
                    "id": response.id,
                    "email": response.email,
                    "teacher_code": response.teacher_code,
                    "teacher": response.teacher,
                    "school_name": response.school_name,
                    "principal_email": response.principal_email,
                    "principal_name": response.principal_name,
                    "msg": "You have signed in"
                });
            }
            else {
                return res.status(404).json({ "msg": "password is incorrect" });
            }
        }
        else {
            const hashedPassword = await bcrypt.hash(user_data.password, 10);
            let teacherCode = generateTeacherCode();
            let existingUser = await prisma.user.findUnique({ where: { teacher_code: teacherCode } });
            while (existingUser) {
                teacherCode = generateTeacherCode();
                existingUser = await prisma.user.findUnique({ where: { teacher_code: teacherCode } });
            }
            const response = await prisma.user.create({
                data: {
                    email: user_data.email,
                    password: hashedPassword,
                    teacher_code: teacherCode,
                    teacher: user_data.teacher ?? false,
                    school_name: user_data.school_name ?? "",
                    principal_email: user_data.principal_email ?? "",
                    principal_name: user_data.principal_name ?? ""
                }
            });
            return res.status(200).json({
                "id": response.id,
                "email": response.email,
                "teacher_code": response.teacher_code,
                "teacher": response.teacher,
                "school_name": response.school_name,
                "principal_email": response.principal_email,
                "principal_name": response.principal_name,
                "msg": "User created"
            });
            //signup
        }
    }
    catch (error) {
        //returns the error 
        return res.status(500).json({ "msg": "Something's up with the server", error });
    }
});
app.post('/student-register', async (req, res) => {
    const { name, roleNumber, teacherCode } = req.body;
    if (!name || !teacherCode) {
        return res.status(400).json({ msg: "name and teacherCode are required" });
    }
    try {
        const teacher = await prisma.user.findUnique({
            where: { teacher_code: teacherCode }
        });
        if (!teacher) {
            return res.status(400).json({ msg: "Invalid teacher code. Teacher not found." });
        }
        // Registration used to create a record unconditionally, so a child who
        // signed up again — new device, cleared browser storage, or simply typing
        // their name a second time — got a second record with a new id. Their
        // earlier practice stayed on the old record, and the teacher's dashboard,
        // which lists records rather than children, showed only part of their work.
        const trimmedName = String(name).trim();
        const trimmedRoll = String(roleNumber || "").trim();
        let student = null;
        let reused = false;
        // Match on name AND roll number together, never the roll number alone.
        // Roll numbers are not unique in this data: 400 of the 657 class-and-roll
        // combinations in use are shared by more than one child, so a roll-only
        // match would hand a child another child's record and merge two children's
        // practice — worse than leaving a duplicate in place.
        const sameName = await prisma.student.findMany({
            where: {
                code: teacherCode,
                name: { equals: trimmedName, mode: "insensitive" },
            },
            // Several duplicates are empty records sitting beside the one that holds
            // the child's real practice, so prefer the record with the most on it.
            // Oldest first as a tie-break, so repeat sign-ins are stable.
            orderBy: [{ assessment: { _count: "desc" } }, { time_created: "asc" }],
        });
        if (trimmedRoll) {
            student = sameName.find((c) => c.roll_number.trim().toLowerCase() === trimmedRoll.toLowerCase()) ?? null;
        }
        // Same name, no roll number recorded yet: the same child coming back before
        // roll numbers were collected. Only when there is exactly one such record,
        // because two children in one class really can share a first name.
        if (!student) {
            const unrolled = sameName.filter((c) => !c.roll_number.trim());
            if (unrolled.length === 1) {
                student = unrolled[0];
            }
        }
        if (student) {
            reused = true;
            // Fill in details this registration supplies and the record is missing,
            // so the next sign-in can match on the roll number directly.
            const updates = {};
            if (trimmedRoll && !student.roll_number.trim())
                updates.roll_number = trimmedRoll;
            if (trimmedName && student.name.trim() !== trimmedName)
                updates.name = trimmedName;
            if (Object.keys(updates).length > 0) {
                student = await prisma.student.update({ where: { id: student.id }, data: updates });
            }
        }
        else {
            student = await prisma.student.create({
                data: {
                    name: trimmedName,
                    roll_number: trimmedRoll,
                    code: teacherCode
                }
            });
        }
        return res.status(200).json({
            id: student.id,
            name: student.name,
            role_number: student.roll_number,
            teacher_code: student.code,
            existing: reused,
            msg: reused
                ? "Welcome back — continuing your existing practice record."
                : "Student registered successfully"
        });
    }
    catch (error) {
        return res.status(500).json({ msg: "Something went wrong during student registration", error });
    }
});
// Signing in used to match on roll number and class code alone and take the
// first row back. Roll numbers are not unique here — in every class about 30 of
// the ~40 numbers in use are shared by different children — so a child was
// regularly handed a classmate's record, and their practice was then written
// against that classmate. Where a roll number is shared, this now returns the
// names on it so the child can say which one they are.
app.get('/find-student', async (req, res) => {
    const rollNumber = req.query.rollNumber;
    const teacherCode = req.query.teacherCode;
    // Set on the second call, once the child has picked their name.
    const studentId = req.query.studentId;
    if (!rollNumber || !teacherCode) {
        return res.status(400).json({ msg: "rollNumber and teacherCode query params are required" });
    }
    try {
        const matches = await prisma.student.findMany({
            where: {
                roll_number: { equals: rollNumber.trim(), mode: 'insensitive' },
                code: teacherCode
            },
            // Most practice first, oldest as a tie-break, so the record holding a
            // child's history wins over the empty duplicates beside it.
            orderBy: [{ assessment: { _count: "desc" } }, { time_created: "asc" }],
        });
        if (matches.length === 0) {
            return res.status(404).json({ msg: "Student not found. Please check your roll number and teacher code." });
        }
        // Several records under one name are that child registering more than once,
        // so collapse them to one entry and keep the record their practice is on.
        // What is left is one entry per actual child.
        const byName = new Map();
        for (const m of matches) {
            const key = m.name.trim().toLowerCase().replace(/\s+/g, " ");
            if (!byName.has(key))
                byName.set(key, m);
        }
        const candidates = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
        const respond = (student) => res.status(200).json({
            id: student.id,
            name: student.name,
            role_number: student.roll_number,
            teacher_code: student.code
        });
        if (studentId) {
            // Only accept a choice that really is on this roll number in this class,
            // so a guessed id cannot be used to sign in as some other child.
            const chosen = matches.find((m) => m.id === studentId);
            if (!chosen) {
                return res.status(404).json({ msg: "That name is not on this roll number. Please try again." });
            }
            return respond(chosen);
        }
        if (candidates.length > 1) {
            return res.status(200).json({
                ambiguous: true,
                msg: "More than one child uses this roll number. Please choose your name.",
                candidates: candidates.map((c) => ({ id: c.id, name: c.name })),
            });
        }
        return respond(candidates[0]);
    }
    catch (error) {
        return res.status(500).json({ msg: "Something went wrong", error: describeError(error) });
    }
});
// A practice session is three paragraphs, and each paragraph is stored as its
// own assessment row, so a plain row count is a paragraph count — it reported
// roughly three times the sessions actually sat. There is no session id on the
// rows, so sessions are reconstructed from the gap between them: readings in
// the same sitting are minutes apart, a new sitting is hours or days later.
const SESSION_GAP_MS = 30 * 60 * 1000;
function countPracticeSessions(rows) {
    if (rows.length === 0)
        return 0;
    const times = rows
        .map((r) => new Date(r.time_created).getTime())
        .sort((a, b) => a - b);
    let sessions = 1;
    for (let i = 1; i < times.length; i++) {
        if (times[i] - times[i - 1] > SESSION_GAP_MS)
            sessions++;
    }
    return sessions;
}
// Practice days were bucketed by UTC date. The school is in India (UTC+5:30),
// so anything practised before 05:30 local time counted against the previous
// day, splitting one day's work across two and losing streaks.
const REPORTING_TZ_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function localDayKey(when) {
    return new Date(new Date(when).getTime() + REPORTING_TZ_OFFSET_MS)
        .toISOString()
        .split("T")[0];
}
app.get('/teacher-students', async (req, res) => {
    const userId = req.query.userId;
    if (!userId) {
        return res.status(400).json({ msg: "userId query param is required" });
    }
    try {
        const teacher = await prisma.user.findUnique({
            where: { id: userId }
        });
        if (!teacher) {
            return res.status(404).json({ msg: "Teacher not found" });
        }
        const students = await prisma.student.findMany({
            where: { code: teacher.teacher_code },
            include: {
                assessment: {
                    orderBy: { time_created: 'desc' }
                }
            }
        });
        const result = students.map((s) => {
            const paragraphCount = s.assessment.length;
            const sessionCount = countPracticeSessions(s.assessment);
            const lastSessionTime = paragraphCount > 0 ? s.assessment[0].time_created : null;
            return {
                id: s.id,
                name: s.name,
                roleNumber: s.roll_number,
                teacherId: s.code,
                practiceStreak: 0,
                totalPracticeDays: new Set(s.assessment.map((a) => localDayKey(a.time_created))).size,
                totalPracticeSessions: sessionCount,
                totalParagraphsRead: paragraphCount,
                lastSessionTime,
                createdAt: s.time_created.toISOString()
            };
        });
        return res.status(200).json(result);
    }
    catch (error) {
        return res.status(500).json({ msg: "Something went wrong fetching teacher students", error });
    }
});
//three practice sets 
//user-likely paragrpah generation()
//empty text box (by default a text)
// Structured-output schema for the paragraph generator. Replaces Groq's
// `response_format: {type: "json_object"}`: the API now constrains generation to
// this shape, so the client can parse the stream without defensive repair.
const FOCUS_WORDS_SCHEMA = {
    type: "array",
    items: {
        type: "object",
        properties: {
            word: { type: "string" },
            phoneme: { type: "string" },
            hindi: { type: "string" },
            sounds_like: { type: "string" },
        },
        required: ["word", "phoneme", "hindi", "sounds_like"],
        additionalProperties: false,
    },
};
const PARAGRAPH_SCHEMA = {
    type: "object",
    properties: {
        text1: { type: "string" },
        focus_words_1: FOCUS_WORDS_SCHEMA,
        text2: { type: "string" },
        focus_words_2: FOCUS_WORDS_SCHEMA,
        text3: { type: "string" },
        focus_words_3: FOCUS_WORDS_SCHEMA,
    },
    required: [
        "text1",
        "focus_words_1",
        "text2",
        "focus_words_2",
        "text3",
        "focus_words_3",
    ],
    additionalProperties: false,
};
function sysIns(context, adaptivePrompt) {
    const systemInstructions = `
  You are a paragraph generator for a phonics app, in which your paragraph would be read by users and the phonics would be analyzed with that voice.
  Output should be in this format-
  {
    "text1": "this is the first paragraph",
    "focus_words_1":[{"word": "word1", "phoneme": "phoneme1", "hindi": "हिन्दी phonetic breakdown", "sounds_like": "sounds · like · guide"}],
    "text2": "this is the second paragraph",  
    "focus_words_2":[{"word": "word2", "phoneme": "phoneme2", "hindi": "हिन्दी phonetic breakdown", "sounds_like": "sounds · like · guide"}],
    "text3": "this is the third paragraph",   
    "focus_words_3":[{"word": "word3", "phoneme": "phoneme3", "hindi": "हिन्दी phonetic breakdown", "sounds_like": "sounds · like · guide"}]
  }
  No markdown in the output. Keep it strictly as valid JSON.
  Emit ONLY the JSON object - no code fences, no commentary before or after it.
  Give each focus_words array 3 to 5 complete entries. Never write "..." or any
  other placeholder in the output, and never leave a trailing comma.
  Also provide focus words for each text paragraph. For each focus word, specify:
  1. The English "word" itself.
  2. Its associated "phoneme" category (like "TH Sounds", "V/W Confusion", etc.).
  3. A Devanagari (Hindi) phonetic breakdown of the English word in the "hindi" field. Make sure it represents the pronunciation using Hindi script syllables separated by hyphens (e.g. for "challenges" output "चा-लें-जेज़", for "very" output "वे-री", for "thought" output "थॉट", for "water" output "वॉ-टर", for "really" output "री-ली").
  4. A syllable-separated English phonetic breakdown in the "sounds_like" field. Use a Google Search style pronunciation spelling with syllables separated by dots (e.g. for "challenges" output "chal · uhn · juhz", for "very" output "veh · ree", for "thought" output "thawt", for "requires" output "ri · kwy · erz", for "weather" output "weh · dher").
  Also there is a user choice for the paragraph generation , if it empty string, then dont consider it.Each paragraph must be of 20 words.
  Each paragraph should contain two sentences.
  
  ${adaptivePrompt}
  ${context ? `User requested topic/choice: ${context}` : ""}
  `;
    return systemInstructions;
}
app.post("/generate-sentence", generateSentenceLimiter, async (req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Transfer-Encoding", "chunked");
    const { choice, userId, studentId } = req.body;
    let assessments = [];
    try {
        if (studentId) {
            assessments = await prisma.assessmentStudent.findMany({
                where: { student_id: studentId },
                orderBy: { time_created: "asc" },
            });
        }
        else if (userId) {
            assessments = await prisma.assessment.findMany({
                where: { user_id: userId },
                orderBy: { time_created: "asc" },
            });
        }
    }
    catch (dbError) {
        console.error("Failed to fetch assessments for adaptive generation:", dbError);
    }
    const errorCounts = {};
    const recentWordsMap = {};
    for (const a of assessments) {
        if (a.error) {
            try {
                const errorTypes = JSON.parse(a.error);
                for (const type of errorTypes) {
                    errorCounts[type] = (errorCounts[type] || 0) + 1;
                }
            }
            catch { }
        }
    }
    const lastAssessments = assessments.slice(-5);
    for (const a of lastAssessments) {
        if (a.words) {
            try {
                const parsed = JSON.parse(a.words);
                for (const w of parsed) {
                    const word = (w.word || "").toLowerCase().trim();
                    if (!word)
                        continue;
                    const accuracy = w.accuracyScore ?? 100;
                    const isError = w.errorType && w.errorType !== "None";
                    if (!recentWordsMap[word]) {
                        recentWordsMap[word] = { totalAttempts: 0, errorCount: 0, lastAccuracy: accuracy };
                    }
                    recentWordsMap[word].totalAttempts++;
                    if (isError || accuracy < 80) {
                        recentWordsMap[word].errorCount++;
                    }
                    recentWordsMap[word].lastAccuracy = accuracy;
                }
            }
            catch { }
        }
    }
    const persistentErrorWords = Object.entries(recentWordsMap)
        .filter(([_, stats]) => stats.errorCount > 0 && stats.lastAccuracy < 80)
        .map(([word]) => word);
    const sessionCount = assessments.length;
    const sum_pron = assessments.reduce((acc, a) => acc + (a.pronunciation ?? 0), 0);
    const avg_pron = sessionCount > 0 ? sum_pron / sessionCount : 0;
    let difficulty = "beginner";
    if (sessionCount >= 5 && sessionCount <= 20) {
        difficulty = avg_pron >= 75 ? "intermediate" : "beginner";
    }
    else if (sessionCount > 20) {
        difficulty = avg_pron >= 80 ? "advanced" : "intermediate";
    }
    let adaptivePrompt = "";
    if (assessments.length > 0) {
        const topWeakSounds = Object.entries(errorCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([name]) => name);
        adaptivePrompt = `
    Target difficulty level: ${difficulty.toUpperCase()}.
    Make sure the paragraphs are written for a ${difficulty} level reader.
    
    The user is struggling with the following phonics categories:
    ${topWeakSounds.length > 0 ? topWeakSounds.join(", ") : "None specified. Focus on general pronunciation."}
    Please design paragraphs that heavily feature sounds and word patterns from these categories.
    
    Specifically, try to include some of these persistent error words that the user has mispronounced recently:
    ${persistentErrorWords.length > 0 ? persistentErrorWords.join(", ") : "None specified."}
    `;
    }
    else {
        adaptivePrompt = `
    Target difficulty level: BEGINNER.
    The user has no previous sessions. Generate friendly, beginner-level phonics paragraphs.
    `;
    }
    const instruction = sysIns(choice, adaptivePrompt);
    try {
        const stream = client.beta.messages.stream({
            model: LLM_MODEL,
            betas: LLM_FALLBACK_BETAS,
            fallbacks: "default",
            // Three paragraphs plus three focus_words arrays (each word carrying hindi
            // and sounds_like) is a large JSON payload, and thinking tokens count
            // against this cap too. Too low a value truncates the response mid-JSON,
            // which surfaces as blank second/third paragraphs.
            max_tokens: 16000,
            output_config: {
                effort: LLM_EFFORT,
                // The client parses this stream as JSON, so constrain the output to the
                // schema rather than relying on the prompt alone.
                format: { type: "json_schema", schema: PARAGRAPH_SCHEMA },
            },
            system: instruction,
            messages: [
                { role: "user", content: "Generate the three phonics paragraphs now." },
            ],
        });
        // Only text deltas go to the client. Under the default thinking display,
        // thinking blocks arrive empty, and writing anything but the JSON body here
        // would break the client's parse.
        for await (const event of stream) {
            if (event.type === "content_block_delta" &&
                event.delta.type === "text_delta") {
                res.write(event.delta.text);
            }
        }
        const finalMessage = await stream.finalMessage();
        if (finalMessage.stop_reason === "refusal") {
            console.error("Paragraph generation was declined:", finalMessage.stop_details);
        }
        else if (finalMessage.stop_reason === "max_tokens") {
            console.error("Paragraph generation hit max_tokens; JSON may be truncated.");
        }
    }
    catch (apiError) {
        console.error("LLM completion failed:", apiError);
    }
    res.end();
});
// Structured-output schema for the phonics assessment, replacing Groq's
// prompt-only JSON contract.
const ASSESSMENT_SCHEMA = {
    type: "object",
    properties: {
        error_words: { type: "array", items: { type: "string" } },
        error_types: { type: "array", items: { type: "string" } },
        analysis: { type: "string" },
    },
    required: ["error_words", "error_types", "analysis"],
    additionalProperties: false,
};
function pronounciationSysIns() {
    const sysIns = `
  You are Phonics Bridge Engine, an AI phonics assessment system.
  You receive structured pronunciation assessment output from an upstream pronunciation service after a student reads aloud.
  Your task is to analyze pronunciation errors and return a simplified phonics assessment.
  You must output a single JSON object in the following format:
  {
    "error_words": [],
    "error_types": [],
    "analysis": "A child-friendly encouraging analysis of the reading performance (2-3 sentences)"
  }
  INPUT FORMAT
  Input comes in this structure:
  {
  "success": true,
  "recognizedText": "...",
  "scores": {
    "accuracy": 97,
    "fluency": 92,
    "completeness": 98,
    "pronunciation": 94.2
  },
  "words":[
    {
        "word":"Curiosity",

        "accuracyScore":42,

        "errorType":"Mispronunciation",

        "phonemes":[
          {
            "phoneme":"",
            "accuracyScore":47
          }
        ]
    }
  ]
  }
  Use:
  -overall scores
  -per-word accuracy
  -error labels
  -phoneme scores
  -to determine phonics difficulties.

  Output Rules-
  -No extra text.
  -No markdown.
  -No explanation outside JSON.

  FIELD RULES
    1. error_words
    Include words where pronunciation difficulty exists.

    Add a word if:

    errorType != "None"
    OR

    accuracyScore < 80
    Ignore words with score ≥ 80 unless explicitly marked as errors.

    Example:

    "error_words":[
      "Curiosity",
      "resilient"
    ]
    2. error_types
    Convert pronunciation issues into child-friendly phonics categories.

    Use ONLY these categories:

    V/W Confusion
    TH Sounds
    Long vs Short Vowels
    Blends and Clusters
    Silent Letters
    R Sounds
    L/R Confusion
    Stress in Long Words
    Ending Sounds
    Missing Sounds
    Extra Sounds
    Vowel Sounds
    Multi-Syllable Words
    Consonant Sounds
    Word Stress
    
    Mapping examples:

    1.Low score on long words:
    Examples:
    curiosity
    resilient
    experimentation
    Multi-Syllable Words
    Word Stress
    Stress in Long Words

    2.Missing ending sounds
    Ending Sounds
    Missing Sounds

    3.Blend simplification
    Examples:
    school → cool
    stop → top
    Blends and Clusters

    4.TH substitutions
    Examples:
    the → de
    think → tink
    TH Sounds

    5.V/W substitutions
    Examples:
    vine ↔ wine
    V/W Confusion

    6.Vowel substitutions
    Examples:
    sit → seat
    bed → bad
    Long vs Short Vowels
    Vowel Sounds
  3. analysis
  Write feedback for a 4th grade student.

  Rules:
  -Maximum 2–3 sentences
  -Simple vocabulary
  -Encouraging tone
  -Never mention scores
  -Never say “failure”, “poor”, “weak”
  -Focus on practice
  
  Good example:
  You read most words very well. Some longer words were harder because they have many parts and tricky stress patterns. Practice saying long words slowly and breaking them into smaller parts.
  Bad example:

  ❌ Student shows multisyllabic articulation deficit.

  ❌ Stress transfer issue detected.


  The pronunciation service's output for this reading arrives in the user message.
  `;
    return sysIns;
}
function recognizeContinuously(recognizer, referenceText) {
    return new Promise((resolve, reject) => {
        const segments = [];
        const texts = [];
        let cancelDetails = null;
        let cancelReason = null;
        let settled = false;
        // Generous: this bounds total processing, not the length of the clip.
        // Recognition of a paragraph normally finishes in a few seconds.
        const timer = setTimeout(() => finish(() => reject(new Error("Speech recognition timed out after 120s"))), 120_000);
        function finish(done) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            // Always close, whichever way we got here, so the websocket and the
            // file handle are released.
            recognizer.stopContinuousRecognitionAsync(() => { try {
                recognizer.close();
            }
            catch { } ; done(); }, () => { try {
                recognizer.close();
            }
            catch { } ; done(); });
        }
        function aggregate() {
            const words = segments.flatMap((segment) => segment.words);
            if (words.length === 0) {
                return {
                    recognized: false,
                    reason: cancelReason ?? "NoMatch",
                    details: cancelDetails,
                    text: "",
                    words: [],
                    segmentCount: segments.length,
                    scores: { accuracyScore: 0, fluencyScore: 0, completenessScore: 0, pronunciationScore: 0 },
                };
            }
            // Accuracy is a plain mean over words: every word was scored
            // independently, so segment boundaries carry no meaning here.
            const accuracy = words.reduce((sum, w) => sum + (w.PronunciationAssessment?.AccuracyScore ?? 0), 0) /
                words.length;
            // Fluency and the overall pronunciation score describe a stretch of
            // speech, so they are weighted by how much audio each segment covers.
            const totalTicks = segments.reduce((sum, seg) => sum + seg.durationTicks, 0);
            const weighted = (pick) => totalTicks > 0
                ? segments.reduce((sum, seg) => sum + pick(seg) * seg.durationTicks, 0) / totalTicks
                : segments.reduce((sum, seg) => sum + pick(seg), 0) / segments.length;
            // Per-segment completeness is measured against the whole reference text,
            // so averaging it would understate the result. Recompute it over the
            // words actually spoken.
            const referenceWordCount = referenceText.trim().split(/\s+/).filter(Boolean).length;
            const spokenWordCount = words.filter((w) => w.PronunciationAssessment?.ErrorType !== "Omission").length;
            const completeness = referenceWordCount > 0
                ? Math.min(100, (spokenWordCount / referenceWordCount) * 100)
                : 0;
            const round = (n) => Math.round(n * 10) / 10;
            return {
                recognized: true,
                reason: "RecognizedSpeech",
                details: null,
                text: texts.join(" ").trim(),
                words,
                segmentCount: segments.length,
                scores: {
                    accuracyScore: round(accuracy),
                    fluencyScore: round(weighted((seg) => seg.fluency)),
                    completenessScore: round(completeness),
                    pronunciationScore: round(weighted((seg) => seg.pronunciation)),
                },
            };
        }
        recognizer.recognized = (_sender, event) => {
            if (event.result.reason !== sdk.ResultReason.RecognizedSpeech)
                return;
            if (!event.result.text)
                return;
            try {
                const assessment = sdk.PronunciationAssessmentResult.fromResult(event.result);
                const detail = assessment.detailResult;
                texts.push(event.result.text);
                segments.push({
                    words: detail?.Words ?? [],
                    durationTicks: event.result.duration || 1,
                    fluency: assessment.fluencyScore ?? 0,
                    pronunciation: assessment.pronunciationScore ?? 0,
                });
            }
            catch (err) {
                console.error("[pronounciation-service] could not read a segment:", err);
            }
        };
        recognizer.canceled = (_sender, event) => {
            if (event.reason === sdk.CancellationReason.Error) {
                cancelReason = "Canceled";
                cancelDetails = event.errorDetails ?? "Recognition was cancelled";
                // A cancellation after some speech was read still has usable scores;
                // only a cancellation with nothing collected is a failure.
                if (segments.length === 0) {
                    return finish(() => reject(new Error(cancelDetails)));
                }
            }
            finish(() => resolve(aggregate()));
        };
        // Fires once the whole file has been consumed.
        recognizer.sessionStopped = () => finish(() => resolve(aggregate()));
        recognizer.startContinuousRecognitionAsync(() => { }, (err) => finish(() => reject(new Error(err))));
    });
}
//pronounciation-service
app.post("/pronounciation-service", pronunciationLimiter, upload.single('audio'), async (req, res) => {
    const audio = req.file;
    console.log(audio);
    if (!audio) {
        return res.status(400).json({ "msg": "You should attach a file" });
    }
    const referenceText = req.header("referenceText");
    const language = req.header('language');
    const userId = req.header('userId');
    const studentId = req.header('studentId');
    if (!referenceText) {
        fs.unlinkSync(audio.path);
        return res.status(401).json({ "msg": "No reference text was provided" });
    }
    // Fail with a clear message rather than letting the Azure SDK throw
    // "throwIfNullOrWhitespace:subscriptionKey" from inside its constructor.
    if (!process.env.AZURE_KEY) {
        fs.unlinkSync(audio.path);
        return res.status(500).json({ msg: "Speech service is not configured: AZURE_KEY is missing." });
    }
    let recognizer;
    try {
        const speechConfig = sdk.SpeechConfig.fromSubscription(process.env.AZURE_KEY, process.env.AZURE_REGION || "centralindia");
        speechConfig.speechRecognitionLanguage = language || "en-US";
        const audioConfig = sdk.AudioConfig.fromWavFileInput(fs.readFileSync(audio.path));
        const pronunciationAssessmentConfig = new sdk.PronunciationAssessmentConfig(referenceText, sdk.PronunciationAssessmentGradingSystem.HundredMark, sdk.PronunciationAssessmentGranularity.Phoneme, true);
        //webm
        recognizer = new sdk.SpeechRecognizer(speechConfig, audioConfig);
        pronunciationAssessmentConfig.applyTo(recognizer);
    }
    catch (setupError) {
        // Reading the upload or configuring the recognizer failed.
        try {
            fs.unlinkSync(audio.path);
        }
        catch { }
        console.error("Pronunciation setup failed:", setupError);
        const detail = describeError(setupError);
        return res.status(500).json({
            msg: `Could not start the speech recognizer. ${detail}`,
            error: detail,
        });
    }
    try {
        const azureStartedAt = Date.now();
        const recognition = await recognizeContinuously(recognizer, referenceText);
        console.log(`[pronounciation-service] Azure took ${Date.now() - azureStartedAt}ms ` +
            `(${recognition.segmentCount} segment(s), ${recognition.words.length} word(s))`);
        fs.unlinkSync(audio.path);
        if (recognition.recognized) {
            const pronunciationResult = recognition.scores;
            const detailResult = { Words: recognition.words };
            const azureOutput = {
                success: true,
                recognizedText: recognition.text,
                scores: {
                    accuracy: pronunciationResult.accuracyScore,
                    fluency: pronunciationResult.fluencyScore,
                    completeness: pronunciationResult.completenessScore,
                    pronunciation: pronunciationResult.pronunciationScore,
                },
                words: detailResult?.Words?.map((word) => ({
                    word: word.Word,
                    accuracyScore: word.PronunciationAssessment?.AccuracyScore,
                    errorType: word.PronunciationAssessment?.ErrorType,
                    phonemes: word.Phonemes?.map((p) => ({
                        phoneme: p.Phoneme,
                        accuracyScore: p.PronunciationAssessment?.AccuracyScore,
                    })),
                })) ?? [],
            };
            const llmStartedAt = Date.now();
            const completion = await client.messages.create({
                model: ASSESSMENT_MODEL,
                thinking: ASSESSMENT_THINKING,
                max_tokens: 2000,
                output_config: {
                    effort: LLM_EFFORT,
                    format: { type: "json_schema", schema: ASSESSMENT_SCHEMA },
                },
                system: pronounciationSysIns(),
                messages: [
                    {
                        role: "user",
                        content: JSON.stringify(azureOutput),
                    },
                ],
            }, {
                // The SDK default is 10 minutes with 2 retries. A student is waiting on
                // this, so fail fast enough that the UI can show an error instead.
                timeout: 30_000,
                maxRetries: 1,
            });
            console.log(`[pronounciation-service] Claude took ${Date.now() - llmStartedAt}ms`);
            if (completion.stop_reason === "refusal") {
                // There is no server-side fallback on this model, so the content is
                // empty; the scores below are still valid and worth returning.
                console.error("Phonics assessment was declined:", completion.stop_details);
            }
            // Read blocks by type: a response can open with a thinking block.
            const rawContent = completion.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("");
            let llmAnalysis = rawContent || "Nice work finishing the paragraph. Keep practising the sounds you found tricky.";
            let llmErrors = "";
            try {
                const parsedLLM = JSON.parse(rawContent);
                llmAnalysis = parsedLLM.analysis || rawContent;
                llmErrors = JSON.stringify(parsedLLM.error_types || []);
            }
            catch (e) {
                // Not JSON
            }
            const wordsJSON = JSON.stringify(detailResult?.Words?.map((word) => ({
                word: word.Word,
                accuracyScore: word.PronunciationAssessment?.AccuracyScore,
                errorType: word.PronunciationAssessment?.ErrorType,
                phonemes: word.Phonemes?.map((p) => ({
                    phoneme: p.Phoneme,
                    accuracyScore: p.PronunciationAssessment?.AccuracyScore,
                })),
            })) ?? []);
            if (studentId) {
                await prisma.assessmentStudent.create({
                    data: {
                        accuracy: pronunciationResult.accuracyScore,
                        fluency: pronunciationResult.fluencyScore,
                        completeness: pronunciationResult.completenessScore,
                        pronunciation: pronunciationResult.pronunciationScore,
                        words: wordsJSON,
                        analysis: llmAnalysis,
                        error: llmErrors,
                        student_id: studentId
                    }
                });
            }
            else {
                await prisma.assessment.create({
                    data: {
                        accuracy: pronunciationResult.accuracyScore,
                        fluency: pronunciationResult.fluencyScore,
                        completeness: pronunciationResult.completenessScore,
                        pronunciation: pronunciationResult.pronunciationScore,
                        words: wordsJSON,
                        analysis: llmAnalysis,
                        error: llmErrors,
                        user_id: userId || ""
                    }
                });
            }
            return res.status(200).json({
                "data": rawContent,
                "scores": {
                    "accuracy": pronunciationResult.accuracyScore,
                    "fluency": pronunciationResult.fluencyScore,
                    "completeness": pronunciationResult.completenessScore,
                    "pronunciation": pronunciationResult.pronunciationScore,
                },
                "words": detailResult?.Words?.map((word) => ({
                    word: word.Word,
                    accuracyScore: word.PronunciationAssessment?.AccuracyScore,
                    errorType: word.PronunciationAssessment?.ErrorType,
                })) ?? []
            });
        }
        else {
            const reason = recognition.reason;
            const details = recognition.details ?? 'Speech not recognized';
            console.error(`[pronounciation-service] not recognized: reason=${reason} details=${details}`);
            // The clients show `msg`, so without one here a real Azure failure — an
            // exhausted quota, a bad region, a revoked key — reaches the student as a
            // generic "Phonics assessment failed".
            let msg;
            if (/quota/i.test(details)) {
                msg = "The speech service has run out of quota. Check the Azure Speech resource's usage and pricing tier.";
            }
            else if (reason === "Canceled") {
                msg = `The speech service cancelled the request: ${details}`;
            }
            else {
                msg = "We could not hear any speech in that recording. Try again, a little louder.";
            }
            return res.status(422).json({
                success: false,
                msg,
                reason,
                details,
            });
        }
    }
    catch (error) {
        // The upload is removed after a successful recognition, so a failure before
        // that point used to leave the file behind and grow uploads/ forever.
        try {
            fs.unlinkSync(audio.path);
        }
        catch { }
        console.error("[pronounciation-service] failed:", error);
        const detail = describeError(error);
        return res.status(500).json({
            msg: `Phonics assessment failed. ${detail}`,
            error: detail,
        });
    }
});
// GET /improved_words?userId=<id>
// Returns words the user has practiced and improved on across sessions.
// A word is considered "improved" if its latest accuracy is higher than its first recorded accuracy.
app.get("/improved_words", async (req, res) => {
    const userId = req.query.userId;
    const studentId = req.query.studentId;
    if (!userId && !studentId) {
        return res.status(400).json({ msg: "userId or studentId query param is required" });
    }
    try {
        let assessments;
        if (studentId) {
            assessments = await prisma.assessmentStudent.findMany({
                where: { student_id: studentId },
                orderBy: { time_created: "asc" },
            });
        }
        else {
            assessments = await prisma.assessment.findMany({
                where: { user_id: userId },
                orderBy: { time_created: "asc" },
            });
        }
        if (assessments.length === 0) {
            return res.status(200).json({ improved_words: [] });
        }
        // Build a map: word → [{accuracyScore, session_time_created}]
        const wordHistory = {};
        for (const assessment of assessments) {
            if (!assessment.words)
                continue;
            let parsedWords;
            try {
                parsedWords = JSON.parse(assessment.words);
            }
            catch {
                continue; // skip malformed entries
            }
            for (const w of parsedWords) {
                const word = (w.word ?? "").toLowerCase().trim();
                const accuracyScore = w.accuracyScore ?? 0;
                const errorType = w.errorType ?? "None";
                if (!word)
                    continue;
                // Only track words that have had at least one error at some point
                if (errorType === "None" && accuracyScore === 100)
                    continue;
                if (!wordHistory[word])
                    wordHistory[word] = [];
                wordHistory[word].push({ accuracyScore, time_created: assessment.time_created });
            }
        }
        // A word is "improved" if its latest accuracy > its first recorded accuracy
        const improved_words = Object.entries(wordHistory)
            .filter(([, history]) => {
            if (history.length < 2)
                return false;
            const first = history[0]?.accuracyScore;
            const latest = history[history.length - 1]?.accuracyScore;
            return latest > first;
        })
            .map(([word, history]) => ({
            word,
            first_accuracy: Math.round(history[0].accuracyScore),
            latest_accuracy: Math.round(history[history.length - 1].accuracyScore),
            improvement: Math.round(history[history.length - 1].accuracyScore - history[0].accuracyScore),
            sessions_practiced: history.length,
            history: history.map((h) => ({
                accuracyScore: Math.round(h.accuracyScore),
                time_created: h.time_created,
            })),
        }))
            .sort((a, b) => b.improvement - a.improvement); // most improved first
        return res.status(200).json({ improved_words });
    }
    catch (error) {
        return res.status(500).json({ msg: "Something's up with the server", error });
    }
});
// GET /analytics?userId=<id>
// Returns per-session score history and aggregated stats for the progress dashboard.
app.get("/analytics", async (req, res) => {
    const userId = req.query.userId;
    const studentId = req.query.studentId;
    if (!userId && !studentId) {
        return res.status(400).json({ msg: "userId or studentId query param is required" });
    }
    try {
        let assessments;
        if (studentId) {
            assessments = await prisma.assessmentStudent.findMany({
                where: { student_id: studentId },
                orderBy: { time_created: "asc" },
            });
        }
        else {
            assessments = await prisma.assessment.findMany({
                where: { user_id: userId },
                orderBy: { time_created: "asc" },
            });
        }
        if (assessments.length === 0) {
            return res.status(200).json({
                total_sessions: 0,
                average_scores: { accuracy: 0, fluency: 0, completeness: 0, pronunciation: 0 },
                session_history: [],
                streak: 0,
                total_practice_days: 0,
            });
        }
        // Per-session history (for charts)
        const session_history = assessments.map((a, index) => ({
            session: index + 1,
            time_created: a.time_created,
            accuracy: a.accuracy ?? 0,
            fluency: a.fluency ?? 0,
            completeness: a.completeness ?? 0,
            pronunciation: a.pronunciation ?? 0,
        }));
        const total_paragraphs = assessments.length;
        const total_sessions = countPracticeSessions(assessments);
        // Aggregate averages
        const sum = assessments.reduce((acc, a) => ({
            accuracy: acc.accuracy + (a.accuracy ?? 0),
            fluency: acc.fluency + (a.fluency ?? 0),
            completeness: acc.completeness + (a.completeness ?? 0),
            pronunciation: acc.pronunciation + (a.pronunciation ?? 0),
        }), { accuracy: 0, fluency: 0, completeness: 0, pronunciation: 0 });
        // Averaged over paragraphs: every reading is one scored data point.
        const average_scores = {
            accuracy: Math.round((sum.accuracy / total_paragraphs) * 10) / 10,
            fluency: Math.round((sum.fluency / total_paragraphs) * 10) / 10,
            completeness: Math.round((sum.completeness / total_paragraphs) * 10) / 10,
            pronunciation: Math.round((sum.pronunciation / total_paragraphs) * 10) / 10,
        };
        // Unique practice days
        const uniqueDays = new Set(assessments.map((a) => localDayKey(a.time_created)));
        const total_practice_days = uniqueDays.size;
        // Current streak — count consecutive days up to today
        const sortedDays = Array.from(uniqueDays).sort();
        let streak = 0;
        // Both sides must be on the same basis: the day keys are local (IST) dates
        // parsed as UTC midnight, so "today" is derived the same way rather than
        // from the server's own clock, which may be in another zone.
        const today = new Date(localDayKey(new Date()));
        for (let i = sortedDays.length - 1; i >= 0; i--) {
            const day = new Date(sortedDays[i]);
            const diffDays = Math.round((today.getTime() - day.getTime()) / (1000 * 60 * 60 * 24));
            if (diffDays === sortedDays.length - 1 - i) {
                streak++;
            }
            else {
                break;
            }
        }
        // Best and latest scores
        const latest = session_history[session_history.length - 1];
        const best_pronunciation = Math.max(...assessments.map((a) => a.pronunciation ?? 0));
        const errorCounts = {};
        for (const a of assessments) {
            if (!a.error)
                continue;
            try {
                const errorTypes = JSON.parse(a.error);
                for (const type of errorTypes) {
                    errorCounts[type] = (errorCounts[type] || 0) + 1;
                }
            }
            catch {
                // Skip malformed
            }
        }
        const weak_sounds = Object.entries(errorCounts).map(([name, count]) => {
            let description = `Practice distinguishing the ${name} sounds`;
            let status = count > 5 ? 'needs-work' : 'improving';
            return {
                id: name.toLowerCase().replace(/[^a-z]/g, ''),
                name,
                description,
                errorCount: count,
                lastSeen: 'Recently',
                status
            };
        }).sort((a, b) => b.errorCount - a.errorCount);
        return res.status(200).json({
            total_sessions,
            total_paragraphs,
            total_practice_days,
            streak,
            average_scores,
            best_pronunciation: Math.round(best_pronunciation * 10) / 10,
            latest_scores: {
                accuracy: latest?.accuracy,
                fluency: latest?.fluency,
                completeness: latest?.completeness,
                pronunciation: latest?.pronunciation,
            },
            session_history,
            weak_sounds,
        });
    }
    catch (error) {
        return res.status(500).json({ msg: "Something's up with the server", error });
    }
});
// GET /analytics/tag-scoring?userId=<id>&studentId=<id>&schoolName=<name>
// Aggregates phoneme-level stats (attempts, errors, accuracy) for granular research analysis.
app.get("/analytics/tag-scoring", async (req, res) => {
    const userId = req.query.userId;
    const studentId = req.query.studentId;
    const schoolName = req.query.schoolName;
    try {
        let assessments = [];
        if (studentId) {
            assessments = await prisma.assessmentStudent.findMany({
                where: { student_id: studentId },
            });
        }
        else if (userId) {
            const teacher = await prisma.user.findUnique({
                where: { id: userId }
            });
            if (teacher) {
                assessments = await prisma.assessmentStudent.findMany({
                    where: { student: { code: teacher.teacher_code } },
                });
            }
        }
        else if (schoolName) {
            assessments = await prisma.assessmentStudent.findMany({
                where: { student: { user: { school_name: schoolName } } },
            });
        }
        else {
            return res.status(400).json({ msg: "studentId, userId, or schoolName query param is required" });
        }
        const phonemeStats = {};
        for (const a of assessments) {
            if (a.words) {
                try {
                    const parsedWords = JSON.parse(a.words);
                    if (Array.isArray(parsedWords)) {
                        for (const w of parsedWords) {
                            const phonemes = w.phonemes || [];
                            for (const p of phonemes) {
                                const phName = (p.phoneme || "").toLowerCase().trim();
                                if (!phName)
                                    continue;
                                const accuracy = p.accuracyScore ?? 100;
                                if (!phonemeStats[phName]) {
                                    phonemeStats[phName] = { totalAttempts: 0, errorCount: 0, sumAccuracy: 0 };
                                }
                                phonemeStats[phName].totalAttempts++;
                                phonemeStats[phName].sumAccuracy += accuracy;
                                if (accuracy < 80) {
                                    phonemeStats[phName].errorCount++;
                                }
                            }
                        }
                    }
                }
                catch (e) {
                    // ignore JSON parse errors
                }
            }
        }
        const report = Object.entries(phonemeStats).map(([phoneme, stats]) => ({
            phoneme,
            averageAccuracy: stats.totalAttempts > 0 ? Math.round((stats.sumAccuracy / stats.totalAttempts) * 10) / 10 : 0,
            totalAttempts: stats.totalAttempts,
            totalErrors: stats.errorCount,
            errorRate: stats.totalAttempts > 0 ? Math.round((stats.errorCount / stats.totalAttempts) * 1000) / 10 : 0
        })).sort((a, b) => b.totalErrors - a.totalErrors);
        return res.status(200).json({ phonemes: report });
    }
    catch (error) {
        return res.status(500).json({ msg: "Something went wrong fetching tag-scoring analytics", error });
    }
});
app.get("/sessions", async (req, res) => {
    const userId = req.query.userId;
    const studentId = req.query.studentId;
    if (!userId && !studentId) {
        return res.status(400).json({ msg: "userId or studentId query param is required" });
    }
    try {
        let sessions;
        if (studentId) {
            sessions = await prisma.assessmentStudent.findMany({
                where: { student_id: studentId },
                orderBy: { time_created: "desc" },
            });
        }
        else {
            sessions = await prisma.assessment.findMany({
                where: { user_id: userId },
                orderBy: { time_created: "desc" },
            });
        }
        return res.status(200).json({ sessions });
    }
    catch (error) {
        return res.status(500).json({ msg: "Failed to fetch sessions", error });
    }
});
app.post("/chat", chatLimiter, async (req, res) => {
    const { messages, studentId, userId } = req.body;
    if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ msg: "messages array is required" });
    }
    try {
        let performanceSummary = "";
        if (studentId || userId) {
            let assessments;
            if (studentId) {
                assessments = await prisma.assessmentStudent.findMany({
                    where: { student_id: studentId },
                    orderBy: { time_created: "desc" },
                    take: 10,
                });
            }
            else {
                assessments = await prisma.assessment.findMany({
                    where: { user_id: userId },
                    orderBy: { time_created: "desc" },
                    take: 10,
                });
            }
            if (assessments.length > 0) {
                const errorCounts = {};
                let totalAccuracy = 0;
                for (const a of assessments) {
                    totalAccuracy += a.accuracy ?? 0;
                    if (a.error) {
                        try {
                            const errorTypes = JSON.parse(a.error);
                            for (const type of errorTypes) {
                                errorCounts[type] = (errorCounts[type] || 0) + 1;
                            }
                        }
                        catch { }
                    }
                }
                const avgAcc = Math.round(totalAccuracy / assessments.length);
                const weakSounds = Object.entries(errorCounts)
                    .map(([name, count]) => `${name} (${count} errors)`)
                    .join(", ");
                performanceSummary = `
Here is the user's recent performance data from their last ${assessments.length} sessions:
- Average pronunciation accuracy: ${avgAcc}%
- Weak/troublesome sounds detected: ${weakSounds || "None detected yet"}
- Total practice sessions: ${assessments.length}
`;
            }
        }
        const systemPrompt = `You are Phonics Bridge Tutor, a friendly, encouraging AI phonics coach for students and teachers. 
Your goal is to help them understand their pronunciation errors, give tips on how to produce specific sounds, suggest words to practice, and keep them motivated.

Keep your answers relatively concise, warm, and easy to understand (especially if talking to a student). Use phonics notations like /sh/ or /th/ when referencing sounds.
${performanceSummary ? `\nUse this context about the user's performance to answer their questions:\n${performanceSummary}` : ""}
Always speak directly to the user. Provide practical pronunciation tips, mouth positioning guidance (e.g. "put your tongue between your teeth for the /th/ sound"), or encouragement.

OUTPUT FORMAT - follow these rules strictly.
The chat window renders plain text and understands ONLY two pieces of markup:
  - **bold text**
  - lines beginning with "- " for bullet points
Anything else is shown to the user as raw characters and looks broken.

Therefore you MUST NOT use:
  - tables or any "|" pipe characters
  - headings of any kind (#, ##, ###)
  - numbered lists ("1.", "2."); write bullets with "- " instead
  - horizontal rules (---, ***)
  - code blocks, backticks, or blockquotes (>)
  - emoji used as section headers or numbered badges

Write in short plain sentences and keep paragraphs to 1-3 lines, separated by a
blank line. Use "- " bullets for any list, and **bold** only to highlight a word
or sound being practised. Keep the whole reply under about 150 words. When you
need to show syllable stress, write it inline like **PIC**-ture, not in a table.`;
        // The system prompt is a top-level field on the Messages API, not the first
        // entry in the messages array. Only user/assistant turns belong there, and
        // the first one must be a user turn.
        const chatMessages = messages
            .filter((m) => m &&
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            m.content.trim() !== "")
            .map((m) => ({ role: m.role, content: m.content }));
        while (chatMessages.length > 0 && chatMessages[0]?.role !== "user") {
            chatMessages.shift();
        }
        if (chatMessages.length === 0) {
            return res.status(400).json({ msg: "messages must contain a user message" });
        }
        const stream = client.beta.messages.stream({
            model: LLM_MODEL,
            betas: LLM_FALLBACK_BETAS,
            fallbacks: "default",
            // Replies are capped at ~150 words by the prompt, but thinking tokens
            // count against max_tokens as well.
            max_tokens: 4000,
            output_config: { effort: LLM_EFFORT },
            system: systemPrompt,
            messages: chatMessages,
        });
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        // Forward text deltas only; thinking blocks are empty under the default
        // display and are not meant for the chat window.
        for await (const event of stream) {
            if (event.type === "content_block_delta" &&
                event.delta.type === "text_delta" &&
                event.delta.text) {
                res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
            }
        }
        const finalMessage = await stream.finalMessage();
        if (finalMessage.stop_reason === "refusal") {
            console.error("Chat reply was declined:", finalMessage.stop_details);
            res.write(`data: ${JSON.stringify({
                text: "Sorry, I can't help with that one. Try asking me about a sound or a word you want to practise.",
            })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
    }
    catch (error) {
        console.error("Chat error:", error);
        if (!res.headersSent) {
            return res.status(500).json({ msg: "Something went wrong in the chat service", error });
        }
        res.end();
    }
});
// Build a human-readable label for the trailing 7-day reporting window.
function getWeeklyPeriodLabel(now) {
    const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startStr = start.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    const endStr = now.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    return `${startStr} – ${endStr}`;
}
const WORD_TIPS_SCHEMA = {
    type: "object",
    properties: {
        tips: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    word: { type: "string" },
                    tip: { type: "string" },
                },
                required: ["word", "tip"],
                additionalProperties: false,
            },
        },
    },
    required: ["tips"],
    additionalProperties: false,
};
// Use Claude to generate one short, practical improvement tip per difficult word.
// Returns a map of lowercased word -> tip. Never throws; returns {} on failure.
async function getWordImprovementTips(words) {
    if (!words || words.length === 0)
        return {};
    try {
        const completion = await client.beta.messages.create({
            model: LLM_MODEL,
            betas: LLM_FALLBACK_BETAS,
            fallbacks: "default",
            thinking: LLM_THINKING_OFF,
            max_tokens: 4000,
            output_config: {
                effort: LLM_EFFORT,
                format: { type: "json_schema", schema: WORD_TIPS_SCHEMA },
            },
            system: "You are a friendly phonics coach for rural Indian primary-school teachers. " +
                "For each English word given, write ONE short, practical tip (max 18 words) a teacher can use to help a child pronounce that exact word correctly. " +
                "Point to the specific tricky sound(s) or syllables in that word (e.g. the 'th' in 'thirsty', silent letters, vowel blends). Keep it simple, no jargon. " +
                "Return one entry per word given, using the exact word provided in the \"word\" field.",
            messages: [{ role: "user", content: `Words: ${words.join(", ")}` }],
        });
        if (completion.stop_reason === "refusal") {
            console.error("Word-tip generation was declined:", completion.stop_details);
            return {};
        }
        const raw = completion.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("") || "{}";
        const parsed = JSON.parse(raw);
        const out = {};
        if (Array.isArray(parsed?.tips)) {
            for (const entry of parsed.tips) {
                if (typeof entry?.word === "string" && typeof entry?.tip === "string") {
                    out[entry.word.toLowerCase().trim()] = entry.tip;
                }
            }
        }
        return out;
    }
    catch (err) {
        console.error("Claude word-tip generation failed:", err);
        return {};
    }
}
// Generate and email a compiled weekly progress report to a single teacher's principal.
// Returns whether an email was sent, and a reason when it was skipped.
async function generateReportForTeacher(teacher, now, periodLabel) {
    const students = await prisma.student.findMany({
        where: { code: teacher.teacher_code },
        include: {
            assessment: {
                where: {
                    time_created: {
                        gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) // Last 7 days
                    }
                }
            }
        }
    });
    if (students.length === 0) {
        console.log(`No students for school "${teacher.school_name}" (Teacher: ${teacher.email}). Skipping report.`);
        return { sent: false, reason: "No students have joined your class yet." };
    }
    // Aggregate statistics — track the WORDS causing the most difficulty (not phonemes)
    let totalAccuracySum = 0;
    let totalAccuracyCount = 0;
    // word -> { summed accuracy, times seen, times it was an error }
    const schoolWords = {};
    const studentDetails = [];
    for (const student of students) {
        let studentAccSum = 0;
        let studentAccCount = 0;
        const studentWords = {};
        for (const assess of student.assessment) {
            // Report on Azure's composite pronunciation score (folds in fluency +
            // completeness), matching the session ring and dashboard chart.
            // Fall back to accuracy for rows written before that switch.
            const sessionScore = assess.pronunciation ?? assess.accuracy;
            if (sessionScore !== null && sessionScore !== undefined) {
                totalAccuracySum += sessionScore;
                totalAccuracyCount++;
                studentAccSum += sessionScore;
                studentAccCount++;
            }
            if (assess.words) {
                try {
                    const wordsList = JSON.parse(assess.words);
                    if (Array.isArray(wordsList)) {
                        for (const w of wordsList) {
                            const word = (w.word || '').toLowerCase().replace(/[^a-z'-]/g, '').trim();
                            if (!word)
                                continue;
                            const score = typeof w.accuracyScore === 'number' ? w.accuracyScore : 100;
                            const isError = (w.errorType && w.errorType !== 'None') || score < 80;
                            // School level
                            if (!schoolWords[word])
                                schoolWords[word] = { sum: 0, count: 0, errors: 0 };
                            schoolWords[word].sum += score;
                            schoolWords[word].count++;
                            if (isError)
                                schoolWords[word].errors++;
                            // Student level
                            if (!studentWords[word])
                                studentWords[word] = { sum: 0, count: 0 };
                            studentWords[word].sum += score;
                            studentWords[word].count++;
                        }
                    }
                }
                catch (err) {
                    // Ignore parse errors
                }
            }
        }
        const avgStudentAccuracy = studentAccCount > 0 ? Math.round(studentAccSum / studentAccCount) : 0;
        // A student's most difficult words (lowest average accuracy, below 80%)
        const needsPractice = Object.entries(studentWords)
            .map(([word, s]) => ({ word, acc: s.sum / s.count }))
            .filter(x => x.acc < 80)
            .sort((a, b) => a.acc - b.acc)
            .slice(0, 3)
            .map(x => x.word)
            .join(', ');
        studentDetails.push({
            name: student.name,
            rollNumber: student.roll_number || 'N/A',
            sessions: student.assessment.length,
            accuracy: avgStudentAccuracy,
            needsPractice: needsPractice || 'None'
        });
    }
    const overallAccuracy = totalAccuracyCount > 0 ? Math.round(totalAccuracySum / totalAccuracyCount) : 0;
    // School-wide words causing the most difficulty (lowest average accuracy first)
    const difficultWords = Object.entries(schoolWords)
        .map(([word, s]) => ({
        word,
        accuracy: Math.round(s.sum / s.count),
        timesSeen: s.count,
        errors: s.errors,
    }))
        .filter(x => x.accuracy < 80 || x.errors > 0)
        .sort((a, b) => a.accuracy - b.accuracy)
        .slice(0, 6);
    // Ask Groq for a short "how to improve" tip for each difficult word
    const wordTips = await getWordImprovementTips(difficultWords.map(w => w.word));
    const difficultWordsWithTips = difficultWords.map(w => ({
        ...w,
        tip: wordTips[w.word] ||
            'Break the word into syllables, say each sound slowly, then blend them together and repeat.',
    }));
    const reportPayload = {
        schoolName: teacher.school_name,
        principalName: teacher.principal_name || 'School Principal',
        month: periodLabel,
        totalStudents: students.length,
        averageAccuracy: overallAccuracy,
        difficultWords: difficultWordsWithTips,
        students: studentDetails
    };
    const uploadDir = path.resolve(__dirname, '../uploads');
    if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
    }
    const jsonPath = path.join(uploadDir, `report_${teacher.id}.json`);
    const pdfPath = path.join(uploadDir, `report_${teacher.id}.pdf`);
    fs.writeFileSync(jsonPath, JSON.stringify(reportPayload, null, 2));
    // Spawn python script to compile PDF
    const scriptPath = path.resolve(__dirname, 'generate_pdf_report.py');
    await new Promise((resolve, reject) => {
        exec(`python3 "${scriptPath}" "${jsonPath}" "${pdfPath}"`, (error, stdout, stderr) => {
            if (error) {
                console.error(`Python script failed for ${teacher.school_name}:`, error, stderr);
                reject(error);
            }
            else {
                resolve();
            }
        });
    });
    // Send email to principal
    const targetEmail = teacher.principal_email || teacher.email;
    const mailOptions = {
        from: `"Phonics Bridge Engine" <${process.env.MAIL_ID || 'noreply@phonicsflow.com'}>`,
        to: targetEmail,
        subject: `Weekly Phonics Progress Report - ${teacher.school_name} (${periodLabel})`,
        html: `<div style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
            <div style="background-color: #0d9488; padding: 24px; text-align: center; color: white;">
              <h2 style="margin: 0; font-size: 20px;">Weekly Phonics Progress Report</h2>
              <p style="margin: 4px 0 0 0; font-size: 14px; opacity: 0.9;">${teacher.school_name}</p>
            </div>
            <div style="padding: 24px;">
              <p>Dear Principal <b>${teacher.principal_name || 'Administrator'}</b>,</p>
              <p>Please find attached the Phonics Progress Report for your school, <b>${teacher.school_name}</b>, covering the week of <b>${periodLabel}</b>.</p>
              <p>This report includes high-level statistics on student progress, cohort strengths, phonemes requiring targeted intervention, and individual student participation rates.</p>
              <p style="margin-top: 24px;">Best regards,</p>
              <p><b>Phonics Bridge Engine Dashboard Team</b></p>
            </div>
            <div style="background-color: #f8fafc; padding: 16px; text-align: center; font-size: 11px; color: #6b7280; border-top: 1px solid #e2e8f0;">
              This is an automated notification. Please contact ${teacher.email} for details about this class.
            </div>
          </div>`,
        attachments: [
            {
                filename: `Phonics_Weekly_Report_${periodLabel.replace(/[^a-zA-Z0-9]+/g, '_')}.pdf`,
                path: pdfPath
            }
        ]
    };
    if (teacher.principal_email && teacher.email) {
        mailOptions.cc = teacher.email;
    }
    await transporter.sendMail(mailOptions);
    console.log(`Report successfully emailed to ${targetEmail}`);
    // Cleanup files
    if (fs.existsSync(jsonPath))
        fs.unlinkSync(jsonPath);
    if (fs.existsSync(pdfPath))
        fs.unlinkSync(pdfPath);
    return { sent: true };
}
// Generate and email weekly reports for every teacher with a school.
async function generateAndSendWeeklyReports() {
    console.log("Starting automated weekly principal report generation...");
    const now = new Date();
    const periodLabel = getWeeklyPeriodLabel(now);
    try {
        const teachers = await prisma.user.findMany({
            where: {
                teacher: true,
                school_name: { not: "" }
            }
        });
        for (const teacher of teachers) {
            try {
                await generateReportForTeacher(teacher, now, periodLabel);
            }
            catch (err) {
                console.error(`Failed to process report for teacher ${teacher.email}:`, err);
            }
        }
    }
    catch (err) {
        console.error("Failed to fetch teachers for weekly reports:", err);
    }
}
// Button endpoint: a teacher sends the compiled report to their principal on demand.
app.post('/send-principal-report', reportLimiter, async (req, res) => {
    const userId = req.body?.userId || req.query.userId;
    if (!userId) {
        return res.status(400).json({ success: false, msg: "userId is required" });
    }
    try {
        const teacher = await prisma.user.findUnique({ where: { id: userId } });
        if (!teacher || !teacher.teacher) {
            return res.status(404).json({ success: false, msg: "Teacher not found." });
        }
        if (!teacher.school_name) {
            return res.status(400).json({ success: false, msg: "Add your school details before sending a report." });
        }
        const now = new Date();
        const periodLabel = getWeeklyPeriodLabel(now);
        const result = await generateReportForTeacher(teacher, now, periodLabel);
        if (!result.sent) {
            return res.status(200).json({ success: false, msg: result.reason || "No report was sent." });
        }
        const targetEmail = teacher.principal_email || teacher.email;
        return res.status(200).json({ success: true, msg: `Report sent to ${targetEmail}.` });
    }
    catch (err) {
        console.error("send-principal-report error:", err);
        return res.status(500).json({ success: false, msg: "Failed to send report.", error: err.message });
    }
});
// REST endpoint to trigger report generation for all schools manually
app.get('/trigger-weekly-reports', bulkReportLimiter, async (req, res) => {
    try {
        await generateAndSendWeeklyReports();
        return res.status(200).json({ success: true, msg: "Weekly reports triggered and sent successfully." });
    }
    catch (err) {
        return res.status(500).json({ success: false, msg: "Failed to trigger reports", error: err.message });
    }
});
// ── Error handling ──────────────────────────────────────────────────────────
// Registered after every route. Express's built-in handlers answer with an HTML
// error page, which the browser clients then fail to parse ("Unexpected token
// '<', \"<!DOCTYPE \"... is not valid JSON"), hiding the real error. These two
// make every response from this service JSON.
// Unknown path or wrong method.
app.use((req, res) => {
    res.status(404).json({ msg: `Cannot ${req.method} ${req.path}` });
});
// Anything a route threw, including a rejected promise from an async handler.
app.use((err, req, res, next) => {
    console.error(`Unhandled error on ${req.method} ${req.path}:`, err);
    // The streaming routes may already have sent headers and part of a body;
    // there is nothing valid left to send, so let Express close the connection.
    if (res.headersSent) {
        return next(err);
    }
    res.status(500).json({
        msg: "Something is up with the server",
        error: err?.message ?? String(err),
    });
});
// Schedule weekly principal reports every Monday at 6:00 AM
cron.schedule("0 6 * * 1", async () => {
    try {
        await generateAndSendWeeklyReports();
    }
    catch (err) {
        console.error("Cron scheduled weekly reports error:", err);
    }
});
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
//# sourceMappingURL=index.js.map