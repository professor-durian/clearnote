import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-tx-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting } = await import("../db.js");
await import("../gemini.js");
const tx = await import("../transcripts.js");

const id = openMeeting({ meetingKey: "tx-call", platform: "google_meet", platformLabel: "Google Meet", title: "Team", url: "", startedAt: Date.now() - 3600_000 });
db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', 'short caption line', 0, 1000)`).run(id);
closeMeeting(id, { endedAt: Date.now(), speakers: ["Pat"] });

test("with only captions, captions are in use", () => {
  assert.deepEqual(tx.transcriptState(id), { inUse: "captions", auto: "captions", choice: null, counts: { captions: 3 } });
  assert.equal(tx.chosenTranscript(id).lines[0].text, "short caption line");
});

test("the most complete transcript is in use until you pick one, and a pick sticks", () => {
  db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify([{ speaker: "Pat", text: "one two three four five", startMs: 0, endMs: 900 }]), id);
  db.prepare(`INSERT INTO gemini_notes (file_id, name, title, started_at, parsed_json) VALUES ('g1', 'n', 'Team', 0, ?)`).run(
    JSON.stringify({ transcript: [{ speaker: "Pat Lindqvist", text: "one two three four five six seven eight", startMs: 0, endMs: 2000 }] }),
  );
  db.prepare(`UPDATE meetings SET gemini_doc_id = 'g1' WHERE id = ?`).run(id);
  const s = tx.transcriptState(id);
  assert.deepEqual(s.counts, { audio: 5, captions: 3, google: 8 });
  assert.equal(s.inUse, "google");
  assert.equal(tx.chosenTranscript(id).source, "google");
  assert.equal(tx.chosenTranscript(id, "audio").source, "audio", "a named transcript, for one summary");
  tx.setTranscriptChoice(id, "audio");
  assert.deepEqual([tx.transcriptState(id).inUse, tx.transcriptState(id).choice, tx.transcriptState(id).auto], ["audio", "audio", "google"]);
  assert.equal(tx.chosenTranscript(id).lines[0].text, "one two three four five");
  tx.setTranscriptChoice(id, null);
  assert.equal(tx.transcriptState(id).inUse, "google");
  assert.equal(tx.chosenTranscript(id, "nonsense").source, "google");
});

test("where ClearNote captured nothing, the stored lines count as Google's", () => {
  const g = openMeeting({ meetingKey: "gemini-x", platform: "google_meet", platformLabel: "Google Meet", title: "Old", url: "", startedAt: Date.now() - 7200_000 });
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', 'from the doc', 0, 1000)`).run(g);
  db.prepare(`UPDATE meetings SET record_type = 'gemini' WHERE id = ?`).run(g);
  assert.deepEqual(Object.keys(tx.transcriptsOf(g)), ["google"]);
});
