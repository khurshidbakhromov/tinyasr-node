import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { findFfmpeg } from "../dist/ffmpeg.js";
import { parseAvfoundation, parseDshow, parseSources } from "../dist/microphone.js";
import { JFK_LIVE, heard, jfk, jfkUrl, toInt16 } from "./audio.mjs";
import { cacheDir } from "./setup.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const windows = process.platform === "win32", need = !!process.env.TINYASR_NEED_FFMPEG;
const tmp = mkdtempSync(join(tmpdir(), "tinyasr-mic-"));
const children = [];
after(() => {
  for (const child of children) child.kill("SIGKILL"); // those of a failed test
  rmSync(tmp, { recursive: true, force: true });
});
let ffmpeg;
try { ffmpeg = findFfmpeg(); } catch {}

/** Starts the command. `ended` gives its exit code. */
function start(args, env) {
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, TINYASR_CACHE: cacheDir, ...env } });
  children.push(child);
  const o = { child, stdout: "", stderr: "", ended: new Promise(resolve => child.on("close", resolve)) };
  child.stdout.on("data", d => (o.stdout += d));
  child.stderr.on("data", d => (o.stderr += d));
  return o;
}

async function until(what, o) {
  for (let n = 0; n < 6000; n++) {
    if (what()) return;
    if (o.child.exitCode !== null) break;
    await sleep(5);
  }
  assert.fail(`did not happen: ${what}\n${o.stdout}\n${o.stderr}`);
}

// lists of devices

test("devices of Windows", () => {
  const now = `[in#0 @ 000001d6] "Integrated Camera" (video)
[in#0 @ 000001d6]   Alternative name "@device_pnp_\\\\?\\usb#vid_04f2"
[in#0 @ 000001d6] "Микрофон (Realtek(R) Audio)" (audio)
[in#0 @ 000001d6]   Alternative name "@device_cm_{33D9A762}\\wave_{8D2F}"
[in#0 @ 000001d6] "OBS Virtual Camera" (none)
[in#0 @ 000001d6] "Capture Card" (audio, video)
[in#0 @ 000001d6] Error opening input: Immediate exit requested
Error opening input file dummy.`;
  const names = ["Микрофон (Realtek(R) Audio)", "Capture Card"].map(name => ({ name }));
  assert.deepEqual(parseDshow(now), names);
  assert.deepEqual(parseDshow(now.replaceAll("\n", "\r\n")), names);
  const before5 = `[dshow @ 0000020e] DirectShow video devices (some may be both video and audio devices)
[dshow @ 0000020e]  "Integrated Camera"
[dshow @ 0000020e]     Alternative name "@device_pnp_x"
[dshow @ 0000020e] DirectShow audio devices
[dshow @ 0000020e]  "Microphone (USB)"
[dshow @ 0000020e]     Alternative name "@device_cm_y"
dummy: Immediate exit requested`;
  assert.deepEqual(parseDshow(before5), [{ name: "Microphone (USB)" }]);
  assert.deepEqual(parseDshow("[dshow @ 0] Could not enumerate audio only devices (or none found)."), []);
});

test("devices of macOS", () => {
  const text = `[AVFoundation indev @ 0x7f8] AVFoundation video devices:
[AVFoundation indev @ 0x7f8] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7f8] [1] Capture screen 0
[AVFoundation indev @ 0x7f8] AVFoundation audio devices:
[AVFoundation indev @ 0x7f8] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x7f8] [1] Someone’s AirPods [2]
[in#0 @ 0x7f8] Error opening input: Input/output error`;
  assert.deepEqual(parseAvfoundation(text), [{ name: "MacBook Pro Microphone" }, { name: "Someone’s AirPods [2]" }]);
  const since91 = text.replace("Microphone\n", "Microphone  [uid:BuiltInMicrophoneDevice]\n").replace("[2]\n", "[2]  [uid:AppleUSBAudioEngine:A:B:1] [serial:B]\n");
  assert.notEqual(since91, text);
  assert.deepEqual(parseAvfoundation(since91), parseAvfoundation(text));
  assert.deepEqual(parseAvfoundation(since91.replaceAll("\n", "\r\n")), parseAvfoundation(text));
  assert.deepEqual(parseAvfoundation("Unknown input format: 'avfoundation'"), []);
});

test("devices of Linux", () => {
  const text = `Auto-detected sources for pulse:
  alsa_output.pci.monitor [Monitor of Built-in Audio (HDMI)] (none)
* alsa_input.pci-0000_00_1f.3 [Built-in Audio Analog Stereo] (none)
  old [Without a kind]`;
  assert.deepEqual(parseSources(text), [
    { name: "alsa_input.pci-0000_00_1f.3", description: "Built-in Audio Analog Stereo" },
    { name: "alsa_output.pci.monitor", description: "Monitor of Built-in Audio (HDMI)" },
    { name: "old", description: "Without a kind" },
  ]);
  assert.deepEqual(parseSources("Auto-detected sources for pulse:\nCannot list sources: Generic error in an external library"), []);
});

test("devices with the real ffmpeg", { skip: !ffmpeg && !need && "ffmpeg is not installed" }, async () => {
  const o = start(["devices"]), code = await o.ended;
  assert.doesNotMatch(o.stdout, /\[uid:/);
  if (code === 0) assert.match(o.stdout, /^(\S.*\n)+$/);
  else assert.deepEqual([code, o.stdout, o.stderr], [1, "", "tinyasr: no microphone was found\n"]);
});

// recording from a stand-in for ffmpeg: never from the microphone of whoever runs the tests

const raw = join(tmp, "jfk.raw"), standIn = join(tmp, "ffmpeg");
writeFileSync(raw, toInt16(jfk));
writeFileSync(standIn, `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), sound = fs.readFileSync(${JSON.stringify(raw)});
fs.appendFileSync(process.env.LOG, args.join(" ") + "\\n");
const fail = why => { process.stderr.write("[in#0 @ 0x55] " + why + "\\nTo ignore this\\n"); process.exitCode = 1; };
switch (process.env.STANDIN) {
  case "nopulse": if (args.includes("pulse")) { fail("Unknown input format: 'pulse'"); break; } // else as "ok"
  case "ok": case "much": {
    // a pipe holds less than this: ended before the marker, some of the sound would be lost
    const all = process.env.STANDIN === "much" ? Buffer.concat(Array(20).fill(sound)) : sound;
    process.on("SIGTERM", () => { fs.writeFileSync(process.env.LOG + ".ended", ""); process.exit(255); });
    process.stdout.write(all, () => fs.writeFileSync(process.env.LOG + ".sent", ""));
    setTimeout(() => {}, 120_000);
    break;
  }
  case "none": fail("Error opening input: " + args[args.indexOf("-f") + 1]); break;
  case "unplugged": process.stdout.write(sound, () => fail("No such device")); break;
  case "silence": setInterval(() => process.stdout.write(Buffer.alloc(16000)), 20); break;
  // half of the sound, or all of it, as time goes by
  case "half": case "whole": {
    const share = process.env.STANDIN === "half" ? 16 : 32, t0 = Date.now();
    let sent = 0;
    setInterval(() => {
      const due = Math.floor((Date.now() - t0) * share / 2) * 2;
      process.stdout.write(Buffer.alloc(due - sent, 1));
      sent = due;
    }, 20);
    break;
  }
}
`);
chmodSync(standIn, 0o755);
const listen = (what, ...args) => {
  const LOG = join(tmp, `${what}.log`);
  writeFileSync(LOG, "");
  for (const what of ["sent", "ended"]) rmSync(`${LOG}.${what}`, { force: true });
  return Object.assign(start(["listen", "-l", "en", "--mic", ...args], { FFMPEG_PATH: standIn, STANDIN: what, LOG }), {
    tried: () => readFileSync(LOG, "utf8").trimEnd().split("\n"),
    /** Whether the stand-in has "sent" all its sound, or was "ended". */
    has: what => existsSync(`${LOG}.${what}`),
  });
};

test("records until Ctrl+C, and writes all that was said", { skip: windows }, async () => {
  const o = listen("ok", "--device", "my mic");
  await until(() => o.stderr && o.has("sent"), o);
  o.child.kill("SIGINT"); // at once: the sound waiting is recognized
  assert.equal(await o.ended, 0, o.stderr);
  assert.match(heard(o.stdout), JFK_LIVE);
  assert.equal(o.stderr.replace(SLOW, ""), "listening to my mic; Ctrl+C ends it\n");
  const input = process.platform === "darwin" ? "-f avfoundation -i :my mic" : "-f pulse -i my mic";
  assert.deepEqual(o.tried(), [
    `-nostdin -v error ${input} -ac 1 -ar 16000 -c:a pcm_s16le -flush_packets 1 -f s16le -`,
  ]);
});

const SLOW = "tinyasr: this machine recognizes slower than you speak; try --low-cpu or --beam 1\n";

test("much sound waits: it says so, but not with --quiet; the second Ctrl+C stops at once", { skip: windows }, async () => {
  for (const quiet of [false, true]) {
    const o = listen("much", "-f", "json", ...(quiet ? ["--quiet"] : []));
    await until(() => o.has("sent") && (quiet ? o.stdout.includes("commit") : o.stderr.includes(SLOW)), o);
    o.child.kill("SIGINT");
    await until(() => o.has("ended"), o); // minutes of sound still wait to be recognized
    o.child.kill("SIGINT");
    assert.deepEqual([await o.ended, o.stderr.replace(/^listening to .*\n/, "")], [130, quiet ? "" : SLOW]);
    assert.doesNotMatch(o.stdout, /"event":"end"/);
  }
});

test("without PulseAudio it takes ALSA", { skip: process.platform !== "linux" }, async () => {
  const o = listen("nopulse", "--quiet");
  await until(() => o.stdout, o);
  o.child.kill("SIGINT");
  assert.deepEqual([await o.ended, o.stderr], [0, ""]);
  assert.deepEqual(o.tried().map(l => l.split(" ").slice(3, 7).join(" ")), ["-f pulse -i default", "-f alsa -i default"]);
});

test("what ffmpeg says is the error if there is no sound", { skip: windows }, async () => {
  const o = listen("none"), said = process.platform === "darwin" ? ["avfoundation"] : ["pulse", "alsa"];
  assert.equal(await o.ended, 1);
  assert.equal(o.stderr, `tinyasr: cannot record: ${said.map(f => `[in#0] Error opening input: ${f}`).join("; ")}\n`);
});

test("a microphone that goes away: what was said is written, then the error", { skip: windows }, async () => {
  const o = listen("unplugged", "--quiet");
  assert.equal(await o.ended, 1);
  assert.match(heard(o.stdout), JFK_LIVE);
  assert.equal(o.stderr, "tinyasr: the recording ended: [in#0] No such device\n");
});

test("says if there is only silence", { skip: windows }, async () => {
  const o = listen("silence");
  await until(() => /only silence; .+\n/.test(o.stderr), o);
  o.child.kill("SIGINT");
  assert.deepEqual([await o.ended, o.stdout], [0, ""]);
  assert.equal(o.stderr.match(/only silence/g).length, 1);
});

test("says if ffmpeg loses sound, as those before 9.1 do on macOS", { skip: process.platform !== "darwin" }, async () => {
  const LOST = /this ffmpeg loses some of the sound/g;
  const [half, quiet, whole] = [listen("half"), listen("half", "--quiet"), listen("whole")];
  await until(() => LOST.test(half.stderr), half);
  await sleep(1500);
  for (const o of [half, quiet, whole]) o.child.kill("SIGINT");
  assert.deepEqual(await Promise.all([half, quiet, whole].map(o => o.ended)), [0, 0, 0]);
  assert.deepEqual([half, quiet, whole].map(o => o.stderr.match(LOST)?.length ?? 0), [1, 0, 0]);
});

// GitHub's Windows machines have no microphone. Not elsewhere: it would record
test("without a microphone", { skip: !(windows && need && process.env.GITHUB_ACTIONS) }, async () => {
  const o = start(["listen", "-l", "en", "--mic"]);
  assert.deepEqual([await o.ended, o.stdout, o.stderr], [1, "", "tinyasr: no microphone was found\n"]);
});

// a sound server of its own, whose only microphone is what is played on it
test("records from PulseAudio", { skip: !(process.platform === "linux" && need) }, async () => {
  const env = { HOME: tmp, XDG_RUNTIME_DIR: tmp, PULSE_RUNTIME_PATH: join(tmp, "pulse"), PULSE_SERVER: `unix:${join(tmp, "pulse", "native")}` };
  const load = ["module-native-protocol-unix", "module-null-sink sink_name=virtual rate=16000 channels=1"].flatMap(m => ["-L", m]);
  const options = { env: { ...process.env, ...env }, stdio: "ignore" };
  const server = spawn("pulseaudio", ["-n", "--daemonize=no", "--exit-idle-time=-1", ...load], options);
  let failed;
  const ended = new Promise(resolve => server.on("exit", resolve).on("error", e => resolve(failed = e)));
  try {
    const listed = () => new Promise(resolve => {
      execFile(process.execPath, [cli, "devices"], options, (e, stdout) => resolve(stdout));
    });
    let names = "";
    for (let n = 0; n < 50 && !names.includes("virtual"); n++) {
      assert.ok(!failed, failed);
      await sleep(100);
      names = await listed();
    }
    assert.equal(names, "virtual.monitor\tMonitor of Null Output\n");
    for (const device of [[], ["--device", "virtual.monitor"]]) {
      const o = start(["listen", "-l", "en", "--mic", "-f", "json", ...device], env);
      await until(() => o.stderr.includes("listening"), o);
      const played = await new Promise(resolve => {
        execFile("paplay", ["--device=virtual", fileURLToPath(jfkUrl)], options, e => resolve(e));
      });
      assert.equal(played, null);
      await sleep(300);
      o.child.kill("SIGINT");
      assert.equal(await o.ended, 0, o.stderr);
      const { event, duration, text } = JSON.parse(o.stdout.trimEnd().split("\n").at(-1));
      assert.equal(event, "end");
      assert.ok(duration > 10.9, `${duration} s of 11 s`);
      assert.match(heard(text), JFK_LIVE);
    }
  } finally {
    server.kill("SIGKILL");
    await ended; // while it ends by itself, it makes its folder again
  }
});
