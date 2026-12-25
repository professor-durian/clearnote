import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-brief-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting, getMeeting, saveAnalysis } = await import("../db.js");
const people = await import("../people.js");
const series = await import("../series.js");
const { briefFor, upcomingBriefs, briefMarkdown } = await import("../brief.js");
const { shapeAnalysis } = await import("../ai.js");
const { toMarkdown, filenameFor } = await import("../export.js");

db.prepare(`INSERT INTO google_account (id, email) VALUES (1, 'me@example.test')`).run();

const DAY = 864e5;
const NOW = Date.now();
let n = 0;
function capture(title, start, { who = [] } = {}) {
  const id = openMeeting({ meetingKey: `b${++n}`, platform: "google_meet", platformLabel: "Google Meet", title, url: "", startedAt: start });
  closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: who.map((w) => w.name) });
  for (const w of who) {
    const p = people.resolvePerson(w.name, w.email);
    db.prepare(`INSERT OR IGNORE INTO meeting_people (meeting_id, person_id, spoke) VALUES (?, ?, 1)`).run(id, p.id);
  }
  return id;
}
function event(id, title, start, attendees, { codes = ["abc-defg-hij"], status = "confirmed" } = {}) {
  db.prepare(
    `INSERT INTO calendar_events (id, calendar_id, title, start_at, end_at, conference_codes, status, synced_at) VALUES (?, 'primary', ?, ?, ?, ?, ?, ?)`,
  ).run(id, title, start, start + 60 * 60_000, JSON.stringify(codes), status, NOW);
  for (const a of attendees)
    db.prepare(`INSERT INTO event_attendees (event_id, email, name, organizer, response) VALUES (?, ?, ?, 0, ?)`).run(id, a.email, a.name || null, a.response || "accepted");
}
const sum = (over = {}) => ({ headline: "Pricing settled", tldr: "They agreed the annual plan.", key_points: [], decisions: ["Go with the annual plan [01:05]"], proposals: [], open_questions: ["Who signs?"], next_meeting: null, ...over });

const SAM = { name: "Sam Lee", email: "sam@example.test" };
const ME = { name: "Me", email: "me@example.test" };

// A weekly meeting captured four times, oldest first.
const w = [28, 21, 14, 7].map((d) => capture("Weekly sync", NOW - d * DAY, { who: [SAM] }));
series.groupRound();
saveAnalysis(w[0], { summary: sum({ headline: "Oldest" }), actionItems: [{ text: "Ancient step nobody mentioned again", owner: "Sam Lee" }, { text: "Old but still open", owner: "Sam Lee" }, { text: "Old and dropped", owner: null }] });
const old = db.prepare(`SELECT id, text FROM action_items WHERE meeting_id = ?`).all(w[0]);
saveAnalysis(w[1], {
  summary: sum({ headline: "Second" }),
  actionItems: [],
  earlier: [
    { id: old.find((a) => a.text.startsWith("Old but")).id, status: "still_open", note: "Waiting on legal.", at: null },
    { id: old.find((a) => a.text.startsWith("Old and")).id, status: "dropped", note: "No longer needed.", at: null },
  ],
});
saveAnalysis(w[2], { summary: sum({ headline: "Third" }), actionItems: [{ text: "Send the contract", owner: "Sam Lee", due: "2030-01-05" }] });
saveAnalysis(w[3], { summary: sum(), actionItems: [{ text: "Book the venue", owner: null }, { text: "Already done", owner: null }] });
db.prepare(`UPDATE action_items SET done = 1 WHERE text = 'Already done'`).run();
db.prepare(`UPDATE people SET role = 'Buyer', company = 'Acme', notes = 'Prefers email.' WHERE email = ?`).run(SAM.email);

event("ev-weekly", "Weekly sync", NOW + DAY, [ME, SAM]);
event("ev-new", "Intro with Kim", NOW + 2 * DAY, [ME, { name: "Kim Roe", email: "kim@example.test" }]);
event("ev-block", "Focus time", NOW + DAY, [ME], { codes: [] });
event("ev-declined", "Vendor demo", NOW + DAY, [{ ...ME, response: "declined" }, SAM]);
event("ev-cancelled", "Cancelled call", NOW + DAY, [ME, SAM], { status: "cancelled" });
event("ev-far", "Next month", NOW + 20 * DAY, [ME, SAM]);

test("a brief brings last time, what is still open and who is coming", () => {
  const b = briefFor("ev-weekly");
  assert.equal(b.basis, "series");
  assert.equal(b.series.name, "Weekly sync");
  assert.equal(b.last.id, w[3]);
  assert.equal(b.last.headline, "Pricing settled");
  assert.deepEqual(b.earlier.map((c) => c.id), [w[2], w[1], w[0]]);
  // From the last two calls, plus the older one a later call said was still open.
  assert.deepEqual(b.openSteps.map((a) => a.text), ["Book the venue", "Send the contract", "Old but still open"]);
  assert.equal(b.openSteps.at(-1).followup.note, "Waiting on legal.");
  // The step nobody mentioned again is counted, not listed; the dropped and done ones are neither.
  assert.equal(b.olderOpen, 1);
  const sam = b.people.find((p) => !p.self);
  assert.equal(sam.person.role, "Buyer");
  assert.equal(sam.person.calls, 4);
  assert.equal(b.people.filter((p) => p.self).length, 1);
});

test("the brief as Markdown has no empty sections and no citation marks", () => {
  const md = briefFor("ev-weekly").markdown;
  assert.match(md, /^# Weekly sync\n/);
  assert.match(md, /## Open next steps\n- Book the venue, from /);
  assert.match(md, /- Sam Lee: Send the contract \(due 2030-01-05\), from /);
  assert.match(md, /- Sam Lee: Old but still open \(still open: Waiting on legal\.\), from /);
  assert.match(md, /1 older next step is not ticked off\./);
  assert.match(md, /### Decided\n- Go with the annual plan\n/);
  assert.doesNotMatch(md, /Raised, not decided/);
  assert.match(md, /- Sam Lee \(Buyer, Acme\), 4 calls together\. Prefers email\./);
  assert.doesNotMatch(md, /\[01:05\]|undefined|null/);
});

test("a first call with someone says so and invents no history", () => {
  const b = briefFor("ev-new");
  assert.equal(b.basis, "none");
  assert.equal(b.last, null);
  assert.deepEqual(b.openSteps, []);
  assert.equal(b.people.find((p) => !p.self).person, null);
  assert.equal(b.markdown.split("\n## ").length, 2); // the title block and "Who is coming"
  assert.match(b.markdown, /## Who is coming\n- Kim Roe$/);
});

test("a one-off call draws on earlier calls with the same people", () => {
  event("ev-adhoc", "Quick catch-up", NOW + 3 * DAY, [ME, SAM]);
  const b = briefFor("ev-adhoc");
  assert.equal(b.basis, "people");
  assert.equal(b.last.id, w[3]);
  assert.equal(b.series, null);
});

test("the coming-up list is calls only: no blocks, declined or cancelled events", () => {
  const list = upcomingBriefs({ days: 7 });
  assert.deepEqual(list.map((b) => b.id), ["ev-weekly", "ev-new", "ev-adhoc"]);
  assert.deepEqual(list[0].people, ["Sam Lee"]);
  assert.equal(list[0].openSteps, 3);
  assert.equal(briefFor("no-such-event"), null);
});

test("a call already captured is left out of its own history", () => {
  db.prepare(`UPDATE meetings SET calendar_event_id = 'ev-weekly' WHERE id = ?`).run(w[3]);
  const b = briefFor("ev-weekly");
  assert.equal(b.captured, w[3]);
  assert.equal(b.last.id, w[2]);
  db.prepare(`UPDATE meetings SET calendar_event_id = NULL WHERE id = ?`).run(w[3]);
});

test("summary instructions are kept per meeting and apply to its captures", () => {
  const sid = db.prepare(`SELECT series_id FROM meetings WHERE id = ?`).get(w[0]).series_id;
  assert.equal(series.styleFor(w[0]), "");
  series.setSeriesStyle(sid, "  Add a Scorecard section.  ");
  assert.equal(series.styleFor(w[3]), "Add a Scorecard section.");
  assert.equal(series.getSeries(sid).summaryStyle, "Add a Scorecard section.");
  const lone = capture("Unrelated one-off", NOW - 3 * DAY);
  assert.equal(series.styleFor(lone), "");
});

test("between computers the newer instructions win and older code clears nothing", () => {
  const sid = db.prepare(`SELECT series_id FROM meetings WHERE id = ?`).get(w[0]).series_id;
  const mine = series.seriesShared();
  const uid = db.prepare(`SELECT uid FROM series WHERE id = ?`).get(sid).uid;
  const at = mine.list.find((s) => s.uid === uid).style.at;
  // A computer on older code sends the meeting with no instructions at all.
  const older = { ...mine, list: mine.list.map(({ style, ...s }) => s) };
  series.applyShared(series.mergeShared(older, older));
  assert.equal(series.getSeries(sid).summaryStyle, "Add a Scorecard section.");
  // The other computer changed them later.
  const theirs = { ...mine, list: mine.list.map((s) => (s.uid === uid ? { ...s, style: { v: "Lead with risks.", at: at + 1000 } } : s)) };
  series.applyShared(series.mergeShared(mine, theirs));
  assert.equal(series.getSeries(sid).summaryStyle, "Lead with risks.");
  // And cleared them later still.
  const cleared = { ...mine, list: mine.list.map((s) => (s.uid === uid ? { ...s, style: { v: "", at: at + 2000 } } : s)) };
  series.applyShared(series.mergeShared(series.seriesShared(), cleared));
  assert.equal(series.getSeries(sid).summaryStyle, "");
});

test("sections asked for by name are kept, cited, and dropped when empty", () => {
  const segs = [{ seq: 0, speaker: "Pat", text: "Leads were 42 this week.", start_ms: 65_000, end_ms: 70_000 }];
  const out = shapeAnalysis(
    {
      summary: {
        headline: "h",
        tldr: "t",
        key_points: [],
        decisions: [],
        proposals: [],
        open_questions: [],
        next_meeting: null,
        sections: [
          { title: " Scorecard ", points: [{ text: "Leads: 42", at: "01:05" }, { text: "Made up", at: "59:59" }] },
          { title: "Issues", points: [] },
        ],
      },
      action_items: [],
      earlier_items: [],
      follow_up_email: null,
      insights: [],
      tags: [],
    },
    segs,
  );
  assert.deepEqual(out.summary.sections, [{ title: "Scorecard", points: ["Leads: 42 [01:05]", "Made up"] }]);
});

test("a capture exports as Markdown, with or without its transcript", () => {
  saveAnalysis(w[3], {
    summary: sum({ sections: [{ title: "Scorecard", points: ["Leads: 42 [01:05]"] }], follow_up: { subject: "Next steps", body: "Hi all,\n\nThanks." } }),
    actionItems: [{ text: "Book the venue", owner: "Pat", due: "2030-02-01", atMs: 65_000 }],
  });
  db.prepare(`UPDATE action_items SET done = 1 WHERE meeting_id = ?`).run(w[3]);
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', 'Leads were 42.', 65000, 70000)`).run(w[3]);
  const m = getMeeting(w[3]);
  const md = toMarkdown(m);
  assert.match(md, /^# Weekly sync\n/);
  assert.match(md, /## Scorecard\n\n- Leads: 42 \[01:05\]/);
  // The step ticked earlier is kept above the new one.
  assert.match(md, /## Next steps\n\n- \[x\] Already done\n- \[x\] \*\*Pat:\*\* Book the venue \(due 2030-02-01, \[01:05\]\)/);
  assert.match(md, /## Follow-up email\n\n\*\*Subject:\*\* Next steps\n\nHi all,/);
  assert.match(md, /## Transcript\n\n\*\*\[01:05\] Pat:\*\* Leads were 42\./);
  assert.doesNotMatch(md, /Raised, not decided|undefined/);
  assert.doesNotMatch(toMarkdown(m, { transcript: false }), /## Transcript/);
  assert.match(filenameFor(m, "md"), /^\d{4}-\d{2}-\d{2}-Weekly-sync\.md$/);
  assert.match(filenameFor(m), /\.txt$/);
});

test("a call you hide stays off the list, one call or the whole meeting", async () => {
  const { upcomingBriefs, hideBrief, unhideBriefs } = await import("../brief.js");
  const before = upcomingBriefs({ days: 31 });
  assert.ok(before.length, "the earlier tests left an upcoming call");
  hideBrief({ eventId: before[0].id });
  assert.ok(!upcomingBriefs({ days: 31 }).some((b) => b.id === before[0].id));
  assert.equal(upcomingBriefs({ days: 31, includeHidden: true }).find((b) => b.id === before[0].id).hidden, true);
  unhideBriefs();
  assert.equal(upcomingBriefs({ days: 31 }).length, before.length);
  const s = before.find((b) => b.series);
  if (s) {
    hideBrief({ seriesId: s.series.id });
    assert.ok(!upcomingBriefs({ days: 31 }).some((b) => b.series?.id === s.series.id));
    unhideBriefs();
  }
  assert.throws(() => hideBrief({}));
});
