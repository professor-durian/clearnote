// People you meet with, built from what each meeting already knows: speaker
// names from the captions and invitees (with email) from the matched calendar
// event. No AI involved.
//
// A person is identified by email when there is one, otherwise by name. Every
// name a person has appeared under is kept as an alias, so "Ben" in captions and
// "Benjamin Ito" on the invite can be merged into one person and stay merged.

import { db, getMeeting, isCall } from "./db.js";
import * as config from "./config.js";

db.exec(`
CREATE TABLE IF NOT EXISTS people (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  email      TEXT UNIQUE,
  hidden     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS person_emails (
  email     TEXT PRIMARY KEY,                -- a second address someone uses
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS person_aliases (
  alias     TEXT PRIMARY KEY,                -- normalised name
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS meeting_people (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  person_id  INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  spoke      INTEGER NOT NULL DEFAULT 0,
  invited    INTEGER NOT NULL DEFAULT 0,
  response   TEXT,
  PRIMARY KEY (meeting_id, person_id)
);
CREATE INDEX IF NOT EXISTS meeting_people_person ON meeting_people(person_id);
`);

// What you know about someone: used by summaries (who is speaking, and from
// what position) and to spell company names in audio transcripts.
{
  const have = db.prepare(`PRAGMA table_info(people)`).all().map((c) => c.name);
  for (const [c, def] of [
    ["role", "TEXT"],
    ["company", "TEXT"],
    ["notes", "TEXT"],
    ["profile_at", "INTEGER"], // when the three above last changed (for sync)
    ["manual", "INTEGER"], // added by hand: listed even before a first call together
  ]) {
    if (!have.includes(c)) db.exec(`ALTER TABLE people ADD COLUMN ${c} ${def}`);
  }
}

export const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}@.' -]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const byMainEmail = db.prepare(`SELECT * FROM people WHERE email = ?`);
const byOtherEmail = db.prepare(`SELECT p.* FROM person_emails e JOIN people p ON p.id = e.person_id WHERE e.email = ?`);
// Someone's main address, or another one they're known to use.
const byEmail = { get: (e) => byMainEmail.get(e) || byOtherEmail.get(e) };
const addEmail = db.prepare(`INSERT OR REPLACE INTO person_emails (email, person_id) VALUES (?, ?)`);
const byAlias = db.prepare(`SELECT p.* FROM person_aliases a JOIN people p ON p.id = a.person_id WHERE a.alias = ?`);
const addAlias = db.prepare(`INSERT OR IGNORE INTO person_aliases (alias, person_id) VALUES (?, ?)`);
const insertPerson = db.prepare(`INSERT INTO people (name, email, created_at) VALUES (?, ?, ?)`);

/** You, so you don't appear in your own People list. */
export function isSelf(name, email) {
  const n = norm(name);
  if (n === "you" || n === "me") return true;
  const mine = norm(config.get("displayName"));
  if (mine && n === mine) return true;
  if (n && String(config.get("otherNames") || "").split(",").some((x) => norm(x) === n)) return true;
  if (!email) return false;
  const e = email.toLowerCase();
  const acct = db.prepare(`SELECT email FROM google_account WHERE id = 1`).get()?.email;
  if (acct && e === acct.toLowerCase()) return true;
  return String(config.get("otherEmails") || "")
    .split(/[\s,;]+/)
    .some((x) => x && x.toLowerCase() === e);
}

/** Find or create the person for a name and (optional) email. */
export function resolvePerson(name, email) {
  const e = email ? String(email).toLowerCase().trim() : null;
  const n = norm(name);
  let p = e ? byEmail.get(e) : null;
  if (!p && n) {
    const viaAlias = byAlias.get(n);
    // A name alone only joins a person who has no email, or the same email.
    if (viaAlias && (!e || !viaAlias.email)) p = viaAlias;
    if (p && e && !p.email) {
      db.prepare(`UPDATE people SET email = ? WHERE id = ?`).run(e, p.id);
      p.email = e;
    }
  }
  // A person first seen as a bare address ("gkopf") takes their real name
  // once a call shows it.
  if (p && e && name && /\s/.test(String(name).trim())) {
    const local = e.split("@")[0];
    if (!p.name || p.name === e || p.name === local || /@/.test(p.name)) {
      db.prepare(`UPDATE people SET name = ? WHERE id = ?`).run(String(name).trim(), p.id);
      p.name = String(name).trim();
    }
  }
  if (!p) {
    const id = insertPerson.run(String(name || e || "Unknown").trim(), e, Date.now()).lastInsertRowid;
    p = { id: Number(id), name, email: e };
  }
  if (n) addAlias.run(n, p.id);
  return p;
}

/** Add someone by hand, before any call with them. With an address already known, that person is updated. */
export function addPerson({ name, email, role, company, notes } = {}) {
  const n = String(name || "").trim();
  if (!n) throw Object.assign(new Error("Give the person's name."), { status: 400 });
  const p = resolvePerson(n, email || null);
  db.prepare(`UPDATE people SET manual = 1 WHERE id = ?`).run(p.id);
  updatePerson(p.id, { role, company, notes });
  return getPerson(p.id);
}

/** Recompute who was in one meeting. Safe to repeat. */
/**
 * A list that pairs names with addresses (Google Meet's notes do) shows what
 * you're called on calls: a name beside one of your own addresses is you.
 */
export function learnSelfNames(attendees) {
  const known = String(config.get("otherNames") || "").split(",").map((x) => x.trim()).filter(Boolean);
  const add = [];
  for (const a of attendees || []) {
    if (!a?.name || !a.email || /@/.test(a.name) || !isSelf(null, a.email) || isSelf(a.name, null)) continue;
    if (![...known, ...add].some((x) => norm(x) === norm(a.name))) add.push(a.name.trim());
  }
  if (add.length) config.update({ otherNames: [...known, ...add].join(", ") });
  return add;
}

export function syncMeetingPeople(meetingId) {
  const m = getMeeting(meetingId);
  if (!m) return;
  // People are the attendees of calls. A YouTube speaker isn't someone you met.
  if (!isCall(m)) {
    db.prepare(`DELETE FROM meeting_people WHERE meeting_id = ?`).run(meetingId);
    return;
  }
  const rows = new Map();
  const put = (person, patch) => {
    const cur = rows.get(person.id) || { spoke: 0, invited: 0, response: null };
    rows.set(person.id, { ...cur, ...patch });
  };
  for (const s of m.spoke || []) {
    if (!s.speaker || /^unknown/i.test(s.speaker) || isSelf(s.speaker, s.email)) continue;
    const p = resolvePerson(s.email ? s.name || s.speaker : s.speaker, s.email);
    if (s.email && s.speaker) addAlias.run(norm(s.speaker), p.id);
    put(p, { spoke: 1, invited: s.email ? 1 : 0 });
  }
  for (const a of m.silentInvitees || []) {
    if (!a.email || isSelf(a.name, a.email)) continue;
    const p = resolvePerson(a.name || a.email.split("@")[0], a.email);
    put(p, { invited: 1, response: a.response || null });
  }
  if (m.calendarEvent) {
    for (const a of m.calendarEvent.attendees || []) {
      const p = a.email ? byEmail.get(a.email.toLowerCase()) : null;
      if (p && rows.has(p.id)) rows.get(p.id).response = a.response || rows.get(p.id).response;
    }
  }
  db.transaction(() => {
    db.prepare(`DELETE FROM meeting_people WHERE meeting_id = ?`).run(meetingId);
    const ins = db.prepare(
      `INSERT INTO meeting_people (meeting_id, person_id, spoke, invited, response) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const [pid, r] of rows) ins.run(meetingId, pid, r.spoke, r.invited, r.response);
  })();
}

export function syncAllPeople() {
  for (const { id } of db.prepare(`SELECT id FROM meetings WHERE ended_at IS NOT NULL`).all()) {
    try {
      syncMeetingPeople(id);
    } catch (err) {
      console.warn(`[clearnote] people sync skipped ${id}: ${err.message}`);
    }
  }
}

export function listPeople({ q = "", sort = "meetings", includeHidden = false } = {}) {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.email, p.hidden, p.role, p.company,
              COUNT(m.id) meetings, COALESCE(SUM(CASE WHEN m.id IS NOT NULL THEN mp.spoke END), 0) spoke,
              MAX(m.started_at) last_met, MIN(m.started_at) first_met
         FROM people p
         LEFT JOIN meeting_people mp ON mp.person_id = p.id
         LEFT JOIN meetings m ON m.id = mp.meeting_id AND m.platform IN ('google_meet', 'zoom', 'teams')
        WHERE (? OR p.hidden = 0)
        GROUP BY p.id
        -- Someone you added by hand is listed before any call together.
       HAVING COUNT(m.id) > 0 OR p.manual = 1`,
    )
    .all(includeHidden ? 1 : 0);
  const needle = norm(q);
  const filtered = needle
    ? rows.filter((r) => norm(r.name).includes(needle) || (r.email || "").includes(needle))
    : rows;
  const order = {
    meetings: (a, b) => b.meetings - a.meetings || b.last_met - a.last_met,
    recent: (a, b) => b.last_met - a.last_met,
    name: (a, b) => a.name.localeCompare(b.name),
  }[sort] || ((a, b) => b.meetings - a.meetings);
  return filtered.sort(order);
}

/**
 * "This is me": the person's names and email become yours (Settings ›
 * General), so they're left out of People now and in every later call.
 */
export function markAsMe(id) {
  const p = db.prepare(`SELECT * FROM people WHERE id = ?`).get(id);
  if (!p) return false;
  const names = new Set([p.name, ...db.prepare(`SELECT alias FROM person_aliases WHERE person_id = ?`).all(id).map((r) => r.alias)].filter(Boolean));
  const add = (key, values) => {
    const cur = String(config.get(key) || "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const v of values) if (!cur.some((c) => norm(c) === norm(v))) cur.push(v);
    config.update({ [key]: cur.join(", ") });
  };
  add("otherNames", [...names]);
  if (p.email) add("otherEmails", [p.email]);
  db.transaction(() => {
    db.prepare(`DELETE FROM meeting_people WHERE person_id = ?`).run(id);
    db.prepare(`DELETE FROM person_aliases WHERE person_id = ?`).run(id);
    db.prepare(`DELETE FROM people WHERE id = ?`).run(id);
  })();
  return true;
}

export function getPerson(id) {
  const p = db.prepare(`SELECT * FROM people WHERE id = ?`).get(id);
  if (!p) return null;
  const aliases = db.prepare(`SELECT alias FROM person_aliases WHERE person_id = ?`).all(id).map((r) => r.alias);
  const meetings = db
    .prepare(
      `SELECT m.id, m.title, m.started_at, m.ended_at, m.platform_label, m.platform, m.summary_json,
              mp.spoke, mp.invited, mp.response
         FROM meeting_people mp JOIN meetings m ON m.id = mp.meeting_id
        WHERE mp.person_id = ? ORDER BY m.started_at DESC`,
    )
    .all(id)
    .map(({ summary_json, ...r }) => ({ ...r, headline: summary_json ? JSON.parse(summary_json).headline || null : null }));
  // Open next steps owned by this person, under any name they've appeared as.
  const names = new Set([norm(p.name), ...aliases]);
  const actions = db
    .prepare(
      `SELECT a.*, m.title FROM action_items a JOIN meetings m ON m.id = a.meeting_id
        WHERE a.done = 0 AND a.owner IS NOT NULL ORDER BY a.created_at DESC`,
    )
    .all()
    .filter((a) => names.has(norm(a.owner)) || names.has(norm(a.owner).split(" ")[0]));
  return { ...p, aliases, meetings, actions };
}

export function updatePerson(id, { name, email, hidden, role, company, notes }) {
  const profile = { role, company, notes };
  if (Object.values(profile).some((v) => v !== undefined)) {
    for (const [k, v] of Object.entries(profile)) {
      if (v === undefined) continue;
      db.prepare(`UPDATE people SET ${k} = ? WHERE id = ?`).run(String(v).trim().slice(0, k === "notes" ? 2000 : 120) || null, id);
    }
    db.prepare(`UPDATE people SET profile_at = ? WHERE id = ?`).run(Date.now(), id);
  }
  if (name !== undefined && String(name).trim()) {
    db.prepare(`UPDATE people SET name = ? WHERE id = ?`).run(String(name).trim(), id);
    addAlias.run(norm(name), id);
  }
  if (email !== undefined) db.prepare(`UPDATE people SET email = ? WHERE id = ?`).run(email ? String(email).toLowerCase().trim() : null, id);
  if (hidden !== undefined) db.prepare(`UPDATE people SET hidden = ? WHERE id = ?`).run(hidden ? 1 : 0, id);
}

/** Fold `fromId` into `intoId`: meetings, names and email move across. */
export function mergePeople(fromId, intoId) {
  if (fromId === intoId) return;
  const from = db.prepare(`SELECT * FROM people WHERE id = ?`).get(fromId);
  const into = db.prepare(`SELECT * FROM people WHERE id = ?`).get(intoId);
  if (!from || !into) throw new Error("unknown person");
  db.transaction(() => {
    for (const r of db.prepare(`SELECT * FROM meeting_people WHERE person_id = ?`).all(fromId)) {
      const cur = db.prepare(`SELECT * FROM meeting_people WHERE meeting_id = ? AND person_id = ?`).get(r.meeting_id, intoId);
      if (cur) {
        db.prepare(`UPDATE meeting_people SET spoke = MAX(spoke, ?), invited = MAX(invited, ?), response = COALESCE(response, ?) WHERE meeting_id = ? AND person_id = ?`)
          .run(r.spoke, r.invited, r.response, r.meeting_id, intoId);
      } else {
        db.prepare(`INSERT INTO meeting_people (meeting_id, person_id, spoke, invited, response) VALUES (?, ?, ?, ?, ?)`)
          .run(r.meeting_id, intoId, r.spoke, r.invited, r.response);
      }
    }
    db.prepare(`UPDATE person_aliases SET person_id = ? WHERE person_id = ?`).run(intoId, fromId);
    db.prepare(`UPDATE person_emails SET person_id = ? WHERE person_id = ?`).run(intoId, fromId);
    addAlias.run(norm(from.name), intoId);
    db.prepare(`DELETE FROM people WHERE id = ?`).run(fromId);
    if (!into.email && from.email) db.prepare(`UPDATE people SET email = ? WHERE id = ?`).run(from.email, intoId);
    // Both had an address: keep the second, so later calls from it land here too.
    else if (from.email && from.email !== into.email) addEmail.run(from.email, intoId);
    // Keep what was noted about the person being folded in, where the other has nothing.
    for (const k of ["role", "company", "notes"]) {
      if (!into[k] && from[k]) db.prepare(`UPDATE people SET ${k} = ?, profile_at = ? WHERE id = ?`).run(from[k], Date.now(), intoId);
    }
  })();
}

/**
 * Tidy People from an address book: [{email, name, company, title, card}].
 * - two people who are one contact card become one;
 * - someone known only by their address takes the contact's name;
 * - an empty company or role is filled (what you typed is never replaced);
 * - someone known only by a full name gets the address of the one contact
 *   with exactly that name.
 */
export function applyContacts(contacts = []) {
  const out = { named: 0, profiled: 0, merged: 0, linked: 0 };
  const letters = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const calls = (id) => db.prepare(`SELECT COUNT(*) n FROM meeting_people WHERE person_id = ?`).get(id).n;
  const list = contacts.filter((c) => c?.email && !isSelf(null, c.email));
  db.transaction(() => {
    const cards = new Map();
    for (const c of list) {
      if (!c.card) continue;
      if (!cards.has(c.card)) cards.set(c.card, []);
      cards.get(c.card).push(c.email);
    }
    for (const emails of cards.values()) {
      if (emails.length < 2) continue;
      const found = new Map();
      for (const e of emails) {
        const p = byEmail.get(e);
        if (p) found.set(p.id, p);
      }
      if (!found.size) continue;
      const [keep, ...rest] = [...found.values()].sort((a, b) => calls(b.id) - calls(a.id));
      for (const r of rest) {
        mergePeople(r.id, keep.id);
        out.merged++;
      }
      for (const e of emails) if (e !== keep.email) addEmail.run(e, keep.id);
    }
    for (const c of list) {
      const p = byEmail.get(c.email);
      if (!p) continue;
      const local = (p.email || c.email).split("@")[0];
      // Guessed from the address, or the contact's name with a label tacked on
      // ("Kathy Briden - Briden Consulting").
      const labelled = c.name && p.name && norm(p.name).startsWith(`${norm(c.name)} `) && /^\s*[-–|,(]/.test(p.name.slice(c.name.length));
      const guessed = !p.name || /@/.test(p.name) || letters(p.name) === letters(local) || labelled;
      if (c.name && guessed && p.name !== c.name) {
        db.prepare(`UPDATE people SET name = ? WHERE id = ?`).run(c.name, p.id);
        addAlias.run(norm(c.name), p.id);
        out.named++;
      }
      const fill = {};
      // A "company" that is just the person's own name says nothing.
      if (!p.company && c.company && norm(c.company) !== norm(c.name || p.name)) fill.company = c.company;
      if (!p.role && c.title) fill.role = c.title;
      if (Object.keys(fill).length) {
        for (const [k, v] of Object.entries(fill)) db.prepare(`UPDATE people SET ${k} = ? WHERE id = ?`).run(String(v).slice(0, 120), p.id);
        db.prepare(`UPDATE people SET profile_at = ? WHERE id = ?`).run(Date.now(), p.id);
        out.profiled++;
      }
    }
    // Known by a full name only: the one contact with exactly that name.
    const byName = new Map();
    for (const c of list) {
      if (!c.name || !/\s/.test(c.name.trim())) continue;
      const k = norm(c.name);
      if (!byName.has(k)) byName.set(k, new Set());
      byName.get(k).add(c.card || c.email);
    }
    for (const p of db.prepare(`SELECT * FROM people WHERE email IS NULL`).all()) {
      if (!/\s/.test(String(p.name || "").trim()) || byName.get(norm(p.name))?.size !== 1) continue;
      const c = list.find((x) => x.name && norm(x.name) === norm(p.name));
      const holder = byEmail.get(c.email);
      if (holder && holder.id !== p.id) {
        mergePeople(p.id, holder.id);
        out.merged++;
      } else if (!holder) {
        db.prepare(`UPDATE people SET email = ? WHERE id = ?`).run(c.email, p.id);
        out.linked++;
      }
    }
  })();
  return out;
}

/** The people on a call who have a profile: [{name, email, role, company, notes, at}]. */
export function profilesForMeeting(meetingId) {
  return db
    .prepare(
      `SELECT p.name, p.email, p.role, p.company, p.notes, p.profile_at AS at
         FROM meeting_people mp JOIN people p ON p.id = mp.person_id
        WHERE mp.meeting_id = ? AND (p.role IS NOT NULL OR p.company IS NOT NULL OR p.notes IS NOT NULL)
        ORDER BY p.email, p.name`,
    )
    .all(meetingId);
}

/** Profiles that arrived with a meeting from another computer: the newer one wins. */
export function applyProfiles(profiles = []) {
  for (const f of profiles) {
    const p = (f.email && byEmail.get(String(f.email).toLowerCase())) || (f.name && byAlias.get(norm(f.name)));
    if (!p || Number(f.at || 0) <= Number(p.profile_at || 0)) continue;
    db.prepare(`UPDATE people SET role = ?, company = ?, notes = ?, profile_at = ? WHERE id = ?`).run(
      f.role || null,
      f.company || null,
      f.notes || null,
      Number(f.at),
      p.id,
    );
  }
}

/** Meeting ids attended by every one of these people. */
export function meetingsWithPeople(personIds) {
  const ids = personIds.map(Number).filter(Boolean);
  if (!ids.length) return null;
  const rows = db
    .prepare(
      `SELECT meeting_id FROM meeting_people WHERE person_id IN (${ids.map(() => "?").join(",")})
        GROUP BY meeting_id HAVING COUNT(DISTINCT person_id) = ?`,
    )
    .all(...ids, ids.length);
  return new Set(rows.map((r) => r.meeting_id));
}

/** People per meeting, for the meetings list. */
export function peopleForMeetings(meetingIds) {
  if (!meetingIds.length) return {};
  const rows = db
    .prepare(
      `SELECT mp.meeting_id, p.id, p.name FROM meeting_people mp JOIN people p ON p.id = mp.person_id
        WHERE p.hidden = 0 AND mp.meeting_id IN (${meetingIds.map(() => "?").join(",")})
        ORDER BY mp.spoke DESC, p.name`,
    )
    .all(...meetingIds);
  const out = {};
  for (const r of rows) (out[r.meeting_id] ||= []).push({ id: r.id, name: r.name });
  return out;
}


// ---- Merging by hand, and remembering it ---------------------------------
// People are worked out on each computer from its own captures, so a merge
// made here is remembered as "these two are one" (or "these two are not") and
// travels in the shared settings file for the other computers to repeat.
db.exec(`CREATE TABLE IF NOT EXISTS people_links (
  a TEXT NOT NULL, b TEXT NOT NULL, kind TEXT NOT NULL, into_key TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
)`);
const keyOf = (p) => (p.email ? p.email.toLowerCase() : `name:${norm(p.name)}`);
const pairOf = (x, y) => (x < y ? [x, y] : [y, x]);
const putLink = db.prepare(
  `INSERT INTO people_links (a, b, kind, into_key, at) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(a, b) DO UPDATE SET kind = excluded.kind, into_key = excluded.into_key, at = excluded.at WHERE excluded.at > people_links.at`,
);
function byKey(key) {
  if (!key) return null;
  if (!key.startsWith("name:")) return byEmail.get(key) || null;
  const n = key.slice(5);
  return byAlias.get(n) || db.prepare(`SELECT * FROM people`).all().find((p) => norm(p.name) === n) || null;
}

/** Merge several people into one, on your say-so. */
export function mergeByHand(ids, intoId) {
  const into = db.prepare(`SELECT * FROM people WHERE id = ?`).get(intoId);
  if (!into) throw new Error("unknown person");
  const intoKey = keyOf(into);
  let n = 0;
  for (const id of [...new Set(ids.map(Number))]) {
    if (id === intoId) continue;
    const from = db.prepare(`SELECT * FROM people WHERE id = ?`).get(id);
    if (!from) continue;
    const fromKey = keyOf(from);
    mergePeople(id, intoId);
    if (fromKey !== intoKey) putLink.run(...pairOf(fromKey, intoKey), "same", intoKey, Date.now());
    n++;
  }
  return n;
}

/** "These two are different people": stop suggesting them. */
export function markDistinct(idA, idB) {
  const a = db.prepare(`SELECT * FROM people WHERE id = ?`).get(idA);
  const b = db.prepare(`SELECT * FROM people WHERE id = ?`).get(idB);
  if (!a || !b) throw new Error("unknown person");
  putLink.run(...pairOf(keyOf(a), keyOf(b)), "different", null, Date.now());
}

export const peopleShared = () => db.prepare(`SELECT a, b, kind, into_key "into", at FROM people_links ORDER BY a, b`).all();

/** Both computers' lists as one; the later word on a pair wins. */
export function mergePeopleShared(local = [], remote = []) {
  const out = new Map();
  for (const l of [...(remote || []), ...(local || [])]) {
    if (!l?.a || !l?.b) continue;
    const k = `${l.a}|${l.b}`;
    const cur = out.get(k);
    if (!cur || (l.at || 0) > (cur.at || 0)) out.set(k, l);
  }
  return [...out.values()].sort((x, y) => (x.a + x.b).localeCompare(y.a + y.b));
}

/** Repeat here the merges made on another computer. Returns how many were made. */
export function applyPeopleShared(list = []) {
  let n = 0;
  for (const l of list || []) {
    if (!l?.a || !l?.b || !l.kind) continue;
    putLink.run(l.a, l.b, l.kind, l.into || null, l.at || 0);
    if (l.kind !== "same") continue;
    const into = byKey(l.into);
    const from = byKey(l.into === l.a ? l.b : l.a);
    if (into && from && into.id !== from.id) {
      mergePeople(from.id, into.id);
      n++;
    }
  }
  return n;
}

/** Pairs in People that look like one person, best guess of which to keep first. */
export function duplicateSuggestions() {
  const list = listPeople({});
  const letters = (s) => norm(s).replace(/[^\p{L}\p{N}]/gu, "");
  const tokens = (p) => norm(p.name).split(" ").filter(Boolean);
  const isAddress = (p) => p.name.includes("@");
  const apart = new Set(db.prepare(`SELECT a, b FROM people_links WHERE kind = 'different'`).all().map((r) => `${r.a}|${r.b}`));
  const seen = new Set();
  const out = [];
  const add = (x, y, why) => {
    if (x.id === y.id) return;
    const k = pairOf(x.id, y.id).join("-");
    if (seen.has(k) || apart.has(pairOf(keyOf(x), keyOf(y)).join("|"))) return;
    seen.add(k);
    // Keep the fuller record: a real name over an address, then an address on file, then more calls.
    const score = (p) => (isAddress(p) ? 0 : 4) + (tokens(p).length > 1 ? 2 : 0) + (p.email ? 1 : 0) + Math.min(p.meetings, 500) / 1000;
    const [keep, other] = score(x) >= score(y) ? [x, y] : [y, x];
    out.push({ keep, other, why });
  };
  for (const p of list) {
    for (const q of list) {
      if (q.id <= p.id) continue;
      if (letters(p.name) && letters(p.name) === letters(q.name)) add(p, q, "Same name");
    }
    // A first name alone, and only one person here with that first name.
    if (tokens(p).length === 1 && !isAddress(p) && !p.email) {
      const full = list.filter((q) => q.id !== p.id && tokens(q).length > 1 && tokens(q)[0] === tokens(p)[0]);
      if (full.length === 1) add(p, full[0], `Only one ${full[0].name.split(" ")[0]} here has a full name`);
    }
    // An address that spells out someone else's name.
    if (p.email) {
      const local = letters(p.email.split("@")[0]);
      for (const q of list) {
        if (q.id === p.id || isAddress(q) || tokens(q).length < 2) continue;
        const n = letters(q.name);
        if (n.length >= 6 && local.includes(n) && q.email !== p.email && (isAddress(p) || !p.email || tokens(p).length < 2)) add(p, q, "The address spells this name");
      }
    }
  }
  return out;
}
