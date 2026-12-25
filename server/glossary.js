// Your own spellings and meanings: names, places, acronyms a transcript gets
// wrong. Each entry applies everywhere, to one company, or to one recurring
// meeting. A call is only ever shown the few entries that bear on it:
//   - entries for a company on the call, or for its recurring meeting
//   - an "everywhere" entry only when the transcript holds its spelling or
//     something close to it (worked out here, in code, not by a model)
// After a transcript is ready a small model reads it with those entries and
// proposes fixes; code checks each one before it touches a line, the original
// words are kept, and every fix can be undone. The same read proposes new
// entries, which wait for your approval.
// Nothing here is given to the speech recogniser: a word list there makes it
// hear those words in anything similar.
import { createHash, randomUUID } from "node:crypto";
import { db } from "./db.js";
import "./series.js"; // series.uid, meetings.series_id
import "./audio.js"; // meetings.merged_json
import "./transcripts.js";
import { transcriptState } from "./transcripts.js";
import { namesForMeeting, companiesForMeeting } from "./names.js";
import { aiConfigured, reviewTranscript } from "./ai.js";

db.exec(`CREATE TABLE IF NOT EXISTS glossary (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uid         TEXT NOT NULL UNIQUE,
  term        TEXT NOT NULL,
  sounds_json TEXT NOT NULL DEFAULT '[]',
  note        TEXT,
  scope       TEXT NOT NULL DEFAULT 'global',
  scope_ref   TEXT,
  status      TEXT NOT NULL DEFAULT 'active',
  origin      TEXT NOT NULL DEFAULT 'manual',
  seen        INTEGER NOT NULL DEFAULT 0,
  evidence_json TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
)`);
{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  // { checked: { audio: "<hash>", captions: "<hash>" }, at, fixes: [...] }
  if (!cols.includes("glossary_json")) db.exec(`ALTER TABLE meetings ADD COLUMN glossary_json TEXT`);
}

export const SCOPES = ["global", "company", "meeting"];
const STATUSES = ["active", "suggested", "dismissed", "deleted"];

/** Letters and digits only, lowercase, accents dropped: "Pathum Thani" and "pathum-tani" compare as words. */
export const key = (s) =>
  String(s || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

const clean = (s, max = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const cleanList = (list) => [...new Map((Array.isArray(list) ? list : String(list || "").split(/[,;\n]/)).map((x) => clean(x, 80)).filter(Boolean).map((x) => [key(x), x])).values()].slice(0, 12);

const shape = (r) => ({
  id: r.id,
  uid: r.uid,
  term: r.term,
  sounds: JSON.parse(r.sounds_json || "[]"),
  note: r.note || "",
  scope: r.scope,
  scopeRef: r.scope_ref || null,
  scopeName: r.scope === "meeting" ? db.prepare(`SELECT name FROM series WHERE uid = ?`).get(r.scope_ref)?.name || null : r.scope === "company" ? r.scope_ref : null,
  status: r.status,
  origin: r.origin,
  seen: r.seen,
  evidence: r.evidence_json ? JSON.parse(r.evidence_json) : [],
  updatedAt: r.updated_at,
});

export function listGlossary() {
  const rows = db.prepare(`SELECT * FROM glossary WHERE status != 'deleted' ORDER BY term COLLATE NOCASE`).all().map(shape);
  return {
    entries: rows.filter((r) => r.status === "active"),
    suggestions: rows.filter((r) => r.status === "suggested").sort((a, b) => b.seen - a.seen || b.updatedAt - a.updatedAt),
    companies: db.prepare(`SELECT DISTINCT company FROM people WHERE company IS NOT NULL AND TRIM(company) != '' ORDER BY company COLLATE NOCASE`).all().map((r) => r.company),
    meetings: db.prepare(`SELECT uid, name FROM series ORDER BY name COLLATE NOCASE`).all(),
  };
}

const findByKey = (k) => db.prepare(`SELECT * FROM glossary`).all().find((r) => key(r.term) === k) || null;

/** Add an entry, or change one. A term already listed (in any spelling of the same letters) is changed, not doubled. */
export function saveEntry({ id, term, sounds, note, scope, scopeRef, status, origin } = {}) {
  const now = Date.now();
  const cur = id ? db.prepare(`SELECT * FROM glossary WHERE id = ?`).get(id) : term ? findByKey(key(term)) : null;
  if (id && !cur) throw Object.assign(new Error("unknown glossary entry"), { status: 404 });
  const next = {
    term: term !== undefined ? clean(term, 120) : cur?.term,
    sounds: sounds !== undefined ? cleanList(sounds) : JSON.parse(cur?.sounds_json || "[]"),
    note: note !== undefined ? clean(note, 600) : cur?.note || "",
    scope: scope !== undefined ? (SCOPES.includes(scope) ? scope : "global") : cur?.scope || "global",
    scopeRef: scopeRef !== undefined ? clean(scopeRef, 200) || null : cur?.scope_ref || null,
    // Changed by id, an entry keeps its standing; typed in again by its term, it is wanted.
    status: status !== undefined ? (STATUSES.includes(status) ? status : "active") : id ? cur.status : "active",
  };
  if (!next.term || !key(next.term)) throw Object.assign(new Error("Give the term its spelling."), { status: 400 });
  if (next.scope === "global") next.scopeRef = null;
  else if (!next.scopeRef) throw Object.assign(new Error(next.scope === "company" ? "Say which company." : "Say which meeting."), { status: 400 });
  // A mis-hearing that is the term itself says nothing.
  next.sounds = next.sounds.filter((x) => key(x) !== key(next.term));
  if (cur) {
    db.prepare(`UPDATE glossary SET term = ?, sounds_json = ?, note = ?, scope = ?, scope_ref = ?, status = ?, updated_at = ? WHERE id = ?`).run(
      next.term, JSON.stringify(next.sounds), next.note || null, next.scope, next.scopeRef, next.status, now, cur.id,
    );
    return shape(db.prepare(`SELECT * FROM glossary WHERE id = ?`).get(cur.id));
  }
  const info = db
    .prepare(`INSERT INTO glossary (uid, term, sounds_json, note, scope, scope_ref, status, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), next.term, JSON.stringify(next.sounds), next.note || null, next.scope, next.scopeRef, next.status, origin || "manual", now, now);
  return shape(db.prepare(`SELECT * FROM glossary WHERE id = ?`).get(info.lastInsertRowid));
}

/** Removed for good here and, through sync, on your other computer. */
export function removeEntry(id) {
  return db.prepare(`UPDATE glossary SET status = 'deleted', updated_at = ? WHERE id = ?`).run(Date.now(), id).changes;
}

// ------------------------------------------------------------------ which entries bear on a call

function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Every run of one to four words in the lines, as letters only, with where it first appears. */
function gramsOf(lines) {
  const byLen = new Map(); // length -> Map(gram -> { line, text })
  lines.forEach((l, li) => {
    const words = String(l.text || "").split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      for (let n = 1; n <= 4 && i + n <= words.length; n++) {
        const text = words.slice(i, i + n).join(" ");
        const g = key(text);
        if (!g) continue;
        let m = byLen.get(g.length);
        if (!m) byLen.set(g.length, (m = new Map()));
        if (!m.has(g)) m.set(g, { line: li, text: text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") });
      }
    }
  });
  return byLen;
}

/**
 * Where an entry's spelling, or something close to it, appears. Short terms
 * and acronyms must match letter for letter ("E O S" counts as "EOS"); longer
 * ones may be a quarter of their letters off, which is what a mis-hearing
 * looks like. `exact` hits are the term already spelled right.
 */
export function mentions(entry, grams) {
  const out = [];
  const termKey = key(entry.term);
  for (const [i, cand] of [entry.term, ...entry.sounds].entries()) {
    const c = key(cand);
    if (!c) continue;
    const slack = c.length < 5 ? 0 : Math.floor(c.length / 4);
    for (let len = c.length - slack; len <= c.length + slack; len++) {
      for (const [g, at] of grams.get(len) || []) {
        if (g !== c && (slack === 0 || distance(c, g, slack) > slack)) continue;
        // Spelled as the glossary has it, letter and case: nothing to fix there.
        out.push({ line: at.line, text: at.text, exact: at.text === entry.term, listed: i > 0 && g === c, same: g === termKey });
      }
    }
  }
  const seen = new Set();
  return out.filter((h) => !seen.has(`${h.line}:${h.text}`) && seen.add(`${h.line}:${h.text}`)).slice(0, 12);
}

/** The entries that bear on this call, each with where it may appear. */
export function entriesFor(meetingId, lines) {
  const m = db.prepare(`SELECT s.uid FROM meetings m LEFT JOIN series s ON s.id = m.series_id WHERE m.id = ?`).get(meetingId);
  const companies = new Set(companiesForMeeting(meetingId).map(key));
  const grams = gramsOf(lines);
  const out = [];
  for (const e of db.prepare(`SELECT * FROM glossary WHERE status = 'active'`).all().map(shape)) {
    const hits = mentions(e, grams);
    const scoped = (e.scope === "company" && companies.has(key(e.scopeRef))) || (e.scope === "meeting" && m?.uid && e.scopeRef === m.uid);
    // An entry for another company or meeting stays out, whatever the transcript says.
    if (e.scope !== "global" && !scoped) continue;
    if (!scoped && !hits.length) continue;
    out.push({ ...e, hits, why: scoped ? e.scope : "heard" });
  }
  // Those with something to check first; a long glossary must not crowd the call.
  return out.sort((a, b) => (b.hits.length > 0) - (a.hits.length > 0) || b.hits.length - a.hits.length).slice(0, 60);
}

/** For the summary: the spellings and meanings that bear on the transcript it is written from. */
export function glossaryForSummary(meetingId, lines) {
  try {
    return entriesFor(meetingId, lines).slice(0, 40).map((e) => ({ term: e.term, note: e.note }));
  } catch (err) {
    console.warn(`[clearnote] glossary skipped for the summary: ${err.message}`);
    return [];
  }
}

// ------------------------------------------------------------------ the stored transcripts

const stateOf = (meetingId) => {
  try {
    return JSON.parse(db.prepare(`SELECT glossary_json v FROM meetings WHERE id = ?`).get(meetingId)?.v || "{}") || {};
  } catch {
    return {};
  }
};
const saveState = (meetingId, st) => db.prepare(`UPDATE meetings SET glossary_json = ? WHERE id = ?`).run(JSON.stringify(st), meetingId);

/**
 * The transcripts a fix can be written to: the one from audio, and the lines
 * kept as rows (the call's captions, or Google's where ClearNote captured
 * none). Google's transcript read from its notes Doc is left as Google wrote it.
 */
function stores(meetingId) {
  const m = db.prepare(`SELECT merged_json, record_type FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) return {};
  const out = {};
  if (m.merged_json) {
    const lines = JSON.parse(m.merged_json);
    if (lines.length)
      out.audio = {
        lines: lines.map((l) => ({ speaker: l.speaker, text: l.text, startMs: l.startMs })),
        write(changes) {
          for (const [i, text] of changes) lines[i].text = text;
          db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), meetingId);
        },
      };
  }
  const segs = db.prepare(`SELECT id, speaker, text, start_ms FROM segments WHERE meeting_id = ? ORDER BY start_ms, seq`).all(meetingId);
  if (segs.length)
    out[m.record_type === "gemini" ? "google" : "captions"] = {
      lines: segs.map((s) => ({ speaker: s.speaker, text: s.text, startMs: s.start_ms })),
      write(changes) {
        const upd = db.prepare(`UPDATE segments SET text = ? WHERE id = ?`);
        for (const [i, text] of changes) upd.run(text, segs[i].id);
      },
    };
  return out;
}

const hashOf = (lines) => createHash("sha1").update(lines.map((l) => l.text).join("\n")).digest("hex");
const clock = (ms) => {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

/** What the model is shown: the call, the few entries that bear on it, and the numbered lines. */
export function reviewContext(meeting, lines, entries, { names = [], companies = [], known = [] } = {}) {
  const list = entries.length
    ? entries
        .map((e) => {
          const near = e.hits.filter((h) => !h.exact).slice(0, 6);
          return `- ${e.term}${e.note ? ` (${e.note})` : ""}${e.sounds.length ? `; known mis-hearings: ${e.sounds.map((x) => `"${x}"`).join(", ")}` : ""}${
            near.length ? `\n  possible mentions: ${near.map((h) => `L${h.line + 1} "${h.text}"`).join(", ")}` : ""
          }`;
        })
        .join("\n")
    : "(none bears on this call; there is nothing to fix, only suggestions to make)";
  return [
    `Call: ${meeting.title || "Untitled"}`,
    names.length ? `People on the call (already known, never suggest them): ${names.join(", ")}` : null,
    companies.length ? `Companies of the people on the call: ${companies.join(", ")}` : null,
    `\nGlossary entries for this call:\n${list}`,
    known.length ? `\nAlready in the glossary or turned down before (never suggest these): ${known.join(", ")}` : null,
    `\n--- transcript ---\n${lines.map((l, i) => `L${i + 1} [${clock(l.startMs)}] ${l.speaker}: ${l.text}`).join("\n")}`,
  ]
    .filter((x) => x !== null)
    .join("\n");
}

/**
 * A proposed fix, checked before it touches a line. Returns the new line text,
 * or null with the reason it was turned down.
 */
export function checkFix(fix, lines, entries) {
  const line = lines[Number(fix.line) - 1];
  if (!line) return { no: "no such line" };
  const entry = entries.find((e) => e.term === fix.term) || entries.find((e) => key(e.term) === key(fix.term));
  if (!entry) return { no: "not a term picked for this call" };
  const [oldText, newText] = [String(fix.old || ""), String(fix.new || "")];
  if (!oldText.trim() || oldText === newText) return { no: "nothing to change" };
  if (!line.text.includes(oldText)) return { no: "that text is not in the line" };
  if (!newText.includes(entry.term)) return { no: "the fix does not use the term's spelling" };
  if (oldText.includes(entry.term) && key(oldText) === key(newText)) return { no: "already spelled that way" };
  if (oldText.split(/\s+/).length > 6 || newText.split(/\s+/).length > 6) return { no: "more than a few words" };
  // The fix swaps a mis-hearing for its term; it does not rewrite what was said.
  // Compared on the words that actually change: either a mis-hearing you
  // listed, or within four letters in ten of the term ("sit" is not "Rangsit").
  const [ow, nw] = [oldText.split(/\s+/), newText.split(/\s+/)];
  let s = 0;
  while (s < ow.length - 1 && s < nw.length - 1 && ow[s] === nw[s]) s++;
  let e = 0;
  while (e < ow.length - 1 - s && e < nw.length - 1 - s && ow[ow.length - 1 - e] === nw[nw.length - 1 - e]) e++;
  const [a, b] = [key(ow.slice(s, ow.length - e).join("")), key(nw.slice(s, nw.length - e).join(""))];
  const listed = entry.sounds.some((x) => key(x) === a);
  const far = Math.floor(Math.max(a.length, b.length) * 0.4);
  if (!a || (!listed && distance(a, b, far) > far)) return { no: "too far from what was said" };
  // The words that changed, bare: "Liam's" -> "Lliam's" is the swap Liam -> Lliam.
  const bare = (w) => w.join(" ").replace(/^[^\p{L}\p{N}]+|(['’]s)?[^\p{L}\p{N}]*$/gu, "");
  return { entry, text: line.text.replace(oldText, newText), swap: { from: bare(ow.slice(s, ow.length - e)), to: bare(nw.slice(s, nw.length - e)), listed } };
}

/**
 * The person in People this name is a near-miss of ("Marta Jenson" for
 * "Marta Jensen"), or null. Full names only, the same first letter, and within
 * a quarter of the letters: a first name alone matches too many people.
 */
export function personNear(name) {
  const k = key(name);
  if (k.length < 7 || !/\s/.test(String(name).trim())) return null;
  const slack = Math.floor(k.length / 4);
  let best = null;
  for (const p of db.prepare(`SELECT name FROM people WHERE hidden = 0`).all()) {
    const pk = key(p.name);
    if (!/\s/.test(p.name.trim()) || pk[0] !== k[0]) continue;
    const d = distance(k, pk, slack);
    if (d <= slack && (!best || d < best.d)) best = { name: p.name, d };
  }
  return best?.name || null;
}

/** A proposed new entry, kept as a suggestion until you approve it. One you turned down is not raised again. */
function suggest(s, meeting, lines) {
  let term = clean(s.term, 120);
  let k = key(term);
  if (!k || k.length < 2) return false;
  const now = Date.now();
  let extra = [];
  // A name close to someone in People is that person mis-heard: People has the
  // spelling, and the model's guess becomes one more way it was heard.
  if (s.kind === "person") {
    const known = personNear(term);
    if (known && key(known) !== k) [extra, term, k] = [[term], known, key(known)];
  }
  const heard = cleanList([...(s.heard || []), ...extra]).filter((x) => key(x) !== k);
  const all = db.prepare(`SELECT * FROM glossary`).all();
  const cur = all.find((r) => key(r.term) === k || JSON.parse(r.sounds_json || "[]").some((x) => key(x) === k));
  // Someone in People, heard right: nothing to add.
  if (!cur && s.kind === "person" && !heard.length && db.prepare(`SELECT name FROM people`).all().some((p) => key(p.name) === k)) return false;
  const seenAt = { meetingId: meeting.id, title: meeting.title, at: (s.lines || []).map((n) => lines[n - 1]?.startMs).filter((x) => x != null).slice(0, 3), why: clean(s.why, 200), kind: s.kind, confident: !!s.confident };
  if (cur) {
    if (cur.status !== "suggested") return false; // listed, turned down, or removed
    const ev = JSON.parse(cur.evidence_json || "[]");
    if (ev.some((e) => e.meetingId === meeting.id)) return false;
    db.prepare(`UPDATE glossary SET seen = seen + 1, sounds_json = ?, evidence_json = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(cleanList([...JSON.parse(cur.sounds_json || "[]"), ...heard])), JSON.stringify([...ev, seenAt].slice(-5)), now, cur.id,
    );
    return true;
  }
  const company = s.company && companiesForMeeting(meeting.id).find((c) => key(c) === key(s.company));
  db.prepare(
    `INSERT INTO glossary (uid, term, sounds_json, note, scope, scope_ref, status, origin, seen, evidence_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'suggested', 'call', 1, ?, ?, ?)`,
  ).run(randomUUID(), term, JSON.stringify(heard), clean(s.meaning, 600) || null, company ? "company" : "global", company || null, JSON.stringify([seenAt]), now, now);
  return true;
}

const running = new Set();

/**
 * Check a capture's transcripts against the glossary. Each stored transcript
 * is read once: a transcript that has not changed since its last check is left
 * alone unless `force`. Never throws: a failed check leaves the transcript as it was.
 */
export async function glossaryPass(meetingId, { force = false, review: ask = null } = {}) {
  if ((!ask && !aiConfigured()) || running.has(meetingId)) return { skipped: true };
  running.add(meetingId);
  const result = { applied: 0, turnedDown: 0, suggested: 0, checked: [] };
  try {
    const meeting = db.prepare(`SELECT id, title FROM meetings WHERE id = ?`).get(meetingId);
    if (!meeting) return { skipped: true };
    const all = stores(meetingId);
    // The transcript in use first: its suggestions are the ones that count.
    const inUse = transcriptState(meetingId).inUse;
    for (const source of Object.keys(all).sort((a, b) => (b === inUse) - (a === inUse))) {
      const st = stateOf(meetingId);
      const store = all[source];
      const words = store.lines.reduce((n, l) => n + String(l.text || "").split(/\s+/).length, 0);
      if (words < 40) continue;
      if (!force && st.checked?.[source] === hashOf(store.lines)) continue;
      const entries = entriesFor(meetingId, store.lines);
      const known = db.prepare(`SELECT term FROM glossary`).all().map((r) => r.term).slice(0, 400);
      const review = await (ask || reviewTranscript)(
        reviewContext(meeting, store.lines, entries, { names: namesForMeeting(meetingId), companies: companiesForMeeting(meetingId), known }),
        meetingId,
      );
      const undone = new Set((st.fixes || []).filter((f) => f.undone && f.source === source).map((f) => `${f.startMs}|${f.from}|${f.to}`));
      const fixes = [...(st.fixes || [])];
      const changes = new Map();
      const swaps = new Map();
      for (const f of review.fixes || []) {
        const i = Number(f.line) - 1;
        // A line fixed twice in one pass: check the second fix against the line as it now reads.
        const lines = changes.has(i) ? store.lines.map((l, j) => (j === i ? { ...l, text: changes.get(i) } : l)) : store.lines;
        const ok = checkFix(f, lines, entries);
        if (ok.no || undone.has(`${store.lines[i].startMs}|${f.old}|${f.new}`)) {
          result.turnedDown++;
          continue;
        }
        changes.set(i, ok.text);
        if (ok.swap.from && ok.swap.to && ok.swap.from !== ok.swap.to) {
          const sig = `${ok.swap.from}\u0000${ok.swap.to}`;
          const sw = swaps.get(sig) || { n: 0, listed: ok.swap.listed, term: ok.entry.term };
          sw.n++;
          swaps.set(sig, sw);
        }
        fixes.push({ id: randomUUID().slice(0, 8), source, startMs: store.lines[i].startMs, speaker: store.lines[i].speaker, from: f.old, to: f.new, term: ok.entry.term, why: clean(f.why, 200), at: Date.now() });
        result.applied++;
      }
      // The same word elsewhere in this call is the same word: a swap the model
      // made for a mis-hearing you listed, or made twice, is carried to the
      // lines it did not mention. Whole words only, spelled exactly as it was.
      for (const [sig, sw] of swaps) {
        if (!sw.listed && sw.n < 2) continue;
        const [from, to] = sig.split("\u0000");
        const re = new RegExp(`(?<![\\p{L}\\p{N}])${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu");
        store.lines.forEach((l, i) => {
          const now = changes.get(i) ?? l.text;
          if (!re.test(now) || undone.has(`${l.startMs}|${from}|${to}`)) return;
          re.lastIndex = 0;
          changes.set(i, now.replace(re, to));
          fixes.push({ id: randomUUID().slice(0, 8), source, startMs: l.startMs, speaker: l.speaker, from, to, term: sw.term, why: "the same word as elsewhere in this call", all: true, at: Date.now() });
          result.applied++;
        });
      }
      db.transaction(() => {
        if (changes.size) store.write([...changes]);
        const after = stores(meetingId)[source];
        saveState(meetingId, { ...st, fixes, at: Date.now(), checked: { ...(st.checked || {}), [source]: hashOf(after.lines) } });
        // New entries are proposed from the transcript in use only, once per call.
        if (source === inUse || !all[inUse]) for (const s of (review.suggestions || []).slice(0, 8)) if (suggest(s, meeting, store.lines)) result.suggested++;
      })();
      result.checked.push(source);
    }
    if (result.checked.length)
      console.log(`[clearnote] glossary: "${meeting.title}" ${result.checked.join(" + ")}: ${result.applied} fixed, ${result.turnedDown} turned down, ${result.suggested} suggested`);
    return result;
  } catch (err) {
    console.warn(`[clearnote] glossary check failed for ${meetingId}: ${err.message}`);
    return { ...result, error: err.message };
  } finally {
    running.delete(meetingId);
  }
}

/** The fixes made to a capture, and the entries that bear on the transcript in use. */
export function glossaryOf(meetingId) {
  const st = stateOf(meetingId);
  return { at: st.at || null, fixes: (st.fixes || []).sort((a, b) => a.startMs - b.startMs) };
}

/** Put a line back as it was heard. The fix is remembered so a later check does not make it again. */
export function undoFix(meetingId, fixId) {
  const st = stateOf(meetingId);
  const fix = (st.fixes || []).find((f) => f.id === fixId && !f.undone);
  if (!fix) return false;
  const store = stores(meetingId)[fix.source];
  const i = store ? store.lines.findIndex((l) => l.startMs === fix.startMs && l.text.includes(fix.to)) : -1;
  db.transaction(() => {
    if (i >= 0) store.write([[i, fix.all ? store.lines[i].text.replaceAll(fix.to, fix.from) : store.lines[i].text.replace(fix.to, fix.from)]]);
    fix.undone = true;
    const after = stores(meetingId)[fix.source];
    if (after) st.checked = { ...(st.checked || {}), [fix.source]: hashOf(after.lines) };
    saveState(meetingId, st);
  })();
  return true;
}

// ------------------------------------------------------------------ learning from your own corrections

/**
 * You changed a transcript line by hand. When the change swaps a word or two
 * for a name or acronym, it is kept as a suggestion; the same swap made a
 * second time becomes an entry without asking. A term already listed learns
 * the mis-hearing.
 */
export function learnFromEdit(before, after, meeting = null) {
  const [a, b] = [String(before || "").split(/\s+/).filter(Boolean), String(after || "").split(/\s+/).filter(Boolean)];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const strip = (w) => w.join(" ").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  const [from, to] = [strip(a.slice(s, a.length - e)), strip(b.slice(s, b.length - e))];
  if (!from || !to || from === to) return null;
  if (from.split(" ").length > 3 || to.split(" ").length > 3) return null;
  // A name, place or acronym: something with a capital that is not just the start of the line.
  if (!/\p{Lu}/u.test(to) || (s === 0 && key(from) === key(to))) return null;
  const k = key(to);
  if (k.length < 2) return null;
  const now = Date.now();
  const cur = findByKey(k);
  if (cur) {
    if (cur.status === "dismissed" || cur.status === "deleted") return null;
    const sounds = cleanList([...JSON.parse(cur.sounds_json || "[]"), ...(key(from) === k ? [] : [from])]);
    const promote = cur.status === "suggested" && cur.origin === "edit" && cur.seen >= 1;
    db.prepare(`UPDATE glossary SET sounds_json = ?, seen = seen + 1, status = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(sounds), promote ? "active" : cur.status, now, cur.id);
    return { term: cur.term, status: promote ? "active" : cur.status };
  }
  db.prepare(
    `INSERT INTO glossary (uid, term, sounds_json, scope, status, origin, seen, evidence_json, created_at, updated_at) VALUES (?, ?, ?, 'global', 'suggested', 'edit', 1, ?, ?, ?)`,
  ).run(randomUUID(), to, JSON.stringify(key(from) === k ? [] : [from]), JSON.stringify(meeting ? [{ meetingId: meeting.id, title: meeting.title, why: `You changed “${from}” to “${to}”.` }] : []), now, now);
  return { term: to, status: "suggested" };
}

// ------------------------------------------------------------------ between your computers

export const glossaryShared = () =>
  db.prepare(`SELECT uid, term, sounds_json, note, scope, scope_ref, status, origin, seen, evidence_json, created_at, updated_at FROM glossary`).all().map((r) => ({
    uid: r.uid, term: r.term, sounds: JSON.parse(r.sounds_json || "[]"), note: r.note, scope: r.scope, scopeRef: r.scope_ref, status: r.status, origin: r.origin,
    seen: r.seen, evidence: r.evidence_json ? JSON.parse(r.evidence_json) : [], createdAt: r.created_at, at: r.updated_at,
  }));

/** Entry by entry, the later change wins. The same term added on both computers becomes one entry. */
export function mergeGlossaryShared(local = [], remote = []) {
  const byUid = new Map();
  for (const e of [...(local || []), ...(remote || [])]) {
    const cur = byUid.get(e.uid);
    if (!cur || (e.at || 0) > (cur.at || 0)) byUid.set(e.uid, e);
  }
  const byTerm = new Map();
  for (const e of [...byUid.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.uid < b.uid ? -1 : 1))) {
    const k = key(e.term);
    const first = byTerm.get(k);
    if (!first) byTerm.set(k, e);
    else if ((e.at || 0) > (first.at || 0)) byTerm.set(k, { ...e, uid: first.uid, createdAt: first.createdAt });
  }
  return [...byTerm.values()].sort((a, b) => (a.uid < b.uid ? -1 : 1));
}

export const applyGlossaryShared = db.transaction((list = []) => {
  const uids = new Set(list.map((e) => e.uid));
  for (const e of list) {
    const cur = db.prepare(`SELECT id, updated_at FROM glossary WHERE uid = ?`).get(e.uid);
    const vals = [e.term, JSON.stringify(e.sounds || []), e.note || null, SCOPES.includes(e.scope) ? e.scope : "global", e.scopeRef || null, STATUSES.includes(e.status) ? e.status : "active", e.origin || "manual", e.seen || 0, JSON.stringify(e.evidence || []), e.at || 0];
    if (!cur) {
      // The same term under another uid here: the shared one replaces it.
      const twin = db.prepare(`SELECT id, uid, term FROM glossary`).all().find((r) => !uids.has(r.uid) && key(r.term) === key(e.term));
      if (twin) db.prepare(`DELETE FROM glossary WHERE id = ?`).run(twin.id);
      db.prepare(`INSERT INTO glossary (term, sounds_json, note, scope, scope_ref, status, origin, seen, evidence_json, updated_at, uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...vals, e.uid, e.createdAt || e.at || Date.now());
    } else if ((e.at || 0) > cur.updated_at) {
      db.prepare(`UPDATE glossary SET term = ?, sounds_json = ?, note = ?, scope = ?, scope_ref = ?, status = ?, origin = ?, seen = ?, evidence_json = ?, updated_at = ? WHERE id = ?`).run(...vals, cur.id);
    }
  }
  // Left behind by a merge of two entries for one term.
  for (const r of db.prepare(`SELECT id, uid, term FROM glossary`).all()) {
    if (!uids.has(r.uid) && list.some((e) => key(e.term) === key(r.term))) db.prepare(`DELETE FROM glossary WHERE id = ?`).run(r.id);
  }
});
