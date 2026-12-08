import { ago, api, attempt, button, clock, every, fill, h, videoName } from "../lib.js";

export default {
  title: "Dashboard",
  render(root) {
    const now = h("section", { class: "card" });
    const health = h("section", { class: "card" });
    const next = h("section", { class: "card" });
    root.append(h("h1", {}, "Dashboard"), h("div", { class: "grid" }, now, health), next);

    const control = (action) => attempt(() => api("/api/player", { action }).then(update));

    async function update() {
      const [s, queue] = await Promise.all([api("/api/status"), api("/api/queue")]);
      const p = s.player;
      const share = p.duration ? Math.min(100, (p.position / p.duration) * 100) : 0;
      fill(now,
        h("h2", {}, "Now playing"),
        p.path
          ? [
              h("p", { class: "now-title" }, p.title),
              h("p", { class: "video-path" }, p.path),
              h("div", {
                class: "progress",
                role: "progressbar",
                "aria-label": "Position in the video",
                "aria-valuemin": 0,
                "aria-valuemax": Math.round(p.duration ?? 0),
                "aria-valuenow": Math.round(p.position),
              }, h("div", { class: "progress-fill", style: { width: `${share}%` }})),
              h("p", { class: "muted" },
                `${clock(p.position)}${p.duration ? ` of ${clock(p.duration)}` : ""}`,
                p.paused ? " · Paused" : ""),
            ]
          : h("p", { class: "muted" }, "Nothing is playing."),
        h("p", {}, "Playlist: ", h("strong", {}, p.playlist ?? "Whole library, shuffled")),
        h("div", { class: "actions" },
          p.paused
            ? button("Resume", () => control("resume"), { kind: "primary" })
            : button("Pause", () => control("pause")),
          button("Skip", () => control("skip"), { disabled: !p.path }),
        ),
      );

      fill(health,
        h("h2", {}, "Status"),
        h("dl", { class: "facts" },
          h("dt", {}, "Streamer"),
          h("dd", {}, state(s.streamer.online, s.streamer.online ? s.streamer.status : "offline"),
            s.streamer.online ? null : h("span", { class: "muted" }, ` last seen ${ago(s.streamer.seenAt, s.now)}`)),
          h("dt", {}, "Bot"),
          h("dd", {}, state(s.bot.online, s.bot.online ? "online" : "offline"),
            s.bot.online ? null : h("span", { class: "muted" }, ` last seen ${ago(s.bot.seenAt, s.now)}`)),
          h("dt", {}, "Watching"),
          h("dd", {}, String(s.bot.viewers)),
          h("dt", {}, "Library"),
          h("dd", {}, `${s.library.videos} videos, scanned ${ago(s.library.scannedAt, s.now)}`),
          h("dt", {}, "Flagged"),
          h("dd", {}, s.blocked > 0
            ? h("a", { href: "#/flagged" }, `${s.blocked} blocked`)
            : "none blocked"),
          h("dt", {}, "Playlist folder"),
          h("dd", {}, s.sync === null
            ? "not set up"
            : s.sync.error
              ? h("span", { class: "error" }, s.sync.error)
              : `synced ${ago(s.sync.lastRun, s.now)}`),
        ),
      );

      fill(next,
        h("h2", {}, "Up next"),
        queue.length === 0
          ? h("p", { class: "muted" }, "The queue is empty. It refills automatically.")
          : h("ol", { class: "list" }, queue.slice(0, 5).map((v) => h("li", {}, videoName(v)))),
        queue.length > 5 ? h("a", { href: "#/queue" }, `All ${queue.length} in the queue`) : null,
      );
    }

    return every(2000, update);
  },
};

/** Never color alone: a word goes with the dot. */
const state = (good, text) => h("span", { class: `state ${good ? "good" : "bad"}` }, text);
