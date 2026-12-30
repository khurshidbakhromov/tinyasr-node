// Compares this addon with upstream's prebuilt WASM on the same audio: speed, blocking of the event loop, text.
// Usage: node bench/compare.mjs <native|wasm> <threads> <model.tzf> <silero_vad.onnx> <audio.wav> [upstream .wasm]
// The WAV must be 16 kHz mono 16-bit. Prints one JSON line.
import { readFileSync } from "node:fs";
import { joinWords as text, loadModel } from "../dist/index.js";

const [engine, threads, asr, vad, wav, wasmPath] = process.argv.slice(2);
const now = () => performance.now();
const CHUNK = 1600; // 100 ms

function readWav(path) {
  const b = readFileSync(path);
  let o = 12, fmt;
  while (b.toString("latin1", o, o + 4) !== "data") {
    if (b.toString("latin1", o, o + 4) === "fmt ") fmt = [b.readUInt16LE(o + 8), b.readUInt16LE(o + 10), b.readUInt32LE(o + 12), b.readUInt16LE(o + 22)];
    o += 8 + b.readUInt32LE(o + 4);
  }
  if (String(fmt) !== "1,1,16000,16") throw new Error(`need 16 kHz mono 16-bit PCM, got ${fmt}`);
  const n = Math.min(b.readUInt32LE(o + 4), b.length - o - 8) >> 1;
  return Float32Array.from({ length: n }, (_, i) => b.readInt16LE(o + 8 + 2 * i) / 32768);
}

async function native() {
  const m = await loadModel({ model: asr, vad }, { threads: +threads });
  return {
    file: async pcm => (await m.transcribe(pcm, { language: "en" })).words,
    stream() {
      const s = m.stream({ language: "en" });
      return { push: c => s.push(c), finish: async () => (await s.finish()).words };
    },
  };
}

function wasm() {
  const x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)), { env: { now: () => now() / 1000 } }).exports;
  const put = b => { const p = x.tinyasr_alloc(b.byteLength); new Uint8Array(x.memory.buffer).set(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), p); return p; };
  const json = p => { const m = new Uint8Array(x.memory.buffer); return JSON.parse(new TextDecoder().decode(m.slice(p, m.indexOf(0, p)))); };
  const [a, v] = [readFileSync(asr), readFileSync(vad)], err = x.tinyasr_alloc(512), en = put(Buffer.from("en\0"));
  const pa = put(a), m = x.tinyasr_load(pa, a.length, put(v), v.length, err, 512);
  if (!m) throw new Error("load failed");
  x.tinyasr_dealloc(pa, a.length);
  // the words of a session's events
  const done = [];
  const take = es => {
    for (const ev of es) {
      if (ev.type === "commit") done.push(...ev.words);
      if (ev.type === "replace") done.splice(0, Infinity, ...ev.words);
    }
  };
  return {
    file(pcm) {
      const p = put(pcm), f = x.tinyasr_file_new(m, en, 0, err, 512), out = [];
      x.tinyasr_file_push(f, p, pcm.length);
      x.tinyasr_file_finish(f);
      for (let r; (r = x.tinyasr_file_next(f)); ) out.push(...json(r));
      return out;
    },
    stream() {
      const s = x.tinyasr_session_new(m, en, x.tinyasr_clock(), 0, 0, err, 512);
      return {
        push(c) { const p = put(c), r = json(x.tinyasr_session_push(s, p, c.length)); x.tinyasr_dealloc(p, c.byteLength); take(r); },
        finish() { take(json(x.tinyasr_session_finish(s))); return done; },
      };
    },
  };
}

const round = (x, d = 0) => +x.toFixed(d);
const pcm = readWav(wav), audio = pcm.length / 16000;

let t = now();
const e = await (engine === "native" ? native() : wasm());
const loadMs = round(now() - t);

// longest gap between turns of the event loop: how long timers, sockets etc. had to wait
const turn = () => new Promise(r => setImmediate(r));
let last, gap, watching = true;
const watch = () => { last = now(); gap = 0; };
const beat = () => { const n = now(); gap = Math.max(gap, n - last); last = n; if (watching) setImmediate(beat); };
watch();
setImmediate(beat);
await turn();

watch();
t = now();
const fileText = text(await e.file(pcm));
const fileS = (now() - t) / 1000;
await turn();
const fileBlockMs = round(gap);

watch();
t = now();
const s = e.stream();
let worst = 0;
for (let i = 0; i < pcm.length; i += CHUNK) {
  const a = now();
  await s.push(pcm.slice(i, i + CHUNK));
  worst = Math.max(worst, now() - a);
  await turn();
}
const liveText = text(await s.finish());
const liveS = (now() - t) / 1000;
await turn();
watching = false;

console.log(JSON.stringify({
  engine, threads: +threads, audioS: round(audio, 1), loadMs, fileS: round(fileS, 2), fileX: round(audio / fileS), fileBlockMs,
  liveS: round(liveS, 2), liveX: round(audio / liveS, 1), worstPushMs: round(worst), liveBlockMs: round(gap),
  rssMB: round(process.memoryUsage().rss / 1e6), fileText, liveText,
}));
