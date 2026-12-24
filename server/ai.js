// The AI layer: one structured pass over a finished transcript that produces
// the summary, action items, insights and tags, plus a chat endpoint for
// questions about a meeting.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

import * as config from "./config.js";
import { PRICES, recordUsage } from "./usage.js";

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

const modelFor = (provider) => config.get(provider === "openrouter" ? "openrouterModel" : "anthropicModel");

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
    const p = PRICES[m.id];
    out.push({
      id: m.id,
      name: m.display_name || m.id,
      inPerM: p ? p[0] : null,
      outPerM: p ? p[1] : null,
      structured: m.capabilities?.structured_outputs?.supported !== false,
    });
  }
  return out;
}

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
      structured: true,
    }))
    // Router placeholders are priced -1; ":batch" variants answer hours later.
    .filter((m) => !(m.inPerM < 0) && !m.id.endsWith(":batch"));
}

/** Models the provider offers now, plus whether the saved choice is among them. */
export async function listModels(provider) {
  const key = provider === "openrouter" ? config.get("openrouterKey") : config.get("anthropicKey");
  const cached = modelCache[provider];
  if (!cached || cached.key !== key || Date.now() - cached.at > 60 * 60 * 1000) {
    if (provider === "anthropic" && !hasAnthropic()) throw new Error("Add an Anthropic key first.");
    const models = provider === "openrouter" ? await openRouterModels() : await anthropicModels();
    modelCache[provider] = { at: Date.now(), key, models };
  }
  const models = modelCache[provider].models;
  const current = modelFor(provider);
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
    const r = await client().messages.create({
      model: config.get("anthropicModel"),
      max_tokens: 64,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Reply with OK." }],
    });
    recordUsage({ task: "test", provider: "anthropic", model: r.model || modelFor("anthropic"), usage: r.usage });
  } catch (err) {
    recordUsage({ task: "test", provider: "anthropic", model: modelFor("anthropic"), error: err.message });
    throw err;
  }
  return { ok: true, model: config.get("anthropicModel") };
}

// Every field is required and nullable: strict JSON schemas do not take
// optional keys, and a null reads more clearly than an invented value.
const Analysis = z.object({
  summary: z.object({
    headline: z.string().describe("One sentence a reader can scan in the meeting list"),
    tldr: z.string().describe("Two to four sentences on what happened and what it means"),
    key_points: z.array(z.string()).describe("The substantive points, in the order discussed"),
    decisions: z.array(z.string()).describe("Decisions actually made. Empty if none were."),
    open_questions: z.array(z.string()).describe("Questions raised and left unresolved"),
    next_meeting: z.string().nullable().describe("Agreed follow-up or next session, else null"),
  }),
  action_items: z.array(
    z.object({
      text: z.string().describe("The task, phrased as an instruction"),
      owner: z.string().nullable().describe("Speaker name who owns it, else null"),
      due: z.string().nullable().describe("Due date as stated, ISO where possible, else null"),
      priority: z.enum(["high", "medium", "low"]),
      quote: z.string().nullable().describe("The short line in the transcript it came from"),
    }),
  ),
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
- Insights are notable moments, not a second summary. Return none rather than padding.`;

/** `[12:05] Ada: text` — timestamps let the dashboard jump into the transcript. */
export function renderTranscript(segments) {
  const clock = (ms) => {
    const t = Math.max(0, Math.round(ms / 1000));
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };
  return segments.map((s) => `[${clock(s.start_ms)}] ${s.speaker}: ${s.text}`).join("\n");
}

export function header(meeting, segments, context = {}) {
  const mins = meeting.ended_at
    ? Math.round((meeting.ended_at - meeting.started_at) / 60000)
    : null;
  const { event, attendees = [], profiles = [], present = null, absent = [] } = context;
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
    ? `${SYSTEM}\n\nThe reader asked for this summary shape — follow it:\n${template}`
    : SYSTEM;

  const userText = `${header(meeting, segments, context)}\n\n--- transcript ---\n${renderTranscript(segments)}`;

  const { parsed, usage } = await withFallback("summary", {
    anthropic: async () => {
      const response = await client().messages.parse({
        model: config.get("anthropicModel"),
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

  return {
    summary: parsed.summary,
    actionItems: parsed.action_items,
    insights: parsed.insights,
    tags: parsed.tags.map((t) => t.toLowerCase().trim()).filter(Boolean),
    usage,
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
      const response = await client().messages.parse({
        model: config.get("anthropicModel"),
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
        const response = await client().messages.parse({
          model: config.get("anthropicModel"),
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
  const response = await client().messages.create({
    model: config.get("anthropicModel"),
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
