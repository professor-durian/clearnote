// Voices: group a call track's speech by voice, on this Mac. The groups have
// no names; the merge names each one from the captions it overlaps, then lets
// a clear single voice decide who said a word (see merge.js).
//
// Two small models, downloaded with the transcription setup: one finds where
// each voice speaks (pyannote segmentation, 6 MB), one tells voices apart
// (WeSpeaker, 26 MB).

import { execFile } from "node:child_process";
import { gently } from "./quiet.js";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { FFMPEG_BIN } from "./transcribe.js";

const DIR = path.join(os.homedir(), ".clearnote", "models");
export const SEGMENT_MODEL = process.env.CLEARNOTE_SEGMENT_MODEL || path.join(DIR, "pyannote-segmentation-3.0.onnx");
export const VOICE_MODEL = process.env.CLEARNOTE_VOICE_MODEL || path.join(DIR, "wespeaker-voxceleb-resnet34.onnx");

export const VOICE_DOWNLOADS = [
  { file: SEGMENT_MODEL, url: "https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.onnx", label: "voice turn model" },
  {
    file: VOICE_MODEL,
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx",
    label: "voice model",
  },
];

function lib() {
  try {
    return createRequire(import.meta.url)("sherpa-onnx-node");
  } catch {
    return null;
  }
}

export const voicesReady = () => !!lib() && existsSync(SEGMENT_MODEL) && existsSync(VOICE_MODEL);

/**
 * Who-spoke-when for one audio file: [{startMs, endMs, voice}] in file time,
 * with `voices` groups. Returns null when the models aren't set up.
 */
export async function voiceTurns(file, voices) {
  if (!voicesReady() || voices < 2) return null;
  const raw = `${file.replace(/\.[^.]+$/, "")}.voices.f32`;
  try {
    await new Promise((resolve, reject) =>
      execFile(FFMPEG_BIN, ["-y", "-loglevel", "error", "-i", file, "-ar", "16000", "-ac", "1", "-f", "f32le", raw], { maxBuffer: 1 << 24 }, (e) =>
        e ? reject(e) : resolve(),
      ),
    );
    const out = await new Promise((resolve, reject) =>
      execFile(
        ...gently(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "voices-run.js"), raw, String(voices), SEGMENT_MODEL, VOICE_MODEL]),
        { maxBuffer: 1 << 26, timeout: 60 * 60_000 },
        (e, stdout, stderr) => (e ? reject(new Error(String(stderr || e.message).trim().split("\n").pop())) : resolve(stdout)),
      ),
    );
    return JSON.parse(out);
  } finally {
    rmSync(raw, { force: true });
  }
}
