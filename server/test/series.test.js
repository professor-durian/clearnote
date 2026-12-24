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

// A call with real talk: `words` is {speaker: number of words}.
function talk(title, daysAgo, words, people = []) {
  const start = Date.now() - daysAgo * 864e5;
  const id = openMeeting({ meetingKey: `t${++n}`, platform: "google_meet", platformLabel: "Google Meet", title, url: "", startedAt: start });
  let seq = 0;
  for (const [speaker, count] of Object.entries(words))
    db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?, ?)`).run(id, seq, speaker, `${"word ".repeat(count - 1)}right?`, seq * 1000, seq++ * 1000 + 900);
  closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: Object.keys(words) });
  for (const name of people) {
    const pid = db.prepare(`SELECT id FROM people WHERE name = ?`).get(name)?.id ?? db.prepare(`INSERT INTO people (name, created_at) VALUES (?, ?)`).run(name, Date.now()).lastInsertRowid;
    db.prepare(`INSERT OR IGNORE INTO meeting_people (meeting_id, person_id) VALUES (?, ?)`).run(id, pid);
  }
  return id;
}

test("speaking share is averaged per person across a meeting's captures, thin ones left out", async () => {
  const { seriesDynamics } = await import("../dynamics.js");
  const t1 = talk("Ops review", 21, { "Ana Lopez": 300, "Ben Wu": 700 }, ["Ana Lopez", "Ben Wu"]);
  const t2 = talk("Ops review", 14, { Ana: 500, "Ben Wu": 500 }, ["Ana Lopez", "Ben Wu"]);
  const t3 = talk("Ops review", 7, { "Ana Lopez": 600, "Cy Day": 400 }, ["Ana Lopez"]);
  const thin = talk("Ops review", 1, { "Ana Lopez": 20, "Ben Wu": 10 }, ["Ana Lopez", "Ben Wu"]);
  series.groupRound();
  const s = series.getSeries(sid(t1));
  assert.equal(s.count, 4);
  assert.equal(Math.round(s.everyDays), 7);
  const d = seriesDynamics(s.captures);
  assert.deepEqual([d.counted, d.thin, d.uncertain], [3, 1, 0]);
  const by = Object.fromEntries(d.speakers.map((p) => [p.name, p]));
  // "Ana" in one transcript is Ana Lopez, the only Ana on that call.
  assert.deepEqual([by["Ana Lopez"].calls, Math.round(by["Ana Lopez"].share * 100)], [3, 47]);
  assert.deepEqual([by["Ben Wu"].calls, Math.round(by["Ben Wu"].share * 100), Math.round(by["Ben Wu"].overall * 100)], [2, 60, 40]);
  assert.ok(by["Ana Lopez"].personId && !by["Cy Day"].personId, "a speaker who isn't in People is still counted, by name");
  assert.equal(by["Ana Lopez"].questions, 1);
  assert.equal(d.speakers[0].name, "Ana Lopez");
  assert.ok(sid(thin));
  // The question context carries the same figures.
  assert.match(series.seriesContext(s.id, "").text, /Ana Lopez 47% over 3; Ben Wu 60% over 2/);
});

test("a meeting's summary is kept, says what it misses, and the newer one wins between computers", () => {
  const id = sid(a1);
  const before = series.getSeries(id);
  assert.equal(before.summary, null);
  series.saveSeriesSummary(id, { overview: "Weekly check-in.", themes: [], decisions: [], open_items: [], recent: "", captures: 1, through: before.captures.at(-1).started_at });
  const s = series.getSeries(id);
  assert.equal(s.summary.overview, "Weekly check-in.");
  assert.equal(s.newSince, s.count - 1, "captures newer than the summary are counted");
  // The other computer wrote one later: it replaces this one. An older one doesn't.
  const mine = series.seriesShared();
  const uid = mine.list.find((x) => x.name === s.name).uid;
  const theirs = structuredClone(mine);
  const item = theirs.list.find((x) => x.uid === uid);
  item.summary = { v: JSON.stringify({ overview: "Rewritten elsewhere.", captures: 2, through: Date.now() }), at: Date.now() + 5000 };
  series.applyShared(series.mergeShared(mine, theirs));
  assert.equal(series.getSeries(id).summary.overview, "Rewritten elsewhere.");
  item.summary = { v: JSON.stringify({ overview: "Stale." }), at: 5 };
  const merged = series.mergeShared(series.seriesShared(), theirs);
  series.applyShared(merged);
  assert.equal(series.getSeries(id).summary.overview, "Rewritten elsewhere.");
  assert.deepEqual(series.mergeShared(series.seriesShared(), merged), merged);
});
