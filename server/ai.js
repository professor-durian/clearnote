// The AI layer: one structured pass over a finished transcript that produces
// the summary, action items, insights and tags, plus a chat endpoint for
// questions about a meeting.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

import * as config from "./config.js";
import { learnPrice, priceOf, recordUsage } from "./usage.js";

// Two providers: Anthropic directly, or OpenRouter. Keys are pasted in the
// dashboard's Settings (or set in the environment). One is primary; if it
// fails, the other is tried when "use the other as backup" is on.

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Rebuilt when the key changes, so a pasted key works without a restart.
let _client = null;
let _clientKey = null;
function client() {
  const key = config.get("anthropicKey");
  if (!_client || key !== _clientKey) {
    // With no key in settings, the SDK falls back to its own credential lookup.
    _client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
    _clientKey = key;
  }
  return _client;
}

function hasAnthropic() {
  return !!(config.get("anthropicKey") || process.env.ANTHROPIC_AUTH_TOKEN);
}
function hasOpenRouter() {
  return !!config.get("openrouterKey");
}

/** Providers to try, in order. */
export function providerOrder() {
  const available = { anthropic: hasAnthropic(), openrouter: hasOpenRouter() };
  const primary = config.get("aiPrimary") === "openrouter" ? "openrouter" : "anthropic";
  const other = primary === "anthropic" ? "openrouter" : "anthropic";
  const order = [];
  if (available[primary]) order.push(primary);
  if (available[other] && (config.get("aiBackup") || !available[primary])) order.push(other);
  return order;
}

export function aiConfigured() {
  return providerOrder().length > 0;
}

/** The model as chosen in Settings: a model's name, or "the newest Opus". */
const savedModel = (provider) => config.get(provider === "openrouter" ? "openrouterModel" : "anthropicModel");

let newestOpusId = null; // the newest Opus last found on Anthropic's list

let opusIds = []; // every Opus on that list, newest first

/** The Opus models on Anthropic's list (see anthropicModels) that can write a summary, newest first. */
export function opusNewestFirst(models) {
  return models
    .filter((m) => /^claude-opus-/.test(m.id) && m.structured !== false)
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || b.id.localeCompare(a.id, undefined, { numeric: true }))
    .map((m) => m.id);
}

/** The newest Opus among models from Anthropic's list, or null. */
export const newestOpus = (models) => opusNewestFirst(models)[0] || null;

/** The model to send to Anthropic: the saved one, or the newest Opus on its list right now. */
async function anthropicModel() {
  const saved = savedModel("anthropic");
  if (saved !== config.NEWEST_OPUS) return saved;
  try {
    const ids = opusNewestFirst(await cachedModels("anthropic"));
    if (ids.length) [opusIds, newestOpusId] = [ids, ids[0]];
  } catch (err) {
    // The list couldn't be read just now: carry on with the one found last time.
    if (!newestOpusId) throw new Error(`couldn't read Anthropic's list of models to find the newest Opus: ${err.message}`);
  }
  if (!newestOpusId) throw new Error("Anthropic's list of models has no Opus on it");
  return newestOpusId;
}

/**
 * Send to Anthropic on the chosen model. When the choice is "the newest Opus"
 * and the newest one turns the request down outright (a new model can stop
 * accepting something the one before it took), the Opus before it is used and
 * the log says so: a new release must not stop summaries being written.
 */
async function anthropicSend(method, params) {
  const model = await anthropicModel();
  try {
    return await client().messages[method]({ model, ...params });
  } catch (err) {
    const older = savedModel("anthropic") === config.NEWEST_OPUS && [400, 404].includes(err.status) ? opusIds[opusIds.indexOf(model) + 1] : null;
    if (!older) throw err;
    console.warn(`[clearnote] ${model} turned the request down (${err.message}); using ${older} instead`);
    return client().messages[method]({ model: older, ...params });
  }
}

/** For the spending log: the model a provider was, or would have been, asked for. */
const modelFor = (provider) => {
  const saved = savedModel(provider);
  return saved === config.NEWEST_OPUS ? newestOpusId || saved : saved;
};

/**
 * Try each provider in order. Every attempt, successful or not, goes in the
 * spending log. Each provider function returns { ..., usage, model? }.
 */
async function withFallback(task, fns, meetingId = null) {
  const order = providerOrder();
  if (!order.length) throw new Error("no AI provider configured: add a key in Settings");
  let lastErr;
  for (const name of order) {
    try {
      const r = await fns[name]();
      recordUsage({ task, provider: name, model: r.model || modelFor(name), meetingId, usage: r.usage || {} });
      return r;
    } catch (err) {
      lastErr = err;
      recordUsage({ task, provider: name, model: modelFor(name), meetingId, usage: err.usage || {}, error: err.message });
      if (order.length > 1) console.warn(`[clearnote] ${task} via ${name} failed: ${err.message}`);
    }
  }
  throw lastErr;
}

async function openRouter(body) {
  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.get("openrouterKey")}`,
      "content-type": "application/json",
      "x-title": "ClearNote",
    },
    // usage.include asks OpenRouter to report what the call cost.
    body: JSON.stringify({ model: config.get("openrouterModel"), usage: { include: true }, ...body }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${json?.error?.message || res.statusText}`);
  const choice = json.choices?.[0];
  if (!choice) throw new Error("OpenRouter returned no answer");
  return { text: String(choice.message?.content || "").trim(), usage: json.usage, model: json.model };
}

// ------------------------------------------------------------------ model lists
// The Settings page offers a list rather than a typed name, so a retired or
// mistyped model is visible before it fails a summary. Cached for an hour.

const modelCache = {};

async function anthropicModels() {
  const out = [];
  for await (const m of client().models.list()) {
    out.push({
      id: m.id,
      name: m.display_name || m.id,
      createdAt: m.created_at || null,
      structured: m.capabilities?.structured_outputs?.supported !== false,
    });
  }
  // A model newer than the price table: OpenRouter lists Anthropic's models at
  // Anthropic's prices, and its list needs no key.
  if (out.some((m) => !priceOf(m.id))) {
    const theirs = await openRouterModels().catch(() => []);
    for (const m of out) {
      const t = priceOf(m.id) ? null : theirs.find((x) => x.id === openRouterIdOf(m.id));
      if (t && t.inPerM != null && t.outPerM != null) learnPrice(m.id, [t.inPerM, t.outPerM, t.cacheReadPerM ?? t.inPerM / 10, t.cacheWritePerM ?? t.inPerM * 1.25]);
    }
  }
  return out.map((m) => ({ ...m, inPerM: priceOf(m.id)?.[0] ?? null, outPerM: priceOf(m.id)?.[1] ?? null }));
}

/** OpenRouter's name for an Anthropic model: claude-opus-5-6 -> anthropic/claude-opus-5.6. */
export const openRouterIdOf = (id) => `anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;

async function openRouterModels() {
  const res = await fetch("https://openrouter.ai/api/v1/models", {
    headers: config.get("openrouterKey") ? { authorization: `Bearer ${config.get("openrouterKey")}` } : {},
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${json?.error?.message || res.statusText}`);
  return (json.data || [])
    .filter((m) => (m.supported_parameters || []).includes("structured_outputs"))
    .map((m) => ({
      id: m.id,
      name: m.name || m.id,
      // OpenRouter prices are dollars per token, as strings.
      inPerM: m.pricing?.prompt != null ? Number(m.pricing.prompt) * 1e6 : null,
      outPerM: m.pricing?.completion != null ? Number(m.pricing.completion) * 1e6 : null,
      cacheReadPerM: m.pricing?.input_cache_read != null ? Number(m.pricing.input_cache_read) * 1e6 : null,
      cacheWritePerM: m.pricing?.input_cache_write != null ? Number(m.pricing.input_cache_write) * 1e6 : null,
      structured: true,
    }))
    // Router placeholders are priced -1; ":batch" variants answer hours later.
    .filter((m) => !(m.inPerM < 0) && !m.id.endsWith(":batch"));
}

async function cachedModels(provider) {
  const key = provider === "openrouter" ? config.get("openrouterKey") : config.get("anthropicKey");
  const cached = modelCache[provider];
  if (!cached || cached.key !== key || Date.now() - cached.at > 60 * 60 * 1000) {
    if (provider === "anthropic" && !hasAnthropic()) throw new Error("Add an Anthropic key first.");
    const models = provider === "openrouter" ? await openRouterModels() : await anthropicModels();
    modelCache[provider] = { at: Date.now(), key, models };
  }
  return modelCache[provider].models;
}

/** The list with "the newest Opus" as its first choice, named for the model it means today. */
export function withNewestOpus(provider, models) {
  if (provider === "openrouter") {
    const alias = models.find((m) => m.id === config.OPENROUTER_NEWEST_OPUS);
    return alias ? [{ ...alias, name: "Newest Opus, automatically" }, ...models.filter((m) => m !== alias)] : models;
  }
  const newest = models.find((m) => m.id === newestOpus(models));
  return newest ? [{ ...newest, id: config.NEWEST_OPUS, name: `Newest Opus, automatically (now ${newest.name})` }, ...models] : models;
}

/** Models the provider offers now, plus whether the saved choice is among them. */
export async function listModels(provider) {
  const models = withNewestOpus(provider, await cachedModels(provider));
  const current = savedModel(provider);
  return { models, current, available: models.some((m) => m.id === current) };
}

/** Send a one-line test request to a provider; used by the Settings page. */
export async function testProvider(name) {
  if (name === "openrouter") {
    if (!hasOpenRouter()) throw new Error("no OpenRouter key set");
    try {
      const r = await openRouter({ max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }] });
      recordUsage({ task: "test", provider: "openrouter", model: r.model || modelFor("openrouter"), usage: r.usage || {} });
    } catch (err) {
      recordUsage({ task: "test", provider: "openrouter", model: modelFor("openrouter"), error: err.message });
      throw err;
    }
    return { ok: true, model: config.get("openrouterModel") };
  }
  if (!hasAnthropic()) throw new Error("no Anthropic key set");
  try {
    const r = await anthropicSend("create", {
      max_tokens: 64,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Reply with OK." }],
    });
    recordUsage({ task: "test", provider: "anthropic", model: r.model || modelFor("anthropic"), usage: r.usage });
  } catch (err) {
    recordUsage({ task: "test", provider: "anthropic", model: modelFor("anthropic"), error: err.message });
    throw err;
  }
  return { ok: true, model: modelFor("anthropic") };
}

// Every field is required and nullable: strict JSON schemas do not take
// optional keys, and a null reads more clearly than an invented value.
const AT = "The [mm:ss] at the start of the one transcript line that best supports it, copied from that line. Null when no single line does.";
// One line of the notes, with the transcript line it rests on.
const Point = z.object({
  text: z.string().describe("One sentence, with no timestamp in it"),
  at: z.string().nullable().describe(AT),
});

const Analysis = z.object({
  summary: z.object({
    headline: z.string().describe("One sentence a reader can scan in the meeting list"),
    tldr: z.string().describe("Two to four sentences on what happened and what it means"),
    key_points: z.array(Point).describe("The substantive points, in the order discussed"),
    decisions: z.array(Point).describe("Decisions actually made: agreed to by the people they concern. Empty if none were."),
    proposals: z.array(Point).describe("Ideas, options and suggestions raised but not agreed to. Never repeats a decision. Empty if none."),
    open_questions: z.array(Point).describe("Questions raised and left unresolved"),
    next_meeting: z.string().nullable().describe("Agreed follow-up or next session, else null"),
    sections: z
      .array(z.object({ title: z.string().describe("The section's name, as the reader's instructions give it"), points: z.array(Point) }))
      .describe("Extra sections the reader's own instructions ask for by name, in their order. Empty when they ask for none."),
  }),
  action_items: z.array(
    z.object({
      text: z.string().describe("The task, phrased as an instruction"),
      owner: z.string().nullable().describe("Speaker name who owns it, else null"),
      due: z.string().nullable().describe("Due date as stated, ISO where possible, else null"),
      priority: z.enum(["high", "medium", "low"]),
      quote: z.string().nullable().describe("The short line in the transcript it came from"),
      at: z.string().nullable().describe(AT),
    }),
  ),
  earlier_items: z
    .array(
      z.object({
        ref: z.string().describe("The earlier next step's label, e.g. E3"),
        status: z.enum(["done", "still_open", "dropped"]),
        note: z.string().nullable().describe("One short sentence on where it stands, in the speakers' words. Null if 'done' says it all."),
        at: z.string().nullable().describe(AT),
      }),
    )
    .describe("Only the earlier next steps this call speaks to. Empty when none are listed or none came up."),
  follow_up_email: z
    .object({
      subject: z.string(),
      body: z.string().describe("Plain text with line breaks. No greeting by name, no signature, nothing in brackets to fill in."),
    })
    .nullable()
    .describe("A short email the person who recorded the call could send to the others on it. Null when there is nothing to follow up."),
  insights: z.array(
    z.object({
      kind: z
        .enum([
          "objection",
          "buying_signal",
          "risk",
          "competitor",
          "pricing",
          "next_step",
          "commitment",
          "question",
          "sentiment",
        ])
        .describe("What kind of moment this was"),
      speaker: z.string().nullable(),
      quote: z.string().nullable().describe("Verbatim line from the transcript"),
      note: z.string().describe("Why it matters, in one sentence"),
    }),
  ),
  tags: z.array(z.string()).describe("Three to six lowercase topic tags, e.g. pricing, hiring, q4-roadmap"),
});

const SYSTEM = `You write meeting notes from live-caption transcripts.

The transcript comes from a meeting platform's automatic captions, so expect
misheard words, missing punctuation, and names attached to the wrong line when
people talk over each other. Read through the noise: infer what was meant, and
never quote a garbled line as if it were exact.

Rules:
- Only report what the transcript supports. No invented owners, dates or decisions.
- An action item needs a real commitment, not a passing idea. If nobody committed
  to anything, return an empty list.
- Attribute by the speaker names in the transcript. Where a name is "Unknown
  speaker", leave the owner null rather than guessing.
- When an invitee list is given, prefer those spellings for owners, and treat
  anyone on it as a plausible owner even if the captions garbled their name.
  Never invent an owner who is neither a speaker nor an invitee.
- Name people. Never write "the organiser", "the host", "Speaker 2" or "someone"
  when the name is known: the list of who was on the call says who organised it
  and who is who. Who leads, proposes and decides is read from who says it.
- People listed as not on the call did not attend. They can be talked about and
  can be given follow-ups by those present, but said and decided nothing.
- People are often called by a short form of their name ("Cam" for Cameron):
  match it to the full name on the list.
- Write plainly, in the participants' own vocabulary. No corporate filler.
- Insights are notable moments, not a second summary. Return none rather than padding.

Every point can be checked:
- Each key point, decision, proposal, open question and action item carries the
  timestamp of the transcript line that best supports it, copied exactly as it
  is written at the start of that line. Resting on several lines, give the
  clearest. If you cannot point to a line, give null: the reader will click it,
  and a wrong timestamp is worse than none.
- A decision is something the people it concerns agreed to, in the transcript.
  An idea, option or suggestion raised without that agreement is a proposal,
  however firmly it was put. In doubt, it is a proposal.

Earlier next steps:
- When next steps still open from earlier calls are listed (E1, E2, …), report in
  earlier_items only the ones this call speaks to: done (someone says it was
  done), still_open (it came up and isn't finished: say where it stands) or
  dropped (the people agree it is no longer needed). A step the call never
  mentions is left out. Silence is not evidence either way.
- An earlier step that is simply still open goes in earlier_items, not again in
  action_items. It becomes a new action item only if it was changed: a new
  owner, a new date, a different task.

The follow-up email:
- Written as the person who recorded the call, to the others on it: what was
  agreed, who does what by when, what is still to settle. A few short lines or
  a short list, in the language and vocabulary of the call, nothing that was
  not said. No greeting by name, no signature, no brackets to fill in.
- Null when there is nothing to send: no decisions and no next steps, or nobody
  else was on the call.

The recorder's own notes (when the context lists any):
- They were typed privately during the call, each at the time shown. A bare
  "marked" is a moment the recorder flagged as important without writing why.
- They show what mattered to the recorder. Read the transcript around each one
  (what a note reacts to was usually said in the minute before it) and make
  sure the summary covers it, as a key point, a decision, a proposal, an open
  question or a next step, whichever it is.
- A note is not something said on the call. Never quote one, never mention
  that notes exist, never cite one as a source, and keep its wording out of
  the follow-up email. A note that asks for something ("chase this") can make
  a next step for the recorder only when the call itself supports it.`;

const clockOf = (ms) => {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

/** "12:05", "[72:10]" or "1:12:10" as milliseconds into the call, else null. */
export function clockMs(at) {
  const m = String(at ?? "").match(/(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?!\d)/);
  if (!m) return null;
  return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
}

/**
 * The transcript line a cited time points at: the line whose own timestamp it
 * is, else the line being said at that moment. Null when it matches neither,
 * so a time the model made up is never shown as a source.
 */
export function citedLine(at, segments) {
  const ms = clockMs(at);
  if (ms == null) return null;
  const want = clockOf(ms);
  const exact = segments.find((s) => clockOf(s.start_ms) === want);
  if (exact) return exact;
  return segments.find((s) => s.start_ms <= ms && ms <= Math.max(s.end_ms ?? 0, s.start_ms) + 2000) || null;
}

/** A point as it is stored and shown: its text, then the checked [mm:ss] of its source line. */
export function cite(point, segments) {
  const text = String(point?.text ?? "").replace(/\s*\[\d{1,3}:\d{2}\]\s*$/, "").trim();
  const line = citedLine(point?.at, segments);
  return line ? `${text} [${clockOf(line.start_ms)}]` : text;
}

/** `[12:05] Ada: text` — timestamps let the dashboard jump into the transcript. */
export function renderTranscript(segments) {
  return segments.map((s) => `[${clockOf(s.start_ms)}] ${s.speaker}: ${s.text}`).join("\n");
}

export function header(meeting, segments, context = {}) {
  const mins = meeting.ended_at
    ? Math.round((meeting.ended_at - meeting.started_at) / 60000)
    : null;
  const { event, attendees = [], profiles = [], present = null, absent = [], earlier = [], notes = [], glossary = [] } = context;
  // Who was actually there, with how much each said: a summary that knows who
  // led the call doesn't have to call them "the organiser".
  const there = present?.length
    ? `On the call: ${present.map((p) => `${p.name}${p.organizer ? " (organised the meeting)" : ""}${p.self ? " (recorded this; the notes are for them)" : ""}${p.share != null ? `, spoke ${p.share}% of the words` : ""}`).join("; ")}`
    : null;
  const away = absent.length ? `${present?.length ? "Invited but not on the call" : "Invited, not heard from"}: ${absent.join(", ")}` : null;

  // Calendar context is worth a lot here: it gives the model the real agenda
  // and real names, so owners stop being guessed from a caption spelling.
  const invited = attendees.length
    ? `Invited: ${attendees
        .map((a) => `${a.name || a.email}${a.organizer ? " (organizer)" : ""}`)
        .join(", ")}`
    : null;

  // What the user has noted about the people on the call: who they are and
  // where they speak from. Background for judging owners and weight, not
  // something to repeat back in the summary.
  const known = profiles.length
    ? `About the people (the user's own notes; use as background, don't quote):\n${profiles
        .map(
          (p) =>
            `- ${p.name}${[p.role, p.company].filter(Boolean).length ? `: ${[p.role, p.company].filter(Boolean).join(", ")}` : ""}${p.notes ? `. ${String(p.notes).slice(0, 400)}` : ""}`,
        )
        .join("\n")}`
    : null;

  return [
    `Title: ${meeting.title || "Untitled meeting"}`,
    `Platform: ${meeting.platform_label || meeting.platform}`,
    `Date: ${new Date(meeting.started_at).toISOString()}`,
    mins !== null ? `Duration: ${mins} minutes` : null,
    event?.description ? `Calendar description: ${event.description.slice(0, 1500)}` : null,
    there || invited,
    away,
    known,
    earlier.length
      ? `Next steps still open from earlier calls of this same meeting, newest first:\n${earlier
          .map((e, i) => `E${i + 1} (${e.day}) ${e.owner ? `${e.owner}: ` : ""}${e.text}${e.due ? ` (due ${e.due})` : ""}${e.note ? ` [last heard: ${e.note}]` : ""}`)
          .join("\n")}`
      : null,
    glossary.length
      ? `Glossary for this call (the reader's own spellings and what the terms mean: use these spellings, and the meanings as background; say nothing a meaning adds that the call did not):\n${glossary
          .map((g) => `- ${g.term}${g.note ? `: ${g.note}` : ""}`)
          .join("\n")}`
      : null,
    notes.length
      ? `The recorder's own private notes from during the call:\n${notes
          .map((n) => `${n.atMs != null ? `[${clockOf(n.atMs)}] ` : ""}${n.text || "marked"}`)
          .join("\n")}`
      : null,
    `Transcript lines: ${segments.length}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * @param {object} meeting row from the meetings table
 * @param {object[]} segments rows from the segments table
 * @param {string=} template extra instructions for the summary shape
 */
export async function analyzeMeeting(meeting, segments, template, context = {}) {
  if (!segments.length) throw new Error("nothing to analyze: the transcript is empty");

  const system = template
    ? `${SYSTEM}\n\n# The reader's own instructions for this summary\nFollow them. Where they name sections the standard fields don't cover, return each in \`sections\` under the name they give it, cited like any other point, and leave out a section the call said nothing about. They change what the summary covers and how it is put, never the rules above on sources and on what counts as decided.\n\n${template}`
    : SYSTEM;

  const userText = `${header(meeting, segments, context)}\n\n--- transcript ---\n${renderTranscript(segments)}`;

  const { parsed, usage } = await withFallback("summary", {
    anthropic: async () => {
      const response = await anthropicSend("parse", {
        max_tokens: 16000,
        system,
        thinking: { type: "adaptive" },
        output_config: { effort: "high", format: zodOutputFormat(Analysis) },
        messages: [{ role: "user", content: userText }],
      });
      const fail = (msg) => Object.assign(new Error(msg), { usage: response.usage });
      if (response.stop_reason === "refusal") {
        throw fail(`the model declined to summarize this meeting (${response.stop_details?.category ?? "unknown"})`);
      }
      if (!response.parsed_output) throw fail("the model returned a summary that did not match the schema");
      return { parsed: response.parsed_output, usage: response.usage, model: response.model };
    },
    openrouter: async () => {
      const { text, usage, model } = await openRouter({
        max_tokens: 16000,
        messages: [
          { role: "system", content: system },
          { role: "user", content: userText },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "meeting_analysis", strict: true, schema: z.toJSONSchema(Analysis) },
        },
      });
      const json = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      return { parsed: Analysis.parse(json), usage, model };
    },
  }, meeting.id);

  return { ...shapeAnalysis(parsed, segments, context.earlier), usage };
}

/**
 * The model's answer as the rest of ClearNote uses it. Points stay plain
 * strings (so saved notes, exports and another computer on older code read
 * them unchanged), each ending in the [mm:ss] of its source line when that
 * line exists. Earlier next steps come back by their row, not their label.
 */
export function shapeAnalysis(parsed, segments, earlier = []) {
  const s = parsed.summary;
  const points = (list) => (list || []).map((p) => cite(p, segments)).filter(Boolean);
  const mail = parsed.follow_up_email;
  const seen = new Set();
  return {
    summary: {
      headline: s.headline,
      tldr: s.tldr,
      key_points: points(s.key_points),
      decisions: points(s.decisions),
      proposals: points(s.proposals),
      open_questions: points(s.open_questions),
      sections: (s.sections || [])
        .map((x) => ({ title: String(x.title || "").trim(), points: points(x.points) }))
        .filter((x) => x.title && x.points.length),
      next_meeting: s.next_meeting,
      follow_up: mail?.body?.trim() ? { subject: String(mail.subject || "").trim(), body: mail.body.trim() } : null,
    },
    actionItems: (parsed.action_items || []).map(({ at, ...a }) => ({ ...a, atMs: citedLine(at, segments)?.start_ms ?? null })),
    earlier: (parsed.earlier_items || [])
      .map((e) => {
        const item = earlier[Number(String(e.ref).replace(/\D/g, "")) - 1];
        if (!item || seen.has(item.id)) return null;
        seen.add(item.id);
        const line = citedLine(e.at, segments);
        return { id: item.id, status: e.status, note: e.note?.trim() || null, at: line ? clockOf(line.start_ms) : null };
      })
      .filter(Boolean),
    insights: parsed.insights,
    tags: parsed.tags.map((t) => t.toLowerCase().trim()).filter(Boolean),
  };
}

/**
 * Question answering over one meeting. The transcript sits behind a cache
 * breakpoint so a back-and-forth about the same meeting only pays for it once.
 */
export async function askMeeting(meeting, segments, question, history = [], context = {}) {
  const transcript = `${header(meeting, segments, context)}\n\n--- transcript ---\n${renderTranscript(segments)}`;

  return withFallback("question", {
    anthropic: () => askAnthropic(transcript, question, history),
    openrouter: async () => {
      const { text, usage, model } = await openRouter({
        max_tokens: 4000,
        messages: [
          { role: "system", content: `${ASK_SYSTEM}\n\n${transcript}` },
          ...history.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) })),
          { role: "user", content: question },
        ],
      });
      return { text, usage, model };
    },
  }, meeting.id);
}

const SERIES_SYSTEM = `You answer questions about one recurring meeting, using only the record below:
a line of facts, then each capture (numbered, newest first) with its date,
length, people and summary, then transcript lines that matched the question.

Answer what the record supports and say plainly when it does not settle the
question. Name the capture a fact comes from by its date, and add its number
like [#3] so it can be opened. For counts, dates, lengths and who attended, use
the facts and capture lines exactly. Summaries and transcripts are automatic and
contain mishearings. Be brief: a few sentences or a short list.`;

const SeriesSummary = z.object({
  overview: z.string().describe("Two or three sentences: what this meeting is for and where things stand now"),
  themes: z.array(z.string()).describe("Three to six topics that keep coming back, one line each, saying how each has moved"),
  decisions: z
    .array(z.object({ text: z.string(), capture: z.number().int().nullable().describe("Number of the capture it was made in") }))
    .describe("Decisions that still stand, newest first, at most ten"),
  open_items: z
    .array(
      z.object({
        text: z.string(),
        owner: z.string().nullable().describe("Who has it, as named in the record"),
        capture: z.number().int().nullable().describe("Number of the capture it was last raised in"),
      }),
    )
    .describe("Next steps and questions still open, most pressing first, at most twelve"),
  recent: z.string().describe("One or two sentences on what changed over the last few captures"),
});

const SERIES_SUMMARY_SYSTEM = `You write an overview of one recurring meeting from the record below: a line of
facts, then each capture (numbered, newest first) with its date, length, people,
summary and next steps.

Use only the record. Its summaries are automatic and contain mishearings, so
prefer what several captures agree on. Weigh recent captures most when saying
where things stand. An item is open when it was raised as a next step or
question, is not marked [done], and no later capture shows it finished or
dropped; leave out anything older than about three months that never came up
again. Give the capture number for each decision and open item. Spell people's
names as the record's people lists do. Write plainly and specifically: real
names, figures and dates from the record, no filler.`;

/** An overview across one recurring meeting's captures, from their summaries and next steps. */
export async function summarizeSeries(context) {
  const { parsed, usage } = await withFallback("meeting summary", {
    anthropic: async () => {
      const response = await anthropicSend("parse", {
        max_tokens: 8000,
        system: SERIES_SUMMARY_SYSTEM,
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: zodOutputFormat(SeriesSummary) },
        messages: [{ role: "user", content: context }],
      });
      const fail = (msg) => Object.assign(new Error(msg), { usage: response.usage });
      if (response.stop_reason === "refusal") throw fail("the model declined to summarize this meeting");
      if (!response.parsed_output) throw fail("the model returned a summary that did not match the schema");
      return { parsed: response.parsed_output, usage: response.usage, model: response.model };
    },
    openrouter: async () => {
      const { text, usage, model } = await openRouter({
        max_tokens: 8000,
        messages: [
          { role: "system", content: SERIES_SUMMARY_SYSTEM },
          { role: "user", content: context },
        ],
        response_format: { type: "json_schema", json_schema: { name: "meeting_overview", strict: true, schema: z.toJSONSchema(SeriesSummary) } },
      });
      return { parsed: SeriesSummary.parse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""))), usage, model };
    },
  });
  return { ...parsed, usage };
}

const WHO_SYSTEM = `You are given the transcript of a call that was recorded without captions. Some voices are labelled "Speaker 1", "Speaker 2" and so on; each label is one voice. Work out which invited person each voice is.

Evidence, strongest first: a voice introducing itself ("I'm Frank"); a voice being addressed by name just before or after it speaks ("Frank, what do you think?" followed by that voice answering); a voice speaking from a role or company that only one invitee has. A voice saying someone's name is evidence that the voice is NOT that person.

Rules:
- Use only the invited names given, spelled exactly as given. If a voice is none of them, or you cannot tell, give name null.
- "high": introduced themselves or was clearly addressed by name more than once. "medium": one clear cue, or a role that fits only one person. "low": a guess.
- Two labels can be the same person if the evidence says so.
- Never give the recorder's own name to a voice.
- evidence: one short sentence, quoting a few words from the transcript.`;

const WhoIsSpeaking = z.object({
  speakers: z.array(
    z.object({
      label: z.string().describe('The voice label, e.g. "Speaker 2"'),
      name: z.string().nullable().describe("The invited person's name exactly as given, or null"),
      confidence: z.enum(["high", "medium", "low"]),
      evidence: z.string(),
    }),
  ),
});

/** Which invited person each unnamed voice is, from what is said on the call. */
export async function whoIsSpeaking(context, meetingId = null) {
  const { parsed, usage } = await withFallback(
    "naming speakers",
    {
      anthropic: async () => {
        const response = await anthropicSend("parse", {
          max_tokens: 4000,
          system: WHO_SYSTEM,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium", format: zodOutputFormat(WhoIsSpeaking) },
          messages: [{ role: "user", content: context }],
        });
        const fail = (msg) => Object.assign(new Error(msg), { usage: response.usage });
        if (response.stop_reason === "refusal") throw fail("the model declined to name the speakers");
        if (!response.parsed_output) throw fail("the model's answer did not match the schema");
        return { parsed: response.parsed_output, usage: response.usage, model: response.model };
      },
      openrouter: async () => {
        const { text, usage, model } = await openRouter({
          max_tokens: 4000,
          messages: [
            { role: "system", content: WHO_SYSTEM },
            { role: "user", content: context },
          ],
          response_format: { type: "json_schema", json_schema: { name: "who_is_speaking", strict: true, schema: z.toJSONSchema(WhoIsSpeaking) } },
        });
        return { parsed: WhoIsSpeaking.parse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""))), usage, model };
      },
    },
    meetingId,
  );
  return { ...parsed, usage };
}

// ------------------------------------------------------------------ glossary check
// A small, cheap job: the newest Haiku does it, never the model chosen for
// summaries. No version is written here: it is read from Anthropic's list.

async function cheapAnthropicModel() {
  const ids = (await cachedModels("anthropic"))
    .filter((m) => /^claude-haiku-/.test(m.id) && m.structured !== false)
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || b.id.localeCompare(a.id, undefined, { numeric: true }))
    .map((m) => m.id);
  if (!ids.length) throw new Error("Anthropic's list of models has no Haiku on it");
  return ids[0];
}
const OPENROUTER_NEWEST_HAIKU = "~anthropic/claude-haiku-latest";

const GLOSSARY_SYSTEM = `You check one call transcript against a short glossary. The transcript came from live captions or speech recognition, which mis-hear names, places, company and product names and acronyms, Thai ones especially.

You do two separate jobs.

1. Fixes. Where a line contains a mis-hearing or mis-spelling of a glossary term, give the fix.
- Only when the context makes it clear the speaker meant that term: who is talking, the topic, the words around it. Sounding similar is not enough. Ordinary words used in their ordinary sense stay as they are, even when they resemble a term.
- "Possible mentions" listed under a term were found by spelling alone. Many are coincidences. Judge each one in its line; never fix one because it is listed.
- When you are unsure, leave it. A missed fix costs little; a wrong one puts a word in someone's mouth.
- \`old\` is the exact text as it stands in that line, as short as possible (the mis-heard words only). \`new\` is that same span with the term spelled as the glossary has it. Change nothing else: no grammar, no punctuation, no style, no expanding an acronym into its meaning.
- A term already spelled as the glossary has it needs no fix.

2. Suggestions. Words the glossary does not have yet and probably should.
- A proper noun (a person, company, place, product) or an acronym or term of art that looks mis-heard, is spelled two ways in this transcript, or is used without explanation, AND matters: it comes up at least twice or is clearly central to a point.
- Not ordinary words, not one-off garbles, not the people listed as on the call, not anything already in the glossary.
- \`term\` is your best spelling. Set \`confident\` true only when you know the real spelling (a well-known place or company, or the transcript spells it out); otherwise false, and the reader will correct it.
- \`meaning\` only when the call itself makes it plain; null otherwise. Never guess what an acronym stands for.
- At most 8, the most useful first. None is a fine answer.`;

const GlossaryReview = z.object({
  fixes: z.array(
    z.object({
      line: z.number().describe("The line's number, the N of its L<N> label"),
      old: z.string().describe("The exact mis-heard text as it stands in that line"),
      new: z.string().describe("That span with the glossary term's spelling"),
      term: z.string().describe("The glossary term, exactly as listed"),
      why: z.string().describe("A few words: what in the context shows this term was meant"),
    }),
  ),
  suggestions: z.array(
    z.object({
      term: z.string(),
      heard: z.array(z.string()).describe("How it appears in the transcript, each spelling once"),
      kind: z.enum(["person", "company", "place", "product", "acronym", "term"]),
      meaning: z.string().nullable(),
      confident: z.boolean(),
      company: z.string().nullable().describe("One of the companies listed for this call, when the term belongs to that company only; else null"),
      lines: z.array(z.number()).describe("Up to 3 line numbers where it appears"),
      why: z.string().describe("A few words on why it is worth adding"),
    }),
  ),
});

/** Check a transcript against the entries picked for it. `context` is the text built by glossary.js. */
export async function reviewTranscript(context, meetingId = null) {
  const { parsed, usage, model } = await withFallback(
    "glossary check",
    {
      anthropic: async () => {
        const response = await client().messages.parse({
          model: await cheapAnthropicModel(),
          max_tokens: 8000,
          system: GLOSSARY_SYSTEM,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium", format: zodOutputFormat(GlossaryReview) },
          messages: [{ role: "user", content: context }],
        });
        const fail = (msg) => Object.assign(new Error(msg), { usage: response.usage });
        if (response.stop_reason === "refusal") throw fail("the model declined to check this transcript");
        if (!response.parsed_output) throw fail("the model's answer did not match the schema");
        return { parsed: response.parsed_output, usage: response.usage, model: response.model };
      },
      openrouter: async () => {
        const { text, usage, model } = await openRouter({
          model: OPENROUTER_NEWEST_HAIKU,
          max_tokens: 8000,
          messages: [
            { role: "system", content: GLOSSARY_SYSTEM },
            { role: "user", content: context },
          ],
          response_format: { type: "json_schema", json_schema: { name: "glossary_review", strict: true, schema: z.toJSONSchema(GlossaryReview) } },
        });
        return { parsed: GlossaryReview.parse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""))), usage, model };
      },
    },
    meetingId,
  );
  return { ...parsed, usage, model };
}

/** A question about one recurring meeting, over its captures' summaries and matching lines. */
export async function askSeries(context, question, history = []) {
  return withFallback("question", {
    anthropic: () => askAnthropic(context, question, history, SERIES_SYSTEM),
    openrouter: async () => {
      const { text, usage, model } = await openRouter({
        max_tokens: 4000,
        messages: [
          { role: "system", content: `${SERIES_SYSTEM}\n\n${context}` },
          ...history.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) })),
          { role: "user", content: question },
        ],
      });
      return { text, usage, model };
    },
  });
}

const ASK_SYSTEM = `You answer questions about one meeting, using only its transcript.

The transcript is from automatic captions, so it contains mishearings. Answer
what the transcript supports and say plainly when it does not settle the
question. Cite the timestamp in brackets when you refer to a specific moment.
Be brief — a couple of sentences unless more is genuinely needed.`;

async function askAnthropic(transcript, question, history, system = ASK_SYSTEM) {
  const response = await anthropicSend("create", {
    max_tokens: 4000,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    system: [
      { type: "text", text: system },
      { type: "text", text: transcript, cache_control: { type: "ephemeral" } },
    ],
    messages: [...history, { role: "user", content: question }],
  });

  if (response.stop_reason === "refusal") {
    return { text: "I can't answer that one.", usage: response.usage, model: response.model };
  }
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  return { text, usage: response.usage, model: response.model };
}
