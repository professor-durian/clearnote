// Draggable in-call panel: capture status, live transcript, dashboard link.
// Rendered into a shadow root so the meeting app's stylesheet cannot touch it.
(function () {
  const CN = (window.ClearNote = window.ClearNote || {});

  // A relative url() inside the shadow root would resolve against the meeting
  // page, so the mark is addressed by its extension URL.
  const MARK = (() => {
    try {
      return `url("${chrome.runtime.getURL("icons/mark.svg")}")`;
    } catch {
      return "linear-gradient(140deg,#6fd3ff,#2f7cf6)"; // outside the extension (test harness)
    }
  })();

  const STYLE = `
    :host { all: initial; --cn-mark: ${MARK};
      /* Bottom left on every site: out of the way of the call's own notices
         (top right) and its chat and people panels (right). */
      position: fixed; bottom: 76px; left: 16px; z-index: 2147483647;
      width: 320px;
      /* The box around the panel can be taller than what's drawn (after a
         drag it is pinned top and bottom). Only the visible parts take
         clicks, so the call's own buttons underneath keep working. */
      pointer-events: none; }
    :host > * { pointer-events: auto; }
    :host(.cn-sharing) { display: none !important; }
    * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .panel {
      display: flex; flex-direction: column; max-height: calc(100vh - 80px);
      background: #11161d; color: #e6edf3; border: 1px solid #2a3340;
      border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.45); overflow: hidden;
    }
    .head { display: flex; align-items: center; gap: 8px; padding: 10px 12px;
      background: #161c25; border-bottom: 1px solid #2a3340; cursor: grab; user-select: none; }
    .head:active { cursor: grabbing; }
    .mark { width: 20px; height: 20px; flex: none;
      background: var(--cn-mark) center/contain no-repeat; }
    .title { font-size: 13px; font-weight: 650; letter-spacing: .01em; }
    .spacer { flex: 1; }
    .state { font-size: 11px; color: #8b97a6; white-space: nowrap; }
    .state.warn { color: #f0b429; }
    .iconbtn { background: none; border: 0; color: #8b97a6; cursor: pointer;
      font-size: 15px; line-height: 1; padding: 4px 6px; border-radius: 6px; }
    .iconbtn:hover { background: #222b36; color: #e6edf3; }
    .meta { padding: 8px 12px; font-size: 11px; color: #8b97a6;
      border-bottom: 1px solid #202834; display: flex; gap: 10px; }
    .meta b { color: #c6d2e0; font-weight: 600; }
    .feed { overflow-y: auto; padding: 6px 12px 12px; flex: 1 1 0; min-height: 300px;
      scrollbar-width: thin; scrollbar-color: #2a3340 transparent; }
    .seg { padding: 7px 0; border-bottom: 1px solid #1a212b; }
    .seg:last-child { border-bottom: 0; }
    .who { font-size: 11px; font-weight: 650; color: #6fd3ff; display: flex; gap: 6px; }
    .who .t { color: #5b6675; font-weight: 500; font-variant-numeric: tabular-nums; }
    .say { font-size: 12.5px; line-height: 1.45; margin-top: 2px; color: #d7e0ea; }
    .seg.partial .say { color: #94a3b4; font-style: italic; }
    .empty { font-size: 12px; color: #7a8492; padding: 14px 2px; line-height: 1.5; }
    /* Your own notes: kept outside the part that is redrawn on every caption
       line, so what you are typing is never lost. */
    .notebar { margin-top: 6px; padding: 8px 10px; background: #11161d; border: 1px solid #2a3340;
      border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.45); }
    :host([data-collapsed="true"]) .notebar, .notebar[hidden] { display: none; }
    .notebar .line { display: flex; gap: 6px; }
    .notebar input { flex: 1; min-width: 0; font-size: 12.5px; padding: 6px 8px; border-radius: 8px;
      border: 1px solid #2a3340; background: #0e131a; color: #e6edf3; outline: none; }
    .notebar input:focus { border-color: #2f7cf6; }
    .notebar input::placeholder { color: #6b7685; }
    .notebar button { font-size: 12px; font-weight: 600; padding: 6px 10px; border-radius: 8px;
      border: 1px solid #2a3340; background: #1a222c; color: #d7e0ea; cursor: pointer; white-space: nowrap; }
    .notebar button:hover { background: #222b36; }
    .notebar .said { font-size: 11px; color: #8b97a6; margin-top: 5px; min-height: 14px; }
    .foot { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid #202834; background: #0e131a; }
    .btn { flex: 1; text-align: center; font-size: 12px; font-weight: 600; padding: 7px 10px;
      border-radius: 8px; border: 1px solid #2a3340; background: #1a222c; color: #d7e0ea;
      cursor: pointer; text-decoration: none; }
    .btn:hover { background: #222c38; }
    .btn.primary { background: #2f7cf6; border-color: #2f7cf6; color: #fff; }
    .btn.primary:hover { background: #3f88fb; }
    .foot.debug { border-top: 0; padding-top: 0; }
    .btn.rec { border-color: #f0734a; color: #f0734a; }
    .note { padding: 9px 12px; font-size: 11.5px; line-height: 1.5; color: #e6c88a;
      background: rgba(240,180,41,.09); border-top: 1px solid #202834; }
    .collapsed { padding: 4px 9px; display: inline-flex; align-items: center; gap: 6px;
      background: #11161d; border: 1px solid #2a3340; border-radius: 999px; cursor: pointer;
      /* Faint until you point at it, or until it needs you: a question or a problem. */
      opacity: .4; transition: opacity .15s; }
    .collapsed:hover, .collapsed:focus-within, .collapsed:has(.ask), .collapsed:has(.warn) { opacity: 1; }
    .collapsed .title, .collapsed .state { font-size: 11px; }
    .collapsed .mark { width: 14px; height: 14px; }
    /* Plain text, no colour or icon: obvious to you, unremarkable to anyone watching. */
    .quiet { all: unset; cursor: pointer; font-size: 11.5px; color: #8b98a8; text-decoration: underline; text-underline-offset: 2px; }
    .quiet:hover { color: #e6edf3; }
    .ask { font-size: 12px; color: #e6edf3; }
    .askbtn { all: unset; cursor: pointer; font-size: 11.5px; color: #e6edf3; border: 1px solid #5b6675; border-radius: 6px; padding: 2px 8px; }
    .askbtn:hover { background: #2a323d; }
    .askbtn:focus-visible, .quiet:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
  `;

// How long the pill asks "Record audio?" at the start of a call.
  const ASK_AUDIO_MS = 45000;

  class Sidebar {
    constructor({ dashboardUrl, onToggleCapture, debug = false, onDiagnose, onRecord, onAudio, onNote, collapsed = false, place = null }) {
      this.onNote = onNote; // a note of your own, or "" for a marked moment; answers with what to show
      this.place = place; // default corner for this platform, e.g. { bottom: 76, left: 16 }
      this.onAudio = onAudio; // start or stop recording audio from the page
      this.dashboardUrl = dashboardUrl;
      this.onToggleCapture = onToggleCapture;
      this.debug = debug;
      this.onDiagnose = onDiagnose;
      this.onRecord = onRecord;
      this.recording = false;
      this.collapsed = collapsed;
      this.host = document.createElement("div");
      this.host.id = "clearnote-host";
      this.root = this.host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      this.root.append(style);
      this.body = document.createElement("div");
      this.root.append(this.body);
      if (onNote) this._noteBar();
      document.documentElement.append(this.host);
      this.state = {
        status: "idle",
        statusText: "Waiting for the call",
        segments: [],
        speakers: [],
        note: "",
      };
      this.render();
      this._drag();
      this._watchScreenShare();
    }

    update(patch) {
      const offeredBefore = !!this.state.audioOffered;
      Object.assign(this.state, patch);
      // The first time audio can be recorded on this call, ask plainly for a
      // short while; after that it settles back to the quiet link.
      if (!offeredBefore && this.state.audioOffered && !this.state.recordingAudio && !this._asked) {
        this._asked = true;
        this._askUntil = Date.now() + ASK_AUDIO_MS;
        setTimeout(() => this.render(), ASK_AUDIO_MS + 50);
      }
      this.render();
    }

    render() {
      const s = this.state;
      this.host.dataset.collapsed = String(this.collapsed);

      if (this.collapsed) {
        this.body.innerHTML = `<div class="collapsed"><span class="mark"></span>
          <span class="title">ClearNote</span>
          <span class="state ${s.status === "error" ? "warn" : ""}">${esc(this._short(s))}</span>
          ${
            s.audioOffered && !s.recordingAudio
              ? Date.now() < (this._askUntil || 0)
                ? `<span class="ask">Record audio?</span><button class="askbtn" data-act="audio">Record</button><button class="quiet" data-act="notnow">Not now</button>`
                : `<button class="quiet" data-act="audio">record audio</button>`
              : ""
          }${this.onNote && s.status === "capturing" ? `<button class="quiet" data-act="mark" title="Mark this moment as important (Option+Shift+M)">mark</button>` : ""}</div>`;
        const mark = this.body.querySelector('[data-act="mark"]');
        if (mark)
          mark.onclick = async (e) => {
            e.stopPropagation();
            this.tell(await this.onNote(""));
          };
        const notNow = this.body.querySelector('[data-act="notnow"]');
        if (notNow)
          notNow.onclick = (e) => {
            e.stopPropagation();
            this._askUntil = 0;
            this.render();
          };
        this.body.querySelector(".collapsed").onclick = () => {
          if (this._moved) return; // that was a drag, not a click
          this.collapsed = false;
          this.render();
        };
        const audio = this.body.querySelector('[data-act="audio"]');
        if (audio)
          audio.onclick = (e) => {
            e.stopPropagation();
            this.onAudio?.(true);
          };
        return;
      }

      const rows = s.segments.length
        ? s.segments
            .map(
              (seg) => `<div class="seg ${seg.partial ? "partial" : ""}">
                <div class="who">${esc(seg.speaker)}<span class="t">${CN.fmtClock(seg.startMs)}</span></div>
                <div class="say">${esc(seg.text)}</div></div>`,
            )
            .join("")
        : `<div class="empty">${esc(
            s.status === "capturing"
              ? "Listening. Lines appear here as people speak."
              : s.statusText,
          )}</div>`;

      this.body.innerHTML = `
        <div class="panel">
          <div class="head" part="head">
            <span class="mark"></span><span class="title">ClearNote</span>
            <span class="spacer"></span>
            <button class="iconbtn" data-act="collapse" title="Make small">–</button>
          </div>
          <div class="meta">
            <span><b>${s.segments.filter((x) => !x.partial).length}</b> lines</span>
            <span><b>${s.speakers.length}</b> speakers</span>
            <span class="spacer"></span>
            <span>${esc(s.statusText)}</span>
          </div>
          <div class="feed">${rows}</div>
          ${s.note ? `<div class="note">${esc(s.note)}</div>` : ""}
          <div class="foot">
            <button class="btn" data-act="toggle">${s.status === "capturing" ? "Pause" : "Resume"}</button>
            ${s.audioOffered || s.recordingAudio ? `<button class="btn" data-act="audio">${s.recordingAudio ? "Stop audio" : "Record audio"}</button>` : ""}
            <a class="btn primary" href="${esc(this.dashboardUrl)}" target="_blank" rel="noreferrer">Dashboard</a>
          </div>
          ${
            this.debug
              ? `<div class="foot debug">
                   <button class="btn" data-act="diagnose">Diagnose</button>
                   <button class="btn ${this.recording ? "rec" : ""}" data-act="record">
                     ${this.recording ? "Stop & save" : "Record"}
                   </button>
                 </div>`
              : ""
          }
        </div>`;

      this.body.querySelector('[data-act="collapse"]').onclick = () => {
        this.collapsed = true;
        this.render();
      };
      this.body.querySelector('[data-act="toggle"]').onclick = () => this.onToggleCapture?.();
      const audioBtn = this.body.querySelector('[data-act="audio"]');
      if (audioBtn) audioBtn.onclick = () => this.onAudio?.(!s.recordingAudio);

      const diagnose = this.body.querySelector('[data-act="diagnose"]');
      if (diagnose) diagnose.onclick = () => this.onDiagnose?.();
      const record = this.body.querySelector('[data-act="record"]');
      if (record)
        record.onclick = () => {
          this.recording = !this.recording;
          this.onRecord?.(this.recording);
          this.render();
        };

      const feed = this.body.querySelector(".feed");
      if (feed) feed.scrollTop = feed.scrollHeight;
    }

    /** The row for your own notes, built once: redrawing the panel leaves it alone. */
    _noteBar() {
      const bar = document.createElement("div");
      bar.className = "notebar";
      bar.innerHTML = `<div class="line">
          <input type="text" maxlength="2000" placeholder="Note for the summary, then Enter" aria-label="Note for the summary" />
          <button type="button" title="Mark this moment as important (Option+Shift+M)">Mark</button>
        </div>
        <div class="said" aria-live="polite"></div>`;
      const input = bar.querySelector("input");
      const said = bar.querySelector(".said");
      this.say = (text) => {
        said.textContent = text || "";
        clearTimeout(this._sayTimer);
        if (text) this._sayTimer = setTimeout(() => (said.textContent = ""), 4000);
      };
      const add = async (text) => this.say(await this.onNote(text));
      // The call's own keyboard shortcuts must not fire on what you type here.
      for (const type of ["keydown", "keyup", "keypress"])
        input.addEventListener(type, (e) => {
          e.stopPropagation();
          if (type === "keydown" && e.key === "Enter" && !e.isComposing && input.value.trim()) {
            const text = input.value.trim();
            input.value = "";
            add(text);
          }
        });
      bar.querySelector("button").onclick = () => add("");
      this.root.append(bar);
    }

    /** Confirm something in a few words, wherever you are looking: under the note box, or on the small pill. */
    tell(text) {
      if (!text) return;
      if (!this.collapsed && this.say) return this.say(text);
      this._flash = text;
      this.render();
      clearTimeout(this._flashTimer);
      this._flashTimer = setTimeout(() => {
        this._flash = "";
        this.render();
      }, 3500);
    }

    /** One or two words for the small pill. */
    _short(s) {
      if (this._flash) return this._flash.toLowerCase();
      if (s.recordingAudio) return "audio on";
      if (s.status === "capturing") return "captions on";
      if (s.status === "paused") return "paused";
      if (s.status === "error") return "needs attention";
      return "waiting";
    }

    _drag() {
      let sx = 0,
        sy = 0,
        ox = 0,
        oy = 0,
        dragging = false;
      const down = (e) => {
        // Drag the panel by its header, or the small pill anywhere.
        const handle = e.target.closest?.(".head, .collapsed");
        if (!handle || e.target.closest("button")) return;
        dragging = true;
        this._moved = false;
        const r = this.host.getBoundingClientRect();
        sx = e.clientX;
        sy = e.clientY;
        ox = r.left;
        oy = r.top;
        e.preventDefault();
      };
      const move = (e) => {
        if (!dragging) return;
        if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 4) this._moved = true;
        if (!this._moved) return;
        this._setPos(ox + e.clientX - sx, oy + e.clientY - sy);
      };
      const up = () => {
        if (dragging && this._moved) {
          const r = this.host.getBoundingClientRect();
          try {
            chrome.storage.local.set({ [this._posKey()]: { left: r.left, top: r.top } });
          } catch {
            /* the position just isn't remembered */
          }
        }
        dragging = false;
      };
      this._restorePos();
      this.root.addEventListener("mousedown", down);
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    }

    _posKey() {
      return `cn_panel_pos:${location.hostname}`;
    }

    // Pin by top-left only, so the box around the panel never stretches.
    _setPos(left, top) {
      const w = this.host.offsetWidth || 200;
      const h = this.host.offsetHeight || 40;
      left = Math.max(4, Math.min(left, window.innerWidth - w - 4));
      top = Math.max(4, Math.min(top, window.innerHeight - h - 4));
      Object.assign(this.host.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
    }

    // Where you last put it on this site; otherwise the platform's default corner.
    _restorePos() {
      const applyDefault = () => {
        if (!this.place) return;
        const p = this.place;
        Object.assign(this.host.style, {
          top: p.top != null ? `${p.top}px` : "auto",
          bottom: p.bottom != null ? `${p.bottom}px` : "auto",
          left: p.left != null ? `${p.left}px` : "auto",
          right: p.right != null ? `${p.right}px` : "auto",
        });
      };
      applyDefault();
      try {
        chrome.storage.local.get(this._posKey(), (r) => {
          const saved = r?.[this._posKey()];
          if (saved) requestAnimationFrame(() => this._setPos(saved.left, saved.top));
        });
      } catch {
        /* keep the default */
      }
    }

    // While you share your screen in the call, the panel hides completely so
    // the people watching don't see it. Checked from the call's own controls
    // ("Stop presenting", "Stop share"), since the call shares from the page.
    _watchScreenShare() {
      // Only a control you can see counts: Zoom keeps a hidden "Stop Share"
      // button on the page even when nothing is being shared.
      const re = /\b(stop (presenting|sharing|share)|you are presenting|you're presenting)\b/i;
      const sharing = () =>
        [...document.querySelectorAll('button,[role="button"]')].some((n) => {
          if (!re.test(`${n.getAttribute("aria-label") || ""} ${n.getAttribute("data-tooltip") || ""} ${n.textContent || ""}`)) return false;
          const r = n.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== "hidden";
        });
      this._shareTimer = setInterval(() => this.host.classList.toggle("cn-sharing", sharing()), 1000);
    }

    destroy() {
      clearInterval(this._shareTimer);
      this.host.remove();
    }
  }

  function esc(s) {
    return String(s ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  CN.Sidebar = Sidebar;
})();
