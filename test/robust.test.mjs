// What must not happen in a long-running server: leaks, and crashes on damaged files. Each in a process of its own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

async function run(script, ...args) {
  const path = fileURLToPath(new URL(script, import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", path, ...args.map(String)], { timeout: 120_000 });
  return JSON.parse(stdout);
}

const often = { load: 24, "load, not closed": 24, file: 32, "file, cancelled": 120, stream: 60, "stream, closed early": 120, "stream, not closed": 120, detect: 32, "wrong input": 80 };
describe("memory does not grow", { concurrency: 3 }, () => {
  for (const [kind, times] of Object.entries(often)) {
    test(kind, async t => {
      const memory = await run("memory.mjs", kind, times);
      t.diagnostic(`${times} times, MB after each quarter: ${memory.join(", ")}`);
      // models kept by mistake would be 40 MB each, 700 MB in all; the allocator itself may hold on to one or two
      const limit = kind.startsWith("load") ? 150 : 60;
      assert.ok(Math.min(...memory.slice(2)) - memory[0] < limit, `${memory}`);
    });
  }
});

describe("a damaged file is refused or harmless", { concurrency: 3 }, () => {
  for (const kind of ["model", "vad", "paragraphs", "detector"]) {
    test(kind, async t => {
      const { worked = 0, ERR_MODEL = 0, ...other } = await run("damaged.mjs", kind, 40);
      t.diagnostic(`${ERR_MODEL} refused, ${worked} worked`);
      assert.deepEqual(other, {});
      assert.ok(ERR_MODEL >= 8 && worked + ERR_MODEL === 40);
    });
  }
});
