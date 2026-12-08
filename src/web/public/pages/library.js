import { ago, api, attempt, fill, h, libraryBrowser, toast } from "../lib.js";

export default {
  title: "Library",
  render(root) {
    const summary = h("p", { class: "muted" });
    const playlistSelect = h("select", { "aria-label": "Playlist to add videos to" });
    let fixedLists = [];

    const browser = libraryBrowser({
      placeholder: "Search all videos",
      rowActions: [
        { text: "Play now", label: "Play now", run: (v) => attempt(() => api("/api/player", { action: "play", path: v.path }), `Playing ${v.title}`) },
        { text: "Queue", label: "Add to the queue", run: (v) => attempt(() => api("/api/queue/add", { path: v.path }), `Added ${v.title}`) },
        { text: "+ Playlist", label: "Add to the chosen playlist", run: (v) => addToPlaylist([v.path]) },
      ],
      folderActions: [
        { text: "New playlist", label: "Make a playlist that follows this folder", run: newFolderPlaylist },
      ],
      bulkActions: [
        {
          text: "Queue",
          kind: "primary",
          run: (paths) => attempt(async () => {
            const r = await api("/api/queue/add", { paths });
            toast(`Added ${r.added} videos to the queue${r.skipped ? `, skipped ${r.skipped} flagged as broken` : ""}.`);
          }),
        },
        { text: "Add to playlist", run: (paths) => addToPlaylist(paths) },
      ],
    });

    root.append(
      h("div", { class: "page-head" },
        h("h1", {}, "Library"),
        h("button", {
          type: "button",
          class: "btn",
          onclick: () => attempt(async () => {
            const r = await api("/api/library/rescan", {});
            toast(`Found ${r.videos} videos.`);
            await update();
            browser.refresh();
          }),
        }, "Rescan"),
      ),
      summary,
      h("div", { class: "toolbar" }, h("label", {}, "Playlist for “+ Playlist” and “Add to playlist”: ", playlistSelect)),
      h("section", { class: "card" }, browser),
    );

    async function loadPlaylists() {
      const { playlists } = await api("/api/playlists");
      // Playlists that follow a folder fill themselves.
      fixedLists = playlists.filter((p) => p.folder === null);
      fill(playlistSelect, fixedLists.map((p) => h("option", { value: p.name }, p.name)));
      playlistSelect.disabled = fixedLists.length === 0;
    }

    async function addToPlaylist(paths) {
      const name = playlistSelect.value;
      if (!name) {
        toast("Create a playlist first, on the Playlists page.", "error");
        return false;
      }
      return attempt(() => api("/api/playlists/append", { name, paths }),
        `Added ${paths.length === 1 ? "1 video" : `${paths.length} videos`} to ${name}`);
    }

    async function newFolderPlaylist(folder) {
      const name = prompt(`Name for a playlist that always holds everything in "${folder.path}"`, folder.name)?.trim();
      if (!name) return;
      if (await attempt(() => api("/api/playlists/create", { name, folder: folder.path }), `Created ${name}, following ${folder.path}`)) {
        await loadPlaylists();
      }
    }

    async function update() {
      const status = await api("/api/status");
      fill(summary, `${status.library.videos} videos, scanned ${ago(status.library.scannedAt, status.now)}. Choose which folders make up the library on the Settings page.`);
    }

    attempt(async () => {
      await loadPlaylists();
      await update();
    });
  },
};
