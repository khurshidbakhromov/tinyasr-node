// Copies the TinyASR engine source (not its ~1.2 GB of models) into vendor/tinyasr at a pinned commit and applies
// vendor/patches/*.patch to it. Changed files say so at the top, as the engine's license asks.
// Usage: node scripts/vendor-engine.mjs [commit]   (default: the commit in vendor/tinyasr.commit)
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "https://github.com/dkaraush/tinyasr";
const vendor = fileURLToPath(new URL("../vendor/", import.meta.url));
const pin = join(vendor, "tinyasr.commit");
const commit = process.argv[2] ?? readFileSync(pin, "utf8").trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`expected a full commit hash, got "${commit}"`);

const tmp = mkdtempSync(join(tmpdir(), "tinyasr-"));
// no trace2: tools that follow git commands through it open files in this short-lived checkout, which Windows then
// cannot delete
const env = { ...process.env, GIT_TRACE2_EVENT: "0" };
const git = (...args) => execFileSync("git", ["-C", tmp, "-c", "core.autocrlf=false", ...args], { stdio: "inherit", env });
try {
  git("init", "-q");
  git("fetch", "-q", "--depth", "1", "--filter=blob:none", REPO, commit);
  git("sparse-checkout", "set", "--no-cone", "/src/", "/Cargo.toml", "/LICENSE", "/README.md");
  git("checkout", "-q", "FETCH_HEAD");
  const patches = join(vendor, "patches");
  for (const p of readdirSync(patches).sort()) {
    git("apply", join(patches, p));
    console.log(`applied ${p}`);
  }
  const changed = execFileSync("git", ["-C", tmp, "diff", "--name-only"], { encoding: "utf8", env }).trim().split("\n");
  for (const p of changed.filter(Boolean)) {
    const path = join(tmp, p);
    writeFileSync(path, `// Modified for tinyasr-node by vendor/patches; the original is ${REPO}/blob/${commit}/${p}\n${readFileSync(path, "utf8")}`);
  }
  const out = join(vendor, "tinyasr");
  rmSync(out, { recursive: true, force: true });
  for (const p of ["src", "Cargo.toml", "LICENSE", "README.md"]) cpSync(join(tmp, p), join(out, p), { recursive: true });
  writeFileSync(pin, commit + "\n");
  console.log(`vendored ${REPO} at ${commit}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
