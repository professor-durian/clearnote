// Updates from the GitHub copy this install was cloned from. The dashboard
// shows when there's something new; one click pulls it and restarts the
// server (launchd starts it again), and the extension reloads itself.

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = async (...args) => (await run("git", ["-C", ROOT, ...args], { timeout: 120_000 })).stdout.trim();

const state = { checkedAt: null, behind: 0, changes: [], error: null, applying: false, dirty: false };

async function safe(fn, fallback = "") {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

/** What's running now. The extension compares extensionCommit with what it loaded. */
export async function versionInfo() {
  return {
    commit: await safe(() => git("rev-parse", "--short", "HEAD")),
    extensionCommit: await safe(() => git("log", "-1", "--format=%h", "--", "extension")),
    branch: await safe(() => git("rev-parse", "--abbrev-ref", "HEAD")),
    remote: await safe(() => git("remote", "get-url", "origin")),
  };
}

export async function checkForUpdate() {
  try {
    const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    await git("fetch", "--quiet", "origin", branch);
    // Count only changes this computer doesn't have in any form: if the
    // history on GitHub was rewritten (same changes, new commit ids), the
    // rewritten copies of what's here already don't count as new.
    const range = `HEAD...origin/${branch}`;
    const behind = Number(await git("rev-list", "--count", "--right-only", "--cherry-pick", "--no-merges", range)) || 0;
    const log = behind ? await git("log", "--format=%s", "--right-only", "--cherry-pick", "--no-merges", range) : "";
    const dirty = !!(await localChanges());
    Object.assign(state, { checkedAt: Date.now(), behind, changes: log ? log.split("\n").slice(0, 20) : [], error: null, dirty });
  } catch (err) {
    Object.assign(state, { checkedAt: Date.now(), error: String(err.stderr || err.message || err).trim().split("\n").pop() });
  }
  return updateState();
}

export const updateState = () => ({ ...state });

// npm rewrites the package lock on some Node versions; that isn't a change of
// the user's, so it neither blocks an update nor survives one.
const LOCK = "server/package-lock.json";
async function localChanges() {
  const out = await git("status", "--porcelain", "--untracked-files=no");
  return out
    .split("\n")
    .filter((l) => l.trim() && !l.endsWith(LOCK))
    .join("\n");
}

/** Pull, install any new dependencies, then exit so launchd restarts us. */
export async function applyUpdate() {
  if (state.applying) return { ok: false, error: "An update is already running." };
  state.applying = true;
  try {
    await git("checkout", "--", LOCK).catch(() => {});
    const before = await git("rev-parse", "HEAD");
    const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    await git("fetch", "--quiet", "origin", branch);
    const target = `origin/${branch}`;
    const straight = await git("merge-base", "--is-ancestor", "HEAD", target).then(() => true, () => false);
    if (straight) {
      await git("merge", "--ff-only", "--quiet", target);
    } else {
      // GitHub's history was rewritten. Follow it only if every commit here
      // already exists there in some form; never throw away work of this computer's own.
      const ownOnly = (await git("cherry", target, "HEAD")).split("\n").filter((l) => l.startsWith("+"));
      if (ownOnly.length) throw new Error("not possible to fast-forward: this computer has commits of its own");
      if (await localChanges()) throw new Error("local changes would be overwritten");
      await git("reset", "--hard", "--quiet", target);
    }
    const changed = await git("diff", "--name-only", before, "HEAD");
    if (/^server\/package(-lock)?\.json$/m.test(changed)) {
      const npm = path.join(path.dirname(process.execPath), "npm");
      // ci installs exactly what the lock says and leaves it untouched.
      await run(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: path.join(ROOT, "server"), timeout: 10 * 60_000 });
    }
    // A non-zero exit makes launchd start the server again (KeepAlive on failure).
    setTimeout(() => process.exit(75), 400);
    return { ok: true, restarting: true };
  } catch (err) {
    state.applying = false;
    const msg = String(err.stderr || err.message || err).trim();
    return {
      ok: false,
      error: /local changes|would be overwritten|not possible to fast-forward|diverg/i.test(msg)
        ? "This computer has its own changes to ClearNote's files, so it can't update automatically."
        : msg.split("\n").pop(),
    };
  }
}

/**
 * Whether a waiting update should install itself now. Not while a call is
 * being captured or worked on (the restart would cut it off), and never over
 * this computer's own changes to ClearNote's files.
 */
export function shouldInstall(s, { auto, busy }) {
  if (!auto || !s.behind || s.error || s.applying) return false;
  if (s.dirty) return false;
  return !busy;
}

let timer = null;
/**
 * Look for a new version every hour. With `auto()` true it installs itself the
 * first time nothing is going on, so a computer you rarely open stays current.
 */
export function startUpdateChecks({ everyMs = 60 * 60 * 1000, auto = () => false, busy = () => false } = {}) {
  clearInterval(timer);
  const round = async () => {
    const s = await checkForUpdate();
    if (!shouldInstall(s, { auto: auto(), busy: busy() })) {
      if (s.behind && auto() && !s.dirty && busy()) console.log(`[clearnote] update waiting (${s.behind} change${s.behind === 1 ? "" : "s"}): a call is in progress, trying again within the hour`);
      return;
    }
    console.log(`[clearnote] installing an update by itself (${s.behind} change${s.behind === 1 ? "" : "s"}): ${s.changes[0] || ""}`);
    const r = await applyUpdate();
    if (!r.ok) console.warn(`[clearnote] the update did not install: ${r.error}`);
  };
  setTimeout(() => round().catch(() => {}), 30_000);
  timer = setInterval(() => round().catch(() => {}), everyMs);
}
