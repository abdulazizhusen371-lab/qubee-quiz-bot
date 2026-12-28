const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");

require("dotenv").config();
const express = require("express");
const path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const cloudinary = require("cloudinary").v2;
const multer = require("multer");
const { Bot, Keyboard, InlineKeyboard } = require("grammy");
const crypto = require("crypto");

const app = express();
app.use(express.json());

// Lightweight endpoint for uptime monitoring — just confirms the server is awake
app.get("/ping", (req, res) => {
  res.status(200).send("OK");
});
// Serve most files normally (like weekly-quiz.html, quiz.html, etc.)
app.use(express.static(path.join(__dirname, "public"), {
  index: false, // don't auto-serve index.html
}));

// Simple password gate specifically for admin.html
app.get("/admin.html", (req, res) => {
  const providedPassword = req.query.password;

  if (providedPassword === process.env.ADMIN_PASSWORD) {
    res.sendFile(path.join(__dirname, "public", "admin.html"));
  } else {
    res.send(`
      <html>
        <body style="font-family: Arial; text-align:center; padding-top: 100px;">
          <h2>Admin Login</h2>
          <form method="GET" action="/admin.html">
            <input type="password" name="password" placeholder="Enter admin password" style="padding:10px; font-size:16px;">
            <button type="submit" style="padding:10px 20px; font-size:16px;">Login</button>
          </form>
        </body>
      </html>
    `);
  }
});

const client = new MongoClient(process.env.MONGO_URI);
let questionsCollection;
let quizAttemptsCollection;
let currentWeekCollection;
let studentsCollection;
let examsCollection;
let examSessionsCollection;
let channelQuizAttemptsCollection;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({ storage: multer.memoryStorage() });

async function connectDB() {
  await client.connect();
  const db = client.db("qubee_quiz");
  questionsCollection = db.collection("questions");
  quizAttemptsCollection = db.collection("quizAttempts");
  currentWeekCollection = db.collection("currentWeek");
  channelQuizAttemptsCollection = db.collection("channelQuizAttempts");
  studentsCollection = db.collection("students");
    examsCollection = db.collection("exams");
      examSessionsCollection = db.collection("examSessions");
  await examSessionsCollection.createIndex({ examId: 1, telegramId: 1 }, { unique: true });
  console.log("Connected to MongoDB (server)");
}

// ===================== ADMIN / QUESTION API ROUTES =====================

app.post("/api/upload-image", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No image file received." });
    }
    const base64Image = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
    const result = await cloudinary.uploader.upload(base64Image, {
      folder: "qubee_quiz_questions",
    });
    res.json({ success: true, imageUrl: result.secure_url });
  } catch (err) {
    console.error("Error uploading image:", err);
    res.status(500).json({ error: "Server error while uploading image." });
  }
});
app.post("/api/questions/cleanup-numbering", async (req, res) => {
  try {
    const allQuestions = await questionsCollection.find({}).toArray();
    let modifiedCount = 0;

    for (const q of allQuestions) {
      const cleaned = q.questionText.replace(/^\d+[\.\)]\s*/, "");
      if (cleaned !== q.questionText) {
        await questionsCollection.updateOne({ _id: q._id }, { $set: { questionText: cleaned } });
        modifiedCount++;
      }
    }

    res.json({ success: true, modifiedCount });
  } catch (err) {
    console.error("Error cleaning up numbering:", err);
    res.status(500).json({ error: "Server error." });
  }
});

app.post("/api/questions/save", async (req, res) => {
  try {
    const { grade, subject, unit, week, questions, exam, examTitle } = req.body;

    if (!grade || !subject || !unit || !week) {
      return res.status(400).json({ error: "Missing grade, subject, unit, or week." });
    }
    if (!questions || questions.length === 0) {
      return res.status(400).json({ error: "No questions to save." });
    }
    if (exam && !String(examTitle || "").trim()) {
      return res.status(400).json({ error: "Please enter an exam title." });
    }

    let examId = null;
    let examCode = null;

    if (exam) {
      examCode = require("crypto").randomBytes(3).toString("hex");
      const examResult = await examsCollection.insertOne({
        code: examCode,
        title: String(examTitle).trim(),
        grade,
        subject,
        unit,
        status: "draft",
        createdAt: new Date(),
      });
      examId = String(examResult.insertedId);
    }

    const documentsToInsert = questions.map((q) => ({
      grade,
      subject,
      unit,
      week,
      questionText: q.questionText,
      choices: q.choices,
      imageUrl: q.imageUrl || null,
      explanation: q.explanation || null,
      examId,
      hidden: exam ? true : false,
      createdAt: new Date(),
    }));

    const result = await questionsCollection.insertMany(documentsToInsert);
    res.json({ success: true, insertedCount: result.insertedCount, examCode });
  } catch (err) {
    console.error("Error saving questions:", err);
    res.status(500).json({ error: "Server error while saving questions." });
  }
});

app.get("/api/questions", async (req, res) => {
  try {
    const { grade, subject, unit } = req.query;
    if (!grade || !subject || !unit) {
      return res.status(400).json({ error: "Missing grade, subject, or unit." });
    }
    const questions = await questionsCollection
      .find({ grade, subject, unit })
      .sort({ createdAt: 1 })
      .toArray();
    res.json({ success: true, questions });
  } catch (err) {
    console.error("Error fetching questions:", err);
    res.status(500).json({ error: "Server error while fetching questions." });
  }
});

app.get("/api/quiz-questions", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;
    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }
    const questions = await questionsCollection
            .find({ grade, subject, week, hidden: { $ne: true } })
      .sort({ createdAt: 1 })
      .toArray();
    res.json({ success: true, questions });
  } catch (err) {
    console.error("Error fetching quiz questions:", err);
    res.status(500).json({ error: "Server error while fetching quiz questions." });
  }
});
// API endpoint: fetch all questions for a grade/subject/unit (archive view — combines all weeks)
app.get("/api/archive-questions", async (req, res) => {
  try {
    const { grade, subject, unit } = req.query;

    if (!grade || !subject || !unit) {
      return res.status(400).json({ error: "Missing grade, subject, or unit." });
    }

    const questions = await questionsCollection
            .find({ grade, subject, unit, hidden: { $ne: true } })
      .sort({ createdAt: 1 })
      .toArray();

    res.json({ success: true, questions });
  } catch (err) {
    console.error("Error fetching archive questions:", err);
    res.status(500).json({ error: "Server error while fetching archive questions." });
  }
});
// API endpoint: analytics — student counts by grade
app.get("/api/analytics/students-by-grade", async (req, res) => {
  try {
    const students = await studentsCollection.find({}).toArray();
    // Note: students collection doesn't store grade directly yet —
    // so this counts total registered students for now
    res.json({ success: true, totalStudents: students.length });
  } catch (err) {
    console.error("Error fetching student analytics:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// API endpoint: analytics — top scorers for a specific grade/subject/week
app.get("/api/analytics/top-scorers", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;

    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }

    const filter = { grade, week };
    if (subject !== "all") filter.subject = subject;

    const attempts = await quizAttemptsCollection
      .find(filter)
      .sort({ score: -1 })
      .limit(3)
      .toArray();

    // Look up each student's name from their telegramId
    const results = await Promise.all(
      attempts.map(async (attempt) => {
        const student = await studentsCollection.findOne({ telegramId: attempt.telegramId });
        return {
          name: student ? student.name : "Unknown",
          score: attempt.score,
          totalQuestions: attempt.totalQuestions,
        };
      })
    );

    res.json({ success: true, topScorers: results });
  } catch (err) {
    console.error("Error fetching top scorers:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// API endpoint: analytics — how many students took a specific grade/subject/week quiz
app.get("/api/analytics/attempt-count", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;

    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }

    const filter = { grade, week };
if (subject !== "all") filter.subject = subject;
const count = await quizAttemptsCollection.countDocuments(filter);

    res.json({ success: true, count });
  } catch (err) {
    console.error("Error fetching attempt count:", err);
    res.status(500).json({ error: "Server error." });
  }
});
// Average score for a grade/subject/week
app.get("/api/analytics/average-score", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;
    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }

    const filter = { grade, week };
    if (subject !== "all") filter.subject = subject;

    const attempts = await quizAttemptsCollection.find(filter).toArray();

    if (attempts.length === 0) {
      return res.json({ success: true, averagePercent: null, attemptCount: 0 });
    }

    const totalPercent = attempts.reduce((sum, a) => sum + (a.score / a.totalQuestions) * 100, 0);
    const averagePercent = totalPercent / attempts.length;

    res.json({ success: true, averagePercent: Math.round(averagePercent), attemptCount: attempts.length });
  } catch (err) {
    console.error("Error calculating average score:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Participation rate: how many registered students attempted vs total
app.get("/api/analytics/participation", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;
    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }

    const totalStudents = await studentsCollection.countDocuments({});

    const filter = { grade, week };
    if (subject !== "all") filter.subject = subject;
    const attemptedCount = (await quizAttemptsCollection.distinct("telegramId", filter)).length;

    res.json({ success: true, attemptedCount, totalStudents });
  } catch (err) {
    console.error("Error calculating participation:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Per-subject breakdown: attempt counts for all 4 subjects at once, for one grade/week
app.get("/api/analytics/subject-breakdown", async (req, res) => {
  try {
    const { grade, week } = req.query;
    if (!grade || !week) {
      return res.status(400).json({ error: "Missing grade or week." });
    }

    const subjects = ["bio", "math", "chem", "phys"];
    const breakdown = {};

    for (const subject of subjects) {
      breakdown[subject] = await quizAttemptsCollection.countDocuments({ grade, subject, week });
    }

    res.json({ success: true, breakdown });
  } catch (err) {
    console.error("Error calculating subject breakdown:", err);
    res.status(500).json({ error: "Server error." });
  }
});
// API endpoint: check if a student already has an attempt for this grade/subject/week
app.get("/api/quiz-attempts/single", async (req, res) => {
  try {
    const { telegramId, grade, subject, week } = req.query;

    if (!telegramId || !grade || !subject || !week) {
      return res.status(400).json({ error: "Missing required parameters." });
    }

    const attempt = await quizAttemptsCollection.findOne({ telegramId, grade, subject, week });

    res.json({ success: true, attempt: attempt || null });
  } catch (err) {
    console.error("Error fetching single attempt:", err);
    res.status(500).json({ error: "Server error." });
  }
});

app.post("/api/quiz-attempts", async (req, res) => {
  try {
    const { telegramId, grade, subject, week, score, totalQuestions, answers } = req.body;
    if (!telegramId || !grade || !subject || !week) {
      return res.status(400).json({ error: "Missing required attempt data." });
    }
    await quizAttemptsCollection.insertOne({
      telegramId, grade, subject, week, score, totalQuestions, answers,
      completedAt: new Date(),
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Error saving quiz attempt:", err);
    res.status(500).json({ error: "Server error while saving quiz attempt." });
  }
});

app.get("/api/quiz-attempts/completed", async (req, res) => {
  try {
    const { telegramId, grade } = req.query;

    if (!telegramId || !grade) {
      return res.status(400).json({ error: "Missing telegramId or grade." });
    }

    const subjects = ["bio", "math", "chem", "phys"];
    const completedSubjects = [];

    for (const subject of subjects) {
      // Find this subject's current live week
      const currentWeekRecord = await currentWeekCollection.findOne({ grade, subject });
      const currentWeek = currentWeekRecord ? currentWeekRecord.week : "1";

      // Only count it as completed if the attempt matches THIS specific week
      const attempt = await quizAttemptsCollection.findOne({ telegramId, grade, subject, week: currentWeek });
      if (attempt) {
        completedSubjects.push(subject);
      }
    }

    res.json({ success: true, completedSubjects });
  } catch (err) {
    console.error("Error fetching completed subjects:", err);
    res.status(500).json({ error: "Server error while fetching completed subjects." });
  }
});

app.post("/api/current-week", async (req, res) => {
  try {
    const { grade, subject, week } = req.body;
    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }
    await currentWeekCollection.updateOne(
      { grade, subject },
      { $set: { grade, subject, week, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) {
    console.error("Error setting current week:", err);
    res.status(500).json({ error: "Server error while setting current week." });
  }
});

app.get("/api/current-week", async (req, res) => {
  try {
    const { grade, subject } = req.query;
    if (!grade || !subject) {
      return res.status(400).json({ error: "Missing grade or subject." });
    }
    const record = await currentWeekCollection.findOne({ grade, subject });
    const week = record ? record.week : "1";
    res.json({ success: true, week });
  } catch (err) {
    console.error("Error fetching current week:", err);
    res.status(500).json({ error: "Server error while fetching current week." });
  }
});

app.get("/api/current-week-check", async (req, res) => {
  try {
    const { grade, subject, week } = req.query;
    if (!grade || !subject || !week) {
      return res.status(400).json({ error: "Missing grade, subject, or week." });
    }
    const count = await questionsCollection.countDocuments({ grade, subject, week });
    res.json({ success: true, count });
  } catch (err) {
    console.error("Error checking question count:", err);
    res.status(500).json({ error: "Server error while checking question count." });
  }
});

app.put("/api/questions/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { questionText, choices, explanation } = req.body;
    if (!questionText || !choices || choices.length === 0) {
      return res.status(400).json({ error: "Question text and choices are required." });
    }
    const correctCount = choices.filter(c => c.isCorrect).length;
    if (correctCount !== 1) {
      return res.status(400).json({ error: "Exactly one choice must be marked correct." });
    }
    const update = { questionText, choices };
    if (explanation !== undefined) {
      update.explanation = String(explanation).trim() || null;
    }

    await questionsCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: update }
    );
    res.json({ success: true });
  } catch (err) {
    console.error("Error updating question:", err);
    res.status(500).json({ error: "Server error while updating question." });
  }
});

app.delete("/api/questions/:id", async (req, res) => {
  try {
    const { id } = req.params;
    await questionsCollection.deleteOne({ _id: new ObjectId(id) });
    res.json({ success: true });
  } catch (err) {
    console.error("Error deleting question:", err);
    res.status(500).json({ error: "Server error while deleting question." });
  }
});
// Records a finished attempt of a quiz opened from the channel button
app.post("/api/channel-quiz/attempt", async (req, res) => {
  try {
    const { telegramId, name, username, grade, subject, unit, score, totalQuestions } = req.body;

    if (!telegramId || !grade || !subject || !unit || score === undefined || !totalQuestions) {
      return res.status(400).json({ error: "Missing required data." });
    }

    await channelQuizAttemptsCollection.insertOne({
      telegramId: String(telegramId),
      name: name || "Student",
      username: username || null,
      grade: String(grade),
      subject,
      unit: String(unit),
      score: Number(score),
      totalQuestions: Number(totalQuestions),
      completedAt: new Date(),
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Error saving channel quiz attempt:", err);
    res.status(500).json({ error: "Server error." });
  }
});
// Checks that a Telegram Mini App really opened for a real Telegram user
function getTelegramUserFromInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(process.env.BOT_TOKEN).digest();
  const computed = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  if (computed !== hash) return null;

  try {
    return JSON.parse(params.get("user"));
  } catch (e) {
    return null;
  }
}

// Admin-only: everyone who took a channel quiz, ranked by best score
app.get("/api/channel-quiz/participants", async (req, res) => {
  try {
    const user = getTelegramUserFromInitData(req.headers["x-telegram-init-data"]);
    const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map((id) => Number(id.trim()));
    if (!user || !adminIds.includes(Number(user.id))) {
      return res.status(403).json({ error: "Admins only." });
    }

    const { grade, subject, unit } = req.query;
    if (!grade || !subject || !unit) {
      return res.status(400).json({ error: "Missing grade, subject, or unit." });
    }

    const rows = await channelQuizAttemptsCollection
      .aggregate([
        { $match: { grade, subject, unit } },
        { $sort: { completedAt: 1 } },
        {
          $group: {
            _id: "$telegramId",
            name: { $last: "$name" },
            username: { $last: "$username" },
            bestScore: { $max: "$score" },
            totalQuestions: { $last: "$totalQuestions" },
            attempts: { $sum: 1 },
            lastAttempt: { $last: "$completedAt" },
          },
        },
        { $sort: { bestScore: -1, lastAttempt: 1 } },
      ])
      .toArray();

    const participants = rows.map((r) => ({
      name: r.name,
      username: /^[A-Za-z0-9_]{3,32}$/.test(r.username || "") ? r.username : null,
      bestScore: r.bestScore,
      totalQuestions: r.totalQuestions,
      attempts: r.attempts,
      lastAttempt: r.lastAttempt,
    }));

    res.json({ success: true, participants });
  } catch (err) {
    console.error("Error fetching participants:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Deletes ALL saved questions for one grade/subject/unit/week
app.post("/api/questions/delete-all", async (req, res) => {
  try {
    const { grade, subject, unit } = req.body;
    if (!grade || !subject || !unit) {
      return res.status(400).json({ error: "Missing grade, subject, or unit." });
    }

    // Questions of an exam that has not closed yet are protected
    const result = await questionsCollection.deleteMany({ grade, subject, unit, hidden: { $ne: true } });
    res.json({ success: true, deletedCount: result.deletedCount });
  } catch (err) {
    console.error("Error deleting all questions:", err);
    res.status(500).json({ error: "Server error while deleting questions." });
  }
});

// ===================== TELEGRAM BOT =====================
// ===================== TIMED EXAMS: STUDENT SIDE =====================

// Reads the Telegram user from the Mini App's signed data (rejects data older than a day)
function getExamUser(req) {
  const initData = req.headers["x-telegram-init-data"];
  const user = getTelegramUserFromInitData(initData);
  if (!user) return null;
  const authDate = Number(new URLSearchParams(initData).get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  return user;
}

// true = member, false = not a member, null = could not check
async function checkChannelMember(userId) {
  try {
    const member = await bot.api.getChatMember(process.env.EXAM_CHANNEL_ID || process.env.CHANNEL_ID, userId);
    return (
      ["creator", "administrator", "member"].includes(member.status) ||
      (member.status === "restricted" && member.is_member === true)
    );
  } catch (err) {
    if (/user not found|PARTICIPANT_ID_INVALID|USER_ID_INVALID/i.test(err.message)) return false;
    console.error("Channel membership check failed:", err.message);
    return null;
  }
}

// The exam's questions in the exact order this student received them
async function getSessionQuestions(session) {
  const docs = await questionsCollection.find({ _id: { $in: session.questionIds } }).toArray();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  return session.questionIds.map((id) => byId.get(String(id))).filter(Boolean);
}

// Grades an attempt on the server and locks it
async function finalizeSession(session) {
  const questions = await getSessionQuestions(session);
  let score = 0;
  questions.forEach((q, i) => {
    if (q.choices[session.answers[i]]?.isCorrect === true) score++;
  });
  const endedAt = new Date(Math.min(Date.now(), new Date(session.deadline).getTime()));
  await examSessionsCollection.updateOne(
    { _id: session._id, status: "in_progress" },
    {
      $set: {
        status: "submitted",
        submittedAt: endedAt,
        score,
        totalQuestions: questions.length,
        timeTakenSec: Math.round((endedAt - new Date(session.startedAt)) / 1000),
      },
    }
  );
}

async function finalizeOpenSessions(exam) {
  const open = await examSessionsCollection
    .find({ examId: String(exam._id), status: "in_progress" })
    .toArray();
  for (const session of open) await finalizeSession(session);
}

// What a student sees after finishing. Correct answers appear only once the exam is closed.
async function buildExamResult(session, exam) {
  const questions = await getSessionQuestions(session);
  const revealed = exam.status === "closed";
  return {
    state: "submitted",
        grade: exam.grade,
    subject: exam.subject,
    unit: exam.unit,
    title: exam.title,
    score: session.score,
    totalQuestions: session.totalQuestions,
    timeTakenSec: session.timeTakenSec,
    revealed,
    questions: questions.map((q, i) => {
      const yourChoice = session.answers[i];
      const item = {
        questionText: q.questionText,
        imageUrl: q.imageUrl || null,
        choices: q.choices.map((c) => ({ text: c.text })),
        yourChoice: yourChoice === null || yourChoice === undefined ? null : yourChoice,
        wasCorrect: q.choices[yourChoice]?.isCorrect === true,
      };
      if (revealed) {
        item.correctIndex = q.choices.findIndex((c) => c.isCorrect);
        item.explanation = q.explanation || null;
      }
      return item;
    }),
  };
}

// Opens an exam page: checks the student, then returns the intro, the running exam, or the result
app.post("/api/exam/session", async (req, res) => {
  try {
    await closeExpiredExams();

    const user = getExamUser(req);
    if (!user) {
      return res.status(403).json({ error: "Please open this exam from Telegram.", reason: "no_telegram" });
    }

    const code = String(req.body.code || "").trim();
    const exam = await examsCollection.findOne({ code });
    if (!exam) return res.status(404).json({ error: "This exam link is not valid." });

    const isMember = await checkChannelMember(user.id);
    if (isMember === null) {
      return res.status(503).json({ error: "Could not check your channel membership right now. Please try again in a minute." });
    }
    if (!isMember) {
      return res.status(403).json({
        error: "This exam is only for members of our channel. Join the channel, then open the link again.",
        reason: "not_member",
        joinLink: process.env.EXAM_CHANNEL_INVITE_LINK || process.env.CHANNEL_INVITE_LINK || null,
      });
    }

    const examId = String(exam._id);
    const telegramId = String(user.id);
    let session = await examSessionsCollection.findOne({ examId, telegramId });

    if (exam.status === "draft") {
      return res.status(409).json({ error: "This exam has not opened yet.", reason: "not_open" });
    }

    if (session && session.status === "submitted") {
      return res.json(await buildExamResult(session, exam));
    }

    if (exam.status === "closed") {
      return res.json({ state: "closed", title: exam.title, grade: exam.grade, subject: exam.subject, unit: exam.unit });
    }

    // From here on the exam is open
    const now = new Date();

    if (session && now >= new Date(session.deadline)) {
      await finalizeSession(session);
      session = await examSessionsCollection.findOne({ _id: session._id });
      return res.json(await buildExamResult(session, exam));
    }

    if (!session) {
      const docs = await questionsCollection.find({ examId }).sort({ createdAt: 1, _id: 1 }).toArray();
      if (docs.length === 0) return res.status(409).json({ error: "This exam has no questions." });

      const fullMs = docs.length * 2 * 60 * 1000;
      const windowLeftMs = new Date(exam.closesAt) - now;
      if (windowLeftMs < 60 * 1000) {
        return res.status(409).json({ error: "The exam is about to close, so it is too late to start.", reason: "too_late" });
      }
      const allowedMs = Math.min(fullMs, windowLeftMs);
      const cappedByWindow = fullMs > windowLeftMs;

      if (req.body.start !== true) {
        // Intro screen: the clock has not started
        return res.json({
          state: "ready",
          title: exam.title,
          totalQuestions: docs.length,
          secondsAllowed: Math.round(allowedMs / 1000),
          cappedByWindow,
        });
      }

      session = {
        examId,
        examCode: exam.code,
        telegramId,
        name: user.first_name || "Student",
        username: user.username || null,
        questionIds: docs.map((d) => d._id),
        answers: docs.map(() => null),
        startedAt: now,
        deadline: new Date(now.getTime() + allowedMs),
        cappedByWindow,
        status: "in_progress",
      };
      try {
        const inserted = await examSessionsCollection.insertOne(session);
        session._id = inserted.insertedId;
      } catch (e) {
        if (e.code !== 11000) throw e;
        session = await examSessionsCollection.findOne({ examId, telegramId });
      }
    }

    const questions = await getSessionQuestions(session);
    res.json({
      state: "in_progress",
      title: exam.title,
      totalQuestions: questions.length,
      secondsLeft: Math.max(0, Math.round((new Date(session.deadline) - Date.now()) / 1000)),
      cappedByWindow: session.cappedByWindow === true,
      savedAnswers: session.answers,
      questions: questions.map((q) => ({
        questionText: q.questionText,
        imageUrl: q.imageUrl || null,
        choices: q.choices.map((c) => ({ text: c.text })),
      })),
    });
  } catch (err) {
    console.error("Error in /api/exam/session:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Saves one answer as the student taps it
app.post("/api/exam/answer", async (req, res) => {
  try {
    const user = getExamUser(req);
    if (!user) return res.status(403).json({ error: "Please open this exam from Telegram." });

    const { code, index, choice } = req.body;
    const exam = await examsCollection.findOne({ code: String(code || "") });
    if (!exam) return res.status(404).json({ error: "Exam not found." });

    const session = await examSessionsCollection.findOne({
      examId: String(exam._id),
      telegramId: String(user.id),
    });
    if (!session || session.status !== "in_progress") {
      return res.status(409).json({ error: "This exam is not in progress for you.", reason: "not_in_progress" });
    }
    if (new Date() >= new Date(session.deadline)) {
      return res.status(409).json({ error: "Time is up.", reason: "time_up" });
    }
    if (
      !Number.isInteger(index) || index < 0 || index >= session.answers.length ||
      !Number.isInteger(choice) || choice < 0
    ) {
      return res.status(400).json({ error: "Invalid answer." });
    }

    await examSessionsCollection.updateOne({ _id: session._id }, { $set: { [`answers.${index}`]: choice } });
    res.json({ success: true });
  } catch (err) {
    console.error("Error in /api/exam/answer:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Finishes the exam (also used when the time runs out) and returns the result
app.post("/api/exam/submit", async (req, res) => {
  try {
    await closeExpiredExams();

    const user = getExamUser(req);
    if (!user) return res.status(403).json({ error: "Please open this exam from Telegram." });

    const exam = await examsCollection.findOne({ code: String(req.body.code || "") });
    if (!exam) return res.status(404).json({ error: "Exam not found." });

    const session = await examSessionsCollection.findOne({
      examId: String(exam._id),
      telegramId: String(user.id),
    });
    if (!session) return res.status(404).json({ error: "You have not started this exam." });

    if (session.status === "in_progress") await finalizeSession(session);
    const done = await examSessionsCollection.findOne({ _id: session._id });
    res.json(await buildExamResult(done, exam));
  } catch (err) {
    console.error("Error in /api/exam/submit:", err);
    res.status(500).json({ error: "Server error." });
  }
});
// ===== Admin: exam results =====
function getAdminUser(req) {
  const user = getExamUser(req);
  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map((id) => Number(id.trim()));
  return user && adminIds.includes(Number(user.id)) ? user : null;
}

// The list of exams for the dropdown
app.get("/api/admin/exams", async (req, res) => {
  try {
    if (!getAdminUser(req)) return res.status(403).json({ error: "Admins only." });
    await closeExpiredExams();

    const exams = await examsCollection.find({}).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({
      success: true,
      exams: exams.map((e) => ({
        code: e.code,
        title: e.title,
        grade: e.grade,
        subject: e.subject,
        unit: e.unit,
        status: e.status,
      })),
    });
  } catch (err) {
    console.error("Error listing exams:", err);
    res.status(500).json({ error: "Server error." });
  }
});

// Every student who started one exam, ranked
app.get("/api/admin/exam-results", async (req, res) => {
  try {
    if (!getAdminUser(req)) return res.status(403).json({ error: "Admins only." });
    await closeExpiredExams();

    const exam = await examsCollection.findOne({ code: String(req.query.code || "") });
    if (!exam) return res.status(404).json({ error: "Exam not found." });

    const sessions = await examSessionsCollection.find({ examId: String(exam._id) }).toArray();

    const finished = sessions
      .filter((s) => s.status === "submitted")
      .sort((a, b) => b.score - a.score || a.timeTakenSec - b.timeTakenSec);
    const running = sessions.filter((s) => s.status !== "submitted");

    const rows = [...finished, ...running].map((s) => ({
      name: s.name,
      username: /^[A-Za-z0-9_]{3,32}$/.test(s.username || "") ? s.username : null,
      status: s.status,
      score: s.status === "submitted" ? s.score : null,
      totalQuestions: s.totalQuestions || s.questionIds.length,
      timeTakenSec: s.timeTakenSec ?? null,
    }));

    const averagePercent = finished.length
      ? Math.round((finished.reduce((sum, s) => sum + s.score / s.totalQuestions, 0) / finished.length) * 100)
      : null;

    res.json({
      success: true,
      exam: { title: exam.title, status: exam.status },
      rows,
      finishedCount: finished.length,
      averagePercent,
    });
  } catch (err) {
    console.error("Error loading exam results:", err);
    res.status(500).json({ error: "Server error." });
  }
});
const bot = new Bot(process.env.BOT_TOKEN);
const subjectNames = { bio: "Biology", math: "Math", chem: "Chemistry", phys: "Physics" };
const quizCodePattern = /^g(\d+)(bio|math|chem|phys)_u(\d+)$/;
// Link used by the channel button: opens the Mini App directly if it is registered, otherwise the bot chat
function channelQuizLink(ctx, code) {
  const shortName = process.env.MINI_APP_SHORT_NAME;
  return shortName
    ? `https://t.me/${ctx.me.username}/${shortName}?startapp=${code}`
    : `https://t.me/${ctx.me.username}?start=${code}`;
}
// Ignore channels, groups and channel direct-message chats; the bot only answers one-to-one chats
bot.use(async (ctx, next) => {
  if (ctx.chat && ctx.chat.type !== "private") return;
  await next();
});
const GRADES = [9, 10, 11, 12];

function mainKeyboard() {
  return new Keyboard()
    .text("Grade 9").text("Grade 10")
    .row()
    .text("Grade 11").text("Grade 12")
    .row()
    .text("🎓 Model Exams")
    .resized();
}

function gradeInlineKeyboard() {
  return new InlineKeyboard()
    .text("Grade 9", "g:9").text("Grade 10", "g:10")
    .row()
    .text("Grade 11", "g:11").text("Grade 12", "g:12");
}

// Welcome message (sets the bottom menu), then the grade buttons
async function showLandingMenu(ctx) {
  const name = ctx.from && ctx.from.first_name ? `, ${ctx.from.first_name}` : "";
  await ctx.reply(`Welcome to Qubee Tutorial Quiz${name}! 👋`, { reply_markup: mainKeyboard() });
  await ctx.reply("Choose your grade to start 👇", { reply_markup: gradeInlineKeyboard() });
}

bot.command("start", async (ctx) => {
  const telegramId = ctx.from.id;
  const name = ctx.from.first_name;
  const baseUrl = process.env.BASE_URL || "http://localhost:3000";

  const existingStudent = await studentsCollection.findOne({ telegramId });

  if (!existingStudent) {
    await studentsCollection.updateOne(
      { telegramId },
      { $set: { telegramId, name } },
      { upsert: true }
    );
    console.log(`Saved student: ${name}, ID: ${telegramId}`);
  }

  // Opened from a channel button, e.g. /start g9bio_u1
  const quizMatch = quizCodePattern.exec((ctx.match || "").trim());
  if (quizMatch) {
    const [, grade, subject, unit] = quizMatch;
    await ctx.reply(
      `📘 Grade ${grade} ${subjectNames[subject]} — Unit ${unit} Quiz\n\nTap below to start:`,
      {
        reply_markup: {
          inline_keyboard: [[
            {
              text: "📝 Start Quiz",
              web_app: { url: `${baseUrl}/archive-view.html?grade=${grade}&subject=${subject}&unit=${unit}&track=1` },
            },
          ]],
        },
      }
    );
    if (!existingStudent) await showLandingMenu(ctx);
    return;
  }

  await showLandingMenu(ctx);
});

// ===== Pick a quiz in the chat: grade, subject, unit =====
async function sendSubjects(ctx, grade) {
  await ctx.reply(`📘 Grade ${grade}\nChoose a subject 👇`, {
    reply_markup: new InlineKeyboard()
      .text("🧬 Biology", `s:${grade}:bio`).text("➗ Math", `s:${grade}:math`)
      .row()
      .text("⚗️ Chemistry", `s:${grade}:chem`).text("⚛️ Physics", `s:${grade}:phys`),
  });
}

// Grade buttons in the bottom menu
for (const g of GRADES) {
  bot.hears(`Grade ${g}`, (ctx) => sendSubjects(ctx, g));
}

// Grade buttons in the chat
bot.callbackQuery(/^g:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendSubjects(ctx, ctx.match[1]);
});

// Subject button: the unit buttons arrive as a reply under the subject message
bot.callbackQuery(/^s:(\d+):(bio|math|chem|phys)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const grade = ctx.match[1];
  const subject = ctx.match[2];
  const baseUrl = process.env.BASE_URL || "http://localhost:3000";
  const replyTo = { message_id: ctx.callbackQuery.message.message_id };

  const units = (await questionsCollection.distinct("unit", { grade, subject, hidden: { $ne: true } }))
    .filter((u) => /^\d+$/.test(u))
    .sort((a, b) => Number(a) - Number(b));

  if (units.length === 0) {
    return ctx.reply(`No quizzes for Grade ${grade} ${subjectNames[subject]} yet. Please check again soon.`, {
      reply_parameters: replyTo,
    });
  }

  const keyboard = new InlineKeyboard();
  units.forEach((u, i) => {
    keyboard.webApp(`Unit ${u}`, `${baseUrl}/archive-view.html?grade=${grade}&subject=${subject}&unit=${u}&track=1`);
    if ((i + 1) % 3 === 0) keyboard.row();
  });

  await ctx.reply(`📖 Grade ${grade} ${subjectNames[subject]}\nChoose a unit 👇`, {
    reply_markup: keyboard,
    reply_parameters: replyTo,
  });
});

bot.hears("🎓 Model Exams", async (ctx) => {
  await ctx.reply("No model exam yet.");
});
bot.command("admin", async (ctx) => {
  const telegramId = ctx.from.id;
  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim()));

  if (!adminIds.includes(telegramId)) {
    return; // silently ignore — don't reveal that an admin command exists
  }

  const baseUrl = process.env.BASE_URL || "http://localhost:3000";

  await ctx.reply("Admin tools:", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🛠 Admin Dashboard", web_app: { url: `${baseUrl}/admin.html` } }],
        [{ text: "📊 Analytics Dashboard", web_app: { url: `${baseUrl}/analytics.html` } }],
      ],
    },
  });
});
bot.command("postquiz", async (ctx) => {
  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim()));
  if (!adminIds.includes(ctx.from.id)) return;

  const code = (ctx.match || "").trim();
  const parsed = quizCodePattern.exec(code);
  if (!parsed) {
    return ctx.reply("Usage: /postquiz g9bio_u1");
  }
  if (!process.env.CHANNEL_ID) {
    return ctx.reply("CHANNEL_ID is not set on the server.");
  }

  const [, grade, subject, unit] = parsed;
  try {
    await ctx.api.sendMessage(
      process.env.CHANNEL_ID,
      `📘 Grade ${grade} ${subjectNames[subject]} — Unit ${unit} Quiz\n\nTest yourself now 👇`,
      {
        reply_markup: {
          inline_keyboard: [[{ text: "📝 Qormaata Jalqabi", url: channelQuizLink(ctx, code) }]],
        },
      }
    );
    await ctx.reply("Posted to the channel ✅");
  } catch (err) {
    console.error("postquiz failed:", err.message);
    await ctx.reply("Couldn't post to the channel. Check that the bot is a channel admin with permission to post, and that CHANNEL_ID is correct.");
  }
});
// ===== Exam poster: a photo whose caption starts with /postexam CODE =====
function examLink(ctx, code) {
  return `https://t.me/${ctx.me.username}/${process.env.MINI_APP_SHORT_NAME}?startapp=exam_${code}`;
}

bot.command("postexam", async (ctx) => {
  if (!isAdmin(ctx)) return;
  await ctx.reply("To post an exam, send your poster as a photo with a caption that starts with:\n/postexam CODE");
});

bot.on("message:photo", async (ctx, next) => {
  const raw = (ctx.message.caption || "").trim();
  const match = /^\/postexam(?:@\w+)?\s+([a-zA-Z0-9]+)\s*([\s\S]*)$/.exec(raw);
  if (!match) return next(); // not an exam post, so the quiz poster handler below can look at it

  if (!isAdmin(ctx)) return;

  if (!process.env.EXAM_CHANNEL_ID) {
    return ctx.reply("EXAM_CHANNEL_ID is not set on the server.");
  }
  if (!process.env.MINI_APP_SHORT_NAME) {
    return ctx.reply("MINI_APP_SHORT_NAME is not set on the server.");
  }

  const exam = await examsCollection.findOne({ code: match[1].toLowerCase() });
  if (!exam) return ctx.reply("No exam found with that code.");

  const caption = match[2].trim() || `📝 ${exam.title}\n\nTap Start Exam below when the exam opens 👇`;
  const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;

  try {
    await ctx.api.sendPhoto(process.env.EXAM_CHANNEL_ID, photo, {
      caption,
      protect_content: true,
      reply_markup: {
        inline_keyboard: [[{ text: "📝 Start Exam", url: examLink(ctx, exam.code) }]],
      },
    });
    await ctx.reply("Posted to the exam channel ✅");
  } catch (err) {
    console.error("postexam failed:", err.message);
    await ctx.reply("Couldn't post to the exam channel. Check that the bot is an admin of that channel with permission to post, and that EXAM_CHANNEL_ID is correct.");
  }
});
// Admin sends a poster photo to the bot with a caption like:
//   /postquiz g9bio_u1
//   (your caption text on the next lines)
bot.on("message:photo", async (ctx) => {
  const rawCaption = (ctx.message.caption || "").trim();
  const match = /^\/postquiz(?:@\w+)?\s+(\S+)\s*([\s\S]*)$/.exec(rawCaption);
  if (!match) return; // not a postquiz photo, ignore it

  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(id => Number(id.trim()));
  if (!adminIds.includes(ctx.from.id)) return;

  const code = match[1];
  const captionText = match[2].trim();

  const parsed = quizCodePattern.exec(code);
  if (!parsed) {
    return ctx.reply("Caption must start like this: /postquiz g9bio_u1");
  }
  if (!process.env.CHANNEL_ID) {
    return ctx.reply("CHANNEL_ID is not set on the server.");
  }

  const [, grade, subject, unit] = parsed;
  const finalCaption =
    captionText || `📘 Grade ${grade} ${subjectNames[subject]} — Unit ${unit} Quiz\n\nTest yourself now 👇`;

  // Telegram gives several sizes of the same photo; the last one is the largest
  const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;

  try {
    await ctx.api.sendPhoto(process.env.CHANNEL_ID, photo, {
      caption: finalCaption,
      reply_markup: {
        inline_keyboard: [[{ text: "📝 Start Quiz", url: channelQuizLink(ctx, code) }]],
      },
    });
    await ctx.reply("Posted to the channel ✅");
  } catch (err) {
    console.error("postquiz photo failed:", err.message);
    await ctx.reply("Couldn't post to the channel. Check that the bot is a channel admin with permission to post, and that CHANNEL_ID is correct.");
  }
});
// ===== Timed exams: admin controls =====
const MAX_EXAM_MINUTES = 120;

function isAdmin(ctx) {
  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map((id) => Number(id.trim()));
  return adminIds.includes(ctx.from.id);
}

function eatTime(date) {
  return new Date(date).toLocaleTimeString("en-GB", {
    timeZone: "Africa/Addis_Ababa",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Understands 1:30, 2h, 1.5h, 45m and 90 (minutes)
function parseDuration(text) {
  const t = String(text || "").trim().toLowerCase();
  let m;
  if ((m = /^(\d+):(\d{1,2})$/.exec(t))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = /^(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?$/.exec(t))) return Math.round(Number(m[1]) * 60);
  if ((m = /^(\d+)\s*m(?:in(?:ute)?s?)?$/.exec(t))) return Number(m[1]);
  if ((m = /^(\d+)$/.exec(t))) return Number(m[1]);
  return null;
}

async function openExam(code, minutes) {
  const exam = await examsCollection.findOne({ code });
  if (!exam) return { ok: false, message: "No exam found with that code." };
  if (exam.status === "open") {
    return { ok: false, message: `This exam is already open until ${eatTime(exam.closesAt)} (Ethiopian time).` };
  }
  if (exam.status === "closed") return { ok: false, message: "This exam is already closed." };
  if (!minutes || minutes < 1 || minutes > MAX_EXAM_MINUTES) {
    return { ok: false, message: "The length must be between 1 minute and 2 hours." };
  }

  const now = new Date();
  const closesAt = new Date(now.getTime() + minutes * 60 * 1000);
  await examsCollection.updateOne(
    { _id: exam._id },
    { $set: { status: "open", openedAt: now, closesAt, durationMinutes: minutes } }
  );
  return {
    ok: true,
    message: `✅ "${exam.title}" is open for ${minutes} min, until ${eatTime(closesAt)} (Ethiopian time).`,
  };
}

// Closing an exam adds its questions to the unit
async function closeExam(exam) {
  const now = new Date();
  await examsCollection.updateOne(
    { _id: exam._id },
    { $set: { status: "closed", closedAt: now, closesAt: now } }
  );
  await questionsCollection.updateMany({ examId: String(exam._id) }, { $set: { hidden: false } });
  await finalizeOpenSessions(exam);
}

async function closeExpiredExams() {
  try {
    const expired = await examsCollection
      .find({ status: "open", closesAt: { $lte: new Date() } })
      .toArray();
    for (const exam of expired) await closeExam(exam);
  } catch (err) {
    console.error("closeExpiredExams failed:", err.message);
  }
}

bot.command("exams", async (ctx) => {
  if (!isAdmin(ctx)) return;

  const exams = await examsCollection
    .find({ status: { $in: ["draft", "open"] } })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();

  if (exams.length === 0) {
    return ctx.reply("No exams waiting. Save questions with the exam box ticked in the admin dashboard first.");
  }

  for (const exam of exams) {
    const info = `📝 ${exam.title}\nGrade ${exam.grade} ${subjectNames[exam.subject]} — Unit ${exam.unit}\nCode: ${exam.code}`;
    if (exam.status === "open") {
      await ctx.reply(`${info}\n🟢 Open until ${eatTime(exam.closesAt)} (Ethiopian time)`, {
        reply_markup: { inline_keyboard: [[{ text: "⏹ Close now", callback_data: `exam_close:${exam.code}` }]] },
      });
    } else {
      await ctx.reply(`${info}\n⚪ Not opened yet`, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "▶️ Open 2 hours", callback_data: `exam_open:${exam.code}:120` },
              { text: "▶️ Open 1.5 hours", callback_data: `exam_open:${exam.code}:90` },
            ],
            [{ text: "▶️ Open 1 hour", callback_data: `exam_open:${exam.code}:60` }],
          ],
        },
      });
    }
  }
  await ctx.reply("For another length, type: /openexam CODE 1:30");
});

bot.command("openexam", async (ctx) => {
  if (!isAdmin(ctx)) return;
  const [code, durationText] = (ctx.match || "").trim().split(/\s+/);
  const minutes = parseDuration(durationText);
  if (!code || !minutes) {
    return ctx.reply("Usage: /openexam CODE 2h\nOther examples: /openexam CODE 1:30 or /openexam CODE 45m");
  }
  const result = await openExam(code, minutes);
  await ctx.reply(result.message);
});

bot.callbackQuery(/^exam_open:(\w+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isAdmin(ctx)) return;
  const result = await openExam(ctx.match[1], Number(ctx.match[2]));
  await ctx.reply(result.message);
});

bot.callbackQuery(/^exam_close:(\w+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isAdmin(ctx)) return;
  const exam = await examsCollection.findOne({ code: ctx.match[1] });
  if (!exam || exam.status !== "open") return ctx.reply("That exam is not open.");
  await closeExam(exam);
  await ctx.reply(`⏹ "${exam.title}" is closed. Its questions have been added to the unit.`);
});
// Catch-all: responds to any other text message that isn't a recognized command/button
bot.on("message:text", async (ctx) => {
    await showLandingMenu(ctx);
});

// ===================== START EVERYTHING =====================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Admin dashboard running at http://localhost:${PORT}/admin.html`);
});

connectDB()
  .then(() => {
    console.log("MongoDB connected successfully");
        setInterval(closeExpiredExams, 30 * 1000);
    bot.start();
    console.log("Bot is running...");
  })
  .catch((err) => {
    console.error("MongoDB connection failed:", err.message);
  });