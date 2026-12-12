// Polfwack Casino: the lobby, Plinkko, and the Provably Fair and Bet History windows.
// The look follows the owner's UI kit. Every drop is decided on the server from the
// player's seeds; this page only animates it, and can check it with the revealed seed.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const RISKS = [["low", "Low"], ["medium", "Medium"], ["high", "High"]];
const GAMES = [
  { id: "plinkko", name: "Plinkko", text: "Drop the chip, watch it bounce. Up to 310×!", art: plinkkoArt, bg: "var(--navy)", badge: "new" },
  { name: "Blackjack", text: "Beat the dealer to 21. Blackjack pays 3:2.", art: () => cardsArt(), bg: "var(--felt)" },
  { name: "Hi-Lo", text: "Higher or lower? Build a streak, cash out anytime.", art: () => hiloArt(), bg: "var(--felt)" },
  { name: "Polfwack Slots", text: "3 reels, 5 lines.", art: () => slotsArt(), bg: "var(--navy)" },
  { name: "Roulette", text: "Single-zero European wheel.", art: () => h("div", { class: "wheel-art" }), bg: "var(--felt)" },
  { name: "Video Poker", text: "Jacks or Better. Hold, draw, win.", art: () => h("b", { style: "color:var(--gold);font:bold 13px Verdana" }, "ROYAL FLUSH"), bg: "var(--felt)" },
  { name: "Crash", text: "The multiplier climbs. Cash out before it crashes!", art: () => crashArt(), bg: "var(--navy)" },
  { name: "Keno", text: "Pick up to 10 numbers. 20 balls drawn.", art: () => h("b", { style: "color:#fff;font:bold 20px Tahoma" }, "● ⑰ ● ㊷"), bg: "var(--navy)" },
];

const num = (n) => Number(n).toLocaleString();
/** Shown rounded on the board; the exact value is in the tooltip. */
export function shortMultiplier(bp) {
  const m = bp / BP;
  if (m >= 10) return `${Math.round(m)}x`;
  return `${Number(m.toFixed(1))}x`;
}
const exact = (bp) => `${(bp / BP).toFixed(4).replace(/\.?0+$/, "")}×`;
/** Edge slots red, through orange, to yellow in the middle, like the sample. */
function slotColour(index, count) {
  const t = Math.abs(index - (count - 1) / 2) / ((count - 1) / 2);
  return t > 0.8 ? "#ff2a2a" : t > 0.55 ? "#ff7a00" : t > 0.3 ? "#ffb000" : t > 0.1 ? "#ffd700" : "#fff27a";
}
const multColour = (bp) => (bp >= 10 * BP ? "#ff2a2a" : bp >= 2 * BP ? "#ff7a00" : bp >= BP ? "#ffd700" : "#fff27a");

/** Shared between the casino's windows. */
const shared = { lobby: null, plinkko: null, verify: null };
const refreshLobby = () => shared.lobby?.refresh();

function svgEl(tag, attrs) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function mini(title, ...children) {
  return h("div", { class: "mini" }, h("h4", {}, h("span", {}, title)), ...children);
}

// ================================================================ the lobby

/** `os.open(id)` opens another casino window; see app.js. */
export function createCasinoLobby({ os, onSignedOut }) {
  const view = h("div");
  const el = h("div", { class: "pc lobby" }, h("div", { class: "page" }, view));
  let data = null;
  let tab = "lobby";
  let closed = false;

  async function load(enter) {
    try {
      data = await api(enter ? "/api/casino/enter" : "/api/casino/lobby", enter ? {} : undefined);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      fill(view, h("div", { class: "balloon", style: "margin:20px" }, error.message));
      return;
    }
    if (!closed) render();
  }

  const go = (id) => {
    sound.click();
    os.open(id);
  };

  async function checkIn() {
    try {
      const r = await api("/api/casino/checkin", {});
      sound.coins();
      os.balloon("Daily check-in", `+${num(r.bonus)} chips and +${r.xp} XP. Day ${r.streak} in a row!`);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      os.balloon("Daily check-in", error.message);
      sound.error();
    }
    void load(false);
    shared.plinkko?.refresh();
  }

  function header() {
    const me = data.me;
    const face = h("img", { src: me.avatar ?? "/img/user.svg", alt: "", referrerpolicy: "no-referrer" });
    face.addEventListener("error", () => (face.src = "/img/user.svg"), { once: true });
    return [
      h("div", { class: "hdr" },
        h("div", { class: "pchip", "aria-hidden": "true" }, h("b", {}, "P")),
        h("div", {},
          h("div", { class: "logo" }, "POLFWACK"),
          h("div", { class: "logo2" }, "CASINO ", h("span", { style: "letter-spacing:0;font-size:18px" }, "♠", h("span", { style: "color:#f33" }, "♥♦"), "♣")),
          h("div", { class: "tag" }, "Est. 2003 · The hottest virtual casino on the Information Superhighway!")),
        h("div", { class: "member" }, face,
          h("div", {},
            h("div", { class: "name" }, me.name, me.nitro ? h("span", { class: "vip", title: "VIP: Discord Nitro" }, "★") : null),
            h("div", { class: "chips" }, `${num(me.balance)} chips`),
            h("div", { style: "font-size:11px;color:#dfe" }, `${me.vip.level} member${me.booster ? " · Server Booster" : ""}`))),
      ),
      h("div", { class: "nav", role: "tablist" },
        [["lobby", "Lobby"], ["games", "Games"], ["leaderboard", "Leaderboard"], ["bets", "My Bets"], ["fair", "Provably Fair"], ["help", "Help"]].map(([id, label]) =>
          h("button", { type: "button", class: tab === id ? "on" : "", onclick: () => {
            if (id === "bets") return go("casino-history");
            if (id === "fair") return go("casino-fair");
            sound.click();
            tab = id;
            render();
            if (id === "games") view.querySelector(".tiles")?.scrollIntoView({ behavior: "smooth" });
          } }, label))),
      h("div", { class: "ticker", "aria-hidden": "true" }, h("span", {},
        `★ WELCOME TO POLFWACK CASINO, ${me.name.toUpperCase()} ★ NEW GAME: PLINKKO — UP TO 310× ★ EVERY DROP IS PROVABLY FAIR ★ CHECK IN DAILY FOR FREE CHIPS ★ ${num(data.visits)} VISITS AND COUNTING ★`)),
    ];
  }

  function taskPane() {
    const me = data.me;
    const segs = me.vip.next ? Math.round((me.vip.xp / me.vip.next.xp) * 16) : 16;
    return h("div", { class: "tp" },
      h("div", { class: "tps" }, h("h5", {}, "Casino Tasks"), h("ul", {},
        h("li", {}, me.checkedInToday ? h("span", { style: "color:#555" }, "Checked in today ✔") : h("button", { class: "link", type: "button", onclick: checkIn }, "Daily check-in")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-history") }, "View my bet history")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-fair") }, "Verify a drop")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-fair") }, "Change my client seed")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("mixer") }, "Sound & volume")))),
      h("div", { class: "tps" }, h("h5", {}, "Other Places"), h("ul", {},
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("tv") }, "PolfwackTV")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("im") }, "PolfIM Messenger")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => { tab = "leaderboard"; render(); } }, "Leaderboard")))),
      h("div", { class: "tps" }, h("h5", {}, "Details"), h("div", { class: "d" },
        h("b", { style: "font-size:13px" }, me.name), me.nitro ? [" ", h("span", { class: "vip", title: "VIP: Discord Nitro" }, "★")] : null, h("br"),
        "Chips: ", h("b", { style: "color:var(--go)" }, num(me.balance)), h("br"),
        "VIP Level: ", h("b", { style: "color:#8a5a00" }, me.vip.level), h("br"),
        h("div", { class: "xpbar", title: `${num(me.vip.xp)} XP` }, Array.from({ length: Math.max(0, Math.min(16, segs)) }, () => h("i"))),
        me.vip.next ? `${num(me.vip.next.xp - me.vip.xp)} XP to ${me.vip.next.name}` : "Top level!", h("br"),
        `Check-in streak: ${me.streak} day${me.streak === 1 ? "" : "s"}`, h("br"),
        `Drops today: ${num(me.dropsToday)}`, h("br"),
        `Best today: ${me.bestTodayBp ? exact(me.bestTodayBp) : "—"}`)),
    );
  }

  function feature() {
    const top = data.topWins[0];
    return h("div", { class: "mini" },
      h("h4", {}, h("span", {}, "Top Drop Today!!!"), h("span", { class: "badge hot" }, "HOT!")),
      h("div", { class: "feature" },
        h("div", { class: "lbl" }, "BIGGEST PLINKKO WIN TODAY"),
        h("div", { class: "led" }, top ? num(top.payout) : "0"),
        h("button", { class: "go", type: "button", style: "height:40px;padding:0 24px;font-size:18px;justify-self:end", onclick: () => go("plinkko") }, "Play Plinkko Now! »"),
        h("div", { style: "grid-column:span 2" }, top ? `${top.name} hit ${exact(top.multiplierBp)} today. Your turn!` : "No big wins yet today. Be the first!")));
  }

  function room() {
    return h("div", { class: "mini", style: "margin-top:12px" },
      h("h4", {}, h("span", {}, "Game Room")),
      h("div", { class: "roombar" }, h("span", {}, "View: ", h("b", {}, "Large Icons")), h("span", {}, "Sort by: ", h("b", {}, "Most Popular"))),
      h("div", { class: "tiles" }, GAMES.map((g) => h("div", { class: `tile${g.id ? "" : " soon"}` },
        h("div", { class: "art", style: `background:${g.bg}` }, g.art(), g.badge ? h("span", { class: `badge ${g.badge}` }, "NEW!") : null),
        h("h6", {}, g.name), h("p", {}, g.text),
        h("button", { class: "go", type: "button", disabled: !g.id, onclick: () => g.id && go(g.id) }, g.id ? "Play Now!" : "Coming Soon")))),
      h("div", { class: "roomfoot" }, h("span", {}, `${GAMES.length} object(s)`), h("span", {}, "More games coming soon!")));
  }

  function side() {
    const digits = String(data.visits).padStart(7, "0").split("");
    return h("div", {},
      mini("Top Winners Today", winners(5)),
      h("div", { class: "mini", style: "margin-top:12px" }, h("h4", {}, h("span", {}, "Who's Online")),
        h("div", { style: "padding:8px;font-size:12px" }, h("span", { style: "color:var(--go)" }, "● "), h("b", {}, String(data.online.count)),
          ` player${data.online.count === 1 ? "" : "s"} in the casino`, h("br"),
          h("span", { style: "color:#444" }, data.online.names.join(", "), data.online.count > data.online.names.length ? ` and ${data.online.count - data.online.names.length} more…` : ""))),
      h("div", { class: "counter", style: "margin-top:12px" }, "You are visitor number", h("br"), digits.map((d) => h("span", {}, d)), h("br"), "since the casino opened"),
      h("div", { class: "b88" },
        h("div", { style: "background:#000;color:var(--gold);border-color:var(--gold);cursor:pointer", onclick: () => go("tv") }, "POLFWACKTV", h("br"), "NOW SHOWING »"),
        h("div", { style: "background:#fff;color:var(--navy);border-color:var(--field)" }, "BEST VIEWED", h("br"), "1024×768"),
        h("div", { style: "background:var(--felt);color:#fff;border-color:var(--gold)" }, "100% PLAY", h("br"), "MONEY"),
        h("div", { style: "background:var(--navy);color:#fff;border-color:var(--title-light);cursor:pointer", onclick: () => go("casino-fair") }, "PROVABLY", h("br"), "FAIR ✔")));
  }

  function winners(limit) {
    return data.topWins.length === 0
      ? h("p", { style: "padding:8px;margin:0" }, "No winners yet today.")
      : h("table", { class: "kit" }, h("tr", {}, h("th", {}, "Player"), h("th", {}, "Game"), h("th", { class: "n" }, "Won")),
        data.topWins.slice(0, limit).map((w) => h("tr", {}, h("td", {}, h("span", { style: "color:var(--link)" }, w.name)),
          h("td", {}, "Plinkko"), h("td", { class: "n won", title: exact(w.multiplierBp) }, num(w.payout)))));
  }

  function body() {
    if (tab === "leaderboard") {
      return mini("Leaderboard: biggest wins today", winners(20));
    }
    if (tab === "help") {
      return mini("Help", h("div", { class: "help" },
        h("h3", {}, "Chips"), "Chips are play money with no cash value. Everyone starts the season with the same amount. Check in once a day for free chips; Server Boosters get extra chips and double XP.",
        h("h3", {}, "Plinkko"), "Pick a bet, a risk level and 8 to 16 rows, then drop the ball. Each peg sends it left or right with even odds, and the slot it lands in pays that multiple of your bet. Edge slots pay most and are hit least. The house keeps about 1 % over many drops.",
        h("h3", {}, "Provably fair"), "Before you play you see a fingerprint (hash) of the casino's secret seed. You can set your own seed too. When you change seeds the old secret is revealed, and anyone can recompute every drop made with it in the Provably Fair window.",
        h("h3", {}, "VIP"), "XP comes from daily check-ins. Levels: Bronze, Silver at 1,000 XP, Gold at 3,000, Platinum at 7,500. A gold star marks Discord Nitro members."));
    }
    return [feature(), room()];
  }

  function render() {
    if (!data?.me) return;
    fill(view, header(),
      h("div", { class: "cols" }, taskPane(), h("div", {}, body(),
        h("div", { class: "uc" }, h("span", {}, "⚠ This site is ALWAYS under construction! New games added every month. ⚠"))), side()),
      h("div", { class: "foot" }, "© 2003–2026 Polfwack Casino. All chips are play money and have no cash value. For entertainment only."));
  }

  shared.lobby = { refresh: () => load(false) };
  const timer = setInterval(() => void load(false), 30_000);
  void load(true);
  return {
    el,
    close() {
      closed = true;
      clearInterval(timer);
      if (shared.lobby?.refresh) shared.lobby = null;
    },
  };
}

// ================================================================ Plinkko

export function createPlinkko({ os, onSignedOut }) {
  const svg = svgEl("svg", { viewBox: "0 0 740 440", preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": "Plinkko board" });
  const last = h("div", { class: "led" }, "LAST: —");
  const board = h("div", { class: "board" }, svg, last);
  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.plinkko.bet") ?? 100, "aria-label": "Bet amount" });
  const risk = h("select", { "aria-label": "Risk" }, RISKS.map(([v, l]) => h("option", { value: v }, l)));
  const rows = h("select", { "aria-label": "Rows" }, Array.from({ length: 9 }, (_, i) => h("option", { value: 8 + i }, String(8 + i))));
  risk.value = localStorage.getItem("pc.plinkko.risk") ?? "medium";
  rows.value = localStorage.getItem("pc.plinkko.rows") ?? "10";
  const dropButton = h("button", { class: "go", type: "button", style: "width:100%;height:48px;font-size:20px" }, "Drop Ball!");
  const autoOn = h("input", { type: "checkbox" });
  const autoCount = h("input", { type: "number", min: 1, max: 1000, value: 25, "aria-label": "Balls to drop" });
  const stopDown = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if down by" });
  const stopUp = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if up by" });
  const recent = h("div", { class: "recent" }, "Recent: ");
  const inPlay = h("div", {}, "Ready.");
  const balanceEl = h("b", {}, "…");
  const maxWin = h("div", {}, "Max win: —");
  const fairEl = h("div", {}, "Fair ✔");

  const el = h("div", { class: "pc plinkko" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
        h("div", { class: "row" }, "Bet amount:", h("div", { style: "display:flex;gap:4px" }, amount,
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, shownBalance)) }, "Max"))),
        h("div", { class: "row" }, "Risk:", risk),
        h("div", { class: "row" }, "Rows:", rows)),
      h("div", {}, dropButton,
        h("fieldset", { class: "kit auto", style: "margin-top:8px;padding:6px 8px" }, h("legend", {}, "Auto-drop"),
          h("label", {}, autoOn, " Drop ", autoCount, " balls"),
          h("label", {}, "Stop if down ", stopDown),
          h("label", {}, "Stop if up ", stopUp)),
        recent)),
    h("div", { class: "status" }, inPlay, h("div", {}, "Balance: ", balanceEl), maxWin, fairEl));

  let tables = null;
  let edgeBp = 100;
  let maxPayout = 0;
  let shownBalance = 0;
  let serverBalance = 0;
  let balls = 0;
  let nonce = 0;
  let closed = false;
  let auto = null; // { left, net, stopDown, stopUp }
  let autoTimer;
  const recentList = [];
  let geometry = null;

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.plinkko.bet", amount.value);
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  for (const [input, key] of [[risk, "risk"], [rows, "rows"]]) {
    input.addEventListener("change", () => {
      localStorage.setItem(`pc.plinkko.${key}`, input.value);
      drawBoard();
    });
  }

  function showBalance() {
    balanceEl.textContent = num(shownBalance);
    inPlay.textContent = balls ? `${balls} ball${balls === 1 ? "" : "s"} in play…` : auto ? `Auto-drop: ${auto.left} left` : "Ready.";
  }

  async function load() {
    try {
      const r = await api("/api/casino/plinkko");
      tables = r.tables;
      edgeBp = r.houseEdgeBp;
      maxPayout = r.maxPayout;
      serverBalance = r.balance;
      if (balls === 0) shownBalance = r.balance;
      nonce = r.seeds.nonce;
      fairEl.textContent = `Fair ✔ nonce ${nonce}`;
      fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
      drawBoard();
      showBalance();
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Plinkko", error.message);
    }
  }

  function table() {
    return tables?.[risk.value]?.[rows.value] ?? [];
  }

  function drawBoard() {
    const n = Number(rows.value);
    const t = table();
    const W = 740;
    const dx = Math.min(64, 700 / (n + 2));
    const top = 28;
    const dy = (440 - top - 70) / n;
    geometry = { n, dx, dy, top, cx: W / 2, slotY: top + n * dy + 12 };
    svg.replaceChildren();
    for (let r = 0; r < n; r++) {
      for (let i = 0; i < r + 3; i++) {
        svg.append(svgEl("circle", { cx: geometry.cx + (i - (r + 2) / 2) * dx, cy: top + r * dy, r: Math.max(3, dx / 11), fill: "#fff" }));
      }
    }
    t.forEach((bp, s) => {
      const x = geometry.cx + (s - n / 2) * dx;
      const g = svgEl("g", { class: "slot" });
      const title = svgEl("title", {});
      title.textContent = `${exact(bp)} · lands here ${(odds(n)[s] * 100).toFixed(s === 0 || s === n ? 4 : 2)} % of the time`;
      g.append(title,
        svgEl("rect", { x: x - dx / 2 + 2, y: geometry.slotY, width: dx - 4, height: 30, rx: 3, fill: slotColour(s, t.length), stroke: "#0003" }),
        Object.assign(svgEl("text", { x, y: geometry.slotY + 20, "text-anchor": "middle", "font-family": "Tahoma", "font-weight": "bold", "font-size": Math.min(14, dx / 3.6), fill: bp >= 10 * BP ? "#fff" : "#000" }), { textContent: shortMultiplier(bp) }));
      svg.append(g);
    });
    const best = Math.max(...t, 0);
    maxWin.textContent = `Max win: ${best ? shortMultiplier(best) : "—"}`;
    maxWin.title = maxPayout ? `Each drop pays at most ${num(maxPayout)} chips.` : "";
    if (maxPayout) maxWin.textContent += ` (cap ${num(maxPayout)})`;
  }

  /** The ball's route: above each peg it touches, then into its slot. */
  function animate(path, done) {
    const { n, dx, dy, top, cx, slotY } = geometry;
    const pts = [[cx, top - dy * 0.9]];
    let k = 0;
    for (let r = 0; r < n; r++) {
      pts.push([cx + (k - r / 2) * dx, top + r * dy - Math.max(6, dx / 6)]);
      k += path[r];
    }
    pts.push([cx + (k - n / 2) * dx, slotY + 12]);
    const ball = svgEl("circle", { r: Math.max(6, dx / 6), fill: "#ffd700", stroke: "#a07a00", "stroke-width": 2 });
    svg.append(ball);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const SEG = reduce ? 0 : 120;
    const start = performance.now();
    let lastSeg = -1;
    const frame = (t) => {
      if (closed) return;
      const p = SEG ? (t - start) / SEG : pts.length;
      const i = Math.min(pts.length - 2, Math.floor(p));
      const f = Math.min(1, p - i);
      const [x0, y0] = pts[i];
      const [x1, y1] = pts[i + 1];
      // A small hop off each peg, then gravity.
      const y = y0 + (y1 - y0) * f * f - Math.sin(f * Math.PI) * dy * 0.25 * (i > 0 ? 1 : 0);
      ball.setAttribute("cx", String(x0 + (x1 - x0) * f));
      ball.setAttribute("cy", String(y));
      if (i !== lastSeg && i > 0 && i <= n) sound.peg(i);
      lastSeg = i;
      if (p < pts.length - 1) requestAnimationFrame(frame);
      else {
        ball.remove();
        done();
      }
    };
    requestAnimationFrame(frame);
  }

  async function drop() {
    if (!tables) return;
    const bet = { amount: Math.floor(Number(amount.value)), rows: Number(rows.value), risk: risk.value, requestId: crypto.randomUUID() };
    if (!(bet.amount >= 1)) return os.balloon("Plinkko", "Bet at least 1 chip.");
    sound.unlock();
    let r;
    try {
      r = await api("/api/casino/plinkko/drop", bet);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      stopAuto(error.message);
      if (error.status !== 429) os.balloon("Plinkko", error.message);
      sound.error();
      return;
    }
    serverBalance = r.balance;
    shownBalance -= bet.amount;
    nonce = r.nonce + 1;
    fairEl.textContent = `Fair ✔ nonce ${nonce}`;
    balls++;
    showBalance();
    if (auto) auto.net += r.payout - bet.amount;
    animate(r.path, () => {
      balls--;
      shownBalance += r.payout;
      if (balls === 0) shownBalance = serverBalance;
      sound.land(r.multiplierBp / BP);
      const net = r.payout - bet.amount;
      last.textContent = `LAST: ${shortMultiplier(r.multiplierBp)} (${net >= 0 ? "+" : ""}${num(net)})`;
      last.title = exact(r.multiplierBp);
      recentList.unshift(r.multiplierBp);
      recentList.length = Math.min(recentList.length, 8);
      fill(recent, "Recent: ", recentList.map((bp) => h("span", { style: `background:${multColour(bp)}${bp >= 10 * BP ? ";color:#fff" : ""}`, title: exact(bp) }, shortMultiplier(bp) + (bp >= 10 * BP ? "!" : ""))));
      showBalance();
      if (r.multiplierBp >= 10 * BP) refreshLobby();
    });
  }

  // ---- auto-drop ----

  function stopAuto(why) {
    if (!auto) return;
    clearTimeout(autoTimer);
    const net = auto.net;
    auto = null;
    autoOn.checked = false;
    dropButton.textContent = "Drop Ball!";
    showBalance();
    if (why) os.balloon("Auto-drop stopped", `${why} Net: ${net >= 0 ? "+" : ""}${num(net)} chips.`);
  }

  function autoStep() {
    if (!auto || closed) return;
    if (auto.stopDown && -auto.net >= auto.stopDown) return stopAuto(`You reached your ${num(auto.stopDown)} loss limit.`);
    if (auto.stopUp && auto.net >= auto.stopUp) return stopAuto(`You reached your +${num(auto.stopUp)} win limit.`);
    if (auto.left <= 0) return stopAuto("All balls dropped.");
    auto.left--;
    void drop().then(() => {
      autoTimer = setTimeout(autoStep, 350);
    });
  }

  dropButton.addEventListener("click", () => {
    if (auto) return stopAuto("Stopped.");
    if (autoOn.checked) {
      auto = {
        left: Math.max(1, Math.min(1000, Math.floor(Number(autoCount.value) || 1))),
        net: 0,
        stopDown: Math.max(0, Number(stopDown.value) || 0),
        stopUp: Math.max(0, Number(stopUp.value) || 0),
      };
      dropButton.textContent = "Stop Auto";
      autoStep();
    } else void drop();
  });

  shared.plinkko = { refresh: load };
  void load();
  return {
    el,
    close() {
      closed = true;
      clearTimeout(autoTimer);
      shared.plinkko = null;
    },
  };
}

/** P(slot) for n rows: the binomial. */
function odds(n) {
  const out = [];
  let c = 1;
  for (let k = 0; k <= n; k++) {
    out.push(c / 2 ** n);
    c = (c * (n - k)) / (k + 1);
  }
  return out;
}

// ================================================================ fairness

/** The same maths as the server (src/casino/fair.ts), so anyone can check a drop. */
export async function verifyPath(serverSeed, clientSeed, nonce, rows) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const floats = [];
  for (let round = 0; floats.length < rows; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && floats.length < rows; i += 4) {
      floats.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
    }
  }
  return floats.map((f) => (f < 0.5 ? 0 : 1));
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Opens the fairness window ready to check one bet. */
export function verifyBet(os, bet) {
  shared.verify = bet;
  window.dispatchEvent(new CustomEvent("pc:verify"));
  os.open("casino-fair");
}

export function createFairness({ os, onSignedOut }) {
  const hash = h("div", { class: "mono" }, "…");
  const client = h("input", { type: "text", maxlength: 64, "aria-label": "Client seed", style: "width:100%" });
  const nonceEl = h("b", {}, "…");
  const revealed = h("div");
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    rows: h("select", { "aria-label": "Rows" }, Array.from({ length: 9 }, (_, i) => h("option", { value: 8 + i }, String(8 + i)))),
    risk: h("select", { "aria-label": "Risk" }, RISKS.map(([val, l]) => h("option", { value: val }, l))),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  let tables = null;

  const el = h("div", { class: "pc dialog" },
    h("p", { style: "margin:0 0 6px" }, "Every drop comes from these seeds. Change seeds to reveal the old server seed, then check any drop made with it."),
    h("div", { class: "row" }, "Server hash:", hash),
    h("div", { class: "row" }, "Client seed:", client),
    h("div", { class: "row" }, "Next nonce:", nonceEl),
    h("div", { style: "display:flex;gap:6px;justify-content:flex-end;margin-top:6px" },
      h("button", { class: "btn23", type: "button", onclick: rotate }, "Change Seeds")),
    revealed,
    h("fieldset", { class: "kit" }, h("legend", {}, "Verify a drop"),
      h("div", { class: "row" }, "Server seed:", v.server),
      h("div", { class: "row" }, "Client seed:", v.client),
      h("div", { class: "row" }, "Nonce:", v.nonce),
      h("div", { class: "row" }, "Rows / risk:", h("div", { style: "display:flex;gap:4px" }, v.rows, v.risk)),
      h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
      out));

  async function load() {
    try {
      const [s, p] = await Promise.all([api("/api/casino/seeds"), api("/api/casino/plinkko")]);
      hash.textContent = s.serverHash;
      client.value = s.clientSeed;
      nonceEl.textContent = String(s.nonce);
      tables = p;
    } catch (error) {
      if (error.status === 401) onSignedOut();
    }
  }

  async function rotate() {
    sound.click();
    try {
      const r = await api("/api/casino/seeds/rotate", { clientSeed: client.value.trim() || undefined });
      if (r.revealed) {
        const matches = (await sha256Hex(r.revealed.serverSeed)) === r.revealed.serverHash;
        fill(revealed, h("fieldset", { class: "kit" }, h("legend", {}, "Your old seeds, now revealed"),
          h("div", { class: "row" }, "Server seed:", h("div", { class: "mono" }, r.revealed.serverSeed)),
          h("div", { class: "row" }, "Its hash:", h("div", { class: "mono" }, r.revealed.serverHash)),
          h("div", { class: "row" }, "Client seed:", h("div", { class: "mono" }, r.revealed.clientSeed)),
          h("div", {}, matches ? "✔ The seed matches the hash you were shown." : "✖ The seed does not match its hash!", ` ${r.revealed.bets} drops were made with it.`)));
        v.server.value = r.revealed.serverSeed;
        v.client.value = r.revealed.clientSeed;
      }
      await load();
      shared.plinkko?.refresh();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      os.balloon("Provably Fair", error.message);
    }
  }

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    const rows = Number(v.rows.value);
    const path = await verifyPath(serverSeed, v.client.value.trim(), Number(v.nonce.value), rows);
    const slot = path.reduce((a, b) => a + b, 0);
    const table = tables?.tables?.[v.risk.value]?.[rows];
    // Compare with the casino's result only when checking the bet this window was opened for.
    const b = shared.verify;
    const same = b && v.client.value.trim() === b.clientSeed && Number(v.nonce.value) === b.nonce && rows === b.detail.rows;
    const hashOk = same && (await sha256Hex(serverSeed)) === b.serverHash;
    fill(out,
      h("div", {}, "Path: ", h("span", { class: "mono" }, path.map((d) => (d ? "R" : "L")).join(""))),
      h("div", {}, `Lands in slot ${slot + 1} of ${rows + 1}`, table ? `, which pays ${exact(table[slot])} at today's house edge.` : "."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that bet's hash.") : null,
      same ? h("div", {}, b.detail.slot === slot ? `✔ Same slot as the casino's result (${exact(b.multiplierBp)}).` : "✖ Different slot from the casino's result!") : null);
  }

  const prefill = () => {
    const b = shared.verify;
    if (!b) return;
    v.server.value = b.serverSeed ?? "";
    v.client.value = b.clientSeed;
    v.nonce.value = String(b.nonce);
    v.rows.value = String(b.detail.rows);
    v.risk.value = b.detail.risk;
    if (b.serverSeed) void verify();
    else out.textContent = "This bet's server seed is still secret. Change seeds above to reveal it, then verify.";
  };
  window.addEventListener("pc:verify", prefill);
  void load().then(prefill);
  return { el, close: () => window.removeEventListener("pc:verify", prefill) };
}

// ================================================================ bet history

export function createHistory({ os, onSignedOut }) {
  const body = h("tbody");
  const more = h("button", { class: "btn23", type: "button", onclick: () => void load(true) }, "Load more");
  const el = h("div", { class: "pc dialog" },
    h("table", { class: "kit" }, h("thead", {}, h("tr", {}, ["Time", "Bet", "Rows · Risk", "Pays", "Net", ""].map((t) => h("th", {}, t)))), body),
    h("div", { style: "display:flex;justify-content:space-between;margin-top:6px" }, h("button", { class: "btn23", type: "button", onclick: () => void load(false) }, "Refresh"), more));
  let oldest;

  async function load(append) {
    let bets;
    try {
      bets = await api(`/api/casino/bets${append && oldest ? `?before=${oldest}` : ""}`);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      return;
    }
    if (!append) body.replaceChildren();
    if (bets.length) oldest = bets.at(-1).id;
    more.disabled = bets.length < 50;
    for (const b of bets) {
      const net = b.payout - b.amount;
      body.append(h("tr", {},
        h("td", {}, new Date(b.at).toLocaleString()),
        h("td", { class: "n" }, num(b.amount)),
        h("td", {}, `${b.detail.rows} · ${b.detail.risk}`),
        h("td", { title: exact(b.multiplierBp) }, shortMultiplier(b.multiplierBp)),
        h("td", { class: `n ${net >= 0 ? "won" : "lost"}` }, `${net >= 0 ? "+" : "−"}${num(Math.abs(net))}`),
        h("td", {}, h("button", { class: "link", type: "button", onclick: () => verifyBet(os, b) }, "Verify"))));
    }
    if (!body.children.length) body.append(h("tr", {}, h("td", { colspan: 6 }, "No drops yet. Go play Plinkko!")));
  }
  void load(false);
  return { el, close() {} };
}

// ================================================================ art

function plinkkoArt() {
  const s = svgEl("svg", { width: 120, height: 80 });
  for (let r = 0; r < 4; r++) for (let i = 0; i <= r; i++) s.append(svgEl("circle", { cx: 60 + (i - r / 2) * 14, cy: 12 + r * 12, r: 2.5, fill: "#fff" }));
  s.append(svgEl("circle", { cx: 67, cy: 30, r: 4, fill: "#ffd700" }));
  ["#ff2a2a", "#ff7a00", "#ffd700", "#ffd700", "#ff7a00", "#ff2a2a"].forEach((c, i) => s.append(svgEl("rect", { x: 22 + i * 13, y: 62, width: 11, height: 8, fill: c })));
  return s;
}
const card = (text, red, rot) =>
  h("div", { style: `width:34px;height:48px;background:#fff;border-radius:3px;font:bold 14px Georgia;padding:2px;color:${red ? "#c00" : "#000"};transform:rotate(${rot}deg);box-shadow:1px 1px 2px #0006` }, text);
function cardsArt() {
  return h("div", { style: "display:flex" }, card("A♠", false, -10), card("K♥", true, 8));
}
function hiloArt() {
  return h("div", { style: "display:flex;align-items:center;gap:6px" }, h("span", { style: "color:#3f3;font-size:22px" }, "▲"), card("7♦", true, 0), h("span", { style: "color:#f33;font-size:22px" }, "▼"));
}
function slotsArt() {
  return h("div", { style: "border:3px solid var(--gold);background:#000;padding:2px;display:flex;gap:2px" },
    [..."777"].map((x) => h("span", { style: "background:#fff;color:#c00;font:bold 22px 'Arial Black';padding:0 4px" }, x)));
}
function crashArt() {
  const s = svgEl("svg", { width: 120, height: 60 });
  s.append(svgEl("path", { d: "M10 55 Q80 55 110 8", stroke: "#ffd700", "stroke-width": 3, fill: "none" }));
  const t = svgEl("text", { x: 46, y: 32, fill: "#fff", "font-size": 16, "font-weight": "bold", "font-family": "Tahoma" });
  t.textContent = "4.20x";
  s.append(t);
  return s;
}
