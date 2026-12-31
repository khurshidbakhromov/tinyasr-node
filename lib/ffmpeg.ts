import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { access, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TinyAsrError } from "./errors.js";

/** How much of what ffmpeg says is kept. */
const STDERR = 4096;
const windows = process.platform === "win32";

/** A file in a private folder of its own, which `remove` deletes. */
export interface Temporary {
  path: string;
  remove(): Promise<void>;
}

function isProgram(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!windows) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Absolute path of ffmpeg: `FFMPEG_PATH`, or the first in an absolute folder of `PATH`. Never the current folder or a
 * relative entry, so that a program planted among downloaded files is not run.
 */
export function findFfmpeg(): string | undefined {
  const env = process.env;
  if (env.FFMPEG_PATH) {
    const path = resolve(env.FFMPEG_PATH);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    throw new TinyAsrError("ERR_AUDIO", `FFMPEG_PATH is set to ${path}, and there is no such file`);
  }
  const all = env.PATH ?? env.Path ?? "";
  // a quoted entry may contain a semicolon; "\folder" depends on the current drive, so a drive or a server is needed
  const folders = windows
    ? (all.match(/(?:"[^"]*"|[^;"])+/g) ?? []).map(d => d.replaceAll('"', "")).filter(d => /^([a-z]:[\\/]|[\\/]{2})/i.test(d))
    : all.split(":").filter(d => d.startsWith("/"));
  return folders.map(d => join(d, windows ? "ffmpeg.exe" : "ffmpeg")).find(isProgram);
}

/** Temporary folders in use, each with the ffmpeg writing into it. */
const folders = new Map<string, ChildProcess | undefined>();
/** On Windows a file cannot be deleted while it is open, by ffmpeg that is ending or by a virus scanner. */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };

/** Synchronous, so that cleanUpSync knows of every folder there is. */
function makeFolder(): string {
  const dir = mkdtempSync(join(resolve(tmpdir()), "tinyasr-"));
  folders.set(dir, undefined);
  return dir;
}

async function removeFolder(dir: string): Promise<void> {
  try {
    await rm(dir, REMOVE);
    folders.delete(dir);
  } catch {
    // left for cleanUpSync
  }
}

/** Removes the temporary folders still in use, for a process that must exit at once. */
export function cleanUpSync(): void {
  for (const child of folders.values()) child?.kill("SIGKILL");
  // rmSync does not wait on Windows for a killed process to let go of its files, whatever maxRetries says
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let n = 1; folders.size && n <= 40; n++) {
    for (const dir of folders.keys()) {
      try {
        rmSync(dir, REMOVE);
        folders.delete(dir);
      } catch {}
    }
    if (folders.size) Atomics.wait(pause, 0, 0, 50);
  }
}

/** Saves all that comes from a stream, which cannot be read twice or from its end. After a failure nothing is left. */
export async function save(from: Readable, signal?: AbortSignal): Promise<Temporary> {
  signal?.throwIfAborted();
  const dir = makeFolder(), path = join(dir, "input");
  try {
    const file = createWriteStream(path);
    await pipeline(from, file, { signal });
    if (!file.bytesWritten) throw new TinyAsrError("ERR_AUDIO", "it is empty");
  } catch (e) {
    await removeFolder(dir);
    throw e;
  }
  return { path, remove: () => removeFolder(dir) };
}

async function checkInput(path: string): Promise<void> {
  let why: string;
  try {
    const s = await stat(path);
    if (s.isDirectory()) why = "it is a folder";
    else {
      // opening a pipe would wait for its writer
      if (s.isFile()) await (await open(path)).close();
      else await access(path, constants.R_OK);
      return;
    }
  } catch (e) {
    why = (e as NodeJS.ErrnoException).code === "ENOENT" ? "there is no such file" : (e as Error).message;
  }
  throw new TinyAsrError("ERR_AUDIO", why);
}

/** The last lines of what ffmpeg said, as one. */
export function lastWords(stderr: string): string {
  const lines = stderr
    .split(/[\r\n]+/)
    .map(l => l.replace(/ @ (0x)?[0-9a-f]+\]/gi, "]").replace(/[\x00-\x1f\x7f]+/g, " ").trim())
    .filter(l => l && !l.startsWith("To ignore this"));
  return lines.slice(-3).join("; ").slice(-500);
}

/**
 * Converts an audio or video file to a 16 kHz mono 16-bit WAV file. After a failure or an abort nothing is left. The
 * errors do not name the file.
 */
export async function convert(input: string, signal?: AbortSignal): Promise<Temporary> {
  signal?.throwIfAborted();
  // absolute and behind "file:", so that a name is never taken for an option or a URL
  const from = resolve(input);
  await checkInput(from);
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    throw new TinyAsrError(
      "ERR_AUDIO",
      "this format needs ffmpeg, which was not found; " +
        "install it (https://ffmpeg.org/download.html) or convert the file to WAV",
    );
  }
  signal?.throwIfAborted();
  const fail = (why: string, cause?: unknown) => new TinyAsrError("ERR_AUDIO", why, { cause });
  let dir: string;
  try {
    dir = makeFolder();
  } catch (e) {
    throw fail((e as Error).message, e);
  }
  const path = join(dir, "audio.wav");
  let stderr = "";
  try {
    const args = ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", `file:${from}`];
    args.push("-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le");
    args.push("-rf64", "auto", "-f", "wav", path);
    let error: Error | undefined;
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    folders.set(dir, child);
    const kill = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", kill, { once: true });
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (stderr = (stderr + s).slice(-STDERR)));
    child.on("error", e => (error ??= e));
    // "close" comes when it has exited, also after an error
    const [code, killed] = await new Promise<[number | null, NodeJS.Signals | null]>(done => {
      child.on("close", (code, killed) => done([code, killed]));
    });
    signal?.removeEventListener("abort", kill);
    folders.set(dir, undefined);
    signal?.throwIfAborted();
    if (error) throw fail(`${ffmpeg} did not run: ${error.message}`, error);
    if (killed) throw fail(`ffmpeg was killed by ${killed}`);
    if (code !== 0) {
      if (/matches no streams/.test(stderr)) throw fail("it has no audio track");
      throw fail(`ffmpeg failed: ${lastWords(stderr) || `exit code ${code}`}`);
    }
  } catch (e) {
    await removeFolder(dir);
    signal?.throwIfAborted();
    // spawn itself throws for some files that are not programs
    throw e instanceof TinyAsrError ? e : fail(`${ffmpeg} did not run: ${(e as Error).message}`, e);
  }
  return { path, remove: () => removeFolder(dir) };
}
