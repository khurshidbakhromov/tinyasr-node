import { joinWords, type LiveStream, type Word } from "./index.js";
import { CLOSING, SENTENCE, width } from "./subtitles.js";

/** A silence that ends a line, in seconds. */
const PAUSE = 1;

const DECODERS = {
  s16le: { bytes: 2, decode: (b: ArrayBuffer) => new Int16Array(b) },
  f32le: { bytes: 4, decode: (b: ArrayBuffer) => new Float32Array(b) },
};
export type Encoding = keyof typeof DECODERS;
export const ENCODINGS = Object.keys(DECODERS) as Encoding[];

/** Raw samples from chunks of bytes, which may end in the middle of a sample. */
export async function* samplesOf(chunks: AsyncIterable<Uint8Array>, encoding: Encoding) {
  const { bytes, decode } = DECODERS[encoding];
  let rest: Uint8Array = new Uint8Array(0);
  for await (const chunk of chunks) {
    const all = Buffer.concat([rest, chunk]), whole = all.length - (all.length % bytes);
    rest = all.subarray(whole);
    // a copy, because samples must begin at a multiple of their size
    if (whole) yield decode(new Uint8Array(all.subarray(0, whole)).buffer);
  }
}

/** Puts final words into lines: a line ends with a sentence or before a pause. */
export class Lines {
  #open: Word[] = [];

  /** The lines that the words complete. */
  add(words: readonly Word[]): string[] {
    const done: string[] = [];
    for (const [i, word] of words.entries()) {
      const last = this.#open.at(-1);
      if (last && word.start - last.end >= PAUSE) done.push(...this.end());
      this.#open.push(word);
      const next = words[i + 1];
      if (!(next?.join && CLOSING.test(next.text)) && SENTENCE.test(joinWords(this.#open.slice(-4)))) done.push(...this.end());
    }
    return done;
  }

  /** The line not complete yet. */
  get open(): readonly Word[] {
    return this.#open;
  }

  end(): string[] {
    const text = joinWords(this.#open).trim();
    this.#open = [];
    return text ? [text] : [];
  }
}

/** The end of a text that fits into so many columns. */
export function tail(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  const kept: string[] = [];
  let left = columns - 1; // for the "…"
  for (const c of [...text].reverse()) {
    if ((left -= width(c)) < 0) break;
    kept.unshift(c);
  }
  return `…${kept.join("")}`;
}

/** What `listen` shows and writes while the stream runs. */
export interface Output {
  /** Text for the results. */
  write(text: string): void;
  /** The line that may still change; empty when there is none. */
  draft(text: string): void;
}

/** Each final line of text as it is complete. Gives what writes the rest at the end. */
export function writeText(stream: LiveStream, out: Output): () => void {
  const lines = new Lines();
  const write = (done: string[]) => done.forEach(l => out.write(l + "\n"));
  stream.on("commit", ({ words }) => write(lines.add(words)));
  stream.on("partial", ({ open, tail }) => out.draft(joinWords([...lines.open, ...open, ...tail]).trim()));
  return () => write(lines.end());
}

/** Each event as a line of JSON. */
export function writeEvents(stream: LiveStream, out: Output): void {
  const write = (event: string, e: object) => out.write(JSON.stringify({ event, ...e }) + "\n");
  stream.on("partial", draft => write("partial", draft));
  stream.on("commit", segment => write("commit", segment));
  stream.on("pause", pause => write("pause", pause));
}
