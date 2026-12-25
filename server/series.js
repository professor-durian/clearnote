// Meetings: calls that recur (a weekly one-to-one, a Friday strategy call)
// grouped so their history reads as one thing. A capture belongs to at most
// one meeting. Grouping is automatic, by the calendar's repeating series or by
// title, and yours to correct: rename, merge two, move a capture in or out.
import { randomUUID } from "node:crypto";
import { db, CALL_PLATFORMS } from "./db.js";
import "./gemini.js"; // imported past calls are captures too
import { seriesDynamics } from "./dynamics.js";

db.exec(`
CREATE TABLE IF NOT EXISTS series (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- What routes a capture to a meeting: 'title:<normalised title>' or
-- 'cal:<calendar series id>'. Merging moves keys, so both names keep landing.
CREATE TABLE IF NOT EXISTS series_keys (
  key TEXT PRIMARY KEY,
  series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE
);
`);
db.exec(`CREATE TABLE IF NOT EXISTS series_merged (from_uid TEXT PRIMARY KEY, into_uid TEXT NOT NULL)`);
{
  // What lets two computers agree which meeting is which: ids are local, uids travel.
  const sc = db.prepare(`PRAGMA table_info(series)`).all().map((c) => c.name);
  if (!sc.includes("uid")) db.exec(`ALTER TABLE series ADD COLUMN uid TEXT`);
  if (!sc.includes("name_at")) db.exec(`ALTER TABLE series ADD COLUMN name_at INTEGER NOT NULL DEFAULT 0`);
  // A summary across the meeting's captures, written when you ask for one.
  if (!sc.includes("summary_json")) db.exec(`ALTER TABLE series ADD COLUMN summary_json TEXT`);
  if (!sc.includes("summary_at")) db.exec(`ALTER TABLE series ADD COLUMN summary_at INTEGER`);
  // Your own instructions for how this meeting's calls are summarised.
  if (!sc.includes("summary_style")) db.exec(`ALTER TABLE series ADD COLUMN summary_style TEXT`);
  if (!sc.includes("summary_style_at")) db.exec(`ALTER TABLE series ADD COLUMN summary_style_at INTEGER NOT NULL DEFAULT 0`);
  for (const r of db.prepare(`SELECT id FROM series WHERE uid IS NULL`).all()) db.prepare(`UPDATE series SET uid = ? WHERE id = ?`).run(randomUUID(), r.id);
}
{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  if (!cols.includes("series_at")) db.exec(`ALTER TABLE meetings ADD COLUMN series_at INTEGER`); // when you placed it by hand
  if (!cols.includes("series_id")) db.exec(`ALTER TABLE meetings ADD COLUMN series_id INTEGER`);
  // 1 = you placed (or removed) this capture by hand; grouping leaves it alone.
  if (!cols.includes("series_manual")) db.exec(`ALTER TABLE meetings ADD COLUMN series_manual INTEGER NOT NULL DEFAULT 0`);
}

export const titleKey = (title) =>
  `title:${String(title || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()}`;

const CALLS = CALL_PLATFORMS.map((p) => `'${p}'`).join(",");

/** Put every call that isn't hand-placed into its meeting. Cheap; safe to run often. */
export const groupRound = db.transaction(() => {
  const rows = db
    .prepare(
      `SELECT m.id, m.title, m.series_id, e.recurring_event_id AS cal
         FROM meetings m LEFT JOIN calendar_events e ON e.id = m.calendar_event_id
        WHERE m.platform IN (${CALLS}) AND m.series_manual = 0 AND m.status != 'live'
        ORDER BY m.started_at`,
    )
    .all();
  const keyOf = db.prepare(`SELECT series_id FROM series_keys WHERE key = ?`);
  const addKey = db.prepare(`INSERT OR IGNORE INTO series_keys (key, series_id) VALUES (?, ?)`);
  const place = db.prepare(`UPDATE meetings SET series_id = ? WHERE id = ?`);
  const byTitle = new Map();
  for (const r of rows) {
    const k = titleKey(r.title);
    if (k === "title:") continue;
    byTitle.set(k, (byTitle.get(k) || 0) + 1);
  }
  let changed = 0;
  for (const r of rows) {
    const tk = titleKey(r.title);
    const ck = r.cal ? `cal:${r.cal}` : null;
    let sid = (ck && keyOf.get(ck)?.series_id) || (tk !== "title:" && keyOf.get(tk)?.series_id) || null;
    // A new meeting once a title has happened twice, or the calendar says it repeats.
    if (!sid && tk !== "title:" && (byTitle.get(tk) >= 2 || ck)) {
      sid = db.prepare(`INSERT INTO series (name, created_at, uid) VALUES (?, ?, ?)`).run(r.title.trim(), Date.now(), randomUUID()).lastInsertRowid;
    }
    if (!sid) continue;
    if (tk !== "title:") addKey.run(tk, sid);
    if (ck) addKey.run(ck, sid);
    if (r.series_id !== sid) {
      place.run(sid, r.id);
      changed++;
    }
  }
  // A meeting left with no captures and made automatically has nothing to show.
  db.exec(`DELETE FROM series WHERE id NOT IN (SELECT series_id FROM meetings WHERE series_id IS NOT NULL)`);
  return changed;
});

const lengthOf = (m) => (m.ended_at && m.ended_at > m.started_at ? m.ended_at - m.started_at : null);

function peopleOf(ids) {
  if (!ids.length) return {};
  const out = {};
  const rows = db
    .prepare(
      `SELECT mp.meeting_id, p.id, p.name FROM meeting_people mp JOIN people p ON p.id = mp.person_id
        WHERE mp.meeting_id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids);
  for (const r of rows) (out[r.meeting_id] ||= []).push({ id: r.id, name: r.name });
  return out;
}

function captures(seriesId) {
  return db
    .prepare(
      `SELECT id, title, platform, platform_label, started_at, ended_at, summary_json, gemini_doc_id, record_type
         FROM meetings WHERE series_id = ? ORDER BY started_at DESC`,
    )
    .all(seriesId);
}

/** A meeting's next steps not yet done, newest capture first, each with the last word on it. */
function openStepsOf(rows, max = 60) {
  if (!rows.length) return [];
  const at = new Map(rows.map((r) => [r.id, r]));
  return db
    .prepare(
      `SELECT a.id, a.meeting_id, a.text, a.owner, a.due, a.followup_json FROM action_items a
         JOIN meetings m ON m.id = a.meeting_id
        WHERE a.done = 0 AND a.meeting_id IN (${rows.map(() => "?").join(",")})
        ORDER BY m.started_at DESC, a.id LIMIT ?`,
    )
    .all(...rows.map((r) => r.id), max)
    .map(({ followup_json, ...a }) => {
      let f = null;
      try {
        f = followup_json ? JSON.parse(followup_json) : null;
      } catch {
        f = null;
      }
      const src = f?.from ? at.get(f.from) : null;
      return {
        ...a,
        capturedAt: at.get(a.meeting_id)?.started_at ?? null,
        followup: f ? { status: f.status, note: f.note, at: f.at, from: src ? f.from : null, fromAt: src?.started_at ?? null } : null,
      };
    });
}

/** Everything about one meeting: its captures, who comes, how long it runs. */
export function getSeries(id) {
  const s = db.prepare(`SELECT * FROM series WHERE id = ?`).get(id);
  if (!s) return null;
  const rows = captures(id);
  const who = peopleOf(rows.map((r) => r.id));
  const lengths = rows.map(lengthOf).filter((n) => n && n < 6 * 3600_000);
  const attend = new Map();
  for (const r of rows)
    for (const p of who[r.id] || []) {
      const a = attend.get(p.id) || { id: p.id, name: p.name, count: 0, last: 0, first: Infinity };
      a.count++;
      a.last = Math.max(a.last, r.started_at);
      a.first = Math.min(a.first, r.started_at);
      attend.set(p.id, a);
    }
  // How often it's held: the usual gap between one capture and the next.
  const gaps = rows.slice(0, -1).map((r, i) => (r.started_at - rows[i + 1].started_at) / 864e5).filter((g) => g > 0.5).sort((a, b) => a - b);
  const steps = rows.length
    ? db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(done = 0), 0) open FROM action_items WHERE meeting_id IN (${rows.map(() => "?").join(",")})`).get(...rows.map((r) => r.id))
    : { n: 0, open: 0 };
  let summary = null;
  if (s.summary_json) {
    try {
      summary = { ...JSON.parse(s.summary_json), at: s.summary_at };
    } catch {
      summary = null;
    }
  }
  return {
    id: s.id,
    name: s.name,
    summaryStyle: s.summary_style || "",
    summary,
    newSince: summary ? rows.filter((r) => r.started_at > (summary.through || 0)).length : 0,
    everyDays: gaps.length >= 2 ? gaps[Math.floor(gaps.length / 2)] : null,
    minLengthMs: lengths.length ? Math.min(...lengths) : null,
    maxLengthMs: lengths.length ? Math.max(...lengths) : null,
    totalMs: lengths.reduce((a, b) => a + b, 0),
    steps: steps.n,
    openSteps: steps.open,
    openStepList: openStepsOf(rows),
    count: rows.length,
    first: rows.at(-1)?.started_at || null,
    last: rows[0]?.started_at || null,
    avgLengthMs: lengths.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : null,
    timed: lengths.length,
    titles: [...new Set(rows.map((r) => r.title))],
    people: [...attend.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    captures: rows.map((r) => {
      const sum = r.summary_json ? JSON.parse(r.summary_json) : null;
      return {
        id: r.id,
        title: r.title,
        platformLabel: r.platform_label,
        started_at: r.started_at,
        lengthMs: lengthOf(r),
        about: sum?.headline || sum?.tldr || "",
        people: who[r.id] || [],
      };
    }),
  };
}

export function listSeries() {
  return db
    .prepare(`SELECT id FROM series`)
    .all()
    .map((r) => {
      const s = getSeries(r.id);
      return { id: s.id, name: s.name, count: s.count, first: s.first, last: s.last, avgLengthMs: s.avgLengthMs, people: s.people.slice(0, 6), titles: s.titles };
    })
    .filter((s) => s.count)
    .sort((a, b) => b.last - a.last);
}

export function renameSeries(id, name) {
  const n = String(name || "").trim();
  if (!n) throw new Error("A meeting needs a name.");
  db.prepare(`UPDATE series SET name = ?, name_at = ? WHERE id = ?`).run(n, Date.now(), id);
  // Captures titled with the new name land here too, unless that name is another meeting's.
  db.prepare(`INSERT OR IGNORE INTO series_keys (key, series_id) VALUES (?, ?)`).run(titleKey(n), id);
}

/** How this meeting's calls are to be summarised, in your words. Empty clears it. */
export function setSeriesStyle(id, text) {
  const t = String(text || "").trim().slice(0, 4000);
  db.prepare(`UPDATE series SET summary_style = ?, summary_style_at = ? WHERE id = ?`).run(t || null, Date.now(), id);
}

/** The instructions that apply to one capture: its meeting's, or none. */
export const styleFor = (meetingId) =>
  db.prepare(`SELECT s.summary_style v FROM meetings m JOIN series s ON s.id = m.series_id WHERE m.id = ?`).get(meetingId)?.v || "";

/** Fold one meeting into another: its captures, and the names that route to it. */
export const mergeSeries = db.transaction((fromId, intoId) => {
  if (Number(fromId) === Number(intoId)) throw new Error("Pick a different meeting to merge into.");
  if (!db.prepare(`SELECT 1 FROM series WHERE id = ?`).get(intoId)) throw new Error("That meeting no longer exists.");
  const uid = (id) => db.prepare(`SELECT uid FROM series WHERE id = ?`).get(id)?.uid;
  // Remembered, so your other computers fold the same two together.
  if (uid(fromId) && uid(intoId)) db.prepare(`INSERT OR REPLACE INTO series_merged (from_uid, into_uid) VALUES (?, ?)`).run(uid(fromId), uid(intoId));
  db.prepare(`UPDATE meetings SET series_id = ? WHERE series_id = ?`).run(intoId, fromId);
  db.prepare(`UPDATE series_keys SET series_id = ? WHERE series_id = ?`).run(intoId, fromId);
  // Summary instructions come along when the meeting kept has none of its own.
  const style = db.prepare(`SELECT summary_style v FROM series WHERE id = ?`).get(fromId)?.v;
  if (style && !db.prepare(`SELECT summary_style v FROM series WHERE id = ?`).get(intoId)?.v) setSeriesStyle(intoId, style);
  db.prepare(`DELETE FROM series WHERE id = ?`).run(fromId);
});

/** Move one capture into a meeting, or out of every meeting (null). It stays where you put it. */
export function placeCapture(meetingId, seriesId) {
  if (seriesId != null && !db.prepare(`SELECT 1 FROM series WHERE id = ?`).get(seriesId)) throw new Error("That meeting no longer exists.");
  db.prepare(`UPDATE meetings SET series_id = ?, series_manual = 1, series_at = ? WHERE id = ?`).run(seriesId ?? null, Date.now(), meetingId);
}

/** A new meeting from one capture, for a call that hasn't repeated yet. */
export function createSeriesFrom(meetingId) {
  const m = db.prepare(`SELECT title FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) throw new Error("No such capture.");
  const id = db.prepare(`INSERT INTO series (name, created_at, uid) VALUES (?, ?, ?)`).run(m.title.trim() || "Meeting", Date.now(), randomUUID()).lastInsertRowid;
  db.prepare(`INSERT OR IGNORE INTO series_keys (key, series_id) VALUES (?, ?)`).run(titleKey(m.title), id);
  placeCapture(meetingId, id);
  return id;
}

/**
 * Next steps still open from earlier captures of the same meeting, newest
 * first: what the next call's summary is asked to check. One this capture
 * itself ticked off (on an earlier summary of it) counts as open, so writing
 * the summary again reports on it again.
 */
export function earlierOpenSteps(meetingId, { captures = 8, max = 40 } = {}) {
  const m = db.prepare(`SELECT series_id, started_at FROM meetings WHERE id = ?`).get(meetingId);
  if (!m?.series_id) return [];
  return db
    .prepare(
      `SELECT a.id, a.text, a.owner, a.due, a.done, a.followup_json, c.started_at
         FROM action_items a JOIN meetings c ON c.id = a.meeting_id
        WHERE c.id IN (SELECT id FROM meetings WHERE series_id = ? AND started_at < ? AND id != ? ORDER BY started_at DESC LIMIT ?)
        ORDER BY c.started_at DESC, a.id`,
    )
    .all(m.series_id, m.started_at, meetingId, captures)
    .map((r) => {
      let f = null;
      try {
        f = r.followup_json ? JSON.parse(r.followup_json) : null;
      } catch {
        f = null;
      }
      const mine = f?.from === meetingId;
      if (r.done && !(mine && f.ticked)) return null;
      if (f?.status === "dropped" && !mine) return null;
      return { id: r.id, text: r.text, owner: r.owner, due: r.due, day: day(r.started_at), note: !mine && f?.status === "still_open" ? f.note : null };
    })
    .filter(Boolean)
    .slice(0, max);
}

export const seriesOf = (meetingId) => {
  const r = db.prepare(`SELECT s.id, s.name FROM meetings m JOIN series s ON s.id = m.series_id WHERE m.id = ?`).get(meetingId);
  return r || null;
};

const clock = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
const day = (t) => new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

/**
 * What a question about one meeting is answered from: every capture's facts and
 * summary, plus the transcript lines (from these captures only) that match the
 * question's words. Returns { text, captures, excerpts }.
 */
/** Who speaks how much across a meeting's captures. Reads every transcript, so it is asked for separately. */
export function seriesSpeaking(id) {
  const s = getSeries(id);
  return s ? seriesDynamics(s.captures) : null;
}

/** Keep a summary written across the meeting's captures. `through` is the newest capture it covers. */
export function saveSeriesSummary(id, summary) {
  const at = Date.now();
  db.prepare(`UPDATE series SET summary_json = ?, summary_at = ? WHERE id = ?`).run(JSON.stringify(summary), at, id);
  return at;
}

const pct = (x) => `${Math.round(x * 100)}%`;

export function seriesContext(id, question, { maxExcerpts = 60, maxCaptures = 80 } = {}) {
  const s = getSeries(id);
  if (!s) return null;
  const speaking = seriesDynamics(s.captures);
  const left = Math.max(0, s.captures.length - maxCaptures);
  s.captures = s.captures.slice(0, maxCaptures);
  const parts = [
    `Meeting: ${s.name}`,
    `${s.count} captures, ${day(s.first)} to ${day(s.last)}.${s.avgLengthMs ? ` Average length ${Math.round(s.avgLengthMs / 60000)} minutes (from ${s.timed} timed).` : ""}`,
    `Attendance: ${s.people.map((p) => `${p.name} ${p.count}/${s.count}, last ${day(p.last)}`).join("; ") || "not recorded"}`,
    ...(speaking.counted
      ? [
          `Average share of the talking, counted from transcripts of ${speaking.counted} captures: ${speaking.speakers
            .slice(0, 12)
            .map((p) => `${p.self ? "the owner" : p.name} ${pct(p.share)} over ${p.calls}`)
            .join("; ")}`,
        ]
      : []),
    ...(left ? [`Only the newest ${maxCaptures} captures are listed below; ${left} older ones are left out.`] : []),
    "",
    "--- captures, newest first ---",
  ];
  const full = db.prepare(`SELECT summary_json FROM meetings WHERE id = ?`);
  s.captures.forEach((c, i) => {
    const row = full.get(c.id);
    const sum = row?.summary_json ? JSON.parse(row.summary_json) : {};
    const steps = db.prepare(`SELECT text, owner, done, followup_json FROM action_items WHERE meeting_id = ?`).all(c.id);
    // What a later call said about a step, so the overview doesn't list a dropped one as open.
    const heard = (a) => {
      try {
        const f = a.followup_json ? JSON.parse(a.followup_json) : null;
        return f && f.status !== "done" ? ` [${f.status === "dropped" ? "dropped" : "still open"}${f.note ? `: ${f.note}` : ""}]` : "";
      } catch {
        return "";
      }
    };
    parts.push(
      `[#${i + 1}] ${day(c.started_at)} · "${c.title}"${c.lengthMs ? ` · ${Math.round(c.lengthMs / 60000)} min` : ""} · ${c.people.map((p) => p.name).join(", ") || "people not recorded"}`,
      ...[
        sum.headline,
        sum.tldr,
        sum.key_points?.length && `Key points: ${sum.key_points.join(" | ")}`,
        sum.decisions?.length && `Decisions: ${sum.decisions.join(" | ")}`,
        steps.length && `Next steps: ${steps.map((a) => `${a.text}${a.owner ? ` (${a.owner})` : ""}${a.done ? " [done]" : heard(a)}`).join(" | ")}`,
      ]
        .filter(Boolean)
        .map((l) => `  ${l}`),
    );
    if (!sum.headline && !sum.tldr) parts.push("  (no summary)");
  });

  // Transcript lines from these captures that share the question's words.
  const words = [...new Set(String(question || "").toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])].filter((w) => !STOP.has(w)).slice(0, 12);
  let excerpts = [];
  if (words.length) {
    const ids = s.captures.map((c) => c.id);
    try {
      excerpts = db
        .prepare(
          `SELECT sg.meeting_id, sg.speaker, sg.text, sg.start_ms FROM segments_fts f
             JOIN segments sg ON sg.id = f.rowid
            WHERE segments_fts MATCH ? AND sg.meeting_id IN (${ids.map(() => "?").join(",")})
            ORDER BY bm25(segments_fts) LIMIT ?`,
        )
        .all(words.map((w) => `"${w}"*`).join(" OR "), ...ids, maxExcerpts);
    } catch {
      excerpts = [];
    }
  }
  if (excerpts.length) {
    const n = new Map(s.captures.map((c, i) => [c.id, i + 1]));
    parts.push("", "--- transcript lines that match the question ---");
    for (const e of excerpts) parts.push(`[#${n.get(e.meeting_id)} ${clock(e.start_ms)}] ${e.speaker}: ${e.text}`);
  }
  return { text: parts.join("\n"), captures: s.captures, excerpts: excerpts.length };
}

const STOP = new Set("what when where which about there their they them this that with from have were would could should does did last time meeting meetings discussed discuss talk talked said someone anyone think".split(" "));

// ------------------------------------------------------------------ shared between computers

/** This computer's meetings, in the form that travels: uids, not local ids. */
export function seriesShared() {
  const list = db.prepare(`SELECT id, uid, name, name_at, created_at, summary_json, summary_at, summary_style, summary_style_at FROM series`).all().map((r) => ({
    uid: r.uid,
    name: r.name,
    nameAt: r.name_at,
    createdAt: r.created_at,
    summary: r.summary_json ? { v: r.summary_json, at: r.summary_at || 0 } : null,
    // Sent only once set (or cleared) by hand; "" with a time means cleared.
    ...(r.summary_style_at ? { style: { v: r.summary_style || "", at: r.summary_style_at } } : {}),
    keys: db.prepare(`SELECT key FROM series_keys WHERE series_id = ? ORDER BY key`).all(r.id).map((k) => k.key),
  }));
  const merged = Object.fromEntries(db.prepare(`SELECT from_uid, into_uid FROM series_merged`).all().map((r) => [r.from_uid, r.into_uid]));
  const placed = {};
  for (const r of db
    .prepare(`SELECT m.id, m.series_at, s.uid FROM meetings m LEFT JOIN series s ON s.id = m.series_id WHERE m.series_manual = 1`)
    .all())
    placed[r.id] = { uid: r.uid || null, at: r.series_at || 0 };
  return { list, merged, placed };
}

const follow = (merged, uid) => {
  for (let i = 0; i < 20 && merged[uid]; i++) uid = merged[uid];
  return uid;
};

/**
 * Combine two computers' meetings. Each keeps what it has; a name goes to
 * whichever was renamed last; two meetings that claim the same title or
 * calendar series become one (the older one stays).
 */
export function mergeShared(a, b) {
  const merged = { ...(a?.merged || {}), ...(b?.merged || {}) };
  const byUid = new Map();
  for (const s of [...(a?.list || []), ...(b?.list || [])]) {
    const uid = follow(merged, s.uid);
    const cur = byUid.get(uid);
    if (!cur) byUid.set(uid, { uid, name: s.name, nameAt: s.nameAt || 0, createdAt: s.createdAt || 0, summary: s.summary || null, ...(s.style ? { style: s.style } : {}), keys: [...(s.keys || [])] });
    else {
      if (s.style && (s.style.at || 0) > (cur.style?.at || 0)) cur.style = s.style;
      // The summary written last is the one both computers show.
      if (s.summary && (s.summary.at || 0) > (cur.summary?.at || 0)) cur.summary = s.summary;
      if ((s.nameAt || 0) > cur.nameAt) Object.assign(cur, { name: s.name, nameAt: s.nameAt });
      cur.createdAt = Math.min(cur.createdAt || Infinity, s.createdAt || Infinity) || 0;
      cur.keys = [...new Set([...cur.keys, ...(s.keys || [])])];
    }
  }
  // One key, one meeting: the older meeting keeps it and takes the other in.
  let again = true;
  while (again) {
    again = false;
    const owner = new Map();
    for (const s of [...byUid.values()].sort((x, y) => x.createdAt - y.createdAt || (x.uid < y.uid ? -1 : 1))) {
      for (const k of s.keys) {
        const o = owner.get(k);
        if (!o) owner.set(k, s);
        else if (o !== s) {
          merged[s.uid] = o.uid;
          if (s.nameAt > o.nameAt) Object.assign(o, { name: s.name, nameAt: s.nameAt });
          if (s.style && (s.style.at || 0) > (o.style?.at || 0)) o.style = s.style;
          o.keys = [...new Set([...o.keys, ...s.keys])];
          byUid.delete(s.uid);
          again = true;
          break;
        }
      }
      if (again) break;
    }
  }
  const placed = { ...(a?.placed || {}) };
  for (const [id, p] of Object.entries(b?.placed || {})) if (!placed[id] || (p.at || 0) > (placed[id].at || 0)) placed[id] = p;
  for (const p of Object.values(placed)) if (p.uid) p.uid = follow(merged, p.uid);
  const list = [...byUid.values()].map((s) => ({ ...s, keys: s.keys.sort() })).sort((x, y) => (x.uid < y.uid ? -1 : 1));
  return { list, merged, placed };
}

/** Make this computer's meetings match the combined set. */
export const applyShared = db.transaction((shared) => {
  const idOf = (uid) => db.prepare(`SELECT id FROM series WHERE uid = ?`).get(uid)?.id;
  for (const [from, to] of Object.entries(shared.merged || {})) {
    const into = follow(shared.merged, to);
    const f = idOf(from);
    if (!f) continue;
    const t = idOf(into);
    if (t) {
      db.prepare(`UPDATE meetings SET series_id = ? WHERE series_id = ?`).run(t, f);
      db.prepare(`UPDATE series_keys SET series_id = ? WHERE series_id = ?`).run(t, f);
      db.prepare(`DELETE FROM series WHERE id = ?`).run(f);
    } else db.prepare(`UPDATE series SET uid = ? WHERE id = ?`).run(into, f);
    db.prepare(`INSERT OR REPLACE INTO series_merged (from_uid, into_uid) VALUES (?, ?)`).run(from, into);
  }
  for (const s of shared.list || []) {
    let id = idOf(s.uid);
    if (!id) id = db.prepare(`INSERT INTO series (name, created_at, uid, name_at) VALUES (?, ?, ?, ?)`).run(s.name, s.createdAt || Date.now(), s.uid, s.nameAt || 0).lastInsertRowid;
    else db.prepare(`UPDATE series SET name = ?, name_at = ?, created_at = MIN(created_at, ?) WHERE id = ?`).run(s.name, s.nameAt || 0, s.createdAt || Date.now(), id);
    if (s.summary) db.prepare(`UPDATE series SET summary_json = ?, summary_at = ? WHERE id = ? AND COALESCE(summary_at, 0) < ?`).run(s.summary.v, s.summary.at, id, s.summary.at);
    // Only a newer one replaces what is here: a computer on older code sends none, and that clears nothing.
    if (s.style) db.prepare(`UPDATE series SET summary_style = ?, summary_style_at = ? WHERE id = ? AND summary_style_at < ?`).run(s.style.v || null, s.style.at, id, s.style.at);
    for (const k of s.keys || []) db.prepare(`INSERT INTO series_keys (key, series_id) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET series_id = excluded.series_id`).run(k, id);
  }
  for (const [meetingId, p] of Object.entries(shared.placed || {})) {
    const m = db.prepare(`SELECT series_at FROM meetings WHERE id = ?`).get(meetingId);
    if (!m || (m.series_at || 0) >= (p.at || 0)) continue;
    const sid = p.uid ? idOf(p.uid) : null;
    if (p.uid && !sid) continue;
    db.prepare(`UPDATE meetings SET series_id = ?, series_manual = 1, series_at = ? WHERE id = ?`).run(sid ?? null, p.at, meetingId);
  }
  groupRound();
});
