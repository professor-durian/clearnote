import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-quiet-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_QUIET_CHECK_MS = "20";
const { db, openMeeting, closeMeeting } = await import("../db.js");
await import("../sync.js"); // the column that says which computer a capture came from
const { callInProgress, afterCalls, gently } = await import("../quiet.js");

test("heavy work waits while a call is being captured here, and only then", async () => {
  assert.equal(callInProgress(), false);
  assert.ok((await afterCalls("test")) < 15, "nothing on: no wait");
  const id = openMeeting({ meetingKey: "k1", platform: "zoom", platformLabel: "Zoom", title: "Live call", url: "", startedAt: Date.now() });
  assert.equal(callInProgress(), true);
  setTimeout(() => closeMeeting(id, { endedAt: Date.now(), speakers: [] }), 90);
  const waited = await afterCalls("test");
  assert.ok(waited >= 80, `waited ${waited} ms for the call to end`);
  assert.equal(callInProgress(), false);
  // A call in progress on your other computer, or one stuck live since yesterday, holds nothing up.
  const other = openMeeting({ meetingKey: "k2", platform: "zoom", platformLabel: "Zoom", title: "Elsewhere", url: "", startedAt: Date.now() });
  db.prepare(`UPDATE meetings SET sync_device = 'Other Mac' WHERE id = ?`).run(other);
  openMeeting({ meetingKey: "k3", platform: "zoom", platformLabel: "Zoom", title: "Stuck", url: "", startedAt: Date.now() - 30 * 3600e3 });
  assert.equal(callInProgress(), false);
  assert.deepEqual(gently("whisper-cli", ["-m", "x"]), ["/usr/bin/nice", ["-n", "15", "whisper-cli", "-m", "x"]]);
});

test("a capture never ends before it began", () => {
  const startedAt = Date.now() - 60_000;
  const id = openMeeting({ meetingKey: "k-neg", platform: "zoom", platformLabel: "Zoom", title: "Wrong clock", url: "", startedAt });
  closeMeeting(id, { endedAt: startedAt - 11 * 3600e3, speakers: [] });
  assert.equal(db.prepare(`SELECT ended_at FROM meetings WHERE id = ?`).get(id).ended_at, startedAt + 1000);
});
