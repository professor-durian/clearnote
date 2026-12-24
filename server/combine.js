// One call that ended up as two captures (a page that started a second
// capture, a recording started from another tab) is put back together here:
// the capture with the audio or the fuller transcript is kept, takes whatever
// the other one knows that it doesn't (calendar event, people, captions,
// summary, notes Doc), and the other one is removed.
import { db, isGenericTitle } from "./db.js";
import { syncMeetingPeople } from "./people.js";
import { nameCallSpeaker, fixMeetingNames } from "./names.js";

const row = (id) => db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id);
const count = (table, id) => db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE meeting_id = ?`).get(id).c;
const realSummary = (m) => {
  try {
    const s = m.summary_json ? JSON.parse(m.summary_json) : null;
    return !!s && !s.error;
  } catch {
    return false;
  }
};

/** How much of the call a capture holds: the fuller one is the one to keep. */
function weight(m) {
  let w = 0;
  if (count("audio_tracks", m.id)) w += 1000;
  try {
    if (db.prepare(`SELECT audio_json FROM meeting_exports WHERE meeting_id = ?`).get(m.id)?.audio_json) w += 1000;
  } catch {
    /* nothing saved yet */
  }
  if (m.merged_json) w += 100;
  w += Math.min(99, count("segments", m.id));
  if (realSummary(m)) w += 10;
  return w;
}

/** Which of two captures to keep: the one holding more; on a tie, the earlier. */
export function pickKeep(aId, bId) {
  const a = row(aId);
  const b = row(bId);
  if (!a || !b) return null;
  const [wa, wb] = [weight(a), weight(b)];
  if (wa !== wb) return wa > wb ? [a.id, b.id] : [b.id, a.id];
  return a.started_at <= b.started_at ? [a.id, b.id] : [b.id, a.id];
}

/** Captures that could be the same call as this one: overlapping first. */
export function mergeCandidates(id, { limit = 30 } = {}) {
  const m = row(id);
  if (!m) return [];
  const end = m.ended_at || m.started_at;
  const day = 36 * 60 * 60 * 1000;
  return db
    .prepare(
      `SELECT id, title, platform_label, started_at, ended_at, status FROM meetings
       WHERE id != ? AND ended_at IS NOT NULL AND started_at BETWEEN ? AND ?
       ORDER BY ABS(started_at - ?) LIMIT ?`,
    )
    .all(id, m.started_at - day, m.started_at + day, m.started_at, limit)
    .map((o) => ({
      ...o,
      // Same call: the two overlap, or one starts within ten minutes of the other.
      sameTime: (o.started_at <= end && (o.ended_at || o.started_at) >= m.started_at) || Math.abs(o.started_at - m.started_at) < 10 * 60 * 1000,
    }));
}

/**
 * Put two captures of one call together. Returns { kept, removed, took } where
 * `took` lists what the kept capture gained. `remove(id)` deletes a capture
 * the way the dashboard does (sync and the connected app are told).
 */
export function combineCaptures(aId, bId, { remove }) {
  if (aId === bId) throw new Error("That's the same capture.");
  const picked = pickKeep(aId, bId);
  if (!picked) throw new Error("One of the captures no longer exists.");
  const [keepId, dropId] = picked;
  const k = row(keepId);
  const d = row(dropId);
  if (!k.ended_at || !d.ended_at) throw new Error("One of the captures is still in progress. Merge them once it has ended.");
  if (count("audio_tracks", keepId) && count("audio_tracks", dropId))
    throw new Error("Both captures have their own audio, so they look like two calls. Delete the one you don't need instead.");

  const took = [];
  let spareDoc = null; // a second notes Doc for the same call
  db.transaction(() => {
    const shift = d.started_at - k.started_at; // the other capture's clock, in this one's
    const set = (cols) => {
      const ks = Object.keys(cols);
      if (ks.length) db.prepare(`UPDATE meetings SET ${ks.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({ ...cols, id: keepId });
    };

    // Calendar event, and the rule that goes with knowing whose call it was.
    if (!k.calendar_event_id && d.calendar_event_id) {
      set({ calendar_event_id: d.calendar_event_id, match_confidence: d.match_confidence, matched_by: d.matched_by, rule_json: d.rule_json || k.rule_json });
      took.push("calendar event");
    }
    if ((k.title_is_generic || isGenericTitle(k.title)) && d.title && !d.title_is_generic && !isGenericTitle(d.title)) {
      set({ title: d.title, title_is_generic: 0 });
      took.push("title");
    }

    // Captions, moved onto the kept capture's clock.
    if (!count("segments", keepId) && count("segments", dropId)) {
      const base = db.prepare(`SELECT COALESCE(MAX(seq), -1) s FROM segments WHERE meeting_id = ?`).get(keepId).s + 1;
      const ins = db.prepare(`INSERT INTO segments (meeting_id, seq, speaker, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?, ?)`);
      db.prepare(`SELECT * FROM segments WHERE meeting_id = ? ORDER BY seq`)
        .all(dropId)
        .forEach((s, i) => ins.run(keepId, base + i, s.speaker, s.text, Math.max(0, s.start_ms + shift), s.end_ms == null ? null : Math.max(0, s.end_ms + shift)));
      took.push("captions");
    }

    db.prepare(`INSERT OR IGNORE INTO participants (meeting_id, name) SELECT ?, name FROM participants WHERE meeting_id = ?`).run(keepId, dropId);
    db.prepare(`INSERT OR IGNORE INTO tags (meeting_id, tag) SELECT ?, tag FROM tags WHERE meeting_id = ?`).run(keepId, dropId);

    // Summary and next steps, when the kept capture has none of its own.
    if (!realSummary(k) && realSummary(d)) {
      set({ summary_json: d.summary_json, processed_at: d.processed_at, summary_versions_json: d.summary_versions_json, previous_summary_json: d.previous_summary_json });
      db.prepare(`DELETE FROM action_items WHERE meeting_id = ?`).run(keepId);
      db.prepare(`DELETE FROM insights WHERE meeting_id = ?`).run(keepId);
      db.prepare(`UPDATE action_items SET meeting_id = ? WHERE meeting_id = ?`).run(keepId, dropId);
      db.prepare(`UPDATE insights SET meeting_id = ? WHERE meeting_id = ?`).run(keepId, dropId);
      took.push("summary");
    }
    if (d.notes && d.notes.trim() && d.notes !== k.notes) {
      set({ notes: [k.notes, d.notes].filter((x) => x && x.trim()).join("\n\n") });
      took.push("notes");
    }

    // Google Meet's own notes, and the meeting it belongs to.
    if (!k.gemini_doc_id && d.gemini_doc_id) {
      set({ gemini_doc_id: d.gemini_doc_id });
      try {
        db.prepare(`UPDATE gemini_notes SET meeting_id = ? WHERE meeting_id = ?`).run(keepId, dropId);
      } catch {
        /* Gemini notes not set up */
      }
      took.push("Google Meet notes");
    }
    if (k.series_id == null && d.series_id != null) set({ series_id: d.series_id, series_manual: d.series_manual, series_at: d.series_at });

    // The notes Doc: one Doc for the call, the one that already exists.
    try {
      const ke = db.prepare(`SELECT * FROM meeting_exports WHERE meeting_id = ?`).get(keepId);
      const de = db.prepare(`SELECT * FROM meeting_exports WHERE meeting_id = ?`).get(dropId);
      if (de?.notes_doc_id && !ke?.notes_doc_id) {
        db.prepare(
          `INSERT INTO meeting_exports (meeting_id, notes_doc_id) VALUES (?, ?)
           ON CONFLICT(meeting_id) DO UPDATE SET notes_doc_id = excluded.notes_doc_id`,
        ).run(keepId, de.notes_doc_id);
        took.push("notes Doc");
      } else if (de?.notes_doc_id && de.notes_doc_id !== ke?.notes_doc_id) spareDoc = de.notes_doc_id;
    } catch {
      /* nothing saved yet */
    }

    try {
      db.prepare(
        `INSERT OR IGNORE INTO meeting_people (meeting_id, person_id, spoke, invited, response)
         SELECT ?, person_id, spoke, invited, response FROM meeting_people WHERE meeting_id = ?`,
      ).run(keepId, dropId);
    } catch {
      /* People not set up yet */
    }
  })();

  remove(dropId);

  // Now that the call knows who was invited: one other person names the voice.
  const after = row(keepId);
  if (after.merged_json) {
    try {
      const lines = JSON.parse(after.merged_json);
      if (nameCallSpeaker(keepId, lines)) db.prepare(`UPDATE meetings SET merged_json = ? WHERE id = ?`).run(JSON.stringify(lines), keepId);
    } catch {
      /* leave the transcript as it is */
    }
  }
  try {
    syncMeetingPeople(keepId);
    fixMeetingNames(keepId);
  } catch (err) {
    console.error(`[clearnote] people after merge: ${err.message}`);
  }
  console.log(`[clearnote] merged capture ${dropId} into ${keepId}: took ${took.join(", ") || "nothing new"}`);
  return { kept: keepId, removed: dropId, took, spareDoc };
}
