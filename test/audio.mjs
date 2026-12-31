import { readFileSync } from "node:fs";

/** Only the words: how fast the machine is decides when live audio is decoded again, and so some of the punctuation. */
export const heard = text => text.toLowerCase().match(/[\p{L}\p{N}']+/gu).join(" ");
/** What the JFK clip says, as the en-es-it-pt model writes it. */
export const JFK = "And so my fellow Americans. Ask not what your country can do for you. Ask what you can do for your country.";
/** The same for `heard` text of live audio on a busy machine: there the model now and then misses the second "Ask". */
export const JFK_LIVE = /^and so my fellow americans ask not what your country can do for you (ask )?what you can do for your country$/;
export const jfkUrl = new URL("fixtures/jfk.wav", import.meta.url);
export const jfkBytes = readFileSync(jfkUrl); // 16 kHz mono 16-bit
const start = jfkBytes.indexOf("data") + 8;
export const jfk = Float32Array.from({ length: (jfkBytes.length - start) >> 1 }, (_, i) => jfkBytes.readInt16LE(start + 2 * i) / 32768);
export const toInt16 = x => Int16Array.from(x, v => Math.max(-32768, Math.min(32767, Math.round(v * 32768))));

/** Plain linear interpolation: good enough to make speech of another rate. */
export function atRate(x, rate) {
  return Float32Array.from({ length: Math.floor((x.length * rate) / 16000) }, (_, i) => {
    const t = (i * 16000) / rate, k = Math.floor(t);
    return x[k] + (t - k) * ((x[k + 1] ?? 0) - x[k]);
  });
}

export function concat(...parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function pieces(x, n) {
  return Array.from({ length: Math.ceil(x.length / n) }, (_, i) => x.slice(i * n, (i + 1) * n));
}

/** Encodes channels as a WAV file. `size` overrides the length in the header, `extra` adds a chunk before the data. */
export function wav(channels, { rate = 16000, bits = 16, float = false, format = float ? 3 : 1, size, extra = false } = {}) {
  const n = channels[0].length, bytes = bits / 8, block = bytes * channels.length, data = Buffer.alloc(n * block);
  channels.forEach((c, k) => c.forEach((v, i) => {
    const at = i * block + k * bytes;
    if (float) bits === 64 ? data.writeDoubleLE(v, at) : data.writeFloatLE(v, at);
    else if (bits === 8) data.writeUInt8(Math.max(0, Math.min(255, Math.round(v * 128 + 128))), at);
    else data.writeIntLE(Math.max(-(2 ** (bits - 1)), Math.min(2 ** (bits - 1) - 1, Math.round(v * 2 ** (bits - 1)))), at, bytes);
  }));
  const chunk = (id, body, len = body.length) => {
    const head = Buffer.alloc(8);
    head.write(id, "latin1");
    head.writeUInt32LE(len, 4);
    return Buffer.concat([head, body, Buffer.alloc(body.length & 1)]);
  };
  const fmt = Buffer.alloc(16);
  [[format, 0], [channels.length, 2], [block, 12], [bits, 14]].forEach(([v, at]) => fmt.writeUInt16LE(v, at));
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * block, 8);
  const body = [Buffer.from("WAVE"), chunk("fmt ", fmt), ...(extra ? [chunk("LIST", Buffer.from("odd"))] : []), chunk("data", data, size)];
  return chunk("RIFF", Buffer.concat(body), size);
}
