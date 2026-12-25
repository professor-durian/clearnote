// Optional audio layer: stores the recorded tracks, transcribes them locally
// and merges the result with the captions. Off unless the extension records.
//
// Tracks: "tab" (the meeting's sound: everyone else) and "mic" (you). The
// extension streams each as webm/opus chunks while the call runs, so a crash
// loses at most the last few seconds.

import express from "express";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, resolveMeetingId, getSegments } from "./db.js";
import { merge, capWords } from "./merge.js";
import { transcribeFile, transcriptionStatus } from "./transcribe.js";
import { namesForMeeting, companiesForMeeting, transcriberPrompt, fixNames, tidyCase, nameCallSpeaker } from "./names.js";
import { voicesReady, voiceTurns } from "./voices.js";
import { saveInterruptions } from "./dynamics.js";
import { MODEL_MB, brewPath, ensureVoiceModels, runSetup, setupState } from "./setup.js";
import * as config from "./config.js";
import { afterCalls } from "./quiet.js";
import { invitedOthers } from "./whois.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const AUDIO_DIR = process.env.CLEARNOTE_AUDIO_DIR || path.join(here, "audio");
const TRACKS = new Set(["tab", "mic"]);

db.exec(`
CREATE TABLE IF NOT EXISTS audio_tracks (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  track       TEXT NOT NULL,
  file        TEXT NOT NULL,
  offset_ms   INTEGER NOT NULL,
  end_ms      INTEGER,
  bytes       INTEGER NOT NULL DEFAULT 0,
  next_seq    INTEGER NOT NULL DEFAULT 0,
  finished    INTEGER NOT NULL DEFAULT 0,
  words_json  TEXT,
  PRIMARY KEY (meeting_id, track)
);
`);
{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  if (!cols.includes("record_type")) db.exec(`ALTER TABLE meetings ADD COLUMN record_type TEXT NOT NULL DEFAULT 'captions'`);
  if (!cols.includes("audio_status")) db.exec(`ALTER TABLE meetings ADD COLUMN audio_status TEXT`);
  if (!cols.includes("audio_error")) db.exec(`ALTER TABLE meetings ADD COLUMN audio_error TEXT`);
  if (!cols.includes("merged_json")) db.exec(`ALTER TABLE meetings ADD COLUMN merged_json TEXT`);
  const tcols = db.prepare(`PRAGMA table_info(audio_tracks)`).all().map((c) => c.name);
  if (!tcols.includes("voices_json")) db.exec(`ALTER TABLE audio_tracks ADD COLUMN voices_json TEXT`);
}

// Repair captures saved with an end before their start (closeMeeting now
// refuses that): end them where their captions or audio stopped.
db.exec(`
  UPDATE meetings SET ended_at = started_at + MAX(1000,
      COALESCE((SELECT MAX(end_ms) FROM segments s WHERE s.meeting_id = meetings.id), 0),
      COALESCE((SELECT MAX(end_ms) FROM audio_tracks t WHERE t.meeting_id = meetings.id), 0))
   WHERE ended_at IS NOT NULL AND ended_at < started_at`);

const getTrack = db.prepare(`SELECT * FROM audio_tracks WHERE meeting_id = ? AND track = ?`);
const tracksOf = db.prepare(`SELECT * FROM audio_tracks WHERE meeting_id = ? ORDER BY track`);
const setStatus = db.prepare(`UPDATE meetings SET audio_status = ?, audio_error = ? WHERE id = ?`);

function meetingDir(meetingId) {
  const dir = path.join(AUDIO_DIR, meetingId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Audio saved to Drive for a capture (by whichever Mac recorded it). */
export function driveAudio(meetingId) {
  try {
    const r = db.prepare(`SELECT audio_json FROM meeting_exports WHERE meeting_id = ?`).get(meetingId);
    const a = r?.audio_json ? JSON.parse(r.audio_json) : {};
    return Object.fromEntries(Object.entries(a).filter(([k, v]) => v?.driveId && (k === "call" || k === "mic")));
  } catch {
    return {};
  }
}

/**
 * Audio recorded on another Mac: download its call and mic MP3s from Drive so
 * this Mac can play and transcribe them. Returns true when tracks are ready.
 */
export async function fetchDriveAudio(meetingId) {
  if (tracksOf.all(meetingId).some((t) => t.bytes > 0)) return true;
  const parts = driveAudio(meetingId);
  if (!Object.keys(parts).length) return false;
  const { downloadFile } = await import("./drive.js");
  const dir = meetingDir(meetingId);
  const ins = db.prepare(
    `INSERT OR REPLACE INTO audio_tracks (meeting_id, track, file, offset_ms, end_ms, bytes, finished) VALUES (?, ?, ?, ?, NULL, ?, 1)`,
  );
  for (const [part, v] of Object.entries(parts)) {
    const track = part === "call" ? "tab" : "mic";
    const file = path.join(dir, `${track}.mp3`);
    await downloadFile(v.driveId, file);
    ins.run(meetingId, track, file, v.startMs || 0, statSync(file).size);
  }
  console.log(`[clearnote] fetched audio for ${meetingId} from Drive (${Object.keys(parts).join(", ")})`);
  return true;
}

/** Fields the dashboard needs, added to getMeeting()'s result. */
export function audioFields(meetingId) {
  const m = db.prepare(`SELECT record_type, audio_status, audio_error, merged_json FROM meetings WHERE id = ?`).get(meetingId);
  const tracks = tracksOf.all(meetingId).map((t) => ({
    track: t.track,
    bytes: t.bytes,
    offsetMs: t.offset_ms,
    endMs: t.end_ms,
    finished: !!t.finished,
    url: `/api/meetings/${meetingId}/audio/${t.track}`,
  }));
  return {
    recordType: m?.record_type || "captions",
    audioStatus: m?.audio_status || null,
    audioError: m?.audio_error || null,
    mergedLines: m?.merged_json ? JSON.parse(m.merged_json) : null,
    audioTracks: tracks,
    // On this Mac, or in Drive from the Mac that recorded it.
    hasAudio: tracks.some((t) => t.bytes > 0) || Object.keys(driveAudio(meetingId)).length > 0,
    // Recorded on another Mac: playable here, fetched from Drive on first play.
    driveTracks: tracks.some((t) => t.bytes > 0)
      ? []
      : Object.keys(driveAudio(meetingId)).map((part) => {
          const track = part === "call" ? "tab" : "mic";
          return { track, url: `/api/meetings/${meetingId}/audio/${track}` };
        }),
  };
}

const running = new Set();

// Called when a meeting's audio has been transcribed and merged (or failed),
// so whatever saves meetings elsewhere can run. Set by the server.
let onDone = () => {};
export function onAudioDone(fn) {
  onDone = fn;
}

/**
 * Transcribe any untranscribed tracks, then merge with the captions. Runs once
 * the meeting has ended and every started track is finished. Safe to call again.
 */
export async function processAudio(meetingId, { force = false, manual = false, myName = "" } = {}) {
  myName = myName || config.get("displayName");
  if (running.has(meetingId)) return;
  const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(meetingId);
  const tracks = tracksOf.all(meetingId);
  if (!meeting || !tracks.length) return;
  if (!meeting.ended_at && !force) return;
  if (!force && tracks.some((t) => !t.finished)) return;
  // Asked for by hand, it starts now. Otherwise it waits for any call that is on.
  if (!manual && (await afterCalls("transcribing audio")) && running.has(meetingId)) return;

  // YouTube's own transcript is already accurate: keep the audio as a file only.
  const hasCaptions = db.prepare(`SELECT 1 FROM segments WHERE meeting_id = ? LIMIT 1`).get(meetingId);
  if (meeting.platform === "youtube" && hasCaptions) {
    setStatus.run("done", null, meetingId);
    onDone(meetingId);
    return;
  }

  // Improving a caption transcript with audio is optional. Off: the audio is
  // kept as files and the captions stay the transcript. Audio-only recordings
  // (no captions at all) are always transcribed when this Mac can.
  if (hasCaptions && !manual && config.get("enhanceTranscripts") !== "local") {
    setStatus.run("done", null, meetingId);
    onDone(meetingId);
    return;
  }

  const ready = transcriptionStatus();
  if (!ready.ready) {
    setStatus.run("waiting", "Transcription isn't set up on this Mac. Set it up in Settings › Recording, then use Re-transcribe.", meetingId);
    return;
  }

  running.add(meetingId);
  try {
    setStatus.run("transcribing", null, meetingId);
    const words = {};
    for (const t of tracks) {
      if (t.bytes === 0) continue;
      let w = !force && t.words_json ? JSON.parse(t.words_json) : null;
      if (!w) {
        const started = Date.now();
        w = await transcribeFile(t.file, { prompt: transcriberPrompt(namesForMeeting(meetingId), companiesForMeeting(meetingId)) });
        db.prepare(`UPDATE audio_tracks SET words_json = ? WHERE meeting_id = ? AND track = ?`).run(
          JSON.stringify(w),
          meetingId,
          t.track,
        );
        console.log(`[clearnote] transcribed ${t.track} for ${meetingId}: ${w.length} words in ${Math.round((Date.now() - started) / 1000)}s`);
      }
      // whisper times are file-relative; the file starts offset_ms into the meeting.
      words[t.track] = capWords(w).map((x) => ({ ...x, startMs: x.startMs + t.offset_ms, endMs: x.endMs + t.offset_ms }));
    }

    const captions = getSegments(meetingId).map((s) => ({
      speaker: s.speaker,
      text: s.text,
      startMs: s.start_ms,
      endMs: s.end_ms,
    }));
    const audioStartMs = Math.min(...tracks.map((t) => t.offset_ms));
    const ends = tracks.map((t) => t.end_ms).filter((x) => x != null);

    // Who spoke when on the call track, by voice, when this Mac has the models.
    // The groups are named in the merge from the captions they overlap.
    let voiceTurnsMs = null;
    const tab = tracks.find((t) => t.track === "tab" && t.bytes > 0);
    if (tab && voicesReady()) {
      const others = new Set(
        // Your own voice isn't on the call track.
        captions
          .map((c) => c.speaker)
          .filter((s) => s && !/^unknown/i.test(s) && !(myName && s.toLowerCase().startsWith(String(myName).toLowerCase().split(" ")[0]))),
      );
      // Captions off: the invite says how many other people there were to tell apart.
      const groups = captions.length ? others.size : invitedOthers(meetingId).length;
      let turns = !force && tab.voices_json ? JSON.parse(tab.voices_json) : null;
      if (!turns && groups >= 2) {
        try {
          const started = Date.now();
          turns = await voiceTurns(tab.file, groups);
          db.prepare(`UPDATE audio_tracks SET voices_json = ? WHERE meeting_id = ? AND track = 'tab'`).run(JSON.stringify(turns), meetingId);
          console.log(`[clearnote] grouped ${groups} voices for ${meetingId} in ${Math.round((Date.now() - started) / 1000)}s`);
        } catch (err) {
          console.error(`[clearnote] voice grouping failed for ${meetingId}: ${err.message}`);
        }
      }
      if (turns) voiceTurnsMs = turns.map((v) => ({ ...v, startMs: v.startMs + tab.offset_ms, endMs: v.endMs + tab.offset_ms }));
    }
    const result = merge({
      captions,
      tabWords: words.tab || null,
      micWords: words.mic || null,
      audioStartMs,
      audioEndMs: ends.length ? Math.max(...ends) : Infinity,
      myName,
      voiceTurns: voiceTurnsMs,
    });
    if (!captions.length) nameCallSpeaker(meetingId, result.lines); // captions off: the calendar says whose voice it is
    // Names already given to this call's voices carry over when the same grouping is merged again.
    const kept = force ? null : meeting.voice_names_json;
    if (force) db.prepare(`UPDATE meetings SET voice_names_json = NULL WHERE id = ?`).run(meetingId);
    if (kept) {
      try {
        const to = JSON.parse(kept);
        for (const l of result.lines) {
          if (!to[l.speaker]) continue;
          const who = to[l.speaker];
          l.speaker = who.name;
          l.inferred = !who.byHand;
        }
      } catch {
        /* no names kept */
      }
    }
    const names = namesForMeeting(meetingId);
    for (const l of result.lines) l.text = tidyCase(fixNames(l.text, names));
    saveInterruptions(meetingId, result.lines, voiceTurnsMs); // who cut in on whom, from the voice turns
    db.prepare(`UPDATE meetings SET merged_json = ?, record_type = ?, audio_status = 'done', audio_error = NULL WHERE id = ?`).run(
      JSON.stringify(result.lines),
      result.recordType,
      meetingId,
    );
    console.log(`[clearnote] merged ${meetingId}: ${result.lines.length} lines, ${result.recordType}, caption lag ${Math.round(result.lagMs)}ms`);
  } catch (err) {
    console.error(`[clearnote] audio processing failed for ${meetingId}:`, err);
    setStatus.run("failed", String(err.message || err).slice(0, 500), meetingId);
  } finally {
    running.delete(meetingId);
    onDone(meetingId);
  }
}

export function registerAudioRoutes(app, { requireToken, wrap }) {
  // Chunks arrive in order; seq lets a retried chunk be ignored rather than
  // appended twice.
  app.post(
    "/api/sessions/:id/audio/:track/chunk",
    requireToken,
    express.raw({ type: () => true, limit: "50mb" }),
    wrap((req, res) => {
      const meetingId = resolveMeetingId(req.params.id);
      if (!meetingId) return res.status(404).json({ error: "unknown session" });
      const { track } = req.params;
      if (!TRACKS.has(track)) return res.status(400).json({ error: "track must be tab or mic" });
      const seq = Number(req.query.seq);
      if (!Number.isInteger(seq) || seq < 0) return res.status(400).json({ error: "seq required" });

      let row = getTrack.get(meetingId, track);
      if (seq === 0 && (!row || row.next_seq !== 0)) {
        // A new recording of this track replaces any earlier one.
        const file = path.join(meetingDir(meetingId), `${track}.webm`);
        writeFileSync(file, Buffer.alloc(0));
        db.prepare(
          `INSERT INTO audio_tracks (meeting_id, track, file, offset_ms) VALUES (?, ?, ?, ?)
           ON CONFLICT(meeting_id, track) DO UPDATE SET file = excluded.file, offset_ms = excluded.offset_ms,
             end_ms = NULL, bytes = 0, next_seq = 0, finished = 0, words_json = NULL`,
        ).run(meetingId, track, file, Math.max(0, Number(req.query.offsetMs) || 0));
        setStatus.run("recording", null, meetingId);
        row = getTrack.get(meetingId, track);
      }
      if (!row) return res.status(409).json({ error: "first chunk must have seq=0" });
      if (seq < row.next_seq) return res.json({ ok: true, duplicate: true });
      if (seq > row.next_seq) return res.status(409).json({ error: `expected seq ${row.next_seq}` });

      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      appendFileSync(row.file, body);
      db.prepare(`UPDATE audio_tracks SET bytes = bytes + ?, next_seq = next_seq + 1 WHERE meeting_id = ? AND track = ?`).run(
        body.length,
        meetingId,
        track,
      );
      res.json({ ok: true });
    }),
  );

  app.post(
    "/api/sessions/:id/audio/:track/finish",
    requireToken,
    wrap((req, res) => {
      const meetingId = resolveMeetingId(req.params.id);
      if (!meetingId) return res.status(404).json({ error: "unknown session" });
      const endMs = Number(req.body?.endMs);
      db.prepare(`UPDATE audio_tracks SET finished = 1, end_ms = ? WHERE meeting_id = ? AND track = ?`).run(
        Number.isFinite(endMs) ? endMs : null,
        meetingId,
        req.params.track,
      );
      res.json({ ok: true });
      processAudio(meetingId, { myName: req.body?.myName || "" }).catch(() => {});
    }),
  );

  app.get(
    "/api/meetings/:id/audio/:track",
    wrap(async (req, res) => {
      let row = getTrack.get(req.params.id, req.params.track);
      if (!row) {
        // Recorded on another Mac: fetch it from Drive the first time it's played.
        await fetchDriveAudio(req.params.id).catch((err) => console.error(`[clearnote] couldn't fetch audio: ${err.message}`));
        row = getTrack.get(req.params.id, req.params.track);
      }
      if (!row || !existsSync(row.file) || statSync(row.file).size === 0) return res.sendStatus(404);
      res.type(row.file.endsWith(".mp3") ? "audio/mpeg" : "audio/webm").sendFile(row.file);
    }),
  );

  app.post(
    "/api/meetings/:id/retranscribe",
    requireToken,
    wrap((req, res) => {
      const id = req.params.id;
      if (!tracksOf.all(id).length && !Object.keys(driveAudio(id)).length)
        return res.status(404).json({ error: "no audio for this meeting" });
      res.json({ ok: true });
      // Recorded on another Mac: fetch its audio from Drive first.
      fetchDriveAudio(id)
        // remerge: build the transcript again from the words and voices already worked out.
        .then(() => processAudio(id, { force: !req.body?.remerge, manual: true, myName: req.body?.myName || "" }))
        .catch((err) => {
          console.error(`[clearnote] couldn't fetch audio for ${id}: ${err.message}`);
          setStatus.run("error", `Couldn't get the audio from Drive: ${err.message}`, id);
        });
    }),
  );

  app.get("/api/audio/status", (_req, res) =>
    res.json({ ...transcriptionStatus(), setup: setupState(), homebrew: !!brewPath(), downloadMb: MODEL_MB }),
  );
  app.post("/api/audio/setup", requireToken, (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== `http://${req.get("host")}` && !origin.startsWith("chrome-extension://")) return res.sendStatus(403);
    runSetup(resumePending);
    res.json({ ok: true });
  });
}

export function deleteAudio(meetingId) {
  rmSync(path.join(AUDIO_DIR, meetingId), { recursive: true, force: true });
}

/** On boot: finish anything a crash or restart interrupted. */
export function resumePending() {
  if (transcriptionStatus().ready) ensureVoiceModels().catch(() => {});
  // Calls recorded without captions before the other voice was named from the calendar.
  for (const r of db
    .prepare(
      `SELECT m.id, m.merged_json FROM meetings m
        WHERE m.merged_json LIKE '%"speaker":"Speaker"%' AND NOT EXISTS (SELECT 1 FROM segments s WHERE s.meeting_id = m.id)`,
    )
    .all()) {
    try {
      const lines = JSON.parse(r.merged_json);
      const had = db.prepare(`SELECT COUNT(*) n FROM participants WHERE meeting_id = ?`).get(r.id).n;
      const name = nameCallSpeaker(r.id, lines);
      if (name) db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), r.id);
      if (name || !had) setTimeout(() => onDone(r.id), 3000); // People, the saved notes and sync follow
    } catch (err) {
      console.warn(`[clearnote] couldn't name the speaker for ${r.id}: ${err.message}`);
    }
  }
  // Calls whose voices were grouped before interruptions were counted.
  for (const r of db
    .prepare(
      `SELECT m.id, m.merged_json, t.voices_json, t.offset_ms FROM meetings m JOIN audio_tracks t ON t.meeting_id = m.id AND t.track = 'tab'
        WHERE m.merged_json IS NOT NULL AND t.voices_json IS NOT NULL AND m.interruptions_json IS NULL`,
    )
    .all()) {
    try {
      const turns = JSON.parse(r.voices_json).map((v) => ({ ...v, startMs: v.startMs + r.offset_ms, endMs: v.endMs + r.offset_ms }));
      saveInterruptions(r.id, JSON.parse(r.merged_json), turns);
    } catch {
      /* counted the next time the call's audio is processed */
    }
  }
  const rows = db
    .prepare(`SELECT id FROM meetings WHERE ended_at IS NOT NULL AND audio_status IN ('recording','transcribing','waiting')`)
    .all();
  for (const r of rows) processAudio(r.id, { force: true }).catch(() => {});
}
