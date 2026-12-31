import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { TinyAsrError, joinWords, loadModel } from "../dist/index.js";
import { JFK, atRate, concat, heard, jfk, pieces, toInt16 } from "./audio.mjs";
import { files, paragraphs } from "./setup.mjs";

const en = { language: "en" };
const code = c => e => e instanceof TinyAsrError && e.code === c;
let model;
before(async () => { model = await loadModel(files, { threads: 2 }); });
after(() => model.close());

/** Every event of a stream, in order. */
function record(s) {
  const all = [];
  for (const kind of ["partial", "commit", "replace", "pause"]) s.on(kind, e => all.push({ kind, ...e }));
  return all;
}

test("drafts come before the final words", async () => {
  const s = model.stream(en), all = record(s);
  assert.equal(s.language, "en");
  for (const p of pieces(jfk, 1600)) await s.push(p);
  assert.ok(all.some(e => e.kind === "partial" && e.text));
  const t = await s.finish();
  const commits = all.filter(e => e.kind === "commit");
  assert.equal(heard(t.text), heard(JFK));
  assert.deepEqual(t.words, commits.flatMap(e => e.words));
  assert.deepEqual([t.language, t.duration], ["en", 11]);
  for (const e of commits) assert.equal(e.text, joinWords(e.words));
  for (const e of all.filter(e => e.kind === "partial")) assert.equal(e.text, joinWords([...e.open, ...e.tail]));
  for (const e of all.filter(e => e.kind === "pause")) assert.ok(e.at > 0 && e.probability >= 0 && e.probability <= 1);
  assert.equal(all.filter(e => e.kind === "partial").at(-1).text, "");
});

test("pushes that are not awaited keep their order, and nothing follows finish", async () => {
  const s = model.stream(en);
  for (const p of pieces(jfk, 1600)) s.push(p);
  const end = s.finish();
  s.push(jfk);
  assert.equal(s.finish(), end);
  assert.equal(heard((await end).text), heard(JFK));
  const all = record(s);
  await s.push(jfk);
  assert.deepEqual(all, []);
});

test("the size of the pieces does not matter", async () => {
  const [a, b] = await Promise.all([jfk.length, 777].map(async n => {
    const s = model.stream(en), all = record(s);
    for (const p of pieces(jfk, n)) await s.push(p);
    const { words } = await s.finish();
    assert.deepEqual(all.filter(e => e.kind === "commit").flatMap(e => e.words), words);
    return words;
  }));
  // a busy machine makes fewer drafts, which moves the times a little, so only the words must be the same
  assert.deepEqual([a, b].map(w => heard(joinWords(w))), Array(2).fill(heard(JFK)));
  a.forEach((w, i) => assert.ok(Math.abs(w.start - b[i].start) < 0.25, `${w.text} ${w.start} ${b[i].start}`));
});

test("16-bit samples of another rate, in uneven pieces, reused by the caller", async () => {
  const options = { ...en, sampleRate: 48000 }, x = toInt16(atRate(jfk, 48000)), buffer = new Int16Array(4801);
  const s = model.stream(options), untouched = model.stream(options);
  for (const p of pieces(x, buffer.length)) {
    await untouched.push(p);
    buffer.set(p);
    const pushed = s.push(buffer.subarray(0, p.length));
    buffer.fill(0);
    await pushed;
  }
  const t = await s.finish();
  assert.deepEqual([t, await untouched.finish()].map(t => heard(t.text)), Array(2).fill(heard(JFK)));
  assert.equal(t.duration, x.length / 48000);
});

test("pauses are told", async () => {
  const s = model.stream(en), all = record(s);
  for (const p of pieces(concat(jfk, new Float32Array(32000)), 1600)) await s.push(p);
  assert.ok(all.some(e => e.kind === "pause"));
  s.close();
});

test("files and streams run on one model at the same time", async () => {
  const live = async () => {
    const s = model.stream(en);
    for (const p of pieces(jfk, 8000)) await s.push(p);
    return s.finish();
  };
  const got = await Promise.all([live(), live(), live(), model.transcribe(jfk, en), model.transcribe(jfk, en)]);
  assert.deepEqual(got.map(t => heard(t.text)), Array(5).fill(heard(JFK)));
});

test("a stream without sound gives an empty text", async () => {
  assert.deepEqual(await model.stream(en).finish(), { text: "", words: [], language: "en", duration: 0 });
  const s = model.stream(en);
  await s.push(new Float32Array(0));
  await s.push(new Float32Array(32000));
  assert.deepEqual(await s.finish(), { text: "", words: [], language: "en", duration: 2 });
});

test("close drops what waits, at once and without an error", async () => {
  const s = model.stream(en), all = record(s);
  const waiting = [s.push(concat(jfk, jfk, jfk)), s.push(jfk)], t0 = performance.now();
  s.close();
  s.close();
  await Promise.all(waiting);
  assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
  assert.deepEqual(all, []);
  await assert.rejects(s.finish(), code("ERR_CLOSED"));
});

test("a listener may close the stream", async () => {
  const s = model.stream(en), all = record(s);
  s.once("partial", () => s.close());
  for (const p of pieces(jfk, 1600)) await s.push(p);
  assert.equal(all.at(-1).kind, "partial");
  assert.equal(all.filter(e => e.kind === "partial").length, 1);
});

test("a signal ends the stream", async () => {
  const ac = new AbortController(), reason = new Error("enough"), s = model.stream({ ...en, signal: ac.signal });
  await s.push(jfk.slice(0, 16000));
  const end = s.finish();
  ac.abort(reason);
  await assert.rejects(end, e => e === reason);
  assert.throws(() => model.stream({ ...en, signal: ac.signal }), e => e === reason);
});

test("an error of a listener reaches the caller and costs no words", async () => {
  const s = model.stream(en), oops = new Error("oops");
  s.on("commit", () => { throw oops; });
  let thrown = 0;
  for (const p of pieces(concat(jfk, new Float32Array(32000)), 1600)) await s.push(p).catch(e => { assert.equal(e, oops); thrown++; });
  assert.ok(thrown > 0);
  s.removeAllListeners();
  assert.equal(heard((await s.finish()).text), heard(JFK));
});

test("an error of a listener during finish rejects it", async () => {
  const s = model.stream(en), oops = new Error("oops");
  await s.push(jfk.slice(0, 9 * 16000)); // ends inside a sentence, so finish commits it
  s.on("commit", () => { throw oops; });
  await assert.rejects(s.finish(), e => e === oops);
});

test("the paragraph model replaces the text at the end", async t => {
  const m = await loadModel({ ...files, paragraphs });
  t.after(() => m.close());
  const s = m.stream(en), all = record(s);
  await s.push(concat(...Array(6).fill([jfk, new Float32Array(16000)]).flat()));
  const { text } = await s.finish();
  const replaced = all.filter(e => e.kind === "replace");
  assert.equal(replaced.length, 1);
  assert.equal(text, replaced[0].text);
  assert.match(text, /\S\n\n?\S/);
  assert.equal(text.replace(/\n+/g, " "), joinWords(all.filter(e => e.kind === "commit").flatMap(e => e.words)));
});

test("lowCpu hears the same", async () => {
  const s = model.stream({ ...en, lowCpu: true });
  for (const p of pieces(jfk, 1600)) await s.push(p);
  assert.equal(heard((await s.finish()).text), heard(JFK));
});

test("wrong options and samples are refused", async () => {
  assert.throws(() => model.stream(), code("ERR_LANGUAGE"));
  assert.throws(() => model.stream({ language: "de" }), code("ERR_LANGUAGE"));
  assert.throws(() => model.stream({ ...en, beam: 0 }), RangeError);
  const s = model.stream(en);
  await assert.rejects(s.push([0, 0]), TypeError);
  await assert.rejects(s.push(Buffer.alloc(4)), TypeError);
  s[Symbol.dispose]();
  await assert.rejects(s.finish(), code("ERR_CLOSED"));
});

test("a stream outlives the model it was made from", async () => {
  const m = await loadModel(files), s = m.stream(en);
  m.close();
  await s.push(jfk);
  assert.equal(heard((await s.finish()).text), heard(JFK));
});

test("the process ends by itself with a stream left open", () => {
  const program = `
    import { loadModel } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const m = await loadModel(${JSON.stringify(files)});
    globalThis.s = m.stream({ language: "en" });
    await s.push(new Float32Array(16000));
    console.log("ok");`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", program], { timeout: 20000, encoding: "utf8" });
  assert.equal(out.trim(), "ok");
});
