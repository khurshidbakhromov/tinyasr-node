// Installs the packed packages (scripts/pack.mjs) as a user does, into an empty project, and uses them.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), packages = join(root, "packages");
const abi = { win32: "-msvc", linux: process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl" };
const platform = `${process.platform}-${process.arch}${abi[process.platform] ?? ""}`;
const cache = process.env.TINYASR_TEST_CACHE || join(root, ".test-models");
const env = { ...process.env, TINYASR_CACHE: cache, TINYASR_AUDIO: join(root, "test/fixtures/jfk.wav") };

let project;
const run = command => execSync(command, { cwd: project, env, encoding: "utf8", stdio: "pipe" });
const program = (name, text) => (writeFileSync(join(project, name), text), run(`node ${name}`).trim());

before(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "tinyasr-install-")));
  writeFileSync(join(project, "package.json"), '{ "name": "empty", "version": "1.0.0", "private": true }');
  const files = readdirSync(packages).filter(f => /^tinyasr-node-\d/.test(f) || f.startsWith(`tinyasr-node-${platform}-`));
  assert.equal(files.length, 2, `the package itself and the one for ${platform}, got ${files}`);
  run(`npm install --no-audit --no-fund ${files.map(f => `"${join(packages, f)}"`).join(" ")}`);
});
after(() => rmSync(project, { recursive: true, force: true }));

const HEAR = `loadModel("en").then(m => m.transcribe(process.env.TINYASR_AUDIO)).then(t => console.log(t.text))`;

test("import", () => {
  assert.match(program("a.mjs", `import { loadModel } from "tinyasr-node"; ${HEAR}`), /ask not what your country/i);
});

test("require", () => {
  assert.match(program("a.cjs", `const { loadModel } = require("tinyasr-node"); ${HEAR}`), /ask not what your country/i);
});

test("the command", () => {
  assert.match(run(`npx --no-install tinyasr transcribe -l en "${env.TINYASR_AUDIO}"`), /ask not what your country/i);
});

test("the types are found, and are right", () => {
  const use = `import { loadModel, type Transcript, type TinyAsrErrorCode } from "tinyasr-node";
    export async function f(): Promise<Transcript> {
      const m = await loadModel("en", { onProgress: p => p.loaded / p.total }), s = m.stream();
      s.on("commit", c => c.words[0]?.start.toFixed()).on("pause", p => p.probability);
      await s.push(new Float32Array(1600));
      // @ts-expect-error not an option
      m.transcribe("a.wav", { lang: "en" });
      return s.finish();
    }
    export const c: TinyAsrErrorCode = "ERR_AUDIO";`;
  for (const f of ["t.mts", "t.cts"]) writeFileSync(join(project, f), use);
  const tsc = join(root, "node_modules/typescript/bin/tsc"), types = join(root, "node_modules/@types");
  run(`node "${tsc}" --noEmit --strict --target es2022 --module nodenext --typeRoots "${types}" --types node t.mts t.cts`);
});

test("the licenses are there", () => {
  for (const p of ["tinyasr-node", `tinyasr-node-${platform}`]) {
    for (const f of ["LICENSE", "NOTICE", "THIRD-PARTY-LICENSES.txt", "README.md"]) {
      assert.ok(existsSync(join(project, "node_modules", p, f)), `${f} of ${p}`);
    }
  }
});
