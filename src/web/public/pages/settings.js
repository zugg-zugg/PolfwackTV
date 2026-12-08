import { api, attempt, button, fill, h, toast } from "../lib.js";

export default {
  title: "Settings",
  render(root) {
    const current = h("div");
    const crumbs = h("nav", { class: "crumbs", "aria-label": "Folder" });
    const folders = h("div", { class: "results" });
    let roots = [];
    let dir = "";

    root.append(
      h("h1", {}, "Settings"),
      h("section", { class: "card" },
        h("h2", {}, "Library folders"),
        current,
        h("h3", {}, "Add a folder"),
        crumbs,
        folders,
      ),
    );

    async function save(next, done) {
      const r = await api("/api/settings/library", { roots: next });
      toast(`${done} The library has ${r.videos} videos.`);
      await load();
    }

    async function load() {
      const s = await api("/api/settings/library");
      roots = s.roots.map((r) => r.path);
      const where = s.mediaPath ? `The media folder is ${s.mediaPath}.` : "";
      fill(current,
        h("p", { class: "muted" },
          `${where} Choose the folders in it that make up the library. The stream, search, /add and the whole-library shuffle only use these.`),
        s.roots.length === 0
          ? h("p", { class: "note" }, `No folders are chosen, so the whole media folder is the library (${s.videos} videos).`)
          : h("ul", { class: "list" }, s.roots.map((r) =>
              h("li", {},
                h("div", { class: "video" },
                  h("span", { class: "video-title" }, `📁︎ ${r.path}`),
                  h("span", { class: "video-path" }, r.readable ? `${r.videos} videos` : "Can't be read: is the drive mounted?")),
                r.readable ? null : h("span", { class: "badge bad" }, "unreadable"),
                h("div", { class: "actions" },
                  button("Remove", () => remove(r.path), { kind: "danger", label: `Remove ${r.path} from the library` })),
              ))),
      );
      await drawFolders();
    }

    function remove(path) {
      const next = roots.filter((r) => r !== path);
      const note = next.length === 0 ? " With no folders left, the whole media folder becomes the library." : "";
      if (!confirm(`Remove "${path}" from the library? Its videos stay on disk, but stop playing.${note}`)) return;
      attempt(() => save(next, `Removed ${path}.`));
    }

    /** True if the folder is a library folder or inside one. */
    const covered = (path) => roots.some((r) => path === r || path.startsWith(`${r}/`));

    async function drawFolders() {
      const data = await api(`/api/media/folders?dir=${encodeURIComponent(dir)}`);
      const parts = dir === "" ? [] : dir.split("/");
      fill(crumbs,
        h("button", { type: "button", class: "link", onclick: () => go("") }, "Media folder"),
        parts.map((part, i) => [" / ",
          h("button", { type: "button", class: "link", onclick: () => go(parts.slice(0, i + 1).join("/")) }, part)]),
      );
      fill(folders,
        data.folders.length === 0
          ? h("p", { class: "muted" }, "No folders in here.")
          : h("ul", { class: "list" }, data.folders.map((f) =>
              h("li", {},
                h("div", { class: "video" },
                  h("button", { type: "button", class: "link folder", onclick: () => go(f.path) }, `📁︎ ${f.name}`),
                  h("span", { class: "video-path" }, f.videos > 0 ? `${f.videos} videos in the library` : "Not in the library")),
                covered(f.path)
                  ? h("span", { class: "badge accent" }, "in library")
                  : h("div", { class: "actions" }, button("Add", () => add(f.path), { label: `Add ${f.path} to the library` })),
              ))),
      );
    }

    function add(path) {
      // A folder that holds library folders replaces them.
      const next = [...roots.filter((r) => !r.startsWith(`${path}/`)), path];
      const first = roots.length === 0
        ? " Until now the whole media folder was the library: from now on only the folders you add are."
        : "";
      if (first && !confirm(`Add "${path}" to the library?${first}`)) return;
      attempt(() => save(next, `Added ${path}.`));
    }

    function go(to) {
      dir = to;
      attempt(drawFolders);
    }

    attempt(load);
  },
};
