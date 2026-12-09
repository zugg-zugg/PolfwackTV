// The PolfwackTV app: the stream, what's playing, what's next, and the vote to skip.
// The video comes from the relay, which needs a token from /api/stream on every request.

import { api, clock, duration, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const POLL_MS = 3_000;
const WATCHING_MS = 20_000;
/** Renew the token this long before it runs out. The relay ends the session at expiry. */
const RENEW_BEFORE_MS = 30_000;
const RETRY_MS = 5_000;

/**
 * Builds the app. `logo()` makes the theme's logo image.
 * Returns { el, close }.
 */
export function createTv({ logo, onSignedOut }) {
  const video = h("video", { playsinline: true, autoplay: true, "aria-label": "PolfwackTV stream" });
  const overlay = h("div", { class: "screen-overlay" }, "Tuning in…");
  const screen = h("div", { class: "screen" }, video, overlay);

  const marqueeTitle = h("div", { class: "marquee-title" }, "PolfwackTV");
  const live = h("span", { class: "live-dot off" }, "OFFLINE");
  const volume = h("input", { type: "range", min: 0, max: 1, step: 0.05, value: localStorage.getItem("pwtv.volume") ?? 0.8, "aria-label": "Volume" });
  const mute = h("button", { class: "btn", type: "button" }, "Mute");

  const nowTitle = h("div", { class: "now-title" }, "…");
  const bar = h("div");
  const progress = h("div", { class: "progress", role: "progressbar", "aria-label": "Progress of this video" }, bar);
  const times = h("div", { class: "muted" });
  const status = h("div", { class: "muted" });
  const showtimes = h("ol", { class: "showtimes" });
  const viewers = h("b", {}, "0");
  const watched = h("div", { class: "muted" });
  const voteButton = h("button", { class: "btn", type: "button", onclick: vote }, "Vote to skip");
  const voteCount = h("div", { class: "count muted" });
  const voteMessage = h("div", { class: "count", role: "status" });

  const el = h("div", { class: "tv" },
    h("div", { class: "tv-main" },
      h("div", { class: "marquee" },
        h("div", { class: "bulbs top" }),
        logo(),
        h("div", { class: "marquee-text" }, h("div", { class: "marquee-kicker" }, "Now showing"), marqueeTitle),
        h("div", { class: "bulbs bottom" }),
      ),
      screen,
      h("div", { class: "controls" },
        live,
        h("span", { class: "spacer" }),
        mute,
        volume,
        h("button", { class: "btn", type: "button", onclick: () => restart(true) }, "Reload"),
        h("button", { class: "btn", type: "button", onclick: fullscreen }, "Full screen"),
      ),
    ),
    h("aside", { class: "tv-side" },
      h("fieldset", { class: "group" }, h("legend", {}, "Now showing"), nowTitle, progress, times, status),
      h("fieldset", { class: "group" }, h("legend", {}, "Coming up"), showtimes),
      h("fieldset", { class: "group" }, h("legend", {}, "In the audience"),
        h("div", { class: "stat" }, viewers, h("span", {}, "watching")), watched),
      h("fieldset", { class: "group vote" }, h("legend", {}, "Not feeling it?"), voteButton, voteCount, voteMessage),
    ),
  );

  let hls;
  let closed = false;
  let renewTimer;
  let retryTimer;
  let now = null;
  let nowAt = 0;

  // ---- the stream ----

  function setOverlay(text, action) {
    if (text === null) return void (overlay.hidden = true);
    overlay.hidden = false;
    fill(overlay, h("div", {}, text, action ? h("div", {}, action) : null));
  }

  async function start() {
    clearTimeout(renewTimer);
    clearTimeout(retryTimer);
    if (closed) return;
    let stream;
    try {
      stream = await api("/api/stream");
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      setOverlay("Can't reach PolfOS. Trying again…");
      retryTimer = setTimeout(start, RETRY_MS);
      return;
    }
    if (closed) return;
    const Hls = window.Hls;
    if (!Hls?.isSupported()) {
      setOverlay("This browser can't play the stream. Use a current Chrome, Edge, Firefox or Safari (iOS 17.1 or later).");
      return;
    }
    hls?.destroy();
    hls = new Hls({
      // Every request to the relay carries the viewer's token.
      xhrSetup: (xhr) => xhr.setRequestHeader("Authorization", `Bearer ${stream.token}`),
      liveSyncDurationCount: 3,
      enableWorker: true,
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setOverlay(null);
      play();
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) return hls.recoverMediaError();
      const code = data.response?.code;
      setOverlay(code === 404 ? "The stream is between shows. Back shortly…" : "Lost the stream. Reconnecting…");
      hls.destroy();
      hls = undefined;
      retryTimer = setTimeout(start, code === 401 ? 0 : RETRY_MS);
    });
    hls.loadSource(stream.url);
    hls.attachMedia(video);
    renewTimer = setTimeout(start, Math.max(60_000, stream.expiresAt - Date.now() - RENEW_BEFORE_MS));
  }

  function restart(manual) {
    if (manual) sound.click();
    setOverlay("Tuning in…");
    void start();
  }

  async function play() {
    video.volume = Number(volume.value);
    try {
      await video.play();
    } catch {
      // Browsers block sound until the viewer clicks. Start silently and offer it.
      video.muted = true;
      updateMute();
      await video.play().catch(() => {});
      setOverlay(null);
    }
  }

  function updateMute() {
    mute.textContent = video.muted ? "Unmute" : "Mute";
  }
  mute.addEventListener("click", () => {
    video.muted = !video.muted;
    updateMute();
  });
  volume.addEventListener("input", () => {
    video.volume = Number(volume.value);
    video.muted = false;
    updateMute();
    localStorage.setItem("pwtv.volume", volume.value);
  });

  function fullscreen() {
    const target = screen;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (target.requestFullscreen) void target.requestFullscreen();
    else video.webkitEnterFullscreen?.();
  }

  // ---- what's on ----

  async function poll() {
    try {
      now = await api("/api/now");
      nowAt = Date.now();
      render();
    } catch (error) {
      if (error.status === 401) onSignedOut();
    }
  }

  function render() {
    if (!now) return;
    const t = now.title ?? "Nothing is playing";
    marqueeTitle.textContent = t;
    nowTitle.textContent = t;
    live.className = `live-dot${now.online ? "" : " off"}`;
    live.textContent = now.online ? "LIVE" : "OFFLINE";
    const position = now.position + (now.paused || !now.online ? 0 : (Date.now() - nowAt) / 1000);
    if (now.duration) {
      bar.style.width = `${Math.min(100, (position / now.duration) * 100)}%`;
      times.textContent = `${clock(position)} of ${clock(now.duration)}`;
    } else {
      bar.style.width = "0%";
      times.textContent = now.title ? clock(position) : "";
    }
    status.textContent = !now.online
      ? "The projector is off. It picks up where it left off."
      : now.paused ? "Intermission (paused)" : now.playlist ? `Playlist: ${now.playlist}` : "Shuffling the whole library";
    fill(showtimes, now.upNext.length === 0
      ? h("li", {}, h("span", {}, ""), h("span", { class: "muted" }, "Picked at random when this ends"))
      : now.upNext.map((title, i) => h("li", {}, h("span", {}, i === 0 ? "Next" : `+${i}`), h("span", {}, title))));
    viewers.textContent = String(now.viewers);
    voteButton.disabled = now.votes.mine || !now.title;
    voteButton.textContent = now.votes.mine ? "You voted to skip" : "Vote to skip";
    voteCount.textContent = `${now.votes.votes} of ${now.votes.needed} votes`;
  }

  async function vote() {
    sound.click();
    try {
      const r = await api("/api/vote-skip", {});
      voteMessage.textContent = r.passed ? "Vote passed: skipping." : `${r.votes} of ${r.needed} votes.`;
      if (r.passed) sound.notify();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      voteMessage.textContent = error.message;
      sound.error();
    }
    void poll();
  }

  async function me() {
    try {
      const m = await api("/api/me");
      watched.textContent = `You've watched ${duration(m.watchedSeconds)} here.`;
    } catch {
      // shown again next time
    }
  }

  // Counts towards watch time and the audience only while the picture is moving.
  const reportWatching = () => {
    if (!video.paused && video.readyState >= 2) void api("/api/watching", { playing: true }).catch(() => {});
  };

  const timers = [
    setInterval(poll, POLL_MS),
    setInterval(render, 1_000),
    setInterval(reportWatching, WATCHING_MS),
    setInterval(me, 5 * 60_000),
  ];
  video.addEventListener("playing", reportWatching, { once: true });
  void poll();
  void me();
  void start();

  return {
    el,
    close() {
      closed = true;
      timers.forEach(clearInterval);
      clearTimeout(renewTimer);
      clearTimeout(retryTimer);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    },
  };
}
