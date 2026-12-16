// File system helpers for the vault. Synchronous on purpose: vaults are local
// folders, and keeping the model synchronous keeps the save/reconcile logic
// identical to the Mac app's. Writes are atomic (temp file + rename), and
// renames retry briefly because Windows antivirus, the search indexer and
// sync clients often hold files open for a moment.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number) {
  Atomics.wait(sleeper, 0, 0, ms);
}

/** Runs `operation`, retrying for up to ~1 s on errors Windows raises while another process holds the file. */
export function withRetry<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 10 || !RETRYABLE.has(code)) throw error;
      sleepSync(15 * (attempt + 1));
    }
  }
}

/** Reads a file as UTF-8. Invalid bytes become U+FFFD instead of failing. */
export function readText(file: string): string {
  return fs.readFileSync(file).toString("utf8");
}

export function exists(file: string): boolean {
  return fs.existsSync(file);
}

export function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export interface WriteOptions {
  /** Fail with EEXIST instead of replacing an existing file. */
  withoutOverwriting?: boolean;
}

/**
 * Writes `data` atomically: to a hidden temp file beside the target, then
 * renamed over it, so other apps and sync tools never see half a file.
 * Parent folders are created as needed.
 */
export function writeAtomic(file: string, data: string | Uint8Array, options: WriteOptions = {}): void {
  const folder = path.dirname(file);
  fs.mkdirSync(folder, { recursive: true });
  if (options.withoutOverwriting) {
    // Exclusive create: either we make the file or it already existed.
    fs.writeFileSync(file, data, { flag: "wx" });
    return;
  }
  const temp = path.join(folder, `.${path.basename(file)}.${randomUUID().slice(0, 8)}.holocron-tmp`);
  fs.writeFileSync(temp, data);
  try {
    withRetry(() => fs.renameSync(temp, file));
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Leave it; it's hidden and harmless.
    }
    throw error;
  }
}

/** Moves a file or folder. The destination's parent must exist. */
export function move(from: string, to: string): void {
  withRetry(() => fs.renameSync(from, to));
}

/** Copies a file or folder, never replacing an existing destination. */
export function copy(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
}

export function mkdirp(folder: string): void {
  fs.mkdirSync(folder, { recursive: true });
}

/** Removes a folder only if it's empty; returns whether it was removed. */
export function removeIfEmpty(folder: string): boolean {
  try {
    fs.rmdirSync(folder);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      try {
        fs.chmodSync(folder, 0o777);
        fs.rmdirSync(folder);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * Whether `file` is inside `root` (not `root` itself), following symlinks
 * and junctions on both sides. Compared case-insensitively on Windows.
 */
export function isInside(root: string, file: string): boolean {
  const realRoot = realpathOrSelf(root);
  let real = realpathOrSelf(file);
  if (real === file) {
    // The file may not exist yet: resolve its nearest existing parent.
    const parent = realpathOrSelf(path.dirname(file));
    real = path.join(parent, path.basename(file));
  }
  const rel = path.relative(realRoot, real);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function realpathOrSelf(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

function existsLstat(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Clears read-only attributes on `target` and its descendants without
 * following symlinks or junctions, so Windows `unlink`/`rmdir` won't fail
 * with `EPERM` on read-only files or directories.
 */
export function makeWritable(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(target, 0o777);
    } catch {
      // Best-effort; removal below will report if it still fails.
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      makeWritable(path.join(target, entry.name));
    }
    return;
  }
  try {
    fs.chmodSync(target, 0o666);
  } catch {
    // Best-effort; removal below will report if it still fails.
  }
}

/**
 * Recursively removes `target`, clearing read-only attributes on directories
 * and descendants first and retrying on transient Windows file locks.
 */
export function removeTree(target: string): void {
  if (!existsLstat(target)) return;
  makeWritable(target);
  withRetry(() => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (RETRYABLE.has(code)) makeWritable(target);
      throw error;
    }
  });
}

/**
 * Moves items to the Recycle Bin. Electron's `shell.trashItem` doesn't say
 * where an item went, so for Undo a copy is kept in a staging folder and
 * restored from there; the copy is removed when the Undo offer expires.
 */
export interface Trash {
  /** Trashes `file`; returns a function that restores it, or null if it can't be restored. */
  trash(file: string): Promise<(() => void) | null>;
}

export interface TrashOptions {
  /** Called when best-effort staging cleanup fails. Defaults to `console.warn`. */
  onError?: (message: string, error: unknown) => void;
  /** How long a staged Undo copy is kept before cleanup, in milliseconds. Defaults to 60 000. */
  cleanupDelay?: number;
}

function quarantineTarget(stagingRoot: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stagingRoot}.quarantine-${stamp}-${randomUUID().slice(0, 8)}`;
}

export function createTrash(stagingRoot: string, trashItem: (file: string) => Promise<void>, options: TrashOptions = {}): Trash {
  const root = path.resolve(stagingRoot);
  const cleanupDelay = options.cleanupDelay ?? 60_000;
  const report = (message: string, error: unknown) => {
    try {
      if (options.onError) options.onError(message, error);
      else console.warn(message, error);
    } catch {
      // Reporting a cleanup failure must never fail the app.
    }
  };
  const removeSafely = (target: string, context: string) => {
    try {
      removeTree(target);
    } catch (error) {
      report(context, error);
    }
  };

  // Staged copies from earlier sessions are stale. Cleanup is best-effort:
  // never let a locked or read-only staging tree abort app startup, and
  // quarantine it aside if deletion still fails so future launches stay clean.
  if (existsLstat(root)) {
    try {
      removeTree(root);
    } catch (error) {
      if (existsLstat(root)) {
        const quarantined = quarantineTarget(root);
        try {
          move(root, quarantined);
          report(`Couldn’t clear stale trash staging folder; quarantined it to ${quarantined}`, error);
        } catch (quarantineError) {
          report(`Couldn’t clear stale trash staging folder (${root})`, error);
          report(`Couldn’t quarantine stale trash staging folder to ${quarantined}`, quarantineError);
        }
      } else {
        report(`Couldn’t clear stale trash staging folder (${root})`, error);
      }
    }
  }

  return {
    async trash(file) {
      let staged: string | null = path.join(root, randomUUID(), path.basename(file));
      try {
        copy(file, staged);
      } catch {
        staged = null; // still trash it, just without Undo
      }
      try {
        await trashItem(file);
      } catch (error) {
        if (staged) removeSafely(path.dirname(staged), "Couldn’t remove staged trash copy after failed delete");
        throw error;
      }
      if (!staged) return null;
      const stagedCopy = staged;
      // Undo is offered for a few seconds; keep the copy a little longer.
      const cleanup = setTimeout(
        () => removeSafely(path.dirname(stagedCopy), "Couldn’t remove expired trash staging copy"),
        cleanupDelay,
      );
      cleanup.unref?.();
      return () => {
        clearTimeout(cleanup);
        mkdirp(path.dirname(file));
        if (fs.existsSync(file)) throw Object.assign(new Error(`“${path.basename(file)}” already exists.`), { code: "EEXIST" });
        move(stagedCopy, file);
        removeSafely(path.dirname(stagedCopy), "Couldn’t remove trash staging folder after Undo");
      };
    },
  };
}
