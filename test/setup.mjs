import { join } from "node:path";

const dir = process.env.TINYASR_TEST_MODELS;
if (!dir) throw new Error("set TINYASR_TEST_MODELS to the folder with en-es-it-pt.tzf, silero_vad.onnx, tinypar.tpar and tinylid.bin, uncompressed");
export const files = { model: join(dir, "en-es-it-pt.tzf"), vad: join(dir, "silero_vad.onnx") };
export const paragraphs = join(dir, "tinypar.tpar");
export const detector = join(dir, "tinylid.bin");
