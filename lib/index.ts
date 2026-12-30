import { EventEmitter } from "node:events";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import native from "../native.cjs";
import type { Canceller as NativeCanceller, NativeModel, NativeStream, Settings, StreamEvent } from "../native.cjs";
import { type DownloadOptions, getFiles } from "./download.js";
import { TinyAsrError, type TinyAsrErrorCode } from "./errors.js";
import { findPack, languages, matchLanguage } from "./languages.js";
import { DETECTOR, PARAGRAPHS, VAD } from "./models.js";

export type { DownloadOptions, Progress } from "./download.js";
export { TinyAsrError, type TinyAsrErrorCode } from "./errors.js";
export { languages } from "./languages.js";

/** A recognized word, with its punctuation. */
export interface Word {
  /** With a paragraph model, the line breaks between paragraphs are words too: `"\n"` or `"\n\n"`. */
  text: string;
  /** Seconds from the start of the audio. */
  start: number;
  /** Seconds from the start of the audio. */
  end: number;
  /** Written without a space before it (Chinese characters, Khmer syllables, line breaks). See {@link joinWords}. */
  join: boolean;
}

export interface Transcript {
  text: string;
  words: Word[];
  /** The model's code of the language, e.g. `"en"` or `"uz-Latn"`. */
  language: string;
  /** Length of the audio in seconds. */
  duration: number;
}

export interface ModelFiles {
  /** Path of the recognizer, an uncompressed `.tzf` file. */
  model: string | URL;
  /** Path of Silero VAD, an uncompressed `silero_vad.onnx`. */
  vad: string | URL;
  /** Path of the paragraph model, an uncompressed `tinypar.tpar`. With it, texts over ~300 characters get paragraphs. */
  paragraphs?: string | URL | undefined;
}

export interface ModelOptions extends DownloadOptions {
  /** Also the paragraph model (0.7 MB), so that texts over ~300 characters get paragraphs. */
  paragraphs?: boolean | undefined;
}

export interface LoadOptions extends ModelOptions {
  /** Most threads one recognition may use. Default: 4, or the number of CPU cores if there are fewer. */
  threads?: number | undefined;
}

export interface RecognitionOptions {
  /**
   * The one language to recognize: a code of {@link Model.languages}, or a tag that means one of them ("en-US", "uz").
   * Default: the one the model was loaded for, or its only one.
   */
  language?: string | undefined;
  /** Names and rare words to expect. Words the model already writes as one token cannot be boosted and are ignored. */
  phrases?: readonly string[] | undefined;
  /** How strongly to favor `phrases`; too high a value makes the model hear them where they are not. Default: 1.3. */
  phraseScore?: number | undefined;
  /** Beam width of the full-context pass, 1 (fastest) to 64. Default: 4. `phrases` need at least 2. */
  beam?: number | undefined;
  /** Sample rate of raw samples in Hz, 4000 to 384000. Default: 16000. WAV files give their own. */
  sampleRate?: number | undefined;
  /** Cancels the recognition; its promise then rejects with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/** Audio of a recording, see {@link Model.transcribe}. */
export type AudioInput = string | URL | Uint8Array | Float32Array | Int16Array;

export interface StreamOptions extends RecognitionOptions {
  /** Save CPU on slow machines: re-decodes the open sentence less often. */
  lowCpu?: boolean | undefined;
}

/** Final words. */
export interface Segment {
  text: string;
  words: Word[];
}

/** Words that may still change. */
export interface Draft {
  /** `open` and `tail` together. */
  text: string;
  /** From the full-context pass: the likelier ones to stay. */
  open: Word[];
  /** The newest words, from the streaming pass. */
  tail: Word[];
}

export interface Pause {
  /** Seconds from the start of the audio. */
  at: number;
  /** How likely the speaker has finished the sentence, 0 to 1. */
  probability: number;
}

export type StreamEvents = {
  /** The words not final yet. Replaces the previous draft; also sent, empty, when there are none left. */
  partial: [draft: Draft];
  /** Final words, to append to the earlier ones. */
  commit: [segment: Segment];
  /** All final words again, now in paragraphs: replaces every earlier commit. Only at the end, with a paragraph model. */
  replace: [segment: Segment];
  /** The speaker paused. */
  pause: [pause: Pause];
};

/** Errors of the addon start with their kind (src/lib.rs, `Fail`). */
function named(e: unknown): unknown {
  const m = e instanceof Error ? /^(MODEL|LANGUAGE|AUDIO|CLOSED|ENGINE): ([^]*)$/.exec(e.message) : null;
  return m ? new TinyAsrError(`ERR_${m[1]}` as TinyAsrErrorCode, m[2]!) : e;
}

function call<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw named(e);
  }
}

/** The text of words: a space before each, but where it is written without. */
export function joinWords(words: readonly Word[]): string {
  let text = "";
  for (const w of words) text += (text && !w.join ? " " : "") + w.text;
  return text;
}

function integer(name: string, value: number | undefined, min: number, max: number): number | undefined {
  if (value !== undefined && !(Number.isInteger(value) && value >= min && value <= max)) {
    throw new RangeError(`${name} must be a whole number from ${min} to ${max}, got ${value}`);
  }
  return value;
}

function pathOf(name: string, path: unknown): string {
  if (path instanceof URL) return fileURLToPath(path);
  if (typeof path === "string" && path) return path;
  throw new TypeError(`${name} must be a path or a file: URL`);
}

function audioOf(input: AudioInput): string | Uint8Array | Float32Array | Int16Array {
  return input instanceof Uint8Array || input instanceof Float32Array || input instanceof Int16Array
    ? input
    : pathOf("input, if not audio data,", input);
}

const threadsOf = (o: { threads?: number | undefined }) =>
  integer("threads", o.threads, 1, 256) ?? Math.min(4, availableParallelism());
const rateOf = (o: { sampleRate?: number | undefined }) => integer("sampleRate", o.sampleRate, 4000, 384000) ?? 16000;

/** Runs a call of the addon that a signal can stop. */
function cancellable<T>(signal: AbortSignal | undefined, f: (c: NativeCanceller) => Promise<T>): Promise<T> {
  const canceller = new native.Canceller();
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      canceller.cancel();
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    (async () => f(canceller))()
      .then(resolve, e => reject(named(e)))
      .finally(() => signal?.removeEventListener("abort", abort));
  });
}

function settings(model: Model, o: StreamOptions): Settings {
  const { phrases, phraseScore, lowCpu } = o;
  const beam = integer("beam", o.beam, 1, 64);
  const sampleRate = rateOf(o);
  if (o.language !== undefined && typeof o.language !== "string") throw new TypeError("language must be a string");
  if (phrases !== undefined && !(Array.isArray(phrases) && phrases.every(p => typeof p === "string"))) {
    throw new TypeError("phrases must be an array of strings");
  }
  if (phraseScore !== undefined && !(Number.isFinite(phraseScore) && phraseScore > 0)) {
    throw new RangeError(`phraseScore must be a number above 0, got ${phraseScore}`);
  }
  const language = o.language === undefined ? model.language : matchLanguage(model.languages, o.language);
  if (language === undefined) {
    const what = o.language === undefined ? "give the language to recognize" : `the model does not have "${o.language}"`;
    throw new TinyAsrError("ERR_LANGUAGE", `${what}; its languages: ${model.languages.join(", ")}`);
  }
  return { language, beam, phrases: phrases && [...phrases], phraseScore, sampleRate, lowCpu };
}

function packOf(name: string) {
  const found = findPack(name);
  if (!found) throw new TinyAsrError("ERR_LANGUAGE", `there is no model for "${name}"; languages: ${languages.join(", ")}`);
  return found;
}

/**
 * Downloads what {@link loadModel} needs for a language (~35 MB), if it is not there yet, and gives the paths. For
 * images and machines that are to work offline later.
 */
export async function downloadModel(language: string, options: ModelOptions = {}): Promise<ModelFiles> {
  if (typeof language !== "string") throw new TypeError("language must be a string");
  const { pack } = packOf(language);
  const [model, vad, paragraphs] = await getFiles([pack, VAD, ...(options.paragraphs ? [PARAGRAPHS] : [])], options);
  return { model: model!, vad: vad!, paragraphs };
}

/**
 * Loads a model. It takes ~100 MB of memory until {@link Model.close} or garbage collection.
 *
 * `source`: a language ("en", "pt-BR", see {@link languages}), whose model is downloaded on first use and kept; the
 * name of a model of several languages ("en-es-it-pt"); or the paths of files of your own, which need no network.
 */
export async function loadModel(source: string | ModelFiles, options: LoadOptions = {}): Promise<Model> {
  const threads = threadsOf(options);
  const byName = typeof source === "string";
  const files = byName ? await downloadModel(source, options) : source;
  const model = pathOf("model", files?.model);
  const vad = pathOf("vad", files.vad);
  const paragraphs = files.paragraphs === undefined ? undefined : pathOf("paragraphs", files.paragraphs);
  options.signal?.throwIfAborted();
  let loaded: NativeModel;
  try {
    loaded = await native.loadModel(model, vad, paragraphs, threads);
  } catch (e) {
    throw named(e);
  }
  return new Model(loaded, byName ? packOf(source).language : undefined);
}

export interface DetectorFiles {
  /** Path of tinylid, an uncompressed `tinylid.bin`. */
  detector: string | URL;
  /** Path of Silero VAD, an uncompressed `silero_vad.onnx`. */
  vad: string | URL;
}

export interface DetectOptions extends DownloadOptions {
  /**
   * The languages it can be. The fewer, the surer the answer; of variants that only differ in writing ("uz-Latn",
   * "uz-Cyrl"), the first one given is the answer. Default: {@link languages}.
   */
  candidates?: readonly string[] | undefined;
  /** Sample rate of raw samples in Hz, 4000 to 384000. Default: 16000. WAV files give their own. */
  sampleRate?: number | undefined;
  /** Most threads to use. Default: 4, or the number of CPU cores if there are fewer. */
  threads?: number | undefined;
  /** Files of your own instead of the downloaded ones. */
  files?: DetectorFiles | undefined;
}

export interface DetectedLanguage {
  /** One of the candidates, or its code in {@link languages}: what {@link loadModel} takes. */
  language: string;
  /** How likely it is among the candidates, 0 to 1. Low if the speech is in none of them. */
  probability: number;
}

/** Downloads what {@link detectLanguage} needs (6 MB), if it is not there yet, and gives the paths. */
export async function downloadDetector(options: DownloadOptions = {}): Promise<DetectorFiles> {
  const [detector, vad] = await getFiles([DETECTOR, VAD], options);
  return { detector: detector!, vad: vad! };
}

/**
 * Tells which language is spoken, from the minute after the speech starts; `null` if there is no speech. Its model is
 * downloaded on first use. `input` is as for {@link Model.transcribe}.
 */
export async function detectLanguage(input: AudioInput, options: DetectOptions = {}): Promise<DetectedLanguage | null> {
  const { candidates = languages, signal } = options;
  const threads = threadsOf(options);
  const sampleRate = rateOf(options);
  if (!Array.isArray(candidates) || !candidates.length || !candidates.every(c => typeof c === "string" && c.trim())) {
    throw new TypeError("candidates must be an array of at least one language");
  }
  const codes = candidates.map(c => matchLanguage(languages, c) ?? c);
  const given = audioOf(input);
  // the download gives the caller time to change the samples
  const audio = typeof given === "string" || options.files ? given : given.slice();
  const files = options.files ?? (await downloadDetector(options));
  const detector = pathOf("files.detector", files.detector);
  const vad = pathOf("files.vad", files.vad);
  return cancellable(signal, c => native.detectLanguage(detector, vad, audio, sampleRate, codes, threads, c));
}

/** Loaded models. Any number of transcriptions and streams can run on one at the same time. */
export class Model {
  /** Codes of the languages this model recognizes. */
  readonly languages: readonly string[];
  /** The language used when none is given: the one the model was loaded for, or its only one. */
  readonly language: string | undefined;
  readonly #native: NativeModel;

  /** @internal Use {@link loadModel}. */
  constructor(model: NativeModel, language: string | undefined) {
    this.#native = model;
    this.languages = Object.freeze(model.languages());
    this.language = language ?? (this.languages.length === 1 ? this.languages[0] : undefined);
  }

  /**
   * Transcribes a whole recording.
   *
   * `input`: the path or `file:` URL of a WAV file, the bytes of one, or raw mono samples (`Float32Array` in -1 to 1,
   * or `Int16Array`) at `sampleRate`. A file is read as it is decoded, so its length does not matter for memory.
   */
  async transcribe(input: AudioInput, options: RecognitionOptions = {}): Promise<Transcript> {
    const s = settings(this, options);
    const audio = audioOf(input);
    const { words, duration } = await cancellable(options.signal, c => this.#native.transcribe(audio, s, c));
    return { text: joinWords(words), words, language: s.language, duration };
  }

  /** Starts a live recognition. */
  stream(options: StreamOptions = {}): LiveStream {
    options.signal?.throwIfAborted();
    const s = settings(this, options);
    return new LiveStream(
      call(() => this.#native.stream(s)),
      s,
      options.signal,
    );
  }

  /** Frees the memory once what still runs on the model has ended. The model cannot be used afterwards. */
  close(): void {
    this.#native.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/**
 * A live recognition: give it audio with {@link push}, listen to its events, end it with {@link finish} for the whole
 * text or {@link close} to drop it.
 */
export class LiveStream extends EventEmitter<StreamEvents> {
  /** The model's code of the language. */
  readonly language: string;
  readonly #native: NativeStream;
  readonly #sampleRate: number;
  readonly #signal: AbortSignal | undefined;
  #words: Word[] = [];
  #samples = 0;
  #closed = false;
  #finished: Promise<Transcript> | undefined;

  /** @internal Use {@link Model.stream}. */
  constructor(stream: NativeStream, s: Settings, signal: AbortSignal | undefined) {
    super();
    this.language = s.language;
    this.#native = stream;
    this.#sampleRate = s.sampleRate;
    this.#signal = signal;
    signal?.addEventListener("abort", this.#abort, { once: true });
  }

  readonly #abort = (): void => this.close();

  /**
   * Adds mono samples (`Float32Array` in -1 to 1, or `Int16Array`), any number of them; ~100 ms at a time is a good
   * size. They are copied. Resolves when they have been recognized and their events sent: await it when the audio can
   * come faster than real time, or it piles up in memory. After {@link finish} or {@link close} it does nothing.
   */
  async push(samples: Float32Array | Int16Array): Promise<void> {
    if (!(samples instanceof Float32Array || samples instanceof Int16Array)) {
      throw new TypeError("samples must be a Float32Array or an Int16Array");
    }
    if (this.#closed || this.#finished) return;
    this.#samples += samples.length;
    await this.#run(() => this.#native.push(samples));
  }

  /** Ends the audio. Resolves, after the last events, to everything recognized, and closes the stream. */
  finish(): Promise<Transcript> {
    return (this.#finished ??= this.#finish());
  }

  async #finish(): Promise<Transcript> {
    try {
      if (!this.#closed) await this.#run(() => this.#native.finish());
      if (this.#closed) {
        this.#signal?.throwIfAborted();
        throw new TinyAsrError("ERR_CLOSED", "the stream was closed before it finished");
      }
    } finally {
      this.close();
    }
    const words = this.#words;
    return { text: joinWords(words), words, language: this.language, duration: this.#samples / this.#sampleRate };
  }

  /** Stops at once: no more events, and audio not recognized yet is dropped. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#signal?.removeEventListener("abort", this.#abort);
    this.#native.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  async #run(f: () => Promise<StreamEvent[]>): Promise<void> {
    let events: StreamEvent[];
    try {
      events = await f();
    } catch (e) {
      if (this.#closed) return; // what was waiting when the stream was closed
      throw named(e);
    }
    // before any listener runs: one that throws must not cost the transcript its words
    for (const { kind, words = [] } of events) {
      if (kind === "commit") this.#words.push(...words);
      if (kind === "replace") this.#words = [...words];
    }
    for (const e of events) {
      if (this.#closed) return; // also by a listener
      this.#send(e);
    }
  }

  #send({ kind, words = [], open = [], tail = [], at = 0, p = 0 }: StreamEvent): void {
    switch (kind) {
      case "commit":
        this.emit("commit", { text: joinWords(words), words });
        break;
      case "replace":
        this.emit("replace", { text: joinWords(words), words });
        break;
      case "partial":
        this.emit("partial", { text: joinWords([...open, ...tail]), open, tail });
        break;
      case "eou":
        this.emit("pause", { at, probability: p });
        break;
    }
  }
}
