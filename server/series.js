// Meetings: calls that recur (a weekly one-to-one, a Friday strategy call)
// grouped so their history reads as one thing. A capture belongs to at most
// one meeting. Grouping is automatic, by the calendar's repeating series or by
// title, and yours to correct: rename, merge two, move a capture in or out.
import { db, CALL_PLATFORMS } from "./db.js";
import "./gemini.js"; // imported past calls are captures too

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
{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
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
      sid = db.prepare(`INSERT INTO series (name, created_at) VALUES (?, ?)`).run(r.title.trim(), Date.now()).lastInsertRowid;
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
  return {
    id: s.id,
    name: s.name,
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
  db.prepare(`UPDATE series SET name = ? WHERE id = ?`).run(n, id);
  // Captures titled with the new name land here too, unless that name is another meeting's.
  db.prepare(`INSERT OR IGNORE INTO series_keys (key, series_id) VALUES (?, ?)`).run(titleKey(n), id);
}

/** Fold one meeting into another: its captures, and the names that route to it. */
export const mergeSeries = db.transaction((fromId, intoId) => {
  if (Number(fromId) === Number(intoId)) throw new Error("Pick a different meeting to merge into.");
  if (!db.prepare(`SELECT 1 FROM series WHERE id = ?`).get(intoId)) throw new Error("That meeting no longer exists.");
  db.prepare(`UPDATE meetings SET series_id = ? WHERE series_id = ?`).run(intoId, fromId);
  db.prepare(`UPDATE series_keys SET series_id = ? WHERE series_id = ?`).run(intoId, fromId);
  db.prepare(`DELETE FROM series WHERE id = ?`).run(fromId);
});

/** Move one capture into a meeting, or out of every meeting (null). It stays where you put it. */
export function placeCapture(meetingId, seriesId) {
  if (seriesId != null && !db.prepare(`SELECT 1 FROM series WHERE id = ?`).get(seriesId)) throw new Error("That meeting no longer exists.");
  db.prepare(`UPDATE meetings SET series_id = ?, series_manual = 1 WHERE id = ?`).run(seriesId ?? null, meetingId);
}

/** A new meeting from one capture, for a call that hasn't repeated yet. */
export function createSeriesFrom(meetingId) {
  const m = db.prepare(`SELECT title FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) throw new Error("No such capture.");
  const id = db.prepare(`INSERT INTO series (name, created_at) VALUES (?, ?)`).run(m.title.trim() || "Meeting", Date.now()).lastInsertRowid;
  db.prepare(`INSERT OR IGNORE INTO series_keys (key, series_id) VALUES (?, ?)`).run(titleKey(m.title), id);
  placeCapture(meetingId, id);
  return id;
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
export function seriesContext(id, question, { maxExcerpts = 60 } = {}) {
  const s = getSeries(id);
  if (!s) return null;
  const parts = [
    `Meeting: ${s.name}`,
    `${s.count} captures, ${day(s.first)} to ${day(s.last)}.${s.avgLengthMs ? ` Average length ${Math.round(s.avgLengthMs / 60000)} minutes (from ${s.timed} timed).` : ""}`,
    `Attendance: ${s.people.map((p) => `${p.name} ${p.count}/${s.count}, last ${day(p.last)}`).join("; ") || "not recorded"}`,
    "",
    "--- captures, newest first ---",
  ];
  const full = db.prepare(`SELECT summary_json FROM meetings WHERE id = ?`);
  s.captures.forEach((c, i) => {
    const row = full.get(c.id);
    const sum = row?.summary_json ? JSON.parse(row.summary_json) : {};
    const steps = db.prepare(`SELECT text, owner FROM action_items WHERE meeting_id = ?`).all(c.id);
    parts.push(
      `[#${i + 1}] ${day(c.started_at)} · "${c.title}"${c.lengthMs ? ` · ${Math.round(c.lengthMs / 60000)} min` : ""} · ${c.people.map((p) => p.name).join(", ") || "people not recorded"}`,
      ...[
        sum.headline,
        sum.tldr,
        sum.key_points?.length && `Key points: ${sum.key_points.join(" | ")}`,
        sum.decisions?.length && `Decisions: ${sum.decisions.join(" | ")}`,
        steps.length && `Next steps: ${steps.map((a) => `${a.text}${a.owner ? ` (${a.owner})` : ""}`).join(" | ")}`,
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
