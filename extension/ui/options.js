// Only what the extension needs to reach the server lives here. Everything
// else is in the dashboard's Settings page.
const DEFAULTS = { serverUrl: "http://localhost:8787", token: "" };

const base = (u) => (u || DEFAULTS.serverUrl).replace(/\/$/, "");

chrome.storage.sync.get(DEFAULTS).then((s) => {
  document.getElementById("serverUrl").value = s.serverUrl;
  document.getElementById("token").value = s.token;
  document.getElementById("openDashboard").href = `${base(s.serverUrl)}/#/settings`;
});

document.getElementById("save").onclick = async () => {
  const serverUrl = document.getElementById("serverUrl").value.trim() || DEFAULTS.serverUrl;
  const token = document.getElementById("token").value.trim();
  // The dashboard lives on the same origin as the API.
  await chrome.storage.sync.set({ serverUrl, token, dashboardUrl: serverUrl });
  document.getElementById("openDashboard").href = `${base(serverUrl)}/#/settings`;
  const saved = document.getElementById("saved");
  saved.textContent = "Saved";
  setTimeout(() => (saved.textContent = ""), 1600);
};

// ---------------------------------------------------------------- microphone
// The recorder runs in an offscreen page, which cannot show Chrome's mic
// prompt. Granting access here, on an extension page, covers it too. This
// section also proves it: a live level, a choice of microphone, and a short
// test recording to play back.
const micEl = (id) => document.getElementById(id);
let micStream = null;
let micCtx = null;
let micTimer = null;

function micStop() {
  clearInterval(micTimer);
  micStream?.getTracks().forEach((t) => t.stop());
  micCtx?.close().catch(() => {});
  micStream = micCtx = micTimer = null;
}

function micShow(state, text, help = "") {
  const el = micEl("micState");
  el.textContent = text;
  el.className = state === "ok" ? "ok" : state === "bad" ? "bad" : "";
  micEl("micHelp").textContent = help;
  micEl("micHelp").hidden = !help;
  micEl("allowMic").hidden = state === "ok";
  micEl("chromeMic").hidden = state !== "bad" || !/Chrome$/.test(text); // only when Chrome is what blocks it
  micEl("micCheck").hidden = state !== "ok";
}

function micProblem(err) {
  if (/system/i.test(err.message || "")) {
    return micShow("bad", "Blocked by macOS", "Chrome itself isn't allowed to use the microphone. Open System Settings › Privacy & Security › Microphone, switch on Google Chrome, restart Chrome, then come back here.");
  }
  if (err.name === "NotAllowedError") {
    return micShow("bad", "Blocked in Chrome", "Chrome has ClearNote's microphone set to blocked. Open Chrome's microphone settings below, remove ClearNote from “Not allowed to use your microphone”, then press Allow microphone.");
  }
  if (err.name === "NotFoundError") return micShow("bad", "No microphone found", "Chrome can't see a microphone on this computer. Plug one in or check System Settings › Sound › Input.");
  micShow("bad", "The microphone didn't open", err.message || String(err));
}

/** Open the chosen microphone and show its level. */
async function micListen() {
  micStop();
  const { micLabel = "" } = await chrome.storage.local.get("micLabel");
  let devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  const chosen = devices.find((d) => d.label && d.label === micLabel);
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(chosen ? { deviceId: { exact: chosen.deviceId } } : {}) },
    });
  } catch (err) {
    return micProblem(err);
  }
  // Labels are only readable once access is granted.
  devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId !== "communications");
  const using = micStream.getAudioTracks()[0].label;
  micEl("micDevice").innerHTML = devices
    .map((d) => `<option value="${d.label.replace(/"/g, "&quot;")}" ${d.label === using ? "selected" : ""}>${d.label.replace(/</g, "&lt;") || "Microphone"}</option>`)
    .join("");
  micShow("ok", "Allowed: recordings include your voice");

  micCtx = new AudioContext();
  const an = micCtx.createAnalyser();
  an.fftSize = 1024;
  micCtx.createMediaStreamSource(micStream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let heardAt = 0;
  micTimer = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    micEl("micBar").style.width = `${Math.min(100, Math.round(rms * 400))}%`;
    if (rms > 0.01) heardAt = Date.now();
    micEl("micHeard").textContent = heardAt && Date.now() - heardAt < 1500 ? `Hearing you on “${using}”.` : heardAt ? "Quiet now. Say something to see the bar move." : `No sound yet from “${using}”. Say something; if the bar never moves, pick another microphone above.`;
  }, 100);
}

async function micPaint() {
  let state = "prompt";
  try {
    state = (await navigator.permissions.query({ name: "microphone" })).state;
  } catch {
    /* older Chrome: fall through to asking */
  }
  if (state === "granted") return micListen();
  micStop();
  if (state === "denied") return micProblem({ name: "NotAllowedError", message: "" });
  micShow("", "Not allowed yet", "Press Allow microphone, then click Allow in Chrome's prompt at the top left of this tab.");
}

micEl("allowMic").onclick = () => micListen();
micEl("chromeMic").onclick = () => chrome.tabs.create({ url: "chrome://settings/content/microphone" });
micEl("micDevice").onchange = async (e) => {
  await chrome.storage.local.set({ micLabel: e.target.value });
  micListen();
};
micEl("micTest").onclick = async () => {
  if (!micStream) return;
  const btn = micEl("micTest");
  btn.disabled = true;
  const chunks = [];
  const mr = new MediaRecorder(micStream);
  mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  mr.onstop = () => {
    const player = micEl("micPlay");
    player.src = URL.createObjectURL(new Blob(chunks, { type: mr.mimeType }));
    player.hidden = false;
    player.play().catch(() => {});
    btn.disabled = false;
    btn.textContent = "Record 5 seconds and play it back";
  };
  mr.start();
  let left = 5;
  btn.textContent = `Recording… ${left}`;
  const t = setInterval(() => {
    left--;
    if (left <= 0) {
      clearInterval(t);
      mr.stop();
    } else btn.textContent = `Recording… ${left}`;
  }, 1000);
};
// Let go of the microphone when this tab isn't in front.
document.addEventListener("visibilitychange", () => (document.hidden ? micStop() : micPaint()));
window.addEventListener("pagehide", micStop);

// Opened from the popup's "Allow microphone": ask straight away, so the only
// click is Chrome's own Allow.
if (location.hash === "#allow-mic") micListen();
else micPaint();
if (location.hash) document.getElementById("mic").scrollIntoView();
