import { api, attempt, button, fill, h, libraryPicker, toast, videoName } from "../lib.js";

export default {
  title: "Playlists",
  render(root) {
    const side = h("section", { class: "card side" });
    const editor = h("section", { class: "card" });
    root.append(h("h1", {}, "Playlists"), h("div", { class: "split" }, side, editor));

    let info = { playlists: [], active: null, folder: false };
    let open = null; // { name, file, missing, items, dirty }

    async function loadList() {
      info = await api("/api/playlists");
      drawSide();
    }

    function drawSide() {
      const name = h("input", { type: "text", maxlength: 100, required: true, "aria-label": "New playlist name", placeholder: "New playlist name" });
      const importName = h("input", { type: "text", maxlength: 100, required: true, "aria-label": "Name for the imported playlist", placeholder: "Name" });
      const importFile = h("input", {
        type: "file",
        accept: ".m3u,.m3u8,audio/x-mpegurl",
        "aria-label": "M3U file to import",
        onchange: () => {
          const f = importFile.files[0];
          if (f && !importName.value) importName.value = f.name.replace(/\.m3u8?$/i, "");
        },
      });
      fill(side,
        h("h2", {}, "All playlists"),
        h("ul", { class: "list compact" },
          h("li", { class: info.active === null ? "active" : "" },
            h("span", {}, "Whole library, shuffled"),
            info.active === null
              ? h("span", { class: "badge accent" }, "playing")
              : button("Play", () => load(null), { label: "Play the whole library, shuffled" }),
          ),
          info.playlists.map((p) =>
            h("li", { class: open?.name === p.name ? "selected" : "" },
              h("button", { type: "button", class: "link", onclick: () => openPlaylist(p.name) },
                p.name, h("span", { class: "muted" }, ` · ${p.size}`)),
              info.active?.toLowerCase() === p.name.toLowerCase() ? h("span", { class: "badge accent" }, "playing") : null,
            )),
        ),
        h("form", {
          class: "stack",
          onsubmit: async (e) => {
            e.preventDefault();
            const n = name.value.trim();
            if (await attempt(() => api("/api/playlists/create", { name: n }), `Created ${n}`)) {
              await loadList();
              await openPlaylist(n);
            }
          },
        }, h("h3", {}, "New playlist"), name, h("button", { type: "submit", class: "btn" }, "Create")),
        h("form", {
          class: "stack",
          onsubmit: async (e) => {
            e.preventDefault();
            const f = importFile.files[0];
            if (!f) return toast("Choose a file first.", "error");
            const n = importName.value.trim();
            const text = await f.text();
            const send = (replace) => api("/api/playlists/import", { name: n, text, replace });
            let result;
            try {
              result = await send(false);
            } catch (err) {
              if (!/taken/.test(err.message) || !confirm(`Replace the playlist "${n}"?`)) {
                return toast(err.message, "error");
              }
              result = await send(true).catch((e2) => toast(e2.message, "error"));
              if (!result) return;
            }
            toast(`Imported ${result.videos} videos${result.missing ? `, ${result.missing} not found in the library` : ""}.`);
            await loadList();
            await openPlaylist(n);
          },
        },
          h("h3", {}, "Import an M3U file"),
          importFile, importName,
          h("button", { type: "submit", class: "btn" }, "Import"),
        ),
        h("p", { class: "muted small" }, info.folder
          ? "Playlists are also kept as files in the playlist folder, and changes there show up here within 15 seconds."
          : "No playlist folder is set up, so playlists live only here. See PLAYLISTS_PATH in the README."),
      );
    }

    async function openPlaylist(name) {
      if (open?.dirty && !confirm("Discard your unsaved changes?")) return;
      const p = await api(`/api/playlist?name=${encodeURIComponent(name)}`);
      open = { ...p, dirty: false };
      drawSide();
      drawEditor();
    }

    async function load(name) {
      const label = name ?? "the whole library";
      if (await attempt(() => api("/api/playlists/load", { name }), `Now playing ${label} after the current video`)) {
        await loadList();
      }
    }

    function edit(fn) {
      fn(open.items);
      open.dirty = true;
      drawEditor();
    }

    function drawEditor() {
      if (!open) {
        return fill(editor, h("p", { class: "muted" }, "Choose a playlist, or create one."));
      }
      const p = open;
      const picker = libraryPicker([
        { text: "Add", label: "Add to this playlist", run: (v) => edit((items) => items.push(v)) },
      ], "Search the library to add videos");
      fill(editor,
        h("div", { class: "page-head" },
          h("h2", {}, p.name),
          h("div", { class: "actions" },
            button("Play this playlist", () => load(p.name), { kind: "primary" }),
            button("Rename", rename),
            h("a", { class: "btn", href: `/api/playlists/export?name=${encodeURIComponent(p.name)}`, download: "" }, "Download .m3u8"),
            button("Delete", remove, { kind: "danger" }),
          ),
        ),
        p.file ? h("p", { class: "muted small" }, `File: ${p.file}`) : null,
        p.missing > 0
          ? h("p", { class: "note" },
              `${p.missing} ${p.missing === 1 ? "entry" : "entries"} in the file ${p.missing === 1 ? "wasn't" : "weren't"} found in the media library. They are left out here, and are removed from the file if you save changes on this page.`)
          : null,
        p.dirty
          ? h("div", { class: "note actions" },
              "You have unsaved changes.",
              button("Save", save, { kind: "primary" }),
              button("Discard", () => { open.dirty = false; openPlaylist(p.name); }))
          : null,
        p.items.length === 0
          ? h("p", { class: "muted" }, "This playlist is empty.")
          : h("ol", { class: "list" }, p.items.map((v, i) =>
              h("li", {},
                videoName(v),
                h("div", { class: "actions" },
                  button("↑︎", () => edit((items) => items.splice(i - 1, 0, ...items.splice(i, 1))), { label: "Move up", disabled: i === 0 }),
                  button("↓︎", () => edit((items) => items.splice(i + 1, 0, ...items.splice(i, 1))), { label: "Move down", disabled: i === p.items.length - 1 }),
                  button("✕", () => edit((items) => items.splice(i, 1)), { label: "Remove from the playlist", kind: "danger" }),
                ),
              ))),
        h("h3", {}, "Add videos"),
        picker,
      );
    }

    async function save() {
      const body = { name: open.name, items: open.items.map((v) => v.path) };
      if (await attempt(() => api("/api/playlists/items", body), "Saved")) {
        open.dirty = false;
        await loadList();
        await openPlaylist(open.name);
      }
    }

    async function rename() {
      const to = prompt("New name", open.name)?.trim();
      if (!to || to === open.name) return;
      if (await attempt(() => api("/api/playlists/rename", { name: open.name, to }), `Renamed to ${to}`)) {
        open.dirty = false;
        await loadList();
        await openPlaylist(to);
      }
    }

    async function remove() {
      if (!confirm(`Delete the playlist "${open.name}"?${open.file ? " Its file is deleted too." : ""}`)) return;
      if (await attempt(() => api("/api/playlists/delete", { name: open.name }), "Deleted")) {
        open = null;
        await loadList();
        drawEditor();
      }
    }

    drawEditor();
    attempt(loadList);
    const warn = (e) => {
      if (open?.dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  },
};
