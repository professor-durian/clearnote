import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-cited-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting, getMeeting, saveAnalysis } = await import("../db.js");
await import("../people.js");
const series = await import("../series.js");
const { clockMs, citedLine, cite, shapeAnalysis, header } = await import("../ai.js");
const { toText } = await import("../export.js");

const SEGS = [
  { seq: 0, speaker: "Pat", text: "Morning.", start_ms: 4_000, end_ms: 5_000 },
  { seq: 1, speaker: "Sam", text: "Let's go with the annual plan.", start_ms: 65_400, end_ms: 71_000 },
  { seq: 2, speaker: "Pat", text: "Agreed.", start_ms: 72_000, end_ms: 73_000 },
  { seq: 3, speaker: "Sam", text: "I sent the contract on Monday.", start_ms: 4_330_000, end_ms: 4_334_000 },
];

test("a time is read however it is written", () => {
  assert.equal(clockMs("01:05"), 65_000);
  assert.equal(clockMs("[72:10]"), 4_330_000);
  assert.equal(clockMs("1:12:10"), 4_330_000);
  assert.equal(clockMs("around noon"), null);
  assert.equal(clockMs(null), null);
});

test("a source is kept only when it is a real line of the transcript", () => {
  assert.equal(citedLine("[01:05]", SEGS).seq, 1, "the line's own timestamp");
  assert.equal(citedLine("01:09", SEGS).seq, 1, "a moment inside the line");
  assert.equal(citedLine("72:10", SEGS).seq, 3, "past the hour, minutes keep counting");
  assert.equal(citedLine("30:00", SEGS), null, "nobody was speaking then");
  assert.equal(citedLine("99:59", SEGS), null, "after the call ended");
  assert.equal(cite({ text: "They chose the annual plan.", at: "[01:05]" }, SEGS), "They chose the annual plan. [01:05]");
  assert.equal(cite({ text: "They chose the annual plan.", at: "30:00" }, SEGS), "They chose the annual plan.", "a made-up time is dropped, the point stays");
  assert.equal(cite({ text: "Already stamped [01:05]", at: "01:05" }, SEGS), "Already stamped [01:05]", "never stamped twice");
  assert.equal(cite({ text: "Rounded", at: "01:07" }, SEGS), "Rounded [01:05]", "shown as the line's own time");
});

const PARSED = {
  summary: {
    headline: "Annual plan chosen",
    tldr: "They picked the annual plan.",
    key_points: [{ text: "Pricing was the main topic.", at: "01:05" }],
    decisions: [{ text: "Go with the annual plan.", at: "01:05" }],
    proposals: [{ text: "Sam floated a two-year option.", at: "55:55" }],
    open_questions: [],
    next_meeting: null,
  },
  action_items: [{ text: "Send the invoice", owner: "Pat", due: null, priority: "high", quote: null, at: "01:12" }],
  earlier_items: [
    { ref: "E1", status: "done", note: "Sent on Monday.", at: "72:10" },
    { ref: "E2", status: "done", note: null, at: "30:00" },
    { ref: "E9", status: "dropped", note: null, at: null },
    { ref: "E1", status: "dropped", note: "said twice", at: null },
  ],
  follow_up_email: { subject: "Annual plan", body: "We agreed the annual plan.\nPat sends the invoice." },
  insights: [],
  tags: ["Pricing "],
};

test("the model's answer becomes notes whose every time resolves", () => {
  const a = shapeAnalysis(PARSED, SEGS, [{ id: 11 }, { id: 12 }]);
  assert.deepEqual(a.summary.decisions, ["Go with the annual plan. [01:05]"]);
  assert.deepEqual(a.summary.proposals, ["Sam floated a two-year option."], "kept apart from decisions; its bad time dropped");
  assert.equal(a.actionItems[0].atMs, 72_000);
  assert.equal(a.actionItems[0].at, undefined);
  assert.deepEqual(a.summary.follow_up, { subject: "Annual plan", body: "We agreed the annual plan.\nPat sends the invoice." });
  assert.deepEqual(a.earlier, [
    { id: 11, status: "done", note: "Sent on Monday.", at: "72:10" },
    { id: 12, status: "done", note: null, at: null },
  ]);
  assert.deepEqual(a.tags, ["pricing"]);
  assert.equal(shapeAnalysis({ ...PARSED, follow_up_email: null }, SEGS).summary.follow_up, null);
});

let n = 0;
function call(title, daysAgo) {
  const start = Date.now() - daysAgo * 864e5;
  const id = openMeeting({ meetingKey: `c${++n}`, platform: "google_meet", platformLabel: "Google Meet", title, url: "", startedAt: start });
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', 'hello', 0, 1000)`).run(id);
  closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: ["Pat"] });
  return id;
}
const step = (id, text) => db.prepare(`SELECT * FROM action_items WHERE meeting_id = ? AND text = ?`).get(id, text);
const sum = (headline) => ({ headline, tldr: headline, key_points: [], decisions: [], open_questions: [], next_meeting: null });

const w1 = call("Weekly", 21);
const w2 = call("Weekly", 14);
const w3 = call("Weekly", 7);
const other = call("One-off", 10);
series.groupRound();
saveAnalysis(w1, { summary: sum("first"), actionItems: [{ text: "Send the contract", owner: "Sam" }, { text: "Book the venue", owner: "Pat" }, { text: "Old idea", owner: null }] });
saveAnalysis(other, { summary: sum("other"), actionItems: [{ text: "Unrelated", owner: null }] });

test("the next call of a meeting is asked about what is still open, and nothing else", () => {
  const open = series.earlierOpenSteps(w2);
  assert.deepEqual(open.map((e) => e.text), ["Send the contract", "Book the venue", "Old idea"]);
  assert.deepEqual(series.earlierOpenSteps(w1), [], "the first call has nothing before it");
  assert.deepEqual(series.earlierOpenSteps(other), [], "a one-off has no earlier calls");
  const h = header({ title: "Weekly", platform: "google_meet", started_at: Date.now() }, SEGS, { earlier: open });
  assert.match(h, /E1 \(.+\) Sam: Send the contract/);
  assert.match(h, /E3 \(.+\) Old idea/);
});

test("done is ticked only with a transcript line behind it; the rest is noted", () => {
  const [contract, venue, idea] = series.earlierOpenSteps(w2);
  saveAnalysis(w2, {
    summary: sum("second"),
    actionItems: [],
    earlier: [
      { id: contract.id, status: "done", note: "Sent on Monday.", at: "72:10" },
      { id: venue.id, status: "done", note: "Pat thinks it's booked.", at: null },
      { id: idea.id, status: "dropped", note: "No longer needed.", at: "01:05" },
    ],
  });
  assert.equal(step(w1, "Send the contract").done, 1);
  assert.equal(step(w1, "Book the venue").done, 0, "no line to check it against: left for you");
  assert.equal(step(w1, "Old idea").done, 0);
  const m1 = getMeeting(w1);
  const c = m1.actionItems.find((a) => a.text === "Send the contract");
  assert.deepEqual([c.followup.status, c.followup.note, c.followup.at, c.followup.from, c.followup.ticked], ["done", "Sent on Monday.", "72:10", w2, true]);
  const m2 = getMeeting(w2);
  assert.deepEqual(m2.earlierSteps.map((a) => [a.text, a.followup.status]).sort(), [["Book the venue", "done"], ["Old idea", "dropped"], ["Send the contract", "done"]]);
  assert.match(toText(m2), /From earlier calls/i);
  assert.match(toText(m2), /Done: Sam: Send the contract\. Sent on Monday\. \[72:10\]/);
});

test("the call after that isn't asked about what was done or dropped, and hears where the rest stands", () => {
  const open = series.earlierOpenSteps(w3);
  assert.deepEqual(open.map((e) => e.text), ["Book the venue"]);
  saveAnalysis(w3, { summary: sum("third"), actionItems: [], earlier: [{ id: open[0].id, status: "still_open", note: "Pat is waiting on a quote.", at: "01:05" }] });
  const s = series.getSeries(db.prepare(`SELECT series_id FROM meetings WHERE id = ?`).get(w1).series_id);
  const venue = s.openStepList.find((a) => a.text === "Book the venue");
  assert.deepEqual([venue.followup.status, venue.followup.note, venue.followup.from], ["still_open", "Pat is waiting on a quote.", w3]);
  assert.ok(!s.openStepList.some((a) => a.text === "Send the contract"), "done steps are not listed as open");
});

test("an older call summarised again doesn't overrule a newer one, and takes back only its own ticks", () => {
  const venue = step(w1, "Book the venue");
  // w2 written again, now saying nothing about the contract.
  saveAnalysis(w2, { summary: sum("second, again"), actionItems: [], earlier: [{ id: venue.id, status: "dropped", note: "stale", at: null }] });
  assert.equal(step(w1, "Send the contract").done, 0, "its own earlier tick is taken back");
  assert.equal(step(w1, "Send the contract").followup_json, null);
  assert.equal(JSON.parse(step(w1, "Book the venue").followup_json).from, w3, "the newer call's word stands");
  assert.ok(series.earlierOpenSteps(w3).some((e) => e.text === "Send the contract"), "and it is open again for the next call to check");
});

test("a summary written again doesn't duplicate a step you ticked or added", () => {
  db.prepare(`UPDATE action_items SET done = 1 WHERE id = ?`).run(step(w1, "Old idea").id);
  saveAnalysis(w1, { summary: sum("first, again"), actionItems: [{ text: "old idea ", owner: null }, { text: "Something new", owner: null }] });
  const texts = db.prepare(`SELECT text FROM action_items WHERE meeting_id = ? ORDER BY id`).all(w1).map((r) => r.text);
  assert.deepEqual(texts.filter((t) => /old idea/i.test(t)), ["Old idea"]);
  assert.ok(texts.includes("Something new"));
});
