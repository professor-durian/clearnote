import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-rules-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
const { db } = await import("../db.js");
const config = await import("../config.js");
const rules = await import("../rules.js");

db.prepare(`INSERT OR REPLACE INTO google_account (id, email, refresh_token, connected_at) VALUES (1, 'me@acme.com', 'x', 0)`).run();
const now = Date.now();
const ev = (id, organizer, code) =>
  db.prepare(`INSERT INTO calendar_events (id, calendar_id, title, start_at, end_at, organizer, conference_codes, synced_at) VALUES (?, 'primary', ?, ?, ?, ?, ?, 0)`)
    .run(id, id, now - 600e3, now + 1800e3, organizer, JSON.stringify([code]));
ev("mine", "me@acme.com", "meet:aaa-bbbb-ccc");
ev("theirs", "boss@other.com", "meet:ddd-eeee-fff");

test("a Meet I host is captured for free: captions, no paid summary or notes Doc", () => {
  const r = rules.evaluate({ url: "https://meet.google.com/aaa-bbbb-ccc", platform: "google_meet", meetingKey: "aaa-bbbb-ccc" });
  assert.equal(r.host, "me");
  assert.equal(r.rule.id, "host-meet");
  assert.equal(r.actions.captions, "auto");
  assert.equal(r.actions.summary, false);
  assert.equal(r.actions.saveNotes, false);
});

test("someone else's call is captured", () => {
  const r = rules.evaluate({ url: "https://meet.google.com/ddd-eeee-fff", platform: "google_meet", meetingKey: "ddd-eeee-fff" });
  assert.equal(r.host, "others");
  assert.equal(r.actions.captions, "auto");
});

test("a call not on the calendar is host unknown", () => {
  const r = rules.evaluate({ url: "https://meet.google.com/zzz-yyyy-xxx", platform: "google_meet", meetingKey: "zzz-yyyy-xxx" });
  assert.equal(r.host, "unknown");
  assert.equal(r.rule.id, "unknown-calls");
});

test("YouTube waits for a click; other sites offer audio", () => {
  assert.equal(rules.evaluate({ url: "https://www.youtube.com/watch?v=abc" }).actions.captions, "click");
  const other = rules.evaluate({ url: "https://webinar.example.com/live" });
  assert.equal(other.rule.id, "anywhere");
  assert.equal(other.actions.audio, "click");
});

test("your own rules, in order, with domains", () => {
  const list = [
    { name: "Webinars", match: { site: "domains", domains: "webinar.example.com, https://events.acme.com/x" }, actions: { captions: "off", panel: "hidden", audio: "click", summary: true, saveNotes: true, saveAudio: false } },
    ...rules.DEFAULT_RULES,
  ];
  config.update({ rules: rules.normaliseRules(list) });
  const r = rules.evaluate({ url: "https://sub.events.acme.com/live" });
  assert.equal(r.rule.name, "Webinars");
  assert.equal(r.actions.saveAudio, false);
  assert.deepEqual(rules.getRules()[0].match.domains, ["webinar.example.com", "events.acme.com"]);
  config.update({ rules: "" });
  assert.equal(rules.getRules()[0].id, "host-meet");
});

test("a call you host that wasn't on the calendar at the start gets your host rule before notes are written", () => {
  db.prepare(`INSERT OR REPLACE INTO google_account (id, email) VALUES (1, 'me@example.com')`).run();
  db.prepare(
    `INSERT INTO meetings (id, meeting_key, platform, platform_label, title, url, started_at, status, rule_json)
     VALUES ('late-1', 'kkk-llll-mmm', 'google_meet', 'Google Meet', 'Late booking', 'https://meet.google.com/kkk-llll-mmm', ?, 'processing', ?)`,
  ).run(now, JSON.stringify(rules.evaluate({ url: "https://meet.google.com/kkk-llll-mmm", platform: "google_meet", at: now })));
  assert.equal(rules.meetingRule(db.prepare(`SELECT rule_json FROM meetings WHERE id = 'late-1'`).get()).host, "unknown");

  // The calendar catches up after the call started; the call gets matched.
  db.prepare(
    `INSERT INTO calendar_events (id, calendar_id, title, start_at, end_at, organizer, conference_codes, synced_at)
     VALUES ('ev-late', 'primary', 'Late booking', ?, ?, 'me@example.com', '["meet:kkk-llll-mmm"]', ?)`,
  ).run(now - 60e3, now + 1800e3, now);
  db.prepare(`UPDATE meetings SET calendar_event_id = 'ev-late' WHERE id = 'late-1'`).run();

  const d = rules.recheck("late-1");
  assert.equal(d.host, "me");
  assert.equal(d.rule.id, "host-meet");
  assert.equal(d.actions.summary, false);
  assert.equal(d.actions.saveNotes, false);
});

test("a rule's notes choice: one setting, with the older switches following it", () => {
  const [g, c, n, legacyOff, legacyMixed] = rules.normaliseRules([
    { name: "a", match: { site: "meet", host: "me" }, actions: { notes: "google", summary: true, saveNotes: true } },
    { name: "b", match: { site: "calls", host: "others" }, actions: { notes: "clearnote", summary: false } },
    { name: "c", match: { site: "zoom", host: "any" }, actions: { notes: "none" } },
    { name: "d", match: { site: "meet", host: "me" }, actions: { summary: false, saveNotes: false } },
    { name: "e", match: { site: "zoom", host: "any" }, actions: { summary: true, saveNotes: false } },
  ]).map((r) => r.actions);
  assert.deepEqual([g.notes, g.summary, g.saveNotes], ["google", false, false]);
  assert.deepEqual([c.notes, c.summary, c.saveNotes], ["clearnote", true, true]);
  assert.deepEqual([n.notes, n.summary, n.saveNotes], ["none", false, false]);
  // Saved before the choice existed: a hosted Meet with both off meant "Google writes them".
  assert.equal(legacyOff.notes, "google");
  assert.deepEqual([legacyMixed.summary, legacyMixed.saveNotes], [true, false], "older switches are kept as they were");
  assert.equal(rules.DEFAULT_RULES.find((r) => r.id === "host-meet").actions.notes, "google");
});
