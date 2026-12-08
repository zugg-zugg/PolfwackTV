import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";

const VIDEO = new Set(
  ".mkv .mp4 .m4v .avi .mov .wmv .webm .flv .mpg .mpeg .ts .m2ts .ogv .3gp".split(" "),
);

/** "Shows/Example S01E01.mkv" -> "Example S01E01" */
export const title = (path: string) => basename(path, extname(path));

/** Discord limits autocomplete values to 100 characters, so long paths need a short stand-in. */
export const fileId = (path: string) =>
  `id:${createHash("sha256").update(path).digest("hex").slice(0, 16)}`;

/** The videos inside a folder of the library, at any depth, in library order. */
export function inFolder(files: readonly string[], folder: string): string[] {
  const prefix = `${folder.replace(/\/+$/, "")}/`;
  return files.filter((f) => f.startsWith(prefix));
}

const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** All paths are relative to the media folder and use forward slashes. */
export class Library {
  readonly root: string;
  readonly #roots: () => readonly string[];
  files: string[] = [];
  /** Chosen folders that could not be read in the last scan. */
  unreadable: string[] = [];

  /** `roots`: the folders inside `root` to scan, chosen on the web page. Empty = all of it. */
  constructor(root: string, roots: () => readonly string[] = () => []) {
    this.root = root;
    this.#roots = roots;
  }

  absolute(path: string): string {
    return join(this.root, path);
  }

  /** False when the folder is missing or empty, which usually means an unmounted drive. */
  async available(): Promise<boolean> {
    try {
      return (await readdir(this.root)).length > 0;
    } catch {
      return false;
    }
  }

  /** Throws if nothing could be read. A chosen folder that is missing is skipped and listed in `unreadable`. */
  async scan(): Promise<string[]> {
    const roots = this.#roots();
    const found = new Set<string>();
    const unreadable: string[] = [];
    for (const dir of roots.length === 0 ? [""] : roots) {
      let entries;
      try {
        entries = await readdir(join(this.root, dir), { recursive: true, withFileTypes: true });
      } catch (error) {
        if (roots.length === 0) throw error;
        unreadable.push(dir);
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory() || e.name.startsWith(".") || !VIDEO.has(extname(e.name).toLowerCase())) continue;
        found.add(relative(this.root, join(e.parentPath, e.name)).split(sep).join("/"));
      }
    }
    if (roots.length > 0 && unreadable.length === roots.length) {
      throw new Error(`none of the library folders can be read: ${unreadable.join(", ")}`);
    }
    this.unreadable = unreadable;
    this.files = [...found].sort(byName);
    return this.files;
  }

  /** Files whose path contains every word of the text. */
  search(text: string): string[] {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return this.files.filter((f) => {
      const path = f.toLowerCase();
      return words.every((w) => path.includes(w));
    });
  }

  /**
   * Turns what someone typed or picked into library files. Only ever returns
   * scanned files, so input such as "../../etc/passwd" cannot reach the disk.
   */
  resolve(input: string): string[] {
    const exact = this.files.filter((f) => fileId(f) === input || f === input);
    return exact.length > 0 ? exact : this.search(input);
  }
}
