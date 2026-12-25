// Before a call: what happened last time, what is still open, and who is
// coming. Put together from what is already saved (captures, their summaries
// and next steps, your notes on people), so it costs nothing, is ready the
// moment the calendar has the event, and every line leads back to a capture.

import { db, getEvent } from "./db.js";
import * as series from "./series.js";
import { isSelf } from "./people.js";

const parse = (json) => {
  try {
    return json ? JSON.parse(json) : null;
  } catch {
    return null;
  }
};

/** A call, as opposed to a block in the calendar: it has a meeting link or someone else on it. */
const isCallEvent = (e) => (e.conference_codes || []).length > 0 || (e.attendees || []).some((a) => !isSelf(a.name, a.email));
const declined = (e) => (e.attendees || []).some((a) => a.response === "declined" && isSelf(a.name, a.email));

/** The recurring meeting an event belongs to: by its calendar series, else by its title. */
export function seriesIdFor(event) {
  const key = db.prepare(`SELECT series_id FROM series_keys WHERE key = ?`);
  return (event.recurring_event_id && key.get(`cal:${event.recurring_event_id}`)?.series_id) || key.get(series.titleKey(event.title))?.series_id || null;
}

function personFor(email, name) {
  const e = String(email || "").toLowerCase();
  const p =
    (e &&
      db
        .prepare(
          `SELECT p.* FROM people p WHERE lower(p.email) = ?
           UNION SELECT p.* FROM people p JOIN person_emails pe ON pe.person_id = p.id WHERE lower(pe.email) = ?`,
        )
        .get(e, e)) ||
    (name && db.prepare(`SELECT * FROM people WHERE lower(name) = lower(?)`).get(name)) ||
    null;
  if (!p) return null;
  const met = db
    .prepare(`SELECT COUNT(*) n, MAX(m.started_at) last FROM meeting_people mp JOIN meetings m ON m.id = mp.meeting_id WHERE mp.person_id = ?`)
    .get(p.id);
  return { id: p.id, name: p.name, role: p.role || null, company: p.company || null, notes: p.notes || null, calls: met.n, lastAt: met.last || null };
}

const captureRow = (id) => {
  const m = db.prepare(`SELECT id, title, started_at, summary_json FROM meetings WHERE id = ?`).get(id);
  if (!m) return null;
  const s = parse(m.summary_json) || {};
  return {
    id: m.id,
    title: m.title,
    started_at: m.started_at,
    headline: s.headline || "",
    tldr: s.tldr || "",
    decisions: s.decisions || [],
    proposals: s.proposals || [],
    open_questions: s.open_questions || [],
    next_meeting: s.next_meeting || null,
  };
};

const openStepsOf = (ids, max) =>
  ids.length
    ? db
        .prepare(
          `SELECT a.id, a.meeting_id, a.text, a.owner, a.due, a.followup_json, m.started_at AS capturedAt FROM action_items a
             JOIN meetings m ON m.id = a.meeting_id
            WHERE a.done = 0 AND a.meeting_id IN (${ids.map(() => "?").join(",")})
            ORDER BY m.started_at DESC, a.id LIMIT ?`,
        )
        .all(...ids, max)
        .map(({ followup_json, ...a }) => {
          const f = parse(followup_json);
          return { ...a, followup: f ? { status: f.status, note: f.note || null } : null };
        })
        // A step the people agreed to drop is not something to bring to the call.
        .filter((a) => a.followup?.status !== "dropped")
    : [];

/**
 * The brief for one calendar event, or null if there is no such event.
 * `basis` says what it rests on: the recurring meeting it belongs to, earlier
 * calls with the same people, or nothing yet.
 */
export function briefFor(eventId, { grouped = false } = {}) {
  const event = getEvent(eventId);
  if (!event) return null;
  if (!grouped) series.groupRound();
  const sid = seriesIdFor(event);
  // Just the meeting's name and its captures: the full meeting page is far more than a brief needs.
  const row = sid ? db.prepare(`SELECT id, name FROM series WHERE id = ?`).get(sid) : null;
  const s = row && { ...row, captures: db.prepare(`SELECT id, started_at FROM meetings WHERE series_id = ? ORDER BY started_at DESC`).all(sid) };

  const who = (event.attendees || []).map((a) => {
    const self = isSelf(a.name, a.email);
    const person = self ? null : personFor(a.email, a.name);
    return { name: person?.name || a.name || a.email, email: a.email, self, organizer: !!a.organizer, response: a.response || null, person };
  });
  const others = who.filter((p) => !p.self);

  // Earlier captures this call follows on from, newest first.
  let past = [];
  let basis = "none";
  if (s?.captures.length) {
    past = s.captures.filter((c) => c.started_at < event.start_at).map((c) => c.id);
    if (past.length) basis = "series";
  }
  if (!past.length && others.length) {
    const ids = others.map((p) => p.person?.id).filter(Boolean);
    // Calls that had every one of the people coming (those ClearNote knows).
    if (ids.length === others.length) {
      past = db
        .prepare(
          `SELECT mp.meeting_id id FROM meeting_people mp JOIN meetings m ON m.id = mp.meeting_id
            WHERE mp.person_id IN (${ids.map(() => "?").join(",")}) AND m.started_at < ?
            GROUP BY mp.meeting_id HAVING COUNT(DISTINCT mp.person_id) = ? ORDER BY m.started_at DESC LIMIT 5`,
        )
        .all(...ids, event.start_at, ids.length)
        .map((r) => r.id);
      if (past.length) basis = "people";
    }
  }
  const captured = db.prepare(`SELECT id FROM meetings WHERE calendar_event_id = ?`).get(event.id)?.id || null;
  past = past.filter((id) => id !== captured);

  const last = past.length ? captureRow(past[0]) : null;
  // Steps pile up unticked, so the brief brings the ones worth raising: from
  // the last two calls, and older ones a later call said were still open.
  const allOpen = openStepsOf(basis === "series" ? past.slice(0, 12) : past, 300);
  const recent = new Set(past.slice(0, 2));
  const openSteps = allOpen.filter((a) => recent.has(a.meeting_id) || a.followup?.status === "still_open").slice(0, 15);
  const brief = {
    event: {
      id: event.id,
      title: event.title || "Untitled event",
      start_at: event.start_at,
      end_at: event.end_at,
      link: event.html_link || null,
      description: event.description ? String(event.description).slice(0, 1500) : null,
    },
    basis,
    series: s ? { id: s.id, name: s.name, count: s.captures.length } : null,
    captured,
    last,
    earlier: past.slice(1, 4).map(captureRow).filter(Boolean).map((c) => ({ id: c.id, title: c.title, started_at: c.started_at, about: c.headline || c.tldr })),
    openSteps,
    olderOpen: allOpen.length - openSteps.length,
    people: who,
  };
  return { ...brief, markdown: briefMarkdown(brief) };
}

// Calls you took off the Coming up list: one call ("event:<id>") or every call
// of a recurring meeting ("series:<id>"). Kept on this computer.
db.exec(`CREATE TABLE IF NOT EXISTS brief_hidden (key TEXT PRIMARY KEY, at INTEGER NOT NULL)`);

export function hideBrief({ eventId, seriesId } = {}) {
  const key = seriesId ? `series:${Number(seriesId)}` : eventId ? `event:${eventId}` : null;
  if (!key) throw Object.assign(new Error("Say which call to hide."), { status: 400 });
  db.prepare(`INSERT OR REPLACE INTO brief_hidden (key, at) VALUES (?, ?)`).run(key, Date.now());
  // Old one-call entries are no use once the call is long past.
  db.prepare(`DELETE FROM brief_hidden WHERE key LIKE 'event:%' AND at < ?`).run(Date.now() - 60 * 864e5);
  return { ok: true };
}
export function unhideBriefs() {
  db.prepare(`DELETE FROM brief_hidden`).run();
  return { ok: true };
}

/**
 * Calls coming up (or under way), soonest first, each with what a list needs
 * to say about its brief. Ones you hid are left out, or flagged with
 * `includeHidden`.
 */
export function upcomingBriefs({ now = Date.now(), days = 7, max = 12, includeHidden = false } = {}) {
  const hiddenKeys = new Set(db.prepare(`SELECT key FROM brief_hidden`).all().map((r) => r.key));
  const rows = db
    .prepare(`SELECT id FROM calendar_events WHERE end_at > ? AND start_at < ? AND status != 'cancelled' ORDER BY start_at LIMIT 60`)
    .all(now, now + days * 864e5);
  const out = [];
  if (rows.length) series.groupRound(); // once, not per event
  for (const r of rows) {
    const e = getEvent(r.id);
    if (!isCallEvent(e) || declined(e)) continue;
    const b = briefFor(r.id, { grouped: true });
    const hidden = hiddenKeys.has(`event:${r.id}`) || (b.series ? hiddenKeys.has(`series:${b.series.id}`) : false);
    if (hidden && !includeHidden) continue;
    out.push({
      ...(includeHidden ? { hidden } : {}),
      id: b.event.id,
      title: b.event.title,
      start_at: b.event.start_at,
      end_at: b.event.end_at,
      basis: b.basis,
      series: b.series ? { id: b.series.id, name: b.series.name } : null,
      lastAt: b.last?.started_at || null,
      openSteps: b.openSteps.length,
      olderOpen: b.olderOpen,
      people: b.people.filter((p) => !p.self).map((p) => p.name),
    });
    if (out.length >= max) break;
  }
  return out;
}

const day = (t) => new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const time = (t) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const plain = (p) => String(p).replace(/\s*\[\d{1,3}:\d{2}\]/g, "");
const STATUS = { done: "done", still_open: "still open", dropped: "dropped" };

/** The brief as Markdown, to paste into your own notes. Sections with nothing in them are left out. */
export function briefMarkdown(b) {
  const out = [`# ${b.event.title}`, `${day(b.event.start_at)}, ${time(b.event.start_at)} to ${time(b.event.end_at)}`];
  const list = (title, items) => {
    if (items.length) out.push("", `## ${title}`, ...items.map((i) => `- ${i}`));
  };
  list(
    "Open next steps",
    b.openSteps.map((a) => `${a.owner ? `${a.owner}: ` : ""}${a.text}${a.due ? ` (due ${a.due})` : ""}${a.followup ? ` (${STATUS[a.followup.status] || "came up"}${a.followup.note ? `: ${a.followup.note}` : ""})` : ""}, from ${day(a.capturedAt)}`),
  );
  if (b.olderOpen > 0) out.push(`${b.openSteps.length ? "" : "\n"}${b.olderOpen} older next step${b.olderOpen === 1 ? " is" : "s are"} not ticked off.`);
  if (b.last) {
    out.push("", `## Last time, ${day(b.last.started_at)}`);
    if (b.last.headline) out.push(`**${b.last.headline}**`);
    if (b.last.tldr) out.push(b.last.tldr);
    for (const [title, items] of [
      ["Decided", b.last.decisions],
      ["Raised, not decided", b.last.proposals],
      ["Left open", b.last.open_questions],
    ]) {
      if (items.length) out.push("", `### ${title}`, ...items.map((i) => `- ${plain(i)}`));
    }
  }
  list(
    "Who is coming",
    b.people
      .filter((p) => !p.self)
      .map((p) => {
        const about = [p.person?.role, p.person?.company].filter(Boolean).join(", ");
        return `${p.name}${about ? ` (${about})` : ""}${p.response === "declined" ? ", declined" : ""}${p.person?.calls ? `, ${p.person.calls} call${p.person.calls === 1 ? "" : "s"} together` : ""}${p.person?.notes ? `. ${p.person.notes}` : ""}`;
      }),
  );
  return out.join("\n");
}
