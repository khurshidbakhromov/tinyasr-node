// Writes THIRD-PARTY-LICENSES.txt: the licenses of the Rust crates that end up in the addon, on any platform.
// Usage: node scripts/licenses.mjs
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const cargo = (...args) => execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
/** For crates that do not carry the text, from their repository. */
const NAPI = `MIT License\n\nCopyright (c) 2020-present LongYinan\nCopyright (c) 2018 GitHub\n\n${MIT}`;
const MISSING = { napi: NAPI, "napi-sys": NAPI };

const metadata = JSON.parse(cargo("metadata", "--format-version", "1", "--locked"));
const tree = cargo("tree", "--locked", "-e", "normal,no-proc-macro", "--target", "all", "--prefix", "none", "--no-dedupe", "-f", "{p}");
const inside = new Set(tree.split("\n").map(l => l.split(" ").slice(0, 2).join(" ")));

/** The license text, and the crates that have the very same one. */
const texts = new Map();
for (const p of metadata.packages.sort((a, b) => (a.name < b.name ? -1 : 1))) {
  if (!p.source || !inside.has(`${p.name} v${p.version}`)) continue; // of this repository, or only used to build
  const dir = dirname(p.manifest_path);
  // where there is a choice it is MIT
  const names = readdirSync(dir).filter(n => /^licen[cs]e/i.test(n) && !/apache/i.test(n));
  const file = names.find(n => /mit/i.test(n)) ?? names[0];
  const text = file ? readFileSync(join(dir, file), "utf8").replaceAll("\r\n", "\n").trim() : MISSING[p.name];
  if (!text) throw new Error(`no license text in ${dir}`);
  texts.set(text, [...(texts.get(text) ?? []), `${p.name} ${p.version}  ${p.repository ?? ""}`.trim()]);
}
const RUST = `Copyright (c) The Rust Project Contributors\n\n${MIT}`;
texts.set(RUST, ["The Rust standard library  https://github.com/rust-lang/rust"]);

const line = "=".repeat(80);
const sections = [...texts].map(([text, crates]) => `\n${line}\n${crates.join("\n")}\n${line}\n\n${text}\n`);
writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), `The compiled addon contains these libraries.\n${sections.join("")}`);
console.log(`${[...texts.values()].flat().length} libraries, ${texts.size} licenses`);
