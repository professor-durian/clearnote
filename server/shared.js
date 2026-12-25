// What follows you between your computers besides the captures themselves:
// your settings and rules, and how calls are grouped into meetings.
//
// It travels as one small file in the Sync folder in your Google Drive. Each
// setting carries the time it was last changed, and the later change wins, one
// setting at a time. Secrets (AI keys, the Google client secret) and settings
// that belong to one machine (folders on its disk, its name, the connection
// that sends captures to another app) never leave the computer.
import { db } from "./db.js";
import * as config from "./config.js";
import { seriesShared, mergeShared, applyShared } from "./series.js";
import { peopleShared, mergePeopleShared, applyPeopleShared } from "./people.js";
import { glossaryShared, mergeGlossaryShared, applyGlossaryShared } from "./glossary.js";

db.exec(`CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)`);
export const kvGet = (k) => db.prepare(`SELECT value FROM kv WHERE key = ?`).get(k)?.value ?? null;
export const kvSet = (k, v) => db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(k, String(v));

const stamps = () => JSON.parse(kvGet("settings_at") || "{}");
const saveStamps = (s) => kvSet("settings_at", JSON.stringify(s));

// A setting changed on this computer: note when, so the newer change wins.
config.onChange((keys, from) => {
  if (from === "sync") return;
  const s = stamps();
  const now = Date.now();
  for (const k of keys) if (config.SHARED_KEYS.includes(k)) s[k] = now;
  saveStamps(s);
});

const sharedKeys = () => config.SHARED_KEYS.filter((k) => !config.envLocked(k));

/** This computer's side. `seed` stamps settings never changed since sharing began, so they count. */
export function localShared({ seed = [] } = {}) {
  const s = stamps();
  if (seed.length) {
    const now = Date.now();
    for (const k of seed) if (!s[k]) s[k] = now;
    saveStamps(s);
  }
  const settings = {};
  for (const k of sharedKeys()) settings[k] = { v: config.get(k), at: s[k] || 0 };
  return { settings, series: seriesShared(), people: peopleShared(), glossary: glossaryShared() };
}

/** Combine this computer's side with the shared file. Later change wins, setting by setting. */
export function mergeDocs(local, remote) {
  const settings = {};
  const keys = new Set([...Object.keys(local.settings || {}), ...Object.keys(remote?.settings || {})]);
  for (const k of keys) {
    const l = local.settings?.[k];
    const r = remote?.settings?.[k];
    // Equal times can only be the same change seen twice.
    settings[k] = !l ? r : !r ? l : (r.at || 0) >= (l.at || 0) ? r : l;
  }
  return {
    settings,
    series: mergeShared(local.series, remote?.series),
    people: mergePeopleShared(local.people, remote?.people),
    glossary: mergeGlossaryShared(local.glossary, remote?.glossary),
  };
}

/** Bring this computer in line with the combined result. Returns the settings that changed here. */
export function applyDoc(doc) {
  const s = stamps();
  const patch = {};
  for (const k of sharedKeys()) {
    const m = doc.settings?.[k];
    if (!m) continue;
    if (String(m.v) !== String(config.get(k))) patch[k] = m.v;
    if (m.at) s[k] = m.at;
  }
  if (Object.keys(patch).length) config.update(patch, { from: "sync" });
  saveStamps(s);
  applyShared(doc.series || {});
  applyPeopleShared(doc.people || []);
  applyGlossaryShared(doc.glossary || []);
  return Object.keys(patch);
}
