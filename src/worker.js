// Verso l'Alto API: accounts, saved tracker state, partners and partner messages.
// Static pages in /public are served by Cloudflare's asset handler; only /api/* reaches this Worker.

const SESSION_DAYS = 180;
const PBKDF2_ITER = 100000; // Workers' maximum for PBKDF2
const MAX_STATE_BYTES = 64 * 1024;
const MAX_MESSAGE = 2000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     name_key TEXT NOT NULL UNIQUE,
     pass_hash TEXT NOT NULL,
     pass_salt TEXT NOT NULL,
     is_admin INTEGER NOT NULL DEFAULT 0,
     partner_id INTEGER,
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     expires_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS states (
     user_id INTEGER NOT NULL,
     tool TEXT NOT NULL,
     data TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (user_id, tool))`,
  `CREATE TABLE IF NOT EXISTS partner_requests (
     from_id INTEGER NOT NULL,
     to_id INTEGER NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (from_id, to_id))`,
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     pair TEXT NOT NULL,
     from_id INTEGER NOT NULL,
     body TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS messages_pair ON messages (pair, id)`,
  `CREATE TABLE IF NOT EXISTS coach_links (
     token TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL UNIQUE)`,
  `CREATE TABLE IF NOT EXISTS leaders (user_id INTEGER PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS books (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     title TEXT NOT NULL,
     author TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'current',
     started_on TEXT, target_on TEXT, finished_on TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS readings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     book_id INTEGER NOT NULL,
     label TEXT NOT NULL,
     due_on TEXT,
     notes TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS reading_done (
     reading_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     PRIMARY KEY (reading_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS posts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     book_id INTEGER NOT NULL,
     reading_id INTEGER,
     parent_id INTEGER,
     user_id INTEGER NOT NULL,
     kind TEXT NOT NULL DEFAULT 'thought',
     page TEXT NOT NULL DEFAULT '',
     body TEXT NOT NULL,
     starred INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX IF NOT EXISTS posts_book ON posts (book_id, id)`,
  `CREATE TABLE IF NOT EXISTS login_fails (
     name_key TEXT NOT NULL,
     at INTEGER NOT NULL)`,
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // First book, so the reading page isn't empty on day one. Leaders can edit it.
  if (!(await env.DB.prepare(`SELECT 1 FROM books LIMIT 1`).first())) {
    await env.DB.prepare(`INSERT INTO books (title, author, status, started_on, target_on, finished_on) VALUES (?, ?, 'finished', '2026-09-01', '2026-11-10', '2026-11-10')`)
      .bind("The Soul of the Apostolate", "Dom Jean-Baptiste Chautard, O.C.S.O.").run();
  }
  schemaReady = true;
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
const fail = (status, error) => json({ error }, status);

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256);
  return hex(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const nameKey = (name) => name.trim().toLowerCase().replace(/\s+/g, " ");
const cleanName = (name) => String(name || "").trim().replace(/\s+/g, " ");
const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

// Secure is left off only for plain-http local development (Safari refuses Secure cookies on http://localhost).
let secureCookies = true;
function cookie(token, maxAge) {
  return `vla_session=${token}; Path=/; HttpOnly;${secureCookies ? " Secure;" : ""} SameSite=Lax; Max-Age=${maxAge}`;
}
function readToken(request) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(/(?:^|;\s*)vla_session=([a-f0-9]{64})/);
  return m ? m[1] : null;
}

async function currentUser(request, env) {
  const token = readToken(request);
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.name, u.is_admin, u.partner_id FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > datetime('now')`
  ).bind(token).first();
}

async function startSession(env, userId) {
  const token = randomHex(32);
  await env.DB.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', ?))`)
    .bind(token, userId, `+${SESSION_DAYS} days`).run();
  return cookie(token, SESSION_DAYS * 86400);
}

async function readBody(request) {
  if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
  try { return await request.json(); } catch { return null; }
}

function validPassword(p) {
  return typeof p === "string" && p.length >= 8 && p.length <= 200;
}

async function tooManyFails(env, key) {
  const since = Date.now() - 15 * 60 * 1000;
  await env.DB.prepare(`DELETE FROM login_fails WHERE at < ?`).bind(since).run();
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM login_fails WHERE name_key = ?`).bind(key).first();
  return row.n >= 8;
}

async function me(env, user) {
  const partner = user.partner_id
    ? await env.DB.prepare(`SELECT id, name FROM users WHERE id = ?`).bind(user.partner_id).first()
    : null;
  const incoming = (await env.DB.prepare(
    `SELECT u.id, u.name FROM partner_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = ? ORDER BY r.created_at`
  ).bind(user.id).all()).results;
  const outgoing = (await env.DB.prepare(
    `SELECT u.id, u.name FROM partner_requests r JOIN users u ON u.id = r.to_id WHERE r.from_id = ? ORDER BY r.created_at`
  ).bind(user.id).all()).results;
  return { user: { id: user.id, name: user.name, admin: !!user.is_admin }, partner, incoming, outgoing };
}

function ticksOn(dataText, date) {
  try {
    const d = JSON.parse(dataText);
    const day = (d && d.checks && d.checks[date]) || {};
    return Object.values(day).some(Boolean);
  } catch { return false; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    secureCookies = !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
    if (!env.DB) return fail(500, "The database isn't connected yet.");
    await ensureSchema(env);

    const path = url.pathname.replace(/\/+$/, "");
    const method = request.method;

    try {
      // ---- accounts ----
      if (path === "/api/signup" && method === "POST") {
        const b = await readBody(request);
        if (!b) return fail(400, "Bad request.");
        if (!env.GROUP_CODE) return fail(503, "Sign-ups aren't open yet: the group code hasn't been set.");
        if (String(b.code || "").trim().toLowerCase() !== String(env.GROUP_CODE).trim().toLowerCase())
          return fail(403, "That group code isn't right. Ask Jonathan for it.");
        const name = cleanName(b.name);
        if (name.length < 2 || name.length > 40) return fail(400, "Use a name between 2 and 40 characters.");
        if (!validPassword(b.password)) return fail(400, "Use a password of at least 8 characters.");
        const key = nameKey(name);
        if (await env.DB.prepare(`SELECT 1 FROM users WHERE name_key = ?`).bind(key).first())
          return fail(409, "That name is taken. Add a last initial, e.g. \"Thaddeus H.\"");
        const salt = randomHex(16);
        const hash = await hashPassword(b.password, salt);
        const first = !(await env.DB.prepare(`SELECT 1 FROM users LIMIT 1`).first());
        const r = await env.DB.prepare(`INSERT INTO users (name, name_key, pass_hash, pass_salt, is_admin) VALUES (?, ?, ?, ?, ?)`)
          .bind(name, key, hash, salt, first ? 1 : 0).run();
        const setCookie = await startSession(env, r.meta.last_row_id);
        return json({ ok: true }, 200, { "set-cookie": setCookie });
      }

      if (path === "/api/login" && method === "POST") {
        const b = await readBody(request);
        if (!b) return fail(400, "Bad request.");
        const key = nameKey(cleanName(b.name));
        if (await tooManyFails(env, key)) return fail(429, "Too many tries. Wait 15 minutes and try again.");
        const u = await env.DB.prepare(`SELECT id, pass_hash, pass_salt FROM users WHERE name_key = ?`).bind(key).first();
        const ok = u && typeof b.password === "string" && safeEqual(await hashPassword(b.password, u.pass_salt), u.pass_hash);
        if (!ok) {
          await env.DB.prepare(`INSERT INTO login_fails (name_key, at) VALUES (?, ?)`).bind(key, Date.now()).run();
          return fail(401, "That name and password don't match.");
        }
        const setCookie = await startSession(env, u.id);
        return json({ ok: true }, 200, { "set-cookie": setCookie });
      }

      if (path === "/api/logout" && method === "POST") {
        const token = readToken(request);
        if (token) await env.DB.prepare(`DELETE FROM sessions WHERE token = ?`).bind(token).run();
        return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
      }

      // Read-only link a person can hand to their own Claude coach. Revocable; shows only that person's tracker.
      const cm = path.match(/^\/api\/coach\/([a-f0-9]{48})\/([a-z0-9-]{1,40})$/);
      if (cm && method === "GET") {
        const row = await env.DB.prepare(
          `SELECT u.name, s.data, s.updated_at FROM coach_links c JOIN users u ON u.id = c.user_id
           LEFT JOIN states s ON s.user_id = c.user_id AND s.tool = ? WHERE c.token = ?`
        ).bind(cm[2], cm[1]).first();
        if (!row) return fail(404, "This link is turned off.");
        return json({ name: row.name, tool: cm[2], updatedAt: row.updated_at, data: row.data ? JSON.parse(row.data) : null });
      }

      const user = await currentUser(request, env);
      if (path === "/api/me" && method === "GET") return json(user ? await me(env, user) : { user: null });
      if (!user) return fail(401, "Please sign in.");

      if (path === "/api/password" && method === "POST") {
        const b = await readBody(request);
        if (!b || !validPassword(b.newPassword)) return fail(400, "Use a new password of at least 8 characters.");
        const u = await env.DB.prepare(`SELECT pass_hash, pass_salt FROM users WHERE id = ?`).bind(user.id).first();
        if (!safeEqual(await hashPassword(String(b.oldPassword || ""), u.pass_salt), u.pass_hash))
          return fail(403, "Your current password isn't right.");
        const salt = randomHex(16);
        await env.DB.prepare(`UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?`)
          .bind(await hashPassword(b.newPassword, salt), salt, user.id).run();
        return json({ ok: true });
      }

      // Admin: set a temporary password for someone who forgot theirs.
      if (path === "/api/admin/reset" && method === "POST") {
        if (!user.is_admin) return fail(403, "Only the group admin can do that.");
        const b = await readBody(request);
        if (!b || !validPassword(b.password)) return fail(400, "Use a temporary password of at least 8 characters.");
        const t = await env.DB.prepare(`SELECT id FROM users WHERE name_key = ?`).bind(nameKey(cleanName(b.name))).first();
        if (!t) return fail(404, "No one by that name.");
        const salt = randomHex(16);
        await env.DB.batch([
          env.DB.prepare(`UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?`).bind(await hashPassword(b.password, salt), salt, t.id),
          env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(t.id),
        ]);
        return json({ ok: true });
      }

      if (path === "/api/coach-link") {
        if (method === "GET") {
          const row = await env.DB.prepare(`SELECT token FROM coach_links WHERE user_id = ?`).bind(user.id).first();
          return json({ token: row ? row.token : null });
        }
        if (method === "POST") {
          const token = randomHex(24);
          await env.DB.prepare(`INSERT INTO coach_links (token, user_id) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET token = excluded.token`).bind(token, user.id).run();
          return json({ token });
        }
        if (method === "DELETE") {
          await env.DB.prepare(`DELETE FROM coach_links WHERE user_id = ?`).bind(user.id).run();
          return json({ ok: true });
        }
      }

      // ---- saved tool state ----
      const sm = path.match(/^\/api\/state\/([a-z0-9-]{1,40})$/);
      if (sm && method === "GET") {
        const row = await env.DB.prepare(`SELECT data, updated_at FROM states WHERE user_id = ? AND tool = ?`).bind(user.id, sm[1]).first();
        return json({ data: row ? JSON.parse(row.data) : null, updatedAt: row ? row.updated_at : null });
      }
      if (sm && method === "PUT") {
        const text = await request.text();
        if (text.length > MAX_STATE_BYTES) return fail(413, "That's too much data to save.");
        let parsed;
        try { parsed = JSON.parse(text); } catch { return fail(400, "Bad data."); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(400, "Bad data.");
        await env.DB.prepare(
          `INSERT INTO states (user_id, tool, data, updated_at) VALUES (?, ?, ?, datetime('now'))
           ON CONFLICT (user_id, tool) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
        ).bind(user.id, sm[1], JSON.stringify(parsed)).run();
        return json({ ok: true });
      }

      // ---- the group (light summary: who's in, and whether they've ticked anything today) ----
      if (path === "/api/group" && method === "GET") {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") || "") ? url.searchParams.get("date") : null;
        const rows = (await env.DB.prepare(
          `SELECT u.id, u.name, s.data FROM users u LEFT JOIN states s ON s.user_id = u.id AND s.tool = 'advent' ORDER BY u.name_key`
        ).all()).results;
        return json({
          members: rows.map((r) => ({ id: r.id, name: r.name, today: date && r.data ? ticksOn(r.data, date) : false })),
        });
      }

      // PFT board: each member's current score, unless they've turned sharing off.
      if (path === "/api/group/pft" && method === "GET") {
        const rows = (await env.DB.prepare(
          `SELECT u.name, s.data FROM states s JOIN users u ON u.id = s.user_id WHERE s.tool = 'pft'`
        ).all()).results;
        const members = [];
        for (const r of rows) {
          try {
            const d = JSON.parse(r.data);
            const sm = d && d.summary;
            if (d.share === false || !sm || typeof sm.pct !== "number") continue;
            members.push({ name: r.name, pct: sm.pct, total: Number(sm.total) || 0, max: Number(sm.max) || 0, updated: String(sm.updated || "") });
          } catch {}
        }
        members.sort((a, b) => b.pct - a.pct);
        return json({ members });
      }

      // ---- reading group ----
      if (path.startsWith("/api/reading")) return await readingApi(env, user, path, method, request, url);

      // ---- partners ----
      if (path === "/api/partner/request" && method === "POST") {
        const b = await readBody(request);
        const toId = b && Number(b.id);
        if (!toId || toId === user.id) return fail(400, "Pick someone else.");
        if (user.partner_id) return fail(409, "You already have a partner. Remove them first.");
        const other = await env.DB.prepare(`SELECT id, partner_id FROM users WHERE id = ?`).bind(toId).first();
        if (!other) return fail(404, "No one by that name.");
        if (other.partner_id) return fail(409, "They already have a partner.");
        // If they already asked you, this pairs you right away.
        const theirs = await env.DB.prepare(`SELECT 1 FROM partner_requests WHERE from_id = ? AND to_id = ?`).bind(toId, user.id).first();
        if (theirs) {
          await pair(env, user.id, toId);
          return json({ ok: true, paired: true });
        }
        await env.DB.prepare(`INSERT OR IGNORE INTO partner_requests (from_id, to_id) VALUES (?, ?)`).bind(user.id, toId).run();
        return json({ ok: true, paired: false });
      }
      if (path === "/api/partner/accept" && method === "POST") {
        const b = await readBody(request);
        const fromId = b && Number(b.id);
        const req = await env.DB.prepare(`SELECT 1 FROM partner_requests WHERE from_id = ? AND to_id = ?`).bind(fromId, user.id).first();
        if (!req) return fail(404, "That request is gone.");
        const other = await env.DB.prepare(`SELECT partner_id FROM users WHERE id = ?`).bind(fromId).first();
        if (user.partner_id || (other && other.partner_id)) return fail(409, "One of you already has a partner.");
        await pair(env, user.id, fromId);
        return json({ ok: true });
      }
      if (path === "/api/partner/decline" && method === "POST") {
        const b = await readBody(request);
        const id = b && Number(b.id);
        await env.DB.prepare(`DELETE FROM partner_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)`)
          .bind(id, user.id, user.id, id).run();
        return json({ ok: true });
      }
      if (path === "/api/partner/remove" && method === "POST") {
        if (user.partner_id) {
          await env.DB.batch([
            env.DB.prepare(`UPDATE users SET partner_id = NULL WHERE id IN (?, ?)`).bind(user.id, user.partner_id),
          ]);
        }
        return json({ ok: true });
      }
      const ps = path.match(/^\/api\/partner\/state\/([a-z0-9-]{1,40})$/);
      if (ps && method === "GET") {
        if (!user.partner_id) return fail(404, "No partner yet.");
        const row = await env.DB.prepare(`SELECT data, updated_at FROM states WHERE user_id = ? AND tool = ?`).bind(user.partner_id, ps[1]).first();
        return json({ data: row ? JSON.parse(row.data) : null, updatedAt: row ? row.updated_at : null });
      }

      // ---- partner messages ----
      if (path === "/api/messages") {
        if (!user.partner_id) return fail(404, "No partner yet.");
        const pk = pairKey(user.id, user.partner_id);
        if (method === "GET") {
          const after = Number(url.searchParams.get("after") || 0);
          const rows = (await env.DB.prepare(
            `SELECT id, from_id, body, created_at FROM messages WHERE pair = ? AND id > ? ORDER BY id DESC LIMIT 200`
          ).bind(pk, after).all()).results.reverse();
          return json({ messages: rows.map((m) => ({ id: m.id, mine: m.from_id === user.id, body: m.body, at: m.created_at + "Z" })) });
        }
        if (method === "POST") {
          const b = await readBody(request);
          const body = b && String(b.body || "").trim();
          if (!body) return fail(400, "Write something first.");
          if (body.length > MAX_MESSAGE) return fail(400, "That message is too long.");
          await env.DB.prepare(`INSERT INTO messages (pair, from_id, body) VALUES (?, ?, ?)`).bind(pk, user.id, body).run();
          return json({ ok: true });
        }
      }

      return fail(404, "Not found.");
    } catch (e) {
      console.error(e);
      return fail(500, "Something went wrong. Try again.");
    }
  },
};

async function pair(env, a, b) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET partner_id = ? WHERE id = ?`).bind(b, a),
    env.DB.prepare(`UPDATE users SET partner_id = ? WHERE id = ?`).bind(a, b),
    env.DB.prepare(`DELETE FROM partner_requests WHERE from_id IN (?, ?) OR to_id IN (?, ?)`).bind(a, b, a, b),
  ]);
}

// ---------------- Reading group ----------------
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const optDate = (s) => (isDate(s) ? s : null);
const str = (s, max) => String(s ?? "").trim().slice(0, max);
const KINDS = ["thought", "question", "quote"];

async function isLeader(env, user) {
  if (user.is_admin) return true;
  return !!(await env.DB.prepare(`SELECT 1 FROM leaders WHERE user_id = ?`).bind(user.id).first());
}

async function readingApi(env, user, path, method, request, url) {
  const leader = await isLeader(env, user);
  const needLeader = () => (leader ? null : fail(403, "Only reading leaders can do that."));

  if (path === "/api/reading" && method === "GET") {
    const books = (await env.DB.prepare(`SELECT * FROM books ORDER BY CASE status WHEN 'current' THEN 0 WHEN 'upcoming' THEN 1 ELSE 2 END, COALESCE(started_on, created_at) DESC`).all()).results;
    const members = (await env.DB.prepare(
      `SELECT u.id, u.name, u.is_admin, (l.user_id IS NOT NULL) AS lead FROM users u LEFT JOIN leaders l ON l.user_id = u.id ORDER BY u.name_key`
    ).all()).results.map((m) => ({ id: m.id, name: m.name, leader: !!(m.is_admin || m.lead), admin: !!m.is_admin }));
    return json({ me: { id: user.id, leader, admin: !!user.is_admin }, books, members });
  }

  const bm = path.match(/^\/api\/reading\/book\/(\d+)$/);
  if (bm && method === "GET") {
    const id = Number(bm[1]);
    const book = await env.DB.prepare(`SELECT * FROM books WHERE id = ?`).bind(id).first();
    if (!book) return fail(404, "No such book.");
    const readings = (await env.DB.prepare(`SELECT * FROM readings WHERE book_id = ? ORDER BY COALESCE(due_on, created_at), id`).bind(id).all()).results;
    const done = (await env.DB.prepare(
      `SELECT d.reading_id, u.id AS user_id, u.name FROM reading_done d JOIN readings r ON r.id = d.reading_id JOIN users u ON u.id = d.user_id WHERE r.book_id = ? ORDER BY u.name_key`
    ).bind(id).all()).results;
    const posts = (await env.DB.prepare(
      `SELECT p.id, p.reading_id, p.parent_id, p.kind, p.page, p.body, p.starred, p.created_at, p.user_id, u.name FROM posts p JOIN users u ON u.id = p.user_id WHERE p.book_id = ? ORDER BY p.id`
    ).bind(id).all()).results;
    return json({
      book,
      readings: readings.map((r) => ({ ...r, done: done.filter((d) => d.reading_id === r.id).map((d) => ({ id: d.user_id, name: d.name })) })),
      posts: posts.map((p) => ({ ...p, starred: !!p.starred, mine: p.user_id === user.id, at: p.created_at + "Z" })),
    });
  }

  if (path === "/api/reading/book" && method === "POST") {
    const no = needLeader(); if (no) return no;
    const b = await readBody(request);
    const title = str(b && b.title, 200);
    if (!title) return fail(400, "Give the book a title.");
    const status = ["current", "upcoming", "finished"].includes(b.status) ? b.status : "current";
    const r = await env.DB.prepare(`INSERT INTO books (title, author, status, started_on, target_on) VALUES (?, ?, ?, ?, ?)`)
      .bind(title, str(b.author, 200), status, optDate(b.started_on), optDate(b.target_on)).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if (bm && method === "POST") {
    const no = needLeader(); if (no) return no;
    const b = await readBody(request);
    if (!b) return fail(400, "Bad request.");
    const cur = await env.DB.prepare(`SELECT * FROM books WHERE id = ?`).bind(Number(bm[1])).first();
    if (!cur) return fail(404, "No such book.");
    const status = ["current", "upcoming", "finished"].includes(b.status) ? b.status : cur.status;
    const finished = status === "finished" ? (optDate(b.finished_on) || cur.finished_on || new Date().toISOString().slice(0, 10)) : null;
    await env.DB.prepare(`UPDATE books SET title = ?, author = ?, status = ?, started_on = ?, target_on = ?, finished_on = ? WHERE id = ?`)
      .bind(str(b.title ?? cur.title, 200) || cur.title, str(b.author ?? cur.author, 200), status,
        b.started_on !== undefined ? optDate(b.started_on) : cur.started_on, b.target_on !== undefined ? optDate(b.target_on) : cur.target_on, finished, cur.id).run();
    return json({ ok: true });
  }

  if (path === "/api/reading/assign" && method === "POST") {
    const no = needLeader(); if (no) return no;
    const b = await readBody(request);
    const label = str(b && b.label, 200);
    if (!label || !Number(b.book_id)) return fail(400, "Say what to read, e.g. \"Part 4, ch. 2–3\".");
    const r = await env.DB.prepare(`INSERT INTO readings (book_id, label, due_on) VALUES (?, ?, ?)`).bind(Number(b.book_id), label, optDate(b.due_on)).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  const am = path.match(/^\/api\/reading\/assign\/(\d+)$/);
  if (am && method === "POST") {
    const no = needLeader(); if (no) return no;
    const b = await readBody(request);
    const cur = await env.DB.prepare(`SELECT * FROM readings WHERE id = ?`).bind(Number(am[1])).first();
    if (!cur || !b) return fail(404, "No such reading.");
    await env.DB.prepare(`UPDATE readings SET label = ?, due_on = ?, notes = ? WHERE id = ?`)
      .bind(str(b.label ?? cur.label, 200) || cur.label, b.due_on !== undefined ? optDate(b.due_on) : cur.due_on, str(b.notes ?? cur.notes, 8000), cur.id).run();
    return json({ ok: true });
  }
  if (am && method === "DELETE") {
    const no = needLeader(); if (no) return no;
    const id = Number(am[1]);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM readings WHERE id = ?`).bind(id),
      env.DB.prepare(`DELETE FROM reading_done WHERE reading_id = ?`).bind(id),
      env.DB.prepare(`UPDATE posts SET reading_id = NULL WHERE reading_id = ?`).bind(id),
    ]);
    return json({ ok: true });
  }

  if (path === "/api/reading/done" && method === "POST") {
    const b = await readBody(request);
    const rid = b && Number(b.reading_id);
    if (!rid) return fail(400, "Bad request.");
    if (b.done) await env.DB.prepare(`INSERT OR IGNORE INTO reading_done (reading_id, user_id) VALUES (?, ?)`).bind(rid, user.id).run();
    else await env.DB.prepare(`DELETE FROM reading_done WHERE reading_id = ? AND user_id = ?`).bind(rid, user.id).run();
    return json({ ok: true });
  }

  if (path === "/api/reading/post" && method === "POST") {
    const b = await readBody(request);
    const body = str(b && b.body, 4000);
    if (!body) return fail(400, "Write something first.");
    const book = await env.DB.prepare(`SELECT id FROM books WHERE id = ?`).bind(Number(b.book_id)).first();
    if (!book) return fail(404, "No such book.");
    let parent = null, readingId = Number(b.reading_id) || null;
    if (b.parent_id) {
      parent = await env.DB.prepare(`SELECT id, reading_id, parent_id FROM posts WHERE id = ? AND book_id = ?`).bind(Number(b.parent_id), book.id).first();
      if (!parent) return fail(404, "That post is gone.");
      if (parent.parent_id) parent = { id: parent.parent_id, reading_id: parent.reading_id };
      readingId = parent.reading_id;
    }
    await env.DB.prepare(`INSERT INTO posts (book_id, reading_id, parent_id, user_id, kind, page, body) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(book.id, readingId, parent ? parent.id : null, user.id, KINDS.includes(b.kind) ? b.kind : "thought", str(b.page, 40), body).run();
    return json({ ok: true });
  }
  const pm = path.match(/^\/api\/reading\/post\/(\d+)(\/star)?$/);
  if (pm && method === "POST" && pm[2]) {
    const no = needLeader(); if (no) return no;
    await env.DB.prepare(`UPDATE posts SET starred = 1 - starred WHERE id = ?`).bind(Number(pm[1])).run();
    return json({ ok: true });
  }
  if (pm && method === "DELETE" && !pm[2]) {
    const p = await env.DB.prepare(`SELECT user_id FROM posts WHERE id = ?`).bind(Number(pm[1])).first();
    if (!p) return json({ ok: true });
    if (p.user_id !== user.id && !leader) return fail(403, "You can only delete your own posts.");
    await env.DB.prepare(`DELETE FROM posts WHERE id = ? OR parent_id = ?`).bind(Number(pm[1]), Number(pm[1])).run();
    return json({ ok: true });
  }

  if (path === "/api/reading/leader" && method === "POST") {
    if (!user.is_admin) return fail(403, "Only the admin can change leaders.");
    const b = await readBody(request);
    const id = b && Number(b.user_id);
    if (!id) return fail(400, "Bad request.");
    if (b.on) await env.DB.prepare(`INSERT OR IGNORE INTO leaders (user_id) VALUES (?)`).bind(id).run();
    else await env.DB.prepare(`DELETE FROM leaders WHERE user_id = ?`).bind(id).run();
    return json({ ok: true });
  }

  return fail(404, "Not found.");
}
