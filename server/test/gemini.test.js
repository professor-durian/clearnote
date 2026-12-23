import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-gemini-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting, getMeeting, saveAnalysis } = await import("../db.js");
const config = await import("../config.js");
const people = await import("../people.js");
const gem = await import("../gemini.js");
config.update({ displayName: "Scott" });

const DOC = `# **✍️ Quick notes**  

## **Pat / Scott**

Dec 15, 2026

<pat.lindqvist@example.com> [Scott Example](mailto:scott@example.com)

Budget and hiring were reviewed.

## **Budget**

  - Pat reported that spend is on plan.

## **Next steps**

  - \\[Pat Lindqvist\\] Send the forecast: to the board by Friday.

# **📝 Full notes***  

## **Pat / Scott**

Invited <pat.lindqvist@example.com> [Scott Example](mailto:scott@example.com)

Attachments [Pat / Scott](https://calendar.google.com/calendar/event?eid=abc)

### **Summary**

Budget and hiring were reviewed.  

**Budget Status**  
Spend is on plan for the quarter.

**Hiring**  
Two roles open in January.

### **Decisions**

## **Aligned**

  - **Freeze travel** Both agreed to pause travel until March.

### **Next steps**

  - \\[Pat Lindqvist\\] Send the forecast: to the board by Friday.
  - \\[Scott Example\\] Draft the job posts: for both roles.

### **Details**

**Budget**: Pat walked through the numbers.

*You should review Gemini's notes to make sure they're accurate.* [*Get tips*](https://support.google.com/meet/answer/1)
`;

test("the Doc's name gives the call's title and start time", () => {
  const p = gem.parseName("Matteo / Scott - 2026/12/22 13:01 GMT+07:00 - Notes by Gemini");
  assert.equal(p.title, "Matteo / Scott");
  assert.equal(new Date(p.startedAt).toISOString(), "2026-12-22T06:01:00.000Z");
  assert.equal(new Date(gem.parseName("A - B - 2026/01/05 9:30 GMT-05:00 - Notes by Gemini").startedAt).toISOString(), "2026-01-05T14:30:00.000Z");
  assert.equal(gem.parseName("Quarterly plan"), null);
});

test("Gemini's full notes become a summary, decisions, next steps and people", () => {
  const p = gem.parseNotes(DOC);
  assert.equal(p.summary.tldr, "Budget and hiring were reviewed.");
  assert.deepEqual(p.summary.key_points, ["Budget Status: Spend is on plan for the quarter.", "Hiring: Two roles open in January."]);
  assert.deepEqual(p.summary.decisions, ["Freeze travel Both agreed to pause travel until March."]);
  assert.deepEqual(p.actionItems, [
    { owner: "Pat Lindqvist", text: "Send the forecast: to the board by Friday." },
    { owner: "Scott Example", text: "Draft the job posts: for both roles." },
  ]);
  assert.deepEqual(p.attendees, [{ name: null, email: "pat.lindqvist@example.com" }, { name: "Scott Example", email: "scott@example.com" }]);
});

test("quick notes alone still give a summary and next steps", () => {
  const p = gem.parseNotes(DOC.slice(0, DOC.indexOf("# **📝 Full notes")));
  assert.equal(p.summary.tldr, "Budget and hiring were reviewed.");
  assert.deepEqual(p.summary.key_points, ["Pat reported that spend is on plan."]);
  assert.equal(p.actionItems.length, 1);
});

const note = (id, startedAt) => ({ file_id: id, name: "x", title: "Pat / Scott", started_at: startedAt, created_at: startedAt + 30 * 60_000, modified_at: startedAt });
const remember = (n) => db.prepare(`INSERT INTO gemini_notes (file_id, name, title, started_at, created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?)`).run(n.file_id, n.name, n.title, n.started_at, n.created_at, n.modified_at);

test("a Doc links to the Meet call captured at that time, and its summary is used when there's none", () => {
  const at = Date.UTC(2026, 11, 15, 6, 0);
  const id = openMeeting({ meetingKey: "abc-defg-hij", platform: "google_meet", platformLabel: "Google Meet", title: "Pat / Scott", url: "", startedAt: at + 2 * 60_000 });
  closeMeeting(id, { endedAt: at + 30 * 60_000, speakers: [] });
  const n = note("doc1", at);
  remember(n);
  const place = gem.placeFor(n, false);
  assert.deepEqual(place, { meetingId: id, fresh: false });
  gem.attachNotes(id, n, gem.parseNotes(DOC));
  const m = getMeeting(id);
  assert.equal(m.gemini_doc_id, "doc1");
  assert.equal(m.summary.tldr, "Budget and hiring were reviewed.");
  assert.deepEqual(m.summaryVersions.map((v) => [v.source, v.current]), [["gemini", true]]);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM action_items WHERE meeting_id = ? AND source = 'gemini'`).get(id).n, 2);

  // ClearNote's own summary, written on request, becomes the one in use; Gemini's stays a version.
  saveAnalysis(id, { summary: { headline: "Own", tldr: "Own summary." }, source: "captions", actionItems: [{ text: "One thing" }] });
  gem.attachNotes(id, n, gem.parseNotes(DOC)); // a later look changes nothing
  const after = getMeeting(id);
  assert.equal(after.summary.tldr, "Own summary.");
  assert.deepEqual(after.summaryVersions.map((v) => v.source).sort(), ["captions", "gemini"]);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM action_items WHERE meeting_id = ?`).get(id).n, 1);
});

test("a Doc with no capture is left alone, or imported as a past call when asked", () => {
  const at = Date.UTC(2026, 5, 1, 6, 0);
  const n = note("doc-old", at);
  remember(n);
  assert.equal(gem.placeFor(n, false).meetingId, null);
  const { meetingId, fresh } = gem.placeFor(n, true);
  assert.equal(fresh, true);
  db.prepare(`UPDATE gemini_notes SET parsed_json = ? WHERE file_id = ?`).run(JSON.stringify(gem.parseNotes(DOC)), "doc-old");
  gem.attachNotes(meetingId, n, gem.parseNotes(DOC));
  assert.equal(gem.placeFor({ ...n, meeting_id: null }, true).meetingId, meetingId, "the same Doc always gives the same capture");
  const m = getMeeting(meetingId);
  assert.equal(m.platform, "google_meet");
  assert.equal(m.started_at, at);
  assert.equal(m.status, "ready");
  assert.equal(JSON.parse(m.rule_json).actions.saveNotes, false, "never saved back to Drive or summarised");
  people.syncMeetingPeople(meetingId);
  assert.ok(people.listPeople().some((p) => p.email === "pat.lindqvist@example.com"), "the people Gemini listed are on the call");
});

// The layout Meet writes today: no "Full notes" title, next steps as
// checkboxes under a heading per owner, and the transcript at the end.
const DOC2 = `*Please **rate the new Quick notes tab** by taking a [short survey](https://example.com/s).*

## 

## **Team Sync**

Dec 22, 2026  
[pat.lindqvist@example.com](mailto:pat.lindqvist@example.com) [Scott Example](mailto:scott@example.com)

Plans were agreed for the launch.

## **Launch**

* Pat confirmed the date.  

## **Next steps**

## **Pat Lindqvist**

- [ ] **Book the venue** for the launch.

**Want to see more?** [View the full notes]()  

## **Team Sync**

Invited [pat.lindqvist@example.com](mailto:pat.lindqvist@example.com) [Scott Example](mailto:scott@example.com)

Attachments [Team Sync](https://calendar.google.com/calendar/event?eid=abc)

### **Summary**

Plans were agreed for the launch and the budget.

**Launch Date**  
The launch is set for March.

### **Decisions**

## Aligned

* **Keep The Date** The team decided to keep the date.

### **Next steps**

## **Pat Lindqvist**

- [ ] **Book the venue** for the launch.

## **[Scott Example](mailto:scott@example.com)**

- [ ] **Share the plan** with the team.

## **Unassigned**

- [ ] **Ask about catering** before Friday.

### **Details**

**Launch**: Pat walked through the plan.

## **Team Sync \\- Transcript**

### **00:00:00** {#00:00:00}

**Pat Lindqvist:** Hello there.

**Scott Example:** Hi Pat, shall we start?

### **00:05:00** {#00:05:00}

**Pat Lindqvist:** The date is fine.

### **Transcript ended after 00:06:00**
`;

test("today's layout: full notes, owners from headings, no survey line or transcript in the summary", () => {
  const p = gem.parseNotes(DOC2);
  assert.equal(p.summary.tldr, "Plans were agreed for the launch and the budget.");
  assert.deepEqual(p.summary.key_points, ["Launch Date: The launch is set for March."]);
  assert.deepEqual(p.summary.decisions, ["Keep The Date The team decided to keep the date."]);
  assert.deepEqual(p.actionItems, [
    { owner: "Pat Lindqvist", text: "Book the venue for the launch." },
    { owner: "Scott Example", text: "Share the plan with the team." },
    { owner: null, text: "Ask about catering before Friday." },
  ]);
  assert.deepEqual(p.attendees, [{ name: null, email: "pat.lindqvist@example.com" }, { name: "Scott Example", email: "scott@example.com" }]);
});

test("Meet's transcript is read with speakers and times", () => {
  const t = gem.parseTranscript(DOC2);
  assert.deepEqual(t.map((l) => [l.speaker, l.text]), [
    ["Pat Lindqvist", "Hello there."],
    ["Scott Example", "Hi Pat, shall we start?"],
    ["Pat Lindqvist", "The date is fine."],
  ]);
  assert.equal(t[0].startMs, 0);
  assert.ok(t[1].startMs > 0 && t[1].endMs <= 300_000);
  assert.equal(t[2].startMs, 300_000);
  assert.equal(t[2].endMs, 360_000);
  assert.deepEqual(gem.parseTranscript(DOC), []);
});

test("an imported call takes Meet's transcript; a captured one keeps its own", () => {
  const at = Date.UTC(2026, 2, 3, 6, 0);
  const n = note("doc-tx", at);
  remember(n);
  const parsed = { ...gem.parseNotes(DOC2), transcript: gem.parseTranscript(DOC2) };
  const { meetingId } = gem.placeFor(n, true);
  gem.attachNotes(meetingId, n, parsed);
  const m = getMeeting(meetingId);
  assert.equal(m.record_type, "gemini");
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM segments WHERE meeting_id = ?`).get(meetingId).n, 3);
  assert.equal(m.ended_at, at + 360_000);
  gem.attachNotes(meetingId, n, parsed); // a second look doesn't double it
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM segments WHERE meeting_id = ?`).get(meetingId).n, 3);

  const at2 = Date.UTC(2026, 2, 4, 6, 0);
  const own = openMeeting({ meetingKey: "kkk-llll-mmm", platform: "google_meet", platformLabel: "Google Meet", title: "Team Sync", url: "", startedAt: at2 });
  db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, 0, 'Pat', 'From captions.', 0, 1000)`).run(own);
  closeMeeting(own, { endedAt: at2 + 30 * 60_000, speakers: ["Pat"] });
  const n2 = note("doc-own", at2);
  remember(n2);
  gem.attachNotes(own, n2, parsed);
  assert.deepEqual(db.prepare(`SELECT text FROM segments WHERE meeting_id = ?`).all(own).map((r) => r.text), ["From captions."]);
});

test("a Doc only links to a call well apart in time when it falls inside it and the titles agree", () => {
  const at = Date.UTC(2026, 3, 1, 6, 0);
  const cap = openMeeting({ meetingKey: "nnn-oooo-ppp", platform: "google_meet", platformLabel: "Google Meet", title: "Scott / Scott", url: "", startedAt: at });
  closeMeeting(cap, { endedAt: at + 90 * 60_000, speakers: [] });
  const other = { ...note("doc-far", at + 43 * 60_000), title: "Ubolrath / Scott" };
  remember(other);
  assert.equal(gem.placeFor(other, false).meetingId, null, "a different call 43 minutes later isn't this capture");
  const same = { ...note("doc-late", at + 30 * 60_000), title: "Scott / Scott" };
  remember(same);
  assert.equal(gem.placeFor(same, false).meetingId, cap);
});

test("a name listed beside one of your own addresses is learned as you", () => {
  config.update({ otherEmails: "scott@example.com", otherNames: "" });
  assert.deepEqual(people.learnSelfNames([{ name: "Scott Example", email: "scott@example.com" }, { name: "Pat Lindqvist", email: "pat.lindqvist@example.com" }, { name: null, email: "scott@example.com" }]), ["Scott Example"]);
  assert.equal(people.isSelf("Scott Example", null), true);
  assert.equal(people.isSelf("Pat Lindqvist", null), false);
  assert.deepEqual(people.learnSelfNames([{ name: "Scott Example", email: "scott@example.com" }]), [], "only once");
});
