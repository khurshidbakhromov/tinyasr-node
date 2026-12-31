import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { findFfmpeg } from "../dist/ffmpeg.js";
import { languages } from "../dist/index.js";
import { JFK, atRate, concat, heard, jfk, jfkBytes, jfkUrl, toInt16, wav } from "./audio.mjs";
import { cacheDir } from "./setup.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const talk = fileURLToPath(jfkUrl);
const env = { ...process.env, TINYASR_CACHE: cacheDir };

const windows = process.platform === "win32";
let ffmpeg;
try { ffmpeg = findFfmpeg(); } catch {}
const noFfmpeg = !ffmpeg && !process.env.TINYASR_NEED_FFMPEG && "ffmpeg is not installed";

const run = (args, { cwd, script = cli, input = "", ...more } = {}) =>
  new Promise(resolve => {
    const child = execFile(process.execPath, [script, ...args], { cwd, env: { ...env, ...more.env }, maxBuffer: 2 ** 26 },
      (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
    child.stdin.on("error", () => {}).end(input); // it may end without reading
  });

/** Runs it, and expects success and nothing but results. */
async function ok(args, options) {
  const r = await run(args, options);
  assert.equal(r.code, 0, r.stderr);
  return r;
}

async function wrong(args, why, options) {
  const r = await run(args, options);
  assert.deepEqual([r.code, r.stdout], [2, ""], `${args.join(" ")}: ${r.stderr}`);
  assert.match(r.stderr, why);
  assert.match(r.stderr, /^tinyasr: .*\nTry 'tinyasr --help'\.\n$/);
}

describe("tinyasr", { concurrency: 3 }, () => {
  let tmp, silence, broken;
  const fresh = name => {
    const dir = join(tmp, name);
    mkdirSync(dir);
    return dir;
  };
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "tinyasr-cli-"));
    silence = join(tmp, "silence.wav");
    broken = join(tmp, "broken.wav");
    writeFileSync(silence, wav([new Float32Array(32000)]));
    writeFileSync(broken, "ID3 this is an mp3 file, they say");
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  test("writes the text, and nothing else", async () => {
    const r = await ok(["transcribe", "-l", "en", talk]);
    assert.equal(heard(r.stdout), heard(JFK));
    assert.ok(r.stdout.endsWith(".\n"));
    assert.equal(r.stderr, "");
  });

  test("detects the language and says so, unless quiet", async () => {
    const [said, quiet] = await Promise.all([ok(["transcribe", talk]), ok(["transcribe", "--quiet", talk])]);
    assert.equal(heard(said.stdout), heard(JFK));
    assert.match(said.stderr, /^.*jfk\.wav: language en \(\d+%\)\n$/);
    assert.equal(quiet.stdout, said.stdout);
    assert.equal(quiet.stderr, "");
  });

  test("json has the words, and the probability only if the language was detected", async () => {
    const [given, among] = await Promise.all([
      ok(["transcribe", "-l", "en-US", "-f", "json", talk]),
      ok(["transcribe", "-l", "es,en,de", "--format=json", "--quiet", talk]),
    ]);
    const a = JSON.parse(given.stdout), b = JSON.parse(among.stdout);
    assert.equal(given.stdout, JSON.stringify(a) + "\n");
    assert.deepEqual(Object.keys(a), ["file", "language", "duration", "text", "words"]);
    assert.deepEqual(Object.keys(b), ["file", "language", "probability", "duration", "text", "words"]);
    assert.deepEqual([a.file, a.language, a.duration, b.language], [talk, "en", 11, "en"]);
    assert.ok(b.probability > 0.5 && b.probability <= 1);
    assert.equal(heard(a.text), heard(JFK));
    assert.equal(a.words[0].text, "And");
  });

  test("detects, with and without candidates", async () => {
    const [one, two, as] = await Promise.all([
      ok(["detect", talk]),
      ok(["detect", "-l", "en,es", talk, talk]),
      ok(["detect", "-f", "json", talk]),
    ]);
    assert.deepEqual([one.stdout, one.stderr], ["en\n", ""]);
    assert.equal(two.stdout, `${talk}: en\n`.repeat(2));
    const d = JSON.parse(as.stdout);
    assert.deepEqual([Object.keys(d), d.file, d.language], [["file", "language", "probability"], talk, "en"]);
  });

  test("several files, one of them bad: the others still run", async () => {
    const r = await run(["transcribe", "-l", "en", broken, talk, join(tmp, "missing.wav"), silence]);
    assert.equal(r.code, 1);
    const [first, second] = r.stdout.split(/\n\n(?=== )/);
    assert.equal(first.split("\n")[0], `== ${talk} ==`);
    assert.equal(heard(first.split("\n")[1]), heard(JFK));
    assert.equal(second, `== ${silence} ==\n\n`);
    const errors = r.stderr.trimEnd().split("\n");
    assert.equal(errors.length, 2, r.stderr);
    assert.ok(errors[0].startsWith(`tinyasr: ${broken}: `) && /ffmpeg/.test(errors[0]), errors[0]);
    assert.ok(errors[1].startsWith(`tinyasr: ${join(tmp, "missing.wav")}: `), errors[1]);
  });

  const raw = Buffer.from(toInt16(jfk).buffer);

  test("listen writes a line for each sentence or pause", async () => {
    const f32 = Buffer.from(atRate(jfk, 48000).buffer);
    const all = await Promise.all([
      ok(["listen", "-l", "en"], { input: raw }),
      ok(["listen", "-l", "en", "--rate", "48000", "--encoding", "f32le", "--low-cpu"], { input: f32 }),
      ok(["listen", "-l", "en"], { input: Buffer.concat([raw, Buffer.of(1)]) }), // half a sample at the end
    ]);
    for (const { stdout, stderr } of all) {
      const lines = stdout.split("\n");
      assert.equal(heard(stdout), heard(JFK));
      assert.ok(lines.length >= 4 && lines.at(-1) === "" && lines.slice(0, -1).every(l => l && l === l.trim()), stdout);
      assert.equal(stderr, "");
    }
    assert.deepEqual(await ok(["listen", "-l", "en"]), { code: 0, stdout: "", stderr: "" });
  });

  test("listen: json has the events, subtitles come at the end", async () => {
    const dir = fresh("listen"), out = join(dir, "out.srt");
    const [json] = await Promise.all([
      ok(["listen", "-l", "en", "-f", "json"], { input: raw }),
      ok(["listen", "-l", "en", "-f", "srt", "-o", out], { input: raw }),
    ]);
    const events = json.stdout.trimEnd().split("\n").map(l => JSON.parse(l)), end = events.at(-1);
    assert.ok(events.some(e => e.event === "partial" && e.text));
    assert.deepEqual([end.event, end.language, end.duration, heard(end.text)], ["end", "en", 11, heard(JFK)]);
    assert.deepEqual(events.filter(e => e.event === "commit").flatMap(e => e.words), end.words);
    assert.match(readFileSync(out, "utf8"), /^1\n00:00:00,\d{3} --> 00:00:0\d,\d{3}\nAnd so my fellow/);
    await wrong(["listen", "-l", "en", "-o", out], /exists already/, { input: raw });
  });

  test("listen refuses a WAV file", async () => {
    const r = await run(["listen", "-l", "en"], { input: jfkBytes });
    assert.deepEqual([r.code, r.stdout], [1, ""]);
    assert.match(r.stderr, /^tinyasr: stdin has a WAV file, not raw samples; use tinyasr transcribe -\n$/);
  });

  test("listen: the first Ctrl+C ends the audio, the second stops at once", { skip: windows }, async () => {
    for (const times of [1, 2]) {
      const child = spawn(process.execPath, [cli, "listen", "-l", "en", "-f", "json"], { env });
      let stdout = "", stderr = "", sent = false;
      child.stderr.on("data", d => (stderr += d));
      child.stdout.on("data", d => {
        stdout += d;
        if (sent || !stdout.includes("commit")) return;
        sent = true;
        for (let i = 0; i < times; i++) setTimeout(() => child.kill("SIGINT"), i * 5);
      });
      child.stdin.on("error", () => {});
      // no end; for the second one much is left to recognize when the signals come
      child.stdin.write(times === 1 ? raw : Buffer.concat(Array(20).fill(raw)));
      const code = await new Promise(resolve => child.on("close", resolve));
      assert.deepEqual([code, stderr], [times === 1 ? 0 : 130, ""]);
      assert.equal(/"event":"end"/.test(stdout), times === 1);
    }
  });

  test("- is a recording from stdin", async () => {
    const dir = fresh("stdin"), temp = fresh("stdin-temp"), o = { cwd: dir, input: jfkBytes, env: { TMPDIR: temp, TEMP: temp } };
    const [shown, , empty] = await Promise.all([
      ok(["transcribe", "-f", "json", "-", "--quiet"], o),
      ok(["transcribe", "-l", "en", "-o", "out", "-", silence], o),
      run(["transcribe", "-l", "en", "-"], { ...o, input: "" }),
      wrong(["detect", "-", talk, "-"], /only once/, o),
    ]);
    const t = JSON.parse(shown.stdout);
    assert.deepEqual([t.file, t.language, heard(t.text)], ["-", "en", heard(JFK)]);
    assert.equal(heard(readFileSync(join(dir, "out", "stdin.txt"), "utf8")), heard(JFK));
    assert.deepEqual([empty.code, empty.stdout, empty.stderr], [1, "", "tinyasr: -: it is empty\n"]);
    assert.deepEqual(readdirSync(temp), []);
  });

  // A-law is a WAV encoding that the addon does not read
  const alaw = () => {
    const bytes = wav([jfk.slice(0, 16000)], { bits: 8 });
    bytes.writeUInt16LE(6, 20);
    return bytes;
  };

  test("without ffmpeg, what needs it fails and says so", async () => {
    const odd = join(tmp, "alaw.wav"), none = fresh("no-ffmpeg");
    writeFileSync(odd, alaw());
    const r = await run(["transcribe", "-l", "en", broken, odd, tmp], { env: { PATH: none, Path: none, FFMPEG_PATH: "" } });
    assert.deepEqual([r.code, r.stdout], [1, ""]);
    const [first, second, third] = r.stderr.split("\n");
    assert.match(first, /broken\.wav: this format needs ffmpeg, which was not found; install it/);
    assert.match(second, /alaw\.wav: .*encoding/);
    assert.equal(third, `tinyasr: ${tmp}: it is a folder`);
  });

  test("other formats, through ffmpeg", { skip: noFfmpeg }, async () => {
    const dir = fresh("formats"), temp = fresh("formats-temp"), o = { cwd: dir, env: { TMPDIR: temp, TEMP: temp } };
    const make = (...args) => execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", talk, ...args], { cwd: dir });
    make("-c:a", "pcm_alaw", "alaw.wav");
    make("-c:a", "aac", "речь 1.mp4");
    make("-c:a", "flac", "talk.flac");
    const [all, piped, found, bad] = await Promise.all([
      ok(["transcribe", "-l", "en", "-f", "json", "alaw.wav", "речь 1.mp4", "talk.flac"], o),
      ok(["transcribe", "-l", "en", "-"], { ...o, input: readFileSync(join(dir, "речь 1.mp4")) }),
      ok(["detect", "-l", "en,de", "talk.flac"], o),
      run(["transcribe", "-l", "en", broken], o),
    ]);
    const parsed = all.stdout.trimEnd().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(parsed.map(t => t.file), ["alaw.wav", "речь 1.mp4", "talk.flac"]);
    for (const t of parsed) assert.equal(heard(t.text), heard(JFK), t.file);
    assert.equal(heard(piped.stdout), heard(JFK));
    assert.equal(found.stdout, "en\n");
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^tinyasr: .*broken\.wav: ffmpeg failed: .+\n$/);
    assert.deepEqual(readdirSync(temp), []);
  });

  test("a signal leaves no temporary file", { skip: windows }, async () => {
    for (const [signal, ...end] of [["SIGINT", 130, null], ["SIGTERM", null, "SIGTERM"], ["SIGHUP", null, "SIGHUP"]]) {
      const temp = fresh(`temp-${signal}`);
      const child = spawn(process.execPath, [cli, "transcribe", "-"], { env: { ...env, TMPDIR: temp } });
      let said = "";
      child.stderr.on("data", d => (said += d));
      const closed = new Promise(resolve => child.on("close", (...how) => resolve(how)));
      child.stdin.write(jfkBytes.subarray(0, 1000)); // and no end
      while (!readdirSync(temp).length) await sleep(5);
      child.kill(signal);
      assert.deepEqual(await closed, end, said);
      assert.deepEqual([readdirSync(temp), said], [[], ""]);
    }
  });

  test("json of several files is a line for each", async () => {
    const r = await ok(["transcribe", "-l", "en", "-f", "json", talk, silence]);
    const lines = r.stdout.trimEnd().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => l.file), [talk, silence]);
    assert.deepEqual([lines[1].text, lines[1].words], ["", []]);
  });

  test("subtitles", async () => {
    const dir = join(tmp, "subtitles");
    const [srt, vtt, none] = await Promise.all([
      ok(["transcribe", "-l", "en", "-f", "srt", talk]),
      ok(["transcribe", "-l", "en", "-f", "vtt", talk]),
      ok(["transcribe", "-l", "en", "-f", "srt", silence]),
      ok(["transcribe", "-l", "en", "-f", "srt", "-o", dir, talk, silence]),
    ]);
    const shown = text => text.split("\n").filter(l => /[a-z]{2}/.test(l)).join(" ");
    assert.match(srt.stdout, /^1\n00:00:0\d,\d{3} --> 00:00:0\d,\d{3}\nAnd so my fellow/);
    assert.match(vtt.stdout, /^WEBVTT\n\n00:00:0\d\.\d{3} --> 00:00:0\d\.\d{3}\nAnd so my fellow/);
    assert.equal(heard(shown(srt.stdout)), heard(JFK));
    assert.equal(heard(shown(vtt.stdout)), heard(JFK));
    assert.equal(none.stdout, "");
    assert.equal(readFileSync(join(dir, "jfk.srt"), "utf8"), srt.stdout);
    assert.equal(readFileSync(join(dir, "silence.srt"), "utf8"), "");
  });

  test("no speech: empty text with a language, a failure without", async () => {
    const [given, unknown, detected] = await Promise.all([
      run(["transcribe", "-l", "en", silence]),
      run(["transcribe", "-l", "en,es", silence]),
      run(["detect", silence]),
    ]);
    assert.deepEqual(given, { code: 0, stdout: "\n", stderr: "" });
    assert.deepEqual([unknown.code, unknown.stdout], [1, ""]);
    assert.match(unknown.stderr, /^tinyasr: .*silence\.wav: no speech .*-l\n$/);
    assert.deepEqual([detected.code, detected.stdout], [1, ""]);
    assert.match(detected.stderr, /no speech/);
  });

  test("-o writes a file, and overwrites only with --force", async () => {
    const out = join(fresh("one"), "text.out"), args = ["transcribe", "-l", "en", "-o", out, talk];
    assert.deepEqual(await run(args), { code: 0, stdout: "", stderr: "" });
    assert.equal(heard(readFileSync(out, "utf8")), heard(JFK));
    writeFileSync(out, "mine");
    await wrong(args, /exists already.*--force/);
    assert.equal(readFileSync(out, "utf8"), "mine");
    await ok([...args, "--force"]);
    assert.equal(heard(readFileSync(out, "utf8")), heard(JFK));
  });

  test("-o with several files makes a folder of them", async () => {
    const dir = join(fresh("many"), "new", "texts");
    const r = await run(["transcribe", "-l", "en", "-f", "json", "-o", dir, talk, broken, silence]);
    assert.deepEqual([r.code, r.stdout], [1, ""]);
    assert.deepEqual(readdirSync(dir).sort(), ["jfk.json", "silence.json"]);
    assert.equal(JSON.parse(readFileSync(join(dir, "silence.json"), "utf8")).text, "");
    // refused before any work, so not even the file that is not there yet is written
    const other = join(tmp, "other.wav");
    writeFileSync(other, jfkBytes);
    await wrong(["transcribe", "-l", "en", "-f", "json", "-o", dir, other, talk], /jfk\.json exists already/);
    assert.ok(!existsSync(join(dir, "other.json")));
  });

  test("two inputs for one output are refused before any work", async () => {
    const dir = fresh("collide"), out = join(dir, "out"), empty = fresh("collide-cache");
    for (const sub of ["a", "b"]) mkdirSync(join(dir, sub));
    writeFileSync(join(dir, "a", "Talk.wav"), jfkBytes);
    writeFileSync(join(dir, "b", "talk.wav"), jfkBytes);
    const args = ["transcribe", "-o", out, "--cache-dir", empty, join("a", "Talk.wav"), join("b", "talk.wav")];
    await wrong(args, /would both be written/, { cwd: dir });
    assert.ok(!existsSync(out));
    assert.deepEqual(readdirSync(empty), []);
  });

  test("an input is never overwritten, not even with --force", async () => {
    const own = join(fresh("own"), "own.wav");
    writeFileSync(own, jfkBytes);
    await wrong(["transcribe", "-l", "en", "--force", "-o", own, own], /one of the inputs/);
    assert.deepEqual(readFileSync(own), jfkBytes);
  });

  test("file names with spaces, other letters and a leading dash", async () => {
    const dir = fresh("odd"), names = ["my talk — речь 说话.wav", "-dash.wav"];
    for (const n of names) writeFileSync(join(dir, n), jfkBytes);
    const r = await ok(["transcribe", "-l", "en", "-o", "out", "--", ...names], { cwd: dir });
    assert.equal(r.stdout, "");
    assert.deepEqual(readdirSync(join(dir, "out")).sort(), ["-dash.txt", "my talk — речь 说话.txt"]);
  });

  test("phrases, beam, threads and paragraphs", async () => {
    const r = await ok(["transcribe", "-l", "en", "--phrase", "fellow Armenians", "--phrase", "Kubernetes",
      "--phrase-score", "4", "--beam", "4", "--threads", "2", "--paragraphs", talk]);
    assert.match(r.stdout, /fellow Armenians/);
  });

  test("download gets the models, and is silent", async () => {
    const r = await run(["download", "en", "en-es-it-pt", "--detector", "--paragraphs", "--offline"]);
    assert.deepEqual(r, { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(await run(["download", "--detector", "--offline"]), r);
  });

  test("offline with an empty folder fails", async () => {
    const empty = fresh("empty"), o = ["--offline", "--cache-dir", empty];
    const [t, d] = await Promise.all(
      [["transcribe", "-l", "en", talk], ["download", "en", "de", "--detector"]].map(a => run([...a, ...o])));
    assert.deepEqual([t.code, t.stdout, d.code, d.stdout], [1, "", 1, ""]);
    assert.match(t.stderr, /^tinyasr: .*jfk\.wav: .*offline[^\n]*\n$/);
    assert.match(d.stderr, /^tinyasr: en: .*offline.*\ntinyasr: de: .*offline.*\ntinyasr: detector: .*offline.*\n$/);
    const env = await run(["detect", talk, "--offline"], { env: { TINYASR_CACHE: empty } });
    assert.equal(env.code, 1);
    assert.deepEqual(readdirSync(empty), []);
  });

  test("lists the languages", async () => {
    const r = await ok(["languages"]);
    assert.equal(r.stdout, languages.join("\n") + "\n");
    assert.equal(r.stderr, "");
  });

  test("help and version", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const [help, short, after, v, none] = await Promise.all(
      [["--help"], ["-h"], ["transcribe", "--help"], ["--version"], []].map(a => run(a)));
    assert.match(help.stdout, /^Usage: tinyasr/);
    assert.deepEqual(short, help);
    assert.deepEqual(after, help);
    assert.deepEqual(v, { code: 0, stdout: `${version}\n`, stderr: "" });
    assert.deepEqual(none, { code: 2, stdout: "", stderr: help.stdout });
  });

  test("wrong usage", async () => {
    const cases = [
      [["speak"], /no command "speak"/],
      [["constructor"], /no command/],
      [["transcribe"], /at least one file/],
      [["detect"], /at least one file/],
      [["download"], /at least one language/],
      [["download", "--detector", "--paragraphs"], /needs a language/],
      [["download", "klingon"], /no language "klingon"/],
      [["languages", "en"], /no arguments/],
      [["languages", "--quiet"], /no option --quiet/],
      [["detect", "--beam", "4", talk], /no option --beam/],
      [["transcribe", "--detector", talk], /no option --detector/],
      [["transcribe", "--fast", talk], /--fast/],
      [["transcribe", talk, "-l"], /language/],
      [["transcribe", "-l", "klingon", talk], /no language "klingon"/],
      [["transcribe", "-l", "en-es-it-pt", talk], /no language/],
      [["detect", "-l", "en,", talk], /no language ""/],
      [["transcribe", "-f", "doc", talk], /no format "doc"; formats: text, json, srt, vtt/],
      [["transcribe", "-f", "toString", talk], /no format/],
      [["detect", "-f", "srt", talk], /no format "srt"/],
      [["transcribe", "-f", "srt", talk, broken], /srt of several files needs --output/],
      [["transcribe", "--beam", "wide", talk], /--beam must be a number/],
      [["transcribe", "--threads", "", talk], /--threads must be a number/],
      [["transcribe", "-l", "en", "--beam", "100", talk, talk], /beam must be a whole number/],
      [["transcribe", "-l", "en", "--phrase-score", "0", talk], /phraseScore/],
      [["detect", "--threads", "0", talk], /threads must be/],
      [["transcribe", "-o", "", talk], /--output/],
      [["transcribe", "-o", silence, talk, broken], /not a folder/],
      [["listen"], /one language/],
      [["listen", "-l", "en", "--device", "x"], /--device needs --mic/],
      [["listen", "-l", "en", "--mic", "--rate", "8000"], /are for stdin/],
      [["devices", "x"], /no arguments/],
      [["listen", "-l", "en,de"], /one language/],
      [["listen", "-l", "en", talk], /only samples from stdin/],
      [["listen", "-l", "en", "--encoding", "mp3"], /no encoding "mp3"; encodings: s16le, f32le/],
      [["listen", "-l", "en", "--rate", "1"], /sampleRate/],
      [["listen", "-l", "en", "--paragraphs"], /no option --paragraphs/],
      [["transcribe", "--rate", "8000", talk], /no option --rate/],
    ];
    for (const [args, why] of cases) await wrong(args, why);
  });

  test("a closed pipe ends it quietly", async () => {
    const child = spawn(process.execPath, [cli, "languages"], { env });
    child.stdout.destroy();
    let stderr = "";
    child.stderr.on("data", d => (stderr += d));
    const code = await new Promise(resolve => child.on("close", resolve));
    assert.deepEqual([code, stderr], [0, ""]);
  });

  test("without the addon, only what needs it fails", async () => {
    const dir = fresh("no-addon"), script = join(dir, "dist", "cli.js");
    cpSync(fileURLToPath(new URL("../dist", import.meta.url)), join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{ "type": "module", "version": "1.2.3" }');
    const [t, help, v, bad] = await Promise.all(
      [["transcribe", talk], ["--help"], ["--version"], ["transcribe"]].map(a => run(a, { script })));
    assert.deepEqual([t.code, t.stdout], [1, ""]);
    assert.match(t.stderr, /^tinyasr: .*no addon for this system: [^\n]*\n$/);
    assert.deepEqual([help.code, v.stdout, bad.code], [0, "1.2.3\n", 2]);
  });

  // Windows has no signals to send to a process
  test("Ctrl+C stops it with 130", { skip: windows }, async () => {
    const long = join(tmp, "long.wav");
    writeFileSync(long, wav([concat(...Array(60).fill(jfk))]));
    const child = spawn(process.execPath, [cli, "transcribe", long, talk], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => (stdout += d));
    child.stderr.on("data", d => {
      if (!stderr) child.kill("SIGINT"); // the first it says: the language, so it is at work
      stderr += d;
    });
    const code = await new Promise(resolve => child.on("close", resolve));
    assert.deepEqual([code, stdout], [130, ""], stderr);
    assert.doesNotMatch(stderr, /tinyasr:/);
  });
});
