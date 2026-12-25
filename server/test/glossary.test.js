import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-glossary-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, addSegments, closeMeeting } = await import("../db.js");
await import("../people.js");
const g = await import("../glossary.js");
const { header } = await import("../ai.js");

const start = Date.now() - 3600_000;
const call = (keyName, title, texts) => {
  const id = openMeeting({ meetingKey: keyName, platform: "google_meet", platformLabel: "Google Meet", title, url: "", startedAt: start });
  addSegments(id, texts.map((text, i) => ({ seq: i, speaker: i % 2 ? "Pat" : "Sam", text, startMs: i * 10_000, endMs: i * 10_000 + 9000 })));
  closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: ["Pat", "Sam"] });
  return id;
};
const filler = Array.from({ length: 8 }, (_, i) => `We went through item ${i} on the list and agreed to pick it up again next week.`);
const linesOf = (id) => db.prepare(`SELECT speaker, text, start_ms FROM segments WHERE meeting_id = ? ORDER BY seq`).all(id).map((s) => ({ speaker: s.speaker, text: s.text, startMs: s.start_ms }));

const id = call("g1", "Campus plan", [
  "The new campus is out in rung sit, near the university.",
  "Right, and the warehouse is in Pathum Tani province.",
  "Please sit on the right side so the camera sees you.",
  "Our E O S scorecard is due on Friday.",
  ...filler,
]);

test("entries are stored once per term and keep what you typed", () => {
  const e = g.saveEntry({ term: "Rangsit", sounds: "rung sit, Rang Sit, rung sit", note: "District north of Bangkok" });
  assert.deepEqual(e.sounds, ["rung sit"]); // the repeat goes, and so does "Rang Sit": the same letters as the term
  g.saveEntry({ term: "Rangsit", sounds: ["rung sit", "Rang Sit"] });
  const again = g.listGlossary().entries.filter((x) => x.term === "Rangsit");
  assert.equal(again.length, 1);
  assert.equal(again[0].note, "District north of Bangkok");
  assert.throws(() => g.saveEntry({ term: "Acme rule", scope: "company" }), /which company/);
  assert.throws(() => g.saveEntry({ term: " ... " }), /spelling/);
});

test("a call is given only the entries that bear on it", () => {
  g.saveEntry({ term: "Pathum Thani" });
  g.saveEntry({ term: "EOS", note: "Entrepreneurial Operating System" });
  g.saveEntry({ term: "Chiang Rai" }); // never said on this call
  g.saveEntry({ term: "Sit" }); // short: only letter-for-letter
  g.saveEntry({ term: "Rocks", scope: "company", scopeRef: "Some Other Co", note: "quarterly goals" });
  const picked = g.entriesFor(id, linesOf(id));
  const terms = picked.map((e) => e.term).sort();
  assert.deepEqual(terms, ["EOS", "Pathum Thani", "Rangsit", "Sit"]);
  const by = Object.fromEntries(picked.map((e) => [e.term, e]));
  assert.ok(by["Rangsit"].hits.some((h) => h.text === "rung sit" && h.line === 0));
  assert.ok(by["Pathum Thani"].hits.some((h) => h.text === "Pathum Tani" && !h.exact));
  assert.ok(by["EOS"].hits.some((h) => h.text === "E O S"));
  // Another company's entry stays out even if its word is said.
  const other = call("g2", "Other", ["We set our rocks for the quarter and they are big rocks.", ...filler]);
  assert.deepEqual(g.entriesFor(other, linesOf(other)).map((e) => e.term), []);
  // The summary is told the same few, with meanings.
  const h = header({ title: "Campus plan", platform: "google_meet", started_at: start }, [], { glossary: g.glossaryForSummary(id, linesOf(id)) });
  assert.match(h, /Glossary for this call[^\n]*\n(- .*\n)*- EOS: Entrepreneurial Operating System/);
  assert.doesNotMatch(h, /Chiang Rai|Rocks/);
});

test("a proposed fix is checked before it touches a line", () => {
  const lines = linesOf(id);
  const entries = g.entriesFor(id, lines);
  const ok = g.checkFix({ line: 1, old: "rung sit", new: "Rangsit", term: "Rangsit" }, lines, entries);
  assert.equal(ok.text, "The new campus is out in Rangsit, near the university.");
  const no = (f) => g.checkFix(f, lines, entries).no;
  assert.match(no({ line: 99, old: "rung sit", new: "Rangsit", term: "Rangsit" }), /no such line/);
  assert.match(no({ line: 2, old: "rung sit", new: "Rangsit", term: "Rangsit" }), /not in the line/);
  assert.match(no({ line: 1, old: "rung sit", new: "Chiang Rai", term: "Chiang Rai" }), /not a term picked/);
  assert.match(no({ line: 1, old: "rung sit", new: "the district", term: "Rangsit" }), /does not use the term/);
  assert.match(no({ line: 1, old: "The new campus is out in rung sit, near the", new: "Rangsit", term: "Rangsit" }), /more than a few words/);
  assert.match(no({ line: 1, old: "university", new: "Rangsit", term: "Rangsit" }), /too far/);
});

test("the check fixes what holds up, keeps the original, and can be undone", async () => {
  let shown = "";
  const review = async (context) => {
    shown = context;
    return {
      fixes: [
        { line: 1, old: "rung sit", new: "Rangsit", term: "Rangsit", why: "a place near the university" },
        { line: 2, old: "Pathum Tani", new: "Pathum Thani", term: "Pathum Thani", why: "the province" },
        { line: 3, old: "sit on the right", new: "Rangsit on the right", term: "Rangsit", why: "wrong" },
        { line: 4, old: "E O S", new: "Entrepreneurial Operating System", term: "EOS", why: "expanded" },
      ],
      suggestions: [
        { term: "Thammasat", heard: ["Tamasat"], kind: "place", meaning: null, confident: true, company: null, lines: [1], why: "the university named twice" },
        { term: "Rangsit", heard: [], kind: "place", meaning: null, confident: true, company: null, lines: [1], why: "already listed" },
      ],
    };
  };
  const r = await g.glossaryPass(id, { review });
  assert.deepEqual({ applied: r.applied, turnedDown: r.turnedDown, suggested: r.suggested }, { applied: 2, turnedDown: 2, suggested: 1 });
  // The model saw the picked entries with where they might be, not the whole glossary.
  assert.match(shown, /- Rangsit \(District north of Bangkok\)[^\n]*\n {2}possible mentions: L1 "rung sit"/);
  assert.doesNotMatch(shown.split("--- transcript ---")[0].split("Already in the glossary")[0], /Chiang Rai|Rocks/);
  assert.equal(linesOf(id)[0].text, "The new campus is out in Rangsit, near the university.");
  assert.equal(linesOf(id)[2].text, "Please sit on the right side so the camera sees you.");
  assert.equal(linesOf(id)[3].text, "Our E O S scorecard is due on Friday.");
  const { fixes } = g.glossaryOf(id);
  assert.deepEqual(fixes.map((f) => [f.from, f.to, f.source]), [["rung sit", "Rangsit", "captions"], ["Pathum Tani", "Pathum Thani", "captions"]]);
  // Unchanged since the check: not read again.
  let asked = 0;
  await g.glossaryPass(id, { review: async () => (asked++, { fixes: [], suggestions: [] }) });
  assert.equal(asked, 0);
  // Undone, the line reads as it was heard, and a later check does not redo it.
  assert.equal(g.undoFix(id, fixes[0].id), true);
  assert.equal(linesOf(id)[0].text, "The new campus is out in rung sit, near the university.");
  const again = await g.glossaryPass(id, { force: true, review });
  assert.equal(again.applied, 0);
  assert.equal(linesOf(id)[0].text, "The new campus is out in rung sit, near the university.");
  // The suggestion waits; it is not in use.
  const list = g.listGlossary();
  assert.deepEqual(list.suggestions.map((s) => [s.term, s.sounds, s.seen]), [["Thammasat", ["Tamasat"], 1]]);
  assert.ok(!g.entriesFor(id, [{ text: "at Tamasat today", startMs: 0 }]).some((e) => e.term === "Thammasat"));
});

test("a suggestion you turn down is not raised again; approved, it is used", async () => {
  const s = g.listGlossary().suggestions[0];
  g.saveEntry({ id: s.id, status: "dismissed" });
  const other = call("g3", "Later", ["We met at Tamasat again and Tamasat was busy.", ...filler]);
  const r = await g.glossaryPass(other, {
    review: async () => ({ fixes: [], suggestions: [{ term: "Thammasat", heard: ["Tamasat"], kind: "place", meaning: null, confident: true, company: null, lines: [1], why: "again" }] }),
  });
  assert.equal(r.suggested, 0);
  assert.equal(g.listGlossary().suggestions.length, 0);
  g.saveEntry({ id: s.id, status: "active" });
  assert.ok(g.entriesFor(other, linesOf(other)).some((e) => e.term === "Thammasat"));
});

test("a name you correct by hand twice becomes an entry", () => {
  assert.equal(g.learnFromEdit("I spoke to liam about it.", "I spoke to Lliam about it.").status, "suggested");
  assert.equal(g.learnFromEdit("So william said yes.", "So Lliam said yes.").status, "active");
  const e = g.listGlossary().entries.find((x) => x.term === "Lliam");
  assert.deepEqual(e.sounds.sort(), ["liam", "william"]);
  // Ordinary rewording teaches nothing.
  assert.equal(g.learnFromEdit("we should of gone", "we should have gone"), null);
  assert.equal(g.learnFromEdit("the meeting was long and nobody liked it at all", "It ran over."), null);
  assert.equal(g.learnFromEdit("hello there", "Hello there"), null);
});

test("two computers end with one glossary", () => {
  const a = [{ uid: "a1", term: "Rangsit", sounds: ["rung sit"], scope: "global", status: "active", createdAt: 1, at: 10 }, { uid: "a2", term: "EOS", sounds: [], scope: "global", status: "active", createdAt: 2, at: 5 }];
  const b = [{ uid: "a2", term: "EOS", sounds: [], note: "Entrepreneurial Operating System", scope: "global", status: "active", createdAt: 2, at: 9 }, { uid: "b1", term: "rangsit", sounds: ["rang sit"], scope: "global", status: "deleted", createdAt: 3, at: 20 }];
  const merged = g.mergeGlossaryShared(a, b);
  assert.deepEqual(g.mergeGlossaryShared(b, a), merged);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((e) => e.uid === "a2").note, "Entrepreneurial Operating System");
  // The same term added on both: one entry, the later change (a removal) wins, under the older uid.
  assert.deepEqual([merged.find((e) => e.uid === "a1").status, merged.some((e) => e.uid === "b1")], ["deleted", false]);
});

test("a swap for a listed mis-hearing is carried to the rest of the call, whole words only", async () => {
  g.saveEntry({ term: "Lliam", sounds: ["Liam"] });
  const c = call("g4", "Weekly", ["I asked Liam about the budget.", "Liam's calendar is full, so Liam said Friday.", "The Liamson account is separate.", "Nobody else was there.", ...filler]);
  const r = await g.glossaryPass(c, { review: async () => ({ fixes: [{ line: 1, old: "asked Liam", new: "asked Lliam", term: "Lliam", why: "the co-owner" }], suggestions: [] }) });
  assert.equal(r.applied, 2);
  assert.deepEqual(linesOf(c).slice(0, 3).map((l) => l.text), ["I asked Lliam about the budget.", "Lliam's calendar is full, so Lliam said Friday.", "The Liamson account is separate."]);
  const carried = g.glossaryOf(c).fixes.find((f) => f.all);
  assert.equal(g.undoFix(c, carried.id), true);
  assert.equal(linesOf(c)[1].text, "Liam's calendar is full, so Liam said Friday.");
});

test("a suggested name close to someone in People takes their spelling", async () => {
  db.prepare(`INSERT INTO people (name, created_at) VALUES ('Marta Jensen', ?), ('Dana Okafor', ?)`).run(Date.now(), Date.now());
  assert.equal(g.personNear("Marta Jenson"), "Marta Jensen");
  assert.equal(g.personNear("Marta"), null);
  assert.equal(g.personNear("Mira Novak"), null);
  const c = call("g5", "Podcast", ["Marta Jenson was a guest, and Marta Jansen did it remotely.", ...filler]);
  const person = (term, heard) => ({ term, heard, kind: "person", meaning: null, confident: false, company: null, lines: [1], why: "spelled several ways" });
  const r = await g.glossaryPass(c, { review: async () => ({ fixes: [], suggestions: [person("Marta Jenson", ["Marta Jansen", "Marta Jensn"]), person("Dana Okafor", [])] }) });
  assert.equal(r.suggested, 1); // Dana is in People and was heard right
  const s = g.listGlossary().suggestions.find((x) => x.term === "Marta Jensen");
  assert.deepEqual(s.sounds.sort(), ["Marta Jansen", "Marta Jensn", "Marta Jenson"]);
});
