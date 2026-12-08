// Helpers shared by every page. No framework: plain DOM, built with h().

/** Calls the API. GET without a body, POST with one. Throws with the server's message. */
export async function api(path, body) {
  const init =
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
          body: JSON.stringify(body),
        };
  const response = await fetch(path, { credentials: "same-origin", ...init });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== "/api/login") {
    window.dispatchEvent(new Event("logged-out"));
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

/**
 * Creates an element. Props: `class`, `text`, `onclick` and other `on...`
 * handlers, anything else as an attribute. Text is always set as text, never HTML.
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    // Set through the DOM: the page's security policy blocks style="" attributes.
    else if (key === "style") Object.assign(el.style, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Replaces an element's contents. */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

/** 3725 -> "1:02:05" */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds ?? 0));
  const two = (n) => String(n).padStart(2, "0");
  const hours = Math.floor(s / 3600);
  return hours > 0
    ? `${hours}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
    : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** A time as "5 min ago". */
export function ago(time, now = Date.now()) {
  if (!time) return "never";
  const s = Math.round((now - time) / 1000);
  if (s < 10) return "just now";
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** A duration in words: "3 h 12 min". */
export function duration(ms) {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const hours = Math.floor(m / 60);
  if (hours < 48) return `${hours} h ${m % 60} min`;
  return `${Math.floor(hours / 24)} days ${hours % 24} h`;
}

export const dateTime = (time) =>
  new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** A short message at the bottom of the screen. */
export function toast(message, kind = "info") {
  const area = document.getElementById("toasts");
  const el = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  area.append(el);
  setTimeout(() => el.remove(), kind === "error" ? 6000 : 3000);
}

/** Runs an action, shows its error if it fails, and returns whether it worked. */
export async function attempt(action, success) {
  try {
    await action();
    if (success) toast(success);
    return true;
  } catch (error) {
    toast(error.message, "error");
    return false;
  }
}

/** A small button. `label` is read out when the visible text is a symbol. */
export function button(text, onclick, { label, kind = "", disabled = false } = {}) {
  return h("button", {
    type: "button",
    class: `btn ${kind}`,
    onclick,
    "aria-label": label,
    title: label,
    disabled,
  }, text);
}

/** A video's name with its folder under it. */
export function videoName(v) {
  return h("div", { class: "video" },
    h("span", { class: "video-title" }, v.title),
    v.blocked ? h("span", { class: "badge bad" }, "flagged") : null,
    h("span", { class: "video-path" }, v.path),
  );
}

/** Repeats `fn` every `ms` while the page is shown. Returns a function that stops it. */
export function every(ms, fn) {
  let stopped = false;
  let timer;
  const tick = async () => {
    try {
      await fn();
    } catch {
      // shown by the next successful update
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

const byName = (a, b) => a.localeCompare(b, "en", { numeric: true });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Browses the library's folders or searches it, with a checkbox on every folder
 * and video so several can be picked, across folders, and used at once.
 *   rowActions:    [{ text, label, run(video) }]   buttons on each video
 *   folderActions: [{ text, label, run(folder) }]  buttons on each folder ({ name, path, videos })
 *   bulkActions:   [{ text, kind, run(paths) }]    buttons for what is ticked. Videos in ticked
 *                  folders are included, in library order. Return false to keep the ticks.
 */
export function libraryBrowser({ rowActions = [], folderActions = [], bulkActions = [], placeholder = "Search the library" } = {}) {
  let dir = "";
  let query = "";
  let timer;
  const files = new Set();
  const folders = new Map(); // path -> number of videos
  const crumbs = h("nav", { class: "crumbs", "aria-label": "Folder" });
  const list = h("div", { class: "results" });
  const bar = h("div", { class: "selection", hidden: true });

  const search = h("input", {
    type: "search",
    placeholder,
    "aria-label": placeholder,
    oninput: (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        query = e.target.value.trim();
        attempt(draw);
      }, 250);
    },
  });

  const tick = (label, checked, onchange) =>
    h("input", { type: "checkbox", class: "tick", "aria-label": label, checked, onchange: (e) => onchange(e.target.checked) });

  function drawBar() {
    const count = [...folders.values()].reduce((sum, n) => sum + n, 0) + files.size;
    bar.hidden = files.size + folders.size === 0;
    const parts = [
      folders.size > 0 ? plural(folders.size, "folder") : null,
      files.size > 0 ? plural(files.size, "video") : null,
    ].filter(Boolean).join(" and ");
    fill(bar,
      h("span", {}, `${parts} ticked${folders.size > 0 ? `, about ${plural(count, "video")}` : ""}`),
      h("div", { class: "actions" },
        bulkActions.map((a) => button(a.text, () => runBulk(a), { kind: a.kind })),
        button("Clear", () => { files.clear(); folders.clear(); drawBar(); attempt(draw); }, { kind: "quiet" }),
      ),
    );
  }

  async function runBulk(action) {
    const paths = new Set(files);
    for (const folder of folders.keys()) {
      const r = await api(`/api/library/paths?dir=${encodeURIComponent(folder)}`);
      for (const p of r.paths) paths.add(p);
    }
    const ok = await action.run([...paths].sort(byName));
    if (ok !== false) {
      files.clear();
      folders.clear();
      drawBar();
      await draw();
    }
  }

  const fileRow = (v) =>
    h("li", {},
      tick(`Tick ${v.title}`, files.has(v.path), (on) => { on ? files.add(v.path) : files.delete(v.path); drawBar(); }),
      videoName(v),
      rowActions.length > 0
        ? h("div", { class: "actions" }, rowActions.map((a) => button(a.text, () => a.run(v), { label: a.label })))
        : null,
    );

  const folderRow = (f) =>
    h("li", {},
      tick(`Tick the folder ${f.name}`, folders.has(f.path), (on) => { on ? folders.set(f.path, f.videos) : folders.delete(f.path); drawBar(); }),
      h("div", { class: "video" },
        h("button", { type: "button", class: "link folder", onclick: () => go(f.path) }, `📁︎ ${f.name}`),
        h("span", { class: "video-path" }, plural(f.videos, "video"))),
      folderActions.length > 0
        ? h("div", { class: "actions" }, folderActions.map((a) => button(a.text, () => a.run(f), { label: `${a.label ?? a.text}: ${f.name}` })))
        : null,
    );

  async function draw() {
    if (query) {
      const data = await api(`/api/library?q=${encodeURIComponent(query)}`);
      fill(crumbs, `Search results for "${query}"`);
      return fill(list,
        data.files.length === 0 ? h("p", { class: "muted" }, "No videos match.") : h("ul", { class: "list" }, data.files.map(fileRow)),
        data.total > data.files.length ? h("p", { class: "muted" }, `Showing ${data.files.length} of ${data.total}. Type more to narrow it down.`) : null,
      );
    }
    const data = await api(`/api/library?dir=${encodeURIComponent(dir)}`);
    const parts = dir === "" ? [] : dir.split("/");
    fill(crumbs,
      h("button", { type: "button", class: "link", onclick: () => go("") }, "All folders"),
      parts.map((part, i) => [" / ",
        h("button", { type: "button", class: "link", onclick: () => go(parts.slice(0, i + 1).join("/")) }, part)]),
    );
    const shown = data.folders.map((f) => ({ ...f, path: dir ? `${dir}/${f.name}` : f.name }));
    const all = shown.length + data.files.length;
    const allTicked = all > 0 && shown.every((f) => folders.has(f.path)) && data.files.every((v) => files.has(v.path));
    fill(list,
      all > 1
        ? h("label", { class: "check tick-all" },
            tick("Tick everything in this folder", allTicked, (on) => {
              for (const f of shown) on ? folders.set(f.path, f.videos) : folders.delete(f.path);
              for (const v of data.files) on ? files.add(v.path) : files.delete(v.path);
              drawBar();
              attempt(draw);
            }),
            " Tick everything here")
        : null,
      h("ul", { class: "list" }, shown.map(folderRow), data.files.map(fileRow)),
      data.total > data.files.length ? h("p", { class: "muted" }, `Showing ${data.files.length} of ${data.total} videos. Tick the folder to use them all.`) : null,
      all === 0 ? h("p", { class: "muted" }, "No videos here.") : null,
    );
  }

  function go(to) {
    dir = to;
    query = "";
    search.value = "";
    attempt(draw);
  }

  attempt(draw);
  return Object.assign(h("div", { class: "picker" }, search, crumbs, list, bar), { refresh: () => attempt(draw) });
}
