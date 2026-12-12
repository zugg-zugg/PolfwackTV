import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import Database from "better-sqlite3";
import { parseSettings } from "../src/core/config.ts";
import { loadSigningKey, relayToken } from "../src/core/jwt.ts";
import { Store } from "../src/core/store.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { Discord } from "../src/portal/discord.ts";
import { createPortalServer, STREAM_TOKEN_TTL_S } from "../src/portal/server.ts";
import { RECHECK_MS, Viewers } from "../src/portal/viewers.ts";
import { log, tempDir } from "./helpers.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Library } from "../src/core/library.ts";

/** A media folder holding empty files at these paths. */
function makeLibrary(dir: string, files: string[]): Library {
  const root = join(dir, "media");
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "");
  }
  return new Library(root);
}

const GUILD = "100000000000000001";
const ROLE = "200000000000000002";
const STREAM = "https://relay.example.test:8443/live/index.m3u8";

interface FakeUser {
  id: string;
  name: string;
  roles: string[];
  member: boolean;
  nitro?: boolean;
  booster?: boolean;
}

/** Discord's token and member endpoints, enough for the login flow. */
async function fakeDiscord(t: TestContext) {
  const users = new Map<string, FakeUser>(); // by code and by access token
  const refresh = new Map<string, FakeUser>(); // refresh tokens, single use like Discord's
  const calls = { refresh: 0, revoke: 0 };
  let down = false;
  let n = 0;
  const issue = (u: FakeUser) => {
    n++;
    users.set(`access-${n}`, u);
    refresh.set(`refresh-${n}`, u);
    return { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer" };
  };
  const read = async (req: IncomingMessage) => {
    let s = "";
    for await (const c of req) s += c;
    return new URLSearchParams(s);
  };
  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (down) return json(503, { message: "down" });
    if (req.headers.authorization?.startsWith("Basic ") !== true && req.url!.startsWith("/oauth2")) {
      return json(401, { error: "invalid_client" });
    }
    if (req.url === "/oauth2/token") {
      const p = await read(req);
      if (p.get("grant_type") === "authorization_code") {
        const u = users.get(p.get("code")!);
        return u ? json(200, issue(u)) : json(400, { error: "invalid_grant" });
      }
      calls.refresh++;
      const u = refresh.get(p.get("refresh_token")!);
      refresh.delete(p.get("refresh_token")!);
      return u ? json(200, issue(u)) : json(400, { error: "invalid_grant" });
    }
    if (req.url === "/oauth2/token/revoke") {
      calls.revoke++;
      refresh.delete((await read(req)).get("token")!);
      return json(200, {});
    }
    if (req.url === `/users/@me/guilds/${GUILD}/member`) {
      const u = users.get(req.headers.authorization!.replace("Bearer ", ""));
      if (!u) return json(401, { message: "401: Unauthorized" });
      if (!u.member) return json(404, { message: "Unknown Guild" });
      return json(200, { nick: null, avatar: null, roles: u.roles, premium_since: u.booster ? "2026-01-01T00:00:00Z" : null, user: { id: u.id, username: u.name, global_name: u.name, avatar: null } });
    }
    if (req.url === "/users/@me") {
      const u = users.get(req.headers.authorization!.replace("Bearer ", ""));
      return u ? json(200, { id: u.id, username: u.name, premium_type: u.nitro ? 2 : 0 }) : json(401, {});
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    setDown: (d: boolean) => void (down = d),
    /** A login code for this user, as Discord would hand the browser. */
    code(u: FakeUser) {
      users.set(`code-${u.id}`, u);
      return `code-${u.id}`;
    },
  };
}

async function start(t: TestContext, adminRoleId?: string, media?: string[], withCasino = false) {
  const discordFake = await fakeDiscord(t);
  // Not tempDir(): on Windows the database must be closed before its folder can go.
  const dir = mkdtempSync(join(tmpdir(), "portal-test-"));
  const dbFile = join(dir, "db.sqlite");
  const store = new Store(dbFile);
  const cleanup: (() => void)[] = [];
  t.after(() => {
    for (const fn of cleanup) fn();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const clock = { now: Date.now() };
  const discord = new Discord({
    clientId: "300000000000000003",
    clientSecret: "client-secret",
    redirectUri: "https://watch.example.test/auth/callback",
    guildId: GUILD,
    api: discordFake.api,
  });
  const key = loadSigningKey(join(dir, "key.pem"));
  const casinoStore = withCasino ? new CasinoStore(":memory:") : undefined;
  if (casinoStore) cleanup.push(() => casinoStore.close());
  const server = createPortalServer({
    store,
    discord,
    viewers: new Viewers({ store, discord, roleId: ROLE, adminRoleId, secret: "client-secret", log, now: () => clock.now }),
    key,
    settings: parseSettings("{}"),
    log,
    publicUrl: "https://watch.example.test",
    streamUrl: STREAM,
    now: () => clock.now,
    library: media && makeLibrary(dir, media),
    casino: casinoStore && new Casino({ store: casinoStore, log, now: () => clock.now }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(path: string, { cookie = "", method = "GET", body = undefined as unknown, xrw = true } = {}) {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        cookie,
        ...(xrw && method !== "GET" ? { "X-Requested-With": "fetch" } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, location: res.headers.get("location"), cookies: res.headers.getSetCookie(), json, text, headers: res.headers };
  }

  /** Logs a user in through the whole flow and returns their session cookie. */
  async function login(u: FakeUser): Promise<string> {
    const start = await call("/auth/login");
    const state = new URL(start.location!).searchParams.get("state")!;
    const stateCookie = start.cookies[0]!.split(";")[0]!;
    const back = await call(`/auth/callback?code=${discordFake.code(u)}&state=${state}`, { cookie: stateCookie });
    assert.equal(back.location, "/");
    return back.cookies.find((c) => c.startsWith("pwtv_session="))!.split(";")[0]!;
  }

  return { store, dbFile, clock, key, call, login, base, discord: discordFake };
}

const user = (id: string, roles = [ROLE], member = true): FakeUser => ({ id, name: `User ${id}`, roles, member });

test("logging in sends the viewer to Discord and back, with a session", async (t) => {
  const { call, login } = await start(t);
  const go = await call("/auth/login");
  assert.equal(go.status, 302);
  const url = new URL(go.location!);
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(url.searchParams.get("scope"), "identify guilds.members.read");
  assert.equal(url.searchParams.get("redirect_uri"), "https://watch.example.test/auth/callback");
  assert.match(go.cookies[0]!, /^pwtv_state=[\w-]{32}; HttpOnly; SameSite=Lax; Path=\/auth; Max-Age=600; Secure$/);

  const cookie = await login(user("400000000000000004"));
  assert.match(cookie, /^pwtv_session=[\w-]{43}$/);
  const me = await call("/api/me", { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.name, "User 400000000000000004");
  assert.match(me.json.avatar, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/\d\.png$/);
  assert.equal(me.json.watchedSeconds, 0);
});

test("a wrong or missing state is refused, so a login can't be forced on someone", async (t) => {
  const { call, discord } = await start(t);
  const code = discord.code(user("400000000000000004"));
  assert.equal((await call(`/auth/callback?code=${code}&state=abc`)).location, "/?login=expired");
  assert.equal((await call(`/auth/callback?code=${code}&state=abc`, { cookie: "pwtv_state=xyz" })).location, "/?login=expired");
  assert.equal((await call("/auth/callback?error=access_denied")).location, "/?login=cancelled");
});

test("people without the role, or outside the server, can't log in", async (t) => {
  const { call, discord } = await start(t);
  const attempt = async (u: FakeUser) => {
    const go = await call("/auth/login");
    const state = new URL(go.location!).searchParams.get("state")!;
    const back = await call(`/auth/callback?code=${discord.code(u)}&state=${state}`, { cookie: go.cookies[0]!.split(";")[0]! });
    assert.ok(!back.cookies.some((c) => c.startsWith("pwtv_session=") && !c.startsWith("pwtv_session=;")));
    return back.location;
  };
  assert.equal(await attempt(user("500000000000000005", ["999"])), "/?login=no-role");
  assert.equal(await attempt(user("600000000000000006", [ROLE], false)), "/?login=not-member");
  assert.equal(discord.calls.revoke, 2, "Discord's access is handed back straight away");
});

test("every API route needs a session, and changes need the fetch header", async (t) => {
  const { call, login } = await start(t);
  for (const path of ["/api/me", "/api/stream", "/api/now", "/api/help"]) {
    assert.equal((await call(path)).status, 401, path);
  }
  assert.equal((await call("/api/vote-skip", { method: "POST" })).status, 401);
  const cookie = await login(user("400000000000000004"));
  assert.equal((await call("/api/watching", { method: "POST", cookie, body: { playing: true }, xrw: false })).status, 403);
  assert.equal((await call("/api/nope", { cookie })).status, 404);
});

test("the stream token is signed for the relay, read-only, and lasts an hour", async (t) => {
  const { call, login, clock } = await start(t);
  const cookie = await login(user("400000000000000004"));
  const s = (await call("/api/stream", { cookie })).json;
  assert.equal(s.url, STREAM);
  assert.equal(s.expiresAt, clock.now + STREAM_TOKEN_TTL_S * 1000);

  const jwks = (await call("/.well-known/jwks.json")).json;
  const [header, payload, signature] = s.token.split(".");
  const h = JSON.parse(Buffer.from(header, "base64url").toString());
  const jwk = jwks.keys.find((k: { kid: string }) => k.kid === h.kid);
  assert.equal(h.alg, "ES256");
  assert.equal(jwk.alg, "ES256");
  assert.equal(jwk.d, undefined, "the private part is never published");
  const ok = verify("sha256", Buffer.from(`${header}.${payload}`), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  assert.ok(ok);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.deepEqual(claims.mediamtx_permissions, [{ action: "read", path: "live" }]);
  assert.equal(claims.sub, "400000000000000004");
  assert.equal(claims.exp - claims.iat, 3600);
});

test("a publish token for the streamer fits in an SRT stream ID", async (t) => {
  const key = loadSigningKey(join(tempDir(t), "key.pem"));
  const token = relayToken(key, "streamer", [{ action: "publish", path: "live" }], 24 * 3600);
  assert.ok(`publish:live:streamer:${token}`.length <= 512);
});

test("the signing key is created once and reused", (t) => {
  const file = join(tempDir(t), "key.pem");
  assert.equal(loadSigningKey(file).kid, loadSigningKey(file).kid);
});

test("the role is checked again, and losing it ends the session", async (t) => {
  const { call, login, clock, discord, store } = await start(t);
  const u = user("400000000000000004");
  const cookie = await login(u);

  clock.now += RECHECK_MS + 1000;
  const [a, b] = await Promise.all([call("/api/me", { cookie }), call("/api/now", { cookie })]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(discord.calls.refresh, 1, "two requests at once refresh the token once");

  clock.now += RECHECK_MS + 1000;
  discord.setDown(true);
  assert.equal((await call("/api/me", { cookie })).status, 200, "Discord down: a recently checked viewer keeps watching");
  clock.now += 61 * 60_000;
  assert.equal((await call("/api/me", { cookie })).status, 401, "but not for more than an hour");

  discord.setDown(false);
  const again = await login(u);
  u.roles = [];
  clock.now += RECHECK_MS + 1000;
  const gone = await call("/api/me", { cookie: again });
  assert.equal(gone.status, 401);
  assert.ok(gone.cookies.some((c) => c.startsWith("pwtv_session=;")), "the browser's cookie is cleared");
  assert.equal(store.portalWatchers(0).length, 0);
});

test("Discord's refresh token is stored encrypted", async (t) => {
  const { login, dbFile } = await start(t);
  await login(user("400000000000000004"));
  const db = new Database(dbFile, { readonly: true });
  const row = db.prepare("SELECT id, refresh_token FROM portal_sessions").get() as { id: string; refresh_token: string };
  db.close();
  assert.doesNotMatch(row.refresh_token, /refresh-/);
  assert.match(row.id, /^[0-9a-f]{64}$/, "the session ID itself is stored only as a hash");
});

test("watch time adds up only while playing, and votes need viewers", async (t) => {
  const { call, login, clock, store } = await start(t);
  store.enqueue("Movies/Alien.mkv", "u");
  store.enqueue("Movies/Heat.mkv", "u");
  store.advance(store.player().playId);
  const cookies = [];
  for (const id of ["400000000000000004", "500000000000000005", "600000000000000006"]) cookies.push(await login(user(id)));
  const [a, b, c] = cookies as [string, string, string];

  assert.equal((await call("/api/vote-skip", { method: "POST", cookie: a })).status, 409, "not watching yet");
  for (const cookie of [a, b, c]) await call("/api/watching", { method: "POST", cookie, body: { playing: true } });
  clock.now += 30_000;
  await call("/api/watching", { method: "POST", cookie: a, body: { playing: true } });
  assert.equal((await call("/api/me", { cookie: a })).json.watchedSeconds, 30);
  clock.now += 5 * 60_000;
  await call("/api/watching", { method: "POST", cookie: a, body: { playing: true } });
  assert.equal((await call("/api/me", { cookie: a })).json.watchedSeconds, 30, "a long gap isn't counted");

  // b and c report again, so all three are watching.
  for (const cookie of [b, c]) await call("/api/watching", { method: "POST", cookie, body: { playing: true } });
  const now = (await call("/api/now", { cookie: a })).json;
  assert.equal(now.title, "Alien");
  assert.deepEqual(now.upNext, ["Heat"]);
  assert.equal(now.viewers, 3);
  assert.deepEqual(now.votes, { votes: 0, needed: 2, mine: false });

  assert.deepEqual((await call("/api/vote-skip", { method: "POST", cookie: a })).json, { votes: 1, needed: 2, passed: false });
  assert.equal((await call("/api/now", { cookie: a })).json.votes.mine, true);
  assert.deepEqual((await call("/api/vote-skip", { method: "POST", cookie: b })).json, { votes: 2, needed: 2, passed: true });
  assert.equal(store.player().path, "Movies/Heat.mkv");
});

test("help lists the bot's commands and who may use them", async (t) => {
  const { call, login } = await start(t);
  const cookie = await login(user("400000000000000004"));
  const help = (await call("/api/help", { cookie })).json as { name: string; who: string; options: unknown[] }[];
  const by = (name: string) => help.find((h) => h.name === name)!;
  assert.equal(by("/vote-skip").who, "watchers");
  assert.equal(by("/skip").who, "dj");
  assert.equal(by("/playlist load").who, "dj");
  assert.equal(by("/flagged list").who, "manage");
  assert.equal(by("/add").who, "everyone");
  assert.deepEqual(by("/add").options, [{ name: "file", description: "Start typing to search", required: true }]);
});

test("pages carry a strict policy that allows only the relay for video", async (t) => {
  const { call } = await start(t);
  const page = await call("/");
  assert.equal(page.status, 200);
  const csp = page.headers.get("content-security-policy")!;
  assert.match(csp, /connect-src 'self' https:\/\/relay\.example\.test:8443/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal((await call("/vendor/hls.min.js")).status, 200);
  assert.equal((await call("/../package.json")).status, 404);
});

test("every file the watch page refers to is served", async (t) => {
  const { call } = await start(t);
  const paths = new Set<string>();
  for (const file of ["/", "/app.js", "/tv.js", "/help.js", "/portal.css"]) {
    const body = (await call(file)).text;
    for (const m of body.matchAll(/["'(]\.?(\/(?:img|vendor)\/[\w.-]+|\/[\w-]+\.(?:js|css))["')]/g)) paths.add(m[1]!);
    for (const m of body.matchAll(/from "\.\/([\w-]+\.js)"/g)) paths.add(`/${m[1]}`);
    for (const m of body.matchAll(/url\("(img\/[\w.-]+)"\)/g)) paths.add(`/${m[1]}`);
  }
  // The logos are added by the owner; the page falls back to a placeholder without them.
  paths.delete("/img/PWTV.png");
  paths.delete("/img/PWTV-XMAS.png");
  assert.ok(paths.size > 15, `found only ${[...paths].join(" ")}`);
  for (const path of paths) assert.equal((await call(path)).status, 200, path);
});

/** Opens a messenger event stream and collects its events. */
async function events(t: TestContext, base: string, cookie: string) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const res = await fetch(`${base}/api/im/events`, { headers: { cookie }, signal: controller.signal });
  const got: { event: string; data: any }[] = [];
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event) got.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      // aborted
    }
  })();
  const waitFor = async (event: string, count = 1) => {
    for (let i = 0; i < 100; i++) {
      if (got.filter((e) => e.event === event).length >= count) return got.filter((e) => e.event === event);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no ${event} event`);
  };
  return { res, got, waitFor, close: () => controller.abort() };
}

test("the buddy list shows everyone with access, and who is online", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  let list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.me, "400000000000000004");
  assert.deepEqual(list.json.buddies.map((x: any) => [x.id, x.online]), [["400000000000000004", false], ["500000000000000005", false]]);

  const streamB = await events(t, base, b);
  assert.equal(streamB.res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  await streamB.waitFor("buddies");
  list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.buddies.find((x: any) => x.id === "500000000000000005").online, true);

  await call("/api/im/away", { cookie: b, method: "POST", body: { message: "  at the movies  " } });
  list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.buddies.find((x: any) => x.id === "500000000000000005").away, "at the movies");

  // Logging off ends the stream, so they show as offline.
  await call("/api/logout", { cookie: b, method: "POST" });
  for (let i = 0; i < 50 && list.json.buddies.length > 1; i++) {
    await new Promise((r) => setTimeout(r, 20));
    list = await call("/api/im/buddies", { cookie: a });
  }
  // With no session left, they are no longer a buddy at all.
  assert.deepEqual(list.json.buddies.map((x: any) => x.id), ["400000000000000004"]);
});

test("messages are delivered live, kept for later, and marked read", async (t) => {
  const { call, login, base, store, clock } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);

  const sent = await call("/api/im/send", { cookie: a, method: "POST", body: { to: "500000000000000005", body: " hi there\r\nsecond line " } });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.message.body, "hi there\nsecond line");
  assert.equal(sent.json.away, null);
  const [live] = await streamB.waitFor("message");
  assert.deepEqual([live!.data.from, live!.data.body], ["400000000000000004", "hi there\nsecond line"]);

  assert.deepEqual((await call("/api/im/buddies", { cookie: b })).json.unread, [{ from: "400000000000000004", count: 1 }]);
  const convo = await call("/api/im/conversation?with=400000000000000004", { cookie: b });
  assert.deepEqual(convo.json.map((m: any) => m.body), ["hi there\nsecond line"]);
  await call("/api/im/read", { cookie: b, method: "POST", body: { from: "400000000000000004" } });
  assert.deepEqual((await call("/api/im/buddies", { cookie: b })).json.unread, []);

  // An away message comes back to the sender as an automatic reply.
  await call("/api/im/away", { cookie: b, method: "POST", body: { message: "brb" } });
  assert.equal((await call("/api/im/send", { cookie: a, method: "POST", body: { to: "500000000000000005", body: "you there?" } })).json.away, "brb");

  // Old messages are deleted after 30 days.
  clock.now += 31 * 24 * 3600_000;
  assert.equal(store.pruneMessages(clock.now - 30 * 24 * 3600_000), 2);
});

test("messages are checked: length, recipient, rate and the session", async (t) => {
  const { call, login } = await start(t);
  const a = await login(user("400000000000000004"));
  await login(user("500000000000000005"));
  const send = (body: unknown, cookie = a, xrw = true) => call("/api/im/send", { cookie, method: "POST", body, xrw });
  assert.equal((await send({ to: "500000000000000005", body: "   " })).status, 400);
  assert.equal((await send({ to: "500000000000000005", body: "x".repeat(1001) })).status, 400);
  assert.equal((await send({ to: "400000000000000004", body: "me" })).status, 400);
  assert.equal((await send({ to: "600000000000000006", body: "who?" })).status, 404);
  assert.equal((await send({ to: "not-an-id", body: "x" })).status, 400);
  assert.equal((await send({ to: "500000000000000005", body: "x" }, "")).status, 401);
  assert.equal((await send({ to: "500000000000000005", body: "x" }, a, false)).status, 403);
  assert.equal((await call("/api/im/events")).status, 401);
  let last = 200;
  for (let i = 0; i < 21; i++) last = (await send({ to: "500000000000000005", body: `m${i}` })).status;
  assert.equal(last, 429);
});

test("invisible people look offline to others, but not to themselves", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);
  await streamB.waitFor("buddies");
  assert.deepEqual((await call("/api/im/invisible", { cookie: b, method: "POST", body: { invisible: true } })).json, { invisible: true });
  const seenByA = (await call("/api/im/buddies", { cookie: a })).json.buddies.find((x: any) => x.id === "500000000000000005");
  assert.equal(seenByA.online, false);
  assert.equal(seenByA.invisible, false, "others aren't told");
  const self = (await call("/api/im/buddies", { cookie: b })).json.buddies.find((x: any) => x.id === "500000000000000005");
  assert.equal(self.invisible, true);
  assert.equal((await call("/api/me", { cookie: b })).json.invisible, true);
});

test("the lobby keeps history and reaches everyone live", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);
  const sent = await call("/api/lobby/say", { cookie: a, method: "POST", body: { body: "  hello room  " } });
  assert.equal(sent.json.body, "hello room");
  assert.equal(sent.json.name, "User 400000000000000004");
  const [got] = await streamB.waitFor("lobby");
  assert.equal(got!.data.body, "hello room");
  assert.deepEqual((await call("/api/lobby", { cookie: b })).json.map((m: any) => m.body), ["hello room"]);
  assert.equal((await call("/api/lobby/say", { cookie: a, method: "POST", body: { body: "  " } })).status, 400);
});

test("reports skip and flag the video, up to the hourly limit, and wait for the bot", async (t) => {
  const { call, login, store, clock } = await start(t);
  for (const f of ["A", "B", "C", "D", "E"]) store.enqueue(`Movies/${f}.mkv`, "u");
  store.advance(store.player().playId);
  const a = await login(user("400000000000000004"));
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Other" } })).status, 400, "Other needs words");
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Bogus" } })).status, 400);
  for (let i = 0; i < 3; i++) {
    const r = await call("/api/report", { cookie: a, method: "POST", body: { reason: "Won't play" } });
    assert.deepEqual(r.json, { skipped: true, limit: 3 });
  }
  const playing = store.player().path;
  const over = await call("/api/report", { cookie: a, method: "POST", body: { reason: "Other", detail: "green faces" } });
  assert.deepEqual(over.json, { skipped: false, limit: 3 });
  assert.equal(store.player().path, playing, "kept playing");
  assert.equal(store.flags().length, 3);
  const reports = store.unpostedReports(10);
  assert.equal(reports.length, 4);
  assert.equal(reports[3]!.reason, "Other: green faces");
  clock.now += 3600_001;
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Wrong video" } })).json.skipped, true);
});

test("the Control Panel is for the admin role only, and records who did what", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN);
  store.enqueue("Movies/A.mkv", "u");
  store.enqueue("Movies/B.mkv", "u");
  store.advance(store.player().playId);
  const viewer = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  assert.equal((await call("/api/me", { cookie: viewer })).json.admin, false);
  assert.equal((await call("/api/me", { cookie: admin })).json.admin, true);
  assert.equal((await call("/api/admin/overview", { cookie: viewer })).status, 403);
  assert.equal((await call("/api/admin/player", { cookie: viewer, method: "POST", body: { action: "skip" } })).status, 403);
  assert.equal(store.player().path, "Movies/A.mkv");

  assert.equal((await call("/api/admin/overview", { cookie: admin })).json.player.title, "A");
  assert.equal((await call("/api/admin/player", { cookie: admin, method: "POST", body: { action: "skip" } })).status, 200);
  assert.equal(store.player().path, "Movies/B.mkv");
  const set = await call("/api/admin/settings", { cookie: admin, method: "POST", body: { voteSkipRatio: 0.25, reportSkipsPerHour: 1 } });
  assert.deepEqual(set.json, { voteSkipRatio: 0.25, reportSkipsPerHour: 1 });
  const audit = (await call("/api/admin/audit", { cookie: admin })).json;
  assert.deepEqual(audit.map((r: any) => r.action), ["setting", "setting", "skip"]);
  assert.equal(audit[2].name, "User 500000000000000005");
  assert.equal((await call("/api/admin/settings", { cookie: admin, method: "POST", body: { voteSkipRatio: null } })).json.voteSkipRatio, 0.5);
});

test("admins can browse the library's folders and add a whole one to a playlist", async (t) => {
  const ADMIN = "900000000000000009";
  const media = ["TV/Show/S1/E1.mkv", "TV/Show/S1/E2.mkv", "TV/Show/S2/E1.mkv", "TV/Other/A.mp4", "Movies/Heat.mkv"];
  const { call, login, store } = await start(t, ADMIN, media);
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  const viewer = await login(user("400000000000000004"));
  assert.equal((await call("/api/admin/folders", { cookie: viewer })).status, 403);

  const top = (await call("/api/admin/folders", { cookie: admin })).json;
  assert.deepEqual(top.folders.map((f: any) => [f.path, f.videos]), [["Movies", 1], ["TV", 4]]);
  const show = (await call("/api/admin/folders?dir=TV/Show", { cookie: admin })).json;
  assert.deepEqual(show.folders.map((f: any) => [f.name, f.videos]), [["S1", 2], ["S2", 1]]);
  assert.equal(show.videos, 3);
  assert.equal((await call("/api/admin/folders?dir=../etc", { cookie: admin })).status, 404);

  assert.equal((await call("/api/admin/playlists/create", { cookie: admin, method: "POST", body: { name: "Shows", paths: [] } })).status, 200);
  const added = await call("/api/admin/playlists/append-folder", { cookie: admin, method: "POST", body: { name: "Shows", folder: "TV/Show/" } });
  assert.deepEqual(added.json, { added: 3 });
  assert.deepEqual(store.playlistItems("Shows"), ["TV/Show/S1/E1.mkv", "TV/Show/S1/E2.mkv", "TV/Show/S2/E1.mkv"]);
  assert.equal((await call("/api/admin/playlists/append-folder", { cookie: admin, method: "POST", body: { name: "Shows", folder: "Nope" } })).status, 400);
});

test("the casino: Discord name and perks, starting chips, drops, and admin-only settings", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const player = await login({ ...user("400000000000000004"), nitro: true, booster: true });
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));

  const lobby = (await call("/api/casino/enter", { method: "POST", cookie: player })).json;
  assert.equal(lobby.me.name, "User 400000000000000004");
  assert.equal(lobby.me.nitro, true);
  assert.equal(lobby.me.booster, true);
  assert.equal(lobby.me.balance, 20_000);
  assert.equal(lobby.visits, 1);

  const checkin = (await call("/api/casino/checkin", { method: "POST", cookie: player })).json;
  assert.equal(checkin.bonus, 2000, "boosters get the extra bonus");

  const table = (await call("/api/casino/plinkko", { cookie: player })).json;
  assert.equal(table.tables.medium[10].length, 11);
  const drop = (await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 100, rows: 10, risk: "medium" } })).json;
  assert.equal(drop.path.length, 10);
  assert.equal(drop.balance, 22_000 - 100 + drop.payout);
  assert.equal((await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 10 ** 9, rows: 10, risk: "medium" } })).status, 409);
  assert.equal((await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 1, rows: 20, risk: "medium" } })).status, 400);
  const bets = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(bets[0].serverSeed, null, "the server seed stays secret until rotated");
  await call("/api/casino/seeds/rotate", { method: "POST", cookie: player, body: {} });
  assert.match((await call("/api/casino/bets", { cookie: player })).json[0].serverSeed, /^[0-9a-f]{64}$/);

  for (const path of ["/api/admin/casino", "/api/admin/casino/events"]) assert.equal((await call(path, { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/settings", { method: "POST", cookie: player, body: { maxPayout: 5 } })).status, 403);

  const saved = await call("/api/admin/casino/settings", { method: "POST", cookie: admin, body: { startingCredits: 500, maxPayout: 1000 } });
  assert.equal(saved.json.startingCredits, 500);
  assert.equal((await call("/api/admin/casino/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  const granted = await call("/api/admin/casino/grant", { method: "POST", cookie: admin, body: { userId: "400000000000000004", amount: 50, reason: "test" } });
  assert.equal(granted.status, 200);
  assert.deepEqual(store.adminLog(10).map((a) => a.action).sort(), ["casino grant", "casino setting", "casino setting"]);
  const panel = (await call("/api/admin/casino", { cookie: admin })).json;
  assert.equal(panel.players.length, 1);
  assert.equal(panel.takings.all[0].bets, 1);
  assert.deepEqual(panel.books.mismatched, []);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  assert.ok(events.some((e: any) => e.type === "bet.settled" && e.data.ip));
});
