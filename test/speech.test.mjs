// Real people in several languages and scripts; the models are downloaded on the first run (~210 MB).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { detectLanguage, joinWords, loadModel } from "../dist/index.js";
import { concat, pieces } from "./audio.mjs";
import { cacheDir } from "./setup.mjs";

const url = l => new URL(`fixtures/speech/${l}.wav`, import.meta.url);
const clips = JSON.parse(readFileSync(new URL("fixtures/speech/clips.json", import.meta.url)));
const samples = l => {
  const b = readFileSync(url(l));
  return Float32Array.from({ length: (b.length - 44) >> 1 }, (_, i) => b.readInt16LE(44 + 2 * i) / 32768);
};

/** Share of wrong characters; case, spaces and punctuation do not count. */
function errors(want, got) {
  const [a, b] = [want, got].map(s => [...s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "")]);
  let row = b.map((_, j) => j + 1);
  row.unshift(0);
  a.forEach((c, i) => {
    const next = [i + 1];
    b.forEach((d, j) => next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + (c !== d))));
    row = next;
  });
  return row.at(-1) / a.length;
}

const models = {};
before(async () => {
  for (const { language } of clips) models[language] = await loadModel(language, { cacheDir });
});
after(() => Object.values(models).forEach(m => m.close()));

for (const { language, text } of clips) {
  test(`${language}: from a file, live, and by its sound`, async () => {
    const model = models[language], file = await model.transcribe(url(language));
    assert.ok(errors(text, file.text) < 0.12, file.text);
    file.words.forEach((w, i) => assert.ok(w.start <= w.end && w.end <= file.duration + 0.1 && (!i || w.start >= file.words[i - 1].start), JSON.stringify(w)));

    const s = model.stream(), heard = [];
    s.on("commit", c => heard.push(...c.words));
    for (const p of pieces(samples(language), 1600)) await s.push(p);
    const live = await s.finish();
    assert.ok(errors(text, live.text) < 0.2, live.text);
    assert.equal(joinWords(heard), live.text);

    const { language: found, probability } = await detectLanguage(url(language), { cacheDir });
    assert.equal(found.split("-")[0], language);
    assert.ok(probability > 0.5, `${probability}`);
  });
}

test("models of different languages at the same time do not mix", async () => {
  const one = await Promise.all(clips.map(c => models[c.language].transcribe(url(c.language))));
  const jobs = Array.from({ length: 3 }, () => clips).flat();
  const got = await Promise.all(jobs.map(c => models[c.language].transcribe(url(c.language))));
  got.forEach((t, i) => assert.equal(t.text, one[i % clips.length].text));
});

// vendor/patches/0002: this gave no text at all
test("a recording that starts in the middle of a word is not lost", async () => {
  const { text } = await models.es.transcribe(samples("es").subarray(4.5 * 16000));
  assert.match(text, /sistema solar giraba en torno al sol/i);
});

// vendor/patches/0003 and 0004: this gave no text at all with a beam, only with `beam: 1`
test("a short piece out of the middle of speech is not lost", async () => {
  const x = samples("es").subarray(4.11 * 16000, 6.37 * 16000), want = /comentó que el sistema solar giraba en torno/i;
  assert.match((await models.es.transcribe(x)).text, want);
  const s = models.es.stream();
  await s.push(x);
  assert.match((await s.finish()).text, want);
});

// https://github.com/dkaraush/tinyasr/issues/107: still happens at times
test("the last word after a pause is not lost", { todo: "upstream issue 107" }, async () => {
  const x = samples("de"), { words } = await models.de.transcribe(x), last = words.at(-1);
  const at = t => Math.floor(t * 16000), room = x.subarray(0, at(0.2));
  const cut = concat(x.subarray(0, at(words.at(-6).end)), room, room, room, room, x.subarray(at(last.start - 0.03)));
  assert.match((await models.de.transcribe(cut)).text, new RegExp(last.text.replace(/\W+$/, ""), "i"));
});
