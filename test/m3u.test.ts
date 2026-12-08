import assert from "node:assert/strict";
import { test } from "node:test";
import { entryResolver, parseM3u, resolveM3u, validPlaylistName, writeM3u } from "../src/web/m3u.ts";

const files = ["Movies/Alien (1979).mkv", "Shows/Show/S01E01.mkv", "Shows/Other/S01E01.mkv", "clip.mp4"];
const host = { media: "/mnt/user/media", playlists: "/mnt/user/media/playlists" };

test("reads entries, skipping comments, blank lines and a byte-order mark", () => {
  const text = "\uFEFF#EXTM3U\r\n#EXTINF:-1,Alien\r\nMovies/Alien (1979).mkv\r\n\r\n  clip.mp4  \n";
  assert.deepEqual(parseM3u(text), ["Movies/Alien (1979).mkv", "clip.mp4"]);
});

test("writes paths relative to the playlist file, and reads them back", () => {
  const text = writeM3u(["Movies/Alien (1979).mkv", "clip.mp4"], host);
  assert.equal(
    text,
    "#EXTM3U\n#EXTINF:-1,Alien (1979)\n../Movies/Alien (1979).mkv\n#EXTINF:-1,clip\n../clip.mp4\n",
  );
  assert.deepEqual(resolveM3u(text, files, host), {
    paths: ["Movies/Alien (1979).mkv", "clip.mp4"],
    entries: 2,
    missing: 0,
  });
});

test("falls back to absolute host paths, then to library paths", () => {
  assert.match(writeM3u(["clip.mp4"], { media: "/mnt/user/media" }), /\n\/mnt\/user\/media\/clip\.mp4\n/);
  assert.match(writeM3u(["clip.mp4"], {}), /\nclip\.mp4\n/);
});

test("understands the path forms other programs write", () => {
  const resolve = entryResolver(files, host);
  const cases: [string, string | undefined][] = [
    ["Movies/Alien (1979).mkv", "Movies/Alien (1979).mkv"], // relative to the media folder
    ["./clip.mp4", "clip.mp4"],
    ["../Movies/Alien (1979).mkv", "Movies/Alien (1979).mkv"], // relative to the playlist file
    ["/mnt/user/media/Shows/Show/S01E01.mkv", "Shows/Show/S01E01.mkv"],
    ["file:///mnt/user/media/Movies/Alien%20(1979).mkv", "Movies/Alien (1979).mkv"], // VLC
    ["file:///Z:/Movies/Alien%20(1979).mkv", "Movies/Alien (1979).mkv"], // VLC on Windows
    ["Z:\\Movies\\Alien (1979).mkv", "Movies/Alien (1979).mkv"],
    ["\\\\unraid\\media\\Shows\\Other\\S01E01.mkv", "Shows/Other/S01E01.mkv"], // network share
    ["/mnt/disk3/media/shows/show/s01e01.MKV", "Shows/Show/S01E01.mkv"], // another mount, other case
    ["S01E01.mkv", undefined], // two files have that name: don't guess
    ["Movies/Missing.mkv", undefined],
    ["../../etc/passwd", undefined],
  ];
  for (const [entry, expected] of cases) assert.equal(resolve(entry), expected, entry);
});

test("counts entries that are not in the library", () => {
  const result = resolveM3u("clip.mp4\nnope.mkv\n", files, host);
  assert.deepEqual(result, { paths: ["clip.mp4"], entries: 2, missing: 1 });
});

test("playlist names must work as file names", () => {
  for (const ok of ["Mix", "Friday night 2", "Café"]) assert.equal(validPlaylistName(ok), true, ok);
  for (const bad of ["", " Mix", ".hidden", "a/b", "a\\b", "a:b", "*", "x".repeat(101)]) {
    assert.equal(validPlaylistName(bad), false, bad);
  }
});
