// PolfOS 2000: the login screen, the desktop, its windows, the taskbar and the Start menu.
//
// Where things plug in:
// - Discord login: authenticate() sends the browser to /auth/login, which goes to Discord
//   and comes back to /auth/callback on the server (src/portal/server.ts).
// - Logos: img/PWTV.png and img/PWTV-XMAS.png, chosen in logoSources(). Until those files
//   exist, a marked placeholder shows.
// - Christmas theme: the "xmas" class on <body>, switched by setXmas(). Colours are CSS
//   variables in portal.css; body.xmas overrides them.

import { createAbout, createHelp } from "./help.js";
import { api, ApiError, fill, h, isPhone, reducedMotion } from "./lib.js";
import { startMessenger } from "./messenger.js";
import { createAdmin } from "./admin.js";
import { createCasinoLobby, createFairness, createHistory, createPlinkko } from "./casino.js";
import { Snow } from "./snow.js";
import * as sound from "./sounds.js";
import { createTv } from "./tv.js";
import { createWiki } from "./wiki.js";

const root = document.getElementById("root");
const snow = new Snow(document.getElementById("snow"));

// ---------------------------------------------------------------- preferences

const prefs = {
  // On by default this season; each viewer's choice is remembered in their browser.
  get xmas() {
    return localStorage.getItem("pwtv.xmas") !== "off";
  },
  get snow() {
    return localStorage.getItem("pwtv.snow") === "on" && !reducedMotion();
  },
};

function setXmas(on) {
  localStorage.setItem("pwtv.xmas", on ? "on" : "off");
  applyTheme();
}

function setSnow(on) {
  localStorage.setItem("pwtv.snow", on ? "on" : "off");
  applyTheme();
}

function applyTheme() {
  document.body.classList.toggle("xmas", prefs.xmas);
  for (const img of document.querySelectorAll("img[data-logo]")) setLogo(img);
  if (prefs.snow && document.querySelector(".desktop, .login")) snow.start();
  else snow.stop();
  refreshTray?.();
}

// ---------------------------------------------------------------- logo

/** The theme's logo first, then the other one, then the placeholder. */
function logoSources() {
  const xmas = "/img/PWTV-XMAS.png";
  const plain = "/img/PWTV.png";
  return [...(prefs.xmas ? [xmas, plain] : [plain, xmas]), "/img/pwtv-placeholder.svg"];
}

function setLogo(img) {
  const sources = logoSources();
  let i = 0;
  img.onerror = () => {
    i++;
    if (i < sources.length) img.src = sources[i];
  };
  img.src = sources[0];
}

function logo(cls = "") {
  const img = h("img", { class: cls, alt: "PolfwackTV", dataset: { logo: "" } });
  setLogo(img);
  return img;
}

// ---------------------------------------------------------------- remembered users

/** People who logged in on this browser, for the login screen. Nothing is fetched from the server. */
function rememberedUsers() {
  try {
    const list = JSON.parse(localStorage.getItem("pwtv.users") ?? "[]");
    return Array.isArray(list) ? list.slice(0, 5) : [];
  } catch {
    return [];
  }
}

function remember(me) {
  const list = rememberedUsers().filter((u) => u.id !== me.id);
  list.unshift({ id: me.id, name: me.name, avatar: me.avatar });
  localStorage.setItem("pwtv.users", JSON.stringify(list.slice(0, 5)));
}

function forget(id) {
  localStorage.setItem("pwtv.users", JSON.stringify(rememberedUsers().filter((u) => u.id !== id)));
}

// ---------------------------------------------------------------- login screen

const LOGIN_MESSAGES = {
  "no-role": ["You don't have access yet", "Your Discord account doesn't have the PolfwackTV watcher role. Ask a moderator for it, then try again."],
  "not-member": ["Not a member", "That Discord account isn't in the server. Join it first, or log in to Discord with another account."],
  cancelled: ["Log on cancelled", "Discord's page was closed before you approved. Try again when you're ready."],
  expired: ["That took too long", "The log-on window timed out. Try again."],
  busy: ["Too many attempts", "Wait a few minutes, then try again."],
  denied: ["Discord said no", "Discord didn't accept the log-on. Try again."],
  unavailable: ["Discord isn't answering", "Discord couldn't be reached. Try again in a minute."],
  ended: ["You've been logged off", "Your session ended, or your access changed. Log on again to keep watching."],
};

/**
 * THE DISCORD AUTH HOOK. The server does the real work: /auth/login sends the browser to
 * Discord, and Discord sends it back to /auth/callback, which checks the watcher role.
 * prompt=none skips Discord's "Authorize" screen for someone who has approved before.
 */
function authenticate(known) {
  sound.click();
  location.href = `/auth/login?prompt=${known ? "none" : "consent"}`;
}

function showLogin(messageKey) {
  stopDesktop();
  const users = rememberedUsers();
  const list = h("div", { class: "users", role: "list" });
  let open = null;

  const tile = (u) => {
    const known = u !== null;
    const auth = h("div", { class: "auth", hidden: true },
      h("div", { class: "auth-row" },
        h("button", { class: "go", type: "button", onclick: (e) => { e.stopPropagation(); authenticate(known); } },
          "Authenticate with Discord", h("span", { class: "arrow", "aria-hidden": "true" }, "➜")),
      ),
      h("div", { class: "auth-note" },
        known
          ? "You'll be taken to Discord to confirm it's you. PolfOS never sees your password."
          : "You'll log in on discord.com, with whichever account you choose there. PolfOS never sees your password."),
      known
        ? h("button", { class: "small-toggle", type: "button", onclick: (e) => { e.stopPropagation(); forget(u.id); showLogin(); } }, "Remove from this list")
        : null,
    );
    const el = h("button", {
      class: "user",
      type: "button",
      role: "listitem",
      onclick: () => {
        if (open === el) return;
        sound.click();
        for (const other of list.querySelectorAll(".user")) {
          other.classList.remove("open");
          other.querySelector(".auth").hidden = true;
        }
        el.classList.add("open");
        auth.hidden = false;
        open = el;
        auth.querySelector(".go").focus();
      },
    },
      h("img", { class: "avatar", src: known ? u.avatar : "/img/user.svg", alt: "", referrerpolicy: "no-referrer" }),
      h("div", {},
        h("div", { class: "user-name" }, known ? u.name : "Other User"),
        h("div", { class: "user-hint" }, known ? "Click to log on" : "Log on with your Discord account"),
        auth,
      ),
    );
    el.querySelector(".avatar").addEventListener("error", (e) => (e.target.src = "/img/user.svg"), { once: true });
    return el;
  };

  const message = LOGIN_MESSAGES[messageKey];
  fill(list,
    message ? h("div", { class: "login-message", role: "alert" }, h("b", {}, message[0]), message[1]) : null,
    users.map(tile),
    tile(null),
  );

  const xmasToggle = h("button", { class: "small-toggle", type: "button", onclick: () => setXmas(!prefs.xmas) });
  const snowToggle = h("button", { class: "small-toggle", type: "button", onclick: () => setSnow(!prefs.snow), disabled: reducedMotion() });
  refreshTray = () => {
    fill(xmasToggle, h("img", { src: "/img/tree.svg", alt: "" }), `Christmas theme: ${prefs.xmas ? "on" : "off"}`);
    fill(snowToggle, h("img", { src: "/img/snow.svg", alt: "" }), `Snow: ${prefs.snow ? "on" : "off"}`);
  };

  fill(root, h("main", { class: "login" },
    h("div", { class: "login-band top" }),
    h("div", { class: "login-main" },
      h("div", { class: "brand" },
        h("div", { class: "brand-mark" }, h("img", { src: "/img/polfos.svg", alt: "" }), h("div", { class: "brand-name" }, "PolfOS", h("sup", {}, "2000"))),
        h("div", { class: "brand-sub" }, "To begin, click your user name"),
        h("div", { class: "brand-note" }, "PolfwackTV is for members of the server with the watcher role."),
      ),
      h("div", { class: "login-divider" }),
      list,
    ),
    h("div", { class: "login-band bottom" },
      h("div", {}, xmasToggle, " ", snowToggle),
      h("div", {}, "After you log on, double-click PolfwackTV to watch."),
    ),
  ));
  applyTheme();
  if (users.length === 0 && !message) list.querySelector(".user")?.click();
}

// ---------------------------------------------------------------- welcome

/** A click here is what lets the browser play the chime and the stream's sound. */
function showWelcome(me) {
  stopDesktop();
  const go = () => {
    sound.unlock();
    sound.startup();
    showDesktop(me);
  };
  fill(root, h("main", { class: "welcome", tabindex: 0, onclick: go, onkeydown: (e) => (e.key === "Enter" || e.key === " ") && go() },
    h("div", {},
      h("h1", {}, "welcome"),
      h("p", {}, me.name),
      h("p", { class: "pulse" }, "Click anywhere to start PolfOS"),
    ),
  ));
  root.querySelector(".welcome").focus();
  snow.stop();
}

// ---------------------------------------------------------------- desktop

let me = null;
let desktop = null;
let windowsLayer = null;
let tasks = null;
let startMenu = null;
let refreshTray = null;
const windows = new Map(); // id -> { el, task, app, minimized }
let zTop = 10;
let clockTimer;
let im = null;

const APPS = {
  tv: {
    title: "PolfwackTV",
    icon: () => logo(),
    size: [980, 600],
    pad: false,
    create: () => createTv({ logo: () => logo(), onSignedOut: () => signedOut() }),
  },
  help: {
    title: "Help and Commands",
    icon: () => h("img", { src: "/img/help.svg", alt: "" }),
    size: [720, 480],
    create: () => createHelp(),
  },
  wiki: {
    title: "Polfwack Casino for Dummies - PolfNet Navigator",
    icon: () => h("img", { src: "/img/polfnet.svg", alt: "" }),
    size: [900, 620],
    pad: false,
    create: () => createWiki(),
  },
  casino: {
    title: "Polfwack Casino — Lobby",
    icon: () => h("img", { src: "/img/casino.svg", alt: "" }),
    size: [1020, 720],
    pad: false,
    create: () => createCasinoLobby({ os, onSignedOut: () => signedOut() }),
  },
  plinkko: {
    title: "Plinkko — Polfwack Casino",
    icon: () => h("img", { src: "/img/casino.svg", alt: "" }),
    size: [800, 680],
    pad: false,
    create: () => createPlinkko({ os, onSignedOut: () => signedOut() }),
  },
  "casino-fair": {
    title: "Provably Fair — Polfwack Casino",
    icon: () => h("img", { src: "/img/casino.svg", alt: "" }),
    size: [520, 560],
    pad: false,
    create: () => createFairness({ os, onSignedOut: () => signedOut() }),
  },
  "casino-history": {
    title: "Bet History — Polfwack Casino",
    icon: () => h("img", { src: "/img/casino.svg", alt: "" }),
    size: [620, 460],
    pad: false,
    create: () => createHistory({ os, onSignedOut: () => signedOut() }),
  },
  mixer: {
    title: "Volume Mixer",
    icon: () => h("img", { src: "/img/speaker.svg", alt: "" }),
    size: [360, 260],
    create: () => createMixer(),
  },
  admin: {
    title: "Control Panel",
    icon: () => h("img", { src: "/img/control-panel.svg", alt: "" }),
    size: [860, 600],
    create: () => createAdmin({ onSignedOut: () => signedOut() }),
  },
  about: {
    title: "About PolfOS 2000",
    icon: () => h("img", { src: "/img/info.svg", alt: "" }),
    size: [440, 230],
    create: () => createAbout({ me }),
  },
};

function showDesktop(user) {
  me = user;
  windowsLayer = h("div", { class: "windows" });
  const iconTv = desktopIcon("tv", logo(), "PolfwackTV");
  const iconHelp = desktopIcon("help", h("img", { src: "/img/help.svg", alt: "" }), "Help");
  const iconIm = desktopIcon("im", h("img", { src: "/img/im.svg", alt: "" }), "Instant Messenger");
  const iconBook = desktopIcon("wiki", h("img", { class: "book", src: "/img/dummies-book.svg", alt: "" }), "Polfwack Casino for Dummies");
  desktop = h("main", { class: "desktop", onpointerdown: (e) => {
    if (e.target === desktop || e.target.classList.contains("icons")) {
      for (const i of desktop.querySelectorAll(".icon")) i.classList.remove("selected");
    }
  } },
    h("div", { class: "icons" }, iconTv, iconIm, desktopIcon("casino", h("img", { src: "/img/casino.svg", alt: "" }), "Polfwack Casino"), iconBook, iconHelp,
      // Only for the admin role. The server refuses everyone else anyway.
      me.admin ? desktopIcon("admin", h("img", { src: "/img/control-panel.svg", alt: "" }), "Control Panel") : null),
    windowsLayer,
  );
  tasks = h("div", { class: "tasks" });
  const startButton = h("button", { class: "start", type: "button", "aria-haspopup": "menu", onclick: (e) => { e.stopPropagation(); toggleStart(); } },
    h("img", { src: "/img/polfos.svg", alt: "" }), "start");
  const tray = h("div", { class: "tray" });
  const clockEl = h("span", { class: "clock" });
  const tick = () => (clockEl.textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  tick();
  clockTimer = setInterval(tick, 15_000);

  const trayButton = (img, label, on, toggle) => {
    const b = h("button", { type: "button", title: label, "aria-label": label, "aria-pressed": String(on), class: on ? "" : "off", onclick: toggle },
      h("img", { src: img, alt: "" }));
    return b;
  };
  const imBadge = h("span", { class: "tray-badge", hidden: true });
  const imButton = h("button", { type: "button", title: "Instant Messenger", "aria-label": "Instant Messenger", onclick: () => { sound.click(); openApp("im"); } },
    h("img", { src: "/img/im.svg", alt: "" }), imBadge);
  refreshTray = () => {
    fill(tray,
      imButton,
      trayButton("/img/tree.svg", `Christmas theme: ${prefs.xmas ? "on" : "off"}`, prefs.xmas, () => { sound.click(); setXmas(!prefs.xmas); }),
      trayButton("/img/snow.svg", reducedMotion() ? "Snow is off because your system asks for less motion" : `Snow: ${prefs.snow ? "on" : "off"}`, prefs.snow, () => { sound.click(); if (!reducedMotion()) setSnow(!prefs.snow); }),
      trayButton(sound.soundOn() ? "/img/speaker.svg" : "/img/speaker-off.svg", sound.soundOn() ? "Volume" : "Volume: muted", true, (e) => {
        e.stopPropagation();
        toggleVolume();
      }),
      clockEl,
    );
  };

  fill(root, desktop, h("footer", { class: "taskbar" }, startButton, tasks, tray));
  im = startMessenger(os, me);
  im.onUnread((n) => {
    imBadge.hidden = n === 0;
    imBadge.textContent = n > 99 ? "99+" : String(n);
    imButton.title = n ? `Instant Messenger: ${n} unread` : "Instant Messenger";
  });
  applyTheme();
  document.addEventListener("pointerdown", closeStartOutside);
  document.addEventListener("keydown", onKey);

  if (isPhone()) openApp("tv");
  else balloon("Welcome to PolfOS 2000", "Double-click PolfwackTV on the desktop to start watching.");
}

/** What the messenger may do with the desktop. */
const os = {
  open: (id, spec) => openApp(id, spec),
  get: (id) => windows.get(id),
  focused: (id) => {
    const w = windows.get(id);
    return Boolean(w && !w.minimized && !w.el.classList.contains("inactive") && document.hasFocus());
  },
  flash: (id) => {
    const w = windows.get(id);
    if (w && !os.focused(id)) w.task.classList.add("flash");
  },
  balloon: (title, text) => balloon(title, text),
  isPhone,
  signedOut: () => signedOut(),
};

function desktopIcon(app, img, label) {
  const el = h("button", { class: "icon", type: "button", "aria-label": `Open ${label}` }, img, h("span", {}, label));
  el.addEventListener("click", () => {
    for (const i of desktop.querySelectorAll(".icon")) i.classList.remove("selected");
    el.classList.add("selected");
    // Phones and tablets: one tap opens, as there is no double-click.
    if (isPhone()) openApp(app);
  });
  el.addEventListener("dblclick", () => openApp(app));
  el.addEventListener("keydown", (e) => e.key === "Enter" && openApp(app));
  return el;
}

function stopDesktop() {
  for (const id of [...windows.keys()]) closeWindow(id, true);
  document.removeEventListener("pointerdown", closeStartOutside);
  document.removeEventListener("keydown", onKey);
  clearInterval(clockTimer);
  im?.close();
  im = null;
  startMenu = null;
  desktop = null;
}

function signedOut() {
  showLogin("ended");
}

// ---------------------------------------------------------------- windows

function openApp(id, spec = APPS[id]) {
  const existing = windows.get(id);
  if (existing) {
    existing.minimized = false;
    existing.el.hidden = false;
    focusWindow(id);
    return;
  }
  if (!spec) return id === "im" ? im?.openList() : undefined;
  if (spec.focus !== false) sound.open();
  const app = spec.create();
  // The size this app was last resized to, if any.
  const saved = JSON.parse(localStorage.getItem(`pwtv.size.${id.split(":")[0]}`) ?? "null");
  const [w, ht] = Array.isArray(saved) ? saved : spec.size;
  const area = desktop.getBoundingClientRect();
  const width = Math.min(w, area.width - 20);
  const height = Math.min(ht, area.height - 20);
  const offset = windows.size * 26;

  const titlebar = h("div", { class: "titlebar", ondblclick: () => toggleMaximize(id) },
    spec.icon(),
    h("span", { class: "title" }, spec.title),
    h("button", { class: "tb-btn", type: "button", "aria-label": "Minimize", onclick: () => minimize(id) }, svg("min")),
    h("button", { class: "tb-btn", type: "button", "aria-label": "Maximize", onclick: () => toggleMaximize(id) }, svg("max")),
    h("button", { class: "tb-btn close", type: "button", "aria-label": "Close", onclick: () => closeWindow(id) }, svg("close")),
  );
  const el = h("section", { class: "window opening", role: "dialog", "aria-label": spec.title, onpointerdown: () => focusWindow(id) },
    titlebar,
    h("div", { class: `window-body${spec.pad === false ? "" : " pad"}` }, app.el),
  );
  el.style.width = `${width}px`;
  el.style.height = `${height}px`;
  el.style.left = `${Math.max(0, (area.width - width) / 2 + offset - 40)}px`;
  el.style.top = `${Math.max(0, (area.height - height) / 2 + offset - 30)}px`;
  el.addEventListener("animationend", () => el.classList.remove("opening"), { once: true });
  draggable(el, titlebar, id);
  resizable(el, id);

  const task = h("button", { class: "task", type: "button", onclick: () => taskClick(id) }, spec.icon(), h("span", {}, spec.title));
  tasks.append(task);
  windowsLayer.append(el);
  windows.set(id, { el, task, app, minimized: false });
  if (isPhone()) el.classList.add("maximized");
  if (spec.focus === false) {
    // Opened by an incoming message: shown behind the current window, and flashing.
    el.style.zIndex = String(zTop - 1);
    el.classList.add("inactive");
    task.classList.add("flash");
  } else {
    focusWindow(id);
  }
}

function svg(kind) {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "#fff");
  p.setAttribute("stroke-width", "2");
  p.setAttribute("d", kind === "min" ? "M2 10 H8" : kind === "max" ? "M1.5 2.5 H10.5 V10 H1.5 Z M1.5 3.5 H10.5" : "M2 2 L10 10 M10 2 L2 10");
  s.append(p);
  return s;
}

function focusWindow(id) {
  for (const [other, w] of windows) {
    const on = other === id;
    w.el.classList.toggle("inactive", !on);
    w.task.classList.toggle("active", on && !w.minimized);
  }
  const w = windows.get(id);
  if (!w) return;
  w.el.style.zIndex = String(++zTop);
  w.task.classList.remove("flash");
  w.app.onFocus?.();
}

function taskClick(id) {
  const w = windows.get(id);
  sound.click();
  if (w.minimized) {
    w.minimized = false;
    w.el.hidden = false;
    focusWindow(id);
  } else if (w.task.classList.contains("active")) {
    minimize(id);
  } else {
    focusWindow(id);
  }
}

function minimize(id) {
  const w = windows.get(id);
  sound.minimize();
  w.minimized = true;
  w.el.hidden = true;
  w.task.classList.remove("active");
}

function toggleMaximize(id) {
  if (isPhone()) return;
  windows.get(id).el.classList.toggle("maximized");
}

function closeWindow(id, quiet = false) {
  const w = windows.get(id);
  if (!w) return;
  if (!quiet) sound.close();
  w.app.close();
  w.el.remove();
  w.task.remove();
  windows.delete(id);
  const next = [...windows.keys()].at(-1);
  if (next) focusWindow(next);
}

function draggable(el, handle, id) {
  handle.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || el.classList.contains("maximized") || e.button !== 0) return;
    focusWindow(id);
    const area = desktop.getBoundingClientRect();
    const startX = e.clientX - el.offsetLeft;
    const startY = e.clientY - el.offsetTop;
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      // Keep the title bar reachable.
      el.style.left = `${Math.min(area.width - 60, Math.max(60 - el.offsetWidth, ev.clientX - startX))}px`;
      el.style.top = `${Math.min(area.height - 30, Math.max(0, ev.clientY - startY))}px`;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
}

/** Edges and corners that resize the window, like XP. */
const MIN_W = 280;
const MIN_H = 160;
function resizable(el, id) {
  for (const edge of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
    const grip = h("div", { class: `rz rz-${edge}`, "aria-hidden": "true" });
    grip.addEventListener("pointerdown", (e) => {
      if (el.classList.contains("maximized") || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      focusWindow(id);
      const area = desktop.getBoundingClientRect();
      const start = { x: e.clientX, y: e.clientY, left: el.offsetLeft, top: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
      grip.setPointerCapture(e.pointerId);
      el.classList.add("resizing");
      const move = (ev) => {
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (edge.includes("e")) el.style.width = `${Math.max(MIN_W, Math.min(area.width - start.left, start.w + dx))}px`;
        if (edge.includes("s")) el.style.height = `${Math.max(MIN_H, Math.min(area.height - start.top, start.h + dy))}px`;
        if (edge.includes("w")) {
          const width = Math.max(MIN_W, Math.min(start.w + start.left, start.w - dx));
          el.style.width = `${width}px`;
          el.style.left = `${start.left + start.w - width}px`;
        }
        if (edge.includes("n")) {
          const height = Math.max(MIN_H, Math.min(start.h + start.top, start.h - dy));
          el.style.height = `${height}px`;
          el.style.top = `${start.top + start.h - height}px`;
        }
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        el.classList.remove("resizing");
        localStorage.setItem(`pwtv.size.${id.split(":")[0]}`, JSON.stringify([el.offsetWidth, el.offsetHeight]));
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
    });
    el.append(grip);
  }
}

// ---------------------------------------------------------------- Start menu

function toggleStart() {
  if (startMenu) return closeStart();
  sound.click();
  const item = (img, title, sub, run, check) =>
    h("button", { class: "menu-item", type: "button", role: "menuitem", onclick: () => { closeStart(); run(); } },
      img,
      h("span", {}, h("b", {}, title), sub ? h("small", {}, sub) : null),
      check === undefined ? null : h("span", { class: "check", "aria-label": check ? "on" : "off" }, check ? "✓" : ""));
  const icon = (src) => h("img", { src, alt: "" });
  startMenu = h("div", { class: "start-menu", role: "menu", onpointerdown: (e) => e.stopPropagation() },
    h("div", { class: "menu-head" },
      h("img", { src: me.avatar ?? "/img/user.svg", alt: "", referrerpolicy: "no-referrer" }), me.name),
    h("div", { class: "menu-cols" },
      h("div", { class: "menu-col" },
        item(logo(), "PolfwackTV", "Watch the stream", () => openApp("tv")),
        item(icon("/img/im.svg"), "Instant Messenger", "Chat with other viewers", () => openApp("im")),
        item(icon("/img/dummies-book.svg"), "Casino for Dummies", "Every casino command", () => openApp("wiki")),
        item(icon("/img/help.svg"), "Help and Commands", "Every bot command", () => openApp("help")),
        item(icon("/img/casino.svg"), "Polfwack Casino", "Plinkko and more, with play chips", () => openApp("casino")),
        me.admin ? item(icon("/img/control-panel.svg"), "Control Panel", "Admins: playlists, reports, logs", () => openApp("admin")) : null,
      ),
      h("div", { class: "menu-col right" },
        item(icon("/img/tree.svg"), "Christmas theme", null, () => setXmas(!prefs.xmas), prefs.xmas),
        item(icon("/img/snow.svg"), "Snow", reducedMotion() ? "Off: your system asks for less motion" : null, () => !reducedMotion() && setSnow(!prefs.snow), prefs.snow),
        item(icon(sound.soundOn() ? "/img/speaker.svg" : "/img/speaker-off.svg"), "Sounds", null, () => { sound.setSound(!sound.soundOn()); refreshTray(); }, sound.soundOn()),
        h("div", { class: "menu-sep" }),
        item(icon("/img/info.svg"), "About PolfOS 2000", null, () => openApp("about")),
      ),
    ),
    h("div", { class: "menu-foot" },
      h("button", { type: "button", onclick: logOff }, h("span", { class: "power", "aria-hidden": "true" }, "⏻"), "Log Off"),
    ),
  );
  document.querySelector(".start").classList.add("on");
  document.body.append(startMenu);
  startMenu.querySelector(".menu-item").focus();
}

function closeStart() {
  startMenu?.remove();
  startMenu = null;
  document.querySelector(".start")?.classList.remove("on");
}

function closeStartOutside(e) {
  if (startMenu && !e.target.closest(".start")) closeStart();
}

function onKey(e) {
  if (e.key === "Escape") closeStart();
}

async function logOff() {
  sound.logoff();
  try {
    await api("/api/logout", {});
  } catch {
    // the session is gone either way
  }
  showLogin();
}

// ---------------------------------------------------------------- balloon tips

function balloon(title, text) {
  const el = h("div", { class: "balloon", role: "status" },
    h("button", { class: "x", type: "button", "aria-label": "Close", onclick: () => el.remove() }, "×"),
    h("b", {}, title), text);
  document.body.append(el);
  sound.notify();
  setTimeout(() => el.remove(), 9_000);
}

// ---------------------------------------------------------------- start up

async function boot() {
  const params = new URLSearchParams(location.search);
  const login = params.get("login");
  if (login) history.replaceState(null, "", "/");
  // Discord needs its consent screen once more (prompt=none can't skip it this time).
  if (login === "consent") {
    location.href = "/auth/login?prompt=consent";
    return;
  }
  applyTheme();
  try {
    const user = await api("/api/me");
    remember(user);
    showWelcome(user);
  } catch (error) {
    showLogin(error instanceof ApiError && error.status === 401 ? login : "unavailable");
  }
}

void boot();

// ---------------------------------------------------------------- volume, like the Windows tray

let volumePop = null;

function closeVolume(e) {
  if (volumePop && !volumePop.contains(e?.target)) {
    volumePop.remove();
    volumePop = null;
    document.removeEventListener("pointerdown", closeVolume);
  }
}

/** The speaker in the tray: one master slider and Mute, and a link to the mixer. */
function toggleVolume() {
  if (volumePop) return closeVolume();
  sound.click();
  const slider = h("input", { type: "range", min: 0, max: 1, step: 0.05, value: sound.level("master"), "aria-label": "Master volume" });
  slider.addEventListener("input", () => sound.setLevel("master", slider.value));
  const muted = h("input", { type: "checkbox", checked: !sound.soundOn() });
  muted.addEventListener("change", () => {
    sound.setSound(!muted.checked);
    refreshTray();
  });
  volumePop = h("div", { class: "vol-pop", role: "dialog", "aria-label": "Volume" },
    h("b", {}, "Volume"), h("div", {}, slider), h("label", {}, muted, " Mute"), h("br"),
    h("button", { class: "link-btn", type: "button", onclick: () => { closeVolume(); openApp("mixer"); } }, "Mixer…"));
  document.body.append(volumePop);
  setTimeout(() => document.addEventListener("pointerdown", closeVolume), 0);
}

function createMixer() {
  const names = { master: "Master", system: "System sounds", casino: "Casino", tv: "PolfwackTV" };
  const el = h("div", { class: "mixer" }, sound.CHANNELS.map((c) => {
    const slider = h("input", { type: "range", min: 0, max: 1, step: 0.05, value: sound.level(c), "aria-label": `${names[c]} volume` });
    slider.addEventListener("input", () => {
      sound.setLevel(c, slider.value);
      if (c === "casino") sound.peg(4);
      else if (c !== "tv") sound.click();
    });
    return h("div", {}, h("span", {}, names[c]), slider);
  }));
  return { el, close() {} };
}
