#!/usr/bin/env node
// The command line tool. Results go to stdout, everything else to stderr.
import { createReadStream, readFileSync } from "node:fs";
import { lstat, mkdir, open, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { parseArgs } from "node:util";
import { TinyAsrError } from "./errors.js";
import { cleanUpSync, convert, findFfmpeg, save, type Temporary } from "./ffmpeg.js";
import type { Model, Progress, Transcript, Word } from "./index.js";
import { findPack, languages } from "./languages.js";
import type { Encoding, Output } from "./listen.js";
import { SECOND, devices, record, type Recording } from "./microphone.js";
import { toSrt, toVtt } from "./subtitles.js";

const HELP = `Usage: tinyasr <command> [options]

Commands:
  transcribe <file...>     write what is said in audio or video files; - reads one from stdin
  listen -l <language>     write what is said in live audio: the microphone (--mic) or raw mono samples from stdin
  devices                  list the microphones
  detect <file...>         tell which language is spoken
  download <language...>   download models, to use them offline later
  languages                list the codes of the languages

WAV files are read directly, others with ffmpeg, which must be installed (in PATH, or its path in FFMPEG_PATH).

Options of transcribe, listen and detect:
  -l, --language <codes>   the language, or several to detect among: en or en,es,de (default: detect among all);
                           listen needs one
  -f, --format <format>    text (default), json, or the subtitles srt and vtt; detect has text and json
  -o, --output <path>      write to a file, or for several inputs into a folder
      --force              overwrite existing files
      --threads <n>        most threads to use (default: up to 4)

Options of transcribe and listen:
      --phrase <text>      a name or rare word to expect; may be repeated
      --phrase-score <n>   how strongly to favor the phrases (default: 1.3)
      --beam <n>           1 (fastest) to 64 (default: 4)
      --paragraphs         split long texts into paragraphs; not for listen

Options of listen:
      --mic                record from the microphone; needs ffmpeg
      --device <name>      which microphone, a name from tinyasr devices
      --rate <hz>          samples in a second (default: 16000)
      --encoding <name>    s16le (default) or f32le
      --low-cpu            for slow machines: fewer drafts

Options of download:
      --detector           also the language detector; no language is then needed
      --paragraphs         also the paragraph model

Options of transcribe, listen, detect and download:
      --cache-dir <path>   where the models are kept
      --offline            never use the network
      --quiet              only results and errors

      --help, -h           show this
      --version            show the version
`;

const OPTIONS = {
  language: { type: "string", short: "l" },
  format: { type: "string", short: "f" },
  output: { type: "string", short: "o" },
  force: { type: "boolean" },
  phrase: { type: "string", multiple: true },
  "phrase-score": { type: "string" },
  beam: { type: "string" },
  threads: { type: "string" },
  paragraphs: { type: "boolean" },
  mic: { type: "boolean" },
  device: { type: "string" },
  rate: { type: "string" },
  encoding: { type: "string" },
  "low-cpu": { type: "boolean" },
  detector: { type: "boolean" },
  "cache-dir": { type: "string" },
  offline: { type: "boolean" },
  quiet: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

const parsed = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true });
type Values = ReturnType<typeof parsed>["values"];

/** Wrong usage: exit code 2. So are the library's TypeError and RangeError, which mean an option value is wrong. */
class UsageError extends Error {}
const isUsage = (e: unknown) => e instanceof UsageError || e instanceof TypeError || e instanceof RangeError;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Nobody reads stdout any more (`| head`). */
class PipeClosed extends Error {}

// without listeners a closed pipe would crash; print() is told of it too
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

function print(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, e => {
      if (!e) return resolve();
      const { code } = e as NodeJS.ErrnoException;
      reject(code === "EPIPE" || code === "EOF" ? new PipeClosed() : e);
    });
  });
}

/** The line of the download progress, or a draft, is not ended yet. */
let midLine = false;

function endLine(): void {
  if (midLine) process.stderr.write("\n");
  midLine = false;
}

function say(line: string): void {
  endLine();
  process.stderr.write(`${line}\n`);
}

function showProgress({ loaded, total }: Progress): void {
  const mb = (n: number) => (n / 1e6).toFixed(1);
  process.stderr.write(`\rdownloading ${mb(loaded)} of ${mb(total)} MB`);
  midLine = true;
  if (loaded >= total) endLine();
}

const interrupt = new AbortController();
/** What Ctrl+C does instead of an abort, once. */
let finishEarly: (() => void) | undefined;

function onInterrupt(): void {
  if (finishEarly) {
    const finish = finishEarly;
    finishEarly = undefined;
    return finish();
  }
  if (interrupt.signal.aborted) process.exit(130); // the second time: at once
  interrupt.abort();
}

function downloadOptions(o: Values) {
  return {
    cacheDir: o["cache-dir"],
    offline: o.offline,
    onProgress: process.stderr.isTTY && !o.quiet ? showProgress : undefined,
    signal: interrupt.signal,
  };
}

async function library() {
  try {
    return await import("./index.js");
  } catch (e) {
    throw new Error(`there is no addon for this system: ${messageOf(e).replace(/\s+/g, " ")}`);
  }
}

async function liveOutput() {
  await library(); // says what is wrong if there is no addon
  return import("./listen.js");
}

function number(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = value.trim() ? Number(value) : NaN;
  if (Number.isNaN(n)) throw new UsageError(`--${name} must be a number, got "${value}"`);
  return n;
}

/** The codes of -l, all of languages there is a model for. */
function languagesOf(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map(code => {
    const tag = code.trim();
    // the name of a model of several languages is found too, but is not a language
    if (!findPack(tag)?.language) throw new UsageError(`there is no language "${tag}"; see tinyasr languages`);
    return tag;
  });
}

interface Detection {
  file: string;
  language: string;
  probability: number;
}

interface Transcription {
  file: string;
  language: string;
  probability?: number | undefined;
  duration: number;
  text: string;
  words: Word[];
}

interface Format<T> {
  extension: string;
  /** What a file gets, and stdout if there is one input. */
  render(result: T): string;
  /** What stdout gets for the result number `index` of several inputs. Without it, they need --output. */
  listed?(result: T, index: number): string;
}

const line = (result: object) => JSON.stringify(result) + "\n";
const json: Format<object> = { extension: "json", render: line, listed: line };

const TRANSCRIPTION_FORMATS: Record<string, Format<Transcription>> = {
  text: {
    extension: "txt",
    render: t => t.text + "\n",
    listed: (t, i) => `${i ? "\n" : ""}== ${t.file} ==\n${t.text}\n`,
  },
  json,
  srt: { extension: "srt", render: t => toSrt(t.words) },
  vtt: { extension: "vtt", render: t => toVtt(t.words) },
};

const DETECTION_FORMATS: Record<string, Format<Detection>> = {
  text: { extension: "txt", render: d => d.language + "\n", listed: d => `${d.file}: ${d.language}\n` },
  json,
};

function formatOf<T>(formats: Record<string, Format<T>>, name = "text"): Format<T> {
  if (!Object.hasOwn(formats, name)) {
    throw new UsageError(`there is no format "${name}"; formats: ${Object.keys(formats).join(", ")}`);
  }
  return formats[name]!;
}

/** The file of each input, or nothing if results go to stdout. Refuses, before any work, to lose a file. */
async function outputsOf(files: string[], o: Values, extension: string): Promise<string[] | undefined> {
  const { output, force } = o;
  if (output === undefined) return undefined;
  if (!output) throw new UsageError("--output needs a path");
  const there = await stat(output).catch(() => undefined);
  const folder = files.length > 1 || there?.isDirectory() || /[\\/]$/.test(output);
  if (folder && there && !there.isDirectory()) throw new UsageError(`${output} is not a folder`);
  const paths = folder ? files.map(f => join(output, `${f === "-" ? "stdin" : parse(f).name}.${extension}`)) : [output];
  const keyOf = (path: string) => resolve(path).toLowerCase();
  const inputs = new Set(files.filter(f => f !== "-").map(keyOf));
  const taken = new Map<string, string>();
  for (const [i, path] of paths.entries()) {
    const key = keyOf(path), other = taken.get(key);
    if (inputs.has(key)) throw new UsageError(`${path} is one of the inputs`);
    if (other !== undefined) throw new UsageError(`${other} and ${files[i]} would both be written to ${path}`);
    taken.set(key, files[i]!);
    if (!force && (await lstat(path).catch(() => undefined))) {
      throw new UsageError(`${path} exists already; --force overwrites it`);
    }
  }
  return paths;
}

async function isWav(path: string): Promise<boolean> {
  const file = await open(path).catch(() => undefined);
  try {
    const head = (await file?.read(Buffer.alloc(12), 0, 12, 0))?.buffer.toString("latin1") ?? "";
    return /^(RIFF|RF64|BW64)[^]{4}WAVE$/.test(head);
  } catch {
    return false; // a folder; convert() says so
  } finally {
    await file?.close();
  }
}

/** Calls `recognize` with the path of a WAV file with the sound of `file`; "-" is stdin. */
async function withWav<T>(file: string, recognize: (path: string) => Promise<T>): Promise<T> {
  const made: Temporary[] = [];
  const make = async (making: Promise<Temporary>) => {
    const temporary = await making;
    made.push(temporary);
    return temporary.path;
  };
  const { signal } = interrupt;
  try {
    let path = file;
    const there = file === "-" ? undefined : await stat(file).catch(() => undefined);
    if (file === "-") path = await make(save(process.stdin, signal));
    // a pipe, as from <(command)
    else if (there && !there.isFile() && !there.isDirectory()) path = await make(save(createReadStream(file), signal));
    if (await isWav(path)) {
      try {
        return await recognize(path);
      } catch (e) {
        // an encoding that only ffmpeg knows
        if (!(e instanceof TinyAsrError && e.code === "ERR_AUDIO" && findFfmpeg())) throw e;
      }
    }
    return await recognize(await make(convert(path, signal)));
  } finally {
    for (const temporary of made) await temporary.remove();
  }
}

/** Runs `work` for one item after another; one that fails is reported, and the others still run. */
async function each(items: readonly string[], work: (item: string, index: number) => Promise<void>): Promise<void> {
  for (const [i, item] of items.entries()) {
    if (interrupt.signal.aborted) return;
    try {
      await work(item, i);
    } catch (e) {
      if (interrupt.signal.aborted) return;
      if (isUsage(e) || e instanceof PipeClosed) throw e;
      say(`tinyasr: ${item}: ${messageOf(e)}`);
      process.exitCode = 1;
    }
  }
}

/** Gets a result for each file and writes it to stdout or its file. */
async function results<T>(
  files: string[],
  o: Values,
  format: Format<T>,
  recognize: (path: string, file: string) => Promise<T>,
): Promise<void> {
  if (files.length > 1 && !format.listed && o.output === undefined) {
    throw new UsageError(`${format.extension} of several files needs --output, a folder for them`);
  }
  if (files.includes("-")) {
    if (files.indexOf("-") !== files.lastIndexOf("-")) throw new UsageError("- can be given only once");
    if (process.stdin.isTTY) throw new UsageError("- reads a recording from a pipe, and stdin is the terminal");
  }
  const outputs = await outputsOf(files, o, format.extension);
  let printed = 0;
  await each(files, async (file, i) => {
    const result = await withWav(file, path => recognize(path, file));
    if (outputs) {
      const path = outputs[i]!;
      if (files.length > 1 || path !== o.output) await mkdir(resolve(path, ".."), { recursive: true });
      await writeFile(path, format.render(result), { flag: o.force ? "w" : "wx" });
    } else {
      await print(files.length > 1 ? format.listed!(result, printed++) : format.render(result));
    }
  });
}

async function transcribe(files: string[], o: Values): Promise<void> {
  const format = formatOf(TRANSCRIPTION_FORMATS, o.format);
  const codes = languagesOf(o.language);
  const threads = number("threads", o.threads), beam = number("beam", o.beam);
  const phraseScore = number("phrase-score", o["phrase-score"]);
  const only = codes?.length === 1 ? codes[0] : undefined;
  let lib: Awaited<ReturnType<typeof library>> | undefined;
  let loaded: { language: string; model: Model } | undefined;
  try {
    await results(files, o, format, async (path, file) => {
      lib ??= await library();
      let language = only, probability: number | undefined;
      if (language === undefined) {
        const found = await lib.detectLanguage(path, { ...downloadOptions(o), candidates: codes, threads });
        if (!found) throw new Error("no speech found, so the language is not known; give it with -l");
        ({ language, probability } = found);
        if (!o.quiet) say(`${file}: language ${language} (${Math.round(probability * 100)}%)`);
      }
      if (loaded?.language !== language) {
        loaded?.model.close();
        loaded = undefined;
        const model = await lib.loadModel(language, { ...downloadOptions(o), paragraphs: o.paragraphs, threads });
        loaded = { language, model };
      }
      const options = { phrases: o.phrase, phraseScore, beam, signal: interrupt.signal };
      const t = await loaded.model.transcribe(path, options);
      return { file, language: t.language, probability, duration: t.duration, text: t.text, words: t.words };
    });
  } finally {
    loaded?.model.close();
  }
}

const SILENCE = {
  darwin: "allow the terminal to use it in System Settings > Privacy & Security > Microphone",
  win32: "is it muted, or not allowed in Settings > Privacy & security > Microphone?",
};

/** Passes the sound of the microphone on, and says once if it is only zeros, incomplete, or comes faster than it is recognized. */
async function* watched({ audio, lossy }: Recording, quiet?: boolean): AsyncGenerator<Buffer> {
  const warn = quiet ? () => {} : say;
  let zeros = 0, slow = false, lost = false; // bytes of zeros so far, or NaN after other sound
  // before Node 26 a chunk is all that waits, since then the rest is still in the stream
  for await (const chunk of audio as AsyncIterable<Buffer>) {
    zeros = chunk.every(b => !b) ? zeros + chunk.length : NaN;
    if (zeros >= 3 * SECOND) {
      zeros = NaN;
      const hint = SILENCE[process.platform as keyof typeof SILENCE] ?? "is it muted?";
      warn(`tinyasr: the microphone gives only silence; ${hint}`);
    }
    // elsewhere a device may pause, which is no loss
    if (!lost && process.platform === "darwin" && lossy()) {
      lost = true;
      warn("tinyasr: this ffmpeg loses some of the sound, so words will be missing; on macOS use ffmpeg 9.1 or newer");
    }
    if (!slow && chunk.length + audio.readableLength > 10 * SECOND) {
      slow = true;
      warn("tinyasr: this machine recognizes slower than you speak; try --low-cpu or --beam 1");
    }
    // in pieces, so that results do not wait for all of it
    for (let at = 0; at < chunk.length; at += SECOND) yield chunk.subarray(at, at + SECOND);
  }
}

/** Recognizes live audio until it ends or Ctrl+C, and writes each result as soon as there is one. */
async function listen(_: string[], o: Values): Promise<void> {
  const format = formatOf(TRANSCRIPTION_FORMATS, o.format), { extension } = format;
  const codes = languagesOf(o.language);
  if (codes?.length !== 1) throw new UsageError("listen needs one language, as -l en");
  const { ENCODINGS, samplesOf, tail, writeEvents, writeText } = await liveOutput();
  const encoding = (o.encoding ?? "s16le") as Encoding;
  if (!ENCODINGS.includes(encoding)) {
    throw new UsageError(`there is no encoding "${encoding}"; encodings: ${ENCODINGS.join(", ")}`);
  }
  const sampleRate = number("rate", o.rate), threads = number("threads", o.threads);
  const recognition = { phrases: o.phrase, phraseScore: number("phrase-score", o["phrase-score"]), beam: number("beam", o.beam) };
  if (o.mic) {
    if (o.rate !== undefined || o.encoding !== undefined) throw new UsageError("--rate and --encoding are for stdin, not --mic");
  } else {
    if (o.device !== undefined) throw new UsageError("--device needs --mic");
    if (process.stdin.isTTY) throw new UsageError("listen needs --mic, or raw samples from a pipe");
  }
  const path = (await outputsOf(["-"], o, extension))?.[0];
  const { loadModel } = await library();
  const model = await loadModel(codes[0]!, { ...downloadOptions(o), threads });
  let file: FileHandle | undefined;
  try {
    const stream = model.stream({ ...recognition, sampleRate, lowCpu: o["low-cpu"], signal: interrupt.signal });
    if (path !== undefined) {
      if (path !== o.output) await mkdir(resolve(path, ".."), { recursive: true });
      file = await open(path, o.force ? "w" : "wx");
    }
    let results = "", draft = "";
    const drafts = process.stderr.isTTY && !o.quiet;
    const out: Output = { write: text => (results += text), draft: text => (draft = text) };
    const flush = async () => {
      if (midLine) process.stderr.write("\r\x1b[K");
      midLine = false;
      const text = results;
      results = "";
      if (text) await (file ? file.appendFile(text) : print(text));
      if (!drafts || !draft) return;
      process.stderr.write(`\x1b[2m${tail(draft, (process.stderr.columns || 80) - 1)}\x1b[0m`);
      midLine = true;
    };
    let writeRest = () => {};
    if (extension === "txt") writeRest = writeText(stream, out);
    else if (extension === "json") writeEvents(stream, out);
    else stream.on("partial", ({ text }) => out.draft(text));

    let finishing = false;
    const mic = o.mic ? await record(o.device, interrupt.signal) : undefined;
    if (mic && !o.quiet) say(`listening to ${mic.name}; Ctrl+C ends it`);
    finishEarly = () => {
      finishing = true;
      if (mic) mic.stop();
      else process.stdin.destroy();
    };
    try {
      let first = true;
      for await (const samples of samplesOf(mic ? watched(mic, o.quiet) : process.stdin, encoding)) {
        const { buffer } = samples;
        if (first && Buffer.from(buffer, 0, Math.min(4, buffer.byteLength)).toString("latin1") === "RIFF") {
          throw new Error("stdin has a WAV file, not raw samples; use tinyasr transcribe -");
        }
        first = false;
        await stream.push(samples);
        await flush();
        if (finishing && !mic) break;
      }
    } catch (e) {
      if (!finishing) throw e; // else it says that stdin ended early
    }
    const t: Transcript = await stream.finish();
    draft = "";
    writeRest();
    if (extension === "json") out.write(line({ event: "end", ...t }));
    else if (extension !== "txt") out.write(format.render({ file: "-", ...t }));
    await flush();
    const failure = mic?.failure();
    if (failure) throw new Error(`the recording ended: ${failure}`);
  } finally {
    finishEarly = undefined;
    await file?.close();
    model.close();
  }
}

async function listDevices(): Promise<void> {
  const found = await devices();
  if (!found.length) throw new Error("no microphone was found");
  await print(found.map(d => `${d.name}${d.description ? `\t${d.description}` : ""}\n`).join(""));
}

async function detect(files: string[], o: Values): Promise<void> {
  const format = formatOf(DETECTION_FORMATS, o.format);
  const candidates = languagesOf(o.language);
  const threads = number("threads", o.threads);
  let lib: Awaited<ReturnType<typeof library>> | undefined;
  await results(files, o, format, async (path, file) => {
    lib ??= await library();
    const found = await lib.detectLanguage(path, { ...downloadOptions(o), candidates, threads });
    if (!found) throw new Error("no speech found");
    return { file, language: found.language, probability: found.probability };
  });
}

async function download(names: string[], o: Values): Promise<void> {
  if (o.paragraphs && !names.length) throw new UsageError("--paragraphs needs a language");
  const unknown = names.find(n => !findPack(n));
  if (unknown !== undefined) throw new UsageError(`there is no language "${unknown}"; see tinyasr languages`);
  const lib = await library();
  await each(names, async name => {
    await lib.downloadModel(name, { ...downloadOptions(o), paragraphs: o.paragraphs });
  });
  if (o.detector) {
    await each(["detector"], async () => {
      await lib.downloadDetector(downloadOptions(o));
    });
  }
}

interface Command {
  options: readonly (keyof Values)[];
  /** What is wrong with the number of arguments, if something is. */
  wants(args: string[], o: Values): string | false;
  run(args: string[], o: Values): Promise<void>;
}

const MODELS = ["cache-dir", "offline", "quiet"] as const;
const INPUTS = ["language", "format", "output", "force", "threads", ...MODELS] as const;
const needsFile = (args: string[]) => !args.length && "give at least one file";

const COMMANDS: Record<string, Command> = {
  transcribe: {
    options: [...INPUTS, "phrase", "phrase-score", "beam", "paragraphs"],
    wants: needsFile,
    run: transcribe,
  },
  listen: {
    options: [...INPUTS, "phrase", "phrase-score", "beam", "mic", "device", "rate", "encoding", "low-cpu"],
    wants: args => args.length > 0 && "listen takes no files, only samples from stdin",
    run: listen,
  },
  devices: {
    options: [],
    wants: args => args.length > 0 && "devices takes no arguments",
    run: listDevices,
  },
  detect: { options: INPUTS, wants: needsFile, run: detect },
  download: {
    options: [...MODELS, "detector", "paragraphs"],
    wants: (args, o) => !args.length && !o.detector && "give at least one language, or --detector",
    run: download,
  },
  languages: {
    options: [],
    wants: args => args.length > 0 && "languages takes no arguments",
    run: () => print(languages.map(l => l + "\n").join("")),
  },
};

async function main(): Promise<void> {
  const { values, positionals } = parsed(process.argv.slice(2));
  if (values.help) return print(HELP);
  if (values.version) {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return print(`${version}\n`);
  }
  const [name, ...args] = positionals;
  if (name === undefined) {
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }
  if (!Object.hasOwn(COMMANDS, name)) throw new UsageError(`there is no command "${name}"`);
  const command = COMMANDS[name]!;
  const unused = (Object.keys(values) as (keyof Values)[]).find(o => !command.options.includes(o));
  if (unused) throw new UsageError(`${name} has no option --${unused}`);
  const wrong = command.wants(args, values);
  if (wrong) throw new UsageError(wrong);
  process.on("SIGINT", onInterrupt);
  process.on("exit", cleanUpSync);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      cleanUpSync();
      process.kill(process.pid, signal); // now without a listener: ends it as usual
    });
  }
  await command.run(args, values);
}

try {
  await main();
} catch (e) {
  if (!(e instanceof PipeClosed || interrupt.signal.aborted)) {
    say(`tinyasr: ${messageOf(e).replace(/\n/g, " ")}${isUsage(e) ? "\nTry 'tinyasr --help'." : ""}`);
    process.exitCode = isUsage(e) ? 2 : 1;
  }
}
if (interrupt.signal.aborted) {
  endLine();
  process.exitCode = 130;
}
