// Runs voice grouping in its own process (it blocks for minutes on a long
// call). Usage: node voices-run.js <16k mono f32le file> <voices> <segment model> <voice model>
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const [raw, voices, segModel, voiceModel] = process.argv.slice(2);
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const buf = readFileSync(raw);
const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
const sd = new sherpa.OfflineSpeakerDiarization({
  segmentation: { pyannote: { model: segModel }, numThreads: 4 },
  embedding: { model: voiceModel, numThreads: 4 },
  clustering: { numClusters: Number(voices) },
  minDurationOn: 0.3,
  minDurationOff: 0.5,
});
const out = sd.process(samples).map((s) => ({ startMs: Math.round(s.start * 1000), endMs: Math.round(s.end * 1000), voice: s.speaker }));
process.stdout.write(JSON.stringify(out));
