// A call recorded without captions has voices but no names. The voices are
// grouped on the Mac that holds the audio ("Speaker 1", "Speaker 2", …); here
// the transcript itself says who each one is: people introduce themselves,
// are addressed by name, and talk from their own role. A model reads it with
// the invite list and each person's profile, and only confident matches are
// applied. The rest stay "Speaker N".
import { db } from "./db.js";
import * as config from "./config.js";
import { isSelf, syncMeetingPeople } from "./people.js";
import { whoIsSpeaking } from "./ai.js";

const LABEL = /^Speaker(?: \d+)?$/;

/** The other people invited to a call (not you, not declined, not rooms). */
export function invitedOthers(meetingId, { all = false } = {}) {
  const m = db.prepare(`SELECT calendar_event_id, attended_json FROM meetings WHERE id = ?`).get(meetingId);
  if (!m?.calendar_event_id) return [];
  // You said who was there: that beats the invite list.
  let attended = null;
  try {
    attended = m.attended_json ? JSON.parse(m.attended_json).map((x) => String(x).toLowerCase()) : null;
  } catch {
    attended = null;
  }
  const profile = (email) => {
    try {
      return email ? db.prepare(`SELECT name, role, company, notes FROM people WHERE lower(email) = lower(?)`).get(email) : null;
    } catch {
      return null;
    }
  };
  return db
    .prepare(`SELECT name, email, response, organizer FROM event_attendees WHERE event_id = ?`)
    .all(m.calendar_event_id)
    .filter((a) => !isSelf(a.name, a.email) && a.response !== "declined" && !/resource\.calendar\.google\.com$/i.test(a.email || ""))
    .map((a) => {
      const p = profile(a.email) || {};
      const name = String(p.name || a.name || "").replace(/\s+-\s+.*$/, "").trim();
      return {
        // No name on the invite: the address is all there is to go on.
        name: name && !/@/.test(name) ? name : "",
        email: a.email || "",
        role: p.role || "",
        company: p.company || "",
        notes: p.notes || "",
        organizer: !!a.organizer,
      };
    })
    .filter((p) => all || !attended || attended.includes(p.email.toLowerCase()) || attended.includes(p.name.toLowerCase()));
}

/** Tell ClearNote who was actually on the call (emails or names); null clears it. */
export function setAttended(meetingId, list) {
  const v = Array.isArray(list) ? JSON.stringify(list.map((x) => String(x).trim()).filter(Boolean)) : null;
  db.prepare(`UPDATE meetings SET attended_json = ? WHERE id = ?`).run(v, meetingId);
}

/** What the Name the speakers dialog shows: each voice with a sample, and who it could be. */
export function speakerState(meetingId) {
  const m = db.prepare(`SELECT merged_json, attended_json FROM meetings WHERE id = ?`).get(meetingId);
  const lines = m?.merged_json ? JSON.parse(m.merged_json) : [];
  const me = (s) => isSelf(s) || s === config.get("displayName");
  const voices = new Map();
  for (const l of lines) {
    if (!l.speaker || me(l.speaker)) continue;
    const v = voices.get(l.speaker) || { label: l.speaker, named: !LABEL.test(l.speaker), words: 0, sample: "" };
    const n = String(l.text || "").split(/\s+/).length;
    v.words += n;
    if (n > 12 && v.sample.length < 20) v.sample = String(l.text).split(/\s+/).slice(0, 30).join(" ");
    voices.set(l.speaker, v);
  }
  let attended = null;
  try {
    attended = m?.attended_json ? JSON.parse(m.attended_json) : null;
  } catch {
    attended = null;
  }
  return { voices: [...voices.values()], invited: invitedOthers(meetingId, { all: true }), attended };
}

/** Voice labels still without a name in a transcript. */
export const voiceLabels = (lines) => [...new Set((lines || []).map((l) => l.speaker).filter((s) => LABEL.test(String(s || ""))))];

/**
 * The transcript, shortened for the model: every line that names someone or
 * sounds like an introduction is kept whole, the rest are cut to their start.
 */
export function compactTranscript(lines, names = [], { keep = 45, max = 9000 } = {}) {
  const firsts = names.map((n) => String(n).trim().split(/\s+/)[0]).filter((n) => n.length > 1);
  const cue = new RegExp(`\\b(${[...firsts.map((n) => n.replace(/[^\p{L}]/gu, "")), "my name", "i'm", "i am", "this is", "thanks", "thank you", "welcome"].filter(Boolean).join("|")})\\b`, "iu");
  let words = 0;
  const out = [];
  for (const l of lines) {
    const w = String(l.text || "").split(/\s+/);
    const text = cue.test(l.text) || w.length <= keep ? l.text : `${w.slice(0, keep).join(" ")} […]`;
    words += text.split(/\s+/).length;
    if (words > max) break;
    out.push(`${l.speaker}: ${text}`);
  }
  return out.join("\n");
}

/** Rename voices in the transcript; two voices may turn out to be one person. */
export function applyVoiceNames(meetingId, found, { byHand = false } = {}) {
  const m = db.prepare(`SELECT merged_json FROM meetings WHERE id = ?`).get(meetingId);
  if (!m?.merged_json) return [];
  const lines = JSON.parse(m.merged_json);
  const to = new Map(found.filter((f) => f.name && f.name !== f.label && (byHand || (f.confidence !== "low" && LABEL.test(f.label)))).map((f) => [f.label, f.name]));
  if (!to.size) return [];
  for (const l of lines) {
    if (!to.has(l.speaker)) continue;
    l.speaker = to.get(l.speaker);
    l.inferred = !byHand; // worked out from what was said, unless you said so yourself
  }
  db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), meetingId);
  // Remembered against the voice labels, so merging the audio again keeps them.
  let known = {};
  try {
    known = JSON.parse(db.prepare(`SELECT voice_names_json v FROM meetings WHERE id = ?`).get(meetingId)?.v || "{}");
  } catch {
    known = {};
  }
  for (const [label, name] of to) if (LABEL.test(label)) known[label] = { name, byHand };
  db.prepare(`UPDATE meetings SET voice_names_json = ? WHERE id = ?`).run(JSON.stringify(known), meetingId);
  const add = db.prepare(`INSERT OR IGNORE INTO participants (meeting_id, name) VALUES (?, ?)`);
  for (const name of new Set(to.values())) add.run(meetingId, name);
  try {
    syncMeetingPeople(meetingId);
  } catch {
    /* the People list catches up later */
  }
  return [...to].map(([label, name]) => ({ label, name }));
}

/**
 * Work out who each unnamed voice is. Returns { named, unsure, reason }.
 * Costs one AI call; nothing is called when there is nothing to name.
 */
export async function nameSpeakers(meetingId) {
  const m = db.prepare(`SELECT title, merged_json FROM meetings WHERE id = ?`).get(meetingId);
  const lines = m?.merged_json ? JSON.parse(m.merged_json) : [];
  const labels = voiceLabels(lines);
  if (!labels.length) return { named: [], unsure: [], reason: "Every speaker already has a name." };
  const others = invitedOthers(meetingId);
  if (!others.length) return { named: [], unsure: labels, reason: "This call isn't linked to a calendar event, so there are no names to choose from." };
  if (labels.length === 1 && others.length > 1)
    return {
      named: [],
      unsure: labels,
      reason: "The other voices on this call haven't been told apart yet. Use Transcribe the audio on the computer that recorded it, then try again.",
    };
  const me = config.get("displayName") || "You";
  const context = [
    `Call: ${m.title || "Untitled"}`,
    `Recorded by: ${me} (their lines are already named)`,
    `Other people invited:`,
    ...others.map((p) =>
      `- ${p.name || `(no name on the invite) ${p.email}`}${p.name && p.email ? ` <${p.email.replace(/^[^@]*/, "…")}>` : ""}${p.role ? `, ${p.role}` : ""}${p.company ? `, ${p.company}` : ""}${p.organizer ? " (organiser)" : ""}${p.notes ? `. ${p.notes}` : ""}`,
    ),
    `Voices to name: ${labels.join(", ")}`,
    ``,
    `Transcript (long lines are cut short):`,
    compactTranscript(lines, [...others.map((p) => p.name), me]),
  ].join("\n");
  const { speakers } = await whoIsSpeaking(context, meetingId);
  const found = (speakers || []).filter((s) => labels.includes(s.label));
  const named = applyVoiceNames(meetingId, found);
  const done = new Set(named.map((n) => n.label));
  return { named, unsure: labels.filter((l) => !done.has(l)), found };
}
