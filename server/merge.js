// Merges a local audio transcript with the platform's captions.
//
// Captions know WHO spoke but get words and timing slightly wrong. The audio
// transcript (whisper.cpp) gets words and timing right but has no names. Two
// audio tracks are recorded: the meeting tab (everyone else) and the mic (you).
//
//   tab words  -> phrases -> each phrase takes the speaker of the caption line
//                            whose wording it best matches (not its clock time,
//                            since captions lag the audio by a second or two)
//   mic words  -> your lines, minus anything that is the other side's audio
//                 leaking back through your speakers (echo)
//   captions   -> kept as-is for any part of the call with no audio
//
// Pure functions only: no I/O, so the whole thing is unit-tested.

const PHRASE_GAP_MS = 600; // a pause this long starts a new phrase
const LINE_GAP_MS = 1500; // same speaker, pause shorter than this -> same line
const SEARCH_BEFORE_MS = 8000; // how far a caption may lead the audio
const SEARCH_AFTER_MS = 15000; // how far a caption may lag the audio
const MIN_MATCH = 0.34; // share of a phrase's words found in a caption line
const ECHO_WINDOW_MS = 2000;
const ECHO_SHARE = 0.6; // a mic phrase this much echo is dropped

export const SELF_ALIASES = new Set(["you", "me"]);

export function norm(word) {
  return String(word || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}']+/gu, "")
    .replace(/^'+|'+$/g, "");
}

export function tokens(text) {
  return String(text || "")
    .split(/\s+/)
    .map(norm)
    .filter(Boolean);
}

/**
 * Group timed words into phrases, split at pauses and at sentence ends.
 * whisper.cpp leaves no gap between words, so a quick change of speaker often
 * shows only as a full stop or question mark.
 */
/**
 * The transcriber skips silences, and gives the last word before one an end
 * time at the far side of it ("I'm" lasting ten minutes). Left alone, a remark
 * made after the silence is glued onto the one before it. No spoken word
 * lasts that long: cap each at a generous length for its letters.
 */
export function capWords(words) {
  return (words || []).map((w) => {
    const max = 600 + 120 * String(w.text || "").trim().length;
    return w.endMs - w.startMs > max ? { ...w, endMs: w.startMs + max } : w;
  });
}

export function phrases(words, gapMs = PHRASE_GAP_MS) {
  const out = [];
  let cur = null;
  let sentenceEnded = false;
  for (const w of words) {
    if (!w || !String(w.text).trim()) continue;
    if (!cur || sentenceEnded || w.startMs - cur.endMs > gapMs) {
      cur = { words: [], startMs: w.startMs, endMs: w.endMs };
      out.push(cur);
    }
    cur.words.push(w);
    cur.endMs = Math.max(cur.endMs, w.endMs);
    sentenceEnded = /[.?!]["')\]]*$/.test(String(w.text).trim());
  }
  for (const p of out) p.text = joinWords(p.words.map((w) => w.text));
  return out;
}

/**
 * Cut long phrases into short windows. The transcriber sometimes returns
 * minutes of speech with no punctuation and no pauses, which would otherwise
 * be one phrase with one speaker. Short windows each take their speaker from
 * the captions at that moment; toLines() joins runs by the same person again.
 */
const WINDOW_WORDS = 8;
export function splitLong(list, maxWords = 12) {
  const out = [];
  for (const p of list) {
    if (p.words.length <= maxWords) {
      out.push(p);
      continue;
    }
    for (let i = 0; i < p.words.length; i += WINDOW_WORDS) {
      const words = p.words.slice(i, i + WINDOW_WORDS);
      out.push({
        words,
        startMs: words[0].startMs,
        endMs: Math.max(...words.map((w) => w.endMs)),
        text: joinWords(words.map((w) => w.text)),
      });
    }
  }
  return out;
}

function joinWords(parts) {
  return parts
    .map((p) => String(p).trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+([,.!?;:])/g, "$1");
}

/** Share of a phrase's tokens that appear in the caption's tokens. */
function overlap(phraseTokens, captionSet) {
  if (!phraseTokens.length) return 0;
  let hit = 0;
  for (const t of phraseTokens) if (captionSet.has(t)) hit++;
  return hit / phraseTokens.length;
}

function isSelf(speaker, myName) {
  const s = norm(speaker);
  return SELF_ALIASES.has(s) || (!!myName && String(speaker).trim().toLowerCase() === myName.trim().toLowerCase());
}

/**
 * Give each tab phrase the speaker of its best-matching caption line.
 * A first pass measures how far captions lag the audio; the second pass uses
 * that to centre the search window.
 */
export function attributeTab(tabPhrases, captions) {
  const caps = captions.map((c) => ({ ...c, set: new Set(tokens(c.text)) }));

  const pass = (lagMs) =>
    tabPhrases.map((p) => {
      const pt = tokens(p.text);
      let best = null;
      let bestScore = 0;
      for (const c of caps) {
        if (c.startMs < p.startMs + lagMs - SEARCH_BEFORE_MS) continue;
        if (c.startMs > p.endMs + lagMs + SEARCH_AFTER_MS) continue;
        const score = overlap(pt, c.set);
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
      return { phrase: p, caption: bestScore >= MIN_MATCH ? best : null, score: bestScore };
    });

  const first = pass(0);
  const lags = first.filter((r) => r.caption && r.score >= 0.6).map((r) => r.caption.startMs - r.phrase.startMs);
  const lag = lags.length ? median(lags) : 0;
  const second = pass(lag);

  // Unmatched phrases take the speaker of the nearest matched neighbour.
  const out = second.map((r) => ({
    ...r.phrase,
    speaker: r.caption ? r.caption.speaker : null,
    inferred: !r.caption,
  }));
  for (let i = 0; i < out.length; i++) {
    if (out[i].speaker) continue;
    let prev = null;
    let next = null;
    for (let j = i - 1; j >= 0; j--) if (!out[j].inferred) { prev = out[j]; break; }
    for (let j = i + 1; j < out.length; j++) if (!out[j].inferred) { next = out[j]; break; }
    const pick =
      prev && next
        ? out[i].startMs - prev.endMs <= next.startMs - out[i].endMs ? prev : next
        : prev || next;
    out[i].speaker = pick ? pick.speaker : "Speaker";
  }
  return { phrases: out, lagMs: lag };
}

/** Drop mic phrases that are mostly the other side's audio coming back in. */
export function removeEcho(micPhrases, tabWords) {
  const tab = tabWords.map((w) => ({ t: norm(w.text), startMs: w.startMs })).filter((w) => w.t);
  return micPhrases.filter((p) => {
    const toks = p.words.map((w) => ({ t: norm(w.text), startMs: w.startMs })).filter((w) => w.t);
    if (!toks.length) return false;
    let echo = 0;
    for (const m of toks) {
      if (tab.some((w) => w.t === m.t && Math.abs(w.startMs - m.startMs) <= ECHO_WINDOW_MS)) echo++;
    }
    return echo / toks.length < ECHO_SHARE;
  });
}

/** Join consecutive phrases by the same speaker into transcript lines. */
export function toLines(items) {
  const sorted = [...items].sort((a, b) => a.startMs - b.startMs);
  const out = [];
  for (const it of sorted) {
    const last = out[out.length - 1];
    if (
      last &&
      last.speaker === it.speaker &&
      last.source === it.source &&
      last.inferred === it.inferred &&
      it.startMs - last.endMs <= LINE_GAP_MS
    ) {
      last.text = joinWords([last.text, it.text]);
      last.endMs = Math.max(last.endMs, it.endMs);
    } else {
      out.push({
        speaker: it.speaker,
        text: it.text,
        startMs: it.startMs,
        endMs: it.endMs,
        source: it.source,
        inferred: !!it.inferred,
      });
    }
  }
  return out;
}

/**
 * Give each audio word the speaker of the caption word it lines up with.
 * Matching words (same word, close in time once the caption lag is allowed
 * for) are chained in order with a longest-increasing-subsequence pass; words
 * between two anchors go to the earlier speaker until the later speaker's
 * caption line starts. Returns phrases split at speaker changes, pauses and
 * sentence ends, or null when too few words line up to trust it.
 */
export function alignSpeakers(words, captions, lagMs, bandMs = 20000, voices = null) {
  const cap = [];
  for (const c of captions) {
    const toks = tokens(c.text);
    const span = Math.max(1, c.endMs - c.startMs);
    toks.forEach((t, k) => cap.push({ t, ms: c.startMs + (span * k) / Math.max(1, toks.length), speaker: c.speaker, lineStart: c.startMs }));
  }
  const aud = words.filter((w) => w && String(w.text).trim()).map((w) => ({ w, t: norm(w.text) }));
  if (!cap.length || !aud.length) return null;

  // Candidate pairs within the time band, by word.
  const byTok = new Map();
  cap.forEach((c, j) => {
    if (!c.t) return;
    if (!byTok.has(c.t)) byTok.set(c.t, []);
    byTok.get(c.t).push(j);
  });
  const pairs = [];
  aud.forEach((a, i) => {
    const js = byTok.get(a.t);
    if (!js || !a.t) return;
    const at = a.w.startMs + lagMs;
    const cand = js.filter((j) => Math.abs(cap[j].ms - at) <= bandMs);
    for (let k = cand.length - 1; k >= 0; k--) pairs.push([i, cand[k]]); // j descending within i
  });
  // Longest chain increasing in both i and j (patience sorting on j).
  const tails = [];
  const tailIdx = [];
  const prev = new Array(pairs.length).fill(-1);
  pairs.forEach(([, j], p) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < j) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = j;
    tailIdx[lo] = p;
    prev[p] = lo > 0 ? tailIdx[lo - 1] : -1;
  });
  const anchors = [];
  for (let p = tailIdx[tails.length - 1]; p !== undefined && p >= 0; p = prev[p]) anchors.push(pairs[p]);
  anchors.reverse();
  if (anchors.length < aud.length * 0.2) return null;

  // Speaker for every audio word.
  const spk = new Array(aud.length).fill(null);
  for (const [i, j] of anchors) spk[i] = cap[j].speaker;
  let k = 0;
  for (let i = 0; i < aud.length; i++) {
    while (k < anchors.length && anchors[k][0] < i) k++;
    if (spk[i]) continue;
    const before = k > 0 ? cap[anchors[k - 1][1]] : null;
    const after = k < anchors.length ? cap[anchors[k][1]] : null;
    if (!before) spk[i] = after.speaker;
    else if (!after || before.speaker === after.speaker) spk[i] = before.speaker;
    else spk[i] = aud[i].w.startMs + lagMs >= after.lineStart ? after.speaker : before.speaker;
  }

  if (voices?.length) {
    relabelByVoice(aud, spk, voices);
    smoothRuns(spk);
  }

  // Caption timing is approximate, so a change of speaker found mid-sentence
  // moves to the nearest sentence end within a few words: people hand over
  // at the end of a sentence, not in the middle of one.
  const ends = (i) => i >= 0 && i < aud.length && /[.?!]["')\]]*$/.test(String(aud[i].w.text).trim());
  for (let i = 1; i < aud.length; i++) {
    if (spk[i] === spk[i - 1] || ends(i - 1)) continue;
    let best = null;
    for (let d = 1; d <= 6 && best === null; d++) {
      if (ends(i - 1 - d)) best = i - d; // earlier: next speaker starts sooner
      else if (ends(i - 1 + d)) best = i + d; // later: current speaker keeps going
    }
    if (best === null) continue;
    const from = spk[i - 1];
    const to = spk[i];
    if (best < i) for (let k = best; k < i; k++) spk[k] = to;
    else for (let k = i; k < best && spk[k] === to; k++) spk[k] = from;
  }

  // Phrases: split at speaker changes, pauses and sentence ends.
  const out = [];
  let cur = null;
  let ended = false;
  aud.forEach(({ w }, i) => {
    if (!cur || cur.speaker !== spk[i] || ended || w.startMs - cur.endMs > PHRASE_GAP_MS) {
      cur = { speaker: spk[i], words: [], startMs: w.startMs, endMs: w.endMs, inferred: false };
      out.push(cur);
    }
    cur.words.push(w);
    cur.endMs = Math.max(cur.endMs, w.endMs);
    ended = /[.?!]["')\]]*$/.test(String(w.text).trim());
  });
  for (const p of out) p.text = joinWords(p.words.map((w) => w.text));
  return out;
}

/**
 * Voices settle who said what where they're clear. Each voice group is named
 * by the caption speaker of the words it covers (when one name has most of
 * them); then a word spoken while exactly one voice is talking, in a turn of
 * at least a second, takes that voice's name. During cross-talk and very
 * short turns the captions decide.
 */
export function relabelByVoice(aud, spk, voices) {
  const turns = [...voices].sort((a, b) => a.startMs - b.startMs);
  const covering = (ms) => turns.filter((v) => v.startMs <= ms && ms < v.endMs); // turns are few per moment
  const mids = aud.map(({ w }) => (w.startMs + w.endMs) / 2);
  const tally = new Map();
  mids.forEach((m, i) => {
    const c = covering(m);
    if (c.length !== 1 || !spk[i]) return;
    const t = tally.get(c[0].voice) || new Map();
    t.set(spk[i], (t.get(spk[i]) || 0) + 1);
    tally.set(c[0].voice, t);
  });
  const name = new Map();
  for (const [voice, t] of tally) {
    const total = [...t.values()].reduce((a, b) => a + b, 0);
    const [top, n] = [...t.entries()].sort((a, b) => b[1] - a[1])[0];
    if (total >= 20 && n / total >= 0.6) name.set(voice, top);
  }
  // Two groups named the same person would hide someone: keep the larger.
  const seen = new Map();
  for (const [voice, who] of name) {
    const n = [...tally.get(voice).values()].reduce((a, b) => a + b, 0);
    if (!seen.has(who) || seen.get(who).n < n) seen.set(who, { voice, n });
  }
  for (const [voice, who] of [...name]) if (seen.get(who).voice !== voice) name.delete(voice);

  let changed = 0;
  mids.forEach((m, i) => {
    const c = covering(m);
    if (c.length !== 1 || c[0].endMs - c[0].startMs < 1000 || !name.has(c[0].voice)) return;
    if (spk[i] !== name.get(c[0].voice)) changed++;
    spk[i] = name.get(c[0].voice);
  });
  return changed;
}

/** A run of one or two words between the same speaker on both sides is theirs. */
/**
 * No captions to name anyone: split the call track by voice alone. Each voice
 * group becomes "Speaker 1", "Speaker 2"… in the order they first speak; a
 * word said while several voices overlap stays with whoever was talking.
 */
export function splitByVoice(words, voices) {
  const aud = [...(words || [])].sort((a, b) => a.startMs - b.startMs);
  if (!aud.length || !voices?.length) return null;
  const turns = [...voices].sort((a, b) => a.startMs - b.startMs);
  const order = new Map();
  const label = (v) => {
    if (!order.has(v)) order.set(v, `Speaker ${order.size + 1}`);
    return order.get(v);
  };
  const spk = new Array(aud.length).fill(null);
  aud.forEach((w, i) => {
    const mid = (w.startMs + w.endMs) / 2;
    const on = turns.filter((t) => t.startMs <= mid && t.endMs >= mid);
    if (on.length === 1) spk[i] = label(on[0].voice);
  });
  // Words in a gap or in cross-talk go with the nearest settled word.
  for (let i = 0; i < spk.length; i++) if (!spk[i]) spk[i] = spk[i - 1] || null;
  for (let i = spk.length - 1; i >= 0; i--) if (!spk[i]) spk[i] = spk[i + 1] || "Speaker 1";
  smoothRuns(spk);
  const out = [];
  let cur = null;
  let ended = false;
  aud.forEach((w, i) => {
    if (!cur || cur.speaker !== spk[i] || ended || w.startMs - cur.endMs > PHRASE_GAP_MS) {
      cur = { speaker: spk[i], words: [], startMs: w.startMs, endMs: w.endMs, inferred: true };
      out.push(cur);
    }
    cur.words.push(w);
    cur.endMs = Math.max(cur.endMs, w.endMs);
    ended = /[.?!]["')\]]*$/.test(String(w.text).trim());
  });
  for (const p of out) {
    p.text = joinWords(p.words.map((w) => w.text));
    delete p.words;
  }
  return order.size >= 2 ? out : null;
}

export function smoothRuns(spk, max = 2) {
  for (let pass = 0; pass < 2; pass++) {
    let i = 0;
    while (i < spk.length) {
      let j = i;
      while (j + 1 < spk.length && spk[j + 1] === spk[i]) j++;
      const len = j - i + 1;
      if (len <= max && i > 0 && j < spk.length - 1 && spk[i - 1] === spk[j + 1]) for (let k = i; k <= j; k++) spk[k] = spk[i - 1];
      i = j + 1;
    }
  }
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * @param {object} input
 * @param {{speaker:string,text:string,startMs:number,endMs:number}[]} input.captions  meeting-relative ms
 * @param {{text:string,startMs:number,endMs:number}[]|null} input.tabWords   meeting-relative ms
 * @param {{text:string,startMs:number,endMs:number}[]|null} input.micWords   meeting-relative ms
 * @param {number} input.audioStartMs  when recording began, meeting-relative
 * @param {number} [input.audioEndMs]  when recording stopped, meeting-relative
 * @param {string} [input.myName]
 * @returns {{lines: object[], recordType: 'captions'|'merged'|'partial', lagMs: number}}
 */
export function merge({ captions = [], tabWords, micWords, audioStartMs = 0, audioEndMs = Infinity, myName = "", voiceTurns = null }) {
  if (!tabWords?.length && !micWords?.length) {
    return {
      lines: captions.map((c) => ({ ...c, source: "captions", inferred: false })),
      recordType: "captions",
      lagMs: 0,
    };
  }

  const others = captions.filter((c) => !isSelf(c.speaker, myName));
  const selfName = myName || captions.find((c) => isSelf(c.speaker, myName))?.speaker || "You";

  const tabPh = splitLong(phrases(tabWords || []));
  const { phrases: phraseOut, lagMs } = attributeTab(tabPh, others);
  // Word-by-word alignment with the captions puts speaker changes where they
  // happen; the phrase matching is the fallback when too little lines up.
  const tabOut =
    alignSpeakers(tabWords || [], others, lagMs, 20000, voiceTurns) ||
    // Captions were off: the voices alone tell the speakers apart.
    (!others.length && voiceTurns?.length ? splitByVoice(tabWords || [], voiceTurns) : null) ||
    phraseOut;
  const items = tabOut.map((p) => ({ ...p, source: "audio" }));

  if (micWords?.length) {
    for (const p of removeEcho(phrases(micWords), tabWords || [])) {
      items.push({ ...p, speaker: selfName, inferred: false, source: "audio" });
    }
  } else {
    // No mic track: your own lines come from the captions.
    for (const c of captions) {
      if (isSelf(c.speaker, myName) && c.startMs >= audioStartMs && c.startMs <= audioEndMs) {
        items.push({ ...c, speaker: selfName, inferred: false, source: "captions" });
      }
    }
  }

  // Captions outside the recorded span are kept as they are. A caption lagging
  // just past the start belongs to audio already, hence the lag allowance.
  const before = captions.filter((c) => c.endMs < audioStartMs + Math.max(0, lagMs));
  const after = captions.filter((c) => c.startMs > audioEndMs + Math.max(0, lagMs));
  for (const c of [...before, ...after]) items.push({ ...c, source: "captions", inferred: false });

  return {
    lines: toLines(items),
    recordType: before.length || after.length ? "partial" : "merged",
    lagMs,
  };
}
