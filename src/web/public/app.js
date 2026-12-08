import { api, attempt, every, fill, h } from "./lib.js";
import dashboard from "./pages/dashboard.js";
import flagged from "./pages/flagged.js";
import history from "./pages/history.js";
import library from "./pages/library.js";
import logs from "./pages/logs.js";
import metrics from "./pages/metrics.js";
import playlists from "./pages/playlists.js";
import queue from "./pages/queue.js";
import settings from "./pages/settings.js";

/** Each page: { title, render(root) -> optional cleanup function }. Add new pages here. */
const PAGES = { dashboard, queue, playlists, library, flagged, history, metrics, logs, settings };

const main = document.getElementById("main");
const nav = document.getElementById("nav");
const pill = document.getElementById("status-pill");
const logout = document.getElementById("logout");
let cleanup = () => {};
let stopStatus = () => {};

function currentPage() {
  const name = location.hash.replace(/^#\/?/, "");
  return name in PAGES ? name : "dashboard";
}

function show() {
  cleanup();
  const name = currentPage();
  for (const link of nav.querySelectorAll("a")) {
    if (link.dataset.page === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${PAGES[name].title} · Stream control`;
  fill(main);
  cleanup = PAGES[name].render(main) ?? (() => {});
}

function signedIn(yes) {
  nav.hidden = !yes;
  logout.hidden = !yes;
  pill.hidden = !yes;
  cleanup();
  cleanup = () => {};
  stopStatus();
  if (!yes) return loginForm();
  stopStatus = every(5000, updatePill);
  show();
}

async function updatePill() {
  const s = await api("/api/status");
  const live = s.streamer.online;
  pill.className = `pill ${live ? (s.player.paused ? "warn" : "good") : "bad"}`;
  pill.textContent = live
    ? s.player.paused ? "Paused" : `Live · ${s.bot.viewers} watching`
    : "Streamer offline";
}

function loginForm() {
  const error = h("p", { class: "error", role: "alert" });
  const password = h("input", {
    type: "password",
    id: "password",
    autocomplete: "current-password",
    required: true,
  });
  const form = h("form", {
    class: "card login",
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = "";
      try {
        await api("/api/login", { password: password.value });
        signedIn(true);
      } catch (err) {
        error.textContent = err.message;
        password.select();
      }
    },
  },
    h("h1", {}, "Log in"),
    h("label", { for: "password" }, "Password"),
    password,
    error,
    h("button", { type: "submit", class: "btn primary" }, "Log in"),
  );
  fill(main, form);
  password.focus();
}

for (const [name, page] of Object.entries(PAGES)) {
  nav.append(h("a", { href: `#/${name}`, "data-page": name }, page.title));
}
window.addEventListener("hashchange", () => {
  if (!nav.hidden) show();
});
window.addEventListener("logged-out", () => {
  if (!nav.hidden) signedIn(false);
});
logout.addEventListener("click", () =>
  attempt(async () => {
    await api("/api/logout", {});
    signedIn(false);
  }),
);

api("/api/session")
  .then((s) => signedIn(s.authenticated))
  .catch(() => signedIn(false));
