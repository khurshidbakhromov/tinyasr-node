// Publishes packages/*.tgz (scripts/pack.mjs), those for the platforms first. Only CI runs it, for a tag. What is on
// npm already is left out, so a run that broke off can be started again.
// Usage: node scripts/publish.mjs <tag> [--dry-run]
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), [tag, dry] = process.argv.slice(2);
const { name, version, napi } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (tag !== `v${version}`) throw new Error(`the tag is ${tag}, but package.json has version ${version}`);
if (dry !== undefined && dry !== "--dry-run") throw new Error(`unknown option ${dry}`);

const main = `${name}-${version}.tgz`;
const files = readdirSync(join(root, "packages")).filter(f => f.endsWith(`-${version}.tgz`) && f !== main);
if (files.length !== napi.targets.length) throw new Error(`packages for ${napi.targets.length} platforms expected, got: ${files}`);

const npm = (...args) => execFileSync("npm", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
function published(pkg) {
  try {
    return npm("view", `${pkg}@${version}`, "version").trim() === version;
  } catch (e) {
    if (/E404/.test(e.stderr)) return false;
    throw e;
  }
}
for (const file of [...files, main]) {
  const pkg = file.slice(0, -`-${version}.tgz`.length);
  if (published(pkg)) {
    console.log(`${pkg}@${version} is there already`);
    continue;
  }
  const options = ["--access", "public", "--tag", version.includes("-") ? "beta" : "latest"];
  npm("publish", `./packages/${file}`, ...options, ...(dry ? [dry] : ["--provenance"]));
  console.log(`${dry ? "would publish" : "published"} ${pkg}@${version}`);
}
