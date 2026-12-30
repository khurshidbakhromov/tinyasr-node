import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs, { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { TinyAsrError, detectLanguage, downloadDetector, downloadModel, loadModel } from "../dist/index.js";
import { getFiles } from "../dist/download.js";
import { DETECTOR, PACKS, PARAGRAPHS, REVISION, VAD } from "../dist/models.js";
import { JFK, concat, jfk, jfkBytes, jfkUrl } from "./audio.mjs";
import { detector, files, paragraphs } from "./setup.mjs";

const code = c => e => e instanceof TinyAsrError && e.code === c;
const failure = why => e => code("ERR_DOWNLOAD")(e) && why.test(e.message);

/** A made-up file of the repository. */
function made(file, bytes = 300_000) {
  const raw = randomBytes(bytes), gz = gzipSync(raw);
  return { raw, gz, file, sha256: createHash("sha256").update(gz).digest("hex"), size: gz.length, unpacked: raw.length };
}
const a = made("a.tzf.gz"), b = made("b.onnx.gz", 1000);
const send = (res, body) => res.writeHead(200, { "content-length": body.length }).end(body);
const serve = (req, res) => send(res, req.url.includes("a.tzf") ? a.gz : b.gz);

let tmp, server, answer, requests, round = 0;
before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "tinyasr-test-"));
  server = createServer((req, res) => {
    const [, of, url] = /^\/(\d+)(\/.*)$/.exec(req.url);
    if (+of !== round) return res.destroy(); // sent by a test that is over, which cancelled it
    requests.push(url);
    answer(req, res);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
});
beforeEach(() => {
  requests = [];
  answer = serve;
  process.env.HF_ENDPOINT = `http://127.0.0.1:${server.address().port}/${++round}/`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(tmp, { recursive: true });
});
const folder = () => join(mkdtempSync(join(tmp, "cache-")), "new", "папка");
const names = dir => { try { return readdirSync(dir); } catch { return []; } };

test("downloads, unpacks and keeps files", async () => {
  const cacheDir = folder(), seen = [];
  const paths = await getFiles([a, b], { cacheDir, onProgress: p => seen.push(p) });
  assert.deepEqual(paths.map(p => readFileSync(p)), [a.raw, b.raw]);
  assert.deepEqual(names(cacheDir).sort(), [`a-${a.sha256.slice(0, 12)}.tzf`, `b-${b.sha256.slice(0, 12)}.onnx`]);
  assert.equal(requests.length, 2);
  assert.ok(requests.includes(`/TelegramMessenger/TinyASR/resolve/${REVISION}/models/a.tzf.gz`));
  assert.deepEqual(seen.at(-1), { loaded: a.size + b.size, total: a.size + b.size });
  // now they are there
  const again = await getFiles([a, b], { cacheDir, offline: true, onProgress: () => assert.fail() });
  assert.deepEqual(again, paths);
  assert.equal(requests.length, 2);
});

test("a damaged file is downloaded again", async () => {
  const cacheDir = folder(), [path] = await getFiles([a], { cacheDir });
  writeFileSync(path, "cut short");
  await getFiles([a], { cacheDir });
  assert.deepEqual(readFileSync(path), a.raw);
});

test("offline, a missing file is an error that says where it should be", async () => {
  const cacheDir = folder();
  await assert.rejects(getFiles([a], { cacheDir, offline: true }), e => failure(/offline/)(e) && e.message.includes(cacheDir));
  assert.equal(requests.length, 0);
});

test("a broken connection and a busy server are tried again", async () => {
  const cacheDir = folder();
  answer = (req, res) => {
    if (requests.length === 1) return res.writeHead(503).end();
    if (requests.length === 2) {
      res.writeHead(200, { "content-length": a.gz.length });
      return res.write(a.gz.subarray(0, 100_000), () => res.destroy());
    }
    serve(req, res);
  };
  const [path] = await getFiles([a], { cacheDir });
  assert.deepEqual(readFileSync(path), a.raw);
  assert.equal(requests.length, 3);
  assert.equal(names(cacheDir).length, 1);
});

test("what cannot be right is refused at once, and nothing is left", async () => {
  const wrong = Buffer.from(a.gz);
  wrong[5] ^= 1; // unpacks to the same, but is not the same
  const cases = [
    [(_, res) => res.writeHead(404).end("no"), /404/],
    [(_, res) => send(res, Buffer.from("<html>please log in to the wifi</html>")), /not the model/],
    [(_, res) => send(res, wrong), /SHA-256/],
    [(_, res) => send(res, Buffer.concat([a.gz, a.gz])), /longer/],
  ];
  for (const [how, why] of cases) {
    const cacheDir = folder();
    requests = [];
    answer = how;
    await assert.rejects(getFiles([a], { cacheDir }), failure(why));
    assert.equal(requests.length, 1);
    assert.deepEqual(names(cacheDir), []);
  }
});

test("a server that cannot be reached", async () => {
  const was = process.env.HF_ENDPOINT;
  process.env.HF_ENDPOINT = "http://127.0.0.1:1";
  try {
    await assert.rejects(getFiles([a], { cacheDir: folder() }), failure(/ECONNREFUSED|bad port/));
  } finally {
    process.env.HF_ENDPOINT = was;
  }
});

test("a signal stops it and nothing is left", async () => {
  const cacheDir = folder(), ac = new AbortController(), reason = new Error("enough");
  answer = (_, res) => { res.writeHead(200); res.write(a.gz.subarray(0, 100_000)); }; // and never the rest
  const p = getFiles([a], { cacheDir, signal: ac.signal, onProgress: () => ac.abort(reason) });
  await assert.rejects(p, e => e === reason);
  assert.deepEqual(names(cacheDir), []);
  await assert.rejects(getFiles([a], { cacheDir, signal: ac.signal }), e => e === reason);
});

test("nothing is left either when it stops while the file is still being opened", async t => {
  const cacheDir = folder(), ac = new AbortController(), reason = new Error("enough"), open = fs.open;
  const opened = new Promise(resolve => t.mock.method(fs, "open", (path, ...rest) => {
    const done = rest.pop();
    setTimeout(() => open(path, ...rest, (...result) => { done(...result); resolve(path); }), 100);
  }));
  await assert.rejects(getFiles([a], { cacheDir, signal: ac.signal, onProgress: () => ac.abort(reason) }), e => e === reason);
  assert.match(await opened, /\.part$/);
  assert.deepEqual(names(cacheDir), []);
});

test("an error of the progress listener reaches the caller", async () => {
  const cacheDir = folder(), oops = new Error("oops");
  await assert.rejects(getFiles([a, b], { cacheDir, onProgress: () => { throw oops; } }), e => e === oops);
  assert.deepEqual(names(cacheDir).filter(n => n.endsWith(".part")), []);
});

test("calls at the same time download a file once", async () => {
  const cacheDir = folder(), all = await Promise.all([1, 2, 3].map(() => getFiles([a, b], { cacheDir })));
  assert.equal(requests.length, 2);
  assert.deepEqual(all[0], all[2]);
});

test("one that gives up does not take the others with it", async () => {
  const cacheDir = folder(), ac = new AbortController(), reason = new Error("enough");
  answer = (req, res) => requests.length === 1 ? (res.writeHead(200), res.write(a.gz.subarray(0, 1000))) : serve(req, res);
  const first = getFiles([a], { cacheDir, signal: ac.signal, onProgress: () => ac.abort(reason) });
  const second = getFiles([a], { cacheDir });
  await assert.rejects(first, e => e === reason);
  assert.deepEqual(readFileSync((await second)[0]), a.raw);
});

test("processes at the same time do not disturb each other", async () => {
  const cacheDir = folder(), { gz, raw, ...file } = a;
  const program = `import { getFiles } from ${JSON.stringify(new URL("../dist/download.js", import.meta.url).href)};
    await getFiles([${JSON.stringify(file)}], { cacheDir: ${JSON.stringify(cacheDir)} });`;
  await Promise.all([1, 2, 3, 4].map(() => promisify(execFile)(process.execPath, ["--input-type=module", "-e", program])));
  assert.deepEqual(names(cacheDir), [`a-${a.sha256.slice(0, 12)}.tzf`]);
  assert.deepEqual(readFileSync(join(cacheDir, names(cacheDir)[0])), raw);
});

test("what a killed process left is removed, but nothing else", async () => {
  const cacheDir = folder();
  await getFiles([b], { cacheDir });
  const old = join(cacheDir, `a-${"0".repeat(12)}.tzf.${"1".repeat(12)}.part`), other = join(cacheDir, "mine.part");
  const fresh = join(cacheDir, `a-${"0".repeat(12)}.tzf.${"2".repeat(12)}.part`);
  for (const p of [old, other, fresh]) writeFileSync(p, "");
  for (const p of [old, other]) utimesSync(p, 1, 1);
  await getFiles([a], { cacheDir });
  const left = names(cacheDir);
  assert.deepEqual([old, other, fresh].map(p => left.includes(basename(p))), [false, true, true]);
});

/** A folder that has the real models the tests are given. */
function filled() {
  const dir = mkdtempSync(join(tmp, "models-")), pack = PACKS.find(p => p.file === "en-es-it-pt.tzf.gz");
  for (const [f, from] of [[pack, files.model], [VAD, files.vad], [PARAGRAPHS, paragraphs], [DETECTOR, detector]]) {
    copyFileSync(from, join(dir, f.file.replace(/\.(\w+)\.gz$/, `-${f.sha256.slice(0, 12)}.$1`)));
  }
  return { cacheDir: dir, offline: true };
}

test("a model by its language, and by its name", async t => {
  const o = filled(), es = await loadModel("es-MX", o);
  t.after(() => es.close());
  assert.equal(es.language, "es");
  assert.equal((await es.transcribe(jfk, { language: "en" })).text, JFK);
  assert.equal((await es.transcribe(new Float32Array(16000))).language, "es");
  assert.equal(es.stream().language, "es");
  const all = await loadModel("en-es-it-pt", { ...o, paragraphs: true });
  t.after(() => all.close());
  assert.equal(all.language, undefined);
  await assert.rejects(all.transcribe(jfk), code("ERR_LANGUAGE"));
  const { text } = await all.transcribe(concat(...Array(6).fill([jfk, new Float32Array(16000)]).flat()), { language: "en" });
  assert.match(text, /\n/);
  await assert.rejects(loadModel("en", o), failure(/en-ru-uk/));
  await assert.rejects(loadModel("xx", o), code("ERR_LANGUAGE"));
  assert.deepEqual(Object.keys(await downloadModel("it", o)), ["model", "vad", "paragraphs"]);
});

test("the cache folder may come from the environment", async () => {
  const { cacheDir } = filled();
  process.env.TINYASR_CACHE = cacheDir;
  try {
    assert.ok((await downloadDetector({ offline: true })).detector.startsWith(cacheDir));
  } finally {
    delete process.env.TINYASR_CACHE;
  }
});

test("detects the language of files, bytes and samples", async () => {
  const o = filled(), mine = jfk.slice(), changed = detectLanguage(mine, o);
  mine.fill(0);
  const got = await Promise.all([changed, ...[jfkUrl, jfkBytes, jfk].map(i => detectLanguage(i, o))]);
  for (const d of got) assert.ok(d.language === "en" && d.probability > 0.8 && d.probability <= 1, JSON.stringify(d));
  const own = await detectLanguage(jfk, { files: { detector, vad: files.vad } });
  assert.deepEqual(own, got[0]);
});

test("the answer is one of the candidates", async () => {
  const o = { files: { detector, vad: files.vad } };
  assert.equal((await detectLanguage(jfk, { ...o, candidates: ["ru", "en-US"] })).language, "en");
  assert.equal((await detectLanguage(jfk, { ...o, candidates: ["ja"] })).language, "ja");
  assert.equal(await detectLanguage(jfk, { ...o, candidates: ["xx"] }), null);
});

test("speech after a long silence is found; without speech there is no language", async () => {
  const o = { files: { detector, vad: files.vad } };
  assert.equal((await detectLanguage(concat(new Float32Array(16000 * 130), jfk), o)).language, "en");
  assert.equal(await detectLanguage(new Float32Array(16000 * 25), o), null);
  assert.equal(await detectLanguage(new Float32Array(0), o), null);
});

test("detection says what is wrong, and can be cancelled", async () => {
  const o = { files: { detector, vad: files.vad } }, reason = new Error("enough");
  await assert.rejects(detectLanguage(jfk, { ...o, signal: AbortSignal.abort(reason) }), e => e === reason);
  await assert.rejects(detectLanguage("missing.wav", o), code("ERR_AUDIO"));
  await assert.rejects(detectLanguage(jfk, { files: { detector: files.vad, vad: files.vad } }), code("ERR_MODEL"));
  for (const candidates of [[], "en", [""], [1]]) await assert.rejects(detectLanguage(jfk, { ...o, candidates }), TypeError);
  await assert.rejects(detectLanguage(undefined, o), TypeError);
  await assert.rejects(detectLanguage(jfk, { ...o, sampleRate: 1 }), RangeError);
});
