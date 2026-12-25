import express from "express";
import { statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  db,
  openMeeting,
  resolveMeetingId,
  addSegments,
  closeMeeting,
  getMeeting,
  getSegments,
  listMeetings,
  searchSegments,
  saveAnalysis,
  markFailed,
  markUnsummarized,
  allTags,
  openActionItems,
  addNotes,
  notesOf,
  removeNote,
} from "./db.js";
import { candidateEvents, getEvent, linkMeetingToEvent, upcomingEvents } from "./db.js";
import { pickMatch, shouldAdoptTitle, reconcileParticipants } from "./matching.js";
import * as google from "./google.js";
import * as drive from "./drive.js";
import { analyzeMeeting, askMeeting, askSeries, summarizeSeries, aiConfigured, providerOrder, testProvider, listModels } from "./ai.js";
import * as series from "./series.js";
import { briefFor, upcomingBriefs, hideBrief, unhideBriefs } from "./brief.js";
import * as config from "./config.js";
import { listDirs, makeDir } from "./folders.js";
import { usageReport, meetingUsage } from "./usage.js";
import * as people from "./people.js";
import * as rules from "./rules.js";
import { fixMeetingNames } from "./names.js";
import * as glossary from "./glossary.js";
import { combineCaptures, mergeCandidates } from "./combine.js";
import { nameSpeakers, applyVoiceNames, setAttended, speakerState, voiceLabels, invitedOthers } from "./whois.js";
import { toText, toMarkdown, filenameFor } from "./export.js";
import { registerAudioRoutes, processAudio, audioFields, resumePending, deleteAudio, onAudioDone } from "./audio.js";
import { saveMeeting, scheduleSave, exportStatus, fillName, PART_KEYS } from "./save.js";
import { meetingDynamics, personDynamics } from "./dynamics.js";
import { geminiRound, geminiStatus, geminiFor, startGemini, onGeminiLinked } from "./gemini.js";
import { chosenTranscript, transcriptState, setTranscriptChoice } from "./transcripts.js";
import { contactsRound, contactsStatus, startContacts, applyStored as applyStoredContacts } from "./contacts.js";
import { syncNow, syncState, startSyncLoop, markDeleted, onMeetingReceived, onMeetingRemoved, setProfileSource } from "./sync.js";
import { versionInfo, checkForUpdate, updateState, applyUpdate, startUpdateChecks } from "./update.js";
import { deliver, sendTest, webhookStatus, webhookRound, startWebhookLoop, resetDeliveries, captureDeleted, linkedRecord } from "./webhook.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.CLEARNOTE_TOKEN || "";

const app = express();
app.use(express.json({ limit: "20mb" }));

// The extension posts from meet.google.com / zoom.us / teams.microsoft.com.
app.use((req, res, next) => {
  res.set("access-control-allow-origin", "*");
  res.set("access-control-allow-headers", "content-type,x-clearnote-token");
  res.set("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Shared-secret gate for the capture endpoints. The dashboard is served from
// the same origin and reads with the browser's own session, so GETs stay open
// on localhost; set CLEARNOTE_TOKEN before exposing this beyond your machine.
function requireToken(req, res, next) {
  if (!TOKEN) return next();
  if (req.get("x-clearnote-token") === TOKEN) return next();
  res.status(401).json({ error: "bad or missing x-clearnote-token" });
}

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    console.error(`[clearnote] ${req.method} ${req.path} failed:`, err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  });

// ------------------------------------------------------------------ capture

const BOOTED_AT = Date.now();

app.get("/api/health", (_req, res) =>
  res.json({
    ok: true,
    ai: aiConfigured(),
    calendar: google.connectionStatus(),
    version: "0.1.0",
    // When this process started. A server older than the files it was started
    // from is running stale code — easy to do, and otherwise invisible.
    bootedAt: BOOTED_AT,
  }),
);

app.post(
  "/api/sessions",
  requireToken,
  wrap(async (req, res) => {
    const { meetingKey, platform, platformLabel, title, url, startedAt, reuse } = req.body || {};
    if (!meetingKey || !platform || !startedAt) {
      return res.status(400).json({ error: "meetingKey, platform and startedAt are required" });
    }
    // A video captured before is not captured again unless asked (reuse: false).
    if (reuse) {
      const prior = db
        .prepare(
          `SELECT m.id FROM meetings m WHERE m.meeting_key = ? AND m.ended_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM segments s WHERE s.meeting_id = m.id)
           ORDER BY m.started_at DESC LIMIT 1`,
        )
        .get(meetingKey);
      if (prior) return res.json({ id: prior.id, existing: true });
    }
    const id = openMeeting({
      meetingKey,
      platform,
      platformLabel,
      title,
      url,
      startedAt: Number(startedAt),
    });
    const decision = await evaluateFresh({ url, platform, meetingKey, at: Number(startedAt) });
    db.prepare(`UPDATE meetings SET rule_json = ? WHERE id = ?`).run(JSON.stringify(decision), id);
    console.log(`[clearnote] capturing "${title}" (${platform}) -> ${id} [rule: ${decision.rule?.name || "none"}]`);
    res.json({ id });
  }),
);

// Your own notes and marked moments, sent from the in-call panel as you make them.
app.post(
  "/api/sessions/:id/notes",
  requireToken,
  wrap((req, res) => {
    const meetingId = resolveMeetingId(req.params.id);
    if (!meetingId) return res.status(404).json({ error: "unknown session" });
    res.json({ ok: true, stored: addNotes(meetingId, Array.isArray(req.body?.notes) ? req.body.notes : []) });
  }),
);

app.post(
  "/api/sessions/:id/segments",
  requireToken,
  wrap((req, res) => {
    const meetingId = resolveMeetingId(req.params.id);
    if (!meetingId) return res.status(404).json({ error: "unknown session" });
    const segments = Array.isArray(req.body?.segments) ? req.body.segments : [];
    addSegments(meetingId, segments);
    res.json({ ok: true, stored: segments.length });
  }),
);

app.post(
  "/api/sessions/:id/end",
  requireToken,
  wrap(async (req, res) => {
    const meetingId = resolveMeetingId(req.params.id);
    if (!meetingId) return res.status(404).json({ error: "unknown session" });
    const { endedAt = Date.now(), speakers = [], title, myName = "" } = req.body || {};
    if (title) db.prepare(`UPDATE meetings SET title = ? WHERE id = ?`).run(title, meetingId);
    // Answer the extension immediately; matching and the summary run behind it.
    res.json({ ok: true, id: meetingId });
    finishMeeting(meetingId, { endedAt: Number(endedAt), speakers, myName });
  }),
);

/** End a capture and start what follows: calendar match, summary, audio. */
function finishMeeting(meetingId, { endedAt = Date.now(), speakers = [], myName = "" } = {}) {
  closeMeeting(meetingId, { endedAt, speakers });
  matchToCalendar(meetingId)
    .catch((err) => console.warn(`[clearnote] calendar match skipped: ${err.message}`))
    .finally(() => summarize(meetingId).catch(() => {}));
  processAudio(meetingId, { myName }).catch(() => {});
}

// A capture whose tab vanished without saying goodbye (Chrome quit, the Mac
// slept, the extension reloaded) would stay "in progress" forever. After two
// hours with no new caption or audio, end it at its last sign of life.
function endAbandoned() {
  const quiet = 2 * 3600e3;
  const rows = db
    .prepare(
      `SELECT m.id, m.started_at,
              (SELECT MAX(end_ms) FROM segments s WHERE s.meeting_id = m.id) AS last_seg
         FROM meetings m WHERE m.ended_at IS NULL AND m.status = 'live'`,
    )
    .all();
  for (const r of rows) {
    // Audio is written to disk as it records: its files' last change counts too.
    const audioAt = db
      .prepare(`SELECT file FROM audio_tracks WHERE meeting_id = ?`)
      .all(r.id)
      .map((t) => {
        try {
          return statSync(t.file).mtimeMs;
        } catch {
          return 0;
        }
      });
    const last = Math.max(r.started_at + (r.last_seg || 0), ...audioAt);
    if (Date.now() - last < quiet) continue;
    console.log(`[clearnote] ${r.id}: no activity for 2 hours; ending it`);
    finishMeeting(r.id, { endedAt: Math.max(last, r.started_at + 1000) });
  }
}

registerAudioRoutes(app, { requireToken, wrap });
onAudioDone((id) => {
  const m = db.prepare(`SELECT status, merged_json FROM meetings WHERE id = ?`).get(id);
  const hasCaptions = db.prepare(`SELECT 1 FROM segments WHERE meeting_id = ? LIMIT 1`).get(id);
  try {
    people.syncMeetingPeople(id); // speakers named from the audio count as having spoken
  } catch (err) {
    console.warn(`[clearnote] people sync failed: ${err.message}`);
  }
  if (m && m.merged_json && !hasCaptions && m.status !== "ready") summarize(id).catch(() => {});
  // The audio transcript arrived after the summary: check it against the glossary too.
  else glossary.glossaryPass(id).finally(() => scheduleSave(id, 1000));
});

// An edit in the dashboard (a transcript line, a title, an action item) updates
// the saved notes a few seconds later.
app.use((req, res, next) => {
  if (!["PATCH", "POST", "DELETE"].includes(req.method)) return next();
  const m = req.path.match(/^\/api\/(meetings|segments|action-items)\/([^/]+)/);
  if (!m || req.path.endsWith("/save") || req.path.endsWith("/retranscribe")) return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    let meetingId = m[2];
    if (m[1] === "segments") meetingId = db.prepare(`SELECT meeting_id FROM segments WHERE id = ?`).get(m[2])?.meeting_id;
    if (m[1] === "action-items") meetingId = db.prepare(`SELECT meeting_id FROM action_items WHERE id = ?`).get(m[2])?.meeting_id;
    if (meetingId && db.prepare(`SELECT 1 FROM meetings WHERE id = ?`).get(meetingId)) {
      try {
        people.syncMeetingPeople(meetingId);
      } catch (err) {
        console.warn(`[clearnote] people sync failed: ${err.message}`);
      }
      scheduleSave(meetingId);
    }
  });
  next();
});

app.post(
  "/api/meetings/:id/summary/version",
  wrap(async (req, res) => {
    // Use one of the meeting's earlier summaries again.
    const m = db.prepare(`SELECT summary_versions_json FROM meetings WHERE id = ?`).get(req.params.id);
    const list = m?.summary_versions_json ? JSON.parse(m.summary_versions_json) : [];
    const v = list[Number(req.body?.index)];
    if (!v) return res.status(404).json({ error: "no such version" });
    db.prepare(`UPDATE meetings SET summary_json = ? WHERE id = ?`).run(JSON.stringify(v.summary), req.params.id);
    scheduleSave(req.params.id, 1000);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/meetings/:id/save",
  wrap(async (req, res) => {
    // {notes, audio}: what you asked to save, whatever Settings and the rule say.
    const asked = req.body?.notes || req.body?.audio ? { notes: !!req.body.notes, audio: !!req.body.audio } : null;
    await saveMeeting(req.params.id, asked);
    res.json(exportStatus(req.params.id));
  }),
);

// ------------------------------------------------------------------ settings

// Settings change keys and where data goes, so only the dashboard itself and
// the extension may call these. Any other website gets a 403, even though the
// rest of the API allows cross-origin calls from the meeting pages.
function ownOrigin(req, res, next) {
  const origin = req.get("origin");
  const host = req.get("host");
  if (!origin || origin === `http://${host}` || origin.startsWith("chrome-extension://")) return next();
  res.status(403).json({ error: "settings can only be changed from the ClearNote dashboard or extension" });
}

app.get("/api/settings", ownOrigin, (_req, res) =>
  res.json({ ...config.publicView(), ai: { configured: aiConfigured(), order: providerOrder() } }),
);

app.patch(
  "/api/settings",
  ownOrigin,
  wrap((req, res) => {
    const before = config.get("calendarIds");
    const body = { ...(req.body || {}) };
    // A new address starts from now: past meetings go only when asked.
    // Captures are only ever sent signed: an address needs a secret.
    const url = "webhookUrl" in body ? body.webhookUrl : config.get("webhookUrl");
    const secretSet = "webhookSecret" in body ? !!body.webhookSecret : !!config.get("webhookSecret");
    if (url && !secretSet) {
      return res.status(400).json({ error: "Add a signing secret for the address (Generate makes one), then save." });
    }
    if ("webhookUrl" in body && body.webhookUrl !== config.get("webhookUrl")) {
      body.webhookSince = Date.now();
      resetDeliveries();
    }
    if ("rules" in body) body.rules = body.rules ? rules.normaliseRules(body.rules) : "";
    config.update(body);
    if (config.get("calendarIds") !== before && google.connectionStatus().connected) {
      google.syncEvents().catch((err) => console.warn(`[clearnote] calendar sync failed: ${err.message}`));
    }
    res.json({ ...config.publicView(), ai: { configured: aiConfigured(), order: providerOrder() } });
  }),
);

// What the extension needs: your name and the capture options.
// Folder browser for the "save audio to this computer" setting.
app.get(
  "/api/folders",
  ownOrigin,
  wrap((req, res) => {
    try {
      res.json(listDirs(req.query.path));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }),
);
app.post(
  "/api/folders",
  ownOrigin,
  wrap((req, res) => {
    try {
      res.json(makeDir(req.body?.parent, req.body?.name));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }),
);

// Live examples for the name templates on the Settings page, using your most
// recent meeting (or a sample when there is none).
app.post(
  "/api/names/preview",
  ownOrigin,
  wrap((req, res) => {
    const b = req.body || {};
    const latestOf = (calls) =>
      db
        .prepare(`SELECT id FROM meetings WHERE platform ${calls ? "" : "NOT "}IN ('google_meet', 'zoom', 'teams') ORDER BY started_at DESC LIMIT 1`)
        .get();
    const sample = {
      call: { title: "Pricing sync", started_at: Date.now(), platform: "google_meet", platform_label: "Google Meet", spoke: [{ name: "Ana Silva" }, { name: "Ben Ito" }] },
      other: { title: "How transformers work", started_at: Date.now(), platform: "youtube", platform_label: "YouTube", spoke: [] },
    };
    const example = (kind, docKey, audioKey) => {
      const row = latestOf(kind === "call");
      const m = row ? getMeeting(row.id) : sample[kind];
      const audio = Object.fromEntries(
        Object.keys(PART_KEYS).map((k) => [k, `${fillName(b[audioKey] ?? config.get(audioKey), m, { part: b[PART_KEYS[k]] ?? config.get(PART_KEYS[k]) })}.mp3`]),
      );
      return { notes: fillName(b[docKey] ?? config.get(docKey), m), audio, from: row ? m.title : "a sample" };
    };
    res.json({ call: example("call", "notesDocName", "audioFileName"), other: example("other", "notesDocNameOther", "audioFileNameOther") });
  }),
);

// Meetings: recurring calls, grouped, with their history.
app.get(
  "/api/series",
  wrap((req, res) => {
    series.groupRound();
    res.json(series.listSeries());
  }),
);
app.get(
  "/api/series/:id",
  wrap((req, res) => {
    series.groupRound();
    const s = series.getSeries(Number(req.params.id));
    if (!s) return res.status(404).json({ error: "No such meeting." });
    res.json({ ...s, aiConfigured: aiConfigured() });
  }),
);
// Who speaks how much across the meeting's captures. Reads every transcript, so the page asks for it after it has drawn.
app.get(
  "/api/series/:id/speaking",
  wrap((req, res) => {
    const d = series.seriesSpeaking(Number(req.params.id));
    if (!d) return res.status(404).json({ error: "No such meeting." });
    res.json(d);
  }),
);
// Write (or rewrite) the summary across this meeting's captures. Uses AI credits, so only when asked.
app.post(
  "/api/series/:id/summary",
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!aiConfigured()) return res.status(400).json({ error: "Add an AI key in Settings › AI summaries to write a summary." });
    const ctx = series.seriesContext(id, "");
    if (!ctx) return res.status(404).json({ error: "No such meeting." });
    const withNotes = ctx.captures.length - (ctx.text.match(/\(no summary\)/g) || []).length;
    if (!withNotes) return res.status(400).json({ error: "None of these captures has a summary yet, so there is nothing to write from." });
    const { usage, ...out } = await summarizeSeries(ctx.text);
    // Capture numbers shift as new captures arrive, so keep what each one pointed at.
    const at = (n) => (n && ctx.captures[n - 1] ? { id: ctx.captures[n - 1].id, started_at: ctx.captures[n - 1].started_at } : null);
    series.saveSeriesSummary(id, {
      overview: out.overview,
      themes: out.themes,
      decisions: out.decisions.map((d) => ({ text: d.text, from: at(d.capture) })),
      open_items: out.open_items.map((d) => ({ text: d.text, owner: d.owner, from: at(d.capture) })),
      recent: out.recent,
      captures: ctx.captures.length,
      through: ctx.captures[0]?.started_at || 0,
    });
    res.json({ ...series.getSeries(id), aiConfigured: true });
  }),
);
app.patch(
  "/api/series/:id",
  wrap((req, res) => {
    const id = Number(req.params.id);
    if (!series.getSeries(id)) return res.status(404).json({ error: "That meeting no longer exists." });
    if ("name" in (req.body || {})) series.renameSeries(id, req.body.name);
    if ("summaryStyle" in (req.body || {})) series.setSeriesStyle(id, req.body.summaryStyle);
    res.json(series.getSeries(id));
  }),
);
app.post(
  "/api/series/:id/merge",
  wrap((req, res) => {
    series.mergeSeries(Number(req.params.id), Number(req.body?.into));
    res.json(series.getSeries(Number(req.body?.into)));
  }),
);
// Move one capture into a meeting, out of every meeting, or into a new one.
app.post(
  "/api/meetings/:id/series",
  wrap((req, res) => {
    const to = req.body?.seriesId;
    if (to === "new") return res.json({ seriesId: series.createSeriesFrom(req.params.id) });
    series.placeCapture(req.params.id, to == null ? null : Number(to));
    res.json({ seriesId: to == null ? null : Number(to) });
  }),
);
// A question about one meeting, answered from its own captures only.
app.post(
  "/api/series/:id/ask",
  wrap(async (req, res) => {
    const question = String(req.body?.question || "").trim();
    if (!question) return res.status(400).json({ error: "Ask a question." });
    if (!aiConfigured()) return res.status(400).json({ error: "Add an AI key in Settings › AI summaries to ask questions." });
    const ctx = series.seriesContext(Number(req.params.id), question);
    if (!ctx) return res.status(404).json({ error: "No such meeting." });
    const answer = await askSeries(ctx.text, question, req.body?.history || []);
    res.json({ ...answer, captures: ctx.captures.map((c, i) => ({ n: i + 1, id: c.id, started_at: c.started_at })), excerpts: ctx.excerpts });
  }),
);

// People you've met with.
app.get(
  "/api/people",
  wrap((req, res) => res.json(people.listPeople({ q: req.query.q, sort: req.query.sort, includeHidden: req.query.hidden === "1" }))),
);
// Pairs that look like one person, for the People page to offer.
app.get(
  "/api/people/duplicates",
  wrap((_req, res) => res.json(people.duplicateSuggestions())),
);
app.post(
  "/api/people/merge",
  wrap((req, res) => {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean);
    const into = Number(req.body?.into);
    if (ids.length < 2 || !ids.includes(into)) return res.status(400).json({ error: "pick at least two people and one of them to keep" });
    res.json({ merged: people.mergeByHand(ids, into), into: people.getPerson(into) });
  }),
);
app.post(
  "/api/people/distinct",
  wrap((req, res) => {
    people.markDistinct(Number(req.body?.a), Number(req.body?.b));
    res.json({ ok: true });
  }),
);
app.get(
  "/api/people/:id",
  wrap((req, res) => {
    const p = people.getPerson(Number(req.params.id));
    if (!p) return res.status(404).json({ error: "unknown person" });
    res.json({ ...p, dynamics: personDynamics(p, p.meetings.map((m) => m.id)) });
  }),
);
app.post(
  "/api/people",
  ownOrigin,
  wrap((req, res) => res.json(people.addPerson(req.body || {}))),
);
app.patch(
  "/api/people/:id",
  wrap((req, res) => {
    people.updatePerson(Number(req.params.id), req.body || {});
    res.json(people.getPerson(Number(req.params.id)));
  }),
);
app.post(
  "/api/people/:id/me",
  wrap((req, res) => res.json({ ok: people.markAsMe(Number(req.params.id)) })),
);
app.post(
  "/api/people/:id/merge",
  wrap((req, res) => {
    people.mergeByHand([Number(req.params.id)], Number(req.body?.into));
    res.json(people.getPerson(Number(req.body?.into)));
  }),
);

// The extension reports recording events and failures here, so they show in
// ~/Library/Logs/clearnote.log next to everything else.
app.post(
  "/api/log",
  requireToken,
  wrap((req, res) => {
    const { level = "info", message = "" } = req.body || {};
    const line = `[extension] ${String(message).slice(0, 500)}`;
    if (level === "error") console.error(line);
    else console.log(line);
    res.json({ ok: true });
  }),
);

// Rules: what to do on a page. The extension asks before it shows anything.
app.post(
  "/api/rules/evaluate",
  ownOrigin,
  wrap(async (req, res) => res.json(await evaluateFresh(req.body || {}))),
);
app.get("/api/rules", ownOrigin, (_req, res) =>
  res.json({ rules: rules.getRules(), defaults: rules.DEFAULT_RULES, sites: rules.SITES, hosts: rules.HOSTS }),
);

// Spending log for the Settings › Usage tab.
app.get(
  "/api/ai/models",
  ownOrigin,
  wrap(async (req, res) => {
    try {
      res.json(await listModels(req.query.provider === "openrouter" ? "openrouter" : "anthropic"));
    } catch (err) {
      res.json({ error: err.message, models: [] });
    }
  }),
);
app.get("/api/usage", ownOrigin, (_req, res) => res.json(usageReport()));

app.get("/api/extension-settings", ownOrigin, (_req, res) => res.json(config.extensionView()));

app.post(
  "/api/ai/test",
  ownOrigin,
  wrap(async (req, res) => {
    try {
      res.json(await testProvider(req.body?.provider === "openrouter" ? "openrouter" : "anthropic"));
    } catch (err) {
      res.json({ ok: false, error: err.message });
    }
  }),
);

// ------------------------------------------------------------- calendar

/**
 * Attach a captured meeting to the calendar event it belongs to. Refreshes the
 * calendar first, because an impromptu call may have been put on the calendar
 * only moments ago.
 */
async function matchToCalendar(meetingId) {
  // Refresh first when we can — an impromptu call may have been put on the
  // calendar moments ago. Matching itself only needs stored events, so a
  // revoked token degrades to matching against what was last synced.
  if (google.connectionStatus().connected) {
    try {
      await google.syncEvents({ daysBack: 1, daysForward: 1 });
    } catch (err) {
      console.warn(`[clearnote] calendar sync failed, matching on cached events: ${err.message}`);
    }
  }

  const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(meetingId);
  if (!meeting) return null;

  const events = candidateEvents(meeting);
  if (!events.length) return null;

  const match = pickMatch(meeting, events);
  if (!match || !match.event) {
    if (match?.confidence === "ambiguous") {
      console.log(`[clearnote] "${meeting.title}" overlaps several events — left for you to pick`);
    }
    return null;
  }

  linkMeetingToEvent(meetingId, match.event.id, {
    confidence: match.confidence,
    matchedBy: match.matchedBy,
    title: shouldAdoptTitle(meeting, match.event) ? match.event.title : null,
  });
  console.log(
    `[clearnote] matched "${meeting.title}" to "${match.event.title}" (${match.matchedBy}, ${match.confidence})`,
  );
  return match;
}

app.get("/api/google/status", wrap((_req, res) => res.json(google.connectionStatus())));

// Google Contacts: names, companies and roles for the People list.
app.get("/api/contacts", wrap((_req, res) => res.json(contactsStatus())));
app.post(
  "/api/contacts/sync",
  wrap(async (_req, res) => {
    const r = await contactsRound();
    res.json({ ...r, ...contactsStatus() });
  }),
);

// Google Meet's own notes (Gemini): what's linked, and a look for more.
app.get("/api/gemini", wrap((_req, res) => res.json(geminiStatus())));
app.post(
  "/api/gemini/scan",
  wrap(async (req, res) => {
    const r = await geminiRound({ full: !!req.body?.full });
    res.json({ ...r, ...geminiStatus() });
  }),
);
onGeminiLinked((id) => {
  try {
    people.learnSelfNames(geminiFor(id)?.attendees);
    people.syncMeetingPeople(id);
  } catch (err) {
    console.warn(`[clearnote] people sync failed: ${err.message}`);
  }
});

app.get(
  "/api/google/calendars",
  ownOrigin,
  wrap(async (_req, res) => {
    const selected = google.selectedCalendars();
    if (!google.connectionStatus().calendarList) return res.json({ needsReconnect: true, selected, calendars: [] });
    res.json({ needsReconnect: false, selected, calendars: await google.listCalendars() });
  }),
);

// Short-lived OAuth state values, so the callback cannot be driven by another site.
const oauthStates = new Set();

app.get(
  "/api/google/connect",
  wrap((req, res) => {
    if (!google.googleConfigured()) {
      return res
        .status(400)
        .send("Add your Google client ID and secret in Settings first.");
    }
    // Guards the callback against being driven by another site.
    const state = randomUUID();
    oauthStates.add(state);
    setTimeout(() => oauthStates.delete(state), 10 * 60 * 1000);
    // ?driveRead=1: also ask to read Drive, for Google Meet's Gemini notes.
    // ?contacts=1: also ask to read Google Contacts, to tidy People.
    res.redirect(google.authUrl(state, { driveRead: req.query.driveRead === "1", contacts: req.query.contacts === "1" }));
  }),
);

app.get(
  "/api/google/callback",
  wrap(async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.redirect(`/#/settings?google=${encodeURIComponent(error)}`);
    if (!state || !oauthStates.delete(String(state))) {
      return res.status(400).send("Stale or unknown OAuth state — start again from Settings.");
    }
    try {
      await google.exchangeCode(String(code));
      await google.syncEvents();
      res.redirect("/#/settings?google=connected");
    } catch (err) {
      console.error("[clearnote] google connect failed:", err);
      res.redirect(`/#/settings?google=${encodeURIComponent(err.message)}`);
    }
  }),
);

app.post(
  "/api/google/sync",
  wrap(async (_req, res) => res.json(await google.syncEvents())),
);

app.post(
  "/api/google/disconnect",
  wrap((_req, res) => {
    google.disconnect();
    res.json(google.connectionStatus());
  }),
);

app.get("/api/calendar/upcoming", wrap((_req, res) => res.json(upcomingEvents(12))));

// Before a call: last time, what is still open, who is coming. Made from saved data, no AI call.
// The calendar is read again when the list is asked for and the last read is
// over ten minutes old, so a call cancelled since then drops off. The list
// doesn't wait more than three seconds for it.
let briefsSyncAt = 0;
app.get(
  "/api/briefs",
  wrap(async (req, res) => {
    if (google.connectionStatus().connected && Date.now() - briefsSyncAt > 10 * 60_000 && !process.env.NODE_TEST_CONTEXT) {
      briefsSyncAt = Date.now();
      await Promise.race([google.syncEvents().catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
    }
    res.json(upcomingBriefs({ days: Math.min(Number(req.query.days) || 7, 31), includeHidden: req.query.hidden === "1" }));
  }),
);
app.post("/api/briefs/hide", ownOrigin, wrap((req, res) => res.json(hideBrief(req.body || {}))));
app.post("/api/briefs/unhide", ownOrigin, wrap((_req, res) => res.json(unhideBriefs())));
app.get(
  "/api/briefs/:eventId",
  wrap((req, res) => {
    const b = briefFor(req.params.eventId);
    if (!b) return res.status(404).json({ error: "No such calendar event. It may have been cancelled or moved." });
    res.json(b);
  }),
);

/** The events this meeting could belong to, best first, for the picker. */
app.get(
  "/api/meetings/:id/match-candidates",
  wrap((req, res) => {
    const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(req.params.id);
    if (!meeting) return res.status(404).json({ error: "unknown meeting" });
    const events = candidateEvents(meeting, 4 * 60 * 60 * 1000);
    const best = pickMatch(meeting, events);
    res.json({
      current: meeting.calendar_event_id,
      suggestion: best?.event?.id ?? null,
      confidence: best?.confidence ?? null,
      events,
    });
  }),
);

/** Correct a match by hand, or clear it with eventId: null. */
app.post(
  "/api/meetings/:id/match",
  wrap(async (req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    const { eventId = null, adoptTitle = true } = req.body || {};

    if (eventId === null) {
      linkMeetingToEvent(id, null, { confidence: null, matchedBy: null });
      return res.json(getMeeting(id));
    }
    const event = getEvent(eventId);
    if (!event) return res.status(404).json({ error: "unknown calendar event" });

    linkMeetingToEvent(id, eventId, {
      confidence: "confirmed",
      matchedBy: "manual",
      title: adoptTitle ? event.title : null,
    });
    res.json(getMeeting(id));
  }),
);

// ------------------------------------------------------------------ AI

// Every path through a summary ends with the meeting saved wherever Settings
// says (Drive notes, audio files), so the saved copy always matches.
/**
 * Decide the rule for a call. If the call isn't on the calendar ClearNote
 * knows, refresh the calendar once (it may have been booked minutes ago) and
 * decide again, so a call you host isn't treated as someone else's.
 */
let lastFreshSync = 0;
async function evaluateFresh(args) {
  const first = rules.evaluate(args);
  if (first.host !== "unknown" || !google.connectionStatus().connected || Date.now() - lastFreshSync < 60_000) return first;
  lastFreshSync = Date.now();
  try {
    await Promise.race([google.syncEvents(), new Promise((_, no) => setTimeout(() => no(new Error("timeout")), 5000))]);
  } catch {
    return first;
  }
  return rules.evaluate(args);
}

async function summarize(meetingId, template) {
  try {
    rules.recheck(meetingId);
    fixMeetingNames(meetingId); // "Liam" -> "Lliam", from the call's invitees
    await nameVoicesFirst(meetingId);
    // Your glossary's spellings, checked into the transcript before the summary reads it.
    await glossary.glossaryPass(meetingId);
    await summarizeOnly(meetingId, template);
  } finally {
    try {
      people.syncMeetingPeople(meetingId);
    } catch (err) {
      console.warn(`[clearnote] people sync failed: ${err.message}`);
    }
    scheduleSave(meetingId, 1000);
  }
}

// Who was on the call, for the summary: the speakers in the transcript, how
// much each said, who organised it, and which invitees weren't there.
function whoWasThere(meetingId, segments, event) {
  const words = new Map();
  for (const s of segments) {
    if (!s.speaker || /^(unknown|speaker\b)/i.test(s.speaker)) continue;
    words.set(s.speaker, (words.get(s.speaker) || 0) + String(s.text || "").split(/\s+/).length);
  }
  const total = [...words.values()].reduce((a, b) => a + b, 0);
  if (!total) return {};
  const first = (n) => String(n || "").trim().split(/\s+/)[0].toLowerCase();
  const attendees = event?.attendees || [];
  const matches = (a, name) => a.name && (a.name.toLowerCase() === name.toLowerCase() || first(a.name) === first(name));
  const present = [...words]
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => ({
      name,
      share: Math.round((100 * n) / total),
      organizer: attendees.some((a) => a.organizer && (matches(a, name) || (people.isSelf(a.name, a.email) && people.isSelf(name)))),
      self: people.isSelf(name) || name === config.get("displayName"),
    }));
  let attended = null;
  try {
    attended = JSON.parse(db.prepare(`SELECT attended_json a FROM meetings WHERE id = ?`).get(meetingId)?.a || "null");
  } catch {
    attended = null;
  }
  const here = (a) => people.isSelf(a.name, a.email) || present.some((p) => matches(a, p.name)) || (attended || []).some((x) => x.toLowerCase() === (a.email || "").toLowerCase());
  const absent = attendees.filter((a) => a.response !== "declined" && !here(a)).map((a) => a.name || a.email);
  return { present, absent };
}

// What a summary was written on: the speaker names and the calendar event.
// When either changes afterwards, the summary is out of date.
function summaryBasis(meetingId) {
  const m = db.prepare(`SELECT calendar_event_id e FROM meetings WHERE id = ?`).get(meetingId);
  const names = [...new Set(chosenTranscript(meetingId).lines.map((l) => l.speaker).filter(Boolean))].sort();
  return JSON.stringify({ speakers: names, event: m?.e || null });
}
function summaryStale(meeting) {
  const m = db.prepare(`SELECT id, summary_basis, summary_json FROM meetings WHERE id = ?`).get(meeting.id);
  if (!m?.summary_basis || !m.summary_json) return null;
  try {
    const was = JSON.parse(m.summary_basis);
    const now = JSON.parse(summaryBasis(m.id));
    if (was.speakers.join("|") !== now.speakers.join("|")) return "The speakers were named or changed after this summary was written, so it may credit the wrong people.";
    if (was.event !== now.event) return "This capture was linked to a calendar event after this summary was written, so it didn't know who was invited.";
  } catch {
    /* unreadable: say nothing */
  }
  return null;
}

// A summary is about to be written: name any voices that are still
// "Speaker N" first, so the summary can say who said and owns what.
async function nameVoicesFirst(meetingId) {
  try {
    const m = db.prepare(`SELECT merged_json FROM meetings WHERE id = ?`).get(meetingId);
    const labels = m?.merged_json ? voiceLabels(JSON.parse(m.merged_json)) : [];
    if (labels.length < 2 || !invitedOthers(meetingId).length || !aiConfigured()) return;
    const r = await nameSpeakers(meetingId);
    if (r.named.length) console.log(`[clearnote] named ${r.named.map((n) => `${n.label} = ${n.name}`).join(", ")} for ${meetingId}`);
  } catch (err) {
    console.warn(`[clearnote] naming speakers failed for ${meetingId}: ${err.message}`);
  }
}

// Meetings where you asked for a summary by hand, overriding a rule.
const forceSummary = new Set();
// ...and, when you named one, which transcript to write it from.
const summaryFrom = new Map();

{
  const cols = db.prepare(`PRAGMA table_info(meetings)`).all().map((c) => c.name);
  if (!cols.includes("notes_fallback_at")) db.exec(`ALTER TABLE meetings ADD COLUMN notes_fallback_at INTEGER`);
}

/**
 * "Use Google Meet's notes": Google usually writes them within minutes of the
 * call. Where they haven't turned up after the wait, ClearNote writes its own
 * summary and notes Doc, once, so a call never ends up with nothing. Only on
 * the computer that captured the call, and only when Drive can be read (or
 * there'd be no telling whether Google's notes exist).
 */
async function notesFallbackRound(now = Date.now()) {
  if (!geminiStatus().canRead || !config.get("geminiNotes")) return [];
  const due = db
    .prepare(
      `SELECT * FROM meetings
        WHERE ended_at IS NOT NULL AND ended_at BETWEEN ? AND ? AND sync_device IS NULL
          AND gemini_doc_id IS NULL AND notes_fallback_at IS NULL
          AND status NOT IN ('live', 'processing') AND meeting_key NOT LIKE 'gemini-%'
          AND COALESCE(audio_status, '') NOT IN ('recording', 'transcribing', 'waiting')`,
    )
    .all(now - 48 * 3600_000, now - rules.GOOGLE_NOTES_WAIT_MS)
    .filter((m) => rules.meetingRule(m)?.actions?.notes === "google");
  if (!due.length) return [];
  await geminiRound().catch(() => {}); // one more look before paying for anything
  const done = [];
  for (const m of due) {
    const fresh = db.prepare(`SELECT gemini_doc_id, summary_json, merged_json FROM meetings WHERE id = ?`).get(m.id);
    if (!fresh || fresh.gemini_doc_id) continue;
    db.prepare(`UPDATE meetings SET notes_fallback_at = ? WHERE id = ?`).run(now, m.id);
    const has = fresh.summary_json && (JSON.parse(fresh.summary_json).tldr || JSON.parse(fresh.summary_json).headline);
    const words = fresh.merged_json || db.prepare(`SELECT 1 FROM segments WHERE meeting_id = ? LIMIT 1`).get(m.id);
    if (has || !words) continue; // already summarised by hand, or nothing to summarise
    console.log(`[clearnote] no notes from Google Meet for "${m.title}" after ${Math.round(rules.GOOGLE_NOTES_WAIT_MS / 60000)} min: writing ClearNote's own`);
    forceSummary.add(m.id);
    await summarize(m.id);
    await saveMeeting(m.id, { notes: true }).catch((err) => console.warn(`[clearnote] notes not saved: ${err.message}`));
    done.push(m.id);
  }
  return done;
}

/** Open next steps from this capture's earlier calls. A capture joins its meeting lazily, so group first. */
function earlierSteps(meetingId) {
  try {
    series.groupRound();
    return series.earlierOpenSteps(meetingId);
  } catch (err) {
    console.warn(`[clearnote] earlier next steps not read: ${err.message}`);
    return [];
  }
}

async function summarizeOnly(meetingId, template) {
  const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(meetingId);
  if (!meeting) return;
  const decision = rules.meetingRule(meeting);
  if (decision && decision.actions?.summary === false && !template && !forceSummary.has(meetingId)) {
    markUnsummarized(
      meetingId,
      decision.actions.notes === "google"
        ? `No summary yet: “${decision.rule?.name || "this rule"}” uses Google Meet's own notes. If they haven't arrived ${Math.round(rules.GOOGLE_NOTES_WAIT_MS / 60000)} minutes after the call, ClearNote writes its own. Use Write summary to make one now.`
        : `No summary: notes are off for “${decision.rule?.name || "this kind of meeting"}” (Settings › Rules). Use Write summary to make one anyway.`,
    );
    return;
  }
  forceSummary.delete(meetingId);
  // The transcript in use for this capture, or the one you named just now.
  const picked = chosenTranscript(meetingId, summaryFrom.get(meetingId));
  summaryFrom.delete(meetingId);
  const segments = picked.lines.map((l, i) => ({ id: i, seq: i, speaker: l.speaker, text: l.text, start_ms: l.startMs, end_ms: l.endMs }));
  if (!segments.length) {
    const hasAudio = db.prepare(`SELECT 1 FROM audio_tracks WHERE meeting_id = ? AND bytes > 0`).get(meetingId);
    if (hasAudio) {
      markUnsummarized(meetingId, "Waiting for the audio transcript; the summary follows.");
      return;
    }
    markFailed(meetingId, "no captions were captured — were captions on in the call?");
    return;
  }
  if (!aiConfigured()) {
    markUnsummarized(
      meetingId,
      "No summary: add an AI key in Settings and use Generate summary. The transcript is saved in full.",
    );
    return;
  }

  db.prepare(`UPDATE meetings SET status = 'processing' WHERE id = ?`).run(meetingId);
  // Hand the model the calendar event too: the agenda and the real invitee
  // names make for better owners than a caption spelling.
  const event = meeting.calendar_event_id ? getEvent(meeting.calendar_event_id) : null;
  const context = {
    event,
    attendees: event?.attendees || [],
    profiles: people.profilesForMeeting(meetingId),
    ...whoWasThere(meetingId, segments, event),
    // The same meeting's open next steps: this call may say what became of them.
    earlier: earlierSteps(meetingId),
    // What you typed or marked during the call: it steers what the summary covers.
    notes: notesOf(meetingId),
    // The spellings and meanings from your glossary that bear on this transcript.
    glossary: glossary.glossaryForSummary(meetingId, picked.lines),
  };
  try {
    // Instructions given with this request, else the ones set on its recurring meeting.
    const analysis = await analyzeMeeting(meeting, segments, template || series.styleFor(meetingId), context);
    // Recorded with the summary: which transcript it was written from.
    saveAnalysis(meetingId, { ...analysis, source: { audio: "enhanced", captions: "captions", google: "google" }[picked.source] || "captions" });
    db.prepare(`UPDATE meetings SET summary_basis = ? WHERE id = ?`).run(summaryBasis(meetingId), meetingId);
    console.log(
      `[clearnote] summarized "${meeting.title}": ${analysis.actionItems.length} action items, ` +
        `${analysis.usage?.input_tokens ?? "?"} in / ${analysis.usage?.output_tokens ?? "?"} out`,
    );
  } catch (err) {
    console.error(`[clearnote] summary failed for ${meetingId}:`, err.message);
    markFailed(meetingId, err.message);
  }
}

app.post(
  "/api/meetings/:id/process",
  wrap(async (req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    forceSummary.add(id);
    if (req.body?.from) summaryFrom.set(id, String(req.body.from));
    await summarize(id, req.body?.template);
    res.json(getMeeting(id));
  }),
);

app.post(
  "/api/meetings/:id/ask",
  wrap(async (req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    if (!aiConfigured()) return res.status(400).json({ error: "no AI provider set: add a key in Settings" });
    const question = String(req.body?.question || "").trim();
    if (!question) return res.status(400).json({ error: "question is required" });
    const meeting = db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id);
    const event = meeting.calendar_event_id ? getEvent(meeting.calendar_event_id) : null;
    const answer = await askMeeting(meeting, getSegments(id), question, req.body?.history || [], {
      event,
      attendees: event?.attendees || [],
      profiles: people.profilesForMeeting(id),
    });
    res.json(answer);
  }),
);

// ------------------------------------------------------------------ read & edit

app.get(
  "/api/meetings",
  wrap((req, res) => {
    let rows = listMeetings({ q: req.query.q, tag: req.query.tag, limit: Number(req.query.limit) || 1000 });
    if (req.query.person) {
      const keep = people.meetingsWithPeople(String(req.query.person).split(","));
      if (keep) rows = rows.filter((m) => keep.has(m.id));
    }
    const who = people.peopleForMeetings(rows.map((m) => m.id));
    // Per-row status for the list: transcript kind, audio, summary, saved copy.
    res.json(
      rows.map((m) => {
        const a = audioFields(m.id);
        const s = exportStatus(m.id);
        // The list shows one line per capture: leave the transcripts, summary
        // versions and full summaries for the capture's own page.
        const { merged_json, summary_json, summary_versions_json, previous_summary_json, interruptions_json, ...row } = m;
        return {
          ...row,
          summary: m.summary ? { headline: m.summary.headline, tldr: m.summary.tldr } : null,
          recordType: a.recordType,
          audioStatus: a.audioStatus,
          hasAudio: a.hasAudio,
          saved: { savedAt: s.savedAt, error: s.error, notesUrl: s.notesUrl },
          people: who[m.id] || [],
        };
      }),
    );
  }),
);

app.get(
  "/api/meetings/:id",
  wrap((req, res) => {
    const m = getMeeting(req.params.id);
    if (!m) return res.status(404).json({ error: "unknown meeting" });
    res.json({
      ...m,
      ...audioFields(m.id),
      summaryStale: summaryStale(m),
      saved: exportStatus(m.id),
      aiUsage: meetingUsage(m.id),
      linked: linkedRecord(m.id),
      dynamics: meetingDynamics(m.id),
      hasCaptions: !!db.prepare(`SELECT 1 FROM segments WHERE meeting_id = ? LIMIT 1`).get(m.id),
      gemini: geminiFor(m.id),
      transcripts: transcriptState(m.id),
      series: series.seriesOf(m.id),
    });
  }),
);

// ---------------------------------------------------------------- glossary
app.get("/api/glossary", wrap((req, res) => res.json(glossary.listGlossary())));
app.post(
  "/api/glossary",
  ownOrigin,
  wrap((req, res) => {
    const { term, sounds, note, scope, scopeRef } = req.body || {};
    res.json(glossary.saveEntry({ term, sounds, note, scope, scopeRef }));
  }),
);
app.patch(
  "/api/glossary/:id",
  ownOrigin,
  wrap((req, res) => {
    const { term, sounds, note, scope, scopeRef, status } = req.body || {};
    res.json(glossary.saveEntry({ id: Number(req.params.id), term, sounds, note, scope, scopeRef, status: ["active", "suggested", "dismissed"].includes(status) ? status : undefined }));
  }),
);
app.delete(
  "/api/glossary/:id",
  ownOrigin,
  wrap((req, res) => res.json({ ok: !!glossary.removeEntry(Number(req.params.id)) })),
);
// What the glossary changed in a capture's transcripts.
app.get(
  "/api/meetings/:id/glossary",
  wrap((req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    res.json(glossary.glossaryOf(id));
  }),
);
// Read the transcripts against the glossary again, e.g. after adding entries.
app.post(
  "/api/meetings/:id/glossary/check",
  ownOrigin,
  wrap(async (req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    if (!aiConfigured()) return res.status(400).json({ error: "Add an AI key in Settings first." });
    const result = await glossary.glossaryPass(id, { force: true });
    if (result.error) return res.status(502).json({ error: result.error });
    scheduleSave(id, 1000);
    res.json({ ...result, ...glossary.glossaryOf(id) });
  }),
);
app.post(
  "/api/meetings/:id/glossary/fixes/:fixId/undo",
  ownOrigin,
  wrap((req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    if (!glossary.undoFix(id, req.params.fixId)) return res.status(404).json({ error: "That correction is no longer there." });
    scheduleSave(id, 1000);
    res.json(glossary.glossaryOf(id));
  }),
);

// A note added from the capture's page afterwards has no moment in the call.
app.post(
  "/api/meetings/:id/notes",
  ownOrigin,
  wrap((req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "Write the note first." });
    addNotes(id, [{ text, atMs: null }]);
    res.json(notesOf(id));
  }),
);
app.delete(
  "/api/meetings/:id/notes/:noteId",
  ownOrigin,
  wrap((req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    removeNote(id, req.params.noteId);
    res.json(notesOf(id));
  }),
);

// Downloaded as a file, so the browser saves it rather than showing it.
app.get(
  "/api/meetings/:id/export.txt",
  wrap((req, res) => {
    const m = getMeeting(req.params.id);
    if (!m) return res.status(404).json({ error: "unknown meeting" });
    res.set("content-type", "text/plain; charset=utf-8");
    res.set("content-disposition", `attachment; filename="${filenameFor(m)}"`);
    res.send(toText(m));
  }),
);

// The same as Markdown. ?transcript=0 leaves the transcript out: notes only.
app.get(
  "/api/meetings/:id/export.md",
  wrap((req, res) => {
    const m = getMeeting(req.params.id);
    if (!m) return res.status(404).json({ error: "unknown meeting" });
    res.set("content-type", "text/markdown; charset=utf-8");
    res.set("content-disposition", `attachment; filename="${filenameFor(m, "md")}"`);
    res.send(toMarkdown(m, { transcript: req.query.transcript !== "0" }));
  }),
);

app.delete(
  "/api/meetings/:id",
  wrap((req, res) => {
    res.json({ deleted: removeCapture(req.params.id) });
  }),
);

/** Delete a capture here; sync and the connected app are told it's gone. */
function removeCapture(id) {
  const synced = db.prepare(`SELECT sync_file_id FROM meetings WHERE id = ?`).get(id);
  const info = db.prepare(`DELETE FROM meetings WHERE id = ?`).run(id);
  if (info.changes) deleteAudio(id);
  if (info.changes && synced?.sync_file_id) markDeleted(id, synced.sync_file_id);
  if (info.changes) captureDeleted(id);
  return info.changes;
}

// Captions off: who was there, and which voice is whom.
app.get(
  "/api/meetings/:id/speakers",
  wrap((req, res) => res.json(speakerState(req.params.id))),
);
app.post(
  "/api/meetings/:id/speakers",
  wrap(async (req, res) => {
    const id = req.params.id;
    const { attended, names, ask } = req.body || {};
    if (attended !== undefined) setAttended(id, attended);
    let out = { named: [], unsure: [] };
    // Names you chose yourself are applied as they are.
    if (names && typeof names === "object")
      out.named = applyVoiceNames(id, Object.entries(names).map(([label, name]) => ({ label, name: String(name || "").trim() })), { byHand: true });
    if (ask) {
      try {
        const r = await nameSpeakers(id);
        out = { ...r, named: [...out.named, ...r.named] };
      } catch (err) {
        return res.status(502).json({ error: `Couldn't work out the speakers: ${err.message}` });
      }
    }
    if (out.named.length) scheduleSave(id, 1000);
    res.json({ ...out, state: speakerState(id) });
  }),
);

// One call captured twice: which other captures it could be merged with.
app.get(
  "/api/meetings/:id/merge-candidates",
  wrap((req, res) => res.json({ candidates: mergeCandidates(req.params.id) })),
);
app.post(
  "/api/meetings/:id/merge",
  wrap((req, res) => {
    const other = String(req.body?.other || "");
    if (!other) return res.status(400).json({ error: "Choose the capture to merge with." });
    let out;
    try {
      out = combineCaptures(req.params.id, other, { remove: removeCapture });
    } catch (err) {
      return res.status(409).json({ error: err.message });
    }
    scheduleSave(out.kept, 1000); // the notes Doc and the connected app follow
    // The removed capture's own notes Doc would be a second Doc for one call.
    if (out.spareDoc) drive.binFile(out.spareDoc).catch((err) => console.warn(`[clearnote] couldn't bin the spare notes Doc: ${err.message}`));
    res.json({ ...out, meeting: getMeeting(out.kept) });
  }),
);

app.patch(
  "/api/meetings/:id",
  wrap((req, res) => {
    const { title, notes, transcriptChoice } = req.body || {};
    if (transcriptChoice !== undefined) {
      // The notes Doc and anything sent on follow the transcript in use.
      setTranscriptChoice(req.params.id, transcriptChoice);
      scheduleSave(req.params.id, 1000);
    }
    if (title !== undefined) {
      db.prepare(`UPDATE meetings SET title = ?, title_is_generic = 0 WHERE id = ?`).run(
        title,
        req.params.id,
      );
    }
    if (notes !== undefined)
      db.prepare(`UPDATE meetings SET notes = ? WHERE id = ?`).run(notes, req.params.id);
    res.json(getMeeting(req.params.id));
  }),
);

// Fix a mis-transcribed line, or rename a speaker across the whole meeting.
app.patch(
  "/api/segments/:id",
  wrap((req, res) => {
    const seg = db.prepare(`SELECT * FROM segments WHERE id = ?`).get(req.params.id);
    if (!seg) return res.status(404).json({ error: "unknown segment" });
    const { text, speaker, renameAll } = req.body || {};
    if (text !== undefined) {
      db.prepare(`UPDATE segments SET text = ? WHERE id = ?`).run(text, seg.id);
      // A name or acronym you corrected by hand is worth remembering.
      try {
        glossary.learnFromEdit(seg.text, text, db.prepare(`SELECT id, title FROM meetings WHERE id = ?`).get(seg.meeting_id));
      } catch (err) {
        console.warn(`[clearnote] glossary: could not learn from that edit: ${err.message}`);
      }
    }
    if (speaker !== undefined) {
      if (renameAll) {
        db.prepare(`UPDATE segments SET speaker = ? WHERE meeting_id = ? AND speaker = ?`).run(
          speaker,
          seg.meeting_id,
          seg.speaker,
        );
        db.prepare(`UPDATE participants SET name = ? WHERE meeting_id = ? AND name = ?`).run(
          speaker,
          seg.meeting_id,
          seg.speaker,
        );
      } else {
        db.prepare(`UPDATE segments SET speaker = ? WHERE id = ?`).run(speaker, seg.id);
      }
    }
    res.json({ ok: true });
  }),
);

app.post(
  "/api/meetings/:id/action-items",
  wrap((req, res) => {
    const id = resolveMeetingId(req.params.id);
    if (!id) return res.status(404).json({ error: "unknown meeting" });
    const { text, owner = null, due = null, priority = "medium" } = req.body || {};
    if (!text) return res.status(400).json({ error: "text is required" });
    const info = db
      .prepare(
        `INSERT INTO action_items (meeting_id, text, owner, due, priority, source, created_at)
         VALUES (?, ?, ?, ?, ?, 'manual', ?)`,
      )
      .run(id, text, owner, due, priority, Date.now());
    res.json({ id: info.lastInsertRowid });
  }),
);

app.patch(
  "/api/action-items/:id",
  wrap((req, res) => {
    const { done, text, owner, due, priority } = req.body || {};
    const sets = [];
    const vals = [];
    for (const [col, v] of [
      ["done", done === undefined ? undefined : done ? 1 : 0],
      ["text", text],
      ["owner", owner],
      ["due", due],
      ["priority", priority],
    ]) {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(v);
      }
    }
    if (!sets.length) return res.status(400).json({ error: "nothing to update" });
    // Unticking a step that a later call ticked off is you overruling it: its report goes too.
    if (done === false) {
      const f = db.prepare(`SELECT followup_json FROM action_items WHERE id = ?`).get(req.params.id)?.followup_json;
      if (f && JSON.parse(f).ticked) sets.push("followup_json = NULL");
    }
    db.prepare(`UPDATE action_items SET ${sets.join(", ")} WHERE id = ?`).run(
      ...vals,
      req.params.id,
    );
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------------ sync & updates

app.get("/api/sync", ownOrigin, (_req, res) => res.json(syncState()));
app.get("/api/webhook", ownOrigin, (_req, res) => res.json(webhookStatus()));
app.post("/api/webhook/test", ownOrigin, wrap(async (_req, res) => res.json(await sendTest())));
app.post(
  "/api/webhook/send-past",
  ownOrigin,
  wrap(async (_req, res) => {
    config.update({ webhookSince: 1 });
    webhookRound().catch(() => {});
    res.json({ ok: true });
  }),
);
app.post("/api/meetings/:id/send", ownOrigin, wrap(async (req, res) => res.json(await deliver(req.params.id, { force: true }))));
app.post("/api/sync/now", ownOrigin, wrap(async (_req, res) => res.json(await syncNow())));
app.get("/api/version", wrap(async (_req, res) => res.json(await versionInfo())));
app.get("/api/update", ownOrigin, (_req, res) => res.json(updateState()));
app.post("/api/update/check", ownOrigin, wrap(async (_req, res) => res.json(await checkForUpdate())));
app.post("/api/update/apply", ownOrigin, wrap(async (_req, res) => res.json(await applyUpdate())));

app.get("/api/action-items", wrap((_req, res) => res.json(openActionItems())));
app.get("/api/tags", wrap((_req, res) => res.json(allTags())));
app.get(
  "/api/search",
  wrap((req, res) => res.json(searchSegments(String(req.query.q || ""), 80))),
);

// ------------------------------------------------------------------ dashboard

app.use("/vendor/shoelace", express.static(path.join(here, "node_modules", "@shoelace-style", "shoelace", "cdn")));
app.use(express.static(path.join(here, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(here, "public", "index.html")));

const server = app.listen(PORT, () => {
  console.log(`\n  ClearNote server  http://localhost:${PORT}`);
  console.log(`  summaries         ${aiConfigured() ? `on (${providerOrder().join(", then ")})` : "off (add a key in Settings)"}`);
  console.log(`  sync token        ${TOKEN ? "required" : "not set (local use only)"}`);
  const cal = google.connectionStatus();
  console.log(
    `  calendar          ${
      cal.connected ? `connected as ${cal.email}` : cal.configured ? "ready to connect" : "off (add Google client details in Settings)"
    }\n`,
  );
});

// Leaving an old server running is the easy mistake, and Node's default is an
// unhandled-error stack trace that buries the one useful fact.
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `\n  Port ${PORT} is already in use — another ClearNote server is probably still running.\n` +
        `  Find it:  lsof -nP -iTCP:${PORT} -sTCP:LISTEN\n` +
        `  Stop it:  kill $(lsof -t -iTCP:${PORT} -sTCP:LISTEN)\n` +
        `  Or start this one elsewhere:  PORT=8788 npm start\n`,
    );
    process.exit(1);
  }
  throw err;
});

// Any meeting left mid-flight by a crash gets picked up on the next boot.
const stale = db
  .prepare(`SELECT id FROM meetings WHERE status = 'processing' AND ended_at IS NOT NULL`)
  .all();
for (const row of stale) summarize(row.id).catch(() => {});
resumePending();
// Meetings from your other computers, and updates from GitHub. Not in tests.
setProfileSource(people.profilesForMeeting);
onMeetingReceived((id, content) => {
  try {
    people.syncMeetingPeople(id);
    people.applyProfiles(content?.profiles);
  } catch {
    /* the People list catches up on the next backfill */
  }
});
onMeetingRemoved((id) => {
  deleteAudio(id);
  captureDeleted(id);
});
if (!process.env.NODE_TEST_CONTEXT && !process.env.CLEARNOTE_NO_BACKGROUND) {
  if (google.connectionStatus().drive) drive.tidyFolders().catch((err) => console.warn(`[clearnote] Drive folder tidy-up failed: ${err.message}`));
  startSyncLoop(2 * 60 * 1000);
  startGemini();
  setInterval(() => notesFallbackRound().catch((err) => console.warn(`[clearnote] notes fallback: ${err.message}`)), 5 * 60_000);
  startContacts();
  setTimeout(endAbandoned, 20_000);
  setInterval(endAbandoned, 10 * 60_000);
  startWebhookLoop();
  startUpdateChecks({
    auto: () => config.get("autoUpdate") !== false,
    // A call being captured, summarised or transcribed: the restart waits for it.
    // One left in that state by a crash stops counting after twelve hours.
    busy: () =>
      !!db
        .prepare(`SELECT 1 FROM meetings WHERE started_at > ? AND ((status = 'live' AND ended_at IS NULL) OR status = 'processing' OR audio_status IN ('recording', 'transcribing')) LIMIT 1`)
        .get(Date.now() - 12 * 3600e3),
  });
}
// Build the People list from meetings captured before it existed.
setTimeout(() => {
  try {
    for (const r of db.prepare(`SELECT parsed_json FROM gemini_notes WHERE parsed_json IS NOT NULL`).all()) {
      people.learnSelfNames(JSON.parse(r.parsed_json).attendees);
    }
    people.syncAllPeople();
    applyStoredContacts();
  } catch (err) {
    console.warn(`[clearnote] people backfill failed: ${err.message}`);
  }
}, 500);
