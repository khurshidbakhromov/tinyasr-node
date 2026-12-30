// Run by robust.test.mjs: loads damaged copies of one model file and uses those that load. Prints what came of each.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TinyAsrError, detectLanguage, loadModel } from "../dist/index.js";
import { concat, jfk } from "./audio.mjs";
import { detector, files, paragraphs } from "./setup.mjs";

const [kind, count] = [process.argv[2], +process.argv[3]];
const good = readFileSync({ ...files, paragraphs, detector }[kind]);
const dir = mkdtempSync(join(tmpdir(), "tinyasr-test-")), path = join(dir, "damaged");
// long enough for paragraphs, if that is what is damaged
const audio = kind === "paragraphs" ? concat(...Array(4).fill([jfk, new Float32Array(16000)]).flat()) : jfk;

/** The same numbers on each run. */
let seed = 0;
const random = n => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};

const results = {};
for (let i = 0; i < count; i++) {
  seed = i * 7919 + 13;
  for (let k = 0; k < 5; k++) random(1);
  let bytes = Buffer.from(good);
  if (i % 5 === 0) bytes = bytes.subarray(0, random(bytes.length)); // cut off
  else { // wrong bytes: in the header, near it, or anywhere
    const reach = Math.min(bytes.length, [0, 256, 4096, 60000, Infinity][i % 5]);
    for (let n = 1 + random(i % 5 === 4 ? 200 : 4); n--;) bytes[random(reach)] = [0, 255, 127, random(256)][random(4)];
  }
  writeFileSync(path, bytes);
  console.error(`${kind} ${i}`); // the last one is the culprit if the process dies
  let result;
  try {
    if (kind === "detector") await detectLanguage(audio, { files: { detector: path, vad: files.vad } });
    else {
      const m = await loadModel({ ...files, [kind]: path });
      try { await m.transcribe(audio, { language: "en" }); } finally { m.close(); }
    }
    result = "worked";
  } catch (e) {
    result = e instanceof TinyAsrError ? e.code : String(e);
  }
  results[result] = (results[result] ?? 0) + 1;
}
rmSync(dir, { recursive: true });
console.log(JSON.stringify(results));
