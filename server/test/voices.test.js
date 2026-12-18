import test from "node:test";
import assert from "node:assert/strict";
const { relabelByVoice } = await import("../merge.js");

test("a clear single voice decides who said a word; cross-talk keeps the captions", () => {
  // 60 words, 500 ms each: captions say Ann for 0-29, Bob for 30-59,
  // but voice B actually starts at word 25.
  const aud = Array.from({ length: 60 }, (_, i) => ({ w: { text: "w", startMs: i * 500, endMs: i * 500 + 400 } }));
  const spk = aud.map((_, i) => (i < 30 ? "Ann" : "Bob"));
  const voices = [
    { startMs: 0, endMs: 12500, voice: 0 },
    { startMs: 12500, endMs: 30000, voice: 1 },
    { startMs: 29000, endMs: 29600, voice: 0 }, // brief cross-talk
  ];
  relabelByVoice(aud, spk, voices);
  assert.equal(spk[24], "Ann");
  assert.equal(spk[26], "Bob"); // voice says Bob from word 25
  assert.equal(spk[58], "Bob"); // overlapping moment left as captioned
});

test("one- and two-word flips between the same speaker are smoothed", async () => {
  const { smoothRuns } = await import("../merge.js");
  const spk = ["A", "A", "B", "A", "A", "C", "C", "A", "A", "B", "B", "B"];
  smoothRuns(spk);
  assert.deepEqual(spk, ["A", "A", "A", "A", "A", "A", "A", "A", "A", "B", "B", "B"]);
});
