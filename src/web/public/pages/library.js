import { ago, api, attempt, button, fill, h, toast, videoName } from "../lib.js";

export default {
  title: "Library",
  render(root) {
    const summary = h("p", { class: "muted" });
    const crumbs = h("nav", { class: "crumbs", "aria-label": "Folder" });
    const body = h("div", { class: "card" });
    const playlistSelect = h("select", { "aria-label": "Playlist to add videos to" });
    let dir = "";
    let query = "";
    let timer;

    const search = h("input", {
      type: "search",
      placeholder: "Search all videos",
      "aria-label": "Search all videos",
      oninput: (e) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          query = e.target.value.trim();
          attempt(update);
        }, 250);
      },
    });

    root.append(
      h("div", { class: "page-head" },
        h("h1", {}, "Library"),
        button("Rescan", () => attempt(async () => {
          const r = await api("/api/library/rescan", {});
          toast(`Found ${r.videos} videos.`);
          await update();
        })),
      ),
      summary,
      h("div", { class: "toolbar" }, search, h("label", {}, "Add to playlist ", playlistSelect)),
      crumbs,
      body,
    );

    async function loadPlaylists() {
      const { playlists } = await api("/api/playlists");
      fill(playlistSelect, playlists.map((p) => h("option", { value: p.name }, p.name)));
      playlistSelect.disabled = playlists.length === 0;
    }

    async function addToPlaylist(v) {
      const name = playlistSelect.value;
      if (!name) return toast("Create a playlist first.", "error");
      await attempt(async () => {
        const p = await api(`/api/playlist?name=${encodeURIComponent(name)}`);
        await api("/api/playlists/items", { name, items: [...p.items.map((i) => i.path), v.path] });
      }, `Added to ${name}`);
    }

    const row = (v) =>
      h("li", {},
        videoName(v),
        h("div", { class: "actions" },
          button("Play now", () => attempt(() => api("/api/player", { action: "play", path: v.path }), `Playing ${v.title}`)),
          button("Queue", () => attempt(() => api("/api/queue/add", { path: v.path }), `Added ${v.title}`), { label: "Add to the queue" }),
          button("+ Playlist", () => addToPlaylist(v), { label: "Add to the chosen playlist" }),
        ),
      );

    async function update() {
      const status = await api("/api/status");
      fill(summary, `${status.library.videos} videos, scanned ${ago(status.library.scannedAt, status.now)}.`);
      if (query) {
        const data = await api(`/api/library?q=${encodeURIComponent(query)}`);
        fill(crumbs, `Search results for "${query}"`);
        return fill(body,
          data.files.length === 0 ? h("p", { class: "muted" }, "No videos match.") : h("ul", { class: "list" }, data.files.map(row)),
          data.total > data.files.length ? h("p", { class: "muted" }, `Showing ${data.files.length} of ${data.total}.`) : null,
        );
      }
      const data = await api(`/api/library?dir=${encodeURIComponent(dir)}`);
      const parts = dir === "" ? [] : dir.split("/");
      fill(crumbs,
        h("button", { type: "button", class: "link", onclick: () => go("") }, "All folders"),
        parts.map((part, i) => [" / ",
          h("button", { type: "button", class: "link", onclick: () => go(parts.slice(0, i + 1).join("/")) }, part)]),
      );
      fill(body,
        data.folders.length > 0
          ? h("ul", { class: "list compact" }, data.folders.map((f) =>
              h("li", {},
                h("button", { type: "button", class: "link folder", onclick: () => go(dir ? `${dir}/${f.name}` : f.name) },
                  `📁 ${f.name}`),
                h("span", { class: "muted" }, `${f.videos} videos`)),
            ))
          : null,
        data.files.length > 0 ? h("ul", { class: "list" }, data.files.map(row)) : null,
        data.total > data.files.length ? h("p", { class: "muted" }, `Showing ${data.files.length} of ${data.total}. Use search to find the rest.`) : null,
        data.folders.length === 0 && data.files.length === 0 ? h("p", { class: "muted" }, "No videos here.") : null,
      );
    }

    function go(to) {
      dir = to;
      attempt(update);
    }

    attempt(async () => {
      await loadPlaylists();
      await update();
    });
  },
};
