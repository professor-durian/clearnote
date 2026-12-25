import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-models-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CLEARNOTE_MODEL;
delete process.env.OPENROUTER_MODEL;
const config = await import("../config.js");
const { newestOpus, opusNewestFirst, withNewestOpus, openRouterIdOf, listModels } = await import("../ai.js");

const LIST = [
  { id: "claude-fable-7", name: "Claude Fable 7", createdAt: "2027-03-01T00:00:00Z", structured: true },
  { id: "claude-opus-6", name: "Claude Opus 6", createdAt: "2026-09-21T00:00:00Z", structured: true },
  { id: "claude-opus-6-2", name: "Claude Opus 6.2", createdAt: "2026-12-21T00:00:00Z", structured: true },
  { id: "claude-opus-5-9", name: "Claude Opus 5.9", createdAt: "2026-07-23T00:00:00Z", structured: true },
  { id: "claude-sonnet-6-2", name: "Claude Sonnet 6.2", createdAt: "2026-12-22T00:00:00Z", structured: true },
];

test("no model version is written into the defaults", () => {
  assert.equal(config.get("anthropicModel"), config.NEWEST_OPUS);
  assert.equal(config.get("openrouterModel"), config.OPENROUTER_NEWEST_OPUS);
  assert.doesNotMatch(`${config.get("anthropicModel")} ${config.get("openrouterModel")}`, /\d/);
});

test("the newest Opus is the latest released on the list, whatever it is called", () => {
  assert.equal(newestOpus(LIST), "claude-opus-6-2");
  assert.equal(newestOpus([...LIST].reverse()), "claude-opus-6-2");
  assert.equal(newestOpus(LIST.filter((m) => !m.id.includes("opus"))), null);
  // Same release date: the higher version, compared as numbers (5-10 is after 5-9).
  const tie = [{ id: "claude-opus-5-9", createdAt: "2026-07-23T00:00:00Z" }, { id: "claude-opus-5-10", createdAt: "2026-07-23T00:00:00Z" }];
  assert.equal(newestOpus(tie), "claude-opus-5-10");
  // One that can't return a structured summary is no use here.
  assert.equal(newestOpus([{ id: "claude-opus-7", createdAt: "2027-01-01T00:00:00Z", structured: false }, ...LIST]), "claude-opus-6-2");
});

test("the Opus before the newest is known, for when a new release turns a request down", () => {
  assert.deepEqual(opusNewestFirst(LIST), ["claude-opus-6-2", "claude-opus-6", "claude-opus-5-9"]);
});

test("the Settings list offers the newest Opus first, saying which model that is today", () => {
  const a = withNewestOpus("anthropic", LIST);
  assert.equal(a[0].id, config.NEWEST_OPUS);
  assert.match(a[0].name, /now Claude Opus 6\.2/);
  assert.equal(a.length, LIST.length + 1);
  const or = withNewestOpus("openrouter", [{ id: "openai/gpt-x", name: "GPT X" }, { id: config.OPENROUTER_NEWEST_OPUS, name: "Anthropic: Claude Opus Latest" }]);
  assert.deepEqual(or.map((m) => m.id), [config.OPENROUTER_NEWEST_OPUS, "openai/gpt-x"]);
  assert.deepEqual(withNewestOpus("openrouter", [{ id: "openai/gpt-x", name: "GPT X" }]).map((m) => m.id), ["openai/gpt-x"]);
});

test("an Anthropic model's name on OpenRouter", () => {
  assert.equal(openRouterIdOf("claude-opus-5-6"), "anthropic/claude-opus-5.6");
  assert.equal(openRouterIdOf("claude-opus-5"), "anthropic/claude-opus-5");
  assert.equal(openRouterIdOf("claude-haiku-5-5"), "anthropic/claude-haiku-5.5");
});

test("without an Anthropic key the list says so rather than guessing a model", async () => {
  await assert.rejects(listModels("anthropic"), /Add an Anthropic key first/);
});
