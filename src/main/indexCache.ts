// A copy of every note's text from the last session, so opening a vault
// doesn't read thousands of files again (NFR-03). Each entry remembers the
// file's size and modification time; a note is only taken from the cache
// when both still match, otherwise it's read from disk as before. The cache
// is a convenience, never a source of truth: a missing or broken cache just
// means a slower first index.
//
// One JSON file per vault in userData/index-cache/<hash of root>.json,
// written atomically a little after the index changes and when the vault
// closes.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeAtomic } from "./fsx";

const FORMAT = 1;
/** How long after the last index change the cache is written. */
export const WRITE_DELAY = 5_000;

export interface CachedNote {
  size: number;
  mtime: number;
  text: string;
}

interface CacheFile {
  format: number;
  root: string;
  notes: Record<string, CachedNote>;
}

/** Where a vault's cache lives inside `folder`. */
export function cacheFile(folder: string, root: string): string {
  const hash = createHash("sha1").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 16);
  return path.join(folder, `${hash}.json`);
}

export class IndexCache {
  private notes = new Map<string, CachedNote>();
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private writing = false;
  private disposed = false;
  private readonly file: string;

  constructor(
    folder: string,
    private readonly root: string,
  ) {
    this.file = cacheFile(folder, root);
    this.load();
  }

  /** How many notes the cache holds (for tests). */
  get size(): number {
    return this.notes.size;
  }

  private load() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return; // No cache yet, or unreadable: start empty.
    }
    const cache = parsed as Partial<CacheFile> | null;
    if (!cache || cache.format !== FORMAT || cache.root !== this.root || !cache.notes || typeof cache.notes !== "object") return;
    for (const [notePath, entry] of Object.entries(cache.notes)) {
      if (entry && typeof entry.size === "number" && typeof entry.mtime === "number" && typeof entry.text === "string") {
        this.notes.set(notePath, entry);
      }
    }
  }

  /**
   * The cached text of `path` if the file at `file` still has the same size
   * and modification time, else null (the caller reads the file).
   */
  textIfCurrent(notePath: string, file: string): string | null {
    return this.lookup(notePath, file).text;
  }

  /** Single-stat cache lookup: returns the cached text when current, plus the `fs.Stats` for reuse on a miss. */
  lookup(notePath: string, file: string): { text: string | null; stat: fs.Stats | null } {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return { text: null, stat: null };
    }
    const entry = this.notes.get(notePath);
    if (entry && stat.size === entry.size && stat.mtimeMs === entry.mtime) {
      return { text: entry.text, stat };
    }
    return { text: null, stat };
  }

  /** Remembers the text just read from `file` (reuses `knownStat` when already fetched). */
  remember(notePath: string, file: string, text: string, knownStat?: fs.Stats | null) {
    let stat = knownStat ?? null;
    if (!stat) {
      try {
        stat = fs.statSync(file);
      } catch {
        return;
      }
    }
    const entry = this.notes.get(notePath);
    if (entry && entry.size === stat.size && entry.mtime === stat.mtimeMs && entry.text === text) return;
    this.notes.set(notePath, { size: stat.size, mtime: stat.mtimeMs, text });
    this.markDirty();
  }

  forget(notePath: string) {
    if (this.notes.delete(notePath)) this.markDirty();
  }

  /** Drops entries for notes that no longer exist. */
  keepOnly(paths: Iterable<string>) {
    const keep = new Set(paths);
    for (const notePath of [...this.notes.keys()]) {
      if (!keep.has(notePath)) this.forget(notePath);
    }
  }

  private markDirty() {
    this.dirty = true;
    this.timer ??= setTimeout(() => void this.flushAsync(), WRITE_DELAY);
  }

  /** Non-blocking background write so periodic flushes don't stall the main thread on disk I/O. */
  private async flushAsync() {
    this.timer = null;
    if (!this.dirty || this.writing || this.disposed) return;
    this.dirty = false;
    this.writing = true;
    const data: CacheFile = { format: FORMAT, root: this.root, notes: Object.fromEntries(this.notes) };
    const tmp = path.join(path.dirname(this.file), `.${path.basename(this.file)}.${process.pid}.${Date.now()}.tmp`);
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify(data), "utf8");
      if (this.disposed) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        return;
      }
      await fs.promises.rename(tmp, this.file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      console.warn("Couldn’t write the index cache:", error);
    } finally {
      this.writing = false;
      if (this.dirty && !this.disposed) this.timer ??= setTimeout(() => void this.flushAsync(), WRITE_DELAY);
    }
  }

  /** Writes the cache synchronously now if it changed (used on vault close). Errors are swallowed. */
  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    const data: CacheFile = { format: FORMAT, root: this.root, notes: Object.fromEntries(this.notes) };
    try {
      writeAtomic(this.file, JSON.stringify(data));
    } catch (error) {
      console.warn("Couldn’t write the index cache:", error);
    }
  }

  /** Stops the pending write (the vault is closing; `flush` first if it should be kept). */
  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
