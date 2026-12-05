// Sign-in and the score database live on the server (server.js, SQLite file firing.db). This file only talks to it.
const DASHBOARDS = { admin: "admin.html", user: "user.html" };

const $ = id => document.getElementById(id);

function getSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem("session"));
    if (s && typeof s.username === "string" && DASHBOARDS[s.role]) return s;
  } catch {}
  return null;
}

// Call at top of a dashboard: sends wrong/no-role visitors to the right place.
function requireRole(role) {
  const s = getSession();
  if (!s) { location.replace("index.html"); return null; }
  if (s.role !== role) { location.replace(DASHBOARDS[s.role]); return null; }
  return s;
}

function logout() {
  fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {}).finally(() => {
    try { sessionStorage.removeItem("session"); sessionStorage.removeItem("view"); sessionStorage.removeItem("adminView"); sessionStorage.removeItem("eventId"); } catch {}
    location.replace("index.html");
  });
}

// Score storage: the server database is the source of truth. A local copy (cache) keeps the pages fast; changes are sent to the server in order.
const Scores = {
  cache: [], queue: Promise.resolve(), onSync: null,
  bayConfig: {},       // extra bays of the open event
  eventFilter: null,   // Scorer dashboard: once an event is chosen, only that event's records are visible ("none" = records saved before events existed)
  all() { const f = this.eventFilter; return f ? this.cache.filter(e => f === "none" ? !e.event : e.event === f) : this.cache.slice(); },
  allRaw() { return this.cache.slice(); },
  async load() {
    const r = await fetch("/api/scores", { credentials: "same-origin" });
    if (r.status === 401) { try { sessionStorage.removeItem("session"); } catch {} location.replace("index.html"); return; }
    this.cache = await r.json();
    if (this.onSync) this.onSync();
  },
  send(method, url, body) {
    this.queue = this.queue.then(async () => {
      try {
        const r = await fetch(url, { method, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
        if (!r.ok) alert((await r.json().catch(() => ({}))).error || "The server rejected the change.");
      } catch { alert("Could not reach the server. Is it running?"); }
      await this.load();
    });
  },
  add(entry) { if (this.eventFilter && this.eventFilter !== "none") entry = { ...entry, event: this.eventFilter }; this.cache.push({ id: "tmp" + Math.random(), ts: Date.now(), ...entry }); this.send("POST", "/api/scores", { entry }); },
  update(id, patch) { this.cache = this.cache.map(e => e.id === id ? { ...e, ...patch } : e); this.send("PUT", "/api/scores/" + encodeURIComponent(id), { patch }); },
  remove(id) { this.cache = this.cache.filter(e => e.id !== id); this.send("DELETE", "/api/scores/" + encodeURIComponent(id)); },
  clear() { this.cache = []; this.send("DELETE", "/api/scores"); }
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Scoring: every record is ONE player in ONE bay.  The scorer types how many hits of each kind:
//   A (Alpha), C (Charlie), D (Delta), Plates, Missed.
//   Bays 1 and 2 (minor):  A = 5, C = 3, D = 2        Bay 3 (major):  A = 10, C = 5, D = 3
//   Plate = 5 points (every bay).   Missed shot = -5 points (deducted from the score).
//   Score = A x a + C x c + D x d + Plates x 5 - Missed x 5          Hit factor = Score / Time (sec)
// The hit factor is what ranks a firer; a firer's overall result (Top 3) = the average of their hit factors.
// Bays 1-2 are minor, Bay 3 is major (built in). An event can have extra bays (numbered 5, 6, ...) with their own point values and maximum score:
// Scores.bayConfig holds them for the open event: { 5: { A, C, D, plate, miss, max }, ... }
const BAY_VALUES = { minor: { A: 5, C: 3, D: 2 }, major: { A: 10, C: 5, D: 3 } };
const PLATE_POINTS = 5, MISS_PENALTY = 5;
const BAY_MAX = [70, 80, 150];   // maximum score in Bay 1, 2, 3 (a score can never exceed it)
const bayCfg = n => (Scores.bayConfig && Scores.bayConfig[n]) || (n >= 1 && n <= 3 ? { ...(n === 3 ? BAY_VALUES.major : BAY_VALUES.minor), plate: PLATE_POINTS, miss: MISS_PENALTY, max: BAY_MAX[n - 1] } : { ...BAY_VALUES.minor, plate: PLATE_POINTS, miss: MISS_PENALTY, max: 100 });
const bayValues = n => bayCfg(n);                 // { A, C, D, plate, miss, max }
const bayMax = n => bayCfg(n).max;
const bayName = n => (Scores.bayConfig && Scores.bayConfig[n] && Scores.bayConfig[n].name) || "Bay " + n;   // the bay's name (editable per event; default "Bay N")
const bayKind = n => n === 3 ? "major" : n <= 2 ? "minor" : "custom";
const calcPoints = (bay, c) => { const v = bayCfg(bay); return c.a * v.A + c.c * v.C + c.d * v.D + c.plates * v.plate - c.missed * v.miss; };
// The bays that hold player scores in the current view: 1, 2, 3 plus the open event's extra bays (and any extra bay present in the records). Bay 4 is the team time.
const playerBays = () => { const s = new Set([1, 2, 3]); Object.keys(Scores.bayConfig || {}).forEach(k => s.add(Number(k))); Scores.all().forEach(e => { if (isPlayerBay(e)) s.add(e.bay); }); return [...s].sort((x, y) => x - y); };
const fmt = n => Number(Number(n).toFixed(2));
// Stored fields: counts, points (= Score), time, result (= hit factor), score (= hit factor, used for ranking).
function buildScore(bay, c, time) {
  const points = calcPoints(bay, c), hf = Math.round(points / time * 100) / 100;
  return { bay, a: c.a, c: c.c, d: c.d, plates: c.plates, missed: c.missed, points, time, result: hf, score: hf };
}
const cnt = v => v == null ? "-" : v;
const isTeamTime = e => e.kind === "time" || (e.bay === 4 && !e.shooter);   // the team's Bay 4 TIME record
const isPlayerBay = e => e.bay >= 1 && !isTeamTime(e);   // a player's score in a bay (Bay 4 is one too once the event sets it up with A, C, D values)
const rankedEntries = () => Scores.all().filter(isPlayerBay);

// Teams: records that share a team name belong to one team. Per bay, the team total = all players' points added up (and their times added up).
// Time: the team's total time = every player's bay times added up (shown on the form; nothing extra to type).
// Team hit factor = every individual hit factor (points / time of each record) added up.  Team score = all points / 10.
const TEAM_SIZE = 10;
const pct = n => Number(n).toFixed(2) + "%";
function teamSummaries(entries) {
  const g = {};
  entries.filter(e => e.bay && e.team).sort((a, b) => a.ts - b.ts).forEach(e => {
    const key = e.by + "|" + e.team;   // the same team name used by two different scorers stays two separate teams
    const t = (g[key] ||= { id: key, by: e.by, name: e.teamName || e.team, group: e.group === "pair" ? "pair" : "team", ts: 0, time: 0, entries: [], b4: [] });
    if (isTeamTime(e)) { t.b4.push(e); t.bay4Time = e.teamTime; t.ts = Math.max(t.ts, e.ts); return; }   // Bay 4: the team time
    t.entries.push(e); t.name = e.teamName || t.name; t.ts = Math.max(t.ts, e.ts);
  });
  return Object.values(g).map(t => {
    const names = [...new Set(t.entries.map(e => e.shooter.trim().toLowerCase()))];
    const PB = playerBays(), bayPts = PB.map(b => t.entries.filter(e => e.bay === b).reduce((a, e) => a + e.points, 0));
    const bayTime = PB.map(b => t.entries.filter(e => e.bay === b).reduce((a, e) => a + e.time, 0));
    const total = bayPts.reduce((a, b) => a + b, 0), totalTime = bayTime.reduce((a, b) => a + b, 0);
    const complete = names.every(n => PB.every(b => t.entries.some(e => e.bay === b && e.shooter.trim().toLowerCase() === n)));
    // Team score = total points of all players / 10, whatever the number of players (a team is always divided by 10).
    const teamScore = total / (t.group === "pair" ? 2 : TEAM_SIZE);   // a team is divided by 10, a pair by 2
    const bayHF = PB.map(b => t.entries.filter(e => e.bay === b).reduce((a, e) => a + e.result, 0));   // team hit factor of each bay
    const hitFactor = t.entries.reduce((a, e) => a + e.result, 0);   // team hit factor = every individual hit factor added up
    t.time = totalTime;
    return { bay4Time: t.bay4Time, ...t, n: names.length, bays: bayPts, bayTime, total, totalTime, complete, teamScore, hitFactor, bayHF, bayNums: PB, members: [...new Set(t.entries.map(e => e.shooter.trim()))] };
  }).sort((a, b) => b.ts - a.ts);
}
// Labels that follow what is listed: all pairs -> "Pair", all teams -> "Team", a mix -> "Team / Pair".
const grpLbl = ts => ts.length && ts.every(t => t.group === "pair") ? "Pair" : ts.some(t => t.group === "pair") ? "Team / Pair" : "Team";
const scoreHdr = ts => ts.length && ts.every(t => t.group === "pair") ? "Pair score (&divide;2)" : ts.some(t => t.group === "pair") ? "Score (&divide;10 team, &divide;2 pair)" : "Team score (&divide;10)";
const pairTag = t => t.group === "pair" ? ' <small style="color:var(--accent)">Pair</small>' : "";
// Medals for the top 3 of a ranking: gold, silver, bronze beside the rank number; the row gets a matching colour.
const MEDALS = ["\u{1F947}", "\u{1F948}", "\u{1F949}"];
const rankCell = i => i < 3 ? `<td class="rk"><span class="medal m${i + 1}" title="Rank ${i + 1}">${MEDALS[i]}</span><b>${i + 1}</b></td>` : `<td class="rk"><b>${i + 1}</b></td>`;
const rowCls = i => i < 3 ? ` class="top${i + 1}"` : "";
const teamTable = (ts, withEdit, showBy) => { const rankOf = new Map(ts.filter(t => t.hitFactor != null && t.n > 0).sort((p, q) => q.hitFactor - p.hitFactor).map((t, i) => [t.id, i]));   // position by team hit factor (the Team ranking order)
  return "<table><thead><tr><th>" + grpLbl(ts) + "</th><th>Players</th>" + playerBays().map(b => `<th>${esc(bayName(b))}</th>`).join("") + "<th>Total points</th><th>" + scoreHdr(ts) + "</th><th>Total time</th><th>Team time</th><th>Team hit factor</th><th>Date</th>" + (withEdit ? "<th class='act'>Actions</th>" : "") + "</tr></thead><tbody>" +
  ts.slice().sort((p, q) => { const rp = rankOf.get(p.id), rq = rankOf.get(q.id); return rp !== undefined && rq !== undefined ? rp - rq : rp !== undefined ? -1 : rq !== undefined ? 1 : q.ts - p.ts; })   // best first (rank 1 on top); teams without a rank follow, newest first
    .map(t => { const r = rankOf.get(t.id); return `<tr${r < 3 ? rowCls(r) : ""}><td>${r < 3 ? `<span class="medal m${r + 1}" title="Rank ${r + 1}">${MEDALS[r]}</span>` : ""}<b>${esc(t.name)}</b>${pairTag(t)}${showBy ? `<br><small style="color:var(--muted)">by ${esc(t.by || "-")}</small>` : ""}</td><td>${t.n}</td>${t.bays.map((v, i) => `<td>${fmt(v)}<br><small style="color:var(--muted)">HF ${fmt(t.bayHF[i])}</small></td>`).join("")}<td><b>${fmt(t.total)}</b></td><td><b>${t.teamScore == null ? "-" : fmt(t.teamScore)}</b></td><td>${t.time > 0 ? fmt(t.time) + "s" : "-"}</td><td>${t.bay4Time > 0 ? fmt(t.bay4Time) + "s" : "-"}</td><td><b>${t.hitFactor == null ? "-" : fmt(t.hitFactor)}</b></td><td>${dateCell(t.ts)}</td>${withEdit ? `<td class="act"><button class="edit" data-teamedit="${esc(t.id)}">Edit</button><button class="danger" data-delteam="${esc(t.id)}">Delete</button></td>` : ""}</tr>`; }).join("") + "</tbody></table>"; };
// Team ranking: highest team hit factor first.
const teamRanking = (ts, canDel) => { const r = ts.filter(t => t.hitFactor != null && t.n > 0).sort((a, b) => b.hitFactor - a.hitFactor);
  return r.length ? "<table><thead><tr><th>Rank</th><th>" + grpLbl(r) + "</th><th>Total points</th><th>Total time</th><th>Team time</th><th>" + grpLbl(r) + " hit factor</th><th>" + scoreHdr(r) + "</th>" + (canDel ? "<th class='act'>Actions</th>" : "") + "</tr></thead><tbody>" +
    r.map((t, i) => `<tr${rowCls(i)}>${rankCell(i)}<td>${esc(t.name)}</td><td>${fmt(t.total)}</td><td>${fmt(t.time)}s</td><td>${t.bay4Time > 0 ? fmt(t.bay4Time) + "s" : "-"}</td><td><b>${fmt(t.hitFactor)}</b></td><td>${fmt(t.teamScore)}</td>${canDel ? `<td class="act">${canDel(t) ? `<button class="danger" data-delteam="${esc(t.id)}">Delete</button>` : ""}</td>` : ""}</tr>`).join("") + "</tbody></table>"
    : '<p class="empty">No ranked teams yet. Teams are ranked by team hit factor = all the individual hit factors added up.</p>'; };
// "Final team score" view: for each bay, the team's total points and total time (every player's points / times added up).
const teamFinalTable = ts => { const r = ts.slice().sort((a, b) => (b.hitFactor ?? -Infinity) - (a.hitFactor ?? -Infinity));
  return r.length ? "<table><thead><tr><th>" + grpLbl(r) + "</th><th>Players</th>" + playerBays().map(b => `<th>${esc(bayName(b))} points</th><th>${esc(bayName(b))} time</th>`).join("") + "<th>Total points</th><th>Total time</th><th>Team time</th><th>" + grpLbl(r) + " hit factor</th><th>" + scoreHdr(r) + "</th></tr></thead><tbody>" +
    r.map(t => `<tr><td><b>${esc(t.name)}</b></td><td>${t.n}</td>${t.bays.map((_, i) => `<td>${fmt(t.bays[i])}</td><td>${fmt(t.bayTime[i])}s</td>`).join("")}<td><b>${fmt(t.total)}</b></td><td><b>${fmt(t.totalTime)}s</b></td><td><b>${t.bay4Time > 0 ? fmt(t.bay4Time) + "s" : "-"}</b></td><td><b>${t.hitFactor == null ? "-" : fmt(t.hitFactor)}</b></td><td>${fmt(t.teamScore)}</td></tr>`).join("") + "</tbody></table>"
    : '<p class="empty">No team entries yet.</p>'; };

// Pair ranking (Leaderboard): the pairs ranked by their pair hit factor (both players\' hit factors added up), with medals for the top 3.
const pairRanking = ts => { const r = ts.filter(t => t.group === "pair" && t.n > 0 && t.hitFactor != null).sort((x, y) => y.hitFactor - x.hitFactor);
  return r.length ? "<table><thead><tr><th>Rank</th><th>Pair</th><th>Players</th><th>Total score</th><th>Total time</th><th>Pair hit factor</th></tr></thead><tbody>" +
    r.map((t, i) => `<tr${(rowCls(i) || " class=\"\"").replace(/class="([^"]*)"/, 'class="$1 clickrow"')} data-pair="${esc(t.id)}" tabindex="0" title="Click to see the shooters' information">${rankCell(i)}<td><b>${esc(t.name)}</b></td><td>${t.members.map(esc).join(" &amp; ")}</td><td>${fmt(t.total)}</td><td>${fmt(t.totalTime)}s</td><td><b>${fmt(t.hitFactor)}</b></td></tr>`).join("") + "</tbody></table>"
    : '<p class="empty">No pairs yet. Choose <b>Pair</b> as the entry type when recording a score.</p>'; };
// "Ranking per bay": for each bay, the teams ranked by that bay's team hit factor (every player's hit factor in the bay added up).
const teamBayRows = (ts, bay) => ts.map(t => {
    const es = t.entries.filter(e => e.bay === bay);
    return es.length ? { name: t.name, n: new Set(es.map(e => e.shooter.trim().toLowerCase())).size, points: t.bays[t.bayNums.indexOf(bay)], time: t.bayTime[t.bayNums.indexOf(bay)], hf: t.bayHF[t.bayNums.indexOf(bay)] } : null;
}).filter(Boolean).sort((x, y) => y.hf - x.hf);
// Team time ranking (the team's Bay 4 time): the FASTEST time ranks first.
const teamBay4Rows = ts => ts.filter(t => t.bay4Time > 0).map(t => ({ name: t.name, n: t.n, time: t.bay4Time })).sort((x, y) => x.time - y.time);
const teamBay4Ranking = ts => { const rows = teamBay4Rows(ts);
  return rows.length ? "<table><thead><tr><th>Rank</th><th>" + grpLbl(ts) + "</th><th>Players</th><th>Team time</th></tr></thead><tbody>" +
    rows.map((r, i) => `<tr${rowCls(i)}>${rankCell(i)}<td>${esc(r.name)}</td><td>${r.n || "-"}</td><td><b>${fmt(r.time)}s</b></td></tr>`).join("") + "</tbody></table>" +
    '<p class="empty" style="margin-top:10px">The team\'s time (Bay 4 time): the fastest time ranks first.</p>'
    : '<p class="empty">No team times yet.</p>'; };
const teamBayRanking = (ts, bay) => {
  const rows = teamBayRows(ts, bay);
  return (rows.length
    ? "<table><thead><tr><th>Rank</th><th>" + grpLbl(ts) + "</th><th>Players</th><th>Total score</th><th>Total time</th><th>" + grpLbl(ts) + " hit factor</th></tr></thead><tbody>" +
      rows.map((r, i) => `<tr${rowCls(i)}>${rankCell(i)}<td>${esc(r.name)}</td><td>${r.n}</td><td>${fmt(r.points)}</td><td>${fmt(r.time)}s</td><td><b>${fmt(r.hf)}</b></td></tr>`).join("") + "</tbody></table>"
    : '<p class="empty">No Bay ' + bay + ' scores yet.</p>');
};

// Date cell: date on the first line, time on the second.
const dateCell = ts => { const d = new Date(ts); return `${d.toLocaleDateString()}<small class="dt">${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</small>`; };
