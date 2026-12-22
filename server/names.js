// The names of the people on a call, used to spell them right: given to the
// transcriber up front, and used to correct captions that guessed ("Liam" for
// "Lliam"). Only names connected to that call are used, so a different Liam
// elsewhere is never changed.

import { db } from "./db.js";
import * as config from "./config.js";
import { isSelf } from "./people.js";

/**
 * A call recorded with captions off (a call you host, say) has no speaker
 * names: your microphone is you, and the call's sound is just "Speaker". When
 * the calendar says there was exactly one other person, that voice is theirs.
 * Renames those lines in place and records who spoke; returns the name used.
 * With several other invitees the voices can't be told apart, so they stay.
 */
export function nameCallSpeaker(meetingId, lines) {
  if (!lines.some((l) => l.speaker === "Speaker")) return null;
  const mine = (s) => isSelf(s) || /^you$/i.test(s) || s === config.get("displayName");
  const m = db.prepare(`SELECT calendar_event_id FROM meetings WHERE id = ?`).get(meetingId);
  let name = null;
  // Only when nobody else was named: a named speaker means captions were on.
  if (m?.calendar_event_id && !lines.some((l) => l.speaker !== "Speaker" && !mine(l.speaker))) {
    const others = db
      .prepare(`SELECT email, name, response FROM event_attendees WHERE event_id = ?`)
      .all(m.calendar_event_id)
      .filter((a) => !isSelf(a.name, a.email) && a.response !== "declined" && !/resource\.calendar\.google\.com$/i.test(a.email || ""));
    if (others.length === 1) {
      const a = others[0];
      let known = null;
      try {
        known = a.email ? db.prepare(`SELECT name FROM people WHERE lower(email) = lower(?)`).get(a.email)?.name : null;
      } catch {
        /* People not set up yet */
      }
      name = (known || a.name || "").replace(/\s+-\s+.*$/, "").trim() || null;
      if (name && /@/.test(name)) name = null;
    }
  }
  if (name) {
    for (const l of lines) {
      if (l.speaker !== "Speaker") continue;
      l.speaker = name;
      l.inferred = false; // the only other person on the call: not a guess
    }
  }
  // Who spoke, for the People panel: captions would normally have supplied it.
  const add = db.prepare(`INSERT OR IGNORE INTO participants (meeting_id, name) VALUES (?, ?)`);
  for (const s of new Set(lines.map((l) => l.speaker))) if (s && s !== "Speaker" && !/^unknown/i.test(s)) add.run(meetingId, s);
  return name;
}

/** Full names connected to a call: invitees, speakers, linked people, you. */
export function namesForMeeting(meetingId) {
  const names = new Set();
  const add = (n) => {
    const s = String(n || "").trim();
    if (s && !/@/.test(s) && !/^(unknown|speaker\b|you$)/i.test(s) && /\p{L}/u.test(s)) names.add(s.replace(/\s+-\s+.*$/, "")); // "Kathy Briden - Briden Consulting" -> "Kathy Briden"
  };
  const m = db.prepare(`SELECT calendar_event_id FROM meetings WHERE id = ?`).get(meetingId);
  if (m?.calendar_event_id) {
    for (const a of db.prepare(`SELECT name FROM event_attendees WHERE event_id = ?`).all(m.calendar_event_id)) add(a.name);
  }
  for (const p of db.prepare(`SELECT name FROM participants WHERE meeting_id = ?`).all(meetingId)) add(p.name);
  try {
    for (const p of db
      .prepare(`SELECT p.name FROM meeting_people mp JOIN people p ON p.id = mp.person_id WHERE mp.meeting_id = ?`)
      .all(meetingId))
      add(p.name);
  } catch {
    /* People not set up yet */
  }
  add(config.get("displayName"));
  return [...names];
}

/** A prompt for the transcriber: the names (and companies) it should expect, spelled right. */
export function transcriberPrompt(names, companies = []) {
  if (!names.length) return "";
  const co = [...new Set(companies.map((c) => String(c || "").trim()).filter(Boolean))];
  return `Meeting with ${names.join(", ")}.${co.length ? ` Companies: ${co.join(", ")}.` : ""}`;
}

/** Companies of the people on a call, from their profiles. */
export function companiesForMeeting(meetingId) {
  try {
    return db
      .prepare(
        `SELECT DISTINCT p.company FROM meeting_people mp JOIN people p ON p.id = mp.person_id
          WHERE mp.meeting_id = ? AND p.company IS NOT NULL`,
      )
      .all(meetingId)
      .map((r) => r.company);
  } catch {
    return [];
  }
}

function distance(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Everyday words one letter away from a name are left alone.
const COMMON = new Set(["will", "mark", "rose", "faith", "hope", "grace", "joy", "bill", "pat", "sue", "art", "ken", "eric", "jim", "kate", "anne"]);

/**
 * Correct near-miss spellings of the call's names in a piece of text: a word
 * one letter off a name (capitalised, same first letter, at least four letters) becomes the
 * name. "Liam" -> "Lliam", "Briddon" -> "Briden".
 */
export function fixNames(text, names) {
  const parts = new Map(); // lower-case -> correct spelling
  for (const n of names) for (const w of n.split(/\s+/)) if (w.length >= 3) parts.set(w.toLowerCase(), w);
  if (!parts.size) return text;
  return String(text).replace(/\p{L}[\p{L}'’]*/gu, (word) => {
    const low = word.toLowerCase();
    // A name written in lowercase ("peter") gets its capital, unless it's also an everyday word.
    if (parts.has(low)) return COMMON.has(low) && word[0] !== word[0].toUpperCase() ? word : parts.get(low);
    // Only capitalised words, as names are written: "homes" never becomes "Holmes".
    if (word.length < 4 || COMMON.has(low) || word[0] !== word[0].toUpperCase()) return word;
    for (const [k, right] of parts) {
      if (k.length < 4 || k[0] !== low[0]) continue;
      if (distance(low, k) === 1) return right;
    }
    return word;
  });
}

/** Correct the name spellings in a call's caption lines (once it has ended). */
export function fixMeetingNames(meetingId) {
  const names = namesForMeeting(meetingId);
  if (!names.length) return 0;
  const upd = db.prepare(`UPDATE segments SET text = ? WHERE id = ?`);
  let changed = 0;
  db.transaction(() => {
    for (const s of db.prepare(`SELECT id, text FROM segments WHERE meeting_id = ?`).all(meetingId)) {
      const t = fixNames(s.text, names);
      if (t !== s.text) {
        upd.run(t, s.id);
        changed++;
      }
    }
  })();
  return changed;
}

/** Light tidy for stretches the transcriber left in lowercase: "i" -> "I", capital at the start. */
export function tidyCase(text) {
  let t = String(text).replace(/\bi(?=('m|'ve|'ll|'d)?\b)/g, "I");
  t = t.replace(/(^|[.?!]\s+)([a-z])/g, (_, a, b) => a + b.toUpperCase());
  return t;
}
