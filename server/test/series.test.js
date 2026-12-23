import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-series-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting } = await import("../db.js");
await import("../people.js");
const series = await import("../series.js");

let n = 0;
function call(title, daysAgo, minutes = 30, platform = "google_meet") {
  const start = Date.now() - daysAgo * 864e5;
  const id = openMeeting({ meetingKey: `k${++n}`, platform, platformLabel: "Google Meet", title, url: "", startedAt: start });
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', ?, 0, 1000)`).run(id, `we talked about ${title} pricing`);
  closeMeeting(id, { endedAt: start + minutes * 60_000, speakers: ["Pat"] });
  return id;
}
const sid = (id) => db.prepare(`SELECT series_id FROM meetings WHERE id = ?`).get(id).series_id;

const a1 = call("Weekly Sync", 14, 30);
const a2 = call("weekly  sync", 7, 50);
const one = call("Intro call", 5);
const video = call("Weekly Sync", 3, 10, "youtube");

test("a title captured twice becomes a meeting; one-offs and non-calls don't", () => {
  series.groupRound();
  assert.ok(sid(a1));
  assert.equal(sid(a1), sid(a2), "same title, ignoring case and spacing");
  assert.equal(sid(one), null);
  assert.equal(sid(video), null);
  const s = series.getSeries(sid(a1));
  assert.deepEqual([s.name, s.count, s.avgLengthMs], ["Weekly Sync", 2, 40 * 60_000]);
  assert.equal(series.listSeries().length, 1);
});

test("merging keeps both names landing in one meeting", () => {
  const b1 = call("Team Sync", 2);
  const b2 = call("Team Sync", 1);
  series.groupRound();
  const from = sid(a1), into = sid(b1);
  assert.notEqual(from, into);
  series.mergeSeries(from, into);
  assert.deepEqual([sid(a1), sid(a2), sid(b2)], [into, into, into]);
  const later = call("Weekly Sync", 0);
  series.groupRound();
  assert.equal(sid(later), into, "the old name still routes here");
  assert.equal(series.getSeries(into).count, 5);
  assert.equal(series.getSeries(from), null);
});

test("a capture you move stays put, and renaming routes the new name", () => {
  const into = sid(a1);
  series.placeCapture(a2, null);
  series.groupRound();
  assert.equal(sid(a2), null, "taken out by hand: grouping leaves it alone");
  series.placeCapture(one, into);
  series.groupRound();
  assert.equal(sid(one), into);
  series.renameSeries(into, "Strategy session");
  const renamed = call("Strategy Session", 0);
  series.groupRound();
  assert.equal(sid(renamed), into);
  const own = series.createSeriesFrom(a2);
  assert.equal(sid(a2), own);
});

test("a question's context covers only this meeting's captures", () => {
  const other = call("Budget review", 4);
  call("Budget review", 3);
  series.groupRound();
  const ctx = series.seriesContext(sid(a1), "When did we discuss pricing?");
  assert.match(ctx.text, /Meeting: Strategy session/);
  assert.match(ctx.text, /transcript lines that match/);
  assert.doesNotMatch(ctx.text, /Budget review/);
  assert.ok(ctx.captures.every((c) => c.id !== other));
});
