// Packs what is published: tinyasr-node itself, and a package with the addon for each platform, of which npm installs
// the right one. Needs a build; takes the addons from the project folder or, with --all, all of them from the given one.
// Usage: node scripts/pack.mjs [--all folder]   → packages/*.tgz
import { execSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), out = join(root, "packages");
const all = process.argv[2] === "--all", from = all ? resolve(process.argv[3]) : root;
const { name, version, description, keywords, license, repository, homepage, bugs, type, exports, bin, engines, napi } =
  JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const about = { license, repository, homepage, bugs, engines };
const LEGAL = ["LICENSE", "NOTICE", "THIRD-PARTY-LICENSES.txt"];

/** What Rust calls a platform, in the words of Node.js and npm. */
function platform(target) {
  const [cpu, , system, abi] = target.split("-");
  const arch = { x86_64: "x64", aarch64: "arm64" }[cpu], os = { windows: "win32", darwin: "darwin", linux: "linux" }[system];
  if (!arch || !os) throw new Error(`unknown target ${target}`);
  const libc = { gnu: "glibc", musl: "musl" }[os === "linux" ? abi : ""];
  return { id: [os, arch, abi].filter(Boolean).join("-"), limits: { os: [os], cpu: [arch], ...(libc && { libc: [libc] }) } };
}

function pack(pkg, copy) {
  const dir = join(out, pkg.name);
  mkdirSync(dir, { recursive: true });
  copy(dir);
  for (const f of LEGAL) copyFileSync(join(root, f), join(dir, f));
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  execSync("npm pack --silent --pack-destination ..", { cwd: dir, stdio: "inherit" });
  rmSync(dir, { recursive: true });
}

rmSync(out, { recursive: true, force: true });
const platforms = napi.targets.map(platform);
for (const { id, limits } of platforms) {
  const file = `${napi.binaryName}.${id}.node`;
  if (!existsSync(join(from, file))) {
    if (all) throw new Error(`${file} is missing in ${from}`);
    continue;
  }
  const pkg = { name: `${name}-${id}`, version, description: `The addon of ${name} for ${id}`, ...about, ...limits, main: file };
  pack({ ...pkg, files: [file, ...LEGAL] }, dir => {
    copyFileSync(join(from, file), join(dir, file));
    writeFileSync(join(dir, "README.md"), `# ${pkg.name}\n\n${pkg.description}. Install \`${name}\`, not this package.\n`);
  });
}
const optionalDependencies = Object.fromEntries(platforms.map(({ id }) => [`${name}-${id}`, version]));
const own = ["dist", "native.cjs", "native.d.cts"];
pack({ name, version, description, keywords, ...about, type, exports, bin, files: [...own, ...LEGAL], optionalDependencies }, dir => {
  for (const f of [...own, "README.md"]) cpSync(join(root, f), join(dir, f), { recursive: true });
});
