// Heavy work waits for calls to end. Transcribing a recording uses most of the
// Mac's processor for minutes, and sending audio to Drive uses the upload
// link: both compete with a call that is on now, and Zoom and Teams answer by
// dropping quality and warning about the connection. Back-to-back calls are
// the usual case: the last call's audio is ready just as the next one starts.
import { db } from "./db.js";

const MAX_WAIT_MS = 4 * 3600e3; // a capture stuck "live" must not hold work up for ever
const CHECK_MS = Number(process.env.CLEARNOTE_QUIET_CHECK_MS || 30_000);

/** True while a call is being captured on this computer. */
export function callInProgress() {
  return !!db
    .prepare(`SELECT 1 FROM meetings WHERE status = 'live' AND ended_at IS NULL AND sync_device IS NULL AND started_at > ? LIMIT 1`)
    .get(Date.now() - 6 * 3600e3);
}

/** Resolves once no call is on (straight away if none is). Returns how long it waited. */
export async function afterCalls(what = "work") {
  const began = Date.now();
  let said = false;
  while (callInProgress() && Date.now() - began < MAX_WAIT_MS) {
    if (!said) console.log(`[clearnote] ${what} is waiting for the call in progress to end`);
    said = true;
    await new Promise((r) => setTimeout(r, CHECK_MS));
  }
  return Date.now() - began;
}

/** A command at low priority, so a call or anything else in front gets the processor first. */
export const gently = (bin, args) => (process.platform === "win32" ? [bin, args] : ["/usr/bin/nice", ["-n", "15", bin, ...args]]);
