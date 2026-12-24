// A capture can have up to three transcripts. One is "in use": the summary,
// the notes Doc, Copy and anything sent on are made from it. You can pick it
// per capture; left alone, it's the most complete one.
//   audio     transcribed by ClearNote from the recording
//   captions  the call's live captions, captured by ClearNote
//   google    Google Meet's own transcript, from its notes Doc
import { db } from "./db.js";
import "./audio.js"; // the merged-transcript columns on meetings
import "./gemini.js"; // the Google Meet notes columns and table

export const TRANSCRIPTS = ["audio", "captions", "google"];
export const TRANSCRIPT_LABEL = { audio: "From audio", captions: "From captions", google: "From Google Meet" };

{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  if (!cols.includes("transcript_choice")) db.exec(`ALTER TABLE meetings ADD COLUMN transcript_choice TEXT`);
}

const words = (lines) => lines.reduce((n, l) => n + String(l.text || "").split(/\s+/).filter(Boolean).length, 0);

/** Every transcript a capture has: { audio?: [lines], captions?: [...], google?: [...] }. */
export function transcriptsOf(meetingId) {
  const m = db.prepare(`SELECT merged_json, record_type, gemini_doc_id FROM meetings WHERE id = ?`).get(meetingId);
  if (!m) return {};
  const out = {};
  if (m.merged_json) {
    const lines = JSON.parse(m.merged_json);
    if (lines.length) out.audio = lines.map((l) => ({ speaker: l.speaker, text: l.text, startMs: l.startMs, endMs: l.endMs ?? null, inferred: l.inferred }));
  }
  const segs = db
    .prepare(`SELECT speaker, text, start_ms, end_ms FROM segments WHERE meeting_id = ? ORDER BY start_ms, seq`)
    .all(meetingId)
    .map((s) => ({ speaker: s.speaker, text: s.text, startMs: s.start_ms, endMs: s.end_ms }));
  // Where ClearNote captured nothing itself, the stored lines are Google's.
  if (segs.length) out[m.record_type === "gemini" ? "google" : "captions"] = segs;
  if (!out.google && m.gemini_doc_id) {
    try {
      const note = db.prepare(`SELECT parsed_json FROM gemini_notes WHERE file_id = ?`).get(m.gemini_doc_id);
      const lines = note?.parsed_json ? JSON.parse(note.parsed_json).transcript || [] : [];
      if (lines.length) out.google = lines.map((l) => ({ speaker: l.speaker, text: l.text, startMs: l.startMs, endMs: l.endMs ?? null }));
    } catch {
      /* Gemini notes not set up */
    }
  }
  return out;
}

/** Which transcript is in use, which would be without a choice, and how long each is. */
export function transcriptState(meetingId) {
  const all = transcriptsOf(meetingId);
  const counts = Object.fromEntries(Object.entries(all).map(([k, lines]) => [k, words(lines)]));
  // Most complete first; on a tie, audio, then captions, then Google's.
  const auto = TRANSCRIPTS.filter((k) => all[k]).sort((a, b) => counts[b] - counts[a])[0] || null;
  const choice = db.prepare(`SELECT transcript_choice FROM meetings WHERE id = ?`).get(meetingId)?.transcript_choice || null;
  return { inUse: choice && all[choice] ? choice : auto, auto, choice: choice && all[choice] ? choice : null, counts };
}

/** The lines to work from: a named transcript if it exists, else the one in use. */
export function chosenTranscript(meetingId, from) {
  const all = transcriptsOf(meetingId);
  const source = from && all[from] ? from : transcriptState(meetingId).inUse;
  return { source, lines: source ? all[source] : [] };
}

export function setTranscriptChoice(meetingId, choice) {
  db.prepare(`UPDATE meetings SET transcript_choice = ? WHERE id = ?`).run(TRANSCRIPTS.includes(choice) ? choice : null, meetingId);
}
