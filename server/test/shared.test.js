import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-shared-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
delete process.env.ANTHROPIC_API_KEY;
const { db, openMeeting, closeMeeting } = await import("../db.js");
const config = await import("../config.js");
const shared = await import("../shared.js");
const series = await import("../series.js");
await import("../save.js"); // the table of saved copies, which travels with a capture
const { meetingContent } = await import("../sync.js");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("secrets and one-computer settings are never shared", () => {
  for (const k of ["anthropicKey", "openrouterKey", "webhookSecret", "googleClientSecret", "webhookUrl", "webhookSendOthers", "deviceName", "deviceId", "audioLocalPath", "enhanceTranscripts", "syncDrive"])
    assert.ok(!config.SHARED_KEYS.includes(k), k);
  for (const k of ["displayName", "otherEmails", "rules", "saveAudio", "anthropicModel", "hideCaptions", "panelMode"]) assert.ok(config.SHARED_KEYS.includes(k), k);
  config.update({ anthropicKey: "sk-secret", webhookUrl: "https://example.test/hook", displayName: "Ana" });
  const doc = JSON.stringify(shared.localShared({ seed: config.SHARED_KEYS }));
  assert.ok(!doc.includes("sk-secret") && !doc.includes("example.test"));
  assert.ok(doc.includes("Ana"));
});

test("the later change to each setting wins, one setting at a time", async () => {
  // The other computer changed the panel a while ago and the display name just now.
  const mine = shared.localShared({ seed: config.SHARED_KEYS });
  const theirs = structuredClone(mine);
  theirs.settings.panelMode = { v: "hidden", at: 5 };
  theirs.settings.displayName = { v: "Ana Maria", at: Date.now() + 1000 };
  theirs.settings.saveAudio = { v: "local", at: Date.now() + 1000 };
  const merged = shared.mergeDocs(mine, theirs);
  assert.equal(merged.settings.panelMode.v, mine.settings.panelMode.v, "an older change elsewhere does not undo this computer's");
  const changed = shared.applyDoc(merged);
  assert.deepEqual(changed.sort(), ["displayName", "saveAudio"]);
  assert.equal(config.get("displayName"), "Ana Maria");
  assert.equal(config.get("anthropicKey"), "sk-secret", "a secret here is untouched");
  // Applying what arrived is not a change made here.
  assert.equal(shared.localShared().settings.displayName.at, theirs.settings.displayName.at);
  // Saving a whole settings page unchanged does not claim every setting.
  const before = shared.localShared();
  await wait(5);
  config.update({ displayName: "Ana Maria", panelMode: config.get("panelMode"), hideCaptions: config.get("hideCaptions") });
  assert.deepEqual(shared.localShared().settings, before.settings);
  config.update({ panelMode: "full" });
  assert.ok(shared.localShared().settings.panelMode.at > before.settings.panelMode.at);
  // Both sides end up the same, and a second pass changes nothing.
  const again = shared.mergeDocs(shared.localShared(), merged);
  assert.equal(again.settings.panelMode.v, "full");
  assert.deepEqual(shared.mergeDocs(shared.localShared(), again).settings, again.settings);
});

let n = 0;
function call(title, daysAgo) {
  const start = Date.now() - daysAgo * 864e5;
  const id = openMeeting({ meetingKey: `s${++n}`, platform: "google_meet", platformLabel: "Google Meet", title, url: "", startedAt: start });
  closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: [] });
  return id;
}
const sid = (id) => db.prepare(`SELECT series_id FROM meetings WHERE id = ?`).get(id).series_id;

test("meeting groups made separately on two computers become one, and a rename or merge carries over", () => {
  const a1 = call("Weekly Sync", 9);
  const a2 = call("Weekly Sync", 2);
  const b1 = call("Team Sync", 8);
  const b2 = call("Team Sync", 1);
  series.groupRound();
  const mine = series.seriesShared();
  const weekly = mine.list.find((s) => s.name === "Weekly Sync");
  // The other computer grouped the same calls itself, earlier, renamed its group, and folded Team Sync into it.
  const theirs = {
    list: [
      { uid: "their-weekly", name: "Strategy session", nameAt: Date.now() + 1000, createdAt: 1, keys: ["title:weekly sync"] },
      { uid: "their-team", name: "Team Sync", nameAt: 0, createdAt: 2, keys: ["title:team sync"] },
    ],
    merged: { "their-team": "their-weekly" },
    placed: { [b2]: { uid: null, at: Date.now() + 1000 } },
  };
  const merged = series.mergeShared(mine, theirs);
  assert.equal(merged.list.length, 1, JSON.stringify(merged.list));
  assert.equal(merged.list[0].uid, "their-weekly");
  assert.equal(merged.merged[weekly.uid], "their-weekly");
  series.applyShared(merged);
  const s = series.getSeries(sid(a1));
  assert.equal(s.name, "Strategy session");
  assert.deepEqual([sid(a2), sid(b1)], [s.id, s.id]);
  assert.equal(sid(b2), null, "a capture taken out by hand on the other computer is out here too");
  assert.equal(series.listSeries().length, 1);
  // Nothing more to do on a second pass, in either direction.
  assert.deepEqual(series.mergeShared(series.seriesShared(), merged), merged);
  // Which meeting a capture is in travels in the shared file, not as a local id on the capture.
  const content = meetingContent(a1).meeting;
  assert.ok(!("series_id" in content) && !("series_manual" in content));
});
