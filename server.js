"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const root = __dirname;
const port = Number(process.env.PORT || 3000);
const accessCode = process.env.STUDYNEST_ACCESS_CODE || "0489";
const sessionLifetime = 12 * 60 * 60 * 1000;
const requestLimit = 50 * 1024 * 1024;
const failedAttempts = new Map();
const sessions = new Map();
const vaultId = "shared";
const database = new DatabaseSync(path.join(root, "studynest.sqlite"));

database.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS notes (
    vault_id TEXT NOT NULL,
    id TEXT NOT NULL,
    subject TEXT NOT NULL,
    topic TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    category TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (vault_id, id)
  );
  CREATE INDEX IF NOT EXISTS notes_vault_updated ON notes (vault_id, updated_at DESC);
`);

const selectNotes = database.prepare(`
  SELECT id, subject, topic, question, answer, category, updated_at
  FROM notes WHERE vault_id = ? ORDER BY updated_at DESC
`);
const upsertNote = database.prepare(`
  INSERT INTO notes (vault_id, id, subject, topic, question, answer, category, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(vault_id, id) DO UPDATE SET
    subject = excluded.subject,
    topic = excluded.topic,
    question = excluded.question,
    answer = excluded.answer,
    category = excluded.category,
    updated_at = excluded.updated_at
`);
const importNote = database.prepare(`
  INSERT OR IGNORE INTO notes (vault_id, id, subject, topic, question, answer, category, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const deleteNote = database.prepare("DELETE FROM notes WHERE vault_id = ? AND id = ?");

const subjects = new Set(["Mathematics", "IIT", "C Programming", "Digital Logic", "Physics"]);
const categories = new Set(["Question 1", "Question 2", "Important", "Very Important", "Frequently Asked", "General", "Short Notes"]);

function sendJson(response, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  response.end(body);
}

function fail(status, message) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > requestLimit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(fail(413, "Request is too large."));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(fail(400, "Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function normalizeNote(value, preserveUpdatedAt = false) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 128) return null;
  if (!subjects.has(value.subject) || !categories.has(value.category)) return null;
  if (typeof value.topic !== "string" || value.topic.length > 300) return null;
  if (typeof value.question !== "string" || !value.question.trim() || value.question.length > 10000) return null;
  if (typeof value.answer !== "string" || !value.answer.trim() || value.answer.length > 200000) return null;
  const date = preserveUpdatedAt && typeof value.updated_at === "string" && !Number.isNaN(Date.parse(value.updated_at))
    ? new Date(value.updated_at)
    : new Date();
  return {
    id: value.id,
    subject: value.subject,
    topic: value.topic,
    question: value.question,
    answer: value.answer,
    category: value.category,
    updated_at: date.toISOString()
  };
}

function codeIsCorrect(candidate) {
  if (typeof candidate !== "string") return false;
  const actual = Buffer.from(candidate, "utf8");
  const expected = Buffer.from(accessCode, "utf8");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function attemptState(address) {
  const now = Date.now();
  let state = failedAttempts.get(address);
  if (!state || now >= state.windowEndsAt) {
    state = { attempts: 0, windowEndsAt: now + 15 * 60 * 1000, blockedUntil: 0 };
    failedAttempts.set(address, state);
  }
  return state;
}

function authenticate(request, response) {
  const header = request.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(token);
    sendJson(response, 401, { error: "Your session expired. Enter the shared code again." });
    return null;
  }
  session.token = token;
  return session;
}

function persistNote(note, statement = upsertNote) {
  statement.run(vaultId, note.id, note.subject, note.topic, note.question, note.answer, note.category, note.updated_at);
}

async function handleApi(request, response, url) {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600"
    });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/unlock") {
    const address = request.socket.remoteAddress || "unknown";
    const attempt = attemptState(address);
    if (attempt.blockedUntil > Date.now()) {
      const seconds = Math.ceil((attempt.blockedUntil - Date.now()) / 1000);
      sendJson(response, 429, { error: "Too many incorrect codes. Try again later." }, { "Retry-After": String(seconds) });
      return;
    }

    const body = await readJson(request);
    if (!codeIsCorrect(body && body.code)) {
      attempt.attempts++;
      if (attempt.attempts >= 5) attempt.blockedUntil = Date.now() + 15 * 60 * 1000;
      sendJson(response, 401, { error: "That code is not correct. Try again." });
      return;
    }

    failedAttempts.delete(address);
    const token = crypto.randomBytes(32).toString("base64url");
    sessions.set(token, { expiresAt: Date.now() + sessionLifetime });
    sendJson(response, 200, { token, expiresAt: Date.now() + sessionLifetime });
    return;
  }

  const session = authenticate(request, response);
  if (!session) return;

  if (request.method === "POST" && url.pathname === "/api/lock") {
    sessions.delete(session.token);
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/notes") {
    sendJson(response, 200, { notes: selectNotes.all(vaultId) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/notes") {
    const body = await readJson(request);
    const note = normalizeNote(body && body.note);
    if (!note) {
      sendJson(response, 400, { error: "Check the note fields and try again." });
      return;
    }
    persistNote(note);
    sendJson(response, 200, { note });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/notes/import") {
    const body = await readJson(request);
    if (!body || !Array.isArray(body.notes) || body.notes.length > 500) {
      sendJson(response, 400, { error: "The backup must contain no more than 500 notes." });
      return;
    }
    const notes = body.notes.map(note => normalizeNote(note, true));
    if (notes.some(note => !note)) {
      sendJson(response, 400, { error: "The backup contains invalid notes." });
      return;
    }
    const transaction = database.prepare("BEGIN IMMEDIATE");
    transaction.run();
    try {
      for (const note of notes) persistNote(note, importNote);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    sendJson(response, 200, { imported: notes.length });
    return;
  }

  const noteMatch = url.pathname.match(/^\/api\/notes\/([^/]+)$/);
  if (request.method === "DELETE" && noteMatch) {
    const id = decodeURIComponent(noteMatch[1]);
    deleteNote.run(vaultId, id);
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 404, { error: "Not found." });
}

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/reader.css", ["reader.css", "text/css; charset=utf-8"]]
]);

function serveStatic(request, response, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
    return;
  }
  const file = staticFiles.get(url.pathname);
  if (!file) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  const filePath = path.join(root, file[0]);
  const headers = {
    "Content-Type": file[1],
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  };
  response.writeHead(200, headers);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  fs.createReadStream(filePath).pipe(response);
}

const server = http.createServer((request, response) => {
  if (request.headers.origin === "null") {
    response.setHeader("Access-Control-Allow-Origin", "null");
    response.setHeader("Vary", "Origin");
  }
  let url;
  try {
    url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  } catch {
    sendJson(response, 400, { error: "Invalid request URL." });
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    void handleApi(request, response, url).catch(error => {
      if (!response.headersSent) sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : "Server error." });
      if (!error.statusCode) console.error(error);
    });
    return;
  }
  serveStatic(request, response, url);
});

server.listen(port, "0.0.0.0", () => {
  console.log(`StudyNest is listening on port ${port}.`);
  console.log("For access outside your local network, deploy behind HTTPS with persistent disk storage.");
});

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
