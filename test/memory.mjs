// Run by robust.test.mjs with --expose-gc: does one thing many times and prints the memory (MB) after each quarter.
import { detectLanguage, loadModel } from "../dist/index.js";
import { jfk, jfkBytes } from "./audio.mjs";
import { detector, files } from "./setup.mjs";

const [kind, times] = [process.argv[2], +process.argv[3]];
const en = { language: "en" }, pause = () => new Promise(r => setTimeout(r, 15));
const kept = await loadModel(files);
const jobs = {
  async load() {
    const m = await loadModel(files);
    await m.transcribe(jfk.subarray(0, 32000), en);
    m.close();
  },
  "load, not closed": () => loadModel(files).then(() => {}),
  file: () => kept.transcribe(jfkBytes, en),
  async "file, cancelled"() {
    const c = new AbortController(), t = kept.transcribe(jfk, { ...en, signal: c.signal });
    setTimeout(() => c.abort(), 15);
    await t.catch(() => {});
    // it stops soon after, not at once: on a slow machine many would run at the same time, and need more memory
    await kept.transcribe(jfk.subarray(0, 16000), en);
  },
  async stream() {
    const s = kept.stream(en);
    await s.push(jfk.subarray(0, 48000));
    await s.finish();
  },
  async "stream, closed early"() {
    const s = kept.stream(en), pushed = s.push(jfk);
    await pause();
    s.close();
    await pushed;
  },
  "stream, not closed": () => kept.stream(en).push(jfk.subarray(0, 8000)),
  detect: () => detectLanguage(jfk, { files: { detector, vad: files.vad } }),
  async "wrong input"() {
    await loadModel({ ...files, vad: files.model }).catch(() => {});
    await kept.transcribe(jfkBytes.subarray(0, 30), en).catch(() => {});
  },
};

const memory = [];
for (let i = 1; i <= times; i++) {
  await jobs[kind]();
  // what nobody holds any more is freed by the garbage collector
  if (i % 4 === 0) { globalThis.gc(); await new Promise(setImmediate); }
  if (i % (times / 4) === 0) {
    for (let k = 0; k < 4; k++) { globalThis.gc(); await pause(); }
    memory.push(Math.round(process.memoryUsage().rss / 2 ** 20));
  }
}
console.log(JSON.stringify(memory));
