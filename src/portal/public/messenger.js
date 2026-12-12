// PolfIM, the PolfOS instant messenger: a buddy list of everyone with access to
// PolfwackTV, and a message window per conversation. Messages arrive live over an
// event stream from /api/im/events. Everything shown is text, never HTML.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const AWAY_MAX = 200;
const MESSAGE_MAX = 1000;

/**
 * Starts the messenger for the logged-in viewer. `os` is the desktop:
 * { open(id, spec), get(id), focused(id), flash(id), balloon(title, text), isPhone(), signedOut() }.
 */
export function startMessenger(os, me) {
  let buddies = new Map(); // id -> buddy
  let unread = new Map(); // id -> count
  let first = true;
  let closed = false;
  const chats = new Map(); // id -> chat window controller
  const listeners = new Set();
  let list = null; // buddy list controller, while its window is open

  const changed = () => {
    list?.render();
    for (const fn of listeners) fn(totalUnread());
    for (const chat of chats.values()) chat.status();
  };
  const totalUnread = () => [...unread.values()].reduce((a, b) => a + b, 0);

  async function refresh() {
    let data;
    try {
      data = await api("/api/im/buddies");
    } catch (error) {
      if (error.status === 401) os.signedOut();
      return;
    }
    const next = new Map(data.buddies.filter((b) => b.id !== me.id).map((b) => [b.id, b]));
    if (!first) {
      const cameOn = [...next.values()].some((b) => b.online && !buddies.get(b.id)?.online);
      const wentOff = [...buddies.values()].some((b) => b.online && !next.get(b.id)?.online);
      if (cameOn) sound.doorOpen();
      else if (wentOff) sound.doorClose();
    }
    buddies = next;
    unread = new Map(data.unread.map((u) => [u.from, u.count]));
    if (first && totalUnread() > 0) {
      os.balloon("PolfIM", `You have ${totalUnread()} unread message${totalUnread() === 1 ? "" : "s"}. Open Instant Messenger to read.`);
    }
    first = false;
    changed();
  }

  // ---- live events ----

  const events = new EventSource("/api/im/events");
  events.addEventListener("buddies", () => void refresh());
  // The lobby chat room shares this stream; the TV window listens for it.
  events.addEventListener("lobby", (e) => window.dispatchEvent(new CustomEvent("pwtv:lobby", { detail: JSON.parse(e.data) })));
  events.addEventListener("read", (e) => {
    unread.delete(JSON.parse(e.data).from);
    changed();
  });
  events.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    const other = m.from === me.id ? m.to : m.from;
    const chat = chats.get(other);
    chat?.add(m);
    if (m.from === me.id) return; // sent from another tab
    if (chat && os.focused(`im:${other}`)) {
      void markRead(other);
    } else {
      unread.set(other, (unread.get(other) ?? 0) + 1);
      const name = buddies.get(other)?.name ?? "Someone";
      if (os.isPhone() || chat) {
        if (chat) os.flash(`im:${other}`);
        else os.balloon(`Message from ${name}`, m.body.length > 80 ? `${m.body.slice(0, 80)}…` : m.body);
      } else {
        openChat(other, { focus: false });
      }
      changed();
    }
    sound.imReceive();
  });
  events.addEventListener("error", () => {
    // The browser reconnects by itself. Find out whether the session ended.
    if (!closed) void refresh();
  });
  void refresh();

  async function markRead(id) {
    if (!unread.has(id)) return;
    unread.delete(id);
    changed();
    await api("/api/im/read", { from: id }).catch(() => {});
  }

  // ---- windows ----

  function openList() {
    os.open("im", {
      title: "Buddy List",
      icon: () => h("img", { src: "/img/im.svg", alt: "" }),
      size: [250, 520],
      pad: false,
      create: () => {
        list = buddyList();
        return { el: list.el, close: () => (list = null) };
      },
    });
  }

  function openChat(id, { focus = true } = {}) {
    const existing = os.get(`im:${id}`);
    if (existing) {
      if (focus) os.open(`im:${id}`);
      return;
    }
    const buddy = buddies.get(id);
    if (!buddy) return;
    os.open(`im:${id}`, {
      title: `${buddy.name} - Instant Message`,
      icon: () => h("img", { src: "/img/im.svg", alt: "" }),
      size: [420, 380],
      pad: false,
      focus,
      create: () => {
        const chat = chatWindow(id);
        chats.set(id, chat);
        return { el: chat.el, onFocus: () => void markRead(id), close: () => chats.delete(id) };
      },
    });
    if (focus) void markRead(id);
  }

  // ---- the buddy list ----

  function buddyList() {
    const collapsed = new Set(JSON.parse(localStorage.getItem("pwtv.im.collapsed") ?? "[]"));
    const tree = h("div", { class: "im-tree", role: "tree", "aria-label": "Buddies" });
    const statusSelect = h("select", { class: "im-status-select", "aria-label": "My status", onchange: () => void choose(statusSelect.value) },
      h("option", { value: "available" }, "Available"),
      h("option", { value: "away" }, "Away…"),
      h("option", { value: "invisible" }, "Invisible"));
    const statusDot = h("span", { class: "im-dot", "aria-hidden": "true" });
    const statusButton = h("div", { class: "im-status" }, statusDot, statusSelect);
    const awayBox = h("div", { class: "im-away-form", hidden: true });
    let selected = null;
    // My own away message. I'm not in `buddies`, so it's kept here.
    let mine = null;
    // Invisible: I look offline to everyone, and I'm left out of the audience names.
    let invisible = false;

    async function choose(value) {
      sound.click();
      if (value === "away") return void toggleAway(true);
      try {
        if (mine) await setAway(null);
        invisible = (await api("/api/im/invisible", { invisible: value === "invisible" })).invisible;
      } catch (error) {
        os.balloon("PolfIM", error.message);
      }
      render();
    }

    function toggleAway(fromMenu) {
      if (fromMenu !== true) sound.click();
      if (mine) return void setAway(null);
      const text = h("textarea", { rows: 3, maxlength: AWAY_MAX, "aria-label": "Away message" });
      text.value = localStorage.getItem("pwtv.im.away") ?? "I'm away from my computer right now.";
      fill(awayBox,
        h("label", {}, "Away message, sent to people who message you:"),
        text,
        h("div", { class: "im-row" },
          h("button", { class: "btn", type: "button", onclick: () => { awayBox.hidden = true; render(); } }, "Cancel"),
          h("button", { class: "btn primary", type: "button", onclick: () => {
            localStorage.setItem("pwtv.im.away", text.value);
            void setAway(text.value);
          } }, "I'm Away"),
        ),
      );
      awayBox.hidden = false;
      text.focus();
      text.select();
    }

    async function setAway(message) {
      try {
        const r = await api("/api/im/away", { message });
        mine = r.away;
        if (mine && invisible) invisible = (await api("/api/im/invisible", { invisible: false })).invisible;
        awayBox.hidden = true;
        render();
      } catch (error) {
        os.balloon("PolfIM", error.message);
      }
    }

    function group(key, label, people, countText) {
      const open = !collapsed.has(key);
      const head = h("button", { class: "im-group", type: "button", "aria-expanded": String(open), onclick: () => {
        if (collapsed.has(key)) collapsed.delete(key);
        else collapsed.add(key);
        localStorage.setItem("pwtv.im.collapsed", JSON.stringify([...collapsed]));
        render();
      } }, h("span", { class: "im-arrow", "aria-hidden": "true" }, open ? "▼" : "►"), `${label} (${countText})`);
      return [head, open ? people.map(row) : null];
    }

    function row(b) {
      const count = unread.get(b.id) ?? 0;
      const el = h("button", {
        class: `im-buddy${b.online ? "" : " offline"}${b.away ? " away" : ""}${selected === b.id ? " selected" : ""}${count ? " unread" : ""}`,
        type: "button",
        role: "treeitem",
        title: b.away ? `Away: ${b.away}` : b.online ? (b.watching ? "Watching PolfwackTV" : "Online") : "Offline",
        onclick: () => {
          selected = b.id;
          render();
          if (os.isPhone()) openChat(b.id);
        },
        ondblclick: () => openChat(b.id),
        onkeydown: (e) => e.key === "Enter" && openChat(b.id),
      },
        h("img", { class: "im-face", src: b.avatar ?? "/img/user.svg", alt: "", referrerpolicy: "no-referrer" }),
        h("span", { class: "im-name" }, b.name),
        b.away ? h("img", { class: "im-badge", src: "/img/away.svg", alt: "away" }) : null,
        b.watching ? h("img", { class: "im-badge", src: "/img/tv-small.svg", alt: "watching" }) : null,
        count ? h("span", { class: "im-count" }, String(count)) : null,
      );
      el.querySelector(".im-face").addEventListener("error", (e) => (e.target.src = "/img/user.svg"), { once: true });
      return el;
    }

    function render() {
      const all = [...buddies.values()];
      const watching = all.filter((b) => b.online && b.watching);
      const online = all.filter((b) => b.online && !b.watching);
      const offline = all.filter((b) => !b.online);
      const here = watching.length + online.length;
      fill(tree,
        group("watching", "Watching TV", watching, `${watching.length}`),
        group("online", "Buddies", online, `${here}/${all.length}`),
        group("offline", "Offline", offline, `${offline.length}`),
        all.length === 0 ? h("p", { class: "im-empty" }, "No one else has logged on to PolfwackTV yet.") : null,
      );
      statusSelect.value = mine ? "away" : invisible ? "invisible" : "available";
      statusDot.className = `im-dot${mine ? " away" : invisible ? " invisible" : ""}`;
      statusButton.title = mine ? `Away: ${mine}` : invisible ? "Invisible: you look offline, and aren't listed in the audience" : "Available";
    }

    // Find out whether I'm already away, from another tab or an earlier visit.
    api("/api/im/buddies")
      .then((d) => {
        const self = d.buddies.find((b) => b.id === me.id);
        mine = self?.away ?? null;
        invisible = self?.invisible ?? false;
        render();
      })
      .catch(() => {});

    const el = h("div", { class: "im-list" },
      h("div", { class: "im-banner" },
        h("img", { src: "/img/im.svg", alt: "" }),
        h("div", {}, h("div", { class: "im-brand" }, "PolfIM"), h("div", { class: "im-me" }, me.name)),
      ),
      statusButton,
      awayBox,
      tree,
      h("div", { class: "im-tools" },
        h("button", { class: "im-tool", type: "button", onclick: () => selected && openChat(selected), title: "Send an instant message" },
          h("img", { src: "/img/im-send.svg", alt: "" }), "IM"),
        h("button", { class: "im-tool", type: "button", onclick: toggleAway, title: "Set an away message" },
          h("img", { src: "/img/away.svg", alt: "" }), "Away"),
      ),
    );
    render();
    return { el, render };
  }

  // ---- a conversation ----

  function chatWindow(id) {
    const log = h("div", { class: "im-log", role: "log", "aria-live": "polite", tabindex: 0 });
    const statusLine = h("div", { class: "im-to" });
    const input = h("textarea", { class: "im-input", rows: 3, maxlength: MESSAGE_MAX, "aria-label": "Message" });
    const sendButton = h("button", { class: "btn primary", type: "button", onclick: send }, "Send");
    const older = h("button", { class: "im-older", type: "button", hidden: true, onclick: loadOlder }, "Show earlier messages");
    let oldest = null;
    const seen = new Set();

    const nameOf = (userId) => (userId === me.id ? me.name : buddies.get(userId)?.name ?? "Buddy");
    const time = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

    function line(m) {
      return h("div", { class: "im-line" },
        h("b", { class: m.from === me.id ? "im-mine" : "im-theirs" }, nameOf(m.from)),
        h("span", { class: "im-time" }, ` (${time(m.sentAt)})`),
        ": ",
        h("span", { class: "im-text" }, m.body),
      );
    }

    function add(m) {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
      log.append(line(m));
      if (atBottom) log.scrollTop = log.scrollHeight;
    }

    function notice(text, cls = "") {
      log.append(h("div", { class: `im-notice ${cls}` }, text));
      log.scrollTop = log.scrollHeight;
    }

    async function load(before) {
      const q = `/api/im/conversation?with=${id}${before ? `&before=${before}` : ""}`;
      const messages = await api(q);
      older.hidden = messages.length < 50;
      if (messages.length) oldest = messages[0].id;
      return messages;
    }

    async function loadOlder() {
      const messages = await load(oldest).catch(() => []);
      const height = log.scrollHeight;
      const fresh = messages.filter((m) => !seen.has(m.id));
      for (const m of fresh) seen.add(m.id);
      older.after(...fresh.map(line));
      log.scrollTop = log.scrollHeight - height;
    }

    async function send() {
      const body = input.value.trim();
      if (!body) return;
      sendButton.disabled = true;
      try {
        const r = await api("/api/im/send", { to: id, body });
        input.value = "";
        add(r.message);
        sound.imSend();
        if (r.away) notice(`Auto response from ${nameOf(id)}: ${r.away}`, "auto");
        else if (!buddies.get(id)?.online) notice(`${nameOf(id)} is offline. They'll see this when they next log on.`);
      } catch (error) {
        if (error.status === 401) return os.signedOut();
        notice(error.message, "error");
        sound.error();
      } finally {
        sendButton.disabled = false;
        input.focus();
      }
    }

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void send();
      }
    });

    function status() {
      const b = buddies.get(id);
      statusLine.textContent = !b
        ? "No longer on PolfwackTV."
        : b.away ? `Away: ${b.away}`
        : !b.online ? "Offline. Messages wait for them."
        : b.watching ? "Online, watching PolfwackTV."
        : "Online.";
      statusLine.className = `im-to${b?.away ? " away" : !b?.online ? " offline" : ""}`;
    }

    load()
      .then((messages) => {
        log.append(older);
        messages.forEach(add);
        log.scrollTop = log.scrollHeight;
      })
      .catch(() => notice("Couldn't load earlier messages.", "error"));
    status();
    setTimeout(() => input.focus(), 50);

    const el = h("div", { class: "im-chat" },
      h("div", { class: "im-head" }, h("b", {}, `To: ${nameOf(id)}`), statusLine),
      log,
      h("div", { class: "im-compose" },
        input,
        h("div", { class: "im-row" }, h("small", { class: "muted" }, "Enter sends · Shift+Enter for a new line"), sendButton),
      ),
    );
    return { el, add, status };
  }

  return {
    openList,
    openChat,
    unread: totalUnread,
    onUnread(fn) {
      listeners.add(fn);
    },
    close() {
      closed = true;
      events.close();
      listeners.clear();
    },
  };
}
