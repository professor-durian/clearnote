import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-notes-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { openMeeting, closeMeeting, getMeeting, addNotes, notesOf, removeNote } = await import("../db.js");
await import("../people.js");
const { header } = await import("../ai.js");
const { toMarkdown, toText } = await import("../export.js");
await import("../save.js"); // the table the webhook reads saved copies from
const { meetingPayload } = await import("../webhook.js");
const { handle, TOOLS } = await import("../mcp.js");

const start = Date.now() - 3600_000;
const id = openMeeting({ meetingKey: "n1", platform: "google_meet", platformLabel: "Google Meet", title: "Pricing call", url: "", startedAt: start });
closeMeeting(id, { endedAt: start + 30 * 60_000, speakers: ["Pat"] });

test("notes are kept in the order of the call, once each", () => {
  assert.equal(addNotes(id, [{ id: "b", atMs: 125_000, text: "  chase the quote  " }, { id: "a", atMs: 61_400, text: "" }]), 2);
  // The same note sent again (a retry after a dropped connection) is not kept twice.
  assert.equal(addNotes(id, [{ id: "b", atMs: 125_000, text: "chase the quote" }]), 0);
  // One added afterwards has no moment in the call and goes last.
  assert.equal(addNotes(id, [{ text: "Ask Sam about the renewal date" }]), 1);
  const notes = notesOf(id);
  assert.deepEqual(notes.map((n) => [n.atMs, n.text]), [[61_400, ""], [125_000, "chase the quote"], [null, "Ask Sam about the renewal date"]]);
  assert.equal(getMeeting(id).myNotes.length, 3);
  assert.deepEqual(notesOf("no-such-capture"), []);
});

test("the summary is told about them, with their times, as private notes", () => {
  const h = header({ title: "Pricing call", platform: "google_meet", started_at: start }, [{ seq: 0, speaker: "Pat", text: "Hi", start_ms: 0, end_ms: 1 }], { notes: notesOf(id) });
  assert.match(h, /The recorder's own private notes from during the call:\n\[01:01\] marked\n\[02:05\] chase the quote\nAsk Sam about the renewal date/);
  assert.doesNotMatch(header({ title: "x", platform: "zoom", started_at: start }, [], {}), /private notes/);
});

test("they are in your own exports and sent to the webhook only when there are some", () => {
  const m = getMeeting(id);
  assert.match(toMarkdown(m), /## My notes\n\n- \[01:01\] Marked this moment\n- \[02:05\] chase the quote\n- Ask Sam about the renewal date/);
  assert.match(toText(m), /MY NOTES\n- \[01:01\] Marked this moment/);
  assert.deepEqual(meetingPayload(id).myNotes, [
    { atMs: 61_400, text: null },
    { atMs: 125_000, text: "chase the quote" },
    { atMs: null, text: "Ask Sam about the renewal date" },
  ]);
  const other = openMeeting({ meetingKey: "n2", platform: "zoom", platformLabel: "Zoom", title: "No notes", url: "", startedAt: start });
  assert.equal("myNotes" in meetingPayload(other), false);
  assert.doesNotMatch(toMarkdown(getMeeting(other)), /My notes/);
});

test("a note can be removed", () => {
  assert.equal(removeNote(id, "a"), 1);
  assert.equal(removeNote(id, "a"), 0);
  assert.deepEqual(notesOf(id).map((n) => n.text), ["chase the quote", "Ask Sam about the renewal date"]);
});

// ---- the connector for Claude speaks the protocol and only reads

const rpc = (method, params, rid = 1) => handle({ jsonrpc: "2.0", id: rid, method, params });

test("the connector introduces itself and lists read-only tools", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  // A version it has never heard of gets one it does speak.
  assert.match((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  const { tools } = (await rpc("tools/list")).result;
  assert.equal(tools.length, TOOLS.length);
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 40);
  }
  assert.equal((await rpc("nope")).error.code, -32601);
  assert.equal((await rpc("tools/call", { name: "nope" })).error.code, -32602);
});

test("the connector's tools read through the local server and say plainly when it is off", async () => {
  const real = globalThis.fetch;
  const asked = [];
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    asked.push(`${opts?.method || "GET"} ${u.pathname}${u.search}`);
    if (u.pathname === "/api/search") return json([{ meeting_id: "c1", title: "Pricing call", started_at: start, start_ms: 65_000, speaker: "Sam", text: "Let's go annual." }]);
    if (u.pathname === "/api/people") return json([{ id: 7, name: "Sam Lee" }]);
    if (u.pathname === "/api/meetings") return json([{ id: "c1", title: "Pricing call", started_at: start, people: [{ id: 7, name: "Sam Lee" }], summary: { headline: "Annual plan agreed" } }, { id: "c0", title: "Old", started_at: start - 90 * 864e5, people: [], summary: null }]);
    if (u.pathname === "/api/meetings/c1/export.md") return new Response("# Pricing call\n", { status: 200, headers: { "content-type": "text/markdown" } });
    return new Response('{"error":"unknown meeting"}', { status: 404, headers: { "content-type": "application/json" } });
  };
  try {
    const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
    const found = await call("search_transcripts", { query: "annual" });
    assert.match(found.content[0].text, /Pricing call \[01:05\] Sam: Let's go annual\.\n {2}capture c1/);
    const since = new Date(start - 864e5).toISOString().slice(0, 10);
    const list = await call("list_captures", { person: "Sam Lee", after: since });
    assert.match(list.content[0].text, /^1 capture\.\n- .* · Pricing call · Sam Lee\n {2}Annual plan agreed\n {2}capture c1$/);
    assert.ok(asked.includes("GET /api/meetings?person=7"));
    assert.equal((await call("get_capture", { id: "c1" })).content[0].text, "# Pricing call\n");
    assert.ok(asked.includes("GET /api/meetings/c1/export.md?transcript=0"));
    const missing = await call("get_capture", { id: "nope" });
    assert.equal(missing.isError, true);
    assert.equal((await call("list_captures", { after: "last week" })).isError, true);
    // Every request it made was a read.
    assert.ok(asked.every((a) => a.startsWith("GET ")));
    globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const off = await call("list_meetings", {});
    assert.equal(off.isError, true);
    assert.match(off.content[0].text, /server is not answering/);
  } finally {
    globalThis.fetch = real;
  }
});
