// Writes lib/models.ts: the files of a revision of the Hugging Face repository, with their hashes and languages.
// Usage: node scripts/update-models.mjs [revision]   (default: the revision in lib/models.ts; needs a build)
// Files whose hash is already in lib/models.ts are not downloaded again.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { loadModel } from "../dist/index.js";
import * as old from "../dist/models.js";

const revision = process.argv[2] ?? old.REVISION;
if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("give the full commit hash of a revision");
const HOST = "https://huggingface.co", REPO = old.REPO;
/** Files that are not language packs, and their names in lib/models.ts. */
const EXTRA = { "silero_vad.onnx.gz": "VAD", "tinypar.tpar.gz": "PARAGRAPHS", "tinylid.bin.gz": "DETECTOR" };

async function get(url) {
  const r = await fetch(url, { headers: { "accept-encoding": "identity" } });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r;
}

const tmp = mkdtempSync(join(tmpdir(), "tinyasr-models-"));
const known = new Map([...old.PACKS, old.VAD, old.PARAGRAPHS, old.DETECTOR].map(f => [f.sha256, f]));
const tree = await (await get(`${HOST}/api/models/${REPO}/tree/${revision}/models`)).json();

async function read({ path, size, lfs }, vadPath) {
  const name = path.slice("models/".length), sha256 = lfs.oid;
  const entry = { name, sha256, size };
  const same = known.get(sha256);
  if (same) return { ...entry, unpacked: same.unpacked, languages: same.languages };
  console.log(`downloading ${name}`);
  const gz = Buffer.from(await (await get(`${HOST}/${REPO}/resolve/${revision}/${path}`)).arrayBuffer());
  if (gz.length !== size || createHash("sha256").update(gz).digest("hex") !== sha256) throw new Error(`${name}: wrong hash`);
  const raw = gunzipSync(gz), file = join(tmp, name.slice(0, -3));
  writeFileSync(file, raw);
  let languages;
  if (!(name in EXTRA)) {
    const model = await loadModel({ model: file, vad: await vadPath() }, { threads: 1 });
    languages = [...model.languages];
    model.close();
    rmSync(file);
  }
  return { ...entry, unpacked: raw.length, languages };
}

try {
  const files = tree.filter(f => f.path.endsWith(".gz")), vadFile = files.find(f => f.path.endsWith("silero_vad.onnx.gz"));
  // only new packs need the VAD to be loaded
  let vad;
  const vadPath = () => (vad ??= (async () => {
    const r = await get(`${HOST}/${REPO}/resolve/${revision}/${vadFile.path}`), p = join(tmp, "vad.onnx");
    writeFileSync(p, gunzipSync(Buffer.from(await r.arrayBuffer())));
    return p;
  })());
  const done = [];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let f; (f = files.shift()); ) done.push(await read(f, vadPath));
  }));

  // The first pack with a language is the one it gets. English is best in en-ru-uk (upstream's benchmark and web demo
  // use it); for the others, a pack made for few languages goes before one that has them on the side.
  const packs = done.filter(f => f.languages).sort((a, b) =>
    (b.name === "en-ru-uk.tzf.gz") - (a.name === "en-ru-uk.tzf.gz") || a.languages.length - b.languages.length || (a.name < b.name ? -1 : 1));
  const q = JSON.stringify;
  const file = f => `file: ${q(f.name)}, sha256: ${q(f.sha256)}, size: ${f.size}, unpacked: ${f.unpacked}`;
  const extra = Object.entries(EXTRA).map(([name, id]) => {
    const f = done.find(f => f.name === name);
    if (!f) throw new Error(`${name} is missing`);
    return `export const ${id}: RemoteFile = {\n  ${file(f).replaceAll(", ", ",\n  ")},\n};\n`;
  });
  writeFileSync(new URL("../lib/models.ts", import.meta.url), `// Written by scripts/update-models.mjs; do not edit.

/** A gzipped file of the model repository. */
export interface RemoteFile {
  file: string;
  /** Of the gzipped file. */
  sha256: string;
  /** Bytes to download. */
  size: number;
  /** Bytes once unpacked. */
  unpacked: number;
}

export interface Pack extends RemoteFile {
  /** The codes the model itself uses. */
  languages: readonly string[];
}

export const REPO = ${q(REPO)};
export const REVISION = ${q(revision)};

${extra.join("\n")}
/** The first one with a language is the best for it. */
export const PACKS: readonly Pack[] = [
${packs.map(f => `  {\n    ${file(f).replaceAll(", ", ",\n    ")},\n    languages: [${f.languages.map(q).join(", ")}],\n  },`).join("\n")}
];
`);
  console.log(`${packs.length} packs at ${revision}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
