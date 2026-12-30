// The models the tests run on: downloaded once into .test-models (or TINYASR_TEST_CACHE), as a user would get them.
import { fileURLToPath } from "node:url";
import { downloadDetector, downloadModel } from "../dist/index.js";

export const cacheDir = process.env.TINYASR_TEST_CACHE || fileURLToPath(new URL("../.test-models", import.meta.url));
const all = await downloadModel("en-es-it-pt", { cacheDir, paragraphs: true });
export const files = { model: all.model, vad: all.vad };
export const paragraphs = all.paragraphs;
export const { detector } = await downloadDetector({ cacheDir });
