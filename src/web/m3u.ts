import { posix } from "node:path";
import { title } from "../core/library.ts";

/**
 * Where the media and playlist folders are as other programs see them, for
 * example /mnt/user/media on Unraid. Inside the container they are /media and
 * /playlists, which would mean nothing to VLC.
 */
export interface HostPaths {
  media?: string;
  playlists?: string;
}

/**
 * Playlist names that also work as file names on Linux and Windows. Discord can
 * create others; those are kept in the database but not written to the folder.
 */
export const validPlaylistName = (name: string) =>
  name.length >= 1 &&
  name.length <= 100 &&
  name === name.trim() &&
  !name.startsWith(".") &&
  !/[/\\:*?"<>|\u0000-\u001f]/.test(name);

/** The entries of an M3U or M3U8 file: every line that is not blank or a comment. */
export function parseM3u(text: string): string[] {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/**
 * Writes playlist entries as other programs need them. Paths are relative to the
 * playlist file when both host folders are known, which is what the M3U format
 * expects and keeps working over a network share. Otherwise they are absolute
 * host paths, or as a last resort paths inside the media folder.
 */
export function writeM3u(paths: string[], host: HostPaths): string {
  const location = (path: string) => {
    if (!host.media) return path;
    const absolute = posix.join(host.media, path);
    return host.playlists ? posix.relative(host.playlists, absolute) : absolute;
  };
  const lines = ["#EXTM3U"];
  for (const path of paths) {
    lines.push(`#EXTINF:-1,${title(path).replace(/[\r\n]/g, " ")}`, location(path));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Builds a function that turns an M3U entry into a library file, or undefined if
 * it is not in the library. It accepts the paths `writeM3u` writes, and also
 * `file://` URLs, Windows paths and other mount points: as a last resort, it
 * picks the library file whose path the entry ends with.
 */
export function entryResolver(files: string[], host: HostPaths) {
  const known = new Set(files);
  const byName = new Map<string, string[]>();
  for (const file of files) {
    const name = posix.basename(file).toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }

  const inside = (absolute: string) => {
    if (!host.media) return undefined;
    const root = host.media.replace(/\/+$/, "");
    return absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : undefined;
  };

  return (entry: string): string | undefined => {
    let path = entry;
    if (/^file:/i.test(path)) {
      try {
        path = decodeURIComponent(new URL(path).pathname);
        if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1); // file:///C:/...
      } catch {
        return undefined;
      }
    }
    path = path.replace(/\\/g, "/");
    const absolute = path.startsWith("/") || /^[A-Za-z]:\//.test(path);

    const candidates = absolute
      ? [inside(posix.normalize(path))]
      : [
          host.playlists ? inside(posix.join(host.playlists, path)) : undefined,
          posix.normalize(path).replace(/^\.\//, ""),
        ];
    for (const c of candidates) if (c !== undefined && known.has(c)) return c;

    // Same file name, and the entry ends with the library path.
    const lower = path.toLowerCase();
    const matches = (byName.get(posix.basename(lower)) ?? []).filter((file) => {
      const f = file.toLowerCase();
      return lower === f || lower.endsWith(`/${f}`);
    });
    matches.sort((a, b) => b.length - a.length);
    return matches[0];
  };
}

/** Resolves a whole file. */
export function resolveM3u(text: string, files: string[], host: HostPaths) {
  const resolve = entryResolver(files, host);
  const entries = parseM3u(text);
  const paths: string[] = [];
  for (const entry of entries) {
    const path = resolve(entry);
    if (path !== undefined) paths.push(path);
  }
  return { paths, entries: entries.length, missing: entries.length - paths.length };
}
