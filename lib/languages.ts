import { PACKS, type Pack } from "./models.js";

/** Codes the models write in their own way. */
const OWN: Record<string, string> = { nb: "no-Bokmål", nn: "no-Nynorsk", kmr: "ku-Kurmanji", ckb: "ku-Sorani" };

const key = (code: string) => code.trim().toLowerCase().replaceAll("_", "-");

function exact(codes: readonly string[], tag: string): string | undefined {
  return codes.find(c => key(c) === key(tag));
}

/**
 * The one of a model's `codes` for a language tag: the code itself, the first variant of a plain language ("uz":
 * "uz-Latn"), or, for a tag with a region, the language in the script written there ("pt-BR": "pt", "zh-TW": "zh-Hant").
 */
export function matchLanguage(codes: readonly string[], tag: string): string | undefined {
  const find = (t: string) => exact(codes, t) ?? codes.find(c => key(c).split("-")[0] === key(t));
  const same = find(tag);
  if (same) return same;
  let given: Intl.Locale, script: string | undefined, usual: string | undefined;
  try {
    given = new Intl.Locale(key(tag));
    script = given.maximize().script;
    usual = new Intl.Locale(given.language).maximize().script;
  } catch {
    return undefined; // not a language tag
  }
  const own = OWN[given.language];
  if (own) return exact(codes, own);
  const written = exact(codes, `${given.language}-${script}`);
  // in another script than the language's usual one, nothing else will do: "uz-Arab" is not "uz-Latn"
  if (script !== usual) return written;
  const plain = find(given.language);
  return given.script ? (written ?? plain) : plain;
}

/** The model for a language, or a pack by its name ("en-es-it-pt"), which leaves the language open. */
export function findPack(name: string): { pack: Pack; language?: string } | undefined {
  for (const pack of PACKS) {
    const language = exact(pack.languages, name);
    if (language) return { pack, language };
  }
  // before the inexact match, for which "en-fa" is English as written in Iran
  const pack = PACKS.find(p => p.languages.length > 1 && name.includes("-") && p.file === `${name}.tzf.gz`);
  if (pack) return { pack };
  for (const pack of PACKS) {
    const language = matchLanguage(pack.languages, name);
    if (language) return { pack, language };
  }
  return undefined;
}

/** Codes of all languages there is a model for. */
export const languages: readonly string[] = Object.freeze([...new Set(PACKS.flatMap(p => p.languages))]);
