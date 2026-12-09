// The Help window and the About box.

import { api, duration, fill, h } from "./lib.js";

const GROUPS = [
  ["everyone", "Everyone", "Anyone in the server can use these, in any channel."],
  ["watchers", "While watching", "For people watching: on PolfwackTV, in the voice channel, or from the bot's control channel."],
  ["dj", "DJs", "Members with the DJ role, and server managers."],
  ["manage", "Server managers", "Members with Manage Server."],
];

export function createHelp() {
  const article = h("article", { tabindex: 0 });
  const buttons = [];
  let commands = [];

  const pages = {
    start: () => [
      h("h2", {}, "Welcome to PolfwackTV"),
      h("p", {}, "Double-click PolfwackTV on the desktop to watch. The stream runs around the clock, and everyone sees the same thing at the same time."),
      h("p", {}, "What plays is controlled from Discord with the bot's slash commands. Type / in the server and pick a command from the list. The other pages here list them all."),
      h("h2", {}, "Voting to skip"),
      h("p", {}, "Press Vote to skip in PolfwackTV, or use /vote-skip in Discord. A video is skipped once half the audience votes for it. The audience is everyone watching here, everyone in the voice channel, and anyone who voted from the bot's control channel."),
      h("p", {}, "Your vote counts once, whichever way you cast it."),
      h("h2", {}, "Watch time"),
      h("p", {}, "PolfOS counts how long you've watched here, shown under In the audience."),
    ],
  };
  for (const [who, title, intro] of GROUPS) {
    pages[who] = () => [
      h("h2", {}, title),
      h("p", { class: "muted" }, intro),
      commands.filter((c) => c.who === who).map((c) =>
        h("div", { class: "cmd" },
          h("code", {}, c.name),
          " ",
          c.description,
          c.options.length > 0
            ? h("div", { class: "opts" }, c.options.map((o) => h("div", {}, `${o.name}${o.required ? "" : " (optional)"}: ${o.description}`)))
            : null,
        )),
    ];
  }

  function show(page) {
    for (const b of buttons) b.classList.toggle("on", b.dataset.page === page);
    fill(article, pages[page]());
    article.scrollTop = 0;
  }

  const nav = h("nav", {},
    [["start", "Getting started"], ...GROUPS.map(([who, title]) => [who, title])].map(([page, label]) => {
      const b = h("button", { type: "button", dataset: { page }, onclick: () => show(page) }, label);
      buttons.push(b);
      return b;
    }),
  );

  show("start");
  api("/api/help")
    .then((list) => {
      commands = list;
      const on = buttons.find((b) => b.classList.contains("on"))?.dataset.page ?? "start";
      show(on);
    })
    .catch(() => {});

  return { el: h("div", { class: "help" }, nav, article), close() {} };
}

export function createAbout({ me }) {
  const watched = h("span", {}, "…");
  api("/api/me").then((m) => (watched.textContent = duration(m.watchedSeconds))).catch(() => {});
  return {
    el: h("div", { class: "about" },
      h("img", { src: "/img/polfos.svg", alt: "" }),
      h("div", {},
        h("h2", {}, "PolfOS 2000"),
        h("p", {}, "Version 2000.12 · Home Theater Edition"),
        h("p", {}, "Featuring PolfwackTV, the channel that never sleeps."),
        h("p", {}, "Logged on as ", h("b", {}, me.name), ". Watched here: ", watched, "."),
        h("p", { class: "muted" }, "Sign-in by Discord. PolfOS never sees your password."),
      ),
    ),
    close() {},
  };
}
