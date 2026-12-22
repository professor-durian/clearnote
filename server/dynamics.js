// Call dynamics: who spoke how much, who asked questions, who cut in.
// Everything here is counted from the transcript and the voice turns; nothing
// is inferred about anyone's character.

import { db } from "./db.js";
import * as config from "./config.js";
import { isSelf, norm } from "./people.js";

{
  const have = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  // {name: {made, received}}: counted from voice turns when a call's audio is
  // processed, and kept with the meeting so your other computers have it too.
  if (!have.includes("interruptions_json")) db.exec(`ALTER TABLE meetings ADD COLUMN interruptions_json TEXT`);
}

const wordCount = (t) => (String(t).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
const questionCount = (t) => (String(t).match(/\?+/g) || []).length;
const unknown = (s) => !s || /^(unknown|speaker\b)/i.test(s);

/** The best transcript a meeting has, as [{speaker, text, startMs, endMs}]. */
export function linesOf(meetingId) {
  const m = db.prepare(`SELECT merged_json FROM meetings WHERE id = ?`).get(meetingId);
  if (m?.merged_json) return JSON.parse(m.merged_json);
  return db
    .prepare(`SELECT speaker, text, start_ms AS startMs, end_ms AS endMs FROM segments WHERE meeting_id = ? ORDER BY start_ms, seq`)
    .all(meetingId);
}

/**
 * Count who cut in on whom, from voice turns ([{startMs, endMs, voice}], which
 * can overlap) and the transcript lines that name each voice. B cuts in on A
 * when B starts a turn of at least 1.5 s while A has been talking for at least
 * a second and carries on for a moment longer. Short "yeah"s don't count.
 */
export function countInterruptions(lines, voiceTurns) {
  const overlap = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
  // Name each voice by the speaker whose lines it overlaps most.
  const tally = new Map();
  for (const l of lines) {
    if (unknown(l.speaker) || l.source === "captions") continue;
    for (const v of voiceTurns) {
      const o = overlap(l.startMs, l.endMs, v.startMs, v.endMs);
      if (!o) continue;
      const t = tally.get(v.voice) || new Map();
      t.set(l.speaker, (t.get(l.speaker) || 0) + o);
      tally.set(v.voice, t);
    }
  }
  const name = new Map();
  for (const [voice, t] of tally) {
    const total = [...t.values()].reduce((a, b) => a + b, 0);
    const [top, ms] = [...t.entries()].sort((a, b) => b[1] - a[1])[0];
    if (ms / total >= 0.6) name.set(voice, top);
  }
  const out = {};
  const bump = (who, key) => {
    out[who] ||= { made: 0, received: 0 };
    out[who][key]++;
  };
  const turns = voiceTurns.filter((v) => name.has(v.voice)).sort((a, b) => a.startMs - b.startMs);
  for (const b of turns) {
    if (b.endMs - b.startMs < 1500) continue;
    const a = turns.find((x) => x.voice !== b.voice && name.get(x.voice) !== name.get(b.voice) && x.startMs <= b.startMs - 1000 && x.endMs >= b.startMs + 500);
    if (!a) continue;
    bump(name.get(b.voice), "made");
    bump(name.get(a.voice), "received");
  }
  return out;
}

/** Store a call's interruption counts (called when its audio is processed). */
export function saveInterruptions(meetingId, lines, voiceTurns) {
  if (!voiceTurns?.length) return;
  db.prepare(`UPDATE meetings SET interruptions_json = ? WHERE id = ?`).run(JSON.stringify(countInterruptions(lines, voiceTurns)), meetingId);
}

/**
 * One call's figures: per speaker, share of the words spoken, questions asked
 * and (when voices were grouped) times they cut in or were cut in on.
 */
export function meetingDynamics(meetingId) {
  const m = db.prepare(`SELECT platform, merged_json IS NOT NULL AS enhanced, interruptions_json FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) return null;
  let lines = linesOf(meetingId);
  // Captions off and several other people: their voices arrive as one
  // unnamed "Speaker". Count them together rather than not at all.
  const me = config.get("displayName");
  const mine = (s) => isSelf(s) || (!!me && (norm(s) === norm(me) || norm(s).startsWith(`${norm(me)} `)));
  const grouped = lines.some((l) => l.speaker === "Speaker") && !lines.some((l) => !unknown(l.speaker) && !mine(l.speaker));
  if (grouped) lines = lines.map((l) => (l.speaker === "Speaker" ? { ...l, speaker: "Everyone else" } : l));
  const by = new Map();
  let total = 0;
  let unknownWords = 0;
  let prev = null;
  for (const l of lines) {
    const w = wordCount(l.text);
    if (!w) continue;
    total += w;
    if (unknown(l.speaker)) {
      unknownWords += w;
      prev = null;
      continue;
    }
    const s = by.get(l.speaker) || { speaker: l.speaker, words: 0, questions: 0, turns: 0 };
    s.words += w;
    s.questions += questionCount(l.text);
    if (prev !== l.speaker) s.turns++;
    prev = l.speaker;
    by.set(l.speaker, s);
  }
  if (!total || by.size < 2) return null;
  const cuts = m.interruptions_json ? JSON.parse(m.interruptions_json) : null;
  const speakers = [...by.values()]
    .map((s) => ({
      ...s,
      share: s.words / total,
      // "Scott" in Settings also covers "Scott Pressimone" in a transcript.
      self: mine(s.speaker),
      cutIn: cuts ? cuts[s.speaker]?.made || 0 : null,
      wasCutIn: cuts ? cuts[s.speaker]?.received || 0 : null,
    }))
    .sort((a, b) => b.words - a.words);

  const tracks = db.prepare(`SELECT track FROM audio_tracks WHERE meeting_id = ? AND bytes > 0`).all(meetingId).map((t) => t.track);
  const hasMic = tracks.includes("mic");
  const selfWords = speakers.filter((s) => s.self).reduce((a, s) => a + s.words, 0);
  // How far to trust the names. Zoom calls captured before speakers were named
  // from their pictures credited the owner's words to other people.
  let confidence = "medium";
  const notes = [];
  if (unknownWords / total > 0.15) {
    confidence = "low";
    notes.push("Many lines have no speaker name.");
  } else if (m.platform === "zoom" && !m.enhanced && !selfWords) {
    confidence = "low";
    notes.push("Your own words were probably credited to other people on this call.");
  } else if (m.enhanced && cuts) {
    confidence = "high";
  }
  if (m.enhanced && !hasMic && confidence !== "low") notes.push("Your microphone wasn't recorded, so your own share may be understated.");
  if (grouped) notes.push("Captions were off, so the other voices on the call are counted together.");
  return { speakers, totalWords: total, confidence, notes, interruptionsMeasured: !!cuts, fromAudio: !!m.enhanced, grouped };
}

/**
 * One person across their calls: their figures in each call, plus averages
 * and the direction of their speaking share. Calls with uncertain names are
 * listed but left out of the averages.
 */
export function personDynamics(person, meetingIds) {
  const names = new Set([norm(person.name), ...(person.aliases || []).map(norm)]);
  const first = norm(person.name).split(" ")[0];
  const perCall = {};
  const counted = [];
  for (const id of meetingIds) {
    const d = meetingDynamics(id);
    if (!d) continue;
    const s = d.speakers.find((x) => names.has(norm(x.speaker))) || d.speakers.find((x) => norm(x.speaker).split(" ")[0] === first);
    if (!s) continue;
    perCall[id] = { share: s.share, questions: s.questions, cutIn: s.cutIn, wasCutIn: s.wasCutIn, confidence: d.confidence };
    if (d.confidence !== "low") counted.push({ id, ...perCall[id] });
  }
  if (!counted.length) return { perCall, summary: null };
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const withCuts = counted.filter((c) => c.cutIn !== null);
  const summary = {
    calls: counted.length,
    share: avg(counted.map((c) => c.share)),
    questions: avg(counted.map((c) => c.questions)),
    cutIn: withCuts.length ? avg(withCuts.map((c) => c.cutIn)) : null,
    wasCutIn: withCuts.length ? avg(withCuts.map((c) => c.wasCutIn)) : null,
    cutCalls: withCuts.length,
    trend: null,
  };
  // meetingIds arrive newest first. With four or more calls, compare the
  // newer half with the older half.
  if (counted.length >= 4) {
    const half = Math.floor(counted.length / 2);
    summary.trend = { recent: avg(counted.slice(0, half).map((c) => c.share)), earlier: avg(counted.slice(half).map((c) => c.share)) };
  }
  return { perCall, summary };
}
