// ClearNote dashboard. Plain JS, no build step; components are Shoelace web
// components (https://shoelace.style), loaded by index.html.

const view = document.getElementById("view");
const qInput = document.getElementById("q");

const api = async (path, opts) => {
  const res = await fetch(`/api${path}`, { headers: { "content-type": "application/json" }, ...opts });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res.json();
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const clock = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/** "12:05" or "72:10" (minutes run past the hour in notes) as milliseconds. */
const clockMs = (at) => {
  const m = String(at ?? "").match(/^(\d{1,3}):(\d{2})$/);
  return m ? (Number(m[1]) * 60 + Number(m[2])) * 1000 : null;
};
const citeLink = (ms) => `<a href="#" class="cite" data-ms="${ms}" title="Open the transcript at this line">${clock(ms)}</a>`;
/** Text from the notes, with each [mm:ss] as a link to that line of the transcript. */
const cited = (text) => esc(text).replace(/\s*\[(\d{1,3}:\d{2})\]/g, (_, at) => ` ${citeLink(clockMs(at))}`);
/** The same text with its [mm:ss] sources taken out, for copying and sending. */
const uncited = (text) => String(text ?? "").replace(/\s*\[\d{1,3}:\d{2}\]/g, "");
const STEP_STATUS = { done: "Done", still_open: "Still open", dropped: "Dropped" };

const when = (ts) => {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date(Date.now() - 864e5);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  if (d.toDateString() === yest.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} ${time}`;
};

const duration = (m) => {
  if (!m.ended_at) return "in progress";
  const min = Math.max(1, Math.round((m.ended_at - m.started_at) / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};

const tag = (text, variant = "neutral") => `<sl-tag size="small" variant="${variant}" pill>${esc(text)}</sl-tag>`;

/** A short message in the corner. */
function notify(message, variant = "primary") {
  const icon = { success: "check2-circle", danger: "exclamation-octagon", warning: "exclamation-triangle" }[variant] || "info-circle";
  const el = Object.assign(document.createElement("sl-alert"), { variant, closable: true, duration: 5000 });
  el.innerHTML = `<sl-icon slot="icon" name="${icon}"></sl-icon>${esc(message)}`;
  document.body.append(el);
  customElements.whenDefined("sl-alert").then(() => el.toast());
}

/** Open a tab once the tab group and its tabs have rendered. */
async function showTab(group, name) {
  await Promise.all(["sl-tab-group", "sl-tab", "sl-tab-panel"].map((t) => customElements.whenDefined(t)));
  await group.updateComplete;
  requestAnimationFrame(() => group.show(name));
}

const loading = (text) => `<div class="loading"><sl-spinner></sl-spinner>${esc(text)}</div>`;

// ------------------------------------------------------------ status labels

function statusOf(m) {
  let transcript;
  if (m.status === "live") transcript = ["Capturing", "warning"];
  else if (["recording", "transcribing"].includes(m.audioStatus)) transcript = ["Transcribing…", "warning"];
  else if (m.audioStatus === "failed") transcript = ["Audio failed", "danger"];
  else if (m.audioStatus === "waiting") transcript = ["Audio waiting", "warning"];
  else if (m.recordType === "merged") transcript = ["From audio", "primary"];
  else if (m.recordType === "partial") transcript = ["From audio (part)", "primary"];
  else if (m.recordType === "gemini") transcript = ["From Google Meet", "neutral"];
  else transcript = ["From captions", "neutral"];

  const s = m.summary || {};
  let summary;
  if (m.status === "processing") summary = ["Working…", "warning"];
  else if (m.status === "failed") summary = ["Failed", "danger"];
  else if (s.tldr || s.headline) summary = ["Ready", "success"];
  else summary = ["None", "neutral"];

  const sv = m.saved || {};
  // A call with Google Meet's own notes and none of ClearNote's is in Drive already.
  const drive = sv.error ? ["Error", "danger"] : sv.savedAt ? ["Saved", "success"] : m.gemini_doc_id ? ["Gemini notes", "neutral"] : ["Not saved", "neutral"];
  return { transcript, summary, drive };
}

// ----------------------------------------------------------- shared actions

// Whether "Send finished meetings to another app" has an address (row menu item).
let hookOn = false;
api("/webhook").then((st) => (hookOn = !!st?.enabled)).catch(() => {});

// ------------------------------------------------------------- clipboard

function notesText(m) {
  const s = m.summary || {};
  return [
    m.title,
    new Date(m.started_at).toLocaleString(),
    "",
    s.tldr || "",
    ...(s.key_points || []).map((p) => `• ${uncited(p)}`),
    ...(s.sections || []).map((x) => `\n${x.title}:\n${x.points.map((p) => `• ${uncited(p)}`).join("\n")}`),
    s.decisions?.length ? `\nDecisions:\n${s.decisions.map((d) => `• ${uncited(d)}`).join("\n")}` : "",
    s.proposals?.length ? `\nRaised, not decided:\n${s.proposals.map((d) => `• ${uncited(d)}`).join("\n")}` : "",
    m.actionItems?.length
      ? `\nNext steps:\n${m.actionItems.map((a) => `• ${a.text}${a.owner ? ` (${a.owner})` : ""}${a.due ? `, due ${a.due}` : ""}`).join("\n")}`
      : "",
  ].join("\n").trim();
}

/** The best transcript there is: enhanced (audio + captions) if made, else captions. */
function transcriptText(m) {
  const use = m.transcripts?.inUse;
  const lines =
    use === "google" && m.gemini?.transcript?.length
      ? m.gemini.transcript.map((l) => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`)
      : use === "audio" && m.mergedLines?.length
        ? m.mergedLines.map((l) => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`)
        : use !== "audio" && m.segments?.length
          ? m.segments.map((sg) => `[${clock(sg.start_ms)}] ${sg.speaker}: ${sg.text}`)
          : (m.mergedLines || []).map((l) => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`);
  return [m.title, new Date(m.started_at).toLocaleString(), "", ...lines].join("\n").trim();
}

async function copyFrom(m, what) {
  const full = m.segments ? m : await api(`/meetings/${m.id}`);
  const text = what === "transcript" ? transcriptText(full) : notesText(full);
  await navigator.clipboard.writeText(text);
  notify(what === "transcript" ? "Transcript copied." : "Notes copied.", "success");
}

/** The redo actions, shared by the list's row menu and the meeting page. */
// Captions were off or wrong: say who was on the call and which voice is whom.
async function speakersDialog(m) {
  let st = await api(`/meetings/${m.id}/speakers`);
  document.getElementById("spkDlg")?.remove();
  const dlg = document.createElement("sl-dialog");
  dlg.id = "spkDlg";
  dlg.label = "Name the speakers";
  dlg.style.setProperty("--width", "640px");
  document.body.appendChild(dlg);
  const who = (p) => p.name || p.email;
  const key = (p) => p.email || p.name;
  const draw = (note = "") => {
    const here = st.attended ? st.attended.map((x) => x.toLowerCase()) : null;
    const on = (p) => !here || here.includes((p.email || "").toLowerCase()) || here.includes((p.name || "").toLowerCase());
    const names = st.invited.filter((p) => p.name && on(p)).map((p) => p.name);
    dlg.innerHTML = `
      ${note ? `<p style="margin-top:0">${esc(note)}</p>` : ""}
      ${
        st.invited.length
          ? `<h3 style="margin:0 0 6px;font-size:14px">Who was on the call</h3>
             <div class="stack" style="gap:4px" id="spkHere">
               ${st.invited.map((p) => `<sl-checkbox value="${esc(key(p))}" ${on(p) ? "checked" : ""}>${esc(who(p))}${[p.role, p.company].filter(Boolean).length ? ` <span class="muted">· ${esc([p.role, p.company].filter(Boolean).join(", "))}</span>` : ""}</sl-checkbox>`).join("")}
             </div>`
          : `<p class="muted" style="margin-top:0">This call isn't linked to a calendar event, so type each name.</p>`
      }
      <h3 style="margin:16px 0 6px;font-size:14px">Voices</h3>
      ${
        st.voices.length
          ? st.voices
              .map(
                (v, i) => `<div style="margin-bottom:12px">
                  <sl-input size="small" data-voice="${esc(v.label)}" value="${esc(v.named ? v.label : "")}" placeholder="${esc(v.label)}" list="spkNames" label="${esc(v.label)} · ${v.words.toLocaleString()} words"></sl-input>
                  ${v.sample ? `<div class="muted small" style="margin-top:3px">“${esc(v.sample)}…”</div>` : ""}
                </div>`,
              )
              .join("")
          : `<p class="muted">No one else's lines in this transcript.</p>`
      }
      ${names.length ? `<p class="muted small" style="margin:0">Names to use: ${names.map(esc).join(", ")}</p>` : ""}
      ${
        st.voices.filter((v) => !v.named).length === 1 && names.length > 1
          ? `<p class="muted small">The other voices haven't been told apart yet. Save who was on the call, then use Transcribe the audio on the computer that recorded it.</p>`
          : ""
      }
      <sl-button slot="footer" id="spkCancel">Close</sl-button>
      <sl-button slot="footer" id="spkAsk"><sl-icon slot="prefix" name="stars"></sl-icon>Work it out from the call</sl-button>
      <sl-button slot="footer" variant="primary" id="spkSave">Save</sl-button>`;
    dlg.querySelector("#spkCancel").onclick = () => dlg.hide();
    const send = async (ask, btn) => {
      const boxes = [...dlg.querySelectorAll("#spkHere sl-checkbox")];
      const names = {};
      for (const el of dlg.querySelectorAll("sl-input[data-voice]")) {
        const v = el.value.trim();
        if (v && v !== el.dataset.voice) names[el.dataset.voice] = v;
      }
      btn.loading = true;
      try {
        const r = await api(`/meetings/${m.id}/speakers`, {
          method: "POST",
          body: JSON.stringify({ ...(boxes.length ? { attended: boxes.filter((b) => b.checked).map((b) => b.value) } : {}), names, ask }),
        });
        st = r.state;
        if (!ask) {
          dlg.hide();
          notify("Speakers saved.", "success");
          return;
        }
        draw(r.reason || (r.named.length ? `Named ${r.named.map((n) => `${n.label} as ${n.name}`).join(", ")}.${r.unsure.length ? ` Not sure about ${r.unsure.join(", ")}: name them below if you know.` : ""}` : "Couldn't tell who is who from what was said. Name them below if you know."));
      } catch (err) {
        btn.loading = false;
        notify(err.message, "danger");
      }
    };
    dlg.querySelector("#spkAsk").onclick = (e) => send(true, e.currentTarget);
    dlg.querySelector("#spkSave").onclick = (e) => send(false, e.currentTarget);
  };
  dlg.addEventListener("sl-after-hide", (e) => e.target === dlg && route());
  draw();
  await dlg.updateComplete; // a dialog shown before its first draw stays closed
  dlg.show();
}

// One call that was captured twice: pick the other capture and put them together.
async function mergeCaptureDialog(m) {
  const { candidates } = await api(`/meetings/${m.id}/merge-candidates`);
  document.getElementById("capMergeDlg")?.remove();
  const when = (o) => new Date(o.started_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const dlg = document.createElement("sl-dialog");
  dlg.id = "capMergeDlg";
  dlg.label = "Merge with another capture";
  dlg.innerHTML = candidates.length
    ? `<p class="muted" style="margin-top:0">Use this when one call was captured twice. The capture with the audio or the fuller transcript is kept.
        It takes the other one's calendar event, people, captions, summary and notes Doc where it has none, and the other capture is removed.</p>
      <sl-select id="capMergeWith" label="Same call as" placeholder="Choose a capture" hoist>
        ${candidates.map((o) => `<sl-option value="${o.id}">${esc(o.title || "Untitled")} · ${esc(when(o))}${o.sameTime ? " · same time" : ""}</sl-option>`).join("")}
      </sl-select>
      <sl-button slot="footer" id="capMergeCancel">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" id="capMergeGo">Merge</sl-button>`
    : `<p class="muted" style="margin-top:0">No other capture from around the same time to merge with.</p>
      <sl-button slot="footer" id="capMergeCancel">Close</sl-button>`;
  document.body.appendChild(dlg);
  const same = candidates.filter((o) => o.sameTime);
  if (same.length === 1) dlg.querySelector("#capMergeWith").value = same[0].id;
  dlg.querySelector("#capMergeCancel").onclick = () => dlg.hide();
  const go = dlg.querySelector("#capMergeGo");
  if (go)
    go.onclick = async () => {
      const other = dlg.querySelector("#capMergeWith").value;
      if (!other) return;
      go.loading = true;
      try {
        const r = await api(`/meetings/${m.id}/merge`, { method: "POST", body: JSON.stringify({ other }) });
        dlg.hide();
        notify(r.took.length ? `Merged. Added: ${r.took.join(", ")}.` : "Merged.", "success");
        if (location.hash.startsWith(`#/m/${r.kept}`)) route();
        else location.hash = `#/m/${r.kept}`;
      } catch (err) {
        go.loading = false;
        notify(err.message, "danger");
      }
    };
  await dlg.updateComplete;
  dlg.show();
}

async function runAction(action, m, opts) {
  try {
    if (action === "open") return void (location.hash = `#/m/${m.id}`);
    if (action === "drive") return void window.open(m.saved?.notesUrl, "_blank", "noopener");
    if (action === "txt") return void (location.href = `/api/meetings/${m.id}/export.txt`);
    if (action === "md") return void (location.href = `/api/meetings/${m.id}/export.md`);
    if (action === "md-notes") return void (location.href = `/api/meetings/${m.id}/export.md?transcript=0`);
    if (action === "copy-notes") return copyFrom(m, "notes");
    if (action === "copy-transcript") return copyFrom(m, "transcript");
    if (action === "merge") return mergeCaptureDialog(m);
    if (action === "speakers") return speakersDialog(m);
    if (action === "retranscribe") {
      await api(`/meetings/${m.id}/retranscribe`, { method: "POST", body: "{}" });
      notify("Re-transcribing the audio. This takes a few minutes for a long call.");
    } else if (action === "summary") {
      notify("Writing the summary…");
      const r = await api(`/meetings/${m.id}/process`, { method: "POST", body: JSON.stringify(opts?.from ? { from: opts.from } : {}) });
      const s = r.summary || {};
      if (s.tldr || s.headline) notify("Summary updated.", "success");
      else notify(s.error || s.notice || "No summary was written.", s.error ? "danger" : "warning");
    } else if (action === "save-notes" || action === "save-audio" || action === "save-both") {
      const notes = action !== "save-audio";
      const audio = action !== "save-notes";
      const r = await api(`/meetings/${m.id}/save`, { method: "POST", body: JSON.stringify({ notes, audio }) });
      const what = notes && audio ? "Notes and audio" : notes ? "Notes" : "Audio";
      if (r.error) notify(/^Audio not saved/.test(r.error) && notes ? `Notes saved to Drive. ${r.error}` : `Not saved: ${r.error}`, "danger");
      else notify(`${what} saved to Drive.`, "success");
    } else if (action === "send") {
      const r = await api(`/meetings/${m.id}/send`, { method: "POST", body: "{}" });
      if (r.ok) notify("Sent.", "success");
      else notify(`Not sent: ${r.error}`, "danger");
    } else if (action === "delete") {
      const label = m.title || `Untitled ${noun(m)}`;
      if (!confirm(`Delete “${label}”?\n\nThe transcript, audio, action items and search entries go with it. Copies already saved to Drive stay there. This cannot be undone.`)) return;
      await api(`/meetings/${m.id}`, { method: "DELETE" });
      notify("Deleted.");
      if (location.hash.startsWith("#/m/")) return void (location.hash = "#/");
    }
    route();
  } catch (err) {
    notify(err.message, "danger");
  }
}

function actionMenu(m, { compact = true } = {}) {
  const hasAudio = m.hasAudio ?? m.audioTracks?.some((t) => t.bytes > 0);
  return `<sl-dropdown placement="bottom-end" hoist data-menu="${esc(m.id)}">
    ${
      compact
        ? `<sl-icon-button slot="trigger" name="three-dots" label="Actions for ${esc(m.title || `this ${noun(m)}`)}"></sl-icon-button>`
        : `<sl-button slot="trigger" caret>More</sl-button>`
    }
    <sl-menu>
      ${compact ? `<sl-menu-item value="open"><sl-icon slot="prefix" name="box-arrow-up-right"></sl-icon>Open</sl-menu-item>` : ""}
      <sl-menu-item value="retranscribe" ${hasAudio ? "" : "disabled"}><sl-icon slot="prefix" name="soundwave"></sl-icon>Transcribe the audio</sl-menu-item>
      <sl-menu-item value="summary"><sl-icon slot="prefix" name="stars"></sl-icon>Regenerate summary</sl-menu-item>
      <sl-menu-item value="save-notes"><sl-icon slot="prefix" name="file-earmark-text"></sl-icon>Save notes to Drive</sl-menu-item>
      <sl-menu-item value="save-audio" ${hasAudio ? "" : "disabled"}><sl-icon slot="prefix" name="cloud-upload"></sl-icon>Save audio to Drive</sl-menu-item>
      ${hookOn ? `<sl-menu-item value="send"><sl-icon slot="prefix" name="send"></sl-icon>Send to app again</sl-menu-item>` : ""}
      <sl-menu-item value="drive" ${m.saved?.notesUrl ? "" : "disabled"}><sl-icon slot="prefix" name="google"></sl-icon>Open notes in Drive</sl-menu-item>
      <sl-menu-item value="copy-notes"><sl-icon slot="prefix" name="clipboard"></sl-icon>Copy notes</sl-menu-item>
      <sl-menu-item value="copy-transcript"><sl-icon slot="prefix" name="clipboard"></sl-icon>Copy transcript</sl-menu-item>
      <sl-menu-item value="md-notes"><sl-icon slot="prefix" name="markdown"></sl-icon>Download notes (.md)</sl-menu-item>
      <sl-menu-item value="md"><sl-icon slot="prefix" name="markdown"></sl-icon>Download notes and transcript (.md)</sl-menu-item>
      <sl-menu-item value="txt"><sl-icon slot="prefix" name="download"></sl-icon>Download everything as text (.txt)</sl-menu-item>
      <sl-divider></sl-divider>
      <sl-menu-item value="merge"><sl-icon slot="prefix" name="union"></sl-icon>Merge with another capture…</sl-menu-item>
      <sl-menu-item value="delete"><sl-icon slot="prefix" name="trash"></sl-icon>Delete…</sl-menu-item>
    </sl-menu>
  </sl-dropdown>`;
}

function wireMenus(byId) {
  for (const dd of view.querySelectorAll("[data-menu]")) {
    dd.addEventListener("sl-select", (e) => runAction(e.detail.item.value, byId(dd.dataset.menu)));
  }
}

// ------------------------------------------------------------ captures list

let listFilter = "all";
// The list's sort and which columns show are remembered in this browser.
const stored = (k, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? fallback;
  } catch {
    return fallback;
  }
};
let listSort = stored("cn.list.sort", { key: "when", dir: -1 }); // newest first
// Shown to start with: what fits the page without scrolling sideways.
let hiddenCols = new Set(stored("cn.list.hidden", ["length", "audio", "summary", "drive"]));
let sourceFilter = "all";
let listPage = 0; // which 50 are showing
const PAGE_SIZE = 50;
// A plain label for list rows: hundreds of full components made the page slow to draw.
const pill = (text, variant = "neutral") => `<span class="pill pill-${variant}">${esc(text)}</span>`;

// Where a capture came from. Calls have attendees; the rest don't.
const SOURCES = {
  google_meet: "Google Meet",
  zoom: "Zoom",
  teams: "Microsoft Teams",
  youtube: "YouTube",
  web: "Other websites",
};
const CALLS = ["google_meet", "zoom", "teams"];
const isCallCapture = (m) => CALLS.includes(m.platform);
const sourceOf = (m) => (SOURCES[m.platform] && m.platform !== "web" ? SOURCES[m.platform] : "Website");
const noun = (m) => (isCallCapture(m) ? "meeting" : "capture");

/** Your own notes on a capture: what you typed or marked during the call. */
const myNotesHtml = (notes) => `
  <h2 style="margin:0 0 4px">Your notes</h2>
  <p class="muted small" style="margin:0 0 8px">Typed or marked during the call, or added here. Private: they steer the summary but are never quoted in it, in the saved Doc or in the follow-up email.</p>
  ${notes
    .map(
      (n) => `<div class="row" style="gap:8px;align-items:baseline;padding:3px 0">
        <span style="flex:0 0 52px">${n.atMs != null ? citeLink(n.atMs) : ""}</span>
        <span style="flex:1 1 auto">${n.text ? esc(n.text) : `<span class="muted">Marked this moment</span>`}</span>
        <button type="button" class="dots" data-note="${esc(n.id)}" title="Remove this note" aria-label="Remove this note">×</button>
      </div>`,
    )
    .join("")}
  <form class="row" id="mynoteadd" style="margin-top:10px;gap:8px">
    <sl-input size="small" placeholder="Add a note" style="flex:1" required></sl-input>
    <sl-button size="small" type="submit">Add</sl-button>
  </form>`;

function wireMyNotes(m) {
  const box = document.getElementById("mynotes");
  if (!box) return;
  const redraw = (notes) => {
    box.innerHTML = myNotesHtml(notes);
    wire();
  };
  const wire = () => {
    for (const b of box.querySelectorAll("[data-note]"))
      b.onclick = async () => redraw(await api(`/meetings/${m.id}/notes/${encodeURIComponent(b.dataset.note)}`, { method: "DELETE" }));
    const form = box.querySelector("#mynoteadd");
    if (form)
      form.onsubmit = async (e) => {
        e.preventDefault();
        const text = form.querySelector("sl-input").value.trim();
        if (text) redraw(await api(`/meetings/${m.id}/notes`, { method: "POST", body: JSON.stringify({ text }) }));
      };
  };
  wire();
}

// ------------------------------------------------------------------ before a call

const callTime = (t) => {
  const d = new Date(t);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  return `${day}, ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
};
const briefHref = (id) => `#/brief/${encodeURIComponent(id)}`;
const comingUp = { at: 0, list: [] };
/** What a brief has to offer, in a few words, for a list of coming calls. */
const briefHint = (b) =>
  b.basis === "none"
    ? "No earlier call with these people"
    : [b.lastAt ? `last held ${new Date(b.lastAt).toLocaleDateString([], { day: "numeric", month: "short" })}` : "", b.openSteps ? `${b.openSteps} open next step${b.openSteps === 1 ? "" : "s"}` : "no open next steps"].filter(Boolean).join(" · ");

/** Calls coming up, each a link to its brief. Nothing at all when the calendar has none. */
function comingUpHtml(all) {
  const coming = (all || []).filter((b) => !b.hidden);
  const hidden = (all || []).length - coming.length;
  if (!coming.length && !hidden) return "";
  // With everything hidden, one quiet line is left so it can be undone.
  if (!coming.length) return `<p class="muted small" style="margin:0 0 14px">${hidden} upcoming call${hidden === 1 ? "" : "s"} hidden · <a href="#" data-unhide-briefs>Show</a></p>`;
  return `<section class="panel" style="margin-bottom:18px">
    <h2 style="margin:0 0 8px">Coming up</h2>
    ${coming
      .slice(0, 4)
      .map(
        (b) => `<div class="row" style="gap:12px;align-items:baseline;padding:4px 0">
          <span class="muted small" style="flex:0 0 150px">${b.start_at <= Date.now() ? "Now" : callTime(b.start_at)}</span>
          <a href="${briefHref(b.id)}" style="flex:0 1 auto"><b>${esc(b.title)}</b></a>
          <span class="muted small" style="flex:1 1 200px">${esc(briefHint(b))}</span>
          <a href="${briefHref(b.id)}" class="small">Brief</a>
          <a href="#" class="small muted" data-hide-brief="${esc(b.id)}" title="Take this call off the list">Hide</a>
          ${b.series ? `<a href="#" class="small muted" data-hide-series="${b.series.id}" title="Never list calls of ${esc(b.series.name)} here">Always hide</a>` : ""}
        </div>`,
      )
      .join("")}
    ${hidden ? `<p class="muted small" style="margin:8px 0 0">${hidden} hidden · <a href="#" data-unhide-briefs>Show</a></p>` : ""}
  </section>`;
}

// Hide and Show on the Coming up list. The list is redrawn from the answer.
document.addEventListener("click", async (e) => {
  const a = e.target.closest?.("[data-hide-brief], [data-hide-series], [data-unhide-briefs]");
  if (!a) return;
  e.preventDefault();
  try {
    if (a.dataset.unhideBriefs !== undefined) await api("/briefs/unhide", { method: "POST", body: "{}" });
    else await api("/briefs/hide", { method: "POST", body: JSON.stringify(a.dataset.hideSeries ? { seriesId: Number(a.dataset.hideSeries) } : { eventId: a.dataset.hideBrief }) });
    comingUp.list = await api("/briefs?days=7&hidden=1");
    comingUp.at = Date.now();
    const box = document.getElementById("comingup");
    if (box) box.innerHTML = comingUpHtml(comingUp.list);
  } catch (err) {
    notify(err.message, "danger");
  }
});

/** Notes text whose [mm:ss] times open another capture's transcript at that line. */
const citedTo = (text, meetingId) =>
  esc(text).replace(/\s*\[(\d{1,3}:\d{2})\]/g, (_, at) => ` <a class="cite" href="#/m/${esc(meetingId)}/transcript?at=${clockMs(at)}" title="Open the transcript at this line">${clock(clockMs(at))}</a>`);

async function renderBrief(eventId) {
  view.innerHTML = loading("Putting the brief together…");
  const b = await api(`/briefs/${encodeURIComponent(eventId)}`);
  const others = b.people.filter((p) => !p.self);
  const points = (title, items) =>
    items?.length ? `<h3>${title}</h3><ul class="points">${items.map((p) => `<li>${citedTo(p, b.last.id)}</li>`).join("")}</ul>` : "";
  const basis =
    b.basis === "series"
      ? `Part of <a href="#/meetings/${b.series.id}">${esc(b.series.name)}</a>, captured ${b.series.count} time${b.series.count === 1 ? "" : "s"}.`
      : b.basis === "people"
        ? "Not a recurring meeting ClearNote knows, so this draws on your earlier calls with the same people."
        : "ClearNote has no earlier call with these people, so there is no history to bring.";
  view.innerHTML = `
    <a href="#/" class="small">← Captures</a>
    <div class="mhead">
      <div style="flex:1 1 300px">
        <h1 style="margin:0">${esc(b.event.title)}</h1>
        <p class="sub" style="margin:4px 0 0">${callTime(b.event.start_at)} to ${new Date(b.event.end_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · ${basis}</p>
      </div>
      <div class="row">
        <sl-button id="bcopy"><sl-icon slot="prefix" name="clipboard"></sl-icon>Copy as Markdown</sl-button>
        ${b.event.link ? `<sl-button href="${esc(b.event.link)}" target="_blank" rel="noreferrer"><sl-icon slot="prefix" name="calendar-event"></sl-icon>Open in Calendar</sl-button>` : ""}
      </div>
    </div>
    ${b.captured ? `<sl-alert variant="primary" open style="margin:12px 0"><sl-icon slot="icon" name="info-circle"></sl-icon>This call has been captured. <a href="#/m/${esc(b.captured)}">Open the capture</a></sl-alert>` : ""}
    <div class="grid" style="margin-top:12px">
      <div class="stack">
        ${
          b.openSteps.length || b.olderOpen > 0
            ? `<section class="panel" id="bopen">
                <h2 style="margin:0 0 4px">Open next steps</h2>
                <p class="muted small" style="margin:0 0 8px">${
                  b.openSteps.length ? "From the last two calls, plus older ones a later call said were still open. Tick off what is done." : "Nothing open from the last two calls."
                }</p>
                ${b.openSteps
                  .map(
                    (a) => `<div class="ai-item" data-id="${a.id}">
                      <sl-checkbox></sl-checkbox>
                      <div><div class="txt">${a.owner ? `<b>${esc(a.owner)}:</b> ` : ""}${esc(a.text)}${a.due ? ` <span class="muted">(due ${esc(a.due)})</span>` : ""}</div>
                        <div class="muted small">From <a href="#/m/${esc(a.meeting_id)}">${shortDay(a.capturedAt)}</a>${
                          a.followup ? ` · <b>${STEP_STATUS[a.followup.status] || "Came up"}</b>${a.followup.note ? `: ${esc(a.followup.note)}` : ""}` : ""
                        }</div></div>
                    </div>`,
                  )
                  .join("")}
                ${
                  b.olderOpen > 0
                    ? `<p class="muted small" style="margin:10px 0 0">${b.olderOpen} older next step${b.olderOpen === 1 ? " is" : "s are"} not ticked off${
                        b.series ? `: <a href="#/meetings/${b.series.id}">see them all</a>` : ""
                      }.</p>`
                    : ""
                }
              </section>`
            : ""
        }
        ${
          b.last
            ? `<section class="panel">
                <h2 style="margin:0 0 4px">Last time</h2>
                <p class="muted small" style="margin:0 0 8px"><a href="#/m/${esc(b.last.id)}">${dayOf(b.last.started_at)}${b.last.title && b.last.title !== b.event.title ? ` · ${esc(b.last.title)}` : ""}</a></p>
                ${b.last.headline ? `<p style="margin:0 0 6px"><b>${esc(b.last.headline)}</b></p>` : ""}
                ${b.last.tldr ? `<p style="margin:0">${esc(b.last.tldr)}</p>` : ""}
                ${!b.last.headline && !b.last.tldr ? `<p class="muted" style="margin:0">That capture has no summary.</p>` : ""}
                ${points("Decided", b.last.decisions)}
                ${points("Raised, not decided", b.last.proposals)}
                ${points("Left open", b.last.open_questions)}
                ${b.last.next_meeting ? `<p style="margin:12px 0 0"><b>Agreed for this call:</b> ${esc(b.last.next_meeting)}</p>` : ""}
              </section>`
            : ""
        }
        ${
          b.earlier.length
            ? `<section class="panel">
                <h2 style="margin:0 0 8px">Before that</h2>
                ${b.earlier.map((c) => `<p style="margin:0 0 6px"><a href="#/m/${esc(c.id)}">${shortDay(c.started_at)}</a> <span class="muted">${esc(c.about || c.title || "")}</span></p>`).join("")}
              </section>`
            : ""
        }
        ${b.event.description ? `<section class="panel"><h2 style="margin:0 0 8px">From the invitation</h2><div class="mailbody">${esc(b.event.description.replace(/<[^>]+>/g, " "))}</div></section>` : ""}
      </div>
      <aside class="stack">
        <section class="panel">
          <h2 style="margin:0 0 8px">Who is coming</h2>
          ${
            others.length
              ? others
                  .map((p) => {
                    const about = [p.person?.role, p.person?.company].filter(Boolean).join(", ");
                    return `<div style="margin:0 0 12px">
                      <div>${p.person ? `<a href="#/people/${p.person.id}"><b>${esc(p.name)}</b></a>` : `<b>${esc(p.name)}</b>`}${p.response === "declined" ? ` <span class="muted small">declined</span>` : ""}</div>
                      ${about ? `<div class="small">${esc(about)}</div>` : ""}
                      <div class="muted small">${
                        p.person?.calls ? `${p.person.calls} call${p.person.calls === 1 ? "" : "s"} together, last ${shortDay(p.person.lastAt)}` : "No call with them captured yet"
                      }</div>
                      ${p.person?.notes ? `<div class="small" style="margin-top:4px">${esc(p.person.notes)}</div>` : ""}
                    </div>`;
                  })
                  .join("")
              : `<p class="muted" style="margin:0">The invitation lists nobody else.</p>`
          }
        </section>
      </aside>
    </div>`;
  document.getElementById("bcopy").onclick = async () => {
    await navigator.clipboard.writeText(b.markdown);
    notify("Brief copied as Markdown.", "success");
  };
  document.getElementById("bopen")?.addEventListener("sl-change", async (e) => {
    const row = e.target.closest(".ai-item");
    if (!row) return;
    row.classList.toggle("done", e.target.checked);
    await api(`/action-items/${row.dataset.id}`, { method: "PATCH", body: JSON.stringify({ done: e.target.checked }) });
  });
}

async function renderList({ q, tag: tagName, person } = {}) {
  view.innerHTML = loading("Loading captures…");
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (tagName) params.set("tag", tagName);
  if (person) params.set("person", person);
  const [all, everyone] = await Promise.all([api(`/meetings?${params}`), api("/people?sort=meetings")]);
  // The next few calls this week, each with its brief. Not on a search or a filter.
  // Shown from the last answer at once and refreshed behind the list, so the list never waits for it.
  const showComing = !(q || tagName || person);
  if (showComing && Date.now() - comingUp.at > 60_000) {
    comingUp.at = Date.now();
    api("/briefs?days=7&hidden=1")
      .then((list) => {
        comingUp.list = list;
        const box = document.getElementById("comingup");
        if (box) box.innerHTML = comingUpHtml(list);
      })
      .catch(() => {});
  }
  const picked = person ? person.split(",") : [];

  const title = q ? `Results for “${esc(q)}”` : tagName ? `Tagged “${esc(tagName)}” <a href="#/" class="small">clear</a>` : "Captures";
  const peoplePicker = everyone.length
    ? `<sl-select id="pfilter" multiple clearable size="small" placeholder="Filter by people" max-options-visible="2" value="${esc(picked.join(" "))}" style="min-width:240px" hoist>
        ${everyone.map((p) => `<sl-option value="${p.id}">${esc(p.name)} (${p.meetings})</sl-option>`).join("")}
      </sl-select>`
    : "";
  if (!all.length && picked.length) {
    view.innerHTML = `<h1>Captures</h1><div class="row" style="margin-bottom:12px">${peoplePicker}</div>
      <div class="empty"><b>No meetings with everyone you picked.</b><br/>Remove someone from the filter.</div>`;
    wirePeopleFilter();
    return;
  }
  if (!all.length) {
    view.innerHTML = `<h1>${title}</h1><div class="empty">${
      q || tagName
        ? "<b>Nothing matched.</b><br/>Try another term."
        : `<b>Nothing captured yet.</b><br/>Join a Google Meet, Zoom or Teams call in Chrome with the extension installed, or click the
           ClearNote icon on a YouTube video or any page playing sound. The transcript lands here when it ends.`
    }</div>`;
    return;
  }

  const filters = {
    all: ["All", () => true],
    audio: ["With audio", (m) => m.hasAudio],
    unsaved: ["Not saved", (m) => !m.saved?.savedAt && !m.gemini_doc_id],
    problems: ["Problems", (m) => m.audioStatus === "failed" || m.status === "failed" || m.saved?.error],
  };
  // Sources offered: the usual ones, plus any others actually captured.
  const sourceKeys = Object.keys(SOURCES);
  const bySource = (m) =>
    sourceFilter === "all" ||
    (sourceFilter === "calls" ? isCallCapture(m) : (SOURCES[m.platform] ? m.platform : "web") === sourceFilter);
  // One line per capture, like a spreadsheet: every cell is cut off with "…"
  // (hover shows the rest), and any column sorts.
  const about = (m) => m.summary?.headline || m.summary?.tldr || "";
  const peopleOf = (m) => (!isCallCapture(m) ? [] : m.people?.length ? m.people.map((p) => p.name) : m.participants || []);
  const cols = [
    ["title", "Capture", (m) => (m.title || "").toLowerCase(), 210],
    ["about", "Description", (m) => about(m).toLowerCase(), 190],
    ["source", "Source", (m) => sourceOf(m), 124],
    ["when", "When", (m) => m.started_at || 0, 178],
    ["length", "Length", (m) => (m.ended_at ? m.ended_at - m.started_at : 0), 92],
    ["people", "People", (m) => peopleOf(m).join(", ").toLowerCase(), 180],
    ["transcript", "Transcript", (m) => statusOf(m).transcript[0], 148],
    ["audio", "Audio", (m) => (m.hasAudio ? 1 : 0), 100],
    ["summary", "Summary", (m) => statusOf(m).summary[0], 88],
    ["drive", "Drive", (m) => statusOf(m).drive[0], 124],
  ];
  // The capture's name always shows; the rest can be switched off.
  const visible = cols.filter((c) => c[0] === "title" || !hiddenCols.has(c[0]));
  // One column takes up the slack: the description, or the name without it.
  const flex = visible.some((c) => c[0] === "about") ? "about" : "title";
  const tableMin = visible.reduce((n, c) => n + c[3], 0) + 44;
  const columnPicker = `<sl-dropdown id="colpick" hoist stay-open-on-select>
      <sl-button slot="trigger" size="small" caret>Columns</sl-button>
      <sl-menu>${cols
        .filter((c) => c[0] !== "title")
        .map((c) => `<sl-menu-item type="checkbox" value="${c[0]}" ${hiddenCols.has(c[0]) ? "" : "checked"}>${c[1]}</sl-menu-item>`)
        .join("")}</sl-menu>
    </sl-dropdown>`;
  const sortBy = (cols.find((c) => c[0] === listSort.key) || cols[3])[2];
  const shown = all
    .filter((m) => filters[listFilter][1](m) && bySource(m))
    .sort((a, b) => {
      const x = sortBy(a);
      const y = sortBy(b);
      const blank = (v) => v === "" || v === 0;
      // Blanks go last whichever way the column is sorted.
      if (blank(x) !== blank(y)) return blank(x) ? 1 : -1;
      if (x !== y) return (x < y ? -1 : 1) * listSort.dir;
      return (b.started_at || 0) - (a.started_at || 0); // ties: newest first
    });
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  listPage = Math.min(listPage, pages - 1);
  const pageRows = shown.slice(listPage * PAGE_SIZE, (listPage + 1) * PAGE_SIZE);
  const counts = (k) => all.filter((m) => (k === "calls" ? isCallCapture(m) : (SOURCES[m.platform] ? m.platform : "web") === k)).length;
  const sourcePicker = `<sl-select id="sfilter" size="small" value="${sourceFilter}" style="min-width:200px" hoist>
      <sl-option value="all">All sources (${all.length})</sl-option>
      <sl-option value="calls">All calls (${counts("calls")})</sl-option>
      ${sourceKeys.map((k) => `<sl-option value="${k}">${SOURCES[k]} (${counts(k)})</sl-option>`).join("")}
    </sl-select>`;

  view.innerHTML = `
    <div id="comingup">${showComing ? comingUpHtml(comingUp.list) : ""}</div>
    <div class="row" style="align-items:flex-end;margin-bottom:16px">
      <div style="flex:1 1 300px">
        <h1>${title}</h1>
        <p class="sub" style="margin:0">${all.length} capture${all.length === 1 ? "" : "s"}${
          shown.length !== all.length ? `, ${shown.length} shown` : ""
        }. Open one, or use ⋯ to redo a step.</p>
      </div>
      ${sourcePicker}
      ${peoplePicker}
      ${columnPicker}
      <sl-radio-group id="filter" value="${listFilter}" size="small">
        ${Object.entries(filters).map(([k, [label]]) => `<sl-radio-button value="${k}">${label}</sl-radio-button>`).join("")}
      </sl-radio-group>
    </div>
    <div class="tablebox">
      <table class="meetings" style="min-width:${tableMin}px">
        <colgroup>
          ${visible.map((c) => (c[0] === flex ? `<col>` : `<col style="width:${c[3]}px">`)).join("")}<col style="width:44px">
        </colgroup>
        <thead><tr>
          ${visible
            .map(
              ([key, label]) =>
                `<th data-sort="${key}" aria-sort="${listSort.key === key ? (listSort.dir > 0 ? "ascending" : "descending") : "none"}"><button type="button">${label}<span class="arrow">${listSort.key === key ? (listSort.dir > 0 ? "↑" : "↓") : ""}</span></button></th>`,
            )
            .join("")}<th><span class="sr">Actions</span></th>
        </tr></thead>
        <tbody>
          ${
            shown.length
              ? pageRows
                  .map((m) => {
                    const st = statusOf(m);
                    const title = m.title || `Untitled ${noun(m)}`;
                    const who = peopleOf(m);
                    const cell = {
                      title: `<td title="${esc(title)}"><a class="mtitle" href="#/m/${esc(m.id)}">${esc(title)}</a></td>`,
                      about: `<td class="muted" title="${esc(about(m))}">${about(m) ? esc(about(m)) : "—"}</td>`,
                      source: `<td>${pill(sourceOf(m), "neutral")}</td>`,
                      when: `<td title="${m.sync_device ? `Captured on ${esc(m.sync_device)}` : ""}">${when(m.started_at)}</td>`,
                      length: `<td class="muted">${duration(m) || "—"}</td>`,
                      people: `<td title="${esc(who.join(", "))}">${
                        !who.length
                          ? `<span class="muted">—</span>`
                          : m.people?.length && isCallCapture(m)
                            ? m.people.slice(0, 3).map((p) => `<a href="#/people/${p.id}" class="plink">${esc(p.name)}</a>`).join(", ") +
                              (m.people.length > 3 ? ` <span class="muted">+${m.people.length - 3}</span>` : "")
                            : esc(who.slice(0, 3).join(", "))
                      }</td>`,
                      transcript: `<td>${pill(...st.transcript)}</td>`,
                      audio: `<td>${m.hasAudio ? pill("Recorded", "neutral") : `<span class="muted">—</span>`}</td>`,
                      summary: `<td>${pill(...st.summary)}</td>`,
                      drive: `<td>${m.saved?.error ? `<sl-tooltip content="${esc(m.saved.error)}">${pill(...st.drive)}</sl-tooltip>` : pill(...st.drive)}</td>`,
                    };
                    return `<tr>${visible.map((c) => cell[c[0]]).join("")}<td class="act"><button type="button" class="dots" data-more="${esc(m.id)}" aria-label="Actions for ${esc(title)}">⋯</button></td></tr>`;
                  })
                  .join("")
              : `<tr><td colspan="${visible.length + 1}" class="muted" style="padding:24px 16px">Nothing in this view.</td></tr>`
          }
        </tbody>
      </table>
    </div>
    ${
      pages > 1
        ? `<div class="row pager">
             <span class="muted small">${listPage * PAGE_SIZE + 1}–${Math.min(shown.length, (listPage + 1) * PAGE_SIZE)} of ${shown.length}</span>
             <span class="spacer"></span>
             <sl-button size="small" data-page="${listPage - 1}" ${listPage === 0 ? "disabled" : ""}>Previous</sl-button>
             <span class="muted small">Page ${listPage + 1} of ${pages}</span>
             <sl-button size="small" data-page="${listPage + 1}" ${listPage >= pages - 1 ? "disabled" : ""}>Next</sl-button>
           </div>`
        : ""
    }`;

  for (const b of view.querySelectorAll("[data-page]"))
    b.addEventListener("click", () => {
      listPage = Number(b.dataset.page);
      route();
      window.scrollTo({ top: 0 });
    });
  // A row's menu is only built when its ⋯ is clicked.
  for (const b of view.querySelectorAll("[data-more]"))
    b.addEventListener("click", async () => {
      const m = all.find((x) => x.id === b.dataset.more);
      const holder = b.parentElement;
      holder.innerHTML = actionMenu(m);
      const dd = holder.querySelector("sl-dropdown");
      dd.addEventListener("sl-select", (e) => runAction(e.detail.item.value, m));
      await customElements.whenDefined("sl-dropdown");
      await dd.updateComplete;
      dd.show();
    });
  document.getElementById("filter").addEventListener("sl-change", (e) => {
    listFilter = e.target.value;
    listPage = 0;
    route();
  });
  // Columns: tick the ones to show. The menu stays open; the table is
  // redrawn when it closes.
  const pick = document.getElementById("colpick");
  pick.addEventListener("sl-select", (e) => {
    const key = e.detail.item.value;
    e.detail.item.checked ? hiddenCols.delete(key) : hiddenCols.add(key);
    localStorage.setItem("cn.list.hidden", JSON.stringify([...hiddenCols]));
  });
  pick.addEventListener("sl-after-hide", (e) => {
    if (e.target === pick) route();
  });
  view.querySelectorAll("th[data-sort] button").forEach((b) =>
    b.addEventListener("click", () => {
      const key = b.parentElement.dataset.sort;
      // First click: A to Z for text, newest or longest first for the rest.
      listSort = listSort.key === key ? { key, dir: -listSort.dir } : { key, dir: ["when", "length", "audio"].includes(key) ? -1 : 1 };
      localStorage.setItem("cn.list.sort", JSON.stringify(listSort));
      listPage = 0;
      route();
    }),
  );
  document.getElementById("sfilter").addEventListener("sl-change", (e) => {
    sourceFilter = e.target.value;
    listPage = 0;
    route();
  });
  wirePeopleFilter();
  if (all.some((m) => m.status === "processing" || ["recording", "transcribing"].includes(m.audioStatus))) {
    // Only the rows being worked on are watched.
    const busy = new Set(all.filter((m) => m.status === "processing" || ["recording", "transcribing"].includes(m.audioStatus)).map((m) => m.id));
    const sig = (list) => list.filter((m) => busy.has(m.id)).map(busySig).sort().join("|");
    refreshSoon(async () => {
      const r = await api("/meetings");
      return sig(Array.isArray(r) ? r : r.meetings || []);
    }, sig(all));
  }
}

function wirePeopleFilter() {
  const sel = document.getElementById("pfilter");
  if (!sel) return;
  sel.addEventListener("sl-change", () => {
    const ids = (Array.isArray(sel.value) ? sel.value : [sel.value]).filter(Boolean);
    location.hash = ids.length ? `#/?person=${ids.join(",")}` : "#/";
  });
}

let refreshTimer = null;
// While something is being worked on, check quietly in the background and
// redraw the page only once its state has changed: no blinking in between.
// How the audio transcript got its names: captions when there were any,
// otherwise the voices themselves and what was said on the call.
const audioNote = (m) =>
  m.recordType === "merged" && !m.hasCaptions
    ? "ClearNote transcribed the recording. Captions were off, so speakers were told apart by voice and named from what was said; names marked (likely) were worked out, not captured."
    : RECORD_TYPE[m.recordType] || "";
const busySig = (m) => `${m.id}:${m.status}:${m.audioStatus || ""}:${m.recordType || ""}:${m.saved?.savedAt || ""}`;
function refreshSoon(sig, was) {
  clearTimeout(refreshTimer);
  const at = location.hash;
  refreshTimer = setTimeout(async () => {
    if (location.hash !== at) return;
    let now = null;
    try {
      now = await sig();
    } catch {
      /* server restarting: try again */
    }
    if (location.hash !== at) return;
    // Don't yank the page from under someone typing.
    const typing = view.contains(document.activeElement?.closest?.("[contenteditable], sl-input, input, textarea"));
    if (now !== null && now !== was && !typing) route();
    else refreshSoon(sig, was);
  }, 5000);
}

// ----------------------------------------------------------- meeting page

const TX_NAME = { audio: "From audio", captions: "From captions", google: "From Google Meet" };
// What each transcript version is, shown beside the version picker.
const TX_HINTS = {
  audio: (m) => audioNote(m),
  captions: (m) => (m.recordType === "gemini" ? "Written by Google Meet. ClearNote captured none of its own on this call." : "Click a line to fix it. Use the pencil to rename a speaker everywhere."),
  google: () => "Written by Google Meet, from its notes Doc. Times within each few minutes are estimates.",
};
const RECORD_TYPE = {
  merged: "ClearNote transcribed the recording on this computer. Speaker names come from the captions.",
  partial: "ClearNote transcribed the recording for the part of the call it covers; the rest is from captions.",
  captions: "From captions",
  gemini: "From Google Meet",
};

async function renderMeeting(id, tabName = "notes") {
  view.innerHTML = loading("Loading…");
  const m = await api(`/meetings/${id}`);
  const s = m.summary || {};
  const st = statusOf(m);
  const hasAudio = m.hasAudio ?? m.audioTracks?.some((t) => t.bytes > 0);
  const hasSummary = !!(s.tldr || s.headline);

  view.innerHTML = `
    <a href="#/" class="small">← Captures</a>
    <div class="mhead">
      <div class="info">
        <label class="sr" for="mtitle">Title</label>
        <input class="edit-title" id="mtitle" value="${esc(m.title || `Untitled ${noun(m)}`)}" />
        <p class="muted" style="margin:4px 0 8px">${esc(m.platform_label || m.platform)} · ${new Date(m.started_at).toLocaleString([], {
          weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
        })} · ${duration(m)}${m.participants.length ? ` · ${esc(m.participants.join(", "))}` : ""}</p>
        <div class="row">
          ${tag(`Transcript: ${st.transcript[0]}`, st.transcript[1])}
          ${tag(`Summary: ${st.summary[0]}`, st.summary[1])}
          ${tag(m.saved?.savedAt ? `${savedWhat(m.saved)} ${new Date(m.saved.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : m.saved?.error ? "Drive: error" : m.gemini?.url ? "Gemini's notes in Drive" : "Not saved", st.drive[1])}
          ${m.calendarEvent ? tag(`Calendar: ${m.calendarEvent.title}`) : ""}
          ${m.series ? `<a href="#/meetings/${m.series.id}" title="See every ${esc(m.series.name)}">${tag(`Meeting: ${m.series.name}`)}</a>` : ""}
          ${["google_meet", "zoom", "teams"].includes(m.platform) ? `<a href="#" id="mseries" class="small">${m.series ? "change" : "Add to a meeting"}</a>` : ""}
          ${m.tags.map((t) => `<a href="#/tag/${encodeURIComponent(t)}">${tag(t)}</a>`).join("")}
        </div>
        ${m.saved?.error ? `<sl-alert variant="danger" open style="margin-top:10px"><sl-icon slot="icon" name="exclamation-octagon"></sl-icon>Not saved to Drive: ${esc(m.saved.error)}</sl-alert>` : ""}
      </div>
      <div class="row">
        ${m.saved?.notesUrl ? `<sl-button variant="primary" href="${esc(m.saved.notesUrl)}" target="_blank"><sl-icon slot="prefix" name="google"></sl-icon>Open notes in Drive</sl-button>` : ""}
        ${m.gemini?.url ? `<sl-button ${m.saved?.notesUrl ? "" : `variant="primary"`} href="${esc(m.gemini.url)}" target="_blank" rel="noreferrer"><sl-icon slot="prefix" name="google"></sl-icon>Open Gemini notes</sl-button>` : ""}
        ${hasAudio ? `<sl-button data-act="retranscribe"><sl-icon slot="prefix" name="soundwave"></sl-icon>Re-transcribe</sl-button>` : ""}
        <sl-dropdown placement="bottom-start" hoist id="copymenu">
          <sl-button slot="trigger" caret><sl-icon slot="prefix" name="clipboard"></sl-icon>Copy</sl-button>
          <sl-menu>
            <sl-menu-item value="notes">Notes</sl-menu-item>
            <sl-menu-item value="transcript">Transcript</sl-menu-item>
          </sl-menu>
        </sl-dropdown>
        ${
          Object.keys(m.transcripts?.counts || {}).length > 1
            ? `<sl-dropdown placement="bottom-start" hoist id="summenu">
                 <sl-button slot="trigger" caret><sl-icon slot="prefix" name="stars"></sl-icon>${hasSummary ? "Regenerate summary" : "Write summary"}</sl-button>
                 <sl-menu>
                   <sl-menu-label>Write it from which transcript?</sl-menu-label>
                   ${["audio", "captions", "google"]
                     .filter((k) => m.transcripts.counts[k])
                     .map(
                       (k) =>
                         `<sl-menu-item value="${k}">${TX_NAME[k]}<span slot="suffix" class="muted small">${m.transcripts.counts[k].toLocaleString()} words${k === m.transcripts.inUse ? " · in use" : ""}</span></sl-menu-item>`,
                     )
                     .join("")}
                 </sl-menu>
               </sl-dropdown>`
            : `<sl-button data-act="summary"><sl-icon slot="prefix" name="stars"></sl-icon>${hasSummary ? "Regenerate summary" : "Write summary"}</sl-button>`
        }
        <sl-dropdown placement="bottom-start" hoist id="savemenu">
          <sl-button slot="trigger" caret><sl-icon slot="prefix" name="cloud-upload"></sl-icon>Save to Drive</sl-button>
          <sl-menu>
            <sl-menu-item value="save-notes">Notes Doc</sl-menu-item>
            <sl-menu-item value="save-audio" ${hasAudio ? "" : "disabled"}>Audio files</sl-menu-item>
            <sl-menu-item value="save-both" ${hasAudio ? "" : "disabled"}>Both</sl-menu-item>
          </sl-menu>
        </sl-dropdown>
        ${m.linked ? `<sl-button href="${esc(m.linked.url)}" target="_blank" rel="noreferrer"><sl-icon slot="prefix" name="box-arrow-up-right"></sl-icon>Open in ${esc(m.linked.name || new URL(m.linked.url).hostname)}</sl-button>` : ""}
        <sl-dropdown placement="bottom-end" hoist id="more">
          <sl-icon-button slot="trigger" name="three-dots" label="More actions"></sl-icon-button>
          <sl-menu>
            <sl-menu-item value="add-note"><sl-icon slot="prefix" name="pencil"></sl-icon>Add a note of your own</sl-menu-item>
            <sl-menu-item value="glossary-check"><sl-icon slot="prefix" name="spellcheck"></sl-icon>Check against the glossary</sl-menu-item>
            <sl-menu-item value="md-notes"><sl-icon slot="prefix" name="markdown"></sl-icon>Download notes (.md)</sl-menu-item>
      <sl-menu-item value="md"><sl-icon slot="prefix" name="markdown"></sl-icon>Download notes and transcript (.md)</sl-menu-item>
      <sl-menu-item value="txt"><sl-icon slot="prefix" name="download"></sl-icon>Download everything as text (.txt)</sl-menu-item>
            <sl-divider></sl-divider>
            <sl-menu-item value="merge"><sl-icon slot="prefix" name="union"></sl-icon>Merge with another capture…</sl-menu-item>
            <sl-menu-item value="delete"><sl-icon slot="prefix" name="trash"></sl-icon>Delete…</sl-menu-item>
          </sl-menu>
        </sl-dropdown>
      </div>
    </div>

    <sl-tab-group id="mtabs" style="margin-top:12px">
      <sl-tab slot="nav" panel="notes">Notes</sl-tab>
      <sl-tab slot="nav" panel="transcript">Transcript</sl-tab>
      <sl-tab slot="nav" panel="audio" ${m.audioTracks?.length || m.driveTracks?.length ? "" : "disabled"}>Audio</sl-tab>
      <sl-tab slot="nav" panel="ask">Ask</sl-tab>

      <sl-tab-panel name="notes">${notesPanel(m)}</sl-tab-panel>
      <sl-tab-panel name="transcript">${transcriptPanel(m)}</sl-tab-panel>
      <sl-tab-panel name="audio">${audioPanel(m)}</sl-tab-panel>
      <sl-tab-panel name="ask">
        <div class="panel stack" id="chat">
          <p class="muted" style="margin:0">Questions are answered from this ${noun(m)}'s transcript only.</p>
          <form id="askf" class="row" style="gap:8px">
            <sl-input name="q" placeholder="What did we decide about pricing?" style="flex:1" label="Ask about this ${noun(m)}"></sl-input>
            <sl-button type="submit" variant="primary" style="align-self:flex-end">Ask</sl-button>
          </form>
        </div>
      </sl-tab-panel>
    </sl-tab-group>`;

  wireMeeting(m);
  const tabs = document.getElementById("mtabs");
  showTab(tabs, tabName);
  tabs.addEventListener("sl-tab-show", (e) => history.replaceState(null, "", `#/m/${m.id}/${e.detail.name}`));
  if (m.status === "processing" || ["recording", "transcribing"].includes(m.audioStatus)) {
    const what = m.audioStatus === "recording" ? "Recording" : m.audioStatus === "transcribing" ? "Transcribing the audio" : "Writing the summary";
    view.querySelector(".mhead")?.insertAdjacentHTML(
      "beforebegin",
      `<div class="busy"><sl-progress-bar indeterminate label="${what}"></sl-progress-bar><span class="muted small">${what}… This page updates by itself when it's done.</span></div>`,
    );
    refreshSoon(async () => busySig(await api(`/meetings/${id}`)), busySig(m));
  }
}

function notesPanel(m) {
  const s = m.summary || {};
  const hasSummary = !!(s.tldr || s.headline);
  const people = (m.spoke || []).map((p) => p.name || p.speaker);
  return `<div class="cols">
    <div class="main stack">
      <section class="panel">
        <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px">
          <h2 style="margin:0">Summary</h2>
          ${
            (m.summaryVersions || []).length > 1
              ? `<sl-select id="sumver" size="small" hoist style="min-width:300px" value="${(m.summaryVersions.find((v) => v.current) || {}).index ?? ""}">
                  ${[...m.summaryVersions]
                    .reverse()
                    .map(
                      (v) => `<sl-option value="${v.index}">${esc(
                        `${v.at ? new Date(v.at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Earlier"} · ${v.source === "gemini" ? "Written by Google Meet (Gemini)" : v.source === "enhanced" ? "Written by ClearNote, from the audio transcript" : v.source === "google" ? "Written by ClearNote, from Google Meet's transcript" : "Written by ClearNote, from captions"}`,
                      )}</sl-option>`,
                    )
                    .join("")}
                </sl-select>`
              : ""
          }
        </div>
        ${
          hasSummary
            ? `${m.summaryStale ? `<sl-alert variant="warning" open style="margin-bottom:10px"><sl-icon slot="icon" name="exclamation-triangle"></sl-icon>${esc(m.summaryStale)} <a href="#" data-act="summary">Regenerate summary</a></sl-alert>` : ""}${s.headline ? `<p style="margin:0 0 6px;font-weight:600">${esc(s.headline)}</p>` : ""}<p style="margin:0">${esc(s.tldr || "")}</p>${
                (m.summaryVersions || []).find((v) => v.current)?.source === "gemini"
                  ? `<p class="muted small" style="margin:8px 0 0">Written by Gemini in Google Meet, at no cost here. Regenerate summary writes ClearNote's own from the transcript, using your AI credits.</p>`
                  : ""
              }`
            : s.error
              ? `<p class="err" style="margin:0">The summary failed: ${esc(s.error)}</p>`
              : `<p class="muted" style="margin:0">No summary yet. ${
                  document.getElementById("ai-state")?.variant === "success"
                    ? "Use Write summary above."
                    : `Add an AI key in <a href="#/settings/ai">Settings › AI</a>, then use Write summary.`
                }</p>`
        }
      </section>
      ${
        s.key_points?.length || s.sections?.length || s.decisions?.length || s.proposals?.length || s.open_questions?.length
          ? `<section class="panel">
              ${s.key_points?.length ? `<h2>Details</h2><ul class="points">${s.key_points.map((p) => `<li>${cited(p)}</li>`).join("")}</ul>` : ""}
              ${(s.sections || []).map((x) => `<h3>${esc(x.title)}</h3><ul class="points">${x.points.map((p) => `<li>${cited(p)}</li>`).join("")}</ul>`).join("")}
              ${s.decisions?.length ? `<h3>Decisions</h3><ul class="points">${s.decisions.map((p) => `<li>${cited(p)}</li>`).join("")}</ul>` : ""}
              ${s.proposals?.length ? `<h3>Raised, not decided</h3><ul class="points">${s.proposals.map((p) => `<li>${cited(p)}</li>`).join("")}</ul>` : ""}
              ${s.open_questions?.length ? `<h3>Open questions</h3><ul class="points">${s.open_questions.map((p) => `<li>${cited(p)}</li>`).join("")}</ul>` : ""}
              ${s.next_meeting ? `<p style="margin:12px 0 0"><b>Next meeting:</b> ${esc(s.next_meeting)}</p>` : ""}
              ${[s.key_points, s.decisions, s.proposals, s.open_questions].flat().some((p) => /\[\d{1,3}:\d{2}\]/.test(p || "")) ? `<p class="muted small" style="margin:12px 0 0">Each time opens the transcript at the line the point rests on.</p>` : ""}
            </section>`
          : ""
      }
      <section class="panel" id="actions">
        <h2>Next steps</h2>
        ${
          m.actionItems.length
            ? m.actionItems
                .map(
                  (a) => `<div class="ai-item ${a.done ? "done" : ""}" data-id="${a.id}">
                    <sl-checkbox ${a.done ? "checked" : ""}></sl-checkbox>
                    <div><div class="txt">${a.owner ? `<b>${esc(a.owner)}:</b> ` : ""}${esc(a.text)}${a.due ? ` <span class="muted">(due ${esc(a.due)})</span>` : ""}${a.at_ms != null ? ` ${citeLink(a.at_ms)}` : ""}</div>
                      ${
                        a.followup
                          ? `<div class="muted small">${STEP_STATUS[a.followup.status] || "Came up"}${a.followup.note ? `: ${esc(a.followup.note)}` : ""}${
                              a.followup.from
                                ? ` · <a href="#/m/${esc(a.followup.from)}/${a.followup.at ? `transcript?at=${clockMs(a.followup.at)}` : "notes"}">per the ${shortDay(a.followup.fromAt)} call</a>`
                                : " · per a later call"
                            }</div>`
                          : ""
                      }</div>
                  </div>`,
                )
                .join("")
            : `<p class="muted" style="margin:0 0 8px">None yet.</p>`
        }
        <form id="add-action" class="row" style="margin-top:10px">
          <sl-input name="text" size="small" placeholder="Add a next step…" style="flex:1"></sl-input>
          <sl-button size="small" type="submit">Add</sl-button>
        </form>
        ${
          m.earlierSteps?.length
            ? `<h3 style="margin:16px 0 4px">From earlier calls</h3>
               <p class="muted small" style="margin:0 0 6px">What this call said about next steps from before. One it reports done is ticked off only when a line of the transcript backs it.</p>
               ${m.earlierSteps
                 .map(
                   (a) => `<div class="ai-item ${a.done ? "done" : ""}" data-id="${a.id}">
                     <sl-checkbox ${a.done ? "checked" : ""}></sl-checkbox>
                     <div><div class="txt">${a.owner ? `<b>${esc(a.owner)}:</b> ` : ""}${esc(a.text)}</div>
                       <div class="muted small"><b>${STEP_STATUS[a.followup.status] || "Came up"}</b>${a.followup.note ? `: ${esc(a.followup.note)}` : ""}${a.followup.at ? ` ${citeLink(clockMs(a.followup.at))}` : ""}
                         · from <a href="#/m/${esc(a.meeting_id)}">${shortDay(a.meeting_at)}</a></div></div>
                   </div>`,
                 )
                 .join("")}`
            : ""
        }
      </section>
      <section class="panel" id="mynotes" ${m.myNotes?.length ? "" : "hidden"}>${myNotesHtml(m.myNotes || [])}</section>
      ${
        s.follow_up?.body
          ? `<section class="panel" id="followup">
              <div class="row" style="justify-content:space-between;align-items:center">
                <h2 style="margin:0">Follow-up email</h2>
                <div class="row" style="gap:6px">
                  <sl-button size="small" id="fucopy"><sl-icon slot="prefix" name="clipboard"></sl-icon>Copy</sl-button>
                  <sl-button size="small" id="fumail"><sl-icon slot="prefix" name="envelope"></sl-icon>Open in mail</sl-button>
                </div>
              </div>
              <p class="muted small" style="margin:6px 0 10px">A draft, written from this call. Nothing is sent: Copy it, or open it in your mail app to edit${
                m.spoke?.some((p) => p.email) ? " with the people on the call filled in" : ""
              }.</p>
              <p style="margin:0 0 6px"><b>${esc(s.follow_up.subject)}</b></p>
              <div class="mailbody">${esc(s.follow_up.body)}</div>
            </section>`
          : ""
      }
    </div>
    <aside class="side stack">
      <section class="panel">
        <h2>People</h2>
        ${people.length ? people.map((p) => `<div>${esc(p)}</div>`).join("") : `<p class="muted" style="margin:0">No speakers captured.</p>`}
        ${["merged", "partial"].includes(m.recordType) ? `<p class="small" style="margin:10px 0 0"><a href="#" data-act="speakers">Name the speakers…</a></p>` : ""}
        ${
          m.silentInvitees?.length
            ? `<p class="muted small" style="margin:10px 0 0">${m.hasCaptions ? "Invited, not heard from" : "Invited"}: ${esc(
                m.silentInvitees.map((p) => `${p.name || p.email}${p.response === "declined" ? " (declined)" : ""}`).join(", "),
              )}</p>`
            : ""
        }
      </section>
      ${talkPanel(m)}
      ${calendarPanel(m)}
      ${
        m.aiUsage?.calls
          ? `<section class="panel"><h2>AI cost</h2><p style="margin:0"><b>${usd(m.aiUsage.cost)}</b>${m.aiUsage.exact ? "" : ` <span class="muted small">est.</span>`}
              <span class="muted small">· ${m.aiUsage.calls} call${m.aiUsage.calls === 1 ? "" : "s"}</span></p>
              <a href="#/settings/usage" class="small">Spending history</a></section>`
          : ""
      }
    </aside>
  </div>`;
}

/** What of a capture is saved, in words: the notes Doc, the audio files, or both. */
function savedWhat(saved) {
  const audio = Object.values(saved.audio || {});
  const inDrive = audio.some((a) => a.url);
  const parts = [saved.notesUrl ? "notes" : "", audio.length ? "audio" : ""].filter(Boolean);
  if (!parts.length) return "Saved";
  return `${parts.join(" and ")[0].toUpperCase()}${parts.join(" and ").slice(1)} saved ${saved.notesUrl || inDrive ? "to Drive" : "on this Mac"}`;
}

const pct = (x) => `${Math.round(x * 100)}%`;
const times = (n) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/** Who spoke how much on a call: counted from the transcript, nothing inferred. */
function talkPanel(m) {
  const d = m.dynamics;
  if (!d) return "";
  const basis =
    d.confidence === "low"
      ? "Speaker names on this call are uncertain, so treat these as rough."
      : d.interruptionsMeasured
        ? "Counted from the audio transcript and the voices."
        : d.fromAudio
          ? "Counted from the audio transcript."
          : d.source === "google"
            ? "Counted from Google Meet's transcript. Interruptions need recorded audio."
            : "Counted from the captions. Interruptions need recorded audio.";
  return `<section class="panel">
    <h2>Who spoke</h2>
    ${d.speakers
      .map((s) => {
        const bits = [];
        if (s.questions) bits.push(`${s.questions} question${s.questions === 1 ? "" : "s"}`);
        if (s.cutIn) bits.push(`interrupted others ${times(s.cutIn)}`);
        if (s.wasCutIn) bits.push(`was interrupted ${times(s.wasCutIn)}`);
        return `<div style="padding:5px 0">
          <div class="row" style="justify-content:space-between;gap:8px"><span>${esc(s.speaker)}${s.self ? ` <span class="muted small">(you)</span>` : ""}</span><b>${pct(s.share)}</b></div>
          <div style="height:4px;border-radius:2px;background:var(--sl-color-neutral-200);margin:3px 0"><div style="height:4px;border-radius:2px;width:${Math.max(1, Math.round(s.share * 100))}%;background:var(--sl-color-neutral-500)"></div></div>
          ${bits.length ? `<div class="muted small">${bits.join(" · ")}</div>` : ""}
        </div>`;
      })
      .join("")}
    <p class="muted small" style="margin:8px 0 0">Share of the words spoken. ${basis}${d.notes.length ? ` ${esc(d.notes.join(" "))}` : ""}</p>
  </section>`;
}

function calendarPanel(m) {
  const e = m.calendarEvent;
  const conf = {
    high: "matched by meeting link",
    confirmed: "confirmed by you",
    medium: `matched by ${m.matched_by || "calendar"}`,
    low: "matched by time only: worth checking",
  }[m.match_confidence];
  return `<section class="panel">
    <div class="row"><h2 style="margin:0">Calendar</h2><span class="spacer"></span>
      <sl-button size="small" id="pick-event">${e ? "Change" : "Link to an event"}</sl-button></div>
    ${
      e
        ? `<p style="margin:10px 0 2px;font-weight:600">${e.html_link ? `<a href="${esc(e.html_link)}" target="_blank" rel="noreferrer">${esc(e.title)}</a>` : esc(e.title)}</p>
           <p class="muted small" style="margin:0">${new Date(e.start_at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}${conf ? ` · ${esc(conf)}` : ""}</p>`
        : `<p class="muted small" style="margin:10px 0 0">Not matched to a calendar event. When two events overlap, ClearNote asks rather than guesses.</p>`
    }
    <div id="cal-picker"></div>
  </section>`;
}

function transcriptPanel(m) {
  const captions = m.segments
    .map(
      (sg) => `<div class="line" data-ms="${sg.start_ms}">
        <span class="ts">${clock(sg.start_ms)}</span>
        <div>
          <div class="sp">${esc(sg.speaker)}<sl-icon-button name="pencil" label="Rename ${esc(sg.speaker)} everywhere" data-rename="${sg.id}" style="font-size:12px"></sl-icon-button></div>
          <div class="say" contenteditable="plaintext-only" data-text="${sg.id}">${esc(sg.text)}</div>
        </div>
      </div>`,
    )
    .join("");
  const audio = (m.mergedLines || [])
    .map(
      (l) => `<div class="line" data-ms="${l.startMs}">
        <span class="ts">${clock(l.startMs)}</span>
        <div>
          <div class="sp">${esc(l.speaker)}${l.inferred ? ` <span class="muted small">(likely)</span>` : ""}${l.source === "captions" ? ` <span class="muted small">(from captions)</span>` : ""}</div>
          <div class="say">${esc(l.text)}</div>
        </div>
      </div>`,
    )
    .join("");
  const google = (m.gemini?.transcript || [])
    .map(
      (l) => `<div class="line" data-ms="${l.startMs}">
        <span class="ts">${clock(l.startMs)}</span>
        <div><div class="sp">${esc(l.speaker)}</div><div class="say">${esc(l.text)}</div></div>
      </div>`,
    )
    .join("");
  // Every transcript this capture has, best first. The first is the one
  // summaries, the notes Doc and Copy use.
  const fromGoogle = m.recordType === "gemini";
  const versions = [
    audio && ["audio", m.recordType === "partial" ? "From audio (part of the call) · transcribed by ClearNote" : "From audio · transcribed by ClearNote", audioNote(m)],
    m.segments.length &&
      (fromGoogle
        ? ["captions", "From Google Meet · Google's own transcript", "Written by Google Meet. ClearNote captured none of its own on this call."]
        : ["captions", "From captions · captured live by ClearNote", "The call's live captions, saved as they appeared. Click a line to fix it. Use the pencil to rename a speaker everywhere."]),
    google && ["google", "From Google Meet · Google's own transcript", "Written by Google Meet, taken from its notes Doc. Times within each few minutes are estimates."],
  ].filter(Boolean);
  const body = {
    audio: `<div data-tx="audio">${audio}</div>`,
    captions: `<div data-tx="captions" class="tx">${captions}</div>`,
    google: `<div data-tx="google">${google}</div>`,
  };
  if (!versions.length) return `<section class="panel"><p class="muted small" style="margin:0">No transcript: no captions were captured and no audio was transcribed.</p></section>`;
  const inUse = versions.some((v) => v[0] === m.transcripts?.inUse) ? m.transcripts.inUse : versions[0][0];
  const count = (k) => (m.transcripts?.counts?.[k] ? ` · ${m.transcripts.counts[k].toLocaleString()} words` : "");
  const tracks = [...(m.audioTracks || []).filter((t) => t.bytes > 0), ...(m.driveTracks || [])];
  const total = Math.max(0, (m.ended_at || m.started_at) - m.started_at);
  // Listen along: the recording plays against the transcript, and the line being said is marked.
  const player = tracks.length
    ? `<div class="txplayer" id="txplayer">
        <sl-icon-button id="txplay" name="play-fill" label="Play"></sl-icon-button>
        <span class="ts" id="txtime">${clock(0)} / ${clock(total)}</span>
        <input type="range" id="txseek" min="0" max="${total}" value="0" step="1000" aria-label="Position in the recording" />
        <sl-select id="txspeed" size="small" value="1" hoist aria-label="Speed" style="width:86px">
          ${[1, 1.25, 1.5, 2].map((x) => `<sl-option value="${x}">${x}×</sl-option>`).join("")}
        </sl-select>
        <sl-checkbox id="txfollow" size="small" checked>Follow</sl-checkbox>
        ${tracks.map((t) => `<audio preload="none" data-offset="${t.offsetMs || 0}" src="${t.url}"></audio>`).join("")}
      </div>
      <p class="muted small" style="margin:0 0 10px">Click a time to play from there.${m.driveTracks?.length ? " The audio loads from Google Drive the first time." : ""}</p>`
    : "";
  return `<section class="panel">
    ${player}
    <div class="row" style="margin-bottom:6px;align-items:center">
      ${
        versions.length > 1
          ? `<sl-select id="txver" size="small" hoist style="min-width:400px" value="${inUse}" data-inuse="${inUse}" aria-label="Transcript version">
               ${versions.map(([k, label]) => `<sl-option value="${k}">${esc(label)}${count(k)}${k === inUse ? " (in use)" : ""}</sl-option>`).join("")}
             </sl-select>
             <sl-button id="txuse" size="small" hidden>Use this transcript</sl-button>`
          : `<strong class="small">${esc(versions[0][1])}${count(versions[0][0])}</strong>`
      }
    </div>
    <div id="glossfixes"></div>
    <p class="muted small" style="margin:0 0 10px"><span id="txhint">${esc(versions.find((v) => v[0] === inUse)[2])}</span>
      ${versions.length > 1 ? ` The one in use is what the notes Doc, Copy and anything sent on are made from, and what a new summary is written from unless you pick another.${m.transcripts?.choice ? "" : " You haven't picked: it's the most complete."}` : ""}</p>
    ${versions.map(([k]) => body[k].replace("<div ", `<div ${k === inUse ? "" : "hidden "}`)).join("")}
  </section>`;
}

/** Play the recording from a moment of the call. Null when this capture has no audio. */
let txPlayFrom = null;

/** Open the transcript at the line being said at `ms`, mark it, and play from there if there is audio. */
async function goToLine(ms) {
  const tabs = document.getElementById("mtabs");
  if (!tabs) return;
  await showTab(tabs, "transcript");
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  let hit = null;
  for (const l of tabs.querySelectorAll("div[data-tx]:not([hidden]) .line[data-ms]")) {
    if (Number(l.dataset.ms) <= ms + 999) hit = l;
    else break;
  }
  if (!hit) return notify("That line isn't in the transcript shown. Pick another transcript version to find it.", "warning");
  hit.scrollIntoView({ block: "center" });
  for (const was of tabs.querySelectorAll(".line.cited")) was.classList.remove("cited");
  hit.classList.add("cited");
  setTimeout(() => hit.classList.remove("cited"), 6000);
  txPlayFrom?.(Number(hit.dataset.ms));
}

function wireTxPlayer() {
  txPlayFrom = null;
  const box = document.getElementById("txplayer");
  if (!box) return;
  const players = [...box.querySelectorAll("audio")];
  const main = players[0];
  const off = (a) => Number(a.dataset.offset) || 0;
  const btn = document.getElementById("txplay");
  const seek = document.getElementById("txseek");
  const time = document.getElementById("txtime");
  const follow = document.getElementById("txfollow");
  const total = Number(seek.max);
  const panel = box.closest(".panel");
  const lines = () => [...panel.querySelectorAll("div[data-tx]:not([hidden]) .line[data-ms]")];
  let dragging = false;
  // Every track is set to the same moment of the call, each on its own clock.
  const goTo = (ms) => {
    for (const a of players) a.currentTime = Math.max(0, (ms - off(a)) / 1000);
  };
  const now = () => main.currentTime * 1000 + off(main);
  const mark = () => {
    const ms = now();
    if (!dragging) seek.value = ms;
    time.textContent = `${clock(ms)} / ${clock(total)}`;
    let cur = null;
    for (const l of lines()) {
      if (Number(l.dataset.ms) <= ms + 300) cur = l;
      else break;
    }
    const was = panel.querySelector(".line.now");
    if (was === cur) return;
    was?.classList.remove("now");
    cur?.classList.add("now");
    if (cur && follow.checked && !main.paused) cur.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const play = async () => {
    // The second track follows the first, so the two voices stay together.
    for (const a of players.slice(1)) a.currentTime = Math.max(0, (now() - off(a)) / 1000);
    await Promise.all(players.map((a) => a.play().catch(() => {})));
  };
  const pause = () => players.forEach((a) => a.pause());
  btn.addEventListener("click", () => (main.paused ? play() : pause()));
  main.addEventListener("play", () => (btn.name = "pause-fill"));
  main.addEventListener("pause", () => (btn.name = "play-fill"));
  main.addEventListener("ended", pause);
  main.addEventListener("timeupdate", mark);
  seek.addEventListener("input", () => {
    dragging = true;
    time.textContent = `${clock(Number(seek.value))} / ${clock(total)}`;
  });
  seek.addEventListener("change", () => {
    dragging = false;
    goTo(Number(seek.value));
    mark();
  });
  document.getElementById("txspeed").addEventListener("sl-change", (e) => players.forEach((a) => (a.playbackRate = Number(e.target.value))));
  panel.addEventListener("click", (e) => {
    const ts = e.target.closest(".line[data-ms] .ts");
    if (!ts) return;
    goTo(Number(ts.parentElement.dataset.ms));
    play();
  });
  txPlayFrom = (ms) => {
    goTo(ms);
    play();
  };
}

function audioPanel(m) {
  const playable = [...(m.audioTracks || []).filter((t) => t.bytes > 0), ...(m.driveTracks || [])];
  if (!playable.length) return `<p class="muted">No audio was recorded for this ${noun(m)}.</p>`;
  const status = {
    recording: "Recording…",
    transcribing: "Transcribing the audio on this computer…",
    waiting: m.audioError || "Waiting to transcribe.",
    failed: `Transcription failed: ${m.audioError || "unknown error"}`,
  }[m.audioStatus];
  const saved = m.saved?.audio || {};
  const names = { tab: "Call (everyone else)", mic: "Your microphone" };
  return `<section class="panel stack">
    ${status ? `<sl-alert variant="${m.audioStatus === "failed" ? "danger" : "warning"}" open><sl-icon slot="icon" name="info-circle"></sl-icon>${esc(status)}</sl-alert>` : ""}
    ${m.driveTracks?.length ? `<p class="muted small" style="margin:0">Recorded on your other computer; it loads from Google Drive the first time you play it.</p>` : ""}
    ${playable
      .map(
        (t) => `<div class="row">
          <span style="width:190px;font-weight:600">${names[t.track] || t.track}</span>
          <audio controls preload="metadata" data-fixlength src="${t.url}" style="flex:1 1 320px;height:36px"></audio>
        </div>`,
      )
      .join("")}
    ${
      Object.keys(saved).length
        ? `<p class="muted small" style="margin:0">Saved copies: ${Object.entries(saved)
            .map(([k, v]) => (v.url ? `<a href="${esc(v.url)}" target="_blank" rel="noreferrer">${esc(k)}</a>` : esc(`${k}: ${v.path}`)))
            .join(" · ")}</p>`
        : ""
    }
  </section>`;
}

// Chrome's recorder writes WebM files without their length, so the player's
// bar can't show where it is. Seeking far past the end makes the browser read
// the whole file and learn the length; then go back to the start.
function fixAudioLength(root = document) {
  for (const el of root.querySelectorAll("audio[data-fixlength]")) {
    el.removeAttribute("data-fixlength");
    el.addEventListener("loadedmetadata", function once() {
      if (el.duration !== Infinity) return;
      el.removeEventListener("loadedmetadata", once);
      const back = () => {
        if (el.duration === Infinity) return;
        el.removeEventListener("durationchange", back);
        el.currentTime = 0;
      };
      el.addEventListener("durationchange", back);
      el.currentTime = 1e101;
    });
  }
}

function wireMeeting(m) {
  fixAudioLength(view);
  wireTxPlayer();
  const title = document.getElementById("mtitle");
  title.onchange = () => api(`/meetings/${m.id}`, { method: "PATCH", body: JSON.stringify({ title: title.value }) });

  for (const b of view.querySelectorAll("[data-act]")) {
    b.addEventListener("click", async (e) => {
      e.preventDefault(); // links as well as buttons
      b.loading = true;
      await runAction(b.dataset.act, m);
      b.loading = false;
    });
  }
  document.getElementById("summenu")?.addEventListener("sl-select", async (e) => {
    await runAction("summary", m, { from: e.detail.item.value });
  });
  document.getElementById("txuse")?.addEventListener("click", async (e) => {
    e.target.loading = true;
    await api(`/meetings/${m.id}`, { method: "PATCH", body: JSON.stringify({ transcriptChoice: document.getElementById("txver").value }) });
    notify("Transcript in use changed. The notes Doc follows; the summary stays as written until you regenerate it.", "success");
    route();
  });
  document.getElementById("sumver")?.addEventListener("sl-change", async (e) => {
    await api(`/meetings/${m.id}/summary/version`, { method: "POST", body: JSON.stringify({ index: Number(e.target.value) }) });
    notify("Summary version changed.", "success");
    renderMeeting(m.id, "notes");
  });
  document.getElementById("copymenu").addEventListener("sl-select", (e) => copyFrom(m, e.detail.item.value).catch((err) => notify(err.message, "danger")));
  document.getElementById("savemenu").addEventListener("sl-select", (e) => runAction(e.detail.item.value, m));
  document.getElementById("more").addEventListener("sl-select", async (e) => {
    if (e.detail.item.value === "glossary-check") {
      notify("Reading the transcript against your glossary…");
      try {
        const r = await api(`/meetings/${m.id}/glossary/check`, { method: "POST" });
        notify(`${r.applied ? `${r.applied} correction${r.applied === 1 ? "" : "s"} made` : "Nothing to correct"}${r.suggested ? `; ${r.suggested} new suggestion${r.suggested === 1 ? "" : "s"} in the Glossary` : ""}.`, "success");
        route();
      } catch (err) {
        notify(err.message, "danger");
      }
      return;
    }
    if (e.detail.item.value === "add-note") {
      // The notes panel is on the Notes tab and stays out of the way until there is a note or you ask for it.
      await showTab(document.getElementById("mtabs"), "notes");
      const box = document.getElementById("mynotes");
      box.hidden = false;
      box.scrollIntoView({ block: "center" });
      return void box.querySelector("sl-input")?.focus();
    }
    const v = e.detail.item.value;
    if (v === "copy") {
      await copyFrom(m, "notes");    } else runAction(v, m);
  });

  document.getElementById("actions").addEventListener("sl-change", async (e) => {
    const row = e.target.closest(".ai-item");
    if (!row) return;
    row.classList.toggle("done", e.target.checked);
    await api(`/action-items/${row.dataset.id}`, { method: "PATCH", body: JSON.stringify({ done: e.target.checked }) });
  });
  // A time in the notes or in an answer opens the transcript at that line.
  document.getElementById("mtabs").addEventListener("click", (e) => {
    const c = e.target.closest("a.cite[data-ms]");
    if (!c) return;
    e.preventDefault();
    goToLine(Number(c.dataset.ms));
  });
  wireMyNotes(m);
  showGlossaryFixes(m);
  const fu = m.summary?.follow_up;
  if (fu?.body && document.getElementById("fucopy")) {
    document.getElementById("fucopy").onclick = async () => {
      await navigator.clipboard.writeText(`${fu.subject}\n\n${fu.body}`);
      notify("Follow-up email copied.", "success");
    };
    // Opens a draft in your own mail app; nothing leaves this computer until you send it there.
    document.getElementById("fumail").onclick = () => {
      const to = [...new Set((m.spoke || []).map((p) => p.email).filter(Boolean))].filter((e) => !(m.myEmails || []).includes(e.toLowerCase()));
      if (!to.length && (m.silentInvitees || []).length === 0) notify("No addresses are known for this call: add them in your mail app.", "neutral");
      location.href = `mailto:${to.map(encodeURIComponent).join(",")}?subject=${encodeURIComponent(fu.subject)}&body=${encodeURIComponent(fu.body)}`;
    };
  }
  document.getElementById("add-action").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = e.target.querySelector("sl-input");
    const text = input.value.trim();
    if (!text) return;
    await api(`/meetings/${m.id}/action-items`, { method: "POST", body: JSON.stringify({ text }) });
    renderMeeting(m.id, "notes");
  });

  document.getElementById("pick-event").onclick = () => openEventPicker(m);

  const ver = document.getElementById("txver");
  if (ver) {
    ver.addEventListener("sl-change", () => {
      for (const el of view.querySelectorAll("[data-tx]")) el.hidden = el.dataset.tx !== ver.value;
      document.getElementById("txhint").textContent = TX_HINTS[ver.value](m);
      document.getElementById("txuse").hidden = ver.value === ver.dataset.inuse;
    });
  }

  for (const tx of view.querySelectorAll(".tx")) {
    tx.addEventListener(
      "blur",
      async (e) => {
        const el = e.target.closest?.("[data-text]");
        if (!el) return;
        const seg = m.segments.find((sg) => String(sg.id) === el.dataset.text);
        const next = el.textContent.trim();
        if (!seg || next === seg.text) return;
        seg.text = next;
        await api(`/segments/${seg.id}`, { method: "PATCH", body: JSON.stringify({ text: next }) });
      },
      true,
    );
    tx.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-rename]");
      if (!btn) return;
      const seg = m.segments.find((sg) => String(sg.id) === btn.dataset.rename);
      if (!seg) return;
      const next = prompt(`Rename “${seg.speaker}” everywhere in this ${noun(m)}:`, seg.speaker);
      if (!next || next === seg.speaker) return;
      await api(`/segments/${seg.id}`, { method: "PATCH", body: JSON.stringify({ speaker: next, renameAll: true }) });
      renderMeeting(m.id, "transcript");
    });
  }

  const chat = document.getElementById("chat");
  document.getElementById("mseries")?.addEventListener("click", (e) => {
    e.preventDefault();
    pickSeries(m);
  });
  const form = document.getElementById("askf");
  const history = [];
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = form.querySelector("sl-input");
    const q = input.value.trim();
    if (!q) return;
    input.value = "";
    chat.insertBefore(bubble("user", q), form);
    const thinking = bubble("bot", "…");
    chat.insertBefore(thinking, form);
    try {
      const { text } = await api(`/meetings/${m.id}/ask`, { method: "POST", body: JSON.stringify({ question: q, history }) });
      thinking.innerHTML = cited(text);
      history.push({ role: "user", content: q }, { role: "assistant", content: text });
    } catch (err) {
      thinking.textContent = err.message;
      thinking.classList.add("err");
    }
  });
}

// ------------------------------------------------------------------ meetings

const mins = (ms) => {
  if (!ms) return "";
  const n = Math.max(1, Math.round(ms / 60000));
  return n < 60 ? `${n} min` : `${Math.floor(n / 60)} h ${n % 60} min`;
};
const dayOf = (t) => new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: "numeric" });

/** Choose which meeting a capture belongs to: one of yours, a new one, or none. */
async function pickSeries(m) {
  const all = await api("/series");
  const dlg = document.createElement("sl-dialog");
  dlg.label = "Which meeting is this capture part of?";
  dlg.innerHTML = `
    <p class="muted" style="margin-top:0">A meeting groups the calls that repeat, so you can see their history together. This capture stays where you put it.</p>
    <sl-select id="spick" label="Meeting" hoist value="${m.series ? m.series.id : "none"}">
      <sl-option value="none">None: a one-off call</sl-option>
      <sl-option value="new">A new meeting, starting with this capture</sl-option>
      ${all.map((x) => `<sl-option value="${x.id}">${esc(x.name)} (${x.count})</sl-option>`).join("")}
    </sl-select>
    <sl-button slot="footer" id="scancel">Cancel</sl-button>
    <sl-button slot="footer" variant="primary" id="sgo">Save</sl-button>`;
  document.body.appendChild(dlg);
  dlg.addEventListener("sl-after-hide", (e) => e.target === dlg && dlg.remove());
  dlg.querySelector("#scancel").onclick = () => dlg.hide();
  dlg.querySelector("#sgo").onclick = async () => {
    const v = dlg.querySelector("#spick").value;
    await api(`/meetings/${m.id}/series`, { method: "POST", body: JSON.stringify({ seriesId: v === "none" ? null : v === "new" ? "new" : Number(v) }) });
    dlg.hide();
    notify("Saved.", "success");
    route();
  };
  await customElements.whenDefined("sl-dialog");
  dlg.show();
}

async function renderSeriesList() {
  view.innerHTML = loading("Loading meetings…");
  const list = await api("/series");
  if (!list.length) {
    view.innerHTML = `<h1>Meetings</h1><div class="empty"><b>No recurring meetings yet.</b><br/>A meeting appears here once a call with the same name
      has been captured twice, or the calendar says it repeats. One-off calls stay in Captures.</div>`;
    return;
  }
  const total = list.reduce((n, x) => n + x.count, 0);
  view.innerHTML = `
    <div class="row" style="align-items:flex-end;margin-bottom:16px">
      <div style="flex:1 1 300px">
        <h1>Meetings</h1>
        <p class="sub" style="margin:0">${list.length} recurring meetings covering ${total} captures. One-off calls stay in Captures.</p>
      </div>
      <sl-input id="sfind" size="small" placeholder="Find a meeting…" clearable style="width:220px"><sl-icon name="search" slot="prefix"></sl-icon></sl-input>
    </div>
    <div class="row" id="sselbar" hidden style="align-items:center;gap:10px;margin-bottom:8px">
      <span id="sselcount"></span>
      <sl-button size="small" variant="primary" id="sselmerge">Merge selected…</sl-button>
      <sl-button size="small" id="sselclear">Clear</sl-button>
    </div>
    <div class="tablebox">
      <table class="meetings">
        <colgroup><col style="width:44px"><col style="width:26%"><col style="width:9%"><col style="width:15%"><col style="width:15%"><col style="width:10%"><col></colgroup>
        <thead><tr><th class="tick"></th><th>Meeting</th><th>Held</th><th>Last</th><th>First</th><th>Usual length</th><th>Usually there</th></tr></thead>
        <tbody>
          ${list
            .map(
              (x) => `<tr data-find="${esc(`${x.name} ${x.titles.join(" ")} ${x.people.map((p) => p.name).join(" ")}`.toLowerCase())}">
                <td class="tick"><input type="checkbox" class="ssel" value="${x.id}" aria-label="Select ${esc(x.name)}" /></td>
                <td><a class="mtitle" href="#/meetings/${x.id}" title="${esc(x.name)}">${esc(x.name)}</a></td>
                <td>${x.count}</td>
                <td>${dayOf(x.last)}</td>
                <td>${dayOf(x.first)}</td>
                <td>${mins(x.avgLengthMs) || `<span class="muted">not timed</span>`}</td>
                <td title="${esc(x.people.map((p) => p.name).join(", "))}">${esc(x.people.map((p) => p.name).join(", ")) || `<span class="muted">not recorded</span>`}</td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
    <sl-dialog label="Merge meetings" id="ssmergeDlg">
      <p class="muted" style="margin-top:0">These become one meeting. Their captures move to the one you keep, under its name.</p>
      <sl-radio-group id="ssmergeKeep" label="Keep"></sl-radio-group>
      <sl-button slot="footer" id="ssmergeCancel">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" id="ssmergeGo">Merge</sl-button>
    </sl-dialog>`;
  document.getElementById("sfind").addEventListener("sl-input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    for (const tr of view.querySelectorAll("tbody tr")) tr.hidden = q && !tr.dataset.find.includes(q);
  });
  const picked = () => [...view.querySelectorAll(".ssel:checked")].map((c) => Number(c.value));
  const showSel = () => {
    const n = picked().length;
    document.getElementById("sselbar").hidden = n < 2;
    document.getElementById("sselcount").textContent = `${n} meetings selected`;
  };
  view.querySelector("tbody").addEventListener("change", (e) => e.target.classList.contains("ssel") && showSel());
  document.getElementById("sselclear").onclick = () => {
    for (const c of view.querySelectorAll(".ssel:checked")) c.checked = false;
    showSel();
  };
  const mdlg = document.getElementById("ssmergeDlg");
  document.getElementById("sselmerge").onclick = async () => {
    const ids = picked();
    const rows = list.filter((x) => ids.includes(x.id)).sort((a, b) => b.count - a.count);
    const keep = document.getElementById("ssmergeKeep");
    keep.innerHTML = rows.map((x) => `<sl-radio value="${x.id}">${esc(x.name)} <span class="muted small">held ${x.count} time${x.count === 1 ? "" : "s"}</span></sl-radio>`).join("");
    keep.value = String(rows[0].id);
    await mdlg.updateComplete;
    mdlg.show();
  };
  document.getElementById("ssmergeCancel").onclick = () => mdlg.hide();
  document.getElementById("ssmergeGo").onclick = async () => {
    const into = Number(document.getElementById("ssmergeKeep").value);
    for (const id of picked()) if (id !== into) await api(`/series/${id}/merge`, { method: "POST", body: JSON.stringify({ into }) });
    mdlg.hide();
    notify(`Merged into ${list.find((x) => x.id === into)?.name || "one meeting"}.`, "success");
    renderSeriesList();
  };
}

// "about weekly" from the usual number of days between one capture and the next.
function everyText(days) {
  if (!days) return "";
  const d = Math.round(days);
  const t = days < 1.5 ? "daily" : d >= 6 && d <= 8 ? "weekly" : d >= 13 && d <= 15 ? "every two weeks" : d >= 27 && d <= 32 ? "monthly" : `every ${d} days`;
  return ` · about ${t}`;
}

const shortDay = (t) => new Date(t).toLocaleDateString([], { day: "numeric", month: "short", year: "2-digit" });
const fromLink = (f) => (f ? ` <a class="muted small" href="#/m/${esc(f.id)}" title="Open the capture">${shortDay(f.started_at)}</a>` : "");

/** The summary across a meeting's captures, or the offer to write one. */
function seriesSummaryHtml(s) {
  const sum = s.summary;
  const cost = "It is written from each capture's own summary and next steps, and uses your AI credits.";
  if (!sum)
    return `<h2 style="margin:0">Summary</h2>
      <p class="muted small" style="margin:0">No summary across these ${s.count} captures yet. ${cost}</p>
      ${
        s.aiConfigured
          ? `<div><sl-button id="ssumgo" variant="primary">Write a summary</sl-button></div>`
          : `<p class="muted small" style="margin:0">Add an AI key in <a href="#/settings/ai">Settings › AI summaries</a> first.</p>`
      }`;
  const list = (title, items) => (items?.length ? `<h3 style="margin:6px 0 0">${title}</h3><ul style="margin:0;padding-left:18px">${items.join("")}</ul>` : "");
  return `<div class="row" style="justify-content:space-between"><h2 style="margin:0">Summary</h2>
      ${s.aiConfigured ? `<sl-button id="ssumgo" size="small" title="${esc(cost)}">Rewrite</sl-button>` : ""}</div>
    <p style="margin:0">${esc(sum.overview)}</p>
    ${sum.recent ? `<p style="margin:0"><b>Lately:</b> ${esc(sum.recent)}</p>` : ""}
    ${list("Keeps coming up", (sum.themes || []).map((t) => `<li>${esc(t)}</li>`))}
    ${list("Still open", (sum.open_items || []).map((o) => `<li>${esc(o.text)}${o.owner ? ` <span class="muted">(${esc(o.owner)})</span>` : ""}${fromLink(o.from)}</li>`))}
    ${list("Decisions", (sum.decisions || []).map((d) => `<li>${esc(d.text)}${fromLink(d.from)}</li>`))}
    <p class="muted small" style="margin:6px 0 0">Written by ClearNote ${when(sum.at)}, from the summaries of ${sum.captures} capture${sum.captures === 1 ? "" : "s"}.${
      s.newSince ? ` <b>${s.newSince} newer capture${s.newSince === 1 ? " is" : "s are"} not in it.</b>` : ""
    }</p>`;
}

function wireSeriesSummary(s) {
  const b = document.getElementById("ssumgo");
  if (!b) return;
  b.onclick = async () => {
    b.loading = true;
    try {
      const next = await api(`/series/${s.id}/summary`, { method: "POST" });
      Object.assign(s, next);
      document.getElementById("ssum").innerHTML = seriesSummaryHtml(s);
      wireSeriesSummary(s);
    } catch (err) {
      notify(err.message, "danger");
      b.loading = false;
    }
  };
}

/** Each person's average part of the talking across a meeting's captures. */
function seriesSpeakingHtml(d, s) {
  const out = [d.thin && `${d.thin} with too little captured`, d.uncertain && `${d.uncertain} with uncertain speaker names`].filter(Boolean);
  if (!d.counted)
    return `<p class="muted small" style="margin:0">Nothing to count yet: speaking time needs a transcript with speaker names.${out.length ? ` Left out: ${out.join(", ")}.` : ""}</p>`;
  const pc = (x) => `${Math.round(x * 100)}%`;
  const cuts = d.cutCalls > 0;
  const trend = (t) => {
    if (!t || Math.abs(t.recent - t.earlier) < 0.03) return "";
    return `<div class="muted small">${t.recent > t.earlier ? "more" : "less"} lately: ${pc(t.earlier)} to ${pc(t.recent)}</div>`;
  };
  return `<table class="plain small" style="width:100%">
      <thead><tr><th style="text-align:left">Person</th><th style="text-align:right" title="Average part of the words said, over the calls they spoke in">Share</th>
        <th style="text-align:right" title="Calls they spoke in">Calls</th><th style="text-align:right" title="Questions asked per call">Questions</th>
        ${cuts ? `<th style="text-align:right" title="Times per call they started talking over someone">Cut in</th>` : ""}</tr></thead>
      <tbody>${d.speakers
        .map(
          (p) => `<tr><td>${p.personId ? `<a href="#/people/${p.personId}">${esc(p.name)}</a>` : esc(p.name)}${trend(p.trend)}</td>
            <td style="text-align:right">${pc(p.share)}</td><td style="text-align:right">${p.calls}</td>
            <td style="text-align:right">${p.questions >= 10 ? Math.round(p.questions) : p.questions.toFixed(1)}</td>
            ${cuts ? `<td style="text-align:right">${p.cutIn === null ? `<span class="muted">–</span>` : p.cutIn.toFixed(1)}</td>` : ""}</tr>`,
        )
        .join("")}</tbody>
    </table>
    <p class="muted small" style="margin:6px 0 0">Averages over ${d.counted} of ${s.count} captures, counted from the transcript each one uses; about ${d.avgWords.toLocaleString()} words a call.
      ${out.length ? `Left out: ${out.join(", ")}; the rest have no transcript.` : d.counted < s.count ? "The rest have no transcript." : ""}
      ${cuts ? `Cut-ins come from the ${d.cutCalls} with recorded audio.` : "Interruptions need recorded audio."}</p>`;
}

async function renderSeries(id) {
  view.innerHTML = loading("Loading meeting…");
  const [s, all] = await Promise.all([api(`/series/${id}`), api("/series")]);
  const others = all.filter((x) => x.id !== s.id);
  // The next call of this meeting, filled in once the calendar answers.
  api("/briefs")
    .then((coming) => {
      const next = coming.find((b) => b.series?.id === s.id);
      const box = document.getElementById("snext");
      if (next && box) box.innerHTML = `<b>Next call:</b> ${next.start_at <= Date.now() ? "now" : callTime(next.start_at)} · <a href="${briefHref(next.id)}">Open the brief</a>`;
    })
    .catch(() => {});
  view.innerHTML = `
    <a href="#/meetings" class="small">← Meetings</a>
    <div class="mhead">
      <div style="flex:1 1 320px">
        <input class="title" id="sname" value="${esc(s.name)}" aria-label="Meeting name" style="width:100%" />
        <p class="sub" style="margin:4px 0 0">Held ${s.count} times, ${dayOf(s.first)} to ${dayOf(s.last)}${everyText(s.everyDays)}${s.avgLengthMs ? ` · usually ${mins(s.avgLengthMs)}${s.timed > 1 && s.maxLengthMs - s.minLengthMs > 5 * 60000 ? `, from ${mins(s.minLengthMs)} to ${mins(s.maxLengthMs)}` : ""}${s.timed < s.count ? ` (from the ${s.timed} with a known length)` : ""}` : ""}</p>
        ${s.titles.length > 1 ? `<p class="muted small" style="margin:4px 0 0">Captured under: ${s.titles.map(esc).join(" · ")}</p>` : ""}
        <p style="margin:6px 0 0" id="snext"></p>
      </div>
      <div class="row">
        <sl-button id="smerge" ${others.length ? "" : "disabled"}><sl-icon slot="prefix" name="union"></sl-icon>Merge into…</sl-button>
      </div>
    </div>

    <div class="grid">
      <div class="stack">
        <section class="panel stack" id="ssum">${seriesSummaryHtml(s)}</section>
        ${
          s.openStepList?.length
            ? `<section class="panel" id="sopen">
                <h2 style="margin:0 0 4px">Open next steps</h2>
                <p class="muted small" style="margin:0 0 8px">${s.openSteps} not done across these captures${s.openSteps > s.openStepList.length ? `, newest ${s.openStepList.length} shown` : ""}. Each new call's summary checks them and notes here what it heard.</p>
                ${s.openStepList
                  .map(
                    (a) => `<div class="ai-item" data-id="${a.id}">
                      <sl-checkbox></sl-checkbox>
                      <div><div class="txt">${a.owner ? `<b>${esc(a.owner)}:</b> ` : ""}${esc(a.text)}${a.due ? ` <span class="muted">(due ${esc(a.due)})</span>` : ""}</div>
                        <div class="muted small">From <a href="#/m/${esc(a.meeting_id)}">${shortDay(a.capturedAt)}</a>${
                          a.followup
                            ? ` · <b>${STEP_STATUS[a.followup.status] || "Came up"}</b>${a.followup.note ? `: ${esc(a.followup.note)}` : ""}${
                                a.followup.from ? ` (<a href="#/m/${esc(a.followup.from)}/${a.followup.at ? `transcript?at=${clockMs(a.followup.at)}` : "notes"}">${shortDay(a.followup.fromAt)} call</a>)` : ""
                              }`
                            : ""
                        }</div></div>
                    </div>`,
                  )
                  .join("")}
              </section>`
            : ""
        }
        <section class="panel stack" id="chat">
          <h2 style="margin:0">Ask about this meeting</h2>
          <p class="muted small" style="margin:0">Answered from these ${s.count} captures only: their dates, people, summaries and the transcript lines that match your question. Each question uses your AI credits.</p>
          ${
            s.aiConfigured
              ? `<form id="saskf" class="row" style="gap:8px">
                   <sl-input name="q" placeholder="When did we last talk about pricing?" style="flex:1" aria-label="Ask about this meeting"></sl-input>
                   <sl-button type="submit" variant="primary">Ask</sl-button>
                 </form>`
              : `<p class="muted small" style="margin:0">Add an AI key in <a href="#/settings/ai">Settings › AI summaries</a> to ask questions.</p>`
          }
        </section>
        <section>
          <h2>History</h2>
          <div class="tablebox">
            <table class="meetings">
              <colgroup><col style="width:21%"><col style="width:11%"><col style="width:26%"><col><col style="width:44px"></colgroup>
              <thead><tr><th>When</th><th>Length</th><th>People</th><th>What it covered</th><th></th></tr></thead>
              <tbody>
                ${s.captures
                  .map(
                    (c) => `<tr>
                      <td><a class="mtitle" href="#/m/${c.id}" title="${esc(c.title)}">${dayOf(c.started_at)}</a></td>
                      <td>${mins(c.lengthMs) || `<span class="muted">–</span>`}</td>
                      <td title="${esc(c.people.map((p) => p.name).join(", "))}">${esc(c.people.map((p) => p.name).join(", ")) || `<span class="muted">not recorded</span>`}</td>
                      <td class="muted" title="${esc(c.about)}">${esc(c.about)}${c.title !== s.name ? ` <span class="pill pill-neutral">${esc(c.title)}</span>` : ""}</td>
                      <td class="act"><button type="button" class="dots" data-out="${esc(c.id)}" title="Take this capture out of ${esc(s.name)}" aria-label="Take the ${dayOf(c.started_at)} capture out of this meeting">×</button></td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <aside class="stack">
        <section class="panel stack" id="sstyle">
          <div>
            <h2 style="margin:0 0 4px">How to summarise it</h2>
            <p class="muted small" style="margin:0">Your instructions for this meeting's summaries, in plain words. Name a section and it gets its own heading. Used for summaries ClearNote writes from now on, not ones Google Meet writes.</p>
          </div>
          <sl-textarea id="sstyletext" rows="5" resize="auto" placeholder="For example: Add a Scorecard section with every number reported and who owns it, and an Issues section with each problem raised and how it was left." value="${esc(s.summaryStyle)}"></sl-textarea>
          <div class="row"><sl-button id="sstylesave" variant="primary" size="small" disabled>Save</sl-button><span class="muted small" id="sstylestate">${s.summaryStyle ? "In use" : "None set: the standard summary is used"}</span></div>
        </section>
        <section class="panel">
          <h2>Who comes</h2>
          ${
            s.people.length
              ? `<table class="plain small" style="width:100%">
                   <thead><tr><th style="text-align:left">Person</th><th style="text-align:right">Came to</th><th style="text-align:right">Last</th></tr></thead>
                   <tbody>${s.people
                     .map(
                       (p) => `<tr><td><a href="#/people/${p.id}">${esc(p.name)}</a></td><td style="text-align:right">${p.count} of ${s.count}</td>
                         <td style="text-align:right" class="muted">${new Date(p.last).toLocaleDateString([], { day: "numeric", month: "short", year: "2-digit" })}</td></tr>`,
                     )
                     .join("")}</tbody>
                 </table>`
              : `<p class="muted small" style="margin:0">No people recorded on these captures.</p>`
          }
        </section>
        <section class="panel" id="sspeak">
          <h2>Who speaks</h2>
          <p class="muted small" style="margin:0">Counting…</p>
        </section>
      </aside>
    </div>

    <sl-dialog label="Merge ${esc(s.name)} into…" id="smergeDlg">
      <p class="muted" style="margin-top:0">Use this when a meeting was renamed, so its old and new names are one history.
        These ${s.count} captures move to the meeting you pick, and later captures under either name land there too.</p>
      <sl-select id="smergeInto" label="Merge into" placeholder="Choose a meeting" hoist>
        ${others.map((o) => `<sl-option value="${o.id}">${esc(o.name)} (${o.count})</sl-option>`).join("")}
      </sl-select>
      <sl-button slot="footer" id="smergeCancel">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" id="smergeGo">Merge</sl-button>
    </sl-dialog>`;

  wireSeriesSummary(s);
  // Reads every transcript, so it fills in after the page has drawn.
  api(`/series/${s.id}/speaking`)
    .then((d) => {
      const box = document.getElementById("sspeak");
      if (box) box.innerHTML = `<h2>Who speaks</h2>${seriesSpeakingHtml(d, s)}`;
    })
    .catch(() => {});

  document.getElementById("sopen")?.addEventListener("sl-change", async (e) => {
    const row = e.target.closest(".ai-item");
    if (!row) return;
    row.classList.toggle("done", e.target.checked);
    await api(`/action-items/${row.dataset.id}`, { method: "PATCH", body: JSON.stringify({ done: e.target.checked }) });
  });
  const styleText = document.getElementById("sstyletext");
  const styleSave = document.getElementById("sstylesave");
  let savedStyle = s.summaryStyle;
  styleText.addEventListener("sl-input", () => (styleSave.disabled = styleText.value.trim() === savedStyle));
  styleSave.onclick = async () => {
    styleSave.loading = true;
    try {
      savedStyle = (await api(`/series/${s.id}`, { method: "PATCH", body: JSON.stringify({ summaryStyle: styleText.value }) })).summaryStyle;
      styleText.value = savedStyle;
      styleSave.disabled = true;
      document.getElementById("sstylestate").textContent = savedStyle ? "In use" : "None set: the standard summary is used";
      notify(savedStyle ? "Saved. The next summary of this meeting follows it." : "Cleared. The standard summary is used.", "success");
    } catch (err) {
      notify(err.message, "danger");
    } finally {
      styleSave.loading = false;
    }
  };
  const name = document.getElementById("sname");
  name.onchange = async () => {
    if (!name.value.trim()) return void (name.value = s.name);
    await api(`/series/${s.id}`, { method: "PATCH", body: JSON.stringify({ name: name.value.trim() }) });
    notify("Meeting renamed.", "success");
  };
  const dlg = document.getElementById("smergeDlg");
  document.getElementById("smerge").onclick = () => dlg.show();
  document.getElementById("smergeCancel").onclick = () => dlg.hide();
  document.getElementById("smergeGo").onclick = async () => {
    const into = document.getElementById("smergeInto").value;
    if (!into) return;
    await api(`/series/${s.id}/merge`, { method: "POST", body: JSON.stringify({ into: Number(into) }) });
    await dlg.hide();
    notify("Merged.", "success");
    location.hash = `#/meetings/${into}`;
  };
  for (const b of view.querySelectorAll("[data-out]"))
    b.onclick = async () => {
      await api(`/meetings/${b.dataset.out}/series`, { method: "POST", body: JSON.stringify({ seriesId: null }) });
      notify("Taken out. It's still in Captures.", "success");
      route();
    };

  const form = document.getElementById("saskf");
  if (!form) return;
  const chat = document.getElementById("chat");
  const history = [];
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = form.querySelector("sl-input");
    const q = input.value.trim();
    if (!q) return;
    input.value = "";
    chat.insertBefore(bubble("user", q), form);
    const thinking = bubble("bot", "…");
    chat.insertBefore(thinking, form);
    try {
      const r = await api(`/series/${s.id}/ask`, { method: "POST", body: JSON.stringify({ question: q, history }) });
      // [#3] in an answer opens that capture.
      const byN = new Map(r.captures.map((c) => [String(c.n), c]));
      thinking.innerHTML = esc(r.text).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>").replace(/\[#(\d+)([^\]]*)\]/g, (all, n, rest) => {
        const c = byN.get(n);
        return c ? `<a href="#/m/${c.id}" title="Open the capture">[${new Date(c.started_at).toLocaleDateString([], { day: "numeric", month: "short" })}${esc(rest)}]</a>` : all;
      });
      history.push({ role: "user", content: q }, { role: "assistant", content: r.text });
    } catch (err) {
      thinking.textContent = err.message;
      thinking.classList.add("err");
    }
  });
}

function bubble(kind, text) {
  const el = document.createElement("div");
  el.className = `msg ${kind}`;
  el.textContent = text;
  return el;
}

async function openEventPicker(m) {
  const box = document.getElementById("cal-picker");
  box.innerHTML = loading("Loading events…");
  const { events, suggestion } = await api(`/meetings/${m.id}/match-candidates`);
  if (!events.length) {
    box.innerHTML = `<p class="muted small" style="margin-top:12px">No calendar events around this time. Connect Google in
      <a href="#/settings/connections">Settings › Connections</a>, or sync again.</p>`;
    return;
  }
  const t = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  box.innerHTML = `<div style="margin-top:14px;border-top:1px solid var(--line);padding-top:12px">
    <sl-radio-group id="ev" label="Which event was this?" value="${esc(m.calendar_event_id || "")}">
      ${events
        .map(
          (e) => `<sl-radio value="${esc(e.id)}">${esc(e.title)}${e.id === suggestion ? " (suggested)" : ""}
            <span class="muted small" style="display:block">${t(e.start_at)}–${t(e.end_at)} · ${e.attendees.length} invited</span></sl-radio>`,
        )
        .join("")}
    </sl-radio-group>
    <div class="row" style="margin-top:10px">
      <sl-button size="small" variant="primary" id="save-event">Link</sl-button>
      <sl-button size="small" id="clear-event">Not on the calendar</sl-button>
    </div>
  </div>`;
  document.getElementById("save-event").onclick = async () => {
    const v = document.getElementById("ev").value;
    if (!v) return;
    await api(`/meetings/${m.id}/match`, { method: "POST", body: JSON.stringify({ eventId: v, adoptTitle: !!m.title_is_generic }) });
    renderMeeting(m.id, "notes");
  };
  document.getElementById("clear-event").onclick = async () => {
    await api(`/meetings/${m.id}/match`, { method: "POST", body: JSON.stringify({ eventId: null }) });
    renderMeeting(m.id, "notes");
  };
}

// ---------------------------------------------------------------- settings

const NAME_TAGS = ["{title}", "{date}", "{time}", "{platform}", "{people}", "{part}", "{year}", "{month}", "{day}"];

async function showHook() {
  const box = document.getElementById("hookstate");
  if (!box) return;
  const st = await api("/webhook").catch(() => null);
  if (!st) return;
  box.innerHTML = st.address && !st.enabled ? tag("Needs a secret", "warning") : !st.enabled ? tag("Off", "neutral") : st.failing ? tag(`${st.failing} failing`, "danger") : tag("On", "success");
  const res = document.getElementById("hookresult");
  if (res && !res.innerHTML && st.enabled)
    res.textContent = st.lastError && st.failing
      ? `Last error: ${st.lastError}`
      : st.lastSentAt
        ? `${st.sent} sent, last ${when(st.lastSentAt)}.`
        : "Nothing sent yet.";
}

function showSync(st) {
  const box = document.getElementById("syncstate");
  const last = document.getElementById("synclast");
  if (!box || !st) return;
  box.innerHTML = st.error ? tag("Problem", "danger") : st.enabled ? tag("On", "success") : tag("Off", "neutral");
  last.textContent = st.error
    ? st.error
    : st.lastAt
      ? `Last synced ${when(st.lastAt)}: ${st.sent} sent, ${st.received} received${st.removed ? `, ${st.removed} removed` : ""}.${st.settingsAt ? ` Settings from ${st.settingsFrom || "another computer"} applied ${when(st.settingsAt)}.` : ""}`
      : st.enabled
        ? "Not synced yet."
        : "Needs Google connected with Drive.";
}

// ------------------------------------------------------------------ updates

async function checkUpdates() {
  const bar = document.getElementById("updatebar");
  const u = await api("/update").catch(() => null);
  if (!u?.behind) return (bar.hidden = true);
  bar.hidden = false;
  bar.innerHTML = `<sl-alert variant="primary" open>
      <sl-icon slot="icon" name="arrow-up-circle"></sl-icon>
      <div class="row"><b style="flex:1">A ClearNote update is ready (${u.behind} change${u.behind === 1 ? "" : "s"}).</b>
        <sl-button size="small" id="upd-go" variant="primary" ${u.dirty ? "disabled" : ""}>Update now</sl-button></div>
      <ul class="points small" style="margin:6px 0 0">${u.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
      ${u.dirty ? `<p class="small" style="margin:6px 0 0">This computer has its own changes to ClearNote's files, so it can't update with one click.</p>` : ""}
    </sl-alert>`;
  document.getElementById("upd-go").onclick = async (e) => {
    e.target.loading = true;
    const before = (await api("/version").catch(() => ({}))).commit;
    const r = await api("/update/apply", { method: "POST", body: "{}" }).catch((err) => ({ error: err.message }));
    if (!r.ok) {
      e.target.loading = false;
      return notify(r.error || "Update failed.", "danger");
    }
    bar.querySelector("b").textContent = "Updating and restarting ClearNote…";
    for (let i = 0; i < 60; i++) {
      await new Promise((ok) => setTimeout(ok, 2000));
      const v = await api("/version").catch(() => null);
      if (v?.commit && v.commit !== before) return location.reload();
    }
    notify("ClearNote didn't come back after the update. Check ~/Library/Logs/clearnote.log.", "danger");
  };
}

// ------------------------------------------------------------------ model picker
// A list from the provider, with prices, instead of a typed model name, so a
// retired or mistyped model shows up here before it fails a summary.

const price = (m) =>
  m.inPerM == null ? "price not listed" : `$${+m.inPerM.toFixed(2)} in / $${+m.outPerM.toFixed(2)} out per million tokens`;

function modelPicker(key, provider, value, help) {
  return `<div class="stack" style="gap:6px" data-models="${provider}" data-help="${esc(help)}" data-value="${esc(value)}">
    ${provider === "openrouter" ? `<sl-input class="mfilter" size="small" placeholder="Filter the list: claude, gpt, gemini…" clearable></sl-input>` : ""}
    <sl-select data-key="${key}" label="Model" value="${esc(value)}">
      <sl-option value="${esc(value)}">${esc(value)}</sl-option>
    </sl-select>
    <div class="field-hint mhint">${esc(help)} Loading the models on offer…</div>
  </div>`;
}

async function loadModelPickers() {
  for (const box of view.querySelectorAll("[data-models]")) {
    const provider = box.dataset.models;
    const label = provider === "openrouter" ? "OpenRouter" : "Anthropic";
    const select = box.querySelector("sl-select");
    const hint = box.querySelector(".mhint");
    const help = box.dataset.help;
    const r = await api(`/ai/models?provider=${provider}`).catch((err) => ({ error: err.message, models: [] }));
    if (r.error) {
      hint.innerHTML = `${esc(help)} <span style="color:var(--sl-color-warning-600)">Couldn't load ${label}'s list: ${esc(r.error)}</span>`;
      continue;
    }
    // The saved choice, from the page as rendered: the select's own value may
    // not be settled yet while its options are still being upgraded.
    const current = box.dataset.value;
    let picked = current;
    select.addEventListener("sl-change", () => (picked = select.value));
    const fill = (filter = "") => {
      const f = filter.toLowerCase();
      const keep = r.models.filter((m) => !f || m.id.toLowerCase().includes(f) || m.name.toLowerCase().includes(f) || m.id === picked);
      const retired = r.models.some((m) => m.id === current) ? "" : `<sl-option value="${esc(current)}">${esc(current)} (no longer offered)</sl-option>`;
      select.innerHTML =
        retired + keep.map((m) => `<sl-option value="${esc(m.id)}">${esc(m.name)}<small slot="suffix" class="muted">${price(m)}</small></sl-option>`).join("");
      setTimeout(() => (select.value = picked));
    };
    fill();
    const showHint = () => {
      const m = r.models.find((x) => x.id === picked);
      hint.innerHTML = m
        ? `${esc(help)} <code>${esc(m.id)}</code>: ${price(m)}.`
        : `<span style="color:var(--sl-color-danger-600)">${esc(picked)} isn't offered by ${label} any more. Pick another model, or summaries will fail.</span>`;
    };
    setTimeout(showHint);
    select.addEventListener("sl-change", () => setTimeout(showHint));
    const filter = box.querySelector(".mfilter");
    if (filter) filter.addEventListener("sl-input", () => fill(filter.value));
  }
}

function txSetupRow(audio) {
  if (!audio) return `<span class="muted">Couldn't check this Mac's transcription setup.</span>`;
  const st = audio.setup || {};
  if (st.running) return `<sl-spinner></sl-spinner><span>${esc(st.step)}${st.pct != null ? ` ${st.pct}%` : ""}</span>`;
  if (audio.ready)
    return `${tag("Set up", "success")}<span>Transcribes on this Mac with whisper.cpp (${esc(audio.model)}). Nothing is sent anywhere.</span>`;
  return `${tag("Not set up", "neutral")}
    <span style="flex:1 1 260px">Needs whisper.cpp, ffmpeg and a speech model (about ${audio.downloadMb} MB download). Missing: ${esc(audio.missing.join(", "))}.
      ${audio.homebrew ? "" : `Install Homebrew from brew.sh first.`}
      ${st.error ? `<br><span style="color:var(--sl-color-danger-600)">${esc(st.error)}</span>` : ""}</span>
    <sl-button id="txsetup-go" ${audio.homebrew ? "" : "disabled"}>Set up on this Mac</sl-button>`;
}

function wireTxSetup() {
  const box = document.getElementById("txsetup");
  if (!box) return;
  const poll = async () => {
    const a = await api("/audio/status").catch(() => null);
    if (!document.body.contains(box)) return;
    box.innerHTML = txSetupRow(a);
    wireTxSetup(); // polls again while setup is running
  };
  const go = document.getElementById("txsetup-go");
  if (go) go.onclick = async () => {
    go.loading = true;
    await api("/audio/setup", { method: "POST", body: "{}" });
    setTimeout(poll, 500);
  };
  if (box.querySelector("sl-spinner")) setTimeout(poll, 1500);
}

async function renderSettings(tabName = "general") {
  const flash = new URLSearchParams(location.hash.split("?")[1] || "").get("google");
  if (flash) tabName = "connections";
  view.innerHTML = loading("Loading settings…");
  const [cfg, status, audio, sync, ver, gem, con] = await Promise.all([
    api("/settings"),
    api("/google/status"),
    api("/audio/status").catch(() => null),
    api("/sync").catch(() => null),
    api("/version").catch(() => null),
    api("/gemini").catch(() => null),
    api("/contacts").catch(() => null),
  ]);
  const syncDevice = sync?.device;
  const v = cfg.values;
  const sec = cfg.secrets;
  const locked = new Set(cfg.locked);
  const dis = (k) => (locked.has(k) ? "disabled" : "");
  const lockHelp = (k, help = "") => (locked.has(k) ? "Set by an environment variable." : help);

  const sw = (k, label, hint = "") => `<div class="setting"><span>${label}${hint ? `<span class="hint">${hint}</span>` : ""}</span>
    <sl-switch data-key="${k}" ${v[k] ? "checked" : ""} ${dis(k)}></sl-switch></div>`;
  const input = (k, label, placeholder = "", help = "") =>
    `<sl-input data-key="${k}" label="${esc(label)}" value="${esc(v[k] ?? "")}" placeholder="${esc(placeholder)}" help-text="${esc(lockHelp(k, help))}" ${dis(k)}></sl-input>`;
  const secret = (k, label, placeholder) => `<div class="row" style="align-items:flex-end">
    <sl-input data-secret="${k}" type="password" label="${esc(label)}" autocomplete="off" style="flex:1"
      placeholder="${sec[k].set ? `Saved (${esc(sec[k].hint)}). Paste a new one to replace it.` : esc(placeholder)}"
      help-text="${esc(lockHelp(k))}" ${dis(k)}></sl-input>
    ${sec[k].set && !locked.has(k) ? `<sl-button data-clear="${k}">Remove</sl-button>` : ""}
  </div>`;
  const redirect = `${location.origin}/api/google/callback`;
  const driveNeeded = (v.saveNotes || v.saveAudio === "drive") && !status.drive;

  view.innerHTML = `
    <h1>Settings</h1>
    <p class="sub">Stored only on this computer, in <code>${esc(cfg.file)}</code>, readable only by you. Keys are never shown again after saving.</p>
    ${
      flash
        ? `<sl-alert variant="${flash === "connected" ? "success" : "danger"}" open closable style="margin-bottom:16px">
             <sl-icon slot="icon" name="${flash === "connected" ? "check2-circle" : "exclamation-octagon"}"></sl-icon>
             ${flash === "connected" ? "Google connected." : `Could not connect Google: ${esc(flash)}`}</sl-alert>`
        : ""
    }
    <div class="settings">
      <sl-tab-group id="stabs" placement="start">
        <sl-tab slot="nav" panel="general">General</sl-tab>
        <sl-tab slot="nav" panel="rules">Rules</sl-tab>
        <sl-tab slot="nav" panel="recording">Recording</sl-tab>
        <sl-tab slot="nav" panel="ai">AI summaries</sl-tab>
        <sl-tab slot="nav" panel="usage">Usage</sl-tab>
        <sl-tab slot="nav" panel="saving">Saving &amp; names</sl-tab>
        <sl-tab slot="nav" panel="connections">Connections</sl-tab>
        <sl-tab slot="nav" panel="advanced">Advanced</sl-tab>

        <sl-tab-panel name="general"><div class="panel stack">
          <h2>General</h2>
          ${input("displayName", "Your name", "e.g. Ada Lovelace", "Captions call you “You”. This puts your name in transcripts and notes.")}
          ${sw("autoCapture", "Capture every call automatically", "Captions start when you join a Meet, Zoom or Teams call in Chrome.")}
          ${input("otherNames", "Other names you appear under", "+66 92 123 4567, Scotty", "A phone number you dial in from, or a nickname. \"This is me\" on a person's page adds to this.")}
          ${input("otherEmails", "Your other email addresses", "me@gmail.com, me@work.com", "So ClearNote knows they're you: you're left out of People and marked as yourself when captures are sent to another app.")}
          ${sw("showActionItems", "Show Action items in the menu", "Next steps still appear on each capture's page either way.")}
          ${sw("hideCaptions", "Hide the platform's caption overlay", "Captions stay on so ClearNote can read them, but off your screen.")}
          <p class="field-hint" style="margin:0">What appears on a call's page, and when ClearNote captures at all, is set per situation in
            <a href="#/settings/rules">Rules</a>. The ClearNote icon in Chrome's toolbar always shows the state without blinking:
            normal colours while captions are captured, muted red while audio is recorded.</p>
        </div></sl-tab-panel>

        <sl-tab-panel name="rules"><div id="rules" class="stack">${loading("Loading rules…")}</div></sl-tab-panel>

        <sl-tab-panel name="recording"><div class="panel stack">
          <h2>Recording and transcription</h2>
          ${sw("oneClickRecord", "Start straight away", "Clicking the ClearNote icon starts the ticked choices at once, without the Start button. Chrome requires that click either way; recording can't start on its own.")}
          ${sw("recordMic", "Record my microphone with the call", "Your voice on its own track, so the transcript knows which lines are yours. Chrome asks permission once, from the extension's own settings.")}
          <h3>Improve transcripts with audio</h3>
          <p class="muted" style="margin:0">Captions are the quick, free transcript and need nothing extra. When you also record a call's audio, ClearNote can transcribe it
            on this Mac and combine it with the captions: more accurate words, with speaker names still taken from the captions.
            Audio recorded on a page with no captions is always transcribed when this Mac is set up.</p>
          <sl-select data-key="enhanceTranscripts" label="When a call has captions and audio" value="${esc(v.enhanceTranscripts)}">
            <sl-option value="off">Keep the audio as files; captions are the transcript</sl-option>
            <sl-option value="local">Improve the transcript using the audio, on this Mac</sl-option>
          </sl-select>
          <div class="row" id="txsetup">${txSetupRow(audio)}</div>
          <p class="field-hint" style="margin:0">To record: click the ClearNote icon in Chrome's toolbar, check the ticked choices, then Start. Or press Option+Shift+R.
            The icon itself shows the state: grey when idle, normal while capturing captions, muted red while recording audio.</p>
        </div></sl-tab-panel>

        <sl-tab-panel name="ai"><div class="panel stack">
          <div class="row"><h2 style="margin:0">AI summaries</h2>${tag(cfg.ai.configured ? `On: ${cfg.ai.order.join(", then ")}` : "Off", cfg.ai.configured ? "success" : "neutral")}</div>
          <p class="muted" style="margin:0">Summaries, next steps and questions about each capture. Separate from transcription, which never uses these. Add a key for either provider. With both, one is tried first and the other if it fails.</p>
          <sl-select data-key="aiPrimary" label="Use first" value="${esc(v.aiPrimary)}">
            <sl-option value="anthropic">Anthropic</sl-option>
            <sl-option value="openrouter">OpenRouter</sl-option>
          </sl-select>
          ${sw("aiBackup", "If it fails, try the other provider")}
          <h3>Anthropic</h3>
          ${secret("anthropicKey", "API key", "sk-ant-…")}
          ${modelPicker("anthropicModel", "anthropic", v.anthropicModel, "Create a key at console.anthropic.com.")}
          <div class="row"><sl-button data-test="anthropic">Test Anthropic</sl-button><span id="test-anthropic" class="small"></span></div>
          <h3>OpenRouter</h3>
          ${secret("openrouterKey", "API key", "sk-or-…")}
          ${modelPicker("openrouterModel", "openrouter", v.openrouterModel, "Create a key at openrouter.ai.")}
          <div class="row"><sl-button data-test="openrouter">Test OpenRouter</sl-button><span id="test-openrouter" class="small"></span></div>
        </div></sl-tab-panel>

        <sl-tab-panel name="usage"><div id="usage" class="stack">${loading("Loading spending…")}</div></sl-tab-panel>

        <sl-tab-panel name="saving"><div class="stack">
          <div class="panel stack">
            <h2>Where captures are saved</h2>
            <p class="muted" style="margin:0">Both update automatically when you fix the transcript, add a summary or re-transcribe.</p>
            ${driveNeeded ? `<sl-alert variant="warning" open><sl-icon slot="icon" name="exclamation-triangle"></sl-icon>Saving to Drive needs Google ${status.connected ? "reconnected once to add Drive access" : "connected"}: see <a href="#/settings/connections">Connections</a>.</sl-alert>` : ""}
            ${sw("saveNotes", "Save notes to Google Drive", "One Google Doc per capture, like Gemini's meeting notes, with a notes tab and a transcript tab. Calls and other captures share the folder.")}
            <div data-show="saveNotes" class="stack">
              ${input("notesFolderName", "ClearNote folder in Drive", "ClearNote", "One folder: notes at the top, audio in an Audio subfolder, data for your other computers in a Sync subfolder. Afterwards rename or move it in Drive; ClearNote keeps using it.")}
              ${v.notesFolderId ? `<a href="https://drive.google.com/drive/folders/${esc(v.notesFolderId)}" target="_blank" rel="noreferrer">Open the ClearNote folder in Drive</a>` : ""}
            </div>
            <sl-radio-group data-key="saveAudio" label="Save audio files" value="${esc(v.saveAudio)}" help-text="Three MP3s per recording: everything mixed together, the tab's sound alone, and your microphone alone.">
              <sl-radio value="off">Don't save</sl-radio>
              <sl-radio value="drive">To Google Drive</sl-radio>
              <sl-radio value="local">To a folder on this computer</sl-radio>
            </sl-radio-group>
            <div data-show-audio="drive" class="stack">
              ${input("audioFolderName", "Audio subfolder name", "Audio", "Inside the ClearNote folder.")}
              ${v.audioFolderId ? `<a href="https://drive.google.com/drive/folders/${esc(v.audioFolderId)}" target="_blank" rel="noreferrer">Open the audio folder in Drive</a>` : ""}
            </div>
            <div data-show-audio="local" class="stack">
              <div class="row">
                <input type="hidden" data-key="audioLocalPath" value="${esc(v.audioLocalPath || "")}" />
                <span class="pathbox" id="audioPathShow">${esc(v.audioLocalPath || "~/ClearNote Audio")}${v.audioLocalPath ? "" : " (default)"}</span>
                <sl-button id="chooseFolder"><sl-icon slot="prefix" name="folder2-open"></sl-icon>Choose folder…</sl-button>
              </div>
              <p class="field-hint" style="margin:0">A folder synced by Google Drive, Dropbox or iCloud works too.</p>
            </div>
          </div>

          <div class="panel stack">
            <h2>File names</h2>
            <p class="muted" style="margin:0">Click a field, then a tag to add it. Calls and other captures (YouTube, websites) are named separately; examples use your latest of each.</p>
            <div class="tags">${NAME_TAGS.map((t) => `<sl-button size="small" pill data-tag="${t}">${t}</sl-button>`).join("")}</div>
            <div class="names">
              <h3 class="names-head">Calls (Meet, Zoom, Teams)</h3>
              <label for="n-notes">Notes Doc</label>
              <sl-input id="n-notes" data-key="notesDocName" data-name value="${esc(v.notesDocName)}"></sl-input>
              <span class="example" id="ex-notes"></span>
              <label for="n-audio">Audio files</label>
              <sl-input id="n-audio" data-key="audioFileName" data-name value="${esc(v.audioFileName)}"></sl-input>
              <span class="example" id="ex-audio"></span>
              <h3 class="names-head">Other captures (YouTube, websites)</h3>
              <label for="n-notes2">Notes Doc</label>
              <sl-input id="n-notes2" data-key="notesDocNameOther" data-name value="${esc(v.notesDocNameOther)}"></sl-input>
              <span class="example" id="ex-notes2"></span>
              <label for="n-audio2">Audio files</label>
              <sl-input id="n-audio2" data-key="audioFileNameOther" data-name value="${esc(v.audioFileNameOther)}"></sl-input>
              <span class="example" id="ex-audio2"></span>
              <h3 class="names-head">Both</h3>
              <label for="n-tab1">Doc tab: notes</label>
              <sl-input id="n-tab1" data-key="tabNotesName" value="${esc(v.tabNotesName)}"></sl-input>
              <label for="n-tab2">Doc tab: transcript</label>
              <sl-input id="n-tab2" data-key="tabTranscriptName" value="${esc(v.tabTranscriptName)}"></sl-input>
            </div>
            <div class="parts">
              <sl-input data-key="partMixed" data-name label="{part} for everyone" value="${esc(v.partMixed)}"></sl-input>
              <sl-input data-key="partCall" data-name label="{part} for the tab's sound" value="${esc(v.partCall)}"></sl-input>
              <sl-input data-key="partMic" data-name label="{part} for your mic" value="${esc(v.partMic)}"></sl-input>
            </div>
            <p class="field-hint" style="margin:0">Renaming a tab applies to new notes; existing Docs get the new tab names the next time they're saved.</p>
          </div>
        </div></sl-tab-panel>

        <sl-tab-panel name="connections"><div class="stack">
          <div class="panel stack">
            <div class="row"><h2 style="margin:0">Google</h2>${tag(
              status.connected ? (status.drive ? "Connected" : "Reconnect for Drive") : status.configured ? "Ready to connect" : "Not set up",
              status.connected && status.drive ? "success" : status.connected || status.configured ? "warning" : "neutral",
            )}</div>
            ${
              status.connected
                ? `<p style="margin:0">Connected as <b>${esc(status.email || "unknown")}</b> · ${status.eventCount} events · last synced ${status.lastSyncAt ? when(status.lastSyncAt) : "never"}</p>
                   <ul class="points muted" style="margin:0"><li>Calendar: read only</li><li>Drive: only the files ClearNote creates</li></ul>
                   ${status.drive ? "" : `<sl-alert variant="warning" open><sl-icon slot="icon" name="exclamation-triangle"></sl-icon>Connected for the calendar only. Reconnect once so ClearNote can save to Drive.</sl-alert>
                     <sl-button variant="primary" href="/api/google/connect">Reconnect Google</sl-button>`}
                   <div id="calendars"></div>
                   <div class="row"><sl-button id="sync"><sl-icon slot="prefix" name="arrow-repeat"></sl-icon>Sync calendar now</sl-button>
                     <sl-button id="disconnect" variant="danger" outline>Disconnect</sl-button></div>`
                : `<p class="muted" style="margin:0">Reads your calendar to match each call to its event and invitees (it never changes your calendar),
                     and saves notes and audio to Drive. In Drive, ClearNote can only see the files it creates.</p>
                   ${
                     status.configured
                       ? `<sl-button variant="primary" href="/api/google/connect"><sl-icon slot="prefix" name="google"></sl-icon>Connect Google</sl-button>`
                       : `<sl-details summary="One-time setup (about five minutes)" open>
                            <p class="field-hint">Google asks every app that reads a calendar to have its own sign-in setup. Make one once, in your own Google account, then paste two values below.</p>
                            <ol class="steps">
                              <li>Open <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">Google Cloud</a> and create a project.</li>
                              <li>Enable <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noreferrer">Google Calendar API</a>,
                                <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noreferrer">Google Drive API</a> and
                                <a href="https://console.cloud.google.com/apis/library/docs.googleapis.com" target="_blank" rel="noreferrer">Google Docs API</a>.</li>
                              <li>In <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noreferrer">Google Auth Platform</a>, choose <b>Internal</b> for a Google Workspace account. With personal Gmail choose <b>External</b>, add yourself as a test user, then <b>Publish app</b>, or you'll be signed out every 7 days.</li>
                              <li>Under <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">Clients</a>, create a <b>Web application</b> client with this redirect URI:
                                <div class="row" style="margin-top:6px"><code class="pathbox">${esc(redirect)}</code><sl-copy-button value="${esc(redirect)}"></sl-copy-button></div></li>
                              <li>Paste the client ID and secret below, Save, then Connect.</li>
                            </ol>
                          </sl-details>`
                   }
                   ${input("googleClientId", "Client ID", "….apps.googleusercontent.com")}
                   ${secret("googleClientSecret", "Client secret", "GOCSPX-…")}`
            }
          </div>
          ${status.connected ? `<div class="panel" id="upcoming"></div>` : ""}
          <div class="panel stack">
            <div class="row"><h2 style="margin:0">Send finished captures to another app</h2><span id="hookstate"></span></div>
            <p class="muted" style="margin:0">When a capture is finished, ClearNote sends it (kind, source, people, summary, next steps, calendar event and the full transcript) as JSON to this
              address: your own notes system, an automation tool such as Zapier or n8n, or a script. Changes later on, such as a regenerated summary,
              are sent again. Only the computer that recorded a capture sends it.</p>
            ${input("webhookUrl", "Address", "https://example.com/clearnote", "Must accept a POST with a JSON body. Leave empty to turn this off.")}
            ${secret("webhookSecret", "Signing secret (required)", "A long random string the receiver also knows")}
            <div class="row"><sl-button id="hookgen" size="small"><sl-icon slot="prefix" name="key"></sl-icon>Generate a secret</sl-button>
              <span class="field-hint" id="hookgenhint">Give the receiver the same secret. ClearNote never sends unsigned.</span></div>
            <p class="field-hint" style="margin:0">Each request carries <code>X-ClearNote-Timestamp</code> and <code>X-ClearNote-Signature: sha256=…</code>,
              an HMAC-SHA256 of <code>timestamp.body</code>, so the receiver can check it came from you and turn away old or replayed requests.</p>
            <div class="row" style="gap:16px"><span>Send:</span>
              ${["call:Calls", "youtube:YouTube", "web:Websites"].map((x) => {
                const [k, label] = x.split(":");
                return `<sl-checkbox data-kind="${k}" ${String(v.webhookKinds || "call").split(",").includes(k) ? "checked" : ""}>${label}</sl-checkbox>`;
              }).join("")}</div>
            ${sw("webhookSendOthers", "Also send captures recorded on my other computers", "They arrive here through sync, and go out from this computer once their transcript and summary are in. Use one computer as the sender: leave the address empty on the others, or turn this off there, so each capture is sent once.")}
            <div class="row"><sl-button id="hooktest">Send a test</sl-button><sl-button id="hookpast">Also send past captures</sl-button><span id="hookresult" class="small"></span></div>
          </div>
          <div class="panel stack">
            <div class="row"><h2 style="margin:0">Google Meet notes (Gemini)</h2>${tag(
              !status.connected ? "Connect Google first" : gem?.canRead ? "Connected" : "Needs Drive reading",
              status.connected && gem?.canRead ? "success" : "warning",
            )}</div>
            <p class="muted" style="margin:0">Google Meet writes its own notes for calls you host and saves them in your Drive. ClearNote can link each one to its capture
              and show Gemini's summary there, so nothing is paid for twice. You can still write ClearNote's own summary on any call.</p>
            ${
              status.connected && !gem?.canRead
                ? `<sl-alert variant="primary" open><sl-icon slot="icon" name="info-circle"></sl-icon>This needs permission to read your Drive (read only: ClearNote never changes or deletes files it didn't make). Google will ask you to approve it.</sl-alert>
                   <div class="row"><sl-button variant="primary" href="/api/google/connect?driveRead=1"><sl-icon slot="prefix" name="google"></sl-icon>Allow reading Drive</sl-button></div>`
                : ""
            }
            ${sw("geminiNotes", "Link Gemini's notes to my captures")}
            ${sw("geminiImport", "Also add past Google Meet calls that have Gemini notes", "Each becomes a capture with its date, people and Gemini's summary. No transcript or audio, and nothing is sent to an AI.")}
            <div class="row"><sl-button id="gemscan" ${status.connected && gem?.canRead ? "" : "disabled"}><sl-icon slot="prefix" name="arrow-repeat"></sl-icon>Look for Gemini notes now</sl-button>
              <span id="gemlast" class="muted small">${gem ? `${gem.docs} found · ${gem.linked} linked to captures${gem.scannedAt ? ` · last looked ${when(gem.scannedAt)}` : ""}` : ""}</span></div>
          </div>
          <div class="panel stack">
            <div class="row"><h2 style="margin:0">Google Contacts</h2>${tag(
              !status.connected ? "Connect Google first" : con?.error ? "Needs attention" : con?.canRead ? "Connected" : "Needs permission",
              status.connected && con?.canRead && !con?.error ? "success" : "warning",
            )}</div>
            <p class="muted" style="margin:0">ClearNote can read your Google Contacts to tidy the People list: the real name for someone known only by
              their address, their company and job title where you haven't typed one, and one entry for someone with two addresses.
              It only reads; nothing in Google Contacts is changed.</p>
            ${
              status.connected && !con?.canRead
                ? `<div class="row"><sl-button variant="primary" href="/api/google/connect?contacts=1"><sl-icon slot="prefix" name="google"></sl-icon>Allow reading contacts</sl-button></div>`
                : ""
            }
            ${
              con?.error
                ? `<sl-alert variant="warning" open><sl-icon slot="icon" name="exclamation-triangle"></sl-icon>${esc(con.error)}${
                    /People API/.test(con.error)
                      ? ` Open <a href="${esc(con.errorUrl || "https://console.cloud.google.com/apis/library/people.googleapis.com")}" target="_blank" rel="noreferrer">the People API page</a> for your Google project, click Enable, wait a minute, then click Read contacts now.`
                      : ""
                  }</sl-alert>`
                : ""
            }
            ${sw("googleContacts", "Use my Google Contacts for People")}
            <div class="row"><sl-button id="consync" ${status.connected && con?.canRead ? "" : "disabled"}><sl-icon slot="prefix" name="arrow-repeat"></sl-icon>Read contacts now</sl-button>
              <span id="conlast" class="muted small">${con?.at ? `${con.contacts} addresses read · ${con.matched} match people here · last read ${when(con.at)}` : ""}</span></div>
          </div>
          <div class="panel stack">
            <div class="row"><h2 style="margin:0">Your other computers</h2><span id="syncstate"></span></div>
            <p class="muted" style="margin:0">Captures from any of your computers show up on all of them, and so do your settings. Each computer shares
              through the Sync folder inside your ClearNote folder in Google Drive. Install ClearNote on the other
              computer, paste the same Google client ID and secret, and connect the same Google account.</p>
            <ul class="muted small" style="margin:0;padding-left:18px">
              <li><b>Shared:</b> captures (transcript, summary, next steps, people, which transcript is in use), your settings and rules, and how calls are grouped into Meetings. When the same setting is changed on two computers, the later change wins.</li>
              <li><b>Kept on each computer:</b> AI keys and the Google client secret, the connection that sends captures to another app, this computer's name, folders on its disk, and transcribing audio on this Mac. Audio files stay where they were saved.</li>
            </ul>
            ${sw("syncDrive", "Share captures and settings with my other computers")}
            ${input("deviceName", "This computer's name", syncDevice || "", "Shown on captures made here when you look at them on another computer.")}
            <div class="row"><sl-button id="syncnow"><sl-icon slot="prefix" name="arrow-repeat"></sl-icon>Sync now</sl-button><span id="synclast" class="muted small"></span></div>
          </div>
        </div></sl-tab-panel>

        <sl-tab-panel name="advanced"><div class="panel stack">
          <h2>Advanced</h2>
          ${sw("debug", "Log capture details to the call page's console", "For fixing a call platform that stopped capturing.")}
          <p style="margin:0"><b>Settings file:</b> <code>${esc(cfg.file)}</code></p>
          <p class="muted" style="margin:0">The extension's server address and sync token are set in the extension's own options (right-click the ClearNote icon › Options).</p>
          <h3>Updates</h3>
          <p class="muted" style="margin:0">ClearNote checks <code>${esc(ver?.remote || "its GitHub copy")}</code> for new versions every hour. Updating restarts the
            server; the extension reloads itself within ten minutes, once no call is open.</p>
          ${sw("autoUpdate", "Install updates by themselves", "Within the hour, on each of your computers, once no call is being captured or worked on. Off: a banner at the top offers the update.")}
          <div class="row"><span>Version <code>${esc(ver?.commit || "unknown")}</code></span>
            <sl-button id="updcheck" size="small">Check now</sl-button><span id="updresult" class="small"></span></div>
        </div></sl-tab-panel>
      </sl-tab-group>
    </div>
    <div class="savebar"><span class="muted small" id="dirty"></span><sl-button variant="primary" id="save-settings">Save</sl-button></div>`;

  // --- wiring
  const tabs = document.getElementById("stabs");
  showTab(tabs, tabName);
  tabs.addEventListener("sl-tab-show", (e) => {
    history.replaceState(null, "", `#/settings/${e.detail.name}`);
    if (e.detail.name === "connections" && status.connected) loadConnections();
    if (e.detail.name === "usage") loadUsage();
    if (e.detail.name === "rules") loadRules();
    toggleSavebar(e.detail.name);
  });
  if (tabName === "rules") loadRules();
  toggleSavebar(tabName);
  if (tabName === "connections" && status.connected) loadConnections();
  if (tabName === "usage") loadUsage();

  const read = (el) => (el.tagName === "SL-SWITCH" || el.tagName === "SL-CHECKBOX" ? el.checked : el.value);
  const collect = () => {
    const patch = {};
    for (const el of view.querySelectorAll("[data-key]:not([disabled])")) patch[el.dataset.key] = read(el);
    for (const el of view.querySelectorAll("[data-secret]:not([disabled])")) if (el.value.trim()) patch[el.dataset.secret] = el.value.trim();
    const kinds = [...view.querySelectorAll("[data-kind]")];
    if (kinds.length) patch.webhookKinds = kinds.filter((c) => c.checked).map((c) => c.dataset.kind).join(",");
    const cals = [...view.querySelectorAll("[data-cal]")];
    if (cals.length) {
      const picked = cals.filter((c) => c.checked).map((c) => c.dataset.cal);
      patch.calendarIds = picked.length ? picked : ["primary"];
    }
    return patch;
  };
  const save = (patch = collect()) =>
    api("/settings", { method: "PATCH", body: JSON.stringify(patch) }).then((r) => {
      applyMenu(r.values);
      return r;
    });

  const dirty = document.getElementById("dirty");
  const markDirty = () => (dirty.textContent = "Unsaved changes");
  view.addEventListener("sl-change", markDirty);
  view.addEventListener("sl-input", markDirty);

  document.getElementById("save-settings").onclick = async (e) => {
    e.target.loading = true;
    try {
      await save();
      notify("Settings saved.", "success");
      renderSettings(tabs.querySelector("sl-tab[active]")?.panel || tabName);
    } catch (err) {
      notify(err.message, "danger");
      e.target.loading = false;
    }
  };
  for (const b of view.querySelectorAll("[data-clear]")) {
    b.onclick = async () => {
      await save({ [b.dataset.clear]: "" });
      renderSettings(tabs.querySelector("sl-tab[active]")?.panel || tabName);
    };
  }
  wireTxSetup();
  loadModelPickers();
  showHook();
  document.getElementById("hookgen").onclick = () => {
    const box = view.querySelector('[data-secret="webhookSecret"]');
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    box.type = "text";
    box.value = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    box.focus();
    document.getElementById("hookgenhint").textContent = "Copy it into the receiver now, then Save. It isn't shown again after saving.";
  };
  document.getElementById("hooktest").onclick = async (e) => {
    e.target.loading = true;
    await save();
    const r = await api("/webhook/test", { method: "POST", body: "{}" }).catch((err) => ({ ok: false, error: err.message }));
    e.target.loading = false;
    document.getElementById("hookresult").innerHTML = r.ok ? tag(`Received (HTTP ${r.status})`, "success") : tag(`Failed: ${r.error}`, "danger");
  };
  document.getElementById("hookpast").onclick = async (e) => {
    e.target.loading = true;
    await save();
    await api("/webhook/send-past", { method: "POST", body: "{}" });
    e.target.loading = false;
    document.getElementById("hookresult").innerHTML = tag("Sending every past capture in the background", "primary");
    setTimeout(showHook, 5000);
  };
  showSync(sync);
  document.getElementById("gemscan").onclick = async (e) => {
    e.target.loading = true;
    await save();
    const r = await api("/gemini/scan", { method: "POST", body: JSON.stringify({ full: true }) }).catch((err) => ({ error: err.message }));
    e.target.loading = false;
    document.getElementById("gemlast").textContent = r.error
      ? `Couldn't look: ${r.error}`
      : r.reason === "permission"
        ? "Allow reading Drive first."
        : `${r.docs} found · ${r.linked} linked to captures${r.imported ? ` · ${r.imported} past call${r.imported === 1 ? "" : "s"} added just now` : ""}`;
  };
  document.getElementById("consync").onclick = async (e) => {
    e.target.loading = true;
    await save();
    const r = await api("/contacts/sync", { method: "POST", body: "{}" }).catch((err) => ({ error: err.message }));
    e.target.loading = false;
    if (r.reason === "error" || (r.error && !r.ok)) return renderSettings("connections");
    document.getElementById("conlast").textContent =
      r.reason === "permission"
        ? "Allow reading contacts first."
        : r.reason === "off"
          ? "Switched off."
          : `${r.contacts} addresses read · ${r.named} named, ${r.profiled} profiles filled, ${r.merged} merged, ${r.linked} given an address`;
  };
  document.getElementById("syncnow").onclick = async (e) => {
    e.target.loading = true;
    await save();
    showSync(await api("/sync/now", { method: "POST", body: "{}" }).catch((err) => ({ error: err.message })));
    e.target.loading = false;
  };
  document.getElementById("updcheck").onclick = async (e) => {
    e.target.loading = true;
    const u = await api("/update/check", { method: "POST", body: "{}" }).catch((err) => ({ error: err.message }));
    e.target.loading = false;
    document.getElementById("updresult").innerHTML = u.error
      ? tag(`Couldn't check: ${u.error}`, "danger")
      : u.behind
        ? tag(`${u.behind} new change${u.behind === 1 ? "" : "s"}: use the banner at the top to update`, "primary")
        : tag("Up to date", "success");
    checkUpdates();
  };
  for (const b of view.querySelectorAll("[data-test]")) {
    b.onclick = async () => {
      const out = document.getElementById(`test-${b.dataset.test}`);
      b.loading = true;
      await save();
      const r = await api("/ai/test", { method: "POST", body: JSON.stringify({ provider: b.dataset.test }) });
      b.loading = false;
      out.innerHTML = r.ok ? tag(`Works (${r.model})`, "success") : tag(`Failed: ${r.error}`, "danger");
    };
  }

  // Show only the fields that apply to the current choices.
  const toggle = () => {
    const notesOn = view.querySelector('[data-key="saveNotes"]')?.checked;
    const audioTo = view.querySelector('[data-key="saveAudio"]')?.value;
    for (const el of view.querySelectorAll("[data-show=saveNotes]")) el.hidden = !notesOn;
    for (const el of view.querySelectorAll("[data-show-audio]")) el.hidden = el.dataset.showAudio !== audioTo;
  };
  view.addEventListener("sl-change", toggle);
  customElements.whenDefined("sl-switch").then(toggle);
  toggle();

  document.getElementById("chooseFolder").onclick = () =>
    chooseFolder(view.querySelector('[data-key="audioLocalPath"]').value || "~", (picked) => {
      view.querySelector('[data-key="audioLocalPath"]').value = picked;
      document.getElementById("audioPathShow").textContent = picked;
      markDirty();
    });

  // Name templates: tags go into the last name field you clicked; examples update as you type.
  let lastName = document.getElementById("n-notes");
  for (const el of view.querySelectorAll("[data-name]")) el.addEventListener("sl-focus", () => (lastName = el));
  for (const b of view.querySelectorAll("[data-tag]")) {
    b.onclick = () => {
      const cur = lastName.value || "";
      lastName.value = `${cur}${cur && !cur.endsWith(" ") ? " " : ""}${b.dataset.tag}`;
      lastName.focus();
      markDirty();
      preview();
    };
  }
  let pv;
  const preview = () => {
    clearTimeout(pv);
    pv = setTimeout(async () => {
      const body = {};
      for (const el of view.querySelectorAll("[data-name]")) body[el.dataset.key] = el.value;
      try {
        const r = await api("/names/preview", { method: "POST", body: JSON.stringify(body) });
        document.getElementById("ex-notes").textContent = `Example: ${r.call.notes}`;
        document.getElementById("ex-audio").textContent = `Example: ${r.call.audio.mixed}, ${r.call.audio.call}, ${r.call.audio.mic}`;
        document.getElementById("ex-notes2").textContent = `Example: ${r.other.notes}`;
        document.getElementById("ex-audio2").textContent = `Example: ${r.other.audio.mixed}, ${r.other.audio.call}, ${r.other.audio.mic}`;
      } catch {
        /* preview is a nicety */
      }
    }, 250);
  };
  for (const el of view.querySelectorAll("[data-name]")) el.addEventListener("sl-input", preview);
  preview();

  if (status.connected) {
    document.getElementById("sync").onclick = async (e) => {
      e.target.loading = true;
      await api("/google/sync", { method: "POST" });
      notify("Calendar synced.", "success");
      renderSettings("connections");
    };
    document.getElementById("disconnect").onclick = async () => {
      if (!confirm("Disconnect Google? Cached events and calendar matches are removed. Files already in Drive stay there.")) return;
      await api("/google/disconnect", { method: "POST" });
      renderSettings("connections");
    };
  }
}

// --------------------------------------------------------------- rules tab

const SITE_LABELS = {
  calls: "Any call (Meet, Zoom, Teams)",
  meet: "Google Meet",
  zoom: "Zoom",
  teams: "Microsoft Teams",
  youtube: "YouTube",
  domains: "Websites I list",
  any: "Anywhere",
};
const HOST_LABELS = { any: "Anyone hosts", me: "I host", others: "Someone else hosts", unknown: "Not on my calendar" };
const CAPTION_LABELS = { auto: "Capture them automatically", click: "Only when I start it from the ClearNote icon", off: "Don't capture" };
const PANEL_LABELS = { full: "The full panel", compact: "A small label", hidden: "Nothing" };
const AUDIO_LABELS = { click: "Ask me when the call starts", off: "Don't ask" };
const NOTES_LABELS = {
  clearnote: "ClearNote writes them (uses AI credits)",
  google: "Use Google Meet's own; ClearNote only if they don't arrive",
  none: "None, until I ask",
};
const KEEP_AUDIO = { drive: "in Google Drive", local: "in a folder on this computer", off: "nowhere: saving audio is switched off in Saving & names" };

/** One sentence saying what a rule does, in the order things happen. */
function ruleSentence(r, audioTo) {
  const a = r.actions;
  const parts = [];
  parts.push(a.captions === "auto" ? "Captions are captured" : a.captions === "click" ? "Captions are captured when you start it" : "Captions aren't captured");
  parts.push(a.audio === "off" ? "audio isn't offered" : `audio is recorded once you click (Chrome needs that click)${a.saveAudio && audioTo !== "off" ? ` and kept ${KEEP_AUDIO[audioTo] || ""}` : ", then dropped after it's transcribed"}`);
  const notes =
    a.notes === "clearnote"
      ? "ClearNote writes a summary and a notes Doc"
      : a.notes === "google"
        ? "Google Meet's notes are used; if none arrive within 30 minutes, ClearNote writes its own"
        : "no summary or notes Doc is written unless you ask";
  return `${parts.join(", ")}. Afterwards, ${notes}.`;
}
const CALL_SITES = ["calls", "meet", "zoom", "teams"];

let rulesDraft = null;

/** Rules and Usage have their own buttons; hide the page-wide Save there. */
function toggleSavebar(tab) {
  const bar = document.querySelector(".savebar");
  if (bar) bar.hidden = tab === "rules" || tab === "usage";
}

async function loadRules() {
  const box = document.getElementById("rules");
  if (!box) return;
  if (!rulesDraft) rulesDraft = (await api("/rules")).rules;
  const [cfg, gem] = await Promise.all([api("/settings"), api("/gemini").catch(() => null)]);
  const audioTo = cfg.values.saveAudio || "off";
  const opts = (map, val) => Object.entries(map).map(([k, l]) => `<sl-option value="${k}" ${k === val ? "selected" : ""}>${esc(l)}</sl-option>`).join("");
  box.innerHTML = `
    <div class="panel stack">
      <div class="row"><h2 style="margin:0">Rules</h2><span class="spacer"></span>
        <sl-button size="small" id="rules-reset">Reset to defaults</sl-button>
        <sl-button size="small" id="rules-add"><sl-icon slot="prefix" name="plus-lg"></sl-icon>Add rule</sl-button></div>
      <p class="muted" style="margin:0">What ClearNote does in each situation. Checked from the top; the first rule that fits decides.
        Who hosts a call comes from your calendar: the event with that call's link says who organised it.</p>
      <p class="muted" style="margin:0">Capturing captions and recording audio cost nothing. Only notes written by ClearNote use AI credits.
        Kept audio is about 50–60 MB an hour for each of its three files.</p>
    </div>
    ${rulesDraft
      .map((r, i) => {
        const isCall = CALL_SITES.includes(r.match.site);
        return `<div class="panel stack rule" data-i="${i}">
          <div class="row">
            <span class="muted small" style="width:24px">${i + 1}.</span>
            <sl-input size="small" data-f="name" value="${esc(r.name)}" style="flex:1" aria-label="Rule name"></sl-input>
            <sl-icon-button name="arrow-up" label="Move up" data-move="-1" ${i === 0 ? "disabled" : ""}></sl-icon-button>
            <sl-icon-button name="arrow-down" label="Move down" data-move="1" ${i === rulesDraft.length - 1 ? "disabled" : ""}></sl-icon-button>
            <sl-icon-button name="trash" label="Delete rule" data-del></sl-icon-button>
          </div>
          <div class="rulegrid">
            <sl-select size="small" label="Where" data-f="site" value="${esc(r.match.site)}" hoist>${opts(SITE_LABELS, r.match.site)}</sl-select>
            ${
              r.match.site === "domains"
                ? `<sl-input size="small" label="Websites (comma-separated)" data-f="domains" value="${esc(r.match.domains.join(", "))}" placeholder="webinar.example.com, events.acme.com"></sl-input>`
                : `<sl-select size="small" label="Host" data-f="host" value="${esc(r.match.host)}" ${isCall ? "" : "disabled"} hoist help-text="${isCall ? "" : "Only applies to calls"}">${opts(HOST_LABELS, r.match.host)}</sl-select>`
            }
          </div>
          <p class="muted small rulesays" style="margin:0">${esc(ruleSentence(r, audioTo))}</p>
          <h3 class="rulehead">During the call</h3>
          <div class="rulegrid">
            <sl-select size="small" label="Captions" data-f="captions" value="${esc(r.actions.captions)}" hoist>${opts(CAPTION_LABELS, r.actions.captions)}</sl-select>
            <sl-select size="small" label="Audio" data-f="audio" value="${esc(r.actions.audio)}" hoist>${opts(AUDIO_LABELS, r.actions.audio)}</sl-select>
            <sl-select size="small" label="Shown on the page" data-f="panel" value="${esc(r.actions.panel)}" hoist>${opts(PANEL_LABELS, r.actions.panel)}</sl-select>
          </div>
          <h3 class="rulehead">After the call</h3>
          <div class="rulegrid">
            <sl-select size="small" label="Notes (summary and its Google Doc)" data-f="notes" value="${esc(r.actions.notes)}" hoist style="grid-column:span 2"
              help-text="${
                r.actions.notes === "google" && !(gem?.canRead && gem?.on)
                  ? "Needs Google Meet notes (Gemini) switched on in Connections; until then ClearNote can't tell whether Google's notes arrived, so it writes none."
                  : r.actions.notes === "google"
                    ? "ClearNote waits 30 minutes for Google's notes before writing its own."
                    : ""
              }">${opts(isCall ? NOTES_LABELS : { clearnote: NOTES_LABELS.clearnote, none: NOTES_LABELS.none }, r.actions.notes)}</sl-select>
            <div class="setting" style="align-self:end"><sl-switch size="small" data-f="saveAudio" ${r.actions.saveAudio ? "checked" : ""} ${r.actions.audio === "off" ? "disabled" : ""}>Keep the recording</sl-switch>
              <span class="muted small">${r.actions.audio === "off" ? "Nothing is recorded." : `Kept ${KEEP_AUDIO[audioTo] || ""}.`}</span></div>
          </div>
        </div>`;
      })
      .join("")}
    <div class="row"><span class="spacer"></span><span class="muted small" id="rules-dirty"></span>
      <sl-button variant="primary" id="rules-save">Save rules</sl-button></div>`;

  const read = () => {
    for (const card of box.querySelectorAll(".rule")) {
      const r = rulesDraft[Number(card.dataset.i)];
      const f = (k) => card.querySelector(`[data-f="${k}"]`);
      r.name = f("name").value;
      r.match.site = f("site").value;
      if (f("domains")) r.match.domains = f("domains").value.split(/[,\s]+/).filter(Boolean);
      if (f("host")) r.match.host = f("host").value;
      for (const k of ["captions", "panel", "audio", "notes"]) r.actions[k] = f(k).value;
      r.actions.saveAudio = f("saveAudio").checked;
      // The two older switches follow the one choice.
      r.actions.summary = r.actions.saveNotes = r.actions.notes === "clearnote";
    }
  };
  const dirty = () => (document.getElementById("rules-dirty").textContent = "Unsaved changes");
  box.addEventListener("sl-input", dirty);
  box.addEventListener("sl-change", (e) => {
    dirty();
    // Changing "Where" can swap the host field for a websites field; the
    // other choices change the sentence that says what the rule does.
    if (["site", "host", "captions", "audio", "notes", "saveAudio"].includes(e.target.dataset.f)) {
      read();
      loadRules().then(dirty);
    }
  });
  for (const b of box.querySelectorAll("[data-move]")) {
    b.onclick = () => {
      read();
      const i = Number(b.closest(".rule").dataset.i);
      const j = i + Number(b.dataset.move);
      [rulesDraft[i], rulesDraft[j]] = [rulesDraft[j], rulesDraft[i]];
      loadRules().then(dirty);
    };
  }
  for (const b of box.querySelectorAll("[data-del]")) {
    b.onclick = () => {
      read();
      rulesDraft.splice(Number(b.closest(".rule").dataset.i), 1);
      loadRules().then(dirty);
    };
  }
  document.getElementById("rules-add").onclick = () => {
    read();
    rulesDraft.unshift({
      id: `rule-${Date.now()}`,
      name: "New rule",
      match: { site: "domains", host: "any", domains: [] },
      actions: { captions: "off", panel: "hidden", audio: "click", notes: "clearnote", summary: true, saveNotes: true, saveAudio: true },
    });
    loadRules().then(dirty);
  };
  document.getElementById("rules-reset").onclick = async () => {
    if (!confirm("Replace your rules with the defaults?")) return;
    await api("/settings", { method: "PATCH", body: JSON.stringify({ rules: "" }) });
    rulesDraft = null;
    notify("Rules reset to the defaults.", "success");
    loadRules();
  };
  document.getElementById("rules-save").onclick = async (e) => {
    read();
    e.target.loading = true;
    try {
      await api("/settings", { method: "PATCH", body: JSON.stringify({ rules: rulesDraft }) });
      rulesDraft = null;
      notify("Rules saved. They apply to calls and pages you open from now on.", "success");
      loadRules();
    } catch (err) {
      notify(err.message, "danger");
      e.target.loading = false;
    }
  };
}

const usd = (n) => (n == null ? "unknown" : n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const TASKS = { summary: "Summary", question: "Question", test: "Key test" };

/** Settings › Usage: totals, by model, and every AI call with its cost. */
async function loadUsage() {
  const box = document.getElementById("usage");
  if (!box) return;
  const r = await api("/usage");
  const card = (label, t) => `<div class="panel" style="flex:1 1 180px">
    <div class="muted small">${label}</div>
    <div style="font-size:var(--sl-font-size-2x-large);font-weight:600">${usd(t.cost)}</div>
    <div class="muted small">${t.calls} call${t.calls === 1 ? "" : "s"} · ${tokens(t.input)} in · ${tokens(t.output)} out${t.unpriced ? ` · ${t.unpriced} unpriced` : ""}</div>
  </div>`;
  box.innerHTML = `
    <div class="row" style="align-items:stretch">${card("This month", r.thisMonth)}${card("Last 7 days", r.last7)}${card("All time", r.allTime)}</div>
    <p class="field-hint" style="margin:0">OpenRouter reports each call's cost, so those are exact. Anthropic reports tokens only, so its costs are
      estimated from list prices; your Anthropic Console billing page is the exact record.</p>
    ${
      r.byProvider.length
        ? `<div class="panel"><h2>This month by model</h2>${r.byProvider
            .map(
              (p) => `<div class="row" style="padding:4px 0"><span style="flex:1">${esc(p.provider === "openrouter" ? "OpenRouter" : "Anthropic")} · <code>${esc(p.model || "?")}</code></span>
              <span class="muted small">${p.calls} calls</span><b style="min-width:80px;text-align:right">${usd(p.cost)}</b></div>`,
            )
            .join("")}
            <div class="row muted small" style="margin-top:8px">${r.byTask.map((t) => `${TASKS[t.task] || t.task}: ${usd(t.cost)} (${t.calls})`).join(" · ")}</div></div>`
        : ""
    }
    <div class="panel">
      <h2>History</h2>
      ${
        r.recent.length
          ? `<div class="tablebox" style="border:0"><table class="meetings" style="min-width:760px"><thead><tr>
              <th>When</th><th>Capture</th><th>Task</th><th>Model</th><th>Tokens in / out</th><th style="text-align:right">Cost</th></tr></thead><tbody>
              ${r.recent
                .map(
                  (u) => `<tr>
                    <td style="white-space:nowrap">${when(u.at)}</td>
                    <td>${u.meeting_id ? `<a href="#/m/${esc(u.meeting_id)}">${esc(u.title || "deleted meeting")}</a>` : `<span class="muted">—</span>`}</td>
                    <td>${esc(TASKS[u.task] || u.task)}${u.ok ? "" : ` ${tag("failed", "danger")}`}</td>
                    <td><code class="small">${esc(u.model || "?")}</code></td>
                    <td>${tokens(u.input_tokens + u.cache_read + u.cache_write)} / ${tokens(u.output_tokens)}</td>
                    <td style="text-align:right">${usd(u.cost_usd)}${u.cost_usd != null && !u.cost_exact ? ` <span class="muted small">est.</span>` : ""}</td>
                  </tr>`,
                )
                .join("")}</tbody></table></div>`
          : `<p class="muted" style="margin:0">No AI calls yet. Each summary, question and key test will appear here with its cost.</p>`
      }
    </div>`;
}

let connectionsLoaded = false;
async function loadConnections() {
  if (connectionsLoaded && document.querySelector("[data-cal]")) return;
  connectionsLoaded = true;
  const box = document.getElementById("calendars");
  if (box) {
    box.innerHTML = loading("Loading your calendars…");
    try {
      const r = await api("/google/calendars");
      if (r.needsReconnect) {
        box.innerHTML = `<sl-alert variant="warning" open><sl-icon slot="icon" name="exclamation-triangle"></sl-icon>
          To choose which calendars ClearNote reads, reconnect Google once. Until then it reads only your main calendar.</sl-alert>
          <sl-button variant="primary" href="/api/google/connect" style="margin-top:8px">Reconnect Google</sl-button>`;
      } else {
        const sel = new Set(r.selected);
        box.innerHTML = `<h3 style="margin-top:4px">Calendars to read</h3>
          <p class="field-hint" style="margin:0 0 6px">Calls are matched only against these. Untick personal calendars to keep them out.</p>
          <div class="stack" style="gap:6px">${r.calendars
            .map(
              (c) => `<sl-checkbox data-cal="${esc(c.primary ? "primary" : c.id)}" ${sel.has(c.id) || (c.primary && sel.has("primary")) ? "checked" : ""}>
                ${esc(c.name)}${c.primary ? ` <span class="muted">(main)</span>` : c.owner ? "" : ` <span class="muted">(shared with you)</span>`}</sl-checkbox>`,
            )
            .join("")}</div>`;
      }
    } catch (err) {
      box.innerHTML = `<p class="err">Could not list your calendars: ${esc(err.message)}</p>`;
    }
  }
  const up = document.getElementById("upcoming");
  if (up) {
    const events = await api("/calendar/upcoming");
    up.innerHTML = `<h2>Upcoming</h2>${
      events.length
        ? events
            .map(
              (e) => `<div class="row" style="padding:6px 0;border-top:1px solid var(--sl-color-neutral-100)">
                <span style="flex:1">${esc(e.title)}</span><span class="muted small">${when(e.start_at)} · ${e.attendees.length} invited</span>
                ${e.meeting_id ? `<a href="#/m/${esc(e.meeting_id)}" class="small">captured</a>` : ""}</div>`,
            )
            .join("")
        : `<p class="muted" style="margin:0">Nothing synced yet.</p>`
    }`;
  }
}

/** Folder browser in a Shoelace dialog. Calls done(path) with the chosen folder. */
function chooseFolder(start, done) {
  const dlg = document.createElement("sl-dialog");
  dlg.label = "Choose a folder";
  dlg.style.setProperty("--width", "640px");
  document.body.append(dlg);
  let cur = null;

  const render = (d) => {
    cur = d;
    dlg.innerHTML = `
      <div class="row">${d.places.map((p) => `<sl-button size="small" data-go="${esc(p.path)}">${esc(p.name)}</sl-button>`).join("")}</div>
      <div class="row" style="margin:10px 0">
        <sl-button size="small" data-act="up" ${d.parent ? "" : "disabled"}><sl-icon slot="prefix" name="arrow-up"></sl-icon>Up</sl-button>
        <code class="pathbox">${esc(d.display)}</code>
      </div>
      <div class="dirs">${
        d.dirs.length
          ? d.dirs.map((n) => `<button type="button" class="dir" data-open="${esc(n)}">${esc(n)}/</button>`).join("")
          : `<p class="muted small" style="padding:8px;margin:0">No folders inside this one.</p>`
      }</div>
      <div class="row" style="margin-top:12px">
        <sl-input id="newFolder" size="small" placeholder="New folder name" style="flex:1"></sl-input>
        <sl-button size="small" data-act="mkdir">Create folder here</sl-button>
      </div>
      <p class="err small" id="folderErr"></p>
      <sl-button slot="footer" data-act="close">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" data-act="use">Use this folder</sl-button>`;
  };
  const go = async (p) => {
    try {
      render(await api(`/folders?path=${encodeURIComponent(p)}`));
    } catch (err) {
      const e = dlg.querySelector("#folderErr");
      if (e) e.textContent = err.message;
    }
  };
  dlg.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-go], [data-open], [data-act]");
    if (!b || b.disabled) return;
    if (b.dataset.go) return go(b.dataset.go);
    if (b.dataset.open) return go(`${cur.path}/${b.dataset.open}`);
    if (b.dataset.act === "up" && cur.parent) return go(cur.parent);
    if (b.dataset.act === "close") return dlg.hide();
    if (b.dataset.act === "use") {
      done(cur.display);
      return dlg.hide();
    }
    if (b.dataset.act === "mkdir") {
      try {
        render(await api("/folders", { method: "POST", body: JSON.stringify({ parent: cur.path, name: dlg.querySelector("#newFolder").value }) }));
      } catch (err) {
        dlg.querySelector("#folderErr").textContent = err.message;
      }
    }
  });
  dlg.addEventListener("sl-after-hide", (e) => e.target === dlg && dlg.remove());
  go(start).then(() => {
    if (!cur) go("~");
    customElements.whenDefined("sl-dialog").then(() => dlg.show());
  });
}

// ------------------------------------------------------------------- people

let peopleSort = "meetings";

async function renderPeople() {
  view.innerHTML = loading("Loading people…");
  const [list, dupes] = await Promise.all([api(`/people?sort=${peopleSort}`), api(`/people/duplicates`).catch(() => [])]);
  if (!list.length) {
    view.innerHTML = `<h1>People</h1><div class="empty"><b>No one yet.</b><br/>People appear here from the speakers in your calls
      and the invitees on matched calendar events.</div>`;
    return;
  }
  view.innerHTML = `
    <div class="row" style="align-items:flex-end;margin-bottom:16px">
      <div style="flex:1 1 300px">
        <h1>People</h1>
        <p class="sub" style="margin:0">${list.length} people you've met with, from call speakers and calendar invites.</p>
        <details class="small" id="padd" style="margin-top:8px"><summary>Add someone you haven't had a call with yet</summary>
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px">
            <sl-input size="small" data-p="name" label="Name" style="flex:1 1 150px"></sl-input>
            <sl-input size="small" data-p="email" label="Email (optional)" style="flex:1 1 180px"></sl-input>
            <sl-input size="small" data-p="role" label="Role (optional)" style="flex:1 1 150px"></sl-input>
            <sl-input size="small" data-p="company" label="Company (optional)" style="flex:1 1 150px"></sl-input>
            <sl-button size="small" variant="primary" id="paddgo">Add</sl-button>
          </div></details>
      </div>
      <sl-input id="pfind" size="small" placeholder="Find a person…" clearable style="width:220px"><sl-icon name="search" slot="prefix"></sl-icon></sl-input>
      <sl-radio-group id="psort" value="${peopleSort}" size="small">
        <sl-radio-button value="meetings">Most met</sl-radio-button>
        <sl-radio-button value="recent">Recent</sl-radio-button>
        <sl-radio-button value="name">A–Z</sl-radio-button>
      </sl-radio-group>
    </div>
    ${
      dupes.length
        ? `<section class="panel" id="pdupes">
      <h2>Possibly the same person</h2>
      <p class="muted small" style="margin:0 0 8px">Merging moves the first person's calls and names to the second.</p>
      ${dupes
        .map(
          (d) => `<div class="row duperow" style="align-items:center;gap:10px;padding:6px 0;border-top:1px solid var(--line, #e5e5e5)">
        <div style="flex:1 1 320px;min-width:0">
          <b>${esc(d.other.name)}</b> <span class="muted small">${esc(d.other.email || "no email")} · ${d.other.meetings} call${d.other.meetings === 1 ? "" : "s"}</span>
          <span class="muted">into</span>
          <b>${esc(d.keep.name)}</b> <span class="muted small">${esc(d.keep.email || "no email")} · ${d.keep.meetings} call${d.keep.meetings === 1 ? "" : "s"}</span>
          <div class="muted small">${esc(d.why)}</div>
        </div>
        <sl-button size="small" variant="primary" data-dmerge="${d.other.id},${d.keep.id}">Merge</sl-button>
        <sl-button size="small" data-dswap="${d.keep.id},${d.other.id}" title="Keep the other name instead">Keep “${esc(d.other.name)}”</sl-button>
        <sl-button size="small" data-dnot="${d.other.id},${d.keep.id}">Not the same</sl-button>
      </div>`,
        )
        .join("")}
    </section>`
        : ""
    }
    <div class="row" id="pselbar" hidden style="align-items:center;gap:10px;margin-bottom:8px">
      <span id="pselcount"></span>
      <sl-button size="small" variant="primary" id="pselmerge">Merge selected…</sl-button>
      <sl-button size="small" id="pselclear">Clear</sl-button>
    </div>
    <div class="tablebox">
      <table class="meetings" style="min-width:720px">
        <thead><tr><th class="tick"></th><th>Person</th><th>Meetings</th><th>Spoke in</th><th>Last met</th><th>First met</th><th></th></tr></thead>
        <tbody id="prows">
          ${list
            .map(
              (p) => `<tr data-find="${esc(`${p.name} ${p.email || ""} ${p.role || ""} ${p.company || ""}`.toLowerCase())}">
                <td class="tick"><input type="checkbox" class="psel" value="${p.id}" aria-label="Select ${esc(p.name)}" /></td>
                <td><a class="mtitle" href="#/people/${p.id}">${esc(p.name)}</a><div class="muted small">${esc([p.role, p.company].filter(Boolean).join(", ") || p.email || "no email yet")}</div></td>
                <td>${p.meetings}</td>
                <td>${p.spoke}</td>
                <td style="white-space:nowrap">${p.last_met ? when(p.last_met) : `<span class="muted">No call yet</span>`}</td>
                <td style="white-space:nowrap" class="muted">${p.first_met ? new Date(p.first_met).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : ""}</td>
                <td style="text-align:right"><sl-button size="small" href="#/?person=${p.id}">Their calls</sl-button></td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
    <sl-dialog label="Merge people" id="pmergeDlg">
      <p class="muted" style="margin-top:0">These become one person. Their calls, names and addresses move to the one you keep.</p>
      <sl-radio-group id="pmergeKeep" label="Keep"></sl-radio-group>
      <sl-button slot="footer" id="pmergeCancel">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" id="pmergeGo">Merge</sl-button>
    </sl-dialog>`;
  document.getElementById("psort").addEventListener("sl-change", (e) => {
    peopleSort = e.target.value;
    renderPeople();
  });
  const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
  const picked = () => [...document.querySelectorAll(".psel:checked")].map((c) => Number(c.value));
  const selbar = document.getElementById("pselbar");
  const showSel = () => {
    const n = picked().length;
    selbar.hidden = n < 2;
    document.getElementById("pselcount").textContent = `${n} people selected`;
  };
  document.getElementById("prows").addEventListener("change", (e) => e.target.classList.contains("psel") && showSel());
  document.getElementById("pselclear").onclick = () => {
    for (const c of document.querySelectorAll(".psel:checked")) c.checked = false;
    showSel();
  };
  const mdlg = document.getElementById("pmergeDlg");
  document.getElementById("pselmerge").onclick = async () => {
    const ids = picked();
    const rows = list.filter((p) => ids.includes(p.id)).sort((a, b) => b.meetings - a.meetings);
    const keep = document.getElementById("pmergeKeep");
    keep.innerHTML = rows.map((p) => `<sl-radio value="${p.id}">${esc(p.name)} <span class="muted small">${esc(p.email || "no email")} · ${p.meetings} call${p.meetings === 1 ? "" : "s"}</span></sl-radio>`).join("");
    keep.value = String(rows[0].id);
    await mdlg.updateComplete;
    mdlg.show();
  };
  document.getElementById("pmergeCancel").onclick = () => mdlg.hide();
  document.getElementById("pmergeGo").onclick = async () => {
    const r = await post(`/people/merge`, { ids: picked(), into: Number(document.getElementById("pmergeKeep").value) });
    mdlg.hide();
    notify(`Merged into ${r.into.name}.`, "success");
    renderPeople();
  };
  for (const b of document.querySelectorAll("[data-dmerge],[data-dswap]")) {
    b.onclick = async () => {
      const [from, into] = (b.dataset.dmerge || b.dataset.dswap).split(",").map(Number);
      const r = await post(`/people/merge`, { ids: [from, into], into });
      notify(`Merged into ${r.into.name}.`, "success");
      renderPeople();
    };
  }
  for (const b of document.querySelectorAll("[data-dnot]")) {
    b.onclick = async () => {
      const [a, bb] = b.dataset.dnot.split(",").map(Number);
      await post(`/people/distinct`, { a, b: bb });
      renderPeople();
    };
  }
  document.getElementById("paddgo").onclick = async () => {
    const body = Object.fromEntries([...document.querySelectorAll("#padd [data-p]")].map((el) => [el.dataset.p, el.value.trim()]));
    try {
      const p = await api("/people", { method: "POST", body: JSON.stringify(body) });
      location.hash = `#/people/${p.id}`;
    } catch (err) {
      notify(err.message, "danger");
    }
  };
  document.getElementById("pfind").addEventListener("sl-input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    for (const tr of document.querySelectorAll("#prows tr")) tr.hidden = !!q && !tr.dataset.find.includes(q);
  });
}

/** One person across their calls: averages and the direction of their speaking share. */
function personTalkPanel(p) {
  const s = p.dynamics?.summary;
  if (!s) return "";
  const first = esc(p.name.split(" ")[0]);
  const calls = `${s.calls} call${s.calls === 1 ? "" : "s"}`;
  const per = (x) => (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10);
  const lines = [
    `Speaks <b>${pct(s.share)}</b> of the words on average, across ${calls}.`,
    `Asks about <b>${per(s.questions)}</b> question${per(s.questions) === 1 ? "" : "s"} a call.`,
  ];
  if (s.cutIn !== null)
    lines.push(`Interrupts others about <b>${per(s.cutIn)}</b> time${per(s.cutIn) === 1 ? "" : "s"} a call, and is interrupted about <b>${per(s.wasCutIn)}</b> time${per(s.wasCutIn) === 1 ? "" : "s"} (${s.cutCalls} call${s.cutCalls === 1 ? "" : "s"} with audio).`);
  if (s.trend && Math.abs(s.trend.recent - s.trend.earlier) >= 0.03)
    lines.push(`Speaking ${s.trend.recent > s.trend.earlier ? "more" : "less"} lately: ${pct(s.trend.recent)} in recent calls, ${pct(s.trend.earlier)} before.`);
  return `<section class="panel">
    <h2>In calls</h2>
    ${lines.map((l) => `<p style="margin:0 0 6px">${l}</p>`).join("")}
    <p class="muted small" style="margin:6px 0 0">Counted from ${first}'s lines in the transcripts. Calls where speaker names are uncertain are left out.</p>
  </section>`;
}

async function renderPerson(id) {
  view.innerHTML = loading("Loading…");
  const [p, everyone] = await Promise.all([api(`/people/${id}`), api("/people?sort=name&hidden=1")]);
  const others = everyone.filter((o) => o.id !== p.id);
  const spoke = p.meetings.filter((m) => m.spoke).length;
  view.innerHTML = `
    <a href="#/people" class="small">← People</a>
    <div class="mhead">
      <div class="info">
        <label class="sr" for="pname">Name</label>
        <input class="edit-title" id="pname" value="${esc(p.name)}" />
        ${p.role || p.company ? `<p style="margin:4px 0 0">${esc([p.role, p.company].filter(Boolean).join(", "))}</p>` : ""}
        <p class="muted" style="margin:4px 0 8px">${p.email ? esc(p.email) : "No email yet"} · ${p.meetings.length} meeting${p.meetings.length === 1 ? "" : "s"} · spoke in ${spoke}
          ${p.meetings.length ? ` · last met ${when(p.meetings[0].started_at)}` : ""}</p>
        ${p.aliases.length > 1 ? `<p class="muted small" style="margin:0">Also appears as: ${esc(p.aliases.join(", "))}</p>` : ""}
        ${p.hidden ? tag("Hidden from People", "warning") : ""}
      </div>
      <div class="row">
        <sl-button href="#/?person=${p.id}"><sl-icon slot="prefix" name="funnel"></sl-icon>Show their calls in Captures</sl-button>
        <sl-button id="pmerge"><sl-icon slot="prefix" name="union"></sl-icon>Merge into…</sl-button>
        <sl-button id="pme"><sl-icon slot="prefix" name="person-check"></sl-icon>This is me</sl-button>
        <sl-dropdown placement="bottom-end" hoist id="pmore">
          <sl-icon-button slot="trigger" name="three-dots" label="More"></sl-icon-button>
          <sl-menu>
            <sl-menu-item value="email"><sl-icon slot="prefix" name="envelope"></sl-icon>${p.email ? "Change email" : "Add email"}</sl-menu-item>
            <sl-menu-item value="merge"><sl-icon slot="prefix" name="union"></sl-icon>Merge into another person…</sl-menu-item>
            <sl-menu-item value="hide"><sl-icon slot="prefix" name="${p.hidden ? "eye" : "eye-slash"}"></sl-icon>${p.hidden ? "Show in People" : "Hide from People"}</sl-menu-item>
          </sl-menu>
        </sl-dropdown>
      </div>
    </div>

    <div class="cols" style="margin-top:16px">
      <div class="main">
        <div class="tablebox">
          <table class="meetings" style="min-width:600px">
            <thead><tr><th>Meeting</th><th>When</th><th>Share of talk</th><th>Part</th></tr></thead>
            <tbody>
              ${p.meetings
                .map(
                  (m) => `<tr>
                    <td><a class="mtitle" href="#/m/${esc(m.id)}">${esc(m.title || "Untitled meeting")}</a>
                      <div class="headline">${esc(m.headline || m.platform_label || m.platform)}</div></td>
                    <td style="white-space:nowrap">${when(m.started_at)}</td>
                    <td style="white-space:nowrap">${(() => {
                      const c = p.dynamics?.perCall?.[m.id];
                      if (!c) return `<span class="muted">—</span>`;
                      const extra = [c.questions ? `${c.questions} question${c.questions === 1 ? "" : "s"}` : "", c.cutIn ? `interrupted ${times(c.cutIn)}` : ""].filter(Boolean).join(" · ");
                      return `${c.confidence === "low" ? "about " : ""}<b>${pct(c.share)}</b>${c.confidence === "low" ? ` <span class="muted small">names uncertain</span>` : ""}${extra ? `<div class="muted small">${extra}</div>` : ""}`;
                    })()}</td>
                    <td>${m.spoke ? tag("Spoke", "primary") : m.response === "declined" ? tag("Declined") : tag("Invited")}</td>
                  </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
      <aside class="side stack">
        <section class="panel stack" style="gap:10px">
          <h2 style="margin:0">Profile</h2>
          <sl-input id="prole" size="small" label="Role" placeholder="e.g. Owner and CEO" value="${esc(p.role || "")}"></sl-input>
          <sl-input id="pcompany" size="small" label="Company" value="${esc(p.company || "")}"></sl-input>
          <sl-textarea id="pnotes" size="small" label="Notes" rows="3" resize="auto" placeholder="Anything worth knowing when reading their calls" value="${esc(p.notes || "")}"></sl-textarea>
          <p class="muted small" style="margin:0">Background for summaries and next-step owners, and to spell the company right in audio transcripts. It stays in ClearNote and syncs to your other computers.</p>
        </section>
        ${personTalkPanel(p)}
        <section class="panel">
          <h2>Open next steps</h2>
          ${
            p.actions.length
              ? p.actions
                  .map((a) => `<div style="padding:6px 0">${esc(a.text)}${a.due ? ` <span class="muted">(due ${esc(a.due)})</span>` : ""}
                    <div class="small"><a href="#/m/${esc(a.meeting_id)}">${esc(a.title || "meeting")}</a></div></div>`)
                  .join("")
              : `<p class="muted" style="margin:0">None assigned to ${esc(p.name.split(" ")[0])}.</p>`
          }
        </section>
      </aside>
    </div>

    <sl-dialog label="Merge ${esc(p.name)} into…" id="mergeDlg">
      <p class="muted" style="margin-top:0">Use this when the same person appears twice, for example under a nickname in captions and their full name on the invite.
        Their meetings and names move to the person you pick.</p>
      <sl-select id="mergeInto" label="Merge into" placeholder="Choose a person" hoist>
        ${others.map((o) => `<sl-option value="${o.id}">${esc(o.name)}${o.email ? ` (${esc(o.email)})` : ""}</sl-option>`).join("")}
      </sl-select>
      <sl-button slot="footer" id="mergeCancel">Cancel</sl-button>
      <sl-button slot="footer" variant="primary" id="mergeGo">Merge</sl-button>
    </sl-dialog>`;

  const patch = (body) => api(`/people/${p.id}`, { method: "PATCH", body: JSON.stringify(body) });
  for (const [el, key] of [["prole", "role"], ["pcompany", "company"], ["pnotes", "notes"]]) {
    document.getElementById(el).addEventListener("sl-change", async (e) => {
      await patch({ [key]: e.target.value });
      notify("Profile saved.", "success");
    });
  }
  const name = document.getElementById("pname");
  name.onchange = async () => {
    if (name.value.trim()) await patch({ name: name.value.trim() });
    notify("Name updated.", "success");
  };
  const dlg = document.getElementById("mergeDlg");
  document.getElementById("pmerge").onclick = () => document.getElementById("pmore").dispatchEvent(new CustomEvent("sl-select", { detail: { item: { value: "merge" } } }));
  document.getElementById("pme").onclick = async () => {
    if (!confirm(`Mark “${p.name}”${p.email ? ` (${p.email})` : ""} as you?\n\nThey'll be removed from People and added to your own names and email addresses in Settings › General, so future calls leave them out too.`)) return;
    await api(`/people/${p.id}/me`, { method: "POST", body: "{}" });
    notify("Added to your own names and addresses.", "success");
    location.hash = "#/people";
  };
  document.getElementById("pmore").addEventListener("sl-select", async (e) => {
    const v = e.detail.item.value;
    if (v === "email") {
      const next = prompt(`Email for ${p.name}:`, p.email || "");
      if (next === null) return;
      try {
        await patch({ email: next.trim() || null });
        renderPerson(p.id);
      } catch (err) {
        notify(/UNIQUE/.test(err.message) ? "Another person already has that email. Merge them instead." : err.message, "danger");
      }
    } else if (v === "merge") dlg.show();
    else if (v === "hide") {
      await patch({ hidden: !p.hidden });
      notify(p.hidden ? "Shown in People again." : "Hidden from People. Their meetings are unchanged.");
      renderPerson(p.id);
    }
  });
  document.getElementById("mergeCancel").onclick = () => dlg.hide();
  document.getElementById("mergeGo").onclick = async () => {
    const into = document.getElementById("mergeInto").value;
    if (!into) return;
    await api(`/people/${p.id}/merge`, { method: "POST", body: JSON.stringify({ into: Number(into) }) });
    dlg.hide();
    notify("Merged.", "success");
    location.hash = `#/people/${into}`;
  };
}

// ------------------------------------------------------------- action items

async function renderActions() {
  view.innerHTML = loading("Loading action items…");
  const items = await api("/action-items");
  if (!items.length) {
    view.innerHTML = `<h1>Action items</h1><div class="empty"><b>Nothing open.</b><br/>Next steps from your captures show up here.</div>`;
    return;
  }
  view.innerHTML = `<h1>Action items</h1><p class="sub">${items.length} open across all captures</p>
    <div class="panel" id="actions">${items
      .map(
        (a) => `<div class="ai-item" data-id="${a.id}">
          <sl-checkbox></sl-checkbox>
          <div class="txt">${a.owner ? `<b>${esc(a.owner)}:</b> ` : ""}${esc(a.text)}
            <div class="muted small">${a.due ? `due ${esc(a.due)} · ` : ""}<a href="#/m/${esc(a.meeting_id)}">${esc(a.title || "meeting")}</a> · ${when(a.started_at)}</div></div>
        </div>`,
      )
      .join("")}</div>`;
  document.getElementById("actions").addEventListener("sl-change", async (e) => {
    const row = e.target.closest(".ai-item");
    if (!row) return;
    row.classList.toggle("done", e.target.checked);
    try {
      await api(`/action-items/${row.dataset.id}`, { method: "PATCH", body: JSON.stringify({ done: e.target.checked }) });
    } catch (err) {
      e.target.checked = !e.target.checked;
      row.classList.toggle("done", e.target.checked);
      notify(err.message, "danger");
    }
  });
}

// ------------------------------------------------------------------- glossary

const GLOSS_TX = { audio: "audio transcript", captions: "captions", google: "Google transcript" };

/** Above a capture's transcript: what the glossary changed, each with its original and an undo. */
async function showGlossaryFixes(m) {
  const box = document.getElementById("glossfixes");
  if (!box) return;
  let g;
  try {
    g = await api(`/meetings/${m.id}/glossary`);
  } catch {
    return;
  }
  const fixes = g.fixes.filter((f) => !f.undone);
  if (!fixes.length || !box.isConnected) return;
  // One row per swap: a name corrected on forty lines is one thing to read and one to undo.
  const groups = [...Map.groupBy(fixes, (f) => `${f.source}|${f.term || f.to}`).values()];
  box.innerHTML = `<details class="small" style="margin:0 0 10px">
    <summary>${groups.length === 1 && fixes.length > 1 ? `${esc(groups[0][0].term || groups[0][0].to)} corrected in ${fixes.length} lines` : `${fixes.length} spelling${fixes.length === 1 ? "" : "s"} corrected`} from your <a href="#/glossary">glossary</a></summary>
    ${groups
      .map(
        (list) => `<div class="row" style="gap:8px;align-items:baseline;padding:3px 0">
          <span style="flex:0 0 52px">${citeLink(list[0].startMs)}</span>
          <span style="flex:1 1 auto">${
            list.length > 1
              ? `<b>${esc(list[0].term || list[0].to)}</b> corrected in ${list.length} lines <span class="muted">of the ${GLOSS_TX[list[0].source] || "transcript"}, first here</span>`
              : `“${esc(list[0].from)}” became <b>${esc(list[0].to)}</b> <span class="muted">in the ${GLOSS_TX[list[0].source] || "transcript"}${list[0].why ? ` · ${esc(list[0].why)}` : ""}</span>`
          }</span>
          <a href="#" data-undo="${esc(list.map((f) => f.id).join(","))}">${list.length > 1 ? "Undo all" : "Undo"}</a>
        </div>`,
      )
      .join("")}
  </details>`;
  box.addEventListener("click", async (e) => {
    const a = e.target.closest("[data-undo]");
    if (!a) return;
    e.preventDefault();
    try {
      for (const id of a.dataset.undo.split(",")) await api(`/meetings/${m.id}/glossary/fixes/${id}/undo`, { method: "POST" });
      notify("Put back as it was heard.", "success");
      route();
    } catch (err) {
      notify(err.message, "danger");
    }
  });
}

async function renderGlossary(editId = null) {
  view.innerHTML = loading("Loading the glossary…");
  const g = await api("/glossary");
  const scopes = [
    ["global", "Every call"],
    ...g.companies.map((c, i) => [`c:${i}`, `Calls with ${c}`]),
    ...g.meetings.map((s, i) => [`m:${i}`, `The meeting “${s.name}”`]),
  ];
  const scopeValue = (e) => (e.scope === "company" ? `c:${g.companies.findIndex((c) => c === e.scopeRef)}` : e.scope === "meeting" ? `m:${g.meetings.findIndex((s) => s.uid === e.scopeRef)}` : "global");
  const scopeOf = (v) => (v.startsWith("c:") ? { scope: "company", scopeRef: g.companies[Number(v.slice(2))] } : v.startsWith("m:") ? { scope: "meeting", scopeRef: g.meetings[Number(v.slice(2))]?.uid } : { scope: "global", scopeRef: null });
  const where = (e) => (e.scope === "company" ? `Calls with ${e.scopeName}` : e.scope === "meeting" ? `The meeting “${e.scopeName || "removed"}”` : "Every call");
  const editing = editId ? [...g.entries, ...g.suggestions].find((e) => e.id === editId) : null;
  const seenIn = (s) =>
    (s.evidence || [])
      .filter((ev) => ev.meetingId)
      .map((ev) => `<a href="#/m/${esc(ev.meetingId)}/transcript${ev.at?.length ? `?at=${ev.at[0]}` : ""}">${esc(ev.title || "a call")}</a>`)
      .join(", ");
  view.innerHTML = `<h1>Glossary</h1>
    <p class="sub">Names, places and acronyms a transcript gets wrong, with what they mean. After each call the transcript is read against the few entries that bear on it: its company's, its meeting's, and any other whose spelling or something close to it was said. A correction is only made when the context supports it, and each one can be undone on the capture's Transcript tab.</p>
    ${
      g.suggestions.length
        ? `<section class="panel" id="gsug"><h2 style="margin:0 0 4px">Suggested</h2>
            <p class="muted small" style="margin:0 0 8px">Found in your calls or in corrections you made by hand. None is in use until you add it.</p>
            ${g.suggestions
              .map(
                (s) => `<div class="row" style="gap:10px;align-items:center;flex-wrap:nowrap;padding:6px 0;border-top:1px solid var(--line)" data-id="${s.id}">
                  <div style="flex:1 1 auto;min-width:0"><b>${esc(s.term)}</b>${s.evidence?.some((ev) => ev.confident === false) ? ` <span class="muted small">spelling unsure</span>` : ""}
                    ${s.sounds.length ? `<span class="muted"> · heard as ${s.sounds.map((x) => `“${esc(x)}”`).join(", ")}</span>` : ""}
                    ${s.note ? `<div class="small">${esc(s.note)}</div>` : ""}
                    <div class="muted small">${s.origin === "edit" ? "From a correction you made" : `In ${s.seen} call${s.seen === 1 ? "" : "s"}`}${seenIn(s) ? `: ${seenIn(s)}` : ""}${s.evidence?.at(-1)?.why && s.origin !== "edit" ? ` · ${esc(s.evidence.at(-1).why)}` : ""} · ${esc(where(s))}</div></div>
                  <div style="flex:0 0 auto;display:flex;gap:6px">
                    <sl-button size="small" variant="primary" data-act="add">Add</sl-button>
                    <sl-button size="small" data-act="edit">Change first</sl-button>
                    <sl-button size="small" data-act="dismiss">Not needed</sl-button>
                  </div>
                </div>`,
              )
              .join("")}</section>`
        : ""
    }
    <section class="panel" id="gform">
      <h2 style="margin:0 0 8px">${editing ? `Change “${esc(editing.term)}”` : "Add an entry"}</h2>
      <div class="row" style="gap:10px;flex-wrap:wrap;align-items:flex-end">
        <sl-input size="small" id="gterm" label="Spelling" placeholder="Rangsit" style="flex:1 1 160px" value="${esc(editing?.term || "")}"></sl-input>
        <sl-input size="small" id="gsounds" label="Heard as (optional, commas between)" placeholder="rung sit, Rang Sit" style="flex:2 1 220px" value="${esc((editing?.sounds || []).join(", "))}"></sl-input>
        <sl-select size="small" id="gscope" label="Applies to" hoist style="flex:1 1 200px" value="${editing ? scopeValue(editing) : "global"}">
          ${scopes.map(([v, label]) => `<sl-option value="${v}">${esc(label)}</sl-option>`).join("")}
        </sl-select>
      </div>
      <sl-input size="small" id="gnote" label="What it is or means (optional)" placeholder="District north of Bangkok where the campus is" style="margin-top:8px" value="${esc(editing?.note || "")}"></sl-input>
      <div class="row" style="gap:8px;margin-top:10px">
        <sl-button size="small" variant="primary" id="gsave">${editing ? (editing.status === "suggested" ? "Add to the glossary" : "Save changes") : "Add"}</sl-button>
        ${editing ? `<sl-button size="small" id="gcancel">Cancel</sl-button>` : ""}
      </div>
    </section>
    ${
      g.entries.length
        ? `<section class="panel"><h2 style="margin:0 0 8px">${g.entries.length} in use</h2>
            <table class="plain small" id="gtable" style="width:100%"><thead><tr><th>Spelling</th><th>Heard as</th><th>What it is</th><th>Applies to</th><th></th></tr></thead><tbody>
            ${g.entries
              .map(
                (e) => `<tr data-id="${e.id}"><td><b>${esc(e.term)}</b></td><td>${esc(e.sounds.join(", "))}</td><td>${esc(e.note)}</td><td>${esc(where(e))}</td>
                  <td style="white-space:nowrap;text-align:right"><a href="#" data-act="edit">Change</a> · <a href="#" data-act="remove">Remove</a></td></tr>`,
              )
              .join("")}
            </tbody></table></section>`
        : `<div class="empty"><b>Nothing in the glossary yet.</b><br/>Add a spelling above, or wait for suggestions from your next calls.</div>`
    }`;
  const val = (id) => document.getElementById(id).value;
  const run = async (fn) => {
    try {
      await fn();
      await renderGlossary();
    } catch (err) {
      notify(err.message, "danger");
    }
  };
  document.getElementById("gsave").onclick = () =>
    run(async () => {
      const body = { term: val("gterm"), sounds: val("gsounds"), note: val("gnote"), ...scopeOf(val("gscope")), ...(editing ? { status: "active" } : {}) };
      await api(editing ? `/glossary/${editing.id}` : "/glossary", { method: editing ? "PATCH" : "POST", body: JSON.stringify(body) });
      notify(`“${body.term.trim()}” is in the glossary.`, "success");
    });
  if (editing) document.getElementById("gcancel").onclick = () => renderGlossary();
  view.onclick = null;
  for (const el of view.querySelectorAll("[data-act]"))
    el.addEventListener("click", (e) => {
      e.preventDefault();
      const id = Number(el.closest("[data-id]").dataset.id);
      const act = el.dataset.act;
      if (act === "edit") return renderGlossary(id).then(() => document.getElementById("gform").scrollIntoView({ block: "center" }));
      if (act === "add") return run(() => api(`/glossary/${id}`, { method: "PATCH", body: JSON.stringify({ status: "active" }) }));
      if (act === "dismiss") return run(() => api(`/glossary/${id}`, { method: "PATCH", body: JSON.stringify({ status: "dismissed" }) }));
      if (act === "remove") return run(() => api(`/glossary/${id}`, { method: "DELETE" }));
    });
}

// ------------------------------------------------------------------- router

function route() {
  clearTimeout(refreshTimer);
  const hash = location.hash.replace(/^#\/?/, "").split("?")[0];
  const [part, ...rest] = hash.split("/");
  const section = ["actions", "settings", "people", "glossary"].includes(part) ? part : part === "meetings" ? "series" : "meetings";
  for (const a of document.querySelectorAll("[data-nav]")) a.classList.toggle("on", a.dataset.nav === section);

  const show = (p) =>
    p.catch((err) => {
      view.innerHTML = `<p class="err">${esc(err.message)}</p>`;
    });
  if (part === "m" && rest[0]) {
    // #/m/<id>/transcript?at=<ms> opens the transcript at that line.
    const at = new URLSearchParams(location.hash.split("?")[1] || "").get("at");
    return show(renderMeeting(rest[0], rest[1] || "notes").then(() => (at != null && Number.isFinite(Number(at)) ? goToLine(Number(at)) : null)));
  }
  if (part === "brief" && rest[0]) return show(renderBrief(decodeURIComponent(rest.join("/"))));
  if (part === "meetings" && rest[0]) return show(renderSeries(rest[0]));
  if (part === "meetings") return show(renderSeriesList());
  if (part === "actions") return show(renderActions());
  if (part === "glossary") return show(renderGlossary());
  if (part === "people" && rest[0]) return show(renderPerson(rest[0]));
  if (part === "people") return show(renderPeople());
  if (part === "settings") return show(renderSettings(rest[0] || "general"));
  if (part === "tag" && rest[0]) return show(renderList({ tag: decodeURIComponent(rest[0]) }));
  if (part === "search" && rest[0]) return show(renderList({ q: decodeURIComponent(rest.join("/")) }));
  const person = new URLSearchParams(location.hash.split("?")[1] || "").get("person");
  return show(renderList({ person }));
}

let qTimer;
qInput.addEventListener("sl-input", () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    const q = qInput.value.trim();
    location.hash = q ? `#/search/${encodeURIComponent(q)}` : "#/";
  }, 280);
});

// "Action items" in the top menu is optional (Settings › General).
function applyMenu(values) {
  const link = document.getElementById("nav-actions");
  if (link && values) link.hidden = values.showActionItems === false;
}
api("/settings").then((c) => applyMenu(c.values)).catch(() => {});

checkUpdates();
setInterval(checkUpdates, 30 * 60 * 1000);

window.addEventListener("hashchange", () => {
  connectionsLoaded = false;
  route();
});

api("/health")
  .then((h) => {
    const pill = document.getElementById("ai-state");
    pill.textContent = h.ai ? "AI on" : "AI off: add a key in Settings";
    pill.variant = h.ai ? "success" : "neutral";
  })
  .catch(() => {});

route();
