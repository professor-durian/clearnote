import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-dyn-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting } = await import("../db.js");
const config = await import("../config.js");
await import("../audio.js"); // creates audio_tracks
const people = await import("../people.js");
const dyn = await import("../dynamics.js");

config.update({ displayName: "Scott" });

function call(lines, platform = "google_meet") {
  const id = openMeeting({ meetingKey: `k-${Math.random()}`, platform, platformLabel: platform, title: "Weekly", url: "", startedAt: Date.now() });
  const ins = db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?, ?)`);
  lines.forEach(([speaker, text], i) => ins.run(id, i, speaker, text, i * 1000, i * 1000 + 900));
  closeMeeting(id, { endedAt: Date.now() + 60_000, speakers: [...new Set(lines.map((l) => l[0]))] });
  people.syncMeetingPeople(id);
  return id;
}

test("speaking share and questions are counted per speaker", () => {
  const id = call([
    ["Ana", "Shall we start? I have three things to cover today."], // 10 words, 1 question
    ["Ben", "Yes."], // 1
    ["Scott Pressimone", "Go ahead. What is first?"], // 5 words, 1 question
    ["Ana", "The budget."], // 2
  ]);
  const d = dyn.meetingDynamics(id);
  assert.equal(d.totalWords, 18);
  const ana = d.speakers.find((s) => s.speaker === "Ana");
  assert.equal(ana.words, 12);
  assert.equal(ana.questions, 1);
  assert.equal(Math.round(ana.share * 100), 67);
  assert.equal(d.speakers.find((s) => s.speaker === "Scott Pressimone").self, true, "a full name matches the short name in Settings");
  assert.equal(d.interruptionsMeasured, false);
  assert.equal(d.speakers[0].cutIn, null, "no audio, so interruptions aren't claimed");
});

test("interruptions are counted from overlapping voice turns, and short ones ignored", () => {
  const lines = [
    { speaker: "Ana", text: "a", startMs: 0, endMs: 10_000, source: "audio" },
    { speaker: "Ben", text: "b", startMs: 10_000, endMs: 20_000, source: "audio" },
  ];
  const voices = [
    { voice: 0, startMs: 0, endMs: 10_500 }, // Ana
    { voice: 1, startMs: 4000, endMs: 4600 }, // Ben: "yeah", too short to count
    { voice: 1, startMs: 9000, endMs: 20_000 }, // Ben cuts in while Ana is still talking
  ];
  assert.deepEqual(dyn.countInterruptions(lines, voices), { Ben: { made: 1, received: 0 }, Ana: { made: 0, received: 1 } });
});

test("a Zoom call where you never appear is marked uncertain and left out of a person's averages", () => {
  const good = call([["Ana", "one two three four"], ["Ben", "one two"], ["Scott", "one two"]]);
  const shaky = call([["Ana", "one two three four five six seven eight"], ["Ben", "one two"]], "zoom");
  assert.equal(dyn.meetingDynamics(shaky).confidence, "low");
  const ana = people.listPeople().find((p) => p.name === "Ana");
  const p = people.getPerson(ana.id);
  const d = dyn.personDynamics(p, [shaky, good]);
  assert.equal(d.summary.calls, 1);
  assert.equal(Math.round(d.summary.share * 100), 50);
  assert.equal(d.perCall[shaky].confidence, "low");
});

test("a call recorded with captions off: the one other invitee is named from the calendar", async () => {
  const { nameCallSpeaker } = await import("../names.js");
  const { linkMeetingToEvent } = await import("../db.js");
  const id = openMeeting({ meetingKey: "host-1", platform: "google_meet", platformLabel: "Google Meet", title: "Pat / Scott", url: "", startedAt: Date.now() });
  closeMeeting(id, { endedAt: Date.now() + 60_000, speakers: [] });
  db.prepare(`INSERT INTO calendar_events (id, calendar_id, title, start_at, end_at, synced_at) VALUES ('ev-host', 'primary', 'Pat / Scott', 0, 1, 1)`).run();
  db.prepare(`INSERT INTO event_attendees (event_id, email, name, organizer, response) VALUES ('ev-host', 'pat.lindqvist@example.com', NULL, 0, 'accepted')`).run();
  linkMeetingToEvent(id, "ev-host", { confidence: "high", matchedBy: "link" });
  people.syncMeetingPeople(id); // the invitee becomes a person, named from a later call
  const pat = people.listPeople().find((p) => p.email === "pat.lindqvist@example.com");
  people.updatePerson(pat.id, { name: "Pat Lindqvist" });
  const lines = [
    { speaker: "Speaker", text: "Can you make the twenty ninth?", startMs: 0, endMs: 2000, source: "audio" },
    { speaker: "Scott", text: "Yes I can make that work for sure.", startMs: 2000, endMs: 5000, source: "audio" },
  ];
  assert.equal(nameCallSpeaker(id, lines), "Pat Lindqvist");
  assert.equal(lines[0].speaker, "Pat Lindqvist");
  assert.equal(lines[0].inferred, false);
  db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), id);
  people.syncMeetingPeople(id);
  assert.equal(people.getPerson(pat.id).meetings.find((m) => m.id === id).spoke, 1, "counts as having spoken");
  const d = dyn.meetingDynamics(id);
  assert.deepEqual(d.speakers.map((s) => s.speaker).sort(), ["Pat Lindqvist", "Scott"]);
  assert.equal(d.fromAudio, true);
});

test("captions off with several others: their voices are counted together, not named", async () => {
  const { nameCallSpeaker } = await import("../names.js");
  const { linkMeetingToEvent } = await import("../db.js");
  const id = openMeeting({ meetingKey: "host-2", platform: "google_meet", platformLabel: "Google Meet", title: "Team", url: "", startedAt: Date.now() });
  closeMeeting(id, { endedAt: Date.now() + 60_000, speakers: [] });
  db.prepare(`INSERT INTO calendar_events (id, calendar_id, title, start_at, end_at, synced_at) VALUES ('ev-team', 'primary', 'Team', 0, 1, 1)`).run();
  for (const e of ["a@example.com", "b@example.com"]) db.prepare(`INSERT INTO event_attendees (event_id, email, name, organizer, response) VALUES ('ev-team', ?, NULL, 0, 'accepted')`).run(e);
  linkMeetingToEvent(id, "ev-team", { confidence: "high", matchedBy: "link" });
  const lines = [
    { speaker: "Speaker", text: "one two three", startMs: 0, endMs: 1000, source: "audio" },
    { speaker: "Scott", text: "one", startMs: 1000, endMs: 2000, source: "audio" },
  ];
  assert.equal(nameCallSpeaker(id, lines), null);
  assert.equal(lines[0].speaker, "Speaker");
  db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), id);
  const d = dyn.meetingDynamics(id);
  assert.equal(d.grouped, true);
  assert.equal(Math.round(d.speakers.find((s) => s.speaker === "Everyone else").share * 100), 75);
});
