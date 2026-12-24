import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-combine-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting } = await import("../db.js");
await import("../people.js");
await import("../save.js");
await import("../gemini.js");
await import("../series.js");
await import("../audio.js");
const { combineCaptures, pickKeep, mergeCandidates } = await import("../combine.js");

let n = 0;
const t0 = Date.now() - 3 * 3600_000;
function capture(title, startedAt, mins = 40) {
  const id = openMeeting({ meetingKey: `k${++n}`, platform: "teams", platformLabel: "Microsoft Teams", title, url: "", startedAt });
  closeMeeting(id, { endedAt: startedAt + mins * 60_000, speakers: [] });
  return id;
}
const get = (id) => db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id);
const remove = (id) => db.prepare(`DELETE FROM meetings WHERE id = ?`).run(id);

test("the capture with the transcript is kept and takes the other's event, title, captions and Doc", () => {
  const withEvent = capture("Next Gen planning", t0 + 100_000);
  const withAudio = capture("Microsoft Teams meeting", t0);
  db.prepare(`UPDATE meetings SET calendar_event_id = 'ev1', match_confidence = 'high', matched_by = 'link+time', summary_json = ? WHERE id = ?`).run(
    JSON.stringify({ error: "no captions" }),
    withEvent,
  );
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Frank', 'hello there', 5000, 6000)`).run(withEvent);
  db.prepare(`INSERT INTO meeting_exports (meeting_id, notes_doc_id) VALUES (?, 'doc1')`).run(withEvent);
  db.prepare(`UPDATE meetings SET merged_json = ?, summary_json = ?, title_is_generic = 1 WHERE id = ?`).run(
    JSON.stringify([{ speaker: "Speaker", text: "hello", startMs: 0, endMs: 1 }]),
    JSON.stringify({ headline: "kept" }),
    withAudio,
  );
  assert.deepEqual(pickKeep(withEvent, withAudio), [withAudio, withEvent]);
  assert.equal(mergeCandidates(withAudio)[0].sameTime, true);

  const out = combineCaptures(withEvent, withAudio, { remove });
  assert.equal(out.kept, withAudio);
  assert.equal(get(withEvent), undefined);
  const k = get(withAudio);
  assert.equal(k.calendar_event_id, "ev1");
  assert.equal(k.title, "Next Gen planning");
  assert.equal(JSON.parse(k.summary_json).headline, "kept"); // its own summary stays
  const seg = db.prepare(`SELECT * FROM segments WHERE meeting_id = ?`).get(withAudio);
  assert.equal(seg.start_ms, 105_000); // moved onto the kept capture's clock
  assert.equal(db.prepare(`SELECT notes_doc_id d FROM meeting_exports WHERE meeting_id = ?`).get(withAudio).d, "doc1");
  for (const x of ["calendar event", "title", "captions", "notes Doc"]) assert.ok(out.took.includes(x), x);
});

test("a capture still in progress, or two with their own audio, are refused", () => {
  const a = capture("A", t0);
  const live = openMeeting({ meetingKey: `k${++n}`, platform: "teams", platformLabel: "Microsoft Teams", title: "B", url: "", startedAt: t0 });
  assert.throws(() => combineCaptures(a, live, { remove }), /in progress/);
  const b = capture("B2", t0);
  for (const id of [a, b]) db.prepare(`INSERT INTO audio_tracks (meeting_id, track, file, offset_ms) VALUES (?, 'tab', ?, 0)`).run(id, `${id}.webm`);
  assert.throws(() => combineCaptures(a, b, { remove }), /own audio/);
  assert.ok(get(a) && get(b));
});

test("captions off: voices split the call track, and names are applied to them", async () => {
  const { splitByVoice, merge } = await import("../merge.js");
  const { applyVoiceNames, voiceLabels, compactTranscript } = await import("../whois.js");
  const words = [];
  let t = 0;
  for (const [voice, text] of [["a", "Hello everyone I am Frank."], ["b", "Thanks Frank good to be here."], ["a", "Great let us start."]]) {
    for (const w of text.split(" ")) words.push({ text: w, startMs: (t += 400), endMs: t + 300, voice });
    t += 2000;
  }
  const turns = [];
  for (const w of words) {
    const last = turns[turns.length - 1];
    if (last && last.voice === w.voice) last.endMs = w.endMs;
    else turns.push({ voice: w.voice, startMs: w.startMs - 50, endMs: w.endMs });
  }
  const out = splitByVoice(words, turns);
  assert.deepEqual(out.map((p) => p.speaker), ["Speaker 1", "Speaker 2", "Speaker 1"]);
  const lines = merge({ captions: [], tabWords: words, micWords: null, voiceTurns: turns }).lines;
  assert.deepEqual(voiceLabels(lines), ["Speaker 1", "Speaker 2"]);
  assert.match(compactTranscript(lines, ["Frank Holzer"]), /Speaker 1: Hello everyone I am Frank\./);

  const id = capture("No captions", t0 - 86400_000);
  db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), id);
  const named = applyVoiceNames(id, [
    { label: "Speaker 1", name: "Frank Holzer", confidence: "high" },
    { label: "Speaker 2", name: "Ryan Merton", confidence: "low" }, // a guess: left alone
  ]);
  assert.deepEqual(named, [{ label: "Speaker 1", name: "Frank Holzer" }]);
  const after = JSON.parse(get(id).merged_json);
  assert.deepEqual([...new Set(after.map((l) => l.speaker))], ["Frank Holzer", "Speaker 2"]);
  applyVoiceNames(id, [{ label: "Speaker 2", name: "Ryan Merton" }], { byHand: true });
  assert.equal(JSON.parse(get(id).merged_json)[1].speaker, "Ryan Merton");
});

test("a word stretched across a silence doesn't glue two remarks together", async () => {
  const { capWords, phrases } = await import("../merge.js");
  const words = [
    { text: "hello", startMs: 1000, endMs: 1300 },
    { text: "I'm", startMs: 1400, endMs: 600_000 }, // the transcriber's end time, after ten silent minutes
    { text: "just", startMs: 600_100, endMs: 600_300 },
  ];
  assert.equal(phrases(words).length, 1);
  const fixed = capWords(words);
  assert.ok(fixed[1].endMs < 3000);
  assert.equal(phrases(fixed).length, 2);
});
