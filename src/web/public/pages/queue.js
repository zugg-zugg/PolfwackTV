import { api, attempt, button, every, fill, h, libraryBrowser, toast, videoName } from "../lib.js";

export default {
  title: "Queue",
  render(root) {
    const list = h("div");
    const picker = libraryBrowser({
      rowActions: [
        { text: "Add", label: "Add to the queue", run: (v) => change("/api/queue/add", { path: v.path }, `Added ${v.title}`) },
        { text: "Play now", label: "Play now", run: (v) => change("/api/player", { action: "play", path: v.path }, `Playing ${v.title}`) },
      ],
      bulkActions: [{
        text: "Add to the queue",
        kind: "primary",
        run: (paths) => attempt(async () => {
          const r = await api("/api/queue/add", { paths });
          toast(`Added ${r.added} videos${r.skipped ? `, skipped ${r.skipped} flagged as broken` : ""}.`);
          await update();
        }),
      }],
    });
    root.append(
      h("div", { class: "page-head" },
        h("h1", {}, "Queue"),
        button("Shuffle", () => change("/api/queue/shuffle", {}, "Shuffled")),
      ),
      h("p", { class: "muted" },
        "Requests play first, then videos added automatically from the playlist. Moving an item keeps it within its group."),
      list,
      h("section", { class: "card" }, h("h2", {}, "Add videos"), picker),
    );

    async function change(path, body, success) {
      if (await attempt(() => api(path, body), success)) await update();
    }

    async function update() {
      const items = await api("/api/queue");
      if (items.length === 0) {
        return fill(list, h("p", { class: "card muted" }, "The queue is empty. It refills automatically."));
      }
      // Position within its own group, which is what the server's move expects.
      const groupIndex = new Map();
      for (const auto of [false, true]) {
        items.filter((q) => q.auto === auto).forEach((q, i, group) => groupIndex.set(q.id, [i, group.length]));
      }
      fill(list, h("ol", { class: "list card" }, items.map((q) => {
        const [i, size] = groupIndex.get(q.id);
        return h("li", {},
          videoName(q),
          h("span", { class: `badge ${q.auto ? "" : "accent"}` },
            q.auto ? "auto" : q.addedBy === "web" ? "request · web" : "request · Discord"),
          h("div", { class: "actions" },
            button("↑︎", () => change("/api/queue/move", { id: q.id, index: i - 1 }), { label: "Move up", disabled: i === 0 }),
            button("↓︎", () => change("/api/queue/move", { id: q.id, index: i + 1 }), { label: "Move down", disabled: i === size - 1 }),
            button("▶︎", () => change("/api/player", { action: "play", path: q.path }, `Playing ${q.title}`), { label: "Play now" }),
            button("✕", () => change("/api/queue/remove", { id: q.id }), { label: "Remove from the queue", kind: "danger" }),
          ),
        );
      })));
    }

    return every(10_000, update);
  },
};
