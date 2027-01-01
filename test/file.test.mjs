import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TinyAsrError, joinWords, loadModel } from "../dist/index.js";
import { JFK, atRate, concat, jfk, jfkBytes, jfkUrl, toInt16, wav } from "./audio.mjs";
import { files, paragraphs } from "./setup.mjs";

const en = { language: "en" };
const code = c => e => e instanceof TinyAsrError && e.code === c;
let model, tmp;
before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "tinyasr-test-"));
  model = await loadModel(files, { threads: 2 });
});
after(() => {
  model.close();
  rmSync(tmp, { recursive: true });
});

test("lists the model's languages", () => assert.deepEqual(model.languages, ["en", "es", "it", "pt"]));

test("transcribes a recording with ordered word times", async () => {
  const t = await model.transcribe(jfk, en);
  assert.equal(t.text, JFK);
  assert.equal(t.text, joinWords(t.words));
  assert.equal(t.language, "en");
  assert.equal(t.duration, jfk.length / 16000);
  t.words.forEach((w, i) => assert.ok(w.start <= w.end && w.end <= 11.1 && (!i || w.start >= t.words[i - 1].start), JSON.stringify(w)));
});

test("takes a path, a URL, the bytes of a file and 16-bit samples", async () => {
  const odd = join(tmp, "речь 说话.wav");
  writeFileSync(odd, jfkBytes);
  const inputs = [fileURLToPath(jfkUrl), jfkUrl, odd, jfkBytes, new Uint8Array(jfkBytes), toInt16(jfk)];
  const got = await Promise.all(inputs.map(i => model.transcribe(i, en)));
  for (const t of got) assert.deepEqual([t.text, t.duration], [JFK, 11]);
});

test("the samples may be changed as soon as the call returns", async () => {
  const mine = jfk.slice(), t = model.transcribe(mine, en);
  mine.fill(0);
  assert.equal((await t).text, JFK);
});

const formats = {
  "24-bit": wav([jfk], { bits: 24 }),
  "32-bit": wav([jfk], { bits: 32 }),
  "float": wav([jfk], { bits: 32, float: true }),
  "double": wav([jfk], { bits: 64, float: true }),
  "stereo": wav([jfk, jfk]),
  "another chunk before the data": wav([jfk], { extra: true }),
  "a length not known when it was written": wav([jfk], { size: 0xffffffff }),
  "a length left at zero": wav([jfk], { size: 0 }),
  "44.1 kHz": wav([atRate(jfk, 44100)], { rate: 44100 }),
  "48 kHz stereo": wav([atRate(jfk, 48000), atRate(jfk, 48000)], { rate: 48000 }),
};
for (const [name, bytes] of Object.entries(formats)) {
  test(`WAV: ${name}`, async () => {
    const t = await model.transcribe(bytes, en);
    assert.equal(t.text, JFK);
    assert.ok(Math.abs(t.duration - 11) < 0.001, `${t.duration}`);
  });
}

// these lose sound, so a letter may differ; the speech must be there, at its time
for (const [name, bytes] of Object.entries({ "8-bit": wav([jfk], { bits: 8 }), "8 kHz": wav([atRate(jfk, 8000)], { rate: 8000 }) })) {
  test(`WAV: ${name}`, async () => {
    const { text, words } = await model.transcribe(bytes, en);
    assert.match(text, /fellow American.*ask not what your country can do for you.*for your country/i);
    assert.ok(Math.abs(words.at(-1).end - 10.5) < 0.5, `${words.at(-1).end}`);
  });
}

test("raw samples of another rate", async () => {
  const t = await model.transcribe(atRate(jfk, 48000), { ...en, sampleRate: 48000 });
  assert.equal(t.text, JFK);
});

test("a recording longer than one block keeps its times", async () => {
  const gap = new Float32Array(16000), n = 6;
  const t = await model.transcribe(concat(...Array(n).fill([jfk, gap]).flat()), en);
  assert.equal(t.text, Array(n).fill(JFK).join(" "));
  const starts = t.words.filter(w => w.text === "And").map(w => w.start);
  starts.forEach((s, i) => assert.ok(Math.abs(s - starts[0] - 12 * i) < 0.2, `${starts}`));
});

// upstream pull request 84: the engine lost words that start right before a block (10 s) ends
test("speech that starts at the edge of a block is kept", async () => {
  const phrase = jfk.subarray(0, 40000);
  const texts = await Promise.all([-240, -160, -80, -20, 0, 20].map(async ms => {
    const t = await model.transcribe(concat(new Float32Array(160000 + 16 * ms - 5000), phrase, new Float32Array(24000)), en);
    return t.text;
  }));
  for (const t of texts) assert.match(t, /^And so,? my fellow Americans/);
});

test("silence and empty audio give no words", async () => {
  for (const [input, duration] of [[new Float32Array(32000), 2], [new Float32Array(0), 0], [wav([new Float32Array(0)]), 0]]) {
    assert.deepEqual(await model.transcribe(input, en), { text: "", words: [], language: "en", duration });
  }
});

test("samples that are not numbers do no harm", async () => {
  const x = jfk.slice();
  x[100] = NaN;
  x[200] = Infinity;
  assert.equal((await model.transcribe(x, en)).text, JFK);
});

test("many at once give the same text", async () => {
  const got = await Promise.all(Array.from({ length: 6 }, () => model.transcribe(jfk, en)));
  assert.deepEqual(got.map(t => t.text), Array(6).fill(JFK));
});

test("a signal cancels, before and during", async () => {
  const reason = new Error("enough");
  await assert.rejects(model.transcribe(jfk, { ...en, signal: AbortSignal.abort(reason) }), e => e === reason);
  const ac = new AbortController(), long = concat(...Array(30).fill(jfk));
  const t0 = performance.now(), t = model.transcribe(long, { ...en, signal: ac.signal });
  setTimeout(() => ac.abort(reason), 100);
  await assert.rejects(t, e => e === reason);
  assert.ok(performance.now() - t0 < 1000);
  // a signal that comes too late changes nothing
  const late = new AbortController();
  assert.equal((await model.transcribe(jfk, { ...en, signal: late.signal })).text, JFK);
  late.abort();
});

test("phrases change what is heard, if the beam allows it", async () => {
  const o = { ...en, phrases: ["fellow Armenians"], phraseScore: 3 };
  assert.equal((await model.transcribe(jfk, o)).text, JFK.replace("Americans", "Armenians"));
  assert.equal((await model.transcribe(jfk, { ...o, phrases: [] })).text, JFK);
});

test("long texts get paragraphs with the paragraph model", async () => {
  const m = await loadModel({ ...files, paragraphs });
  const x = concat(...Array(6).fill([jfk, new Float32Array(16000)]).flat());
  const t = await m.transcribe(x, en);
  assert.match(t.text, /\S\n\n?\S/);
  assert.doesNotMatch(t.text, / \n|\n /);
  assert.equal(t.text.replace(/\n+/g, " "), Array(6).fill(JFK).join(" "));
  m[Symbol.dispose]();
  await assert.rejects(m.transcribe(jfk, en), code("ERR_CLOSED"));
});

test("what is wrong with the audio is said", async () => {
  const bad = (input, why) => assert.rejects(model.transcribe(input, en), e => code("ERR_AUDIO")(e) && why.test(e.message));
  await bad(join(tmp, "missing.wav"), /missing\.wav/);
  await bad(tmp, /./);
  await bad(Buffer.from("ID3 this is an mp3 file, they say"), /ffmpeg/);
  await bad(Buffer.alloc(0), /./);
  await bad(jfkBytes.subarray(0, 30), /./);
  await bad(wav([jfk], { format: 0x55 }), /ffmpeg/);
  await bad(wav([jfk], { rate: 100 }), /100/);
});

test("what is wrong with the models is said", async () => {
  await assert.rejects(loadModel({ ...files, model: join(tmp, "missing.tzf") }), code("ERR_MODEL"));
  await assert.rejects(loadModel({ ...files, model: files.vad }), code("ERR_MODEL"));
  await assert.rejects(loadModel({ ...files, vad: files.model }), code("ERR_MODEL"));
  await assert.rejects(loadModel({ ...files, paragraphs: files.vad }), code("ERR_MODEL"));
});

test("wrong options are refused", async () => {
  await assert.rejects(model.transcribe(jfk, { language: "de" }), code("ERR_LANGUAGE"));
  await assert.rejects(model.transcribe(jfk), code("ERR_LANGUAGE"));
  for (const o of [{ beam: 0 }, { beam: 1.5 }, { beam: 65 }, { sampleRate: 100 }, { sampleRate: NaN }, { phraseScore: -1 }]) {
    await assert.rejects(model.transcribe(jfk, { ...en, ...o }), RangeError, JSON.stringify(o));
  }
  for (const o of [{ phrases: "word" }, { phrases: [1] }, { language: 1 }]) {
    await assert.rejects(model.transcribe(jfk, { ...en, ...o }), TypeError, JSON.stringify(o));
  }
  for (const input of [undefined, null, 5, "", [0, 0], new Float64Array(5)]) {
    await assert.rejects(model.transcribe(input, en), TypeError);
  }
  await assert.rejects(loadModel(), TypeError);
  await assert.rejects(loadModel({ model: files.model }), TypeError);
  await assert.rejects(loadModel(files, { threads: 0 }), RangeError);
});

test("tags that mean one of the model's languages are understood", async () => {
  assert.equal((await model.transcribe(jfk, { language: "en-US" })).language, "en");
  assert.equal(model.language, undefined);
});

test("closing a model lets what runs end, and refuses what comes after", async () => {
  const m = await loadModel(files), running = m.transcribe(jfk, en);
  m.close();
  m.close();
  assert.equal((await running).text, JFK);
  await assert.rejects(m.transcribe(jfk, en), code("ERR_CLOSED"));
  assert.throws(() => m.stream(en), code("ERR_CLOSED"));
});
