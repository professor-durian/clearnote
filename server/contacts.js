// Google Contacts, read only: the real name behind an address, and where
// someone works. Used to tidy the People list, never written back to Google.
import { db } from "./db.js";
import * as config from "./config.js";
import { call } from "./drive.js";
import { applyContacts } from "./people.js";

export const CONTACTS_SCOPE = "https://www.googleapis.com/auth/contacts.readonly";
// "Other contacts": people you've emailed or met but never saved.
export const OTHER_CONTACTS_SCOPE = "https://www.googleapis.com/auth/contacts.other.readonly";
const PEOPLE_API = "https://people.googleapis.com/v1";

db.exec(`
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS google_contacts (
  email   TEXT PRIMARY KEY,
  name    TEXT,
  company TEXT,
  title   TEXT,
  card    TEXT,             -- the contact it came from: one card can hold several addresses
  source  TEXT NOT NULL     -- 'saved' | 'other'
);`);

const kvGet = (k) => db.prepare(`SELECT value FROM kv WHERE key = ?`).get(k)?.value ?? null;
const kvSet = (k, v) => db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(k, v == null ? null : String(v));

export function canRead() {
  const a = db.prepare(`SELECT scope, refresh_token FROM google_account WHERE id = 1`).get();
  return !!a?.refresh_token && String(a.scope || "").split(/\s+/).includes(CONTACTS_SCOPE);
}
const canReadOther = () => String(db.prepare(`SELECT scope FROM google_account WHERE id = 1`).get()?.scope || "").split(/\s+/).includes(OTHER_CONTACTS_SCOPE);

/** One person from Google's People API → a row per address they have. */
export function rowsFor(person, source) {
  const pick = (list) => (list || []).find((x) => x.metadata?.primary) || (list || [])[0] || null;
  const name = (pick(person.names)?.displayName || "").trim();
  const org = pick(person.organizations);
  const out = [];
  const seen = new Set();
  for (const e of person.emailAddresses || []) {
    const email = String(e.value || "").toLowerCase().trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({
      email,
      // A "name" that is just the address tells us nothing.
      name: name && !/@/.test(name) ? name : null,
      company: (org?.name || "").trim() || null,
      title: (org?.title || "").trim() || null,
      card: person.resourceName || null,
      source,
    });
  }
  return out;
}

async function pages(url, key) {
  const out = [];
  let token = "";
  for (let i = 0; i < 30; i++) {
    const res = await call(`${url}${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    const data = await res.json();
    out.push(...(data[key] || []));
    token = data.nextPageToken || "";
    if (!token) break;
  }
  return out;
}

/** Plain words for what went wrong, where Google's own message isn't. */
function explain(err) {
  const msg = String(err?.message || err);
  if (/People API|people\.googleapis\.com|SERVICE_DISABLED|has not been used in project/i.test(msg)) {
    return "The People API isn't switched on for your Google project yet.";
  }
  if (err?.status === 403 || /insufficient|scope/i.test(msg)) return "Google didn't allow reading contacts. Use Allow reading contacts again.";
  return msg.slice(0, 200);
}

let running = null;
/** Read the contacts, keep them, and tidy People from them. */
export function contactsRound() {
  if (running) return running;
  running = (async () => {
    if (!config.get("googleContacts")) return { ok: false, reason: "off" };
    if (!canRead()) return { ok: false, reason: "permission" };
    try {
      const saved = await pages(`${PEOPLE_API}/people/me/connections?personFields=names,emailAddresses,organizations&pageSize=1000`, "connections");
      const other = canReadOther() ? await pages(`${PEOPLE_API}/otherContacts?readMask=names,emailAddresses&pageSize=1000`, "otherContacts").catch(() => []) : [];
      const rows = new Map();
      // A saved contact wins over an unsaved one for the same address.
      for (const p of other) for (const r of rowsFor(p, "other")) rows.set(r.email, r);
      for (const p of saved) for (const r of rowsFor(p, "saved")) rows.set(r.email, r);
      db.transaction(() => {
        db.prepare(`DELETE FROM google_contacts`).run();
        const ins = db.prepare(`INSERT INTO google_contacts (email, name, company, title, card, source) VALUES (@email, @name, @company, @title, @card, @source)`);
        for (const r of rows.values()) ins.run(r);
      })();
      const changed = applyStored();
      kvSet("contacts_at", Date.now());
      kvSet("contacts_error", null);
      kvSet("contacts_error_url", null);
      console.log(`[clearnote] contacts: ${rows.size} addresses read; ${changed.named} named, ${changed.profiled} profiles filled, ${changed.merged} merged, ${changed.linked} given an address`);
      return { ok: true, ...changed };
    } catch (err) {
      kvSet("contacts_error", explain(err));
      // Google's message names the exact page for this project: keep the link.
      const link = /https:\/\/console\.developers\.google\.com\/apis\/api\/people\.googleapis\.com\/overview\?project=\d+/.exec(String(err.message || ""));
      kvSet("contacts_error_url", link ? link[0] : null);
      console.warn(`[clearnote] contacts: ${err.message}`);
      return { ok: false, reason: "error", error: explain(err) };
    }
  })().finally(() => (running = null));
  return running;
}

/** Tidy People again from the contacts already read (new people appear over time). */
export function applyStored() {
  if (!config.get("googleContacts")) return { named: 0, profiled: 0, merged: 0, linked: 0 };
  return applyContacts(db.prepare(`SELECT * FROM google_contacts`).all());
}

export function contactsStatus() {
  const n = db.prepare(`SELECT COUNT(*) n FROM google_contacts`).get().n;
  const matched = db.prepare(`SELECT COUNT(*) n FROM people p JOIN google_contacts c ON c.email = p.email`).get().n;
  const at = kvGet("contacts_at");
  return { on: !!config.get("googleContacts"), canRead: canRead(), contacts: n, matched, at: at ? Number(at) : null, error: kvGet("contacts_error"), errorUrl: kvGet("contacts_error_url") };
}

let timer = null;
export function startContacts(everyMs = 6 * 3600_000) {
  clearInterval(timer);
  timer = setInterval(() => contactsRound().catch(() => {}), everyMs);
  setTimeout(() => contactsRound().catch(() => {}), 40_000);
}
