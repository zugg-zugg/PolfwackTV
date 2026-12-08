import { ago, api, attempt, button, fill, h } from "../lib.js";

export default {
  title: "Flagged",
  render(root) {
    const body = h("div", { class: "card" });
    root.append(
      h("div", { class: "page-head" },
        h("h1", {}, "Flagged videos"),
        button("Clear all", async () => {
          if (confirm("Clear every flag? Blocked videos can play again.")) {
            await change("/api/flags/clear", {}, "Cleared");
          }
        }, { kind: "danger" }),
      ),
      h("p", { class: "muted" },
        "Videos that failed to play or were reported with /report-broken. Blocked videos never play until you unblock or clear them."),
      body,
    );

    async function change(path, data, success) {
      if (await attempt(() => api(path, data), success)) await update();
    }

    async function update() {
      const flags = await api("/api/flags");
      if (flags.length === 0) return fill(body, h("p", { class: "muted" }, "No flagged videos."));
      fill(body, h("table", {},
        h("thead", {}, h("tr", {},
          ["Video", "Why", "Times", "Last", "State", ""].map((t) => h("th", { scope: "col" }, t)))),
        h("tbody", {}, flags.map((f) => h("tr", {},
          h("td", {}, h("div", { class: "video" },
            h("span", { class: "video-title" }, f.title), h("span", { class: "video-path" }, f.path))),
          h("td", {}, f.reason, h("div", { class: "muted small" },
            f.source === "user" ? "reported in Discord" : "failed to play")),
          h("td", {}, String(f.count)),
          h("td", {}, ago(f.lastAt)),
          h("td", {}, f.blocked ? h("span", { class: "badge bad" }, "blocked") : h("span", { class: "badge" }, "can play")),
          h("td", { class: "actions" },
            f.blocked ? button("Unblock", () => change("/api/flags/unblock", { path: f.path }, "Unblocked")) : null,
            button("Clear", () => change("/api/flags/clear", { path: f.path }, "Cleared"), { label: "Remove this flag" }),
          ),
        ))),
      ));
    }

    attempt(update);
  },
};
