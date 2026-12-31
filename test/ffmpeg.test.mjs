import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TinyAsrError } from "../dist/errors.js";
import { cleanUpSync, convert, findFfmpeg } from "../dist/ffmpeg.js";

const windows = process.platform === "win32";
const exe = windows ? "ffmpeg.exe" : "ffmpeg";
const jfk = fileURLToPath(new URL("fixtures/jfk.wav", import.meta.url));
const failure = why => e => e instanceof TinyAsrError && e.code === "ERR_AUDIO" && why.test(e.message) && !e.message.includes("\n");

// found before the tests change the environment
let ffmpeg;
try { ffmpeg = findFfmpeg(); } catch {}
const need = !!process.env.TINYASR_NEED_FFMPEG;

const saved = Object.fromEntries(["PATH", "FFMPEG_PATH", "TMPDIR", "TEMP", "TMP", "STANDIN"].map(k => [k, process.env[k]]));
const restore = names => {
  for (const k of names) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
};
const cwd = process.cwd();
// the real path, which process.cwd() gives: on macOS the temporary folder is behind a link
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ffmpeg-test-")));
/** Where the module makes its folders, so that one left behind is seen. */
const temp = join(tmp, "temp");
mkdirSync(temp);
beforeEach(() => {
  process.chdir(cwd);
  restore(["PATH", "FFMPEG_PATH", "STANDIN"]);
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = temp;
});
after(() => {
  process.chdir(cwd);
  restore(Object.keys(saved));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
});
const folder = name => mkdtempSync(join(tmp, `${name ?? "f"}-`));
const left = () => readdirSync(temp).filter(n => n.startsWith("tinyasr-"));
const file = (dir, name, content = "x", mode = 0o755) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
};

// the search

test("finds ffmpeg in the first absolute folder of PATH that has it", () => {
  delete process.env.FFMPEG_PATH;
  const empty = folder(), first = folder(), second = folder();
  mkdirSync(join(empty, exe)); // a folder of that name is not it
  const path = file(first, exe);
  file(second, exe);
  process.env.PATH = [join(tmp, "nothing"), empty, first, second].join(delimiter);
  assert.equal(findFfmpeg(), path);
});

test("never the current folder, nor a relative PATH entry", () => {
  delete process.env.FFMPEG_PATH;
  const dir = folder();
  file(dir, exe);
  mkdirSync(join(dir, "bin"));
  file(join(dir, "bin"), exe);
  process.chdir(dir);
  const entries = ["", ".", "bin", `.${windows ? "\\" : "/"}bin`, relative(dir, join(dir, "bin"))];
  if (windows) entries.push(dir.slice(2), `${dir.slice(0, 2)}bin`); // on the current drive, in its current folder
  process.env.PATH = entries.join(delimiter);
  assert.equal(findFfmpeg(), undefined);
  process.env.PATH = "";
  assert.equal(findFfmpeg(), undefined);
});

test("quoted PATH entries", { skip: !windows }, () => {
  delete process.env.FFMPEG_PATH;
  const dir = join(folder(), "a;b");
  mkdirSync(dir);
  const path = file(dir, exe);
  process.env.PATH = `"C:\\nothing";"${dir}"`;
  assert.equal(findFfmpeg(), path);
});

test("a file that cannot be executed is passed over", { skip: windows }, () => {
  delete process.env.FFMPEG_PATH;
  const no = folder(), yes = folder();
  file(no, exe, "x", 0o644);
  const path = file(yes, exe);
  process.env.PATH = [no, yes].join(delimiter);
  assert.equal(findFfmpeg(), path);
});

test("FFMPEG_PATH goes before PATH, and a wrong one is an error", async () => {
  const dir = folder(), other = folder();
  const path = file(dir, "my ffmpeg");
  file(other, exe);
  process.env.PATH = other;
  process.chdir(dir);
  process.env.FFMPEG_PATH = "my ffmpeg";
  assert.equal(findFfmpeg(), resolve(path));
  for (const wrong of [join(dir, "nothing"), dir]) {
    process.env.FFMPEG_PATH = wrong;
    assert.throws(findFfmpeg, failure(/FFMPEG_PATH/));
    await assert.rejects(convert(jfk), failure(/FFMPEG_PATH/));
  }
  assert.deepEqual(left(), []);
});

test("without ffmpeg, the error says what to do", async () => {
  delete process.env.FFMPEG_PATH;
  process.env.PATH = folder();
  await assert.rejects(convert(jfk), failure(/needs ffmpeg, which was not found; install it \(https:\/\/ffmpeg\.org/));
  assert.deepEqual(left(), []);
});

test("a missing input and a folder are refused before ffmpeg is looked for", async () => {
  process.env.FFMPEG_PATH = join(tmp, "nothing");
  await assert.rejects(convert(join(tmp, "no such file.mp3")), failure(/^there is no such file$/));
  await assert.rejects(convert(tmp), failure(/it is a folder/));
  assert.deepEqual(left(), []);
});

test("an aborted signal starts nothing", async () => {
  const reason = new Error("stop");
  await assert.rejects(convert(join(tmp, "nothing"), AbortSignal.abort(reason)), e => e === reason);
  assert.deepEqual(left(), []);
});

// a stand-in for ffmpeg, which does what STANDIN says: a script, or on Windows a program compiled from text

const SCRIPT = `
const fs = require("node:fs");
const args = process.argv.slice(2), out = args.at(-1);
switch (process.env.STANDIN) {
  case "ok": fs.writeFileSync(out, args.join("\\n")); break;
  case "fail":
    process.stderr.write("noise\\n".repeat(100000) + "[mp3 @ 0x5581cafe] Header missing\\r\\n\\nfile: Invalid data found\\n");
    process.exitCode = 1;
    break;
  case "silent": process.exitCode = 3; break;
  case "noaudio": process.stderr.write("Stream map '' matches no streams.\\nTo ignore this, add a trailing '?'.\\n"); process.exitCode = 1; break;
  case "signal": process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 60000); break;
  case "hang": fs.writeSync(fs.openSync(out, "w"), "begun"); setTimeout(() => {}, 60000); break;
}
`;
const SOURCE = `
using System; using System.IO; using System.Text; using System.Threading;
class StandIn {
  static int Main(string[] args) {
    string output = args[args.Length - 1];
    switch (Environment.GetEnvironmentVariable("STANDIN")) {
      case "ok": File.WriteAllText(output, string.Join("\\n", args), new UTF8Encoding(false)); return 0;
      case "fail":
        for (int i = 0; i < 20000; i++) Console.Error.Write("noise\\n");
        Console.Error.Write("[mp3 @ 0x5581cafe] Header missing\\r\\n\\nfile: Invalid data found\\n");
        return 1;
      case "silent": return 3;
      case "noaudio": Console.Error.Write("Stream map '' matches no streams.\\nTo ignore this, add a trailing '?'.\\n"); return 1;
      case "hang":
        FileStream f = new FileStream(output, FileMode.Create, FileAccess.Write, FileShare.None);
        f.WriteByte(1); f.Flush(); Thread.Sleep(60000); return 0;
    }
    return 2;
  }
}
`;
const csc = join(process.env.SystemRoot ?? "", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const skip = windows && !existsSync(csc) && "no C# compiler for the stand-in";
let standIn;
before(() => {
  if (skip) return;
  const dir = folder("stand-in");
  if (!windows) standIn = file(dir, exe, `#!${process.execPath}\n${SCRIPT}`);
  else {
    standIn = join(dir, exe);
    execFileSync(csc, ["/nologo", `/out:${standIn}`, file(dir, "standin.cs", SOURCE)]);
  }
});
const pretend = what => {
  process.env.FFMPEG_PATH = standIn;
  process.env.STANDIN = what;
};
/** When the stand-in or ffmpeg has begun to write. */
async function begun() {
  for (let n = 0; n < 10_000; n++) {
    const [dir] = left();
    if (dir && statSync(join(temp, dir, "audio.wav"), { throwIfNoEntry: false })) return;
    await sleep(2);
  }
  assert.fail("nothing was written");
}

test("runs ffmpeg with the input behind file:, and remove deletes the folder", { skip }, async () => {
  pretend("ok");
  const dir = folder();
  process.chdir(dir);
  const name = windows ? "-i http_x.mp3" : "-i http:x.mp3";
  file(dir, name);
  const { path, remove } = await convert(name);
  const args = readFileSync(path, "utf8").split("\n");
  assert.deepEqual(args.slice(0, 7), ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", args[6]]);
  assert.ok(args[6].startsWith("file:") && resolve(args[6].slice(5)) === args[6].slice(5), args[6]);
  assert.equal(args.slice(7).join(" "), `-map 0:a:0 -vn -sn -dn -ac 1 -ar 16000 -c:a pcm_s16le -rf64 auto -f wav ${path}`);
  assert.equal(left().length, 1);
  if (!windows) assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
  await remove();
  await remove();
  assert.deepEqual(left(), []);
});

test("a failure gives the last lines ffmpeg said, and leaves nothing", { skip }, async () => {
  pretend("fail");
  await assert.rejects(convert(jfk), e => {
    assert.ok(failure(/ffmpeg failed: .*\[mp3\] Header missing; file: Invalid data found$/)(e), e.message);
    return e.message.length < 800;
  });
  pretend("silent");
  await assert.rejects(convert(jfk), failure(/exit code 3/));
  pretend("noaudio");
  await assert.rejects(convert(jfk), failure(/it has no audio track/));
  assert.deepEqual(left(), []);
});

test("a program that does not run", async () => {
  process.env.FFMPEG_PATH = file(folder(), exe, "not a program");
  await assert.rejects(convert(jfk), failure(/did not run|ffmpeg failed|exit code/));
  assert.deepEqual(left(), []);
});

test("ffmpeg killed by a signal", { skip: windows }, async () => {
  pretend("signal");
  await assert.rejects(convert(jfk), failure(/killed by SIGTERM/));
  assert.deepEqual(left(), []);
});

test("an abort ends ffmpeg and leaves nothing", { skip }, async () => {
  pretend("hang");
  const stop = new AbortController(), reason = new Error("stop");
  const done = assert.rejects(convert(jfk, stop.signal), e => e === reason);
  await begun();
  stop.abort(reason);
  await done;
  assert.deepEqual(left(), []);
});

test("cleanUpSync removes what is in use", { skip }, async () => {
  pretend("ok");
  const made = await convert(jfk);
  pretend("hang");
  const done = assert.rejects(convert(jfk), failure(/./));
  while (left().length < 2) await sleep(2);
  while (!left().every(d => existsSync(join(temp, d, "audio.wav")))) await sleep(2);
  cleanUpSync();
  assert.deepEqual(left(), []);
  await done;
  await made.remove();
});

// the real ffmpeg

const real = (name, fn) =>
  test(name, { skip: !ffmpeg && !need && "ffmpeg is not installed" }, async () => {
    assert.ok(ffmpeg, "TINYASR_NEED_FFMPEG is set, and ffmpeg was not found");
    process.env.FFMPEG_PATH = ffmpeg;
    await fn();
  });
const run = (...args) => execFileSync(ffmpeg, ["-nostdin", "-v", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
const picture = ["-f", "lavfi", "-i", "color=c=black:s=64x64:r=10"];

/** The format and the length of the sound of a WAV file. */
function wav(path) {
  const b = readFileSync(path);
  assert.equal(b.toString("latin1", 8, 12), "WAVE");
  let format;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString("latin1", at, at + 4), size = b.readUInt32LE(at + 4);
    if (id === "fmt ") {
      format = { tag: b.readUInt16LE(at + 8), channels: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    }
    if (id === "data") return { ...format, seconds: size / 32000 };
    at += 8 + size + (size % 2);
  }
  assert.fail("no sound in the file");
}

async function converts(input) {
  const { path, remove } = await convert(input);
  try {
    const { seconds, ...format } = wav(path);
    assert.deepEqual(format, { tag: 1, channels: 1, rate: 16000, bits: 16 });
    assert.ok(Math.abs(seconds - 11) < 0.2, `${input}: ${seconds} s`);
  } finally {
    await remove();
  }
  assert.deepEqual(left(), []);
}

real("converts audio files", async () => {
  const dir = folder(), encoders = run("-encoders").toString();
  const kinds = [["flac", "flac"], ["mp3", "libmp3lame"], ["ogg", "libvorbis"], ["opus", "libopus"], ["m4a", "aac"]];
  for (const [ext, encoder] of kinds) {
    if (!new RegExp(`\\s${encoder}\\s`).test(encoders)) continue;
    const path = join(dir, `jfk.${ext}`);
    run("-i", jfk, "-c:a", encoder, path);
    await converts(path);
  }
  const stereo = join(dir, "stereo.wav");
  run("-i", jfk, "-ac", "2", "-ar", "44100", stereo);
  await converts(stereo);
});

real("takes the sound of a video", async () => {
  const path = join(folder(), "video.mp4");
  run(...picture, "-i", jfk, "-shortest", "-c:v", "mpeg4", "-c:a", "aac", path);
  await converts(path);
});

real("names with spaces, other letters and a leading dash", async () => {
  const dir = folder("папка с пробелом");
  process.chdir(dir);
  const name = "-i ünï 中文 файл %d #1.wav";
  copyFileSync(jfk, name);
  await converts(name);
});

real("a video without sound", async () => {
  const path = join(folder(), "mute.mp4");
  run(...picture, "-t", "1", "-c:v", "mpeg4", path);
  await assert.rejects(convert(path), failure(/it has no audio track/));
  assert.deepEqual(left(), []);
});

real("a text file named .mp3", async () => {
  const path = file(folder(), "words.mp3", "these are words, not sound\n".repeat(100));
  await assert.rejects(convert(path), failure(/ffmpeg failed: \S/));
  assert.deepEqual(left(), []);
});

real("abort in the middle", async () => {
  const path = join(folder(), "long.flac");
  run("-f", "lavfi", "-i", "sine=sample_rate=44100:duration=1800", "-ac", "2", path);
  const stop = new AbortController(), reason = new Error("stop");
  const done = assert.rejects(convert(path, stop.signal), e => e === reason);
  await begun();
  stop.abort(reason);
  await done;
  assert.deepEqual(left(), []);
});
