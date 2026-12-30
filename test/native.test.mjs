// Needs the uncompressed en-es-it-pt.tzf and silero_vad.onnx in the folder TINYASR_TEST_MODELS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { loadModel } = createRequire(import.meta.url)("../native.js");
const dir = process.env.TINYASR_TEST_MODELS;
if (!dir) throw new Error("set TINYASR_TEST_MODELS to the folder with en-es-it-pt.tzf and silero_vad.onnx");
const ASR = join(dir, "en-es-it-pt.tzf"), VAD = join(dir, "silero_vad.onnx");
const JFK = "And so my fellow Americans. Ask not what your country can do for you. Ask what you can do for your country.";

// test/fixtures/jfk.wav: 16 kHz mono 16-bit
const wav = readFileSync(new URL("fixtures/jfk.wav", import.meta.url));
const data = wav.indexOf("data") + 8;
const pcm = Float32Array.from({ length: (wav.length - data) >> 1 }, (_, i) => wav.readInt16LE(data + 2 * i) / 32768);
const text = ws => ws.map((w, i) => (i && !w.join ? " " : "") + w.text).join("");
const chunks = (n = 1600) => Array.from({ length: Math.ceil(pcm.length / n) }, (_, i) => pcm.slice(i * n, (i + 1) * n));
const committed = es => text(es.filter(e => e.type === "commit").flatMap(e => e.words));

let model;
before(async () => { model = await loadModel(ASR, VAD, 2); });

test("lists the model's languages", () => assert.deepEqual(model.languages, ["en", "es", "it", "pt"]));

test("transcribes a recording with ordered word times", async () => {
  const ws = await model.transcribe(pcm, "en");
  assert.equal(text(ws), JFK);
  ws.forEach((w, i) => assert.ok(w.start <= w.end && w.end <= 11.1 && (!i || w.start >= ws[i - 1].start), JSON.stringify(w)));
});

test("live: commits the text, with drafts before it", async () => {
  const s = await model.stream("en"), es = [];
  for (const c of chunks()) es.push(...(await s.push(c)));
  assert.ok(es.some(e => e.type === "partial" && e.open.length + e.tail.length > 0));
  es.push(...(await s.finish()));
  assert.equal(committed(es), JFK);
});

test("live: calls that are not awaited run in order, and nothing follows finish", async () => {
  const s = await model.stream("en");
  const all = chunks().map(c => s.push(c));
  const end = s.finish();
  const es = (await Promise.all([...all, end])).flat();
  assert.equal(committed(es), JFK);
  assert.deepEqual(await s.push(pcm), []);
  assert.deepEqual(await s.finish(), []);
});

test("one model serves files and streams at the same time", async () => {
  const live = async () => {
    const s = await model.stream("en"), es = [];
    for (const c of chunks(8000)) es.push(...(await s.push(c)));
    return committed(es.concat(await s.finish()));
  };
  const got = await Promise.all([live(), live(), ...[1, 2, 3].map(async () => text(await model.transcribe(pcm, "en")))]);
  assert.deepEqual(got, Array(5).fill(JFK));
});

test("silence and empty audio give no words", async () => {
  assert.deepEqual(await model.transcribe(new Float32Array(32000), "en"), []);
  assert.deepEqual(await model.transcribe(new Float32Array(0), "en"), []);
});

test("bad input rejects with a reason", async () => {
  await assert.rejects(model.transcribe(pcm, "de"), /does not have the language/);
  await assert.rejects(model.stream(""), /no language given/);
  await assert.rejects(loadModel(join(dir, "missing.tzf"), VAD), Error);
  await assert.rejects(loadModel(VAD, VAD), Error);
  assert.throws(() => model.transcribe([0, 0], "en"));
});

test("the process ends by itself with a stream left open", () => {
  const code = `require(${JSON.stringify(fileURLToPath(new URL("../native.js", import.meta.url)))})
    .loadModel(${JSON.stringify(ASR)}, ${JSON.stringify(VAD)}, 2)
    .then(async m => { globalThis.s = await m.stream("en"); await s.push(new Float32Array(16000)); console.log("ok"); })`;
  assert.equal(execFileSync(process.execPath, ["-e", code], { timeout: 20000, encoding: "utf8" }).trim(), "ok");
});
