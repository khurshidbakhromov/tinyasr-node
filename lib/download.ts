import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { TinyAsrError } from "./errors.js";
import { REPO, REVISION, type RemoteFile } from "./models.js";

export interface Progress {
  /** Bytes downloaded so far. Goes back if a broken download is tried again. */
  loaded: number;
  /** Bytes to download, of all the files that were missing. */
  total: number;
}

export interface DownloadOptions {
  /**
   * Folder the models are kept in. Default: the environment variable `TINYASR_CACHE`, or `tinyasr` in the user's cache
   * folder (`%LOCALAPPDATA%`, `~/Library/Caches`, `$XDG_CACHE_HOME` or `~/.cache`).
   */
  cacheDir?: string | URL | undefined;
  /** Never use the network: fail with `ERR_DOWNLOAD` if a file is not in the folder. */
  offline?: boolean | undefined;
  /** Called as the download goes on; not at all if nothing is missing. */
  onProgress?: ((progress: Progress) => void) | undefined;
  /** Cancels the download; the promise then rejects with the signal's reason. */
  signal?: AbortSignal | undefined;
}

const TRIES = 3;
/** Unfinished files older than this were left by a process that was killed. */
const STALE_MS = 24 * 3600 * 1000;

function cacheFolder(dir: string | URL | undefined): string {
  if (dir instanceof URL) return fileURLToPath(dir);
  if (dir !== undefined && (typeof dir !== "string" || !dir)) throw new TypeError("cacheDir must be a path or a file: URL");
  const env = process.env;
  if (dir ?? env.TINYASR_CACHE) return resolve((dir ?? env.TINYASR_CACHE)!);
  const base =
    process.platform === "win32"
      ? env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Caches")
        : env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "tinyasr");
}

/** The hash is in the name, so a file of another version is another file. */
function nameOf(f: RemoteFile): string {
  const [, name, ext] = /^(.*)\.(\w+)\.gz$/.exec(f.file)!;
  return `${name}-${f.sha256.slice(0, 12)}.${ext}`;
}

async function isThere(path: string, f: RemoteFile): Promise<boolean> {
  try {
    return (await stat(path)).size === f.unpacked;
  } catch {
    return false;
  }
}

/** Files being downloaded by this process: a second call for one waits and then finds it. */
const active = new Map<string, Promise<unknown>>();

/** Paths of the unpacked files, in the same order; downloads the ones that are missing. */
export async function getFiles(files: readonly RemoteFile[], options: DownloadOptions): Promise<string[]> {
  const { offline, onProgress, signal } = options;
  const dir = cacheFolder(options.cacheDir);
  signal?.throwIfAborted();
  const all = files.map(file => ({ file, path: join(dir, nameOf(file)) }));
  const there = await Promise.all(all.map(({ file, path }) => isThere(path, file)));
  const missing = all.filter((_, i) => !there[i]);
  if (missing.length && offline) {
    throw new TinyAsrError("ERR_DOWNLOAD", `not downloaded yet, and offline is set: ${missing.map(m => m.path).join(", ")}`);
  }
  if (missing.length) {
    // one that fails, or a listener that throws, stops the others
    const stop = new AbortController();
    const either = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const loaded = missing.map(() => 0);
    const total = missing.reduce((n, { file }) => n + file.size, 0);
    const done = missing.map(async ({ file, path }, i) => {
      const progress = (n: number) => {
        loaded[i] = n;
        if (!either.aborted) onProgress?.({ loaded: loaded.reduce((a, b) => a + b), total });
      };
      try {
        await getFile(file, path, dir, progress, either);
      } catch (e) {
        stop.abort(e);
      }
    });
    await Promise.all(done);
    either.throwIfAborted();
  }
  return all.map(a => a.path);
}

async function getFile(f: RemoteFile, path: string, dir: string, progress: (n: number) => void, signal: AbortSignal) {
  for (let other; (other = active.get(path)); ) {
    const over = new AbortController();
    const aborted = sleep(2 ** 31 - 1, undefined, { signal: AbortSignal.any([signal, over.signal]), ref: false });
    await Promise.race([other, aborted]).finally(() => over.abort());
  }
  // claimed before anything is awaited, or two calls could both begin
  const mine = (async () => {
    if (await isThere(path, f)) progress(f.size);
    else await download(f, path, dir, progress, signal);
  })();
  active.set(
    path,
    mine.then(
      () => active.delete(path),
      () => active.delete(path),
    ),
  );
  await mine;
}

/** A reason to try again. */
class Unreliable extends Error {}

async function download(f: RemoteFile, path: string, dir: string, progress: (n: number) => void, signal: AbortSignal) {
  // like Hugging Face's own tools; the hashes hold whatever the server
  const host = (process.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, "");
  const url = `${host}/${REPO}/resolve/${REVISION}/models/${f.file}`;
  try {
    await mkdir(dir, { recursive: true });
    await removeStale(dir);
    for (let n = 1; ; n++) {
      try {
        return await attempt(url, f, path, progress, signal);
      } catch (e) {
        if (!(e instanceof Unreliable) || n === TRIES || signal.aborted) throw e;
        await sleep(500 * n * n, undefined, { signal });
      }
    }
  } catch (e) {
    signal.throwIfAborted();
    if (e instanceof ListenerError) throw e.cause;
    throw new TinyAsrError("ERR_DOWNLOAD", `cannot download ${url} to ${path}: ${why(e)}`, { cause: e });
  }
}

class ListenerError extends Error {}

async function attempt(url: string, f: RemoteFile, path: string, progress: (n: number) => void, signal: AbortSignal) {
  // identity: the file is gzipped, and must arrive so
  const r = await fetch(url, { signal, headers: { "accept-encoding": "identity" } }).catch(e => {
    throw new Unreliable(why(e), { cause: e });
  });
  if (!r.ok || !r.body) {
    await r.body?.cancel();
    const failure = `the server answered ${r.status} ${r.statusText}`.trim();
    throw r.status >= 500 || r.status === 429 || r.status === 408 ? new Unreliable(failure) : new Error(failure);
  }
  const part = `${path}.${randomBytes(6).toString("hex")}.part`;
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _, next) {
      hash.update(chunk);
      size += chunk.length;
      if (size > f.size) return next(new Error(`it is longer than the ${f.size} bytes expected`));
      try {
        progress(size);
      } catch (e) {
        return next(new ListenerError("", { cause: e }));
      }
      next(null, chunk);
    },
  });
  const out = createWriteStream(part, { flags: "wx", flush: true });
  const closed = new Promise<void>(resolve => out.once("close", resolve));
  try {
    try {
      const body = Readable.fromWeb(r.body as import("node:stream/web").ReadableStream);
      await pipeline(body, count, createGunzip(), out, { signal });
      await closed; // on disk, before it gets its name
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code?.startsWith("Z_") && code !== "Z_BUF_ERROR") throw new Error(`it is not the model (${why(e)})`, { cause: e });
      // cut short: the connection broke
      if (size < f.size && !(e instanceof ListenerError) && !isDisk(e)) throw new Unreliable(why(e), { cause: e });
      throw e;
    }
    if (size !== f.size || hash.digest("hex") !== f.sha256) throw new Error("its content is not what it should be (wrong SHA-256)");
    await putInPlace(part, path, f);
  } finally {
    // when cancelled early it is still being opened, and would come into being after it was removed
    out.destroy();
    await closed;
    await rm(part, { force: true });
  }
}

/** On Windows a virus scanner may hold a new file for a moment, and another process may use the one already there. */
async function putInPlace(part: string, path: string, f: RemoteFile) {
  for (let n = 1; ; n++) {
    try {
      return await rename(part, path);
    } catch (e) {
      if (await isThere(path, f)) return;
      if (n === 10) throw e;
      await sleep(100);
    }
  }
}

async function removeStale(dir: string) {
  for (const name of await readdir(dir)) {
    if (!/-[0-9a-f]{12}\.\w+\.[0-9a-f]{12}\.part$/.test(name)) continue;
    const path = join(dir, name);
    const s = await stat(path).catch(() => undefined);
    if (s && Date.now() - s.mtimeMs > STALE_MS) await rm(path, { force: true }).catch(() => {});
  }
}

function isDisk(e: unknown): boolean {
  return /^(ENOSPC|EACCES|EPERM|EROFS|EDQUOT|EIO|EMFILE|ENFILE|ENOENT)$/.test((e as NodeJS.ErrnoException | undefined)?.code ?? "");
}

/** fetch says "fetch failed" and keeps what happened in `cause`. */
function why(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause as NodeJS.ErrnoException | undefined;
  return (e instanceof TypeError && (cause?.message || cause?.code)) || e.message;
}
