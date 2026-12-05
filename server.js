// NAVMARK (Naval Marksmanship Assessment and Recording System): web server + SQLite database. No npm packages needed (Node 22+).
//   npm start   ->  http://localhost:3000
// Data lives in firing.db (next to this file). Logins and permissions are checked here, on the server.
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { newSecret, verifyTotp } = require("./security");

const PORT = process.env.PORT || 3000;
const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, "firing.db"));
db.exec(`CREATE TABLE IF NOT EXISTS scores (
  id      TEXT PRIMARY KEY,
  ts      INTEGER NOT NULL,          -- when it was recorded (ms)
  by_user TEXT NOT NULL,             -- account that entered it
  data    TEXT NOT NULL              -- the entry (rank, name, unit, gun, bays, times, score, team ...) as JSON
)`);

// One-time migration: split older records that held all 3 bays into one record per bay (older formats without per-bay times are dropped).
for (const r of db.prepare("SELECT * FROM scores").all()) {
  const d = JSON.parse(r.data);
  if (!Array.isArray(d.bays)) continue;
  db.prepare("DELETE FROM scores WHERE id = ?").run(r.id);
  if (d.ft && Array.isArray(d.times) && d.times.length === 3) d.bays.forEach((p, i) => {
    const e = { rank: d.rank, shooter: d.shooter, unit: d.unit, gun: d.gun, bay: i + 1, points: p, time: d.times[i], result: round2(p / d.times[i]), score: round2(p / d.times[i]) };
    if (d.team) Object.assign(e, { team: String(d.teamName || d.team).toLowerCase(), teamName: d.teamName || d.team, ...(d.teamTime > 0 ? { teamTime: d.teamTime } : {}) });
    db.prepare("INSERT INTO scores (id, ts, by_user, data) VALUES (?, ?, ?, ?)").run(r.id + "-" + (i + 1), r.ts, r.by_user, JSON.stringify(e));
  });
}

// Registered scorer accounts (the password is stored salted + scrypt-hashed, never in plain text).
db.exec(`CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  salt     TEXT NOT NULL,
  hash     TEXT NOT NULL,
  created  INTEGER NOT NULL
)`);
// Extra columns for e-mail, the authenticator app and password reset (added to older databases automatically).
for (const col of ["email TEXT", "pending INTEGER DEFAULT 0", "totp_secret TEXT", "totp_enabled INTEGER DEFAULT 0", "totp_last INTEGER DEFAULT 0",
  "reset_hash TEXT", "reset_exp INTEGER DEFAULT 0", "reset_tries INTEGER DEFAULT 0", "reset_sent INTEGER DEFAULT 0"]) {
  try { db.exec("ALTER TABLE users ADD COLUMN " + col); } catch {}
}
const scryptHex = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString("hex");

// Types of gun. (Older names, "Pistol" and "Caliber 45", are converted to "9mm Pistol" and "Caliber .45" below.)
const GUNS = ["Caliber .45", "9mm Pistol"];
for (const r of db.prepare("SELECT id, data FROM scores").all()) {
  const d = JSON.parse(r.data);
  const renamed = { "Pistol": "9mm Pistol", "Caliber 45": "Caliber .45" }[d.gun];
  if (renamed) { d.gun = renamed; db.prepare("UPDATE scores SET data = ? WHERE id = ?").run(JSON.stringify(d), r.id); }
}

// ---- Per-user storage ----
// Every scorer gets their OWN folder (database/<username>/) holding their own scores database. The folder is created the first time
// that user saves a player. firing.db keeps only the accounts. The admin reads every user's folder.
const DATA_DIR = process.env.DATA_DIR || path.join(process.env.DB_FILE ? path.dirname(process.env.DB_FILE) : __dirname, "database");
const validName = n => typeof n === "string" && /^[a-z0-9._-]{3,20}$/.test(n) && !/^\.+$/.test(n);
const userDbs = new Map();
function openUserDb(name, create) {
  if (!validName(name)) return null;
  if (userDbs.has(name)) return userDbs.get(name);
  const dir = path.join(DATA_DIR, name), file = path.join(dir, "scores.db");
  if (!create && !fs.existsSync(file)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const d = new DatabaseSync(file);
  d.exec("CREATE TABLE IF NOT EXISTS scores (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, by_user TEXT NOT NULL, data TEXT NOT NULL)");
  d.exec("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, name TEXT NOT NULL, date TEXT, place TEXT)");
  try { d.exec("ALTER TABLE events ADD COLUMN bays TEXT"); } catch {}   // extra bays defined for the event (JSON)   // the scorer's events: every score belongs to one event
  for (const r of d.prepare("SELECT id, data FROM scores").all()) {   // older Bay 4 records (team time only) get an explicit marker
    const x = JSON.parse(r.data);
    if (x.bay === 4 && !x.shooter && x.kind !== "time") { x.kind = "time"; d.prepare("UPDATE scores SET data = ? WHERE id = ?").run(JSON.stringify(x), r.id); }
  }
  userDbs.set(name, d);
  return d;
}
const userFolders = () => fs.existsSync(DATA_DIR) ? fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter(e => e.isDirectory() && validName(e.name) && fs.existsSync(path.join(DATA_DIR, e.name, "scores.db"))).map(e => e.name) : [];
function findEntry(id) {   // search every user's folder (admin use)
  for (const n of userFolders()) { const d = openUserDb(n), row = d && d.prepare("SELECT * FROM scores WHERE id = ?").get(id); if (row) return { db: d, row }; }
  return null;
}
// One-time move of any entries still in the old single database into each user's own folder.
for (const r of db.prepare("SELECT * FROM scores").all()) {
  const ud = openUserDb(r.by_user, true);
  if (!ud) continue;
  ud.prepare("INSERT OR REPLACE INTO scores (id, ts, by_user, data) VALUES (?, ?, ?, ?)").run(r.id, r.ts, r.by_user, r.data);
  db.prepare("DELETE FROM scores WHERE id = ?").run(r.id);
}

// Accounts: passwords are stored only as SHA-256 hashes.
const ACCOUNTS = {
  admin: { hash: "240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9", role: "admin" },
  cwfpn: { hash: "e611b0a4b70e81788a923aa83aff57926427c98f9401d786f80cd6baa278718c", role: "user" }
};
const sessions = new Map();   // token -> { username, role }   (in memory: a server restart signs everyone out)
const regs = new Map();       // ip -> [timestamps]            (registration limiter)
const fails = new Map();      // ip -> { n, until }            (simple brute-force limiter)

// Scoring rules (kept here so every entry is scored the same way).
const BAY_VALUES = { minor: { A: 5, C: 3, D: 2 }, major: { A: 10, C: 5, D: 3 } };
const PLATE_POINTS = 5, MISS_PENALTY = 5;
const BAY_MAX = [70, 80, 150];   // maximum score per bay
function round2(n) { return Math.round(n * 100) / 100; }

// One record = one player in one bay. Validates the input and calculates the result on the server.
// Reads the bay boxes (point values + maximum score); returns null when any box is empty or not a whole number.
function readBayBoxes(b) {
  const num = (v, lo) => { if (v === "" || v === null || v === undefined) return null; const n = Number(v); return Number.isInteger(n) && n >= lo && n <= 10000 ? n : null; };
  const o = { A: num(b.A, 0), C: num(b.C, 0), D: num(b.D, 0), plate: num(b.plate, 0), miss: num(b.miss, 0), max: num(b.max, 1) };
  if (Object.values(o).includes(null)) return null;
  const name = typeof b.name === "string" ? b.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 30) : "";   // optional bay name (blank = "Bay N")
  return name ? { ...o, name } : o;
}
// Editing a bay: only the boxes that were filled in are changed; empty boxes keep the current value. A "name" key (even blank) sets or clears the bay name.
function readBayPartial(b) {
  const out = {};
  for (const [k, lo] of [["A", 0], ["C", 0], ["D", 0], ["plate", 0], ["miss", 0], ["max", 1]]) {
    if (b[k] === "" || b[k] === null || b[k] === undefined) continue;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > 10000) return null;
    out[k] = n;
  }
  if (typeof b.name === "string") out.name = b.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 30);
  return out;
}
// Scoring settings of a bay: Bays 1-2 minor, Bay 3 major (built in); extra bays are defined per event (stored in the event).
const DEFAULT_BAYS = { 1: { A: 5, C: 3, D: 2, plate: 5, miss: 5, max: 70 }, 2: { A: 5, C: 3, D: 2, plate: 5, miss: 5, max: 80 }, 3: { A: 10, C: 5, D: 3, plate: 5, miss: 5, max: 150 } };
function bayConfigFor(ud, eventId, bay) {
  if (eventId) {   // the event's own settings for this bay (an edited Bay 1-3, or an added bay) win over the built-in ones
    const ev = ud.prepare("SELECT bays FROM events WHERE id = ?").get(eventId);
    let list = []; try { list = JSON.parse((ev && ev.bays) || "[]"); } catch {}
    const own = list.find(b => b.n === bay);
    if (own) return own;
  }
  return DEFAULT_BAYS[bay] || null;
}
function clean(entry, old = {}, cfgOf = n => DEFAULT_BAYS[n] || null) {
  const e = { ...old, ...entry };
  const str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";
  if (e.kind === "time" || (Number(e.bay) === 4 && !e.shooter)) {   // the team's Bay 4 TIME record: no players, no points (Bay 4 can ALSO be a scoring bay if the event enables it)
    const team = str(String(e.team || ""), 40).toLowerCase(), teamName = str(e.teamName, 30), teamTime = Number(e.teamTime);
    if (!team || !teamName) throw "Bay 4 needs a team name.";
    if (!Number.isFinite(teamTime) || teamTime <= 0) throw "Bay 4 team time must be greater than 0.";
    const group = e.group === "pair" ? "pair" : "team";
    return { bay: 4, kind: "time", team, teamName, group, teamTime, ...(e.event ? { event: str(String(e.event), 40) } : {}) };
  }
  const out = { rank: str(e.rank, 20), shooter: str(e.shooter, 40), unit: str(e.unit, 40), gun: e.gun, gender: e.gender };
  if (e.event) out.event = str(String(e.event), 40);
  if (!out.rank || !out.shooter || !out.unit) throw "Rank, name and unit are required.";
  if (!["Male", "Female"].includes(out.gender)) throw "Choose the player's gender (Male or Female).";
  if (!GUNS.includes(out.gun)) throw "Choose the type of gun: " + GUNS.join(", ") + ".";
  const bay = Number(e.bay), time = Number(e.time);
  const cfg = Number.isInteger(bay) && bay >= 1 ? cfgOf(bay) : null;
  if (!cfg) throw "Choose a valid bay for this event.";
  const cnts = {};
  for (const k of ["a", "c", "d", "plates", "missed"]) {
    const v = e[k] === "" || e[k] == null ? 0 : Number(e[k]);
    if (!Number.isInteger(v) || v < 0 || v > 10) throw "A, C, D, Plates and Missed must each be a whole number from 0 to 10.";
    cnts[k] = v;
  }
  if (!Number.isFinite(time) || time <= 0) throw "Time must be greater than 0.";
  const points = cnts.a * cfg.A + cnts.c * cfg.C + cnts.d * cfg.D + cnts.plates * cfg.plate - cnts.missed * cfg.miss;   // Score
  if (points > cfg.max) throw `Bay ${bay} score is ${points}, which is over the maximum of ${cfg.max}.`;
  const result = round2(points / time);                                                                                  // Hit factor
  Object.assign(out, { bay, ...cnts, points, time, result, score: result });
  if (e.team) {
    out.team = str(String(e.team), 40).toLowerCase(); out.teamName = str(e.teamName, 30);
    out.group = e.group === "pair" ? "pair" : "team";   // an entry type: a Team, or a Pair (exactly 2 players)
    if (!out.team || !out.teamName) throw "Team name is required.";
    if (e.teamTime != null && e.teamTime !== "") { if (!(Number(e.teamTime) > 0)) throw "Team Bay 4 time must be greater than 0."; out.teamTime = Number(e.teamTime); }
  }
  return out;
}
const rowToEntry = r => ({ ...JSON.parse(r.data), id: r.id, ts: r.ts, by: r.by_user });

const send = (res, code, body, headers = {}) => {
  const json = typeof body !== "string" && !Buffer.isBuffer(body);
  res.writeHead(code, { "Content-Type": json ? "application/json" : "text/plain", "Cache-Control": "no-store", ...headers });
  res.end(json ? JSON.stringify(body) : body);
};
const readBody = req => new Promise((ok, no) => {
  let s = ""; req.on("data", c => { s += c; if (s.length > 1e6) { no("Too large"); req.destroy(); } });
  req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch { no("Bad JSON"); } });
});
const cookie = req => (/(?:^|;\s*)session=([a-f0-9]+)/.exec(req.headers.cookie || "") || [])[1];

async function api(req, res, url) {
  const ip = req.socket.remoteAddress;
  if (req.method !== "GET" && !(req.headers["content-type"] || "").includes("application/json") && req.method !== "DELETE") return send(res, 415, { error: "JSON only" });

  const startSession = (res, code, name, role) => {
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { username: name, role });
    return send(res, code, { username: name, role }, { "Set-Cookie": `session=${token}; HttpOnly; SameSite=Strict; Path=/` });
  };
  const blocked = () => { const f = fails.get(ip); return f && f.n >= 5 && Date.now() < f.until; };
  const failed = () => { const f = fails.get(ip); fails.set(ip, { n: (f && Date.now() < f.until ? f.n : 0) + 1, until: Date.now() + 60000 }); };
  const TOO_MANY = { error: "Too many attempts. Try again in a minute." };
  const emailOk = e => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e) && e.length <= 100;
  const checkPw = pw => pw.length >= 8 && pw.length <= 100;
  const samePw = (u, pw) => { const a = Buffer.from(scryptHex(pw, u.salt), "hex"), b = Buffer.from(u.hash, "hex"); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  if (url === "/api/login" && req.method === "POST") {
    if (blocked()) return send(res, 429, TOO_MANY);
    const { username, password, code } = await readBody(req);
    const name = String(username || "").trim().toLowerCase(), pw = String(password || "");
    if (Object.hasOwn(ACCOUNTS, name)) {   // built-in accounts (admin, cwfpn)
      if (crypto.createHash("sha256").update(pw).digest("hex") !== ACCOUNTS[name].hash) { failed(); return send(res, 401, { error: "Invalid username or password." }); }
      fails.delete(ip); return startSession(res, 200, name, ACCOUNTS[name].role);
    }
    const u = db.prepare("SELECT * FROM users WHERE username = ?").get(name);
    if (!u || !samePw(u, pw)) { failed(); return send(res, 401, { error: "Invalid username or password." }); }
    if (u.pending) return send(res, 403, { error: "This account has not finished setting up its authenticator. Register again to restart." });
    if (u.totp_enabled) {   // second step: the 6-digit code from the authenticator app
      if (!String(code || "").trim()) return send(res, 401, { needCode: true, error: "Enter the 6-digit code from your authenticator app." });
      const step = verifyTotp(u.totp_secret, code, u.totp_last);
      if (!step) { failed(); return send(res, 401, { needCode: true, error: "That authenticator code is wrong or expired." }); }
      db.prepare("UPDATE users SET totp_last = ? WHERE username = ?").run(step, name);
    }
    fails.delete(ip); return startSession(res, 200, name, "user");
  }

  // Register, step 1: create the (pending) account and hand back the authenticator secret to scan.
  if (url === "/api/register" && req.method === "POST") {
    const now = Date.now(), recent = (regs.get(ip) || []).filter(t => now - t < 3600000);
    if (recent.length >= 8) return send(res, 429, { error: "Too many registrations from this computer. Try again later." });
    const { username, email, password } = await readBody(req);
    const name = String(username || "").trim().toLowerCase(), mail = String(email || "").trim().toLowerCase(), pw = String(password || "");
    if (!/^[a-z0-9._-]{3,20}$/.test(name)) return send(res, 400, { error: "Username must be 3-20 characters: letters, numbers, dot, dash or underscore." });
    if (!emailOk(mail)) return send(res, 400, { error: "Enter a valid e-mail address (for example yourname@gmail.com)." });
    if (!checkPw(pw)) return send(res, 400, { error: "Password must be at least 8 characters." });
    db.prepare("DELETE FROM users WHERE pending = 1 AND created < ?").run(now - 3600000);   // abandoned sign-ups expire after an hour
    const old = db.prepare("SELECT * FROM users WHERE username = ?").get(name);
    if (Object.hasOwn(ACCOUNTS, name) || (old && !old.pending)) return send(res, 409, { error: "That username is already taken." });
    if (db.prepare("SELECT 1 FROM users WHERE email = ? AND pending = 0 AND username <> ?").get(mail, name)) return send(res, 409, { error: "That e-mail address is already registered." });
    if (old) db.prepare("DELETE FROM users WHERE username = ?").run(name);   // restarting an unfinished sign-up
    const salt = crypto.randomBytes(16).toString("hex"), secret = newSecret();
    db.prepare("INSERT INTO users (username, salt, hash, created, email, pending, totp_secret, totp_enabled) VALUES (?, ?, ?, ?, ?, 1, ?, 0)").run(name, salt, scryptHex(pw, salt), now, mail, secret);
    regs.set(ip, [...recent, now]);
    return send(res, 201, { username: name, secret, otpauth: `otpauth://totp/NAVMARK:${encodeURIComponent(name)}?secret=${secret}&issuer=NAVMARK&algorithm=SHA1&digits=6&period=30` });
  }
  // Register, step 2: the user types a code from the app to prove it works; then the account is active and signed in.
  if (url === "/api/register/verify" && req.method === "POST") {
    if (blocked()) return send(res, 429, TOO_MANY);
    const { username, code } = await readBody(req);
    const name = String(username || "").trim().toLowerCase();
    const u = db.prepare("SELECT * FROM users WHERE username = ? AND pending = 1").get(name);
    const step = u && verifyTotp(u.totp_secret, code, 0);
    if (!step) { failed(); return send(res, 400, { error: "That code is wrong or expired. Check the 6-digit code in your authenticator app and try again." }); }
    db.prepare("UPDATE users SET pending = 0, totp_enabled = 1, totp_last = ? WHERE username = ?").run(step, name);
    fails.delete(ip); return startSession(res, 200, name, "user");
  }

  // Forgot password: prove who you are with the 6-digit code from the authenticator app, then choose a new password.
  if (url === "/api/reset-password" && req.method === "POST") {
    if (blocked()) return send(res, 429, TOO_MANY);
    const { username, code, password } = await readBody(req);
    const name = String(username || "").trim().toLowerCase(), pw = String(password || "");
    if (!checkPw(pw)) return send(res, 400, { error: "Password must be at least 8 characters." });
    const u = db.prepare("SELECT * FROM users WHERE username = ? AND pending = 0 AND totp_enabled = 1").get(name);
    const step = u && verifyTotp(u.totp_secret, code, u.totp_last);
    if (!step) { failed(); return send(res, 400, { error: "Wrong username or authenticator code. (The code changes every 30 seconds, and each code works once.)" }); }
    const salt = crypto.randomBytes(16).toString("hex");
    db.prepare("UPDATE users SET salt = ?, hash = ?, totp_last = ? WHERE username = ?").run(salt, scryptHex(pw, salt), step, name);
    for (const [t, v] of sessions) if (v.username === name) sessions.delete(t);   // sign the account out everywhere
    fails.delete(ip);
    return send(res, 200, { ok: true });
  }
  if (url === "/api/logout" && req.method === "POST") {
    sessions.delete(cookie(req));
    return send(res, 200, { ok: true }, { "Set-Cookie": "session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
  }

  const me = sessions.get(cookie(req));
  if (!me) return send(res, 401, { error: "Not signed in." });
  if (url === "/api/me") return send(res, 200, me);

  // Events: a scorer creates events and every score is saved under one event.
  if (url === "/api/events" && req.method === "GET") {
    const names = me.role === "admin" ? userFolders() : (openUserDb(me.username, false) ? [me.username] : []);
    return send(res, 200, names.flatMap(n => openUserDb(n).prepare("SELECT * FROM events").all().map(ev => ({ ...ev, bays: (() => { try { return JSON.parse(ev.bays || "[]"); } catch { return []; } })(), by: n }))).sort((a, b) => b.ts - a.ts));
  }
  if (url === "/api/events" && req.method === "POST") {
    const b = await readBody(req), str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";
    const name = str(b.name, 60), date = str(b.date, 10), place = str(b.place, 60);
    if (!name) return send(res, 400, { error: "Enter the event name." });
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: "Enter a valid date." });
    const ud = openUserDb(me.username, true);
    if (!ud) return send(res, 400, { error: "This account cannot create events." });
    const id = "ev" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex"), ts = Date.now();
    ud.prepare("INSERT INTO events (id, ts, name, date, place) VALUES (?, ?, ?, ?, ?)").run(id, ts, name, date, place);
    return send(res, 201, { id, ts, name, date, place, bays: [], by: me.username });
  }
  // Delete an event you created, together with every record saved under it.
  const mdel = /^\/api\/events\/([\w-]+)$/.exec(url);
  if (mdel && req.method === "DELETE" && mdel[1] === "none") {   // "Earlier records (no event)": every record of yours that was saved before events existed
    const ud = openUserDb(me.username, false);
    if (!ud) return send(res, 404, { error: "Nothing to delete." });
    let removed = 0;
    for (const r of ud.prepare("SELECT id, data FROM scores").all()) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      if (!d.event) { ud.prepare("DELETE FROM scores WHERE id = ?").run(r.id); removed++; }
    }
    return send(res, 200, { ok: true, removed });
  }
  if (mdel && req.method === "DELETE") {
    const ud = openUserDb(me.username, false), ev = ud && ud.prepare("SELECT id FROM events WHERE id = ?").get(mdel[1]);
    if (!ev) return send(res, 404, { error: "Event not found (you can only delete your own events)." });
    let removed = 0;
    for (const r of ud.prepare("SELECT id, data FROM scores").all()) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      if (d.event === ev.id) { ud.prepare("DELETE FROM scores WHERE id = ?").run(r.id); removed++; }
    }
    ud.prepare("DELETE FROM events WHERE id = ?").run(ev.id);
    return send(res, 200, { ok: true, removed });
  }
  // Add a bay to an event: how many points each hit is worth, and the bay's maximum score. The new bay is numbered 5, 6, ... (Bay 4 is the team time).
  const mb = /^\/api\/events\/([\w-]+)\/bays$/.exec(url);
  if (mb && req.method === "POST") {
    const ud = openUserDb(me.username, false), ev = ud && ud.prepare("SELECT * FROM events WHERE id = ?").get(mb[1]);
    if (!ev) return send(res, 404, { error: "Event not found." });
    const cfg = readBayBoxes(await readBody(req));
    if (!cfg) return send(res, 400, { error: "Every box needs a whole number (the maximum score must be at least 1)." });
    let list = []; try { list = JSON.parse(ev.bays || "[]"); } catch {}
    if (list.length >= 20) return send(res, 400, { error: "That event already has the maximum number of bays." });
    const n = Math.max(4, ...list.map(x => x.n)) + 1;
    list.push({ n, ...cfg });
    ud.prepare("UPDATE events SET bays = ? WHERE id = ?").run(JSON.stringify(list), ev.id);
    return send(res, 201, { n, ...cfg, bays: list });
  }
  // Edit a bay of an event (Bays 1-3 too): new point values / maximum score. Saved scores of that bay are recalculated; refused if one would go over the new maximum.
  const me2 = /^\/api\/events\/([\w-]+)\/bays\/(\d+)$/.exec(url);
  if (me2 && req.method === "PUT") {
    const ud = openUserDb(me.username, false), ev = ud && ud.prepare("SELECT * FROM events WHERE id = ?").get(me2[1]), n = Number(me2[2]);
    if (!ev) return send(res, 404, { error: "Event not found." });
    let list = []; try { list = JSON.parse(ev.bays || "[]"); } catch {}
    if (!(n >= 1) || (n !== 4 && !DEFAULT_BAYS[n] && !list.some(x => x.n === n))) return send(res, 404, { error: "That bay does not exist in this event." });   // Bay 4 can be set up here too: it then ALSO scores players
    const part = readBayPartial(await readBody(req));
    if (!part) return send(res, 400, { error: "The boxes need whole numbers (the maximum score must be at least 1)." });
    const cur = list.find(x => x.n === n) || DEFAULT_BAYS[n] || {};   // what the bay has now; boxes left empty keep these values
    const cfg = { A: cur.A, C: cur.C, D: cur.D, plate: cur.plate, miss: cur.miss, max: cur.max, ...(cur.name ? { name: cur.name } : {}) };
    Object.assign(cfg, part);
    if (!cfg.name) delete cfg.name;
    if (["A", "C", "D", "plate", "miss", "max"].some(k => cfg[k] === undefined)) return send(res, 400, { error: "This bay has no settings yet, so every box must be filled in." });
    const rows = ud.prepare("SELECT id, data FROM scores").all().map(r => ({ id: r.id, d: JSON.parse(r.data) })).filter(r => r.d.event === ev.id && r.d.bay === n && r.d.kind !== "time" && r.d.shooter);
    const recalc = rows.map(r => ({ ...r, points: (r.d.a || 0) * cfg.A + (r.d.c || 0) * cfg.C + (r.d.d || 0) * cfg.D + (r.d.plates || 0) * cfg.plate - (r.d.missed || 0) * cfg.miss }));
    const over = recalc.filter(r => r.points > cfg.max);
    if (over.length) return send(res, 409, { error: `${over.length} saved score${over.length === 1 ? "" : "s"} in Bay ${n} would go over the new maximum of ${cfg.max}. Raise the maximum or change those entries first.` });
    recalc.forEach(r => { const result = round2(r.points / r.d.time); ud.prepare("UPDATE scores SET data = ? WHERE id = ?").run(JSON.stringify({ ...r.d, points: r.points, result, score: result }), r.id); });
    const i = list.findIndex(x => x.n === n);
    if (i >= 0) list[i] = { n, ...cfg }; else list.push({ n, ...cfg });
    ud.prepare("UPDATE events SET bays = ? WHERE id = ?").run(JSON.stringify(list), ev.id);
    return send(res, 200, { n, ...cfg, bays: list, recalculated: rows.length });
  }
  if (url === "/api/scores" && req.method === "GET") {   // a scorer only ever receives their OWN entries; only the admin sees everyone's
    const names = me.role === "admin" ? userFolders() : (openUserDb(me.username, false) ? [me.username] : []);
    const rows = names.flatMap(n => openUserDb(n).prepare("SELECT * FROM scores").all()).sort((a, b) => a.ts - b.ts);
    return send(res, 200, rows.map(rowToEntry));
  }
  if (url === "/api/scores" && req.method === "POST") {
    const raw = (await readBody(req)).entry || {};
    const ud0 = openUserDb(me.username, true);
    const entry = clean(raw, {}, n => bayConfigFor(ud0, raw.event, n));
    if (entry.team && entry.group === "pair" && entry.shooter) {   // a pair has exactly 2 players
      const names = new Set(ud0.prepare("SELECT data FROM scores").all().map(r => JSON.parse(r.data)).filter(d => d.group === "pair" && d.team === entry.team && (d.event || "") === (entry.event || "") && d.shooter).map(d => d.shooter.trim().toLowerCase()));
      if (!names.has(entry.shooter.trim().toLowerCase()) && names.size >= 2) return send(res, 400, { error: "A pair has exactly 2 players. This pair already has " + names.size + "." });
    }
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString("hex"), ts = Date.now();
    const ud = openUserDb(me.username, true);   // creates this user's folder the first time they save a player
    if (!ud) return send(res, 400, { error: "This account cannot store scores." });
    if (entry.event && !ud.prepare("SELECT 1 FROM events WHERE id = ?").get(entry.event)) return send(res, 400, { error: "That event does not exist. Choose or create an event first." });
    ud.prepare("INSERT INTO scores (id, ts, by_user, data) VALUES (?, ?, ?, ?)").run(id, ts, me.username, JSON.stringify(entry));
    return send(res, 201, { ...entry, id, ts, by: me.username });
  }
  if (url === "/api/scores" && req.method === "DELETE") {
    if (me.role !== "admin") return send(res, 403, { error: "Admins only." });
    for (const n of userFolders()) openUserDb(n).exec("DELETE FROM scores");
    return send(res, 200, { ok: true });
  }
  const m = /^\/api\/scores\/([\w-]+)$/.exec(url);
  if (m) {
    let hit = null;
    if (me.role === "admin") hit = findEntry(m[1]);
    else {
      const d = openUserDb(me.username, false), r = d && d.prepare("SELECT * FROM scores WHERE id = ?").get(m[1]);
      if (r) hit = { db: d, row: r };
      else if (findEntry(m[1])) return send(res, 403, { error: "You can only change your own entries." });
    }
    if (!hit) return send(res, 404, { error: "Entry not found." });
    const { db: edb, row } = hit;
    if (req.method === "PUT") {
      const old = JSON.parse(row.data), patch = (await readBody(req)).patch || {};
      const entry = clean({ ...patch, team: old.team, teamName: old.teamName, teamTime: old.kind === "time" ? (patch.teamTime ?? old.teamTime) : old.teamTime }, old, n => bayConfigFor(edb, old.event, n));
      edb.prepare("UPDATE scores SET data = ? WHERE id = ?").run(JSON.stringify(entry), row.id);
      return send(res, 200, { ...entry, id: row.id, ts: row.ts, by: row.by_user });
    }
    if (req.method === "DELETE") { edb.prepare("DELETE FROM scores WHERE id = ?").run(row.id); return send(res, 200, { ok: true }); }
  }
  send(res, 404, { error: "Not found." });
}

// Static files: only the app's own pages and assets are served (never server.js or the database).
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml" };
const PUBLIC = new Set(["index.html", "admin.html", "user.html", "auth.js", "shared.css", "logo-data.js", "report.js", "logo.png", "logo-sm.png", "navmark-logo.svg"]);

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x").pathname;
  try {
    if (url.startsWith("/api/")) return await api(req, res, url);
    const name = url === "/" ? "index.html" : url.slice(1);
    if (!PUBLIC.has(name)) return send(res, 404, "Not found");
    send(res, 200, fs.readFileSync(path.join(__dirname, name)), { "Content-Type": TYPES[path.extname(name)] });
  } catch (err) {
    send(res, typeof err === "string" ? 400 : 500, { error: typeof err === "string" ? err : "Server error." });
    if (typeof err !== "string") console.error(err);
  }
}).listen(PORT, () => console.log(`NAVMARK running at http://localhost:${PORT}  (database: firing.db)`));
