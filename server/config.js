// One place for every setting, editable from the dashboard's Settings page.
//
// Stored in ~/.clearnote/settings.json, readable only by you (mode 600), never
// inside the project folder. Environment variables still win when set, so an
// existing ~/.clearnote.env keeps working.
//
// Secrets (API keys, the Google client secret) are write-only from the
// dashboard: the API reports whether one is set and its last four characters,
// never the value.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const FILE = process.env.CLEARNOTE_SETTINGS || path.join(os.homedir(), ".clearnote", "settings.json");

// "The newest Opus" as a choice, so no version is written into the code or the
// settings and a new one is picked up by itself. OpenRouter has its own name
// for it; Anthropic's API has none, so ai.js finds it in Anthropic's list of
// models when a call is made.
export const NEWEST_OPUS = "latest:opus";
export const OPENROUTER_NEWEST_OPUS = "~anthropic/claude-opus-latest";

/** key -> { env, secret, default, local }. `local` settings belong to one computer and are never shared. */
export const FIELDS = {
  // capture (read by the extension)
  displayName: { default: "" },
  otherEmails: { default: "" },
  otherNames: { default: "" }, // more names you appear under in calls (a phone number, a nickname), comma-separated // more of your own addresses, comma-separated: you, not an attendee
  showActionItems: { default: true }, // "Action items" in the dashboard's top menu
  autoUpdate: { default: true }, // install a new version by itself when no call is in progress
  autoCapture: { default: true },
  hideCaptions: { default: true },
  recordMic: { default: true },
  panelMode: { default: "compact" },
  // Send finished captures to another app (a web address that accepts JSON)
  webhookUrl: { local: true, default: "" },
  webhookSecret: { secret: true, default: "" },
  webhookSince: { local: true, default: 0 }, // captures finished before this aren't sent unless asked
  webhookKinds: { local: true, default: "call" }, // which captures go: any of call, youtube, web
  // Also send captures recorded on your other computers (they arrive through
  // sync). Only matters once an address is set; a computer with this off sends
  // only its own recordings, so two connected computers never both send one.
  webhookSendOthers: { local: true, default: true },
  googleContacts: { default: true }, // tidy People from Google Contacts, once reading them is allowed
  geminiNotes: { default: true }, // link Google Meet's own notes (Gemini) to captures, once Drive reading is allowed
  geminiImport: { default: false }, // make a capture from each Gemini Doc that has none (past calls)
  syncDrive: { local: true, default: true }, // share finished meetings with your other computers through Google Drive
  deviceName: { local: true, default: "" }, // shown on meetings recorded here, on your other computers
  deviceId: { local: true, default: "" },
  syncFolderId: { local: true, default: "" },
  enhanceTranscripts: { local: true, default: "off" }, // "off" | "local": transcribe recorded audio on this Mac to improve caption transcripts
  oneClickRecord: { default: false }, // start the ticked choices as soon as the popup opens // in-call panel: "full" | "compact" | "hidden"
  debug: { local: true, default: false },
  // AI
  aiPrimary: { default: "anthropic" }, // "anthropic" | "openrouter"
  aiBackup: { default: true }, // try the other provider if the primary fails
  anthropicKey: { env: "ANTHROPIC_API_KEY", secret: true, default: "" },
  anthropicModel: { env: "CLEARNOTE_MODEL", default: NEWEST_OPUS },
  openrouterKey: { env: "OPENROUTER_API_KEY", secret: true, default: "" },
  openrouterModel: { env: "OPENROUTER_MODEL", default: OPENROUTER_NEWEST_OPUS },
  // Saving to Google Drive / this computer
  saveNotes: { default: false }, // a Google Doc per meeting
  notesFolderName: { default: "ClearNote" }, // the one ClearNote folder in Drive; notes at its top
  notesFolderId: { local: true, default: "" }, // set by ClearNote when it creates the folder
  saveAudio: { default: "drive" }, // "off" | "drive" | "local": Drive lets your other computers use it
  audioFolderName: { default: "Audio" }, // subfolder of the ClearNote folder
  audioFolderId: { local: true, default: "" },
  audioLocalPath: { local: true, default: "" },
  // Name templates. Tags: {title} {date} {time} {year} {month} {day} {platform} {people} {part}
  notesDocName: { default: "{title} – {date} {time} – Notes by ClearNote" },
  audioFileName: { default: "{title} – {date} {time} – {part}" },
  // The same, for captures that aren't calls (YouTube, websites)
  notesDocNameOther: { default: "{title} – {platform} – {date} – ClearNote" },
  audioFileNameOther: { default: "{title} – {platform} – {date} – {part}" },
  tabNotesName: { default: "Notes" },
  tabTranscriptName: { default: "Transcript" },
  partMixed: { default: "mixed" },
  partCall: { default: "call" },
  partMic: { default: "mic" },
  // What to do in each situation (see rules.js); null = the built-in defaults
  rules: { default: "" },
  // Google Calendar: which calendars to read, as a JSON list of calendar IDs
  calendarIds: { default: '["primary"]' },
  // Google Calendar
  googleClientId: { local: true, env: "GOOGLE_CLIENT_ID", default: "" },
  googleClientSecret: { env: "GOOGLE_CLIENT_SECRET", secret: true, default: "" },
};

/** Settings that follow you to your other computers: everything except secrets and what belongs to one machine. */
export const SHARED_KEYS = Object.keys(FIELDS).filter((k) => !FIELDS[k].secret && !FIELDS[k].local);
/** Set by the environment on this computer: shown, but not this file's to change. */
export const envLocked = (key) => !!(FIELDS[key]?.env && process.env[FIELDS[key].env]);

export const EXTENSION_FIELDS = ["displayName", "autoCapture", "hideCaptions", "recordMic", "debug", "panelMode", "oneClickRecord"];

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  } catch (err) {
    console.warn(`[clearnote] could not read ${FILE}: ${err.message}`);
    cache = {};
  }
  return cache;
}

/** Effective value: environment, then the settings file, then the default. */
export function get(key) {
  const f = FIELDS[key];
  if (!f) throw new Error(`unknown setting ${key}`);
  if (f.env && process.env[f.env]) return process.env[f.env];
  const v = load()[key];
  return v === undefined || v === "" ? f.default : v;
}

function coerce(key, value) {
  const d = FIELDS[key].default;
  if (typeof d === "boolean") return value === true || value === "true";
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? "").trim();
}

/**
 * Apply a partial update. For secrets, an empty string clears the value and
 * an absent key leaves it unchanged.
 */
export function update(patch = {}, { from = "here" } = {}) {
  const prev = load();
  const next = { ...prev };
  for (const [key, value] of Object.entries(patch)) {
    if (!FIELDS[key]) continue;
    next[key] = coerce(key, value);
  }
  if (next.aiPrimary && !["anthropic", "openrouter"].includes(next.aiPrimary)) next.aiPrimary = "anthropic";
  if (next.saveAudio && !["off", "drive", "local"].includes(next.saveAudio)) next.saveAudio = "off";
  if (next.panelMode && !["full", "compact", "hidden"].includes(next.panelMode)) next.panelMode = "compact";
  mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, FILE);
  chmodSync(FILE, 0o600);
  cache = next;
  // Listeners hear only what actually changed: saving a whole page of
  // settings must not count as changing every one of them.
  // (Compared as the values in effect: a default that was never written down is not a change.)
  const eff = (o, k) => String(o[k] === undefined || o[k] === "" ? FIELDS[k].default : o[k]);
  const changed = Object.keys(patch).filter((k) => FIELDS[k] && eff(next, k) !== eff(prev, k));
  if (changed.length) for (const fn of listeners) fn(changed, from);
}

const listeners = [];
export function onChange(fn) {
  listeners.push(fn);
}

/** Safe view for the dashboard: secrets reduced to set / last four characters. */
export function publicView() {
  const values = {};
  const secrets = {};
  const locked = []; // set by an environment variable, so not editable here
  for (const [key, f] of Object.entries(FIELDS)) {
    if (f.env && process.env[f.env]) locked.push(key);
    if (f.secret) {
      const v = get(key);
      secrets[key] = { set: !!v, hint: v ? `…${String(v).slice(-4)}` : "" };
    } else {
      values[key] = get(key);
    }
  }
  return { values, secrets, locked, file: FILE };
}

export function extensionView() {
  return Object.fromEntries(EXTENSION_FIELDS.map((k) => [k, get(k)]));
}
