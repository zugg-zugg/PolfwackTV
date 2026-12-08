import { api, attempt, button, clock, dateTime, fill, h } from "../lib.js";

export const ENDINGS = {
  finished: "finished",
  skipped: "skipped",
  vote: "vote-skipped",
  reported: "reported broken",
  failed: "failed",
  replaced: "replaced by play now",
};

export default {
  title: "History",
  render(root) {
    const rows = h("tbody");
    const more = h("div");
    root.append(
      h("h1", {}, "History"),
      h("p", { class: "muted" }, "Everything played in the last 180 days, newest first."),
      h("div", { class: "card" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Started", "Video", "Played", "Ended"].map((t) => h("th", { scope: "col" }, t)))),
        rows)),
      more,
    );

    let before;
    async function page() {
      const items = await api(`/api/history?limit=50${before ? `&before=${before}` : ""}`);
      if (items.length === 0 && !before) {
        rows.append(h("tr", {}, h("td", { colspan: 4, class: "muted" }, "Nothing has played yet.")));
      }
      for (const e of items) {
        rows.append(h("tr", {},
          h("td", { class: "nowrap" }, dateTime(e.startedAt)),
          h("td", {}, h("div", { class: "video" },
            h("span", { class: "video-title" }, e.title), h("span", { class: "video-path" }, e.path))),
          h("td", { class: "nowrap" }, e.how === null ? "now playing" : `${clock(e.position)}${e.duration ? ` of ${clock(e.duration)}` : ""}`),
          h("td", {}, e.how === null
            ? h("span", { class: "badge accent" }, "playing")
            : h("span", { class: `badge ${e.how === "failed" || e.how === "reported" ? "bad" : ""}` }, ENDINGS[e.how] ?? e.how)),
        ));
      }
      before = items.at(-1)?.id;
      fill(more, items.length === 50 ? button("Show older", () => attempt(page)) : null);
    }

    attempt(page);
  },
};
