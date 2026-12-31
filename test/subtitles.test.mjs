import assert from "node:assert/strict";
import { test } from "node:test";
import { toSrt, toVtt } from "../dist/subtitles.js";

const w = (text, start, end, join = false) => ({ text, start, end, join });
/** Words of 0.3 s one after another from `at`. */
const say = (text, at = 0, step = 0.3) => text.split(" ").map((t, i) => w(t, at + i * step, at + (i + 1) * step));
/** Characters written without spaces. */
const chars = (text, step = 0.2) => [...text].map((c, i) => w(c, i * step, (i + 1) * step, i > 0));

const ms = t => {
  const [h, m, s, f] = t.split(/[:,.]/).map(Number);
  return ((h * 60 + m) * 60 + s) * 1000 + f;
};
const parse = srt =>
  srt.split("\n\n").filter(Boolean).map((block, i) => {
    const [n, times, ...lines] = block.split("\n");
    assert.equal(Number(n), i + 1);
    const m = times.match(/^(\d\d+:[0-5]\d:[0-5]\d,\d{3}) --> (\d\d+:[0-5]\d:[0-5]\d,\d{3})$/);
    assert.ok(m, times);
    return { start: ms(m[1]), end: ms(m[2]), lines };
  });
const texts = words => parse(toSrt(words)).map(c => c.lines.join("|"));

test("both formats", () => {
  const words = [...say("Hello there."), w("\n\n", 0.6, 0.6), ...say("Bye now.", 2.5)];
  assert.equal(toSrt(words), "1\n00:00:00,000 --> 00:00:01,000\nHello there.\n\n2\n00:00:02,500 --> 00:00:03,500\nBye now.\n\n");
  assert.equal(toVtt(words), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello there.\n\n00:00:02.500 --> 00:00:03.500\nBye now.\n\n");
});

test("nothing to show", () => {
  for (const words of [[], [w("\n", 1, 1)], [w("", 1, 2)]]) {
    assert.equal(toSrt(words), "");
    assert.equal(toVtt(words), "WEBVTT\n");
  }
});

test("sentences, very short ones together", () => {
  assert.deepEqual(texts(say("This is the first sentence. And here is the second!")), [
    "This is the first sentence.",
    "And here is the second!",
  ]);
  assert.deepEqual(texts(say('He said "stop, right there." Then he left the room.')), [
    'He said "stop, right there."',
    "Then he left the room.",
  ]);
  assert.deepEqual(texts(say("Yes. I think so.")), ["Yes. I think so."]);
});

test("pauses and paragraphs", () => {
  assert.deepEqual(texts([...say("one two"), ...say("three", 1.3)]), ["one two", "three"]);
  assert.deepEqual(texts([...say("one two"), ...say("three", 1.29)]), ["one two three"]);
  assert.deepEqual(texts([...say("Yes."), w("\n", 0.3, 0.3), ...say("No.", 0.3)]), ["Yes.", "No."]);
});

test("two even lines, one if it fits", () => {
  assert.deepEqual(texts(say("a".repeat(20) + " " + "b".repeat(21))), ["a".repeat(20) + " " + "b".repeat(21)]);
  assert.deepEqual(texts(say("the quick brown fox jumps over the lazy dog and runs far away")), [
    "the quick brown fox jumps over|the lazy dog and runs far away",
  ]);
});

test("a long sentence is split after a comma in the second half", () => {
  const text = "when the rain had stopped and the sun came out over the hills, we packed our bags and walked down";
  assert.deepEqual(texts(say(text, 0, 0.2)), [
    "when the rain had stopped and|the sun came out over the hills,",
    "we packed our bags and walked down",
  ]);
});

test("no more than 7 s, but long words stay whole", () => {
  const slow = parse(toSrt(say("a b c d e f g h i j k l", 0, 0.65)));
  assert.ok(slow.length > 1 && slow.every(c => c.end - c.start <= 7000));
  const long = "x".repeat(50);
  assert.deepEqual(texts(say(`see ${long} now`)), ["see", long, "now"]);
  assert.deepEqual(parse(toSrt([w("hmm", 0, 9)])), [{ start: 0, end: 9000, lines: ["hmm"] }]);
});

test("Chinese and Japanese: wide characters, no spaces, punctuation", () => {
  const zh = parse(toSrt(chars("我".repeat(30) + "。" + "好".repeat(50), 0.1)));
  assert.equal(zh.map(c => c.lines.join("")).join(""), "我".repeat(30) + "。" + "好".repeat(50));
  for (const c of zh) for (const l of c.lines) assert.ok(l.length <= 21 && !l.startsWith("。"), l);
  assert.deepEqual(texts(chars("今日はいい天気ですね。散歩に行きましょう。")), ["今日はいい天気ですね。", "散歩に行きましょう。"]);
  // the 。 would be the 22nd character: it takes the one before it along
  assert.deepEqual(texts(chars("あ".repeat(42) + "。", 0.1)).join("|").split("|").at(-1).at(-1), "。");
});

test("a sentence that the model gives as one word is split between its words", () => {
  const text = "多くの場合、「絵画」のギャップイヤーコースに入学することで企画後に実際に大学に進学しやすくなります。";
  const cues = parse(toSrt([w(text, 1.88, 8.92)]));
  assert.equal(cues.flatMap(c => c.lines).join(""), text);
  assert.ok(cues.length > 1 && cues.every(c => c.lines.length <= 2 && c.lines.every(l => [...l].length <= 21)), `${JSON.stringify(cues)}`);
  assert.ok(cues.every(c => c.lines.every(l => !/^[、。」]|「$/.test(l))));
  const thai = "การเรียนรู้ภาษาใหม่ต้องใช้เวลาและความพยายามอย่างมากเพื่อให้สามารถสื่อสารได้อย่างคล่องแคล่ว";
  const lines = parse(toSrt([w(thai, 0, 6)])).flatMap(c => c.lines);
  assert.ok(lines.length > 1 && lines.join("") === thai);
  // only what has no spaces: an address stays whole
  assert.deepEqual(texts([w(`https://example.com/${"a-b/".repeat(12)}`, 0, 3)]), [`https://example.com/${"a-b/".repeat(12)}`]);
});

test("combining marks take no column", () => {
  const word = "e\u0301".repeat(21);
  assert.deepEqual(texts(say(`${word} ${word.slice(0, 40)}`)), [`${word} ${word.slice(0, 40)}`]);
});

test("Arabic", () => {
  assert.deepEqual(texts(say("كيف حالك اليوم؟ أنا بخير والحمد لله۔", 0, 0.5)), ["كيف حالك اليوم؟", "أنا بخير والحمد لله۔"]);
});

test("times: rounding, hours, at least 1 s, never overlapping", () => {
  assert.match(toSrt([w("a", 59.9996, 61)]), /^1\n00:01:00,000 --> 00:01:01,000\n/);
  assert.match(toVtt([w("a", 360000, 360000)]), /100:00:00\.000 --> 100:00:01\.000/);
  assert.deepEqual(
    parse(toSrt([w("One.", 1, 0.5), w("\n", 1, 1), w("Two.", 1, 1), w("\n", 1, 1), w("Three.", 0.2, 0.3)])),
    [
      { start: 1000, end: 1001, lines: ["One."] },
      { start: 1001, end: 1002, lines: ["Two."] },
      { start: 1002, end: 2002, lines: ["Three."] },
    ],
  );
  const near = parse(toSrt([w("One.", 0, 0.2), w("\n", 0.2, 0.2), w("Two.", 0.5, 0.6)]));
  assert.deepEqual(near.map(c => [c.start, c.end]), [[0, 500], [500, 1500]]);
});

test("VTT text is escaped", () => {
  const vtt = toVtt(say("a<b & --> c"));
  assert.ok(vtt.includes("a&lt;b &amp; --&gt; c"));
  assert.equal(vtt.split("-->").length, 2);
});

test("any transcript", () => {
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = a => a[Math.floor(random() * a.length)];
  const columns = s => [...s].reduce((n, c) => n + (/\p{M}/u.test(c) ? 0 : /[\u3000-\u9fff\uac00-\ud7a3\uff01-\uff60]/u.test(c) ? 2 : 1), 0);
  for (let round = 0; round < 500; round++) {
    const words = [], units = [];
    let at = random() * 10;
    for (let i = Math.floor(random() * 150); i > 0; i--) {
      at += random() < 0.1 ? random() * 2 : random() < 0.05 ? -random() : 0;
      const length = random() < 0.01 ? random() * 12 : random() < 0.1 ? 0 : random() * 0.6;
      if (random() < 0.03) words.push(w(pick(["\n", "\n\n"]), at, at, true));
      const cjk = random() < 0.3;
      const text = cjk ? pick(["我", "の", "カ", "한"]) : pick("abم").repeat(1 + Math.floor(random() ** 4 * (random() < 0.05 ? 60 : 12)));
      words.push(w(text, at, at + length, cjk));
      units.push(text);
      if (random() < 0.15) {
        const mark = pick([".", "?", ",", "。", "、", "؟"]);
        words.push(w(mark, at + length, at + length, true));
        units[units.length - 1] += mark;
      }
      at += length;
    }
    const cues = parse(toSrt(words));
    const bare = s => s.replace(/\s/g, "");
    assert.equal(bare(cues.flatMap(c => c.lines).join("")), bare(words.map(x => x.text).join("")), `round ${round}`);
    let next = 0;
    cues.forEach((c, i) => {
      assert.ok(c.end > c.start && c.start >= (cues[i - 1]?.end ?? 0), `round ${round}: overlap`);
      assert.ok(c.lines.length >= 1 && c.lines.length <= 2);
      // the units in this cue
      let rest = bare(c.lines.join("")), count = 0;
      while (rest) {
        assert.ok(rest.startsWith(units[next]), `round ${round}: a word is split`);
        rest = rest.slice(units[next++].length);
        count++;
      }
      for (const l of c.lines) {
        assert.ok(l && l === l.trim() && !/^[.?,。、؟]/.test(l), `round ${round}: ${l}`);
        if (columns(l) > 42) assert.ok(units.includes(l), `round ${round}: long line ${l}`);
      }
      if (count > 1) assert.ok(c.end - c.start <= 7000, `round ${round}: long cue`);
    });
    assert.equal(next, units.length);
  }
});
