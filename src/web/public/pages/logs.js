import { api, attempt, button, dateTime, fill, h } from "../lib.js";

const LEVELS = { 30: "info", 40: "warning", 50: "error", 60: "fatal" };
const SERVICES = ["streamer", "bot", "web"];

export default {
  title: "Logs",
  render(root) {
    const list = h("div", { class: "card logs" });
    const more = h("div");
    const checks = SERVICES.map((s) =>
      h("input", { type: "checkbox", checked: true, value: s, onchange: () => reload() }));
    const level = h("select", { "aria-label": "Lowest level shown", onchange: () => reload() },
      h("option", { value: 30 }, "Info and above"),
      h("option", { value: 40 }, "Warnings and errors"),
      h("option", { value: 50 }, "Errors only"));
    let timer;
    const text = h("input", {
      type: "search",
      placeholder: "Search the logs",
      "aria-label": "Search the logs",
      oninput: () => {
        clearTimeout(timer);
        timer = setTimeout(reload, 300);
      },
    });

    root.append(
      h("div", { class: "page-head" }, h("h1", {}, "Logs"), button("Refresh", () => reload())),
      h("div", { class: "toolbar" },
        checks.map((c) => h("label", { class: "check" }, c, ` ${c.value}`)),
        level,
        text,
      ),
      list,
      more,
    );

    let before;
    async function page(first) {
      const services = checks.filter((c) => c.checked).map((c) => c.value);
      const params = new URLSearchParams({ services: services.join(","), level: level.value, q: text.value });
      if (!first && before) params.set("before", before);
      const data = await api(`/api/logs?${params}`);
      if (first) fill(list);
      if (!data.enabled) {
        return fill(list, h("p", { class: "muted" }, "Log history is off: LOG_DIR is not set for the web service."));
      }
      if (first && data.entries.length === 0) list.append(h("p", { class: "muted" }, "No log lines match."));
      for (const e of data.entries) {
        const extra = Object.keys(e.data).length > 0;
        list.append(h("details", { class: `log level-${e.level}` },
          h("summary", {},
            h("time", { class: "nowrap muted" }, dateTime(e.time)),
            h("span", { class: "badge" }, e.service),
            h("span", { class: `badge ${e.level >= 50 ? "bad" : e.level >= 40 ? "warn" : ""}` }, LEVELS[e.level] ?? e.level),
            h("span", {}, e.msg),
          ),
          extra ? h("pre", {}, JSON.stringify(e.data, null, 2)) : h("p", { class: "muted small" }, "No details."),
        ));
      }
      before = data.entries.at(-1)?.time;
      fill(more, data.more ? button("Show older", () => attempt(() => page(false))) : null);
    }

    function reload() {
      before = undefined;
      attempt(() => page(true));
    }
    reload();
  },
};
