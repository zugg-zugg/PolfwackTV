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

/** All paths are relative to the media folder and use forward slashes. */
export class Library {
  readonly root: string;
  files: string[] = [];

  constructor(root: string) {
    this.root = root;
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

  async scan(): Promise<string[]> {
    const entries = await readdir(this.root, { recursive: true, withFileTypes: true });
    this.files = entries
      .filter((e) => !e.isDirectory() && !e.name.startsWith("."))
      .filter((e) => VIDEO.has(extname(e.name).toLowerCase()))
      .map((e) => relative(this.root, join(e.parentPath, e.name)).split(sep).join("/"))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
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
