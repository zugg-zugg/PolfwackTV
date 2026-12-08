import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { Library } from "../src/core/library.ts";
import { logFile } from "../src/core/log.ts";
import { Store } from "../src/core/store.ts";
import { Auth } from "../src/web/auth.ts";
import { NO_SECURITY, securityFromEnv } from "../src/web/security.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { log, mediaFolder, tempDir } from "./helpers.ts";

const PASSWORD = "correct horse battery";
const DAY = 24 * 3600_000;

const CERT = readFileSync(new URL("fixtures/test-tls.crt", import.meta.url));
const KEY = readFileSync(new URL("fixtures/test-tls.key", import.meta.url));

async function start(t: TestContext, extra: Partial<WebDeps> = {}) {
  const store = new Store(":memory:");
  const library = new Library(
    mediaFolder(t, "Movies/Alien.mkv", "Movies/Heat.mkv", "Shows/Ep1.mkv"),
    () => store.libraryRoots(),
  );
  await library.scan();
  const clock = { now: Date.now() };
  const logDir = tempDir(t);
  const server = createWebServer({
    store,
    library,
    auth: new Auth(store, PASSWORD, () => clock.now),
    log,
    sync: null,
    logDir,
    host: { media: "/srv/media" },
    rescan: async () => void (await library.scan()),
    scannedAt: () => Date.now(),
    ...extra,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  let cookie = "";
  /** Sends like the page does: JSON body and the X-Requested-With header on POST. */
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const post = body !== undefined;
    const response = await fetch(base + path, {
      method: post ? "POST" : "GET",
      headers: {
        cookie,
        ...(post ? { "content-type": "application/json", "x-requested-with": "fetch" } : {}),
        ...headers,
      },
      body: post ? JSON.stringify(body) : undefined,
    });
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    const text = await response.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  const login = () => call("/api/login", { password: PASSWORD });
  return { store, library, clock, logDir, base, port, call, login, forget: () => (cookie = "") };
}

test("serves the page with security headers, and nothing outside its own files", async (t) => {
  const { call } = await start(t);
  const page = await call("/");
  assert.equal(page.status, 200);
  assert.match(page.text, /<script type="module" src="\/app.js">/);
  assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal((await call("/pages/queue.js")).status, 200);
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/server.ts", "/nope"]) {
    assert.equal((await call(path)).status, 404, path);
  }
});

test("every API route needs a session, except logging in", async (t) => {
  const { call } = await start(t);
  const gets = ["status", "queue", "library", "playlists", "playlist?name=x", "playlists/export?name=x",
    "flags", "history", "stats", "logs"];
  for (const path of gets) assert.equal((await call(`/api/${path}`)).status, 401, path);
  const posts = ["player", "queue/add", "queue/remove", "queue/move", "queue/shuffle", "library/rescan",
    "playlists/create", "playlists/items", "playlists/rename", "playlists/delete", "playlists/load",
    "playlists/import", "flags/unblock", "flags/clear"];
  for (const path of posts) assert.equal((await call(`/api/${path}`, {})).status, 401, path);
  assert.deepEqual((await call("/api/session")).json, { authenticated: false });
});

test("changes need the X-Requested-With header, so other sites can't post forms", async (t) => {
  const { call, login } = await start(t);
  await login();
  const r = await call("/api/player", { action: "pause" }, { "x-requested-with": "" });
  assert.equal(r.status, 403);
  const form = await call("/api/player", "action=pause", { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(form.status, 415);
});

test("wrong passwords lock the address out for longer each time", async (t) => {
  const { call, clock } = await start(t);
  for (let i = 0; i < 4; i++) {
    assert.equal((await call("/api/login", { password: "wrong" })).status, 401);
  }
  const fifth = await call("/api/login", { password: "wrong" });
  assert.equal(fifth.status, 429);
  assert.match(fifth.json.error, /60 seconds/);
  assert.equal((await call("/api/login", { password: PASSWORD })).status, 429, "even the right one");

  clock.now += 61_000;
  for (let i = 0; i < 5; i++) await call("/api/login", { password: "wrong" });
  assert.match((await call("/api/login", { password: PASSWORD })).json.error, /120 seconds/);

  clock.now += 121_000;
  assert.equal((await call("/api/login", { password: PASSWORD })).status, 200);
  assert.deepEqual((await call("/api/session")).json, { authenticated: true });
});

test("sessions expire when unused, and end at logout", async (t) => {
  const { call, login, clock } = await start(t);
  const r = await login();
  assert.match(r.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
  assert.equal((await call("/api/status")).status, 200);

  clock.now += 6 * DAY;
  assert.equal((await call("/api/status")).status, 200, "used within 7 days");
  clock.now += 8 * DAY;
  assert.equal((await call("/api/status")).status, 401, "unused for 8 days");

  await login();
  await call("/api/logout", {});
  assert.equal((await call("/api/status")).status, 401);
});

test("controls playback and the queue", async (t) => {
  const { call, login, store } = await start(t);
  await login();
  assert.equal((await call("/api/queue/add", { path: "Movies/Alien.mkv" })).status, 200);
  assert.equal((await call("/api/queue/add", { path: "Shows/Ep1.mkv" })).status, 200);
  const bad = await call("/api/queue/add", { path: "../../etc/passwd" });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /not in the library/);

  let queue = (await call("/api/queue")).json;
  assert.deepEqual(queue.map((q: any) => [q.title, q.addedBy, q.auto]), [["Alien", "web", false], ["Ep1", "web", false]]);
  await call("/api/queue/move", { id: queue[1].id, index: 0 });
  queue = (await call("/api/queue")).json;
  assert.deepEqual(queue.map((q: any) => q.title), ["Ep1", "Alien"]);

  await call("/api/player", { action: "play", path: "Movies/Heat.mkv" });
  assert.equal(store.player().path, "Movies/Heat.mkv");
  await call("/api/player", { action: "pause" });
  assert.equal(store.player().paused, true);
  await call("/api/player", { action: "resume" });
  await call("/api/player", { action: "skip" });
  assert.equal(store.player().path, "Shows/Ep1.mkv");
  assert.equal((await call("/api/queue/remove", { id: queue[1].id })).status, 200);
  assert.equal((await call("/api/queue/remove", { id: queue[1].id })).status, 404);

  const history = (await call("/api/history")).json;
  assert.deepEqual(history.map((h: any) => [h.title, h.how]), [["Ep1", null], ["Heat", "skipped"]]);

  const status = (await call("/api/status")).json;
  assert.equal(status.player.title, "Ep1");
  assert.equal(status.streamer.online, false);
  assert.equal(status.library.videos, 3);
});

test("browses and searches the library", async (t) => {
  const { call, login } = await start(t);
  await login();
  const root = (await call("/api/library")).json;
  assert.deepEqual(root.folders, [{ name: "Movies", videos: 2 }, { name: "Shows", videos: 1 }]);
  const movies = (await call("/api/library?dir=Movies")).json;
  assert.deepEqual(movies.files.map((f: any) => f.path), ["Movies/Alien.mkv", "Movies/Heat.mkv"]);
  const found = (await call("/api/library?q=heat")).json;
  assert.deepEqual([found.total, found.files[0].title], [1, "Heat"]);
});

test("manages playlists, including M3U import and download", async (t) => {
  const { call, login, store } = await start(t);
  await login();
  assert.equal((await call("/api/playlists/create", { name: "Mix", items: ["Movies/Alien.mkv"] })).status, 200);
  assert.equal((await call("/api/playlists/create", { name: "mix" })).status, 409);
  assert.equal((await call("/api/playlists/create", { name: "a/b" })).status, 400);
  await call("/api/playlists/items", { name: "MIX", items: ["Shows/Ep1.mkv", "Movies/Alien.mkv"] });
  assert.deepEqual(store.playlistItems("Mix"), ["Shows/Ep1.mkv", "Movies/Alien.mkv"]);

  await call("/api/playlists/load", { name: "Mix" });
  await call("/api/playlists/rename", { name: "Mix", to: "Evening" });
  const list = (await call("/api/playlists")).json;
  assert.equal(list.active, "Evening", "the stream follows the rename");
  assert.deepEqual(list.playlists.map((p: any) => [p.name, p.size]), [["Evening", 2]]);

  const download = await call("/api/playlists/export?name=evening");
  assert.match(download.headers.get("content-disposition")!, /filename\*=UTF-8''Evening\.m3u8/);
  assert.equal(download.text, "#EXTM3U\n#EXTINF:-1,Ep1\n/srv/media/Shows/Ep1.mkv\n#EXTINF:-1,Alien\n/srv/media/Movies/Alien.mkv\n");

  const text = "#EXTM3U\nfile:///srv/media/Movies/Heat.mkv\nC:\\Videos\\Gone.mkv\n";
  assert.deepEqual((await call("/api/playlists/import", { name: "Imported", text })).json, { videos: 1, missing: 1 });
  assert.equal((await call("/api/playlists/import", { name: "Imported", text })).status, 409);
  assert.equal((await call("/api/playlists/import", { name: "Imported", text, replace: true })).status, 200);
  assert.equal((await call("/api/playlists/import", { name: "None", text: "nope.mkv" })).status, 400);

  await call("/api/playlists/delete", { name: "Evening" });
  assert.equal((await call("/api/playlist?name=Evening")).status, 404);
  assert.equal(store.player().playlist, null);
});

test("reviews flags, and shows metrics and logs", async (t) => {
  const { call, login, store, logDir } = await start(t);
  await login();
  store.flag("Movies/Heat.mkv", "playback", "corrupt", null);
  assert.equal((await call("/api/player", { action: "play", path: "Movies/Heat.mkv" })).status, 409);
  await call("/api/flags/unblock", { path: "Movies/Heat.mkv" });
  assert.equal((await call("/api/flags")).json[0].blocked, false);
  assert.deepEqual((await call("/api/flags/clear", {})).json, { cleared: 1 });

  store.streamerStarted();
  const stats = (await call("/api/stats")).json;
  assert.deepEqual([stats.starts.day, stats.flags.total, stats.library], [1, 0, 3]);

  writeFileSync(logFile(logDir, "streamer"), `${JSON.stringify({ level: 50, time: new Date().toISOString(), msg: "boom" })}\n`);
  const logs = (await call("/api/logs?level=40")).json;
  assert.deepEqual(logs.entries.map((e: any) => [e.service, e.msg]), [["streamer", "boom"]]);
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Like fetch, but can set the Host header and trust the test certificate. */
function raw(
  port: number,
  path: string,
  { https = false, headers = {}, body }: { https?: boolean; headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawResponse> {
  const send = https ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      {
        host: "127.0.0.1",
        port,
        path,
        method: body === undefined ? "GET" : "POST",
        ca: CERT,
        servername: "localhost",
        headers: body === undefined ? headers : { "content-type": "application/json", "x-requested-with": "fetch", ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("reads the security settings, and refuses wrong ones", () => {
  assert.deepEqual(securityFromEnv({}), NO_SECURITY);
  const s = securityFromEnv({
    WEB_TLS_CERT: "/certs/a.crt",
    WEB_TLS_KEY: "/certs/a.key",
    WEB_TRUSTED_PROXIES: " 172.18.0.1, ::ffff:10.0.0.2 ",
    WEB_ALLOWED_HOSTS: "Streamer.example.ts.net,192.168.1.5",
  });
  assert.deepEqual(s.tls, { cert: "/certs/a.crt", key: "/certs/a.key" });
  assert.deepEqual([...s.trustedProxies], ["172.18.0.1", "10.0.0.2"]);
  assert.deepEqual([...s.allowedHosts], ["streamer.example.ts.net", "192.168.1.5"]);
  assert.throws(() => securityFromEnv({ WEB_TLS_CERT: "/certs/a.crt" }), /both/);
  assert.throws(() => securityFromEnv({ WEB_TRUSTED_PROXIES: "proxy.lan" }), /IP addresses/);
});

test("serves HTTPS with a Secure cookie and HSTS when given a certificate", async (t) => {
  const security = { ...NO_SECURITY, tls: { cert: "test.crt", key: "test.key" } };
  const { port } = await start(t, { security, tls: { cert: CERT, key: KEY } });
  const page = await raw(port, "/", { https: true });
  assert.equal(page.status, 200);
  assert.equal(page.headers["strict-transport-security"], "max-age=31536000");
  const login = await raw(port, "/api/login", { https: true, body: { password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.match(String(login.headers["set-cookie"]), /; Secure$/);
  await assert.rejects(raw(port, "/"), "no plain HTTP on the same port");
});

test("plain HTTP sends neither HSTS nor Secure cookies", async (t) => {
  const { login } = await start(t);
  const r = await login();
  assert.equal(r.headers.get("strict-transport-security"), null);
  assert.doesNotMatch(r.headers.get("set-cookie")!, /Secure/);
});

test("believes X-Forwarded-For only from a trusted proxy", async (t) => {
  const wrong = { password: "wrong" };
  const untrusted = await start(t);
  for (let i = 0; i < 5; i++) await raw(untrusted.port, "/api/login", { body: wrong, headers: { "x-forwarded-for": `10.0.0.${i}` } });
  const forged = await raw(untrusted.port, "/api/login", { body: { password: PASSWORD }, headers: { "x-forwarded-for": "10.9.9.9" } });
  assert.equal(forged.status, 429, "a forged header doesn't escape the lockout");

  const security = { ...NO_SECURITY, trustedProxies: new Set(["127.0.0.1"]) };
  const { port } = await start(t, { security });
  const from = (address: string, body: unknown, proto = "http") =>
    raw(port, "/api/login", { body, headers: { "x-forwarded-for": `6.6.6.6, ${address}`, "x-forwarded-proto": proto } });
  for (let i = 0; i < 5; i++) await from("10.0.0.1", wrong);
  assert.equal((await from("10.0.0.1", { password: PASSWORD })).status, 429, "the browser behind the proxy is locked out");
  const other = await from("10.0.0.2", { password: PASSWORD }, "https");
  assert.equal(other.status, 200, "but not everyone else using the proxy");
  assert.match(String(other.headers["set-cookie"]), /; Secure$/, "HTTPS at the proxy counts");
  assert.equal(other.headers["strict-transport-security"], "max-age=31536000");
});

test("answers only to the allowed host names, when they are set", async (t) => {
  const security = { ...NO_SECURITY, allowedHosts: new Set(["streamer.lan", "::1"]) };
  const { port } = await start(t, { security });
  assert.equal((await raw(port, "/", { headers: { host: `streamer.lan:${port}` } })).status, 200);
  assert.equal((await raw(port, "/", { headers: { host: "STREAMER.LAN" } })).status, 200);
  assert.equal((await raw(port, "/", { headers: { host: `[::1]:${port}` } })).status, 200);
  const evil = await raw(port, "/api/login", { headers: { host: "evil.example" }, body: { password: PASSWORD } });
  assert.equal(evil.status, 421);
  assert.equal(evil.headers["set-cookie"], undefined);
});

test("the new routes need a session too", async (t) => {
  const { call } = await start(t);
  for (const path of ["library/paths", "settings/library", "media/folders"]) {
    assert.equal((await call(`/api/${path}`)).status, 401, path);
  }
  for (const path of ["settings/library", "playlists/append", "playlists/folder"]) {
    assert.equal((await call(`/api/${path}`, {})).status, 401, path);
  }
});

test("chooses the library folders from the media folder", async (t) => {
  const { call, login, store, library } = await start(t);
  await login();
  mkdirSync(join(library.root, "Empty", "Deeper"), { recursive: true });
  mkdirSync(join(library.root, ".hidden"));

  const top = (await call("/api/media/folders")).json;
  assert.deepEqual(top.folders.map((f: any) => [f.name, f.videos]), [["Empty", 0], ["Movies", 2], ["Shows", 1]]);
  const inner = (await call("/api/media/folders?dir=Empty")).json;
  assert.deepEqual(inner.folders.map((f: any) => f.path), ["Empty/Deeper"]);
  for (const dir of ["..", "Movies/../..", "../etc", "Nope"]) {
    const r = await call(`/api/media/folders?dir=${encodeURIComponent(dir)}`);
    assert.ok([400, 404].includes(r.status), dir);
  }

  assert.deepEqual((await call("/api/settings/library", { roots: ["/Movies/", "Shows"] })).json, { videos: 3 });
  assert.deepEqual(store.libraryRoots(), ["Movies", "Shows"]);
  assert.deepEqual((await call("/api/settings/library", { roots: ["Shows"] })).json, { videos: 1 });
  assert.deepEqual(library.files, ["Shows/Ep1.mkv"], "rescanned straight away");
  const settings = (await call("/api/settings/library")).json;
  assert.deepEqual(settings.roots, [{ path: "Shows", videos: 1, readable: true }]);
  assert.equal(settings.mediaPath, "/srv/media");

  assert.equal((await call("/api/settings/library", { roots: ["Nope"] })).status, 404);
  assert.equal((await call("/api/settings/library", { roots: [".."] })).status, 400);
  assert.match((await call("/api/settings/library", { roots: ["Empty", "Empty/Deeper"] })).json.error, /already inside/);
  assert.deepEqual(store.libraryRoots(), ["Shows"], "a refused change changes nothing");
  await call("/api/settings/library", { roots: [] });
  assert.equal(library.files.length, 3, "no folders: the whole media folder");
});

test("adds whole folders and several videos at once", async (t) => {
  const { call, login, store } = await start(t);
  await login();
  assert.deepEqual((await call("/api/library/paths?dir=Movies")).json.paths, ["Movies/Alien.mkv", "Movies/Heat.mkv"]);
  assert.equal((await call("/api/library/paths")).json.paths.length, 3);

  store.flag("Movies/Heat.mkv", "playback", "corrupt", null);
  const added = await call("/api/queue/add", { paths: ["Movies/Alien.mkv", "Movies/Heat.mkv"] });
  assert.deepEqual(added.json, { added: 1, skipped: 1 });
  assert.equal((await call("/api/queue/add", { paths: ["Movies/Alien.mkv", "../x"] })).status, 400);

  await call("/api/playlists/create", { name: "Mix", items: ["Shows/Ep1.mkv"] });
  assert.deepEqual((await call("/api/playlists/append", { name: "mix", paths: ["Movies/Alien.mkv"] })).json, { added: 1 });
  assert.deepEqual(store.playlistItems("Mix"), ["Shows/Ep1.mkv", "Movies/Alien.mkv"]);
});

test("playlists can follow a folder, and can't be edited by hand while they do", async (t) => {
  const { call, login, store } = await start(t);
  await login();
  assert.equal((await call("/api/playlists/create", { name: "Films", folder: "Movies" })).status, 200);
  assert.deepEqual(store.playlistItems("Films"), ["Movies/Alien.mkv", "Movies/Heat.mkv"]);
  assert.equal((await call("/api/playlist?name=Films")).json.folder, "Movies");
  assert.equal((await call("/api/playlists/create", { name: "None", folder: "Nope" })).status, 400);

  for (const [path, body] of [
    ["items", { name: "Films", items: [] }],
    ["append", { name: "Films", paths: ["Shows/Ep1.mkv"] }],
    ["import", { name: "Films", text: "Shows/Ep1.mkv", replace: true }],
  ] as const) {
    const r = await call(`/api/playlists/${path}`, body);
    assert.equal(r.status, 409, path);
    assert.match(r.json.error, /follows the folder "Movies"/);
  }

  await call("/api/playlists/folder", { name: "Films", folder: null });
  assert.equal((await call("/api/playlists/append", { name: "Films", paths: ["Shows/Ep1.mkv"] })).status, 200);
  assert.deepEqual((await call("/api/playlists/folder", { name: "Films", folder: "Shows" })).json, { videos: 1 });
  assert.deepEqual(store.playlistItems("Films"), ["Shows/Ep1.mkv"]);
  assert.equal((await call("/api/playlists")).json.playlists[0].folder, "Shows");
});
