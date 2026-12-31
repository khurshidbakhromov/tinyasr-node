import assert from "node:assert/strict";
import { test } from "node:test";
import { Lines, samplesOf, tail } from "../dist/listen.js";

const w = (text, start, end, join = false) => ({ text, start, end, join });

test("samples do not depend on where the chunks end", async () => {
  async function* chunks(bytes, n) {
    for (let i = 0; i < bytes.length; i += n) yield bytes.subarray(i, i + n);
  }
  for (const [encoding, given] of [["s16le", Int16Array.of(1, -2, 32767, -32768, 5)], ["f32le", Float32Array.of(0.5, -1, 0.25)]]) {
    for (const n of [1, 3, 4, 7, 100]) {
      const all = [];
      for await (const s of samplesOf(chunks(Buffer.from(given.buffer), n), encoding)) {
        assert.equal(s.constructor, given.constructor);
        all.push(...s);
      }
      assert.deepEqual(all, [...given]);
    }
  }
});

test("a line ends with a sentence or before a pause", () => {
  const lines = new Lines();
  assert.deepEqual(lines.add([w("Ask", 0, 0.2), w("not.", 0.3, 0.5), w("What", 0.6, 0.8)]), ["Ask not."]);
  assert.deepEqual(lines.open.map(x => x.text), ["What"]);
  assert.deepEqual(lines.add([w("is", 1, 1.2)]), []);
  assert.deepEqual(lines.add([w("it", 2.3, 2.5)]), ["What is"]);
  assert.deepEqual(lines.end(), ["it"]);
  assert.deepEqual(lines.end(), []);
});

test("punctuation of its own stays with its sentence, and words written without spaces get none", () => {
  const lines = new Lines();
  const words = [w("你", 0, 0.1), w("好", 0.1, 0.2, true), w("。", 0.2, 0.2, true), w("」", 0.2, 0.2, true), w("我", 0.3, 0.4, true)];
  assert.deepEqual(lines.add(words), ["你好。」"]);
  assert.deepEqual(lines.end(), ["我"]);
});

test("the end of a draft that fits the terminal", () => {
  assert.equal(tail("short", 5), "short");
  assert.equal(tail("a longer text", 6), "… text");
  assert.equal(tail("你好世界", 6), "…世界");
});
