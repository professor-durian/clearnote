import test from "node:test";
import assert from "node:assert/strict";
import { shouldInstall } from "../update.js";

test("a waiting update installs itself only when it is safe to restart", () => {
  const waiting = { behind: 2, error: null, applying: false, dirty: false };
  assert.equal(shouldInstall(waiting, { auto: true, busy: false }), true);
  assert.equal(shouldInstall(waiting, { auto: true, busy: true }), false, "a call is in progress");
  assert.equal(shouldInstall(waiting, { auto: false, busy: false }), false, "switched off in Settings");
  assert.equal(shouldInstall({ ...waiting, dirty: true }, { auto: true, busy: false }), false, "this computer has its own changes");
  assert.equal(shouldInstall({ ...waiting, behind: 0 }, { auto: true, busy: false }), false, "nothing new");
  assert.equal(shouldInstall({ ...waiting, error: "offline" }, { auto: true, busy: false }), false);
  assert.equal(shouldInstall({ ...waiting, applying: true }, { auto: true, busy: false }), false);
});
