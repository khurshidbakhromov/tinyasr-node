import { EventEmitter } from "node:events";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import native from "../native.cjs";
import type { NativeModel, NativeStream, Settings, StreamEvent } from "../native.cjs";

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

export interface LoadOptions {
  /** Most threads one recognition may use. Default: 4, or the number of CPU cores if there are fewer. */
  threads?: number | undefined;
}

export interface RecognitionOptions {
  /**
   * The one language to recognize: a code of {@link Model.languages}, or a plain language the model has variants of.
   * May be left out if the model has a single language.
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

/**
 * What went wrong:
 * - `ERR_MODEL`: a model file is missing or not valid
 * - `ERR_LANGUAGE`: the model does not have the language, or none was given
 * - `ERR_AUDIO`: the audio cannot be read
 * - `ERR_CLOSED`: the model or stream was closed
 * - `ERR_ENGINE`: the engine failed
 */
export type TinyAsrErrorCode = "ERR_MODEL" | "ERR_LANGUAGE" | "ERR_AUDIO" | "ERR_CLOSED" | "ERR_ENGINE";

export class TinyAsrError extends Error {
  override readonly name = "TinyAsrError";
  readonly code: TinyAsrErrorCode;

  constructor(code: TinyAsrErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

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

function settings(model: NativeModel, o: StreamOptions): Settings {
  const { language, phrases, phraseScore, lowCpu } = o;
  const beam = integer("beam", o.beam, 1, 64);
  const sampleRate = integer("sampleRate", o.sampleRate, 4000, 384000) ?? 16000;
  if (language !== undefined && typeof language !== "string") throw new TypeError("language must be a string");
  if (phrases !== undefined && !(Array.isArray(phrases) && phrases.every(p => typeof p === "string"))) {
    throw new TypeError("phrases must be an array of strings");
  }
  if (phraseScore !== undefined && !(Number.isFinite(phraseScore) && phraseScore > 0)) {
    throw new RangeError(`phraseScore must be a number above 0, got ${phraseScore}`);
  }
  const all = call(() => model.languages());
  const code = call(() => model.resolveLanguage(language ?? (all.length === 1 ? all[0]! : "")));
  return { language: code, beam, phrases: phrases && [...phrases], phraseScore, sampleRate, lowCpu };
}

/** Loads the model files. The models take ~100 MB of memory until {@link Model.close} or garbage collection. */
export async function loadModel(files: ModelFiles, options: LoadOptions = {}): Promise<Model> {
  const model = pathOf("model", files?.model);
  const vad = pathOf("vad", files.vad);
  const paragraphs = files.paragraphs === undefined ? undefined : pathOf("paragraphs", files.paragraphs);
  const threads = integer("threads", options.threads, 1, 256) ?? Math.min(4, availableParallelism());
  try {
    return new Model(await native.loadModel(model, vad, paragraphs, threads));
  } catch (e) {
    throw named(e);
  }
}

/** Loaded models. Any number of transcriptions and streams can run on one at the same time. */
export class Model {
  /** Codes of the languages this model recognizes. */
  readonly languages: readonly string[];
  readonly #native: NativeModel;

  /** @internal Use {@link loadModel}. */
  constructor(model: NativeModel) {
    this.#native = model;
    this.languages = Object.freeze(model.languages());
  }

  /**
   * Transcribes a whole recording.
   *
   * `input`: the path or `file:` URL of a WAV file, the bytes of one, or raw mono samples (`Float32Array` in -1 to 1,
   * or `Int16Array`) at `sampleRate`. A file is read as it is decoded, so its length does not matter for memory.
   */
  async transcribe(
    input: string | URL | Uint8Array | Float32Array | Int16Array,
    options: RecognitionOptions = {},
  ): Promise<Transcript> {
    const { signal } = options;
    const s = settings(this.#native, options);
    const audio =
      input instanceof Uint8Array || input instanceof Float32Array || input instanceof Int16Array
        ? input
        : pathOf("input, if not audio data,", input);
    signal?.throwIfAborted();
    const canceller = new native.Canceller();
    const run = async (): Promise<Transcript> => {
      try {
        const { words, duration } = await this.#native.transcribe(audio, s, canceller);
        return { text: joinWords(words), words, language: s.language, duration };
      } catch (e) {
        throw named(e);
      }
    };
    if (!signal) return run();
    return new Promise((resolve, reject) => {
      const abort = () => {
        canceller.cancel();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      run()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /** Starts a live recognition. */
  stream(options: StreamOptions = {}): LiveStream {
    options.signal?.throwIfAborted();
    const s = settings(this.#native, options);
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
