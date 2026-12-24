// Recording started from a click on ClearNote's panel in the call page.
//
// Chrome only lets an extension record a tab with its own recorder right after
// you click the toolbar icon or press its shortcut. A click on the page can't do
// that, but it can ask Chrome to share this tab (getDisplayMedia): Chrome shows
// its "Share this tab?" prompt, you confirm, and the tab's sound comes back as a
// stream. Recorded here in two tracks, like the toolbar recorder: "tab" (the
// call) and "mic" (you), sent to ClearNote's server in 5-second chunks through
// the extension's background worker.
(function () {
  const CN = (window.ClearNote = window.ClearNote || {});
  const CHUNK_MS = 5000;

  const send = (type, payload) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, payload }, (res) => {
          void chrome.runtime.lastError;
          resolve(res || {});
        });
      } catch {
        resolve({});
      }
    });

  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  class PageRecorder {
    constructor() {
      this.active = null;
    }

    get recording() {
      return !!this.active;
    }

    /** Ask Chrome to share this tab, then record its sound (and the mic). */
    async start({ sessionId, startedAt, withMic, onEnded }) {
      if (this.active) return { ok: true, mic: this.active.mic };
      let shared;
      try {
        shared = await navigator.mediaDevices.getDisplayMedia({
          // Chrome won't share a tab's sound without its picture. The picture
          // is never recorded, so ask for the smallest, slowest one: copying
          // full-size frames 30 times a second for a whole call costs the
          // call itself processor time.
          video: { frameRate: { max: 1 }, width: { max: 320 }, height: { max: 180 } },
          audio: { suppressLocalAudioPlayback: false },
          preferCurrentTab: true,
          selfBrowserSurface: "include",
          surfaceSwitching: "exclude",
          systemAudio: "exclude",
          monitorTypeSurfaces: "exclude",
        });
      } catch (err) {
        return { ok: false, error: err.name === "NotAllowedError" ? "cancelled" : err.message };
      }
      const audio = shared.getAudioTracks()[0];
      if (!audio) {
        shared.getTracks().forEach((t) => t.stop());
        return { ok: false, error: "Chrome shared the tab without its sound. Try again and keep “Also share tab audio” ticked." };
      }

      for (const v of shared.getVideoTracks()) {
        v.contentHint = "detail";
        v.applyConstraints({ frameRate: { max: 1 }, width: { max: 320 }, height: { max: 180 } }).catch(() => {});
      }
      const state = { sessionId, startedAt, tracks: [], chain: {}, seq: {}, offsetMs: {}, mic: false, shared, onEnded };
      this.active = state;
      this._track(state, "tab", new MediaStream([audio]));
      audio.addEventListener("ended", () => this.stop("tab_ended"));

      if (withMic) {
        try {
          const mic = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          this._track(state, "mic", mic);
          state.mic = true;
        } catch (err) {
          state.micError = `${err.name}: ${err.message}`;
          CN.log?.(`mic not available, recording the call only: ${state.micError}`);
        }
      }
      return { ok: true, mic: state.mic };
    }

    _track(state, track, stream) {
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
      const mr = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 });
      state.seq[track] = 0;
      state.chain[track] = Promise.resolve();
      state.offsetMs[track] = Math.max(0, Date.now() - state.startedAt);
      mr.ondataavailable = (e) => {
        if (!e.data?.size) return;
        const seq = state.seq[track]++;
        // One chunk at a time per track, so they arrive in order.
        state.chain[track] = state.chain[track].then(async () => {
          const data = await toBase64(e.data);
          for (let attempt = 0; attempt < 6; attempt++) {
            const r = await send("pageAudioChunk", { sessionId: state.sessionId, track, seq, offsetMs: state.offsetMs[track], data });
            if (r.ok) return;
            await new Promise((ok) => setTimeout(ok, 1000 * 2 ** attempt));
          }
        });
      };
      mr.start(CHUNK_MS);
      state.tracks.push({ track, mr, stream });
    }

    async stop(reason = "stopped") {
      const state = this.active;
      if (!state) return { ok: true };
      this.active = null;
      const endMs = Date.now() - state.startedAt;
      await Promise.all(
        state.tracks.map(
          ({ track, mr, stream }) =>
            new Promise((resolve) => {
              mr.onstop = async () => {
                stream.getTracks().forEach((t) => t.stop());
                await state.chain[track];
                await send("pageAudioFinish", { sessionId: state.sessionId, track, endMs, reason });
                resolve();
              };
              if (mr.state !== "inactive") mr.stop();
              else mr.onstop();
            }),
        ),
      );
      state.shared.getTracks().forEach((t) => t.stop());
      state.onEnded?.(reason);
      return { ok: true };
    }
  }

  CN.PageRecorder = PageRecorder;
})();
