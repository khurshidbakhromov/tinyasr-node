// The microphone, through ffmpeg. For the command only.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { TinyAsrError } from "./errors.js";
import { findFfmpeg, lastWords } from "./ffmpeg.js";

export interface Device {
  /** What --device takes. */
  name: string;
  description?: string;
}

/** The names in what `ffmpeg -f dshow -list_devices true` says. */
export function parseDshow(text: string): Device[] {
  const devices: Device[] = [];
  let audio = false; // before ffmpeg 5 the kinds had headings
  for (const line of text.split(/\r?\n/)) {
    const heading = /\] DirectShow (audio|video) devices/.exec(line);
    if (heading) audio = heading[1] === "audio";
    const found = /\]\s+"(.+)"(?: \(([a-z, ]+)\))?$/.exec(line);
    if (found && !line.includes("Alternative name") && (found[2]?.includes("audio") ?? audio)) devices.push({ name: found[1]! });
  }
  return devices;
}

/** The names in what `ffmpeg -f avfoundation -list_devices true` says. */
export function parseAvfoundation(text: string): Device[] {
  const [, audio = ""] = text.split(/AVFoundation audio devices:/);
  // since ffmpeg 9.1 their ids follow, which are no part of the names
  return [...audio.matchAll(/^\[[^\]]*\] \[\d+\] (.+?)(?:  \[uid:.*)?\r?$/gm)].map(m => ({ name: m[1]! }));
}

/** The names in what `ffmpeg -sources` says; the default one first. */
export function parseSources(text: string): Device[] {
  const found = [...text.matchAll(/^(\*?)\s+(\S+) \[(.*)\](?: \([^()]*\))?\r?$/gm)];
  found.sort((a, b) => b[1]!.length - a[1]!.length);
  return found.map(m => ({ name: m[2]!, description: m[3]! }));
}

function ffmpegPath(): string {
  const path = findFfmpeg();
  if (path) return path;
  throw new TinyAsrError(
    "ERR_AUDIO",
    "the microphone needs ffmpeg, which was not found; install it (https://ffmpeg.org/download.html)",
  );
}

function ask(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { windowsHide: true, timeout: 20_000, maxBuffer: 2 ** 24 };
    // it fails after listing, as there is no input
    execFile(ffmpegPath(), ["-nostdin", "-hide_banner", ...args], options, (e, stdout, stderr) => {
      if (e && typeof e.code === "string") reject(e);
      else resolve(`${stdout}\n${stderr}`);
    });
  });
}

export async function devices(): Promise<Device[]> {
  switch (process.platform) {
    case "win32":
      return parseDshow(await ask(["-list_devices", "true", "-f", "dshow", "-i", "dummy"]));
    case "darwin":
      return parseAvfoundation(await ask(["-f", "avfoundation", "-list_devices", "true", "-i", ""]));
    default: {
      const pulse = parseSources(await ask(["-sources", "pulse"]));
      if (pulse.length) return pulse;
      // without the plugins, which are no devices
      return parseSources(await ask(["-sources", "alsa"])).filter(d => d.name === "default" || d.name.includes("CARD="));
    }
  }
}

/** The ffmpeg inputs to try, one after another. */
async function inputs(device: string | undefined): Promise<{ args: string[]; name: string }[]> {
  switch (process.platform) {
    case "win32": {
      const name = device ?? (await devices())[0]?.name; // there is no default to ask for
      if (name === undefined) throw new TinyAsrError("ERR_AUDIO", "no microphone was found");
      return [{ args: ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${name}`], name }];
    }
    case "darwin":
      return [{ args: ["-f", "avfoundation", "-i", `:${device ?? "default"}`], name: device ?? "default" }];
    default:
      return ["pulse", "alsa"].map(f => ({ args: ["-f", f, "-i", device ?? "default"], name: device ?? "default" }));
  }
}

export interface Recording {
  /** Raw samples: 16 kHz, mono, s16le. */
  audio: Readable;
  /** Why the audio ended, if not because of `stop`. */
  failure(): string | undefined;
  /** Whether much less sound came than time went by in the first seconds. Undefined until that is known. */
  lossy(): boolean | undefined;
  /** The device recorded from. */
  name: string;
  /** Ends the recording; what was recorded still comes. */
  stop(): void;
}

/** Bytes in a second of the audio. */
export const SECOND = 32_000;

/** Starts to record. Resolves when there is sound. */
export async function record(device: string | undefined, signal: AbortSignal): Promise<Recording> {
  const ffmpeg = ffmpegPath();
  const failures: string[] = [];
  for (const { args, name } of await inputs(device)) {
    signal.throwIfAborted();
    const output = ["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-flush_packets", "1", "-f", "s16le", "-"];
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", ...args, ...output], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const result = await started(child, signal);
    if (typeof result !== "string") return { ...result, name };
    failures.push(result);
  }
  signal.throwIfAborted();
  throw new TinyAsrError("ERR_AUDIO", `cannot record: ${[...new Set(failures)].join("; ")}`);
}

/** Resolves when ffmpeg gives sound, or to what it said if it ends without any. */
function started(child: ChildProcess, signal: AbortSignal): Promise<Omit<Recording, "name"> | string> {
  return new Promise(resolve => {
    // holds hours: if ffmpeg had to wait for the recognition, sound would be lost
    const audio = new PassThrough({ highWaterMark: 2 ** 30 });
    let bytes = 0, since = 0, lossy: boolean | undefined;
    let said = "", stopped = false, failure: string | undefined, error: Error | undefined;
    const stop = () => {
      stopped = true;
      child.kill();
    };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", e => (error = e));
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (said = (said + s).slice(-4096)));
    child.stdout!.on("data", (chunk: Buffer) => {
      const now = performance.now(), seconds = (now - (since ||= now)) / 1000;
      bytes += chunk.length;
      if (seconds >= 4) lossy ??= bytes / SECOND < 0.7 * seconds;
      audio.write(chunk);
      resolve({ audio, stop, failure: () => failure, lossy: () => lossy });
    });
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      const why = error?.message ?? (lastWords(said) || `ffmpeg ended with exit code ${code}`);
      resolve(why);
      // the Ctrl+C of a terminal goes to ffmpeg too, which may end before this process has seen it
      setTimeout(() => {
        if (!stopped) failure = why;
        audio.end();
      }, 100);
    });
  });
}
