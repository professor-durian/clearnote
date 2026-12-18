import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-names-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
const { fixNames, transcriberPrompt } = await import("../names.js");

const names = ["Lliam Holmes", "Kathy Briden", "Jim Egelston", "Jennifer Holmes"];

test("captions that guessed a name are corrected to the invitee's spelling", () => {
  assert.equal(fixNames("Liam, I'd prefer you go last.", names), "Lliam, I'd prefer you go last.");
  assert.equal(fixNames("Thanks, Egelstone.", names), "Thanks, Egelston.");
});

test("everyday words and already-right names are left alone", () => {
  assert.equal(fixNames("they sold homes in the area", names), "they sold homes in the area");
  assert.equal(fixNames("Will Lliam join?", names), "Will Lliam join?");
  assert.equal(fixNames("Kathy said yes", names), "Kathy said yes");
});

test("the transcriber is told the names to expect", () => {
  assert.equal(transcriberPrompt(names), "Meeting with Lliam Holmes, Kathy Briden, Jim Egelston, Jennifer Holmes.");
  assert.equal(transcriberPrompt([]), "");
});

test("names written in lowercase get their capital", () => {
  assert.equal(fixNames("morning kathy how are you", names), "morning Kathy how are you");
  assert.equal(fixNames("thanks Liam", names), "thanks Lliam");
});

test("lowercase stretches get a capital at the start and a capital I", async () => {
  const { tidyCase } = await import("../names.js");
  assert.equal(tidyCase("yeah i'm with you. so i think it works"), "Yeah I'm with you. So I think it works");
  assert.equal(tidyCase("in the house"), "In the house");
});
