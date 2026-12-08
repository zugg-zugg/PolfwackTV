import { api, attempt, duration, fill, h } from "../lib.js";
import { ENDINGS } from "./history.js";

const DAY_MS = 24 * 3600_000;
const DAYS = 14;

export default {
  title: "Metrics",
  render(root) {
    const body = h("div");
    root.append(h("h1", {}, "Metrics"), body);

    async function update() {
      const s = await api("/api/stats");
      const status = await api("/api/status");
      const plays = s.plays.map(([startedAt, seconds, how]) => ({ startedAt, seconds, how }));
      const since = (ms) => plays.filter((p) => p.startedAt >= s.now - ms);
      const count = (list, test) => list.filter(test).length;
      const day = since(DAY_MS);
      const week = since(7 * DAY_MS);
      const played = (p) => p.how !== "failed";

      fill(body,
        h("div", { class: "tiles" },
          tile("Stream uptime", status.streamer.online && s.connectedAt ? duration(s.now - s.connectedAt) : "offline"),
          tile("Plays, 24 h", count(day, played), `${count(week, played)} in 7 days`),
          tile("Failed, 24 h", count(day, (p) => p.how === "failed"), `${count(week, (p) => p.how === "failed")} in 7 days`),
          tile("Streamer restarts, 24 h", s.starts.day, `${s.starts.week} in 7 days`),
          tile("Flagged videos", s.flags.total, `${s.flags.blocked} blocked`),
          tile("Library", s.library, `${s.playlists} playlists`),
        ),
        h("section", { class: "card" },
          h("h2", {}, `Hours streamed per day, last ${DAYS} days`),
          hoursChart(plays, s.now),
        ),
        h("div", { class: "grid" },
          h("section", { class: "card" },
            h("h2", {}, "How videos ended, last 7 days"),
            table(["Ending", "Videos"], Object.entries(ENDINGS)
              .map(([key, label]) => [label, count(week, (p) => p.how === key)])
              .filter(([, n]) => n > 0)),
          ),
          h("section", { class: "card" },
            h("h2", {}, "Most played, last 30 days"),
            s.top.length === 0
              ? h("p", { class: "muted" }, "Nothing has played yet.")
              : table(["Video", "Plays"], s.top.map((t) => [t.title, t.plays])),
          ),
        ),
      );
    }

    attempt(update);
  },
};

function tile(label, value, note) {
  return h("div", { class: "tile" },
    h("span", { class: "tile-label" }, label),
    h("span", { class: "tile-value" }, String(value)),
    note ? h("span", { class: "tile-note" }, note) : null);
}

function table(headings, rows) {
  if (rows.length === 0) return h("p", { class: "muted" }, "Nothing yet.");
  return h("table", {},
    h("thead", {}, h("tr", {}, headings.map((t) => h("th", { scope: "col" }, t)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c, i) => h("td", { class: i > 0 ? "num" : "" }, String(c)))))));
}

/** One series, so no legend: the heading names it. A table view sits under the chart. */
function hoursChart(plays, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const from = new Date(start);
    from.setDate(from.getDate() - i);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    const seconds = plays
      .filter((p) => p.startedAt >= from.getTime() && p.startedAt < to.getTime())
      .reduce((sum, p) => sum + p.seconds, 0);
    days.push({
      label: from.toLocaleDateString(undefined, { weekday: "short", day: "numeric" }),
      full: from.toLocaleDateString(undefined, { dateStyle: "full" }),
      hours: seconds / 3600,
    });
  }
  const max = Math.max(1, ...days.map((d) => d.hours));
  const top = Math.ceil(max / 4) * 4; // a round axis maximum
  const tooltip = h("div", { class: "chart-tip", role: "status", hidden: true });

  const columns = days.map((d) => {
    const col = h("div", {
      class: "col",
      tabindex: 0,
      "aria-label": `${d.full}: ${d.hours.toFixed(1)} hours`,
      onmouseenter: () => showTip(col, d),
      onfocus: () => showTip(col, d),
      onmouseleave: () => (tooltip.hidden = true),
      onblur: () => (tooltip.hidden = true),
    },
      h("div", { class: "bar", style: { height: `${(d.hours / top) * 100}%` } }),
    );
    return col;
  });
  function showTip(col, d) {
    fill(tooltip, h("strong", {}, d.full), h("br"), `${d.hours.toFixed(1)} hours`);
    tooltip.hidden = false;
    const box = col.getBoundingClientRect();
    const parent = col.parentElement.getBoundingClientRect();
    tooltip.style.left = `${box.left - parent.left + box.width / 2}px`;
  }

  return h("div", { class: "chart" },
    h("div", { class: "chart-body" },
      h("div", { class: "axis" }, [top, top / 2, 0].map((v) => h("span", {}, `${v} h`))),
      h("div", { class: "plot" },
        h("div", { class: "grid-line top" }), h("div", { class: "grid-line mid" }),
        columns, tooltip),
    ),
    h("div", { class: "labels" }, days.map((d) => h("span", {}, d.label))),
    h("details", { class: "table-view" },
      h("summary", {}, "Show as a table"),
      table(["Day", "Hours"], days.map((d) => [d.full, d.hours.toFixed(1)]))),
  );
}
