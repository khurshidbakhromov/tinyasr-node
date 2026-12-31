import type { Word } from "./index.js";

const LINE = 42; // columns
const LONGEST = 7000; // ms, as all times here
const SHORTEST = 1000;
const PAUSE = 700;

const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18cff}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const NARROW = /[\p{M}\p{Cf}\u1160-\u11ff]/u; // takes no column
export const SENTENCE = /[.!?…‼⁇⁈⁉。！？｡．।॥؟۔։።፧។៕။།]["'”’“»«›‹)\]}」』】）］》〉〕｝]*$/u;
const CLAUSE = /[,;:，、；：､،؛፣၊—–]["'”’“»«›‹)\]}」』】）］》〉〕｝]*$/u;
/** A token of its own that must stay with the one before it. */
export const CLOSING = /^[.,!?;:%…‼⁇⁈⁉。！？｡．，、；：､।॥؟۔،؛։።፣፧។៕။၊།”’»›)\]}」』】）］》〉〕｝]+$/u;

/** Written without spaces: what the model calls a word may be a whole sentence. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Myanmar}\p{Script=Khmer}]/u;
const OPENING = /^[(\[{“‘«「『【（［《〈〔｛]+$/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** A word with the punctuation that follows it: never split. */
interface Unit {
  text: string;
  join: boolean;
  width: number;
  start: number;
  end: number;
}

interface Cue {
  lines: string[];
  start: number;
  end: number;
}

/** Columns in a terminal or a subtitle. */
export function width(text: string): number {
  let n = 0;
  for (const c of text) n += NARROW.test(c) ? 0 : WIDE.test(c) ? 2 : 1;
  return n;
}

const gap = (u: Unit) => (u.join ? 0 : 1);

/** The word itself or, if it is too long for a cue and has no spaces, the words in it, with times by their width. */
function pieces(w: Word): Word[] {
  const all = width(w.text);
  if ((all <= LINE && (w.end - w.start) * 1000 <= LONGEST) || !UNSPACED.test(w.text)) return [w];
  const parts: Word[] = [];
  let text = "", before = 0;
  const at = (columns: number) => w.start + ((w.end - w.start) * columns) / all;
  for (const { segment } of segmenter.segment(w.text)) {
    text += segment;
    if (OPENING.test(segment)) continue; // stays with what follows
    const after = before + width(text);
    parts.push({ text, start: at(before), end: at(after), join: parts.length > 0 || w.join });
    before = after;
    text = "";
  }
  if (text) parts.push({ text, start: at(before), end: w.end, join: true });
  return parts;
}

/** The units of each paragraph, with times that never go back. */
function paragraphs(words: readonly Word[]): Unit[][] {
  const all: Unit[][] = [[]];
  let from = 0;
  for (const w of words.flatMap(pieces)) {
    const text = w.text.replace(/\s*[\r\n]\s*/g, " ").trim();
    if (!text) {
      if (w.text.includes("\n")) all.push([]);
      continue;
    }
    from = Math.max(from, Math.round(w.start * 1000));
    const end = Math.max(from, Math.round(w.end * 1000));
    const units = all[all.length - 1]!;
    const last = units[units.length - 1];
    if (last && w.join && CLOSING.test(text)) {
      last.text += text;
      last.width += width(text);
      last.end = Math.max(last.end, end);
    } else units.push({ text, join: w.join, width: width(text), start: from, end });
  }
  return all;
}

/** Splits after each unit for which `after` says so. */
function split(units: Unit[], after: (u: Unit, next: Unit) => boolean): Unit[][] {
  const parts: Unit[][] = [];
  let from = 0;
  units.forEach((u, i) => {
    const next = units[i + 1];
    if (next && !after(u, next)) return;
    parts.push(units.slice(from, i + 1));
    from = i + 1;
  });
  return parts;
}

const total = (units: Unit[]) => units.reduce((n, u, i) => n + u.width + (i ? gap(u) : 0), 0);

/** Where to start the second line (0: one line is enough), or nothing if two lines are not. */
function breakAt(units: Unit[]): number | undefined {
  const all = total(units);
  if (all <= LINE) return 0;
  let best: number | undefined, uneven = Infinity, first = 0;
  for (let i = 1; i < units.length; i++) {
    first += units[i - 1]!.width + (i > 1 ? gap(units[i - 1]!) : 0);
    const second = all - first - gap(units[i]!);
    if (first <= LINE && second <= LINE && Math.abs(first - second) < uneven) {
      best = i;
      uneven = Math.abs(first - second);
    }
  }
  return best;
}

const endOf = (units: Unit[]) => units.reduce((t, u) => Math.max(t, u.end), 0);

const fits = (units: Unit[]) =>
  units.length === 1 || (endOf(units) - units[0]!.start <= LONGEST && total(units) <= 2 * LINE + 1 && breakAt(units) !== undefined);

/** Cuts what is too long for one cue, after a comma in the second half where there is one. */
function cut(units: Unit[]): Unit[][] {
  const parts: Unit[][] = [];
  let rest = units;
  while (!fits(rest)) {
    let n = 1;
    while (fits(rest.slice(0, n + 1))) n++;
    const half = total(rest.slice(0, n)) / 2;
    for (let i = n; i > 0 && total(rest.slice(0, i)) >= half; i--) {
      if (CLAUSE.test(rest[i - 1]!.text)) {
        n = i;
        break;
      }
    }
    parts.push(rest.slice(0, n));
    rest = rest.slice(n);
  }
  parts.push(rest);
  return parts;
}

function lines(units: Unit[]): string[] {
  const text = (part: Unit[]) => part.reduce((t, u) => t + (t && !u.join ? " " : "") + u.text, "");
  const at = breakAt(units);
  return at ? [text(units.slice(0, at)), text(units.slice(at))] : [text(units)];
}

function cues(words: readonly Word[]): Cue[] {
  const groups: Unit[][] = [];
  for (const paragraph of paragraphs(words)) {
    for (const spoken of split(paragraph, (u, next) => next.start - u.end >= PAUSE)) {
      const sentences = split(spoken, u => SENTENCE.test(u.text));
      for (let i = 0; i < sentences.length; i++) {
        let group = sentences[i]!;
        // a very short sentence would only flash by
        while (i + 1 < sentences.length && endOf(group) - group[0]!.start < SHORTEST) {
          const more = group.concat(sentences[i + 1]!);
          if (!fits(more)) break;
          group = more;
          i++;
        }
        groups.push(...cut(group));
      }
    }
  }
  let shown = 0;
  return groups.map((g, i) => {
    const start = Math.max(g[0]!.start, shown);
    // the next cue's start bounds this one; with no room at all, 1 ms is left and the next starts later
    const next = Math.max(groups[i + 1]?.[0]!.start ?? Infinity, start + 1);
    shown = Math.min(next, Math.max(endOf(g), start + SHORTEST));
    return { lines: lines(g), start, end: shown };
  });
}

function time(ms: number, point: string): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const s = Math.floor(ms / 1000);
  return `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}${point}${String(ms % 1000).padStart(3, "0")}`;
}

/** SubRip subtitles of the words of a transcript. */
export function toSrt(words: readonly Word[]): string {
  return cues(words)
    .map((c, i) => `${i + 1}\n${time(c.start, ",")} --> ${time(c.end, ",")}\n${c.lines.join("\n")}\n\n`)
    .join("");
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** WebVTT subtitles of the words of a transcript. */
export function toVtt(words: readonly Word[]): string {
  const body = cues(words).map(c => `${time(c.start, ".")} --> ${time(c.end, ".")}\n${escape(c.lines.join("\n"))}\n\n`);
  return body.length ? `WEBVTT\n\n${body.join("")}` : "WEBVTT\n";
}
