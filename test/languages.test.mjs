import assert from "node:assert/strict";
import { test } from "node:test";
import { findPack, languages, matchLanguage } from "../dist/languages.js";
import { PACKS } from "../dist/models.js";

const found = name => {
  const f = findPack(name);
  return f && [f.pack.file.replace(".tzf.gz", ""), f.language];
};

test("each language has a model that has it", () => {
  assert.equal(new Set(languages).size, languages.length);
  for (const l of languages) {
    const f = findPack(l);
    assert.equal(f.language, l);
    assert.ok(f.pack.languages.includes(l));
  }
});

test("a language gets the model that is best for it", () => {
  assert.deepEqual(found("en"), ["en-ru-uk", "en"]);
  assert.deepEqual(found("ru"), ["en-ru-uk", "ru"]);
  assert.deepEqual(found("es"), ["en-es-it-pt", "es"]);
  assert.deepEqual(found("bn"), ["bn", "bn"]);
  assert.deepEqual(found("fa"), ["fa", "fa"]);
});

test("tags with regions, scripts and other names", () => {
  for (const [tag, code] of Object.entries({
    "en-US": "en", "EN_gb": "en", "pt-BR": "pt", "es-419": "es", "ar-EG": "ar-EG", "ar-SY": "ar", "iw": "he",
    "uz": "uz-Latn", "uz-UZ": "uz-Latn", "uz-cyrl": "uz-Cyrl", "sr": "sr", "sr-Latn": "sr_latn", "sr-ME": "sr_latn",
    "zh": "zh-Hans", "zh-CN": "zh-Hans", "zh-TW": "zh-Hant", "zh-HK": "zh-Hant", "zh-Hant-HK": "zh-Hant",
    "no": "no-Bokmål", "nb": "no-Bokmål", "nb-NO": "no-Bokmål", "nn": "no-Nynorsk", "ku": "ku-Kurmanji", "ckb": "ku-Sorani",
    "hi-IN": "hi", "hi-Deva-IN": "hi-Deva", "ja-JP": "ja", "en-Latn-US": "en",
  })) assert.equal(findPack(tag)?.language, code, tag);
});

test("no language in a script or of a kind that was not asked for", () => {
  for (const tag of ["", " ", "xx", "sw", "english", "en,ru", "uz-Arab", "pa-PK", "a.tzf", "../en"]) assert.equal(findPack(tag), undefined, tag);
  assert.equal(matchLanguage(["zh-Hans"], "zh-TW"), undefined);
});

test("a model of several languages by its name", () => {
  assert.deepEqual(found("en-es-it-pt"), ["en-es-it-pt", undefined]);
  assert.deepEqual(found("en-fa"), ["en-fa", undefined]);
  assert.deepEqual(found("fr-DE"), ["fr-de", "fr"]);
  for (const p of PACKS) assert.equal(findPack(p.file.replace(".tzf.gz", "")).pack, p);
});
