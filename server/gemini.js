// Google Meet's own notes ("Notes by Gemini"), linked to the calls they belong
// to. Meet writes one Doc per call into your Drive, named
//   "<event title> - 2026/12/22 13:01 GMT+07:00 - Notes by Gemini".
// ClearNote finds them (this needs read access to your Drive, asked for
// separately), matches each to its capture by time, and keeps Gemini's summary
// as one of the capture's summary versions. Nothing here calls an AI: the
// summary was already written, for free, by Meet.
//
// With "import past calls" on, a Gemini Doc with no capture becomes one: the
// call's date, title, people and summary, without a transcript or audio.

import { createHash } from "node:crypto";
import { db, linkMeetingToEvent, candidateEvents } from "./db.js";
import * as config from "./config.js";
import { call, DRIVE, docUrl } from "./drive.js";
import { connectionStatus } from "./google.js";
import { pickMatch } from "./matching.js";
import "./rules.js"; // the rule column on meetings

db.exec(`
CREATE TABLE IF NOT EXISTS gemini_notes (
  file_id     TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  title       TEXT,
  started_at  INTEGER,          -- the call's start, from the Doc's name
  created_at  INTEGER,          -- when Meet wrote the Doc (about when the call ended)
  modified_at INTEGER,
  meeting_id  TEXT,             -- the capture it belongs to
  parsed_json TEXT,             -- {summary, actionItems, attendees}
  fetched_at  INTEGER
);
`);
db.exec(`CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)`);
{
  const have = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  // The Gemini Doc for a capture. Kept on the meeting so it syncs to your other computers.
  if (!have.includes("gemini_doc_id")) db.exec(`ALTER TABLE meetings ADD COLUMN gemini_doc_id TEXT`);
}

const NAME = /^(.*?)\s+-\s+(\d{4})\/(\d{2})\/(\d{2})\s+(\d{1,2}):(\d{2})\s+(?:GMT|UTC)([+-]\d{1,2})(?::?(\d{2}))?\s+-\s+Notes by Gemini\s*$/i;

/** "Matteo / Scott - 2026/12/22 13:01 GMT+07:00 - Notes by Gemini" → {title, startedAt}. */
export function parseName(name) {
  const m = NAME.exec(String(name || ""));
  if (!m) return null;
  const [, title, y, mo, d, h, mi, offH, offM = "0"] = m;
  const offset = (Math.abs(Number(offH)) * 60 + Number(offM)) * (offH.startsWith("-") ? -1 : 1);
  const startedAt = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)) - offset * 60_000;
  return { title: title.trim(), startedAt };
}

const clean = (s) =>
  String(s || "")
    .replace(/\\([\[\]()*_#<>.!-])/g, "$1") // markdown escapes
    .replace(/\*\*|\*|__/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links: keep the text
    .replace(/\s+/g, " ")
    .trim();

/**
 * Gemini's notes, exported as markdown, into ClearNote's summary shape. The
 * Doc has a short "Quick notes" tab and usually a fuller "Full notes" tab with
 * Summary, Decisions, Next steps and Details; the fuller one is used when it's
 * there. Tolerant by design: a section that isn't found is just left out.
 */
export function parseNotes(markdown) {
  const text = String(markdown || "").replace(/\r/g, "");
  const fullAt = text.search(/^#\s+.*Full notes/im);
  const body = fullAt >= 0 ? text.slice(fullAt) : text;
  const lines = body.split("\n");

  // People: "[Name](mailto:a@b.c)" and bare "<a@b.c>", from the invited line.
  const attendees = [];
  const seen = new Set();
  const who = lines.find((l) => /mailto:|<[^<>\s]+@[^<>\s]+>/.test(l) && !/survey|qualtrics/i.test(l)) || "";
  for (const m of who.matchAll(/\[([^\]]+)\]\(mailto:([^)\s]+)\)|<([^<>\s]+@[^<>\s]+)>/g)) {
    const email = (m[2] || m[3]).toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    attendees.push({ name: m[1] ? clean(m[1]) : null, email });
  }

  // Sections by heading.
  const sections = [];
  let cur = { title: "", lines: [] };
  for (const l of lines) {
    const h = /^#{1,4}\s+(.*)$/.exec(l);
    if (h) {
      sections.push(cur);
      cur = { title: clean(h[1]).toLowerCase(), lines: [] };
    } else cur.lines.push(l);
  }
  sections.push(cur);
  const section = (re) => sections.find((s) => re.test(s.title));
  const bullets = (s) => (s?.lines || []).filter((l) => /^\s*[-*•]\s+/.test(l)).map((l) => clean(l.replace(/^\s*[-*•]\s+/, ""))).filter(Boolean);
  const boilerplate = (l) => /review gemini|take a short survey|rate the new|want to see more|view the full notes|^tip:/i.test(l);

  let tldr = "";
  const key_points = [];
  const summary = section(/^summary$/);
  if (summary) {
    // A lead paragraph, then "**Topic**" lines each followed by a paragraph.
    const paras = summary.lines.join("\n").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    for (const p of paras) {
      const t = /^\*\*(.+?)\*\*\s*\n([\s\S]+)$/.exec(p);
      if (t) key_points.push(`${clean(t[1])}: ${clean(t[2])}`);
      else if (!tldr && !boilerplate(p)) tldr = clean(p);
    }
  } else {
    // Quick notes only: the paragraph after the people line, then topic bullets.
    const after = lines.slice(Math.max(0, lines.indexOf(who) + 1));
    tldr = clean(after.find((l) => l.trim() && !/^#/.test(l) && !/^\s*[-*•]/.test(l) && !boilerplate(l)) || "");
    for (const s of sections) {
      if (!s.title || /next steps|quick notes|full notes|details|decisions|summary/.test(s.title)) continue;
      for (const b of bullets(s)) key_points.push(b);
    }
  }

  // Decisions: bullets under Decisions and its sub-headings (Aligned, …).
  const decisions = [];
  const di = sections.findIndex((s) => /^decisions$/.test(s.title));
  if (di >= 0) {
    for (let i = di; i < sections.length; i++) {
      if (i > di && /^(next steps|details|summary)$/.test(sections[i].title)) break;
      decisions.push(...bullets(sections[i]));
    }
  }

  // Next steps: "[Owner] Short title: what to do".
  const actionItems = bullets(section(/next steps/)).map((b) => {
    const m = /^\[([^\]]+)\]\s*(.*)$/.exec(b);
    return m ? { owner: m[1].trim(), text: m[2].trim() } : { owner: null, text: b };
  });

  return {
    summary: { headline: "", tldr, key_points, decisions, open_questions: [], next_meeting: null },
    actionItems,
    attendees,
  };
}

/** A stable capture id for an imported Doc, so two computers importing it agree. */
function idFor(fileId) {
  const h = createHash("sha1").update(`clearnote-gemini:${fileId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
export function canRead() {
  const a = db.prepare(`SELECT scope, refresh_token FROM google_account WHERE id = 1`).get();
  return !!a?.refresh_token && String(a.scope || "").includes(READ_SCOPE);
}

/** List Gemini's Docs changed since `since` and remember them. Returns how many are new. */
async function listDocs(since) {
  let q = `name contains 'Notes by Gemini' and mimeType = 'application/vnd.google-apps.document' and trashed = false`;
  if (since) q += ` and modifiedTime > '${new Date(since).toISOString()}'`;
  const put = db.prepare(
    `INSERT INTO gemini_notes (file_id, name, title, started_at, created_at, modified_at)
     VALUES (@id, @name, @title, @startedAt, @created, @modified)
     ON CONFLICT(file_id) DO UPDATE SET name = @name, title = @title, started_at = @startedAt,
       fetched_at = CASE WHEN modified_at = @modified THEN fetched_at ELSE NULL END, modified_at = @modified`,
  );
  let pageToken = "";
  let found = 0;
  do {
    const url = `${DRIVE}/files?${new URLSearchParams({
      q,
      fields: "nextPageToken, files(id, name, createdTime, modifiedTime)",
      pageSize: "200",
      orderBy: "modifiedTime desc",
      ...(pageToken ? { pageToken } : {}),
    })}`;
    const r = await (await call(url)).json();
    for (const f of r.files || []) {
      const p = parseName(f.name);
      if (!p) continue;
      put.run({ id: f.id, name: f.name, title: p.title, startedAt: p.startedAt, created: Date.parse(f.createdTime), modified: Date.parse(f.modifiedTime) });
      found++;
    }
    pageToken = r.nextPageToken || "";
  } while (pageToken);
  return found;
}

/** The capture a Doc belongs to: a Google Meet call that started around the Doc's time. */
function captureFor(note) {
  const rows = db
    .prepare(
      `SELECT id, started_at, ended_at, gemini_doc_id FROM meetings
        WHERE platform IN ('google_meet', 'meet') AND started_at BETWEEN ? AND ?
        ORDER BY ABS(started_at - ?) LIMIT 3`,
    )
    .all(note.started_at - 45 * 60_000, note.started_at + 45 * 60_000, note.started_at);
  return rows.find((r) => !r.gemini_doc_id || r.gemini_doc_id === note.file_id) || null;
}

/** Keep Gemini's summary as a version of the capture's summary; use it if there's none. */
function attach(meetingId, note, parsed) {
  const m = db.prepare(`SELECT summary_json, summary_versions_json, status FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) return;
  const versions = (m.summary_versions_json ? JSON.parse(m.summary_versions_json) : []).filter((v) => v.source !== "gemini");
  const has = parsed.summary.tldr || parsed.summary.key_points.length;
  if (has) versions.push({ at: note.created_at || Date.now(), source: "gemini", summary: parsed.summary });
  const cur = m.summary_json ? JSON.parse(m.summary_json) : null;
  const curIsOwn = cur && (cur.tldr || cur.headline) && !versions.some((v) => v.source === "gemini" && JSON.stringify(v.summary) === m.summary_json);
  const wasGemini = cur && !curIsOwn && (cur.tldr || cur.headline);
  db.prepare(`UPDATE meetings SET gemini_doc_id = ?, summary_versions_json = ? WHERE id = ?`).run(note.file_id, JSON.stringify(versions.slice(-20)), meetingId);
  // No summary of ClearNote's own in use: show Gemini's.
  if (has && (!cur || !(cur.tldr || cur.headline) || wasGemini)) {
    db.prepare(`UPDATE meetings SET summary_json = ?, status = CASE WHEN status IN ('live', 'processing') THEN status ELSE 'ready' END, processed_at = COALESCE(processed_at, ?) WHERE id = ?`).run(
      JSON.stringify(parsed.summary),
      Date.now(),
      meetingId,
    );
  }
  // Gemini's next steps, unless the capture already has some.
  const n = db.prepare(`SELECT COUNT(*) n FROM action_items WHERE meeting_id = ?`).get(meetingId).n;
  if (!n) {
    const ins = db.prepare(`INSERT INTO action_items (meeting_id, text, owner, source, created_at) VALUES (?, ?, ?, 'gemini', ?)`);
    for (const a of parsed.actionItems) ins.run(meetingId, a.text, a.owner, Date.now());
  }
  db.prepare(`UPDATE gemini_notes SET meeting_id = ? WHERE file_id = ?`).run(meetingId, note.file_id);
}

/** A capture made from a Gemini Doc alone: a past call ClearNote didn't see. */
function importCapture(note) {
  const id = idFor(note.file_id);
  if (!db.prepare(`SELECT 1 FROM meetings WHERE id = ?`).get(id)) {
    const endedAt = Math.max(note.created_at || 0, note.started_at + 5 * 60_000);
    db.prepare(
      `INSERT INTO meetings (id, meeting_key, platform, platform_label, title, url, started_at, ended_at, status, title_is_generic, rule_json)
       VALUES (?, ?, 'google_meet', 'Google Meet', ?, NULL, ?, ?, 'captured', 0, ?)`,
    ).run(
      id,
      `gemini-${note.file_id}`,
      note.title || "Google Meet call",
      note.started_at,
      endedAt,
      // Nothing of this call is ClearNote's to summarise or save: it's a record.
      JSON.stringify({
        site: "meet",
        host: "me",
        rule: { id: "gemini-import", name: "Imported from Google Meet notes" },
        actions: { captions: "off", panel: "hidden", audio: "off", summary: false, saveNotes: false, saveAudio: false },
      }),
    );
    try {
      const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id);
      const match = pickMatch(meeting, candidateEvents(meeting));
      if (match?.event) linkMeetingToEvent(id, match.event.id, { confidence: match.confidence, matchedBy: match.matchedBy, title: null });
    } catch {
      /* no calendar: the Doc's own people are used */
    }
  }
  return id;
}

/** Where a Doc goes: its capture, or (when importing) a new one made from it. */
export function placeFor(note, importing) {
  const known = note.meeting_id && db.prepare(`SELECT 1 FROM meetings WHERE id = ?`).get(note.meeting_id) ? note.meeting_id : captureFor(note)?.id;
  if (known) return { meetingId: known, fresh: false };
  return importing ? { meetingId: importCapture(note), fresh: true } : { meetingId: null, fresh: false };
}
export { attach as attachNotes };

let onLinked = () => {};
/** Called with a capture's id when a Gemini Doc is linked to it or imported. */
export function onGeminiLinked(fn) {
  onLinked = fn;
}

let running = null;
/**
 * Find new Gemini Docs, read them, and link each to its capture.
 * `full` looks at every Doc, not just those changed since the last look.
 */
export function geminiRound({ full = false } = {}) {
  if (running) return running;
  running = (async () => {
    if (!config.get("geminiNotes") || !connectionStatus().connected) return { ok: false, reason: "off" };
    if (!canRead()) return { ok: false, reason: "permission" };
    const state = db.prepare(`SELECT value FROM kv WHERE key = 'gemini_scanned_at'`).get();
    const since = full || !state ? 0 : Number(state.value) - 60 * 60_000;
    const startedScan = Date.now();
    await listDocs(since);
    db.prepare(`INSERT INTO kv (key, value) VALUES ('gemini_scanned_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(startedScan));

    const importing = !!config.get("geminiImport");
    let linked = 0;
    let imported = 0;
    const todo = db.prepare(`SELECT * FROM gemini_notes WHERE fetched_at IS NULL OR meeting_id IS NULL ORDER BY started_at DESC`).all();
    for (const note of todo) {
      // Meet finishes writing a few minutes after the call: give it time.
      if (Date.now() - (note.modified_at || 0) < 3 * 60_000) continue;
      const { meetingId, fresh } = placeFor(note, importing);
      if (!meetingId) continue;
      try {
        let parsed = note.parsed_json && note.fetched_at ? JSON.parse(note.parsed_json) : null;
        if (!parsed) {
          const md = await (await call(`${DRIVE}/files/${note.file_id}/export?mimeType=${encodeURIComponent("text/markdown")}`)).text();
          parsed = parseNotes(md);
          db.prepare(`UPDATE gemini_notes SET parsed_json = ?, fetched_at = ? WHERE file_id = ?`).run(JSON.stringify(parsed), Date.now(), note.file_id);
        }
        attach(meetingId, note, parsed);
        fresh ? imported++ : linked++;
        onLinked(meetingId);
      } catch (err) {
        console.warn(`[clearnote] couldn't read Gemini notes "${note.name}": ${err.message}`);
        if (err.status === 403 || err.status === 401) break;
      }
    }
    if (linked || imported) console.log(`[clearnote] Gemini notes: linked ${linked}, imported ${imported}`);
    return { ok: true, linked, imported };
  })().finally(() => (running = null));
  return running;
}

/** For Settings: what's connected and how much is waiting. */
export function geminiStatus() {
  const n = (sql) => db.prepare(sql).get().n;
  const scanned = db.prepare(`SELECT value FROM kv WHERE key = 'gemini_scanned_at'`).get();
  return {
    on: !!config.get("geminiNotes"),
    importing: !!config.get("geminiImport"),
    canRead: canRead(),
    docs: n(`SELECT COUNT(*) n FROM gemini_notes`),
    linked: n(`SELECT COUNT(*) n FROM gemini_notes WHERE meeting_id IS NOT NULL`),
    unlinked: n(`SELECT COUNT(*) n FROM gemini_notes WHERE meeting_id IS NULL`),
    scannedAt: scanned ? Number(scanned.value) : null,
  };
}

/** What a capture's page needs: the Doc's link, and the people Gemini listed. */
export function geminiFor(meetingId) {
  const m = db.prepare(`SELECT gemini_doc_id FROM meetings WHERE id = ?`).get(meetingId);
  if (!m?.gemini_doc_id) return null;
  const note = db.prepare(`SELECT parsed_json FROM gemini_notes WHERE file_id = ?`).get(m.gemini_doc_id);
  return { url: docUrl(m.gemini_doc_id), attendees: note?.parsed_json ? JSON.parse(note.parsed_json).attendees || [] : [] };
}

let timer = null;
export function startGemini(everyMs = 10 * 60_000) {
  clearInterval(timer);
  timer = setInterval(() => geminiRound().catch((err) => console.warn(`[clearnote] Gemini notes: ${err.message}`)), everyMs);
  setTimeout(() => geminiRound().catch(() => {}), 20_000);
}
