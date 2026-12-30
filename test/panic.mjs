// A bug in the engine must reject a promise and leave the process and the model usable. The engine gives no way to cause
// one, so this runs on an addon built for it, with the release profile: `npm run test:panic`.
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const built = fileURLToPath(new URL("../target/panic-test/release/", import.meta.url));
const library = { win32: "tinyasr_node.dll", darwin: "libtinyasr_node.dylib" }[process.platform] ?? "libtinyasr_node.so";
copyFileSync(built + library, `${built}tinyasr.node`);
process.env.NAPI_RS_NATIVE_LIBRARY_PATH = `${built}tinyasr.node`;
const { TinyAsrError, loadModel } = await import("../dist/index.js");
const { JFK, jfk } = await import("./audio.mjs");
const { files } = await import("./setup.mjs");

const broken = { language: "en", phrases: ["panic!"] };
const failure = e => e instanceof TinyAsrError && e.code === "ERR_ENGINE" && /panicked: as asked/.test(e.message);

test("a panic of the engine is an error, and the model still works", async () => {
  using model = await loadModel(files);
  const good = model.transcribe(jfk, { language: "en" });
  await assert.rejects(model.transcribe(jfk, broken), failure);
  assert.equal((await good).text, JFK);
  assert.equal((await model.transcribe(jfk, { language: "en" })).text, JFK);
});

test("a stream whose engine panicked says so on every call", async () => {
  using model = await loadModel(files);
  const s = model.stream(broken);
  await assert.rejects(s.push(jfk), failure);
  await assert.rejects(s.push(jfk), failure);
  await assert.rejects(s.finish(), failure);
});
