# tinyasr-node

Speech recognition for Node.js that runs on your own machine: recordings and live audio, 75 languages, no cloud and no
API key. Bindings for [TinyASR](https://github.com/dkaraush/tinyasr), a small and fast engine written in Rust.

- **Small**: a 1–2 MB addon, and ~35 MB per language, downloaded on first use.
- **Fast**: 79 times faster than real time with 4 threads on a desktop CPU (Ryzen 7 7800X3D), 44 times with one. No GPU.
- **Does not block**: recognition runs outside the event loop, any number at the same time on one loaded model.
- **Ready text**: punctuation, capitals, the time of every word, and paragraphs if you want them.
- **Language detection** for when you do not know what is spoken.

Try it on a recording, without installing anything but Node.js (formats other than WAV need
[ffmpeg](https://ffmpeg.org/download.html)):

```sh
npx tinyasr-node transcribe -l en talk.wav
```

> The API may still change before 1.0, so [what you think of it](#feedback-wanted) matters most now.

## Install

```sh
npm install tinyasr-node
```

Node.js 20.19 or newer, on Windows, macOS or Linux (glibc 2.17+ or musl, so Alpine too), x64 or arm64. Nothing is
compiled during installation. It works with `import` and `require`, and has TypeScript types.

There is no WebAssembly version for other systems, browsers or Node.js without addons. The separate package
[tinyasr-wasm](https://www.npmjs.com/package/tinyasr-wasm), by another author and not affiliated with this one, runs the
same engine in browsers and Node.js 24 or newer.

## Recordings

```js
import { loadModel } from "tinyasr-node";

const model = await loadModel("en"); // downloads the model the first time
const { text, words, duration } = await model.transcribe("speech.wav");

console.log(text); // And so my fellow Americans! Ask not what your country can do for you. …
console.log(words[0]); // { text: "And", start: 0.48, end: 0.64, join: false }

model.close(); // frees ~100 MB; from Node.js 24 on also: using model = await loadModel("en")
```

`transcribe` takes the path of a WAV file, the bytes of one, or raw mono samples (`Float32Array` or `Int16Array`, with
`sampleRate` if it is not 16000). Long files are read as they are decoded, so hours of audio need no more memory.

**Other formats** (MP3, M4A, video…) must be converted first, for example with ffmpeg:

```js
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const { stdout } = await promisify(execFile)(
  "ffmpeg", ["-v", "error", "-i", "talk.mp4", "-ac", "1", "-ar", "16000", "-f", "wav", "-"],
  { encoding: "buffer", maxBuffer: 2 ** 30 },
);
const { text } = await model.transcribe(stdout);
```

## Command line

The package has a command, `tinyasr`; `npx tinyasr` runs it in a project that has the package.

```sh
tinyasr transcribe talk.wav                  # detects the language, then writes the text
tinyasr transcribe -l en -f json *.wav       # one line of JSON for each file, with the time of every word
tinyasr transcribe -l en,es -o texts *.wav   # a .txt file for each in the folder texts
tinyasr transcribe -l en -f srt -o talk.srt talk.wav   # subtitles; also vtt
curl -s https://example.com/talk.mp3 | tinyasr transcribe -   # a recording from stdin
tinyasr listen -l en --mic                   # the microphone, with ffmpeg: a line for each sentence
tinyasr devices                              # the microphones, for --device
tinyasr detect talk.wav                      # which language is spoken
tinyasr download en --detector               # before going offline
tinyasr languages                            # the codes
```

It reads WAV files itself, and other audio and video files with [ffmpeg](https://ffmpeg.org/download.html), which must be
installed: in `PATH`, or with its path in `FFMPEG_PATH`. What ffmpeg converts, and stdin, is kept in a temporary file
until it is recognized; an hour converted takes 115 MB.

`listen --mic` records with ffmpeg: from PulseAudio, PipeWire or ALSA on Linux, on Windows from the first microphone
unless `--device` names another. On macOS the terminal must be allowed to use the microphone, and ffmpeg must be 9.1 or
newer: older ones lose most of the sound there. Even 9.1 sometimes garbles a stereo microphone on macOS, and then text
is missing or wrong; start again if that happens, or use a mono microphone, which should not be affected. Recording has
been tested on Linux, on Windows, and on macOS with a virtual microphone. Without `--mic` it takes raw mono samples from
stdin, `--encoding s16le` (default) or `f32le`, at `--rate 16000`.

Ctrl+C ends the audio and writes the rest; the second time it stops at once. With `-f json`, `listen` writes a line for
each event, like those of [live audio](#live-audio), and one with `"event":"end"` and the whole text.

`tinyasr --help` lists the options. Existing files are not overwritten without `--force`. In PowerShell write
`(ls *.wav)` instead of `*.wav`. The exit code is 0 for success, 1 if something failed, 2 for wrong usage and 130 after
Ctrl+C.

## Live audio

```js
const stream = model.stream({ sampleRate: 48000 });

stream.on("partial", draft => showGray(draft.text)); // may still change; replaces the last draft
stream.on("commit", part => append(part.text)); // final
stream.on("pause", ({ probability }) => {}); // how likely the speaker has finished

microphone.on("data", samples => stream.push(samples)); // Float32Array or Int16Array, mono, ~100 ms at a time
// …
const { text, words } = await stream.finish();
```

When audio can come faster than real time, as from a file, await each `push`, or it piles up in memory. `lowCpu: true`
helps slow machines keep up.

Capturing the microphone is up to you. With ffmpeg, for example, which writes bytes that must be made into samples:

```js
import { spawn } from "node:child_process";

const input = ["-f", "pulse", "-i", "default"]; // Linux; for others see below
const mic = spawn("ffmpeg", ["-v", "error", ...input, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]);
const stream = model.stream();
stream.on("commit", part => console.log(part.text));
process.once("SIGINT", () => mic.kill()); // Ctrl+C ends the recording

let rest = Buffer.alloc(0);
for await (const chunk of mic.stdout) {
  const bytes = Buffer.concat([rest, chunk]), even = bytes.length - (bytes.length % 2); // a sample has 2 bytes
  rest = bytes.subarray(even);
  await stream.push(new Int16Array(new Uint8Array(bytes.subarray(0, even)).buffer));
}
const { text } = await stream.finish();
```

On macOS `input` is `["-f", "avfoundation", "-i", ":default"]`, with ffmpeg 9.1 or newer, as older ones lose sound. On
Windows it is `["-f", "dshow", "-i", "audio=Name"]`, with a name from `ffmpeg -list_devices true -f dshow -i dummy`.

## Languages

```js
import { detectLanguage, languages, loadModel } from "tinyasr-node";

const found = await detectLanguage("speech.wav", { candidates: ["en", "es", "de"] });
if (found) {
  const model = await loadModel(found.language); // { language: "es", probability: 0.98 }
}
```

`detectLanguage` gives `null` if there is no speech. The fewer candidates, the surer the answer.

`loadModel` takes a code from `languages`, or a tag that means one of them (`"pt-BR"`, `"zh-TW"`). Many models know a few
related languages; give the name of a model (`"en-es-it-pt"`) and choose for each recording with
`transcribe(file, { language: "es" })`. One recording is recognized in one language.

<details><summary>All codes</summary>

Afrikaans `af`, Albanian `sq`, Amharic `am`, Arabic `ar`, Arabic (Algeria) `ar-DZ`, Arabic (Egypt) `ar-EG`, Arabic
(Gulf) `ar-Gulf`, Arabic (Iraq) `ar-IQ`, Arabic (Levantine) `ar-Levantine`, Arabic (Libya) `ar-LY`, Arabic
(Mauritania) `ar-MR`, Arabic (Morocco) `ar-MA`, Arabic (Sudan) `ar-SD`, Arabic (Tunisia) `ar-TN`, Arabic (Yemen)
`ar-YE`, Armenian `hy`, Assamese `as`, Azerbaijani `az`, Bangla `bn`, Bashkir `ba`, Belarusian `be`, Bosnian `bs`,
Bulgarian `bg`, Burmese `my`, Cantonese `yue`, Chinese (Simplified) `zh-Hans`, Chinese (Traditional) `zh-Hant`,
Croatian `hr`, Czech `cs`, Danish `da`, Dutch `nl`, English `en`, Estonian `et`, Finnish `fi`, French `fr`, Georgian
`ka`, German `de`, Greek `el`, Gujarati `gu`, Hebrew `he`, Hindi `hi`, Hindi (Devanagari) `hi-Deva`, Hungarian `hu`,
Icelandic `is`, Indonesian `id`, Italian `it`, Japanese `ja`, Japanese (Hiragana) `ja-Hira`, Japanese (Katakana)
`ja-Kana`, Kannada `kn`, Kazakh `kk`, Khmer `km`, Korean `ko`, Kurdish (Kurmanji) `ku-Kurmanji`, Kurdish (Sorani)
`ku-Sorani`, Kyrgyz `ky`, Lao `lo`, Latvian `lv`, Lithuanian `lt`, Macedonian `mk`, Malay `ms`, Malayalam `ml`,
Marathi `mr`, Marathi (Devanagari) `mr-Deva`, Mongolian `mn`, Norwegian (Bokmål) `no-Bokmål`, Norwegian (Nynorsk)
`no-Nynorsk`, Odia `or`, Persian `fa`, Polish `pl`, Portuguese `pt`, Punjabi `pa`, Romanian `ro`, Russian `ru`,
Serbian `sr`, Serbian (Latin) `sr_latn`, Sinhala `si`, Slovak `sk`, Slovenian `sl`, Spanish `es`, Swedish `sv`, Tajik
`tg`, Tamil `ta`, Tatar `tt`, Telugu `te`, Thai `th`, Turkish `tr`, Turkmen `tk`, Ukrainian `uk`, Urdu `ur`, Uzbek
(Cyrillic) `uz-Cyrl`, Uzbek (Latin) `uz-Latn`, Uzbek mixed with Russian `uz-Latin-Russian`, Vietnamese `vi`

</details>

## Options

For `transcribe` and `stream`:

| Option | |
| --- | --- |
| `language` | The language to recognize, when the model knows several |
| `phrases` | Names and rare words to expect, such as `["Kubernetes", "Anna Kowalczyk"]` |
| `phraseScore` | How strongly to favor them, default 1.3; if too high they are heard where they are not |
| `beam` | 1 (fastest) to 64, default 4 |
| `sampleRate` | Of raw samples, default 16000 |
| `signal` | An `AbortSignal` that cancels it |
| `lowCpu` | Only for `stream`: update the draft less often |

For `loadModel`:

| Option | |
| --- | --- |
| `paragraphs` | `true`: split texts over ~300 characters into paragraphs (0.7 MB more to download) |
| `threads` | Most threads for one recognition, default 4 |
| `cacheDir` | Where models are kept, see below |
| `offline` | Never use the network |
| `onProgress` | Called with `{ loaded, total }` in bytes during the download |
| `signal` | Cancels the download |

With paragraphs, a stream sends one `replace` event at the end: the whole text again, which replaces every commit.

## Models, offline use and Docker

Models come from [Hugging Face](https://huggingface.co/TelegramMessenger/TinyASR) at a fixed revision and are checked
against SHA-256 hashes that are part of this package. They are kept in `%LOCALAPPDATA%\tinyasr`,
`~/Library/Caches/tinyasr` or `~/.cache/tinyasr`; the option `cacheDir` or the variable `TINYASR_CACHE` changes that, and
`HF_ENDPOINT` names a mirror. Your audio never leaves the machine.

To have the model in an image, download it while building:

```dockerfile
FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
ENV TINYASR_CACHE=/app/models
RUN node -e 'require("tinyasr-node").downloadModel("en")'
COPY . .
CMD ["node", "server.js"]
```

Put `node_modules` into `.dockerignore`, or `COPY . .` also copies the addon for your own system into the image.

You can also give the paths of unpacked files yourself: `loadModel({ model: "en-ru-uk.tzf", vad: "silero_vad.onnx" })`.

## Errors

What can go wrong while running is a `TinyAsrError` with a `code`; wrong arguments are a `TypeError` or `RangeError`.

| Code | |
| --- | --- |
| `ERR_MODEL` | A model file is missing or damaged |
| `ERR_LANGUAGE` | The model does not have the language, or none was given |
| `ERR_AUDIO` | The audio cannot be read |
| `ERR_DOWNLOAD` | A model could not be downloaded, or is not there and `offline` is set |
| `ERR_CLOSED` | The model or stream was closed |
| `ERR_ENGINE` | The engine failed; the process and other recognitions go on |

## Native or WebAssembly

Other packages on npm run the same engine as WebAssembly. They also work in browsers; this one only in Node.js, where it
is faster and leaves the event loop free. Both engines on a Ryzen 7 7800X3D, with Windows, Node.js 24 and the English
model:

| | Native, 4 threads | Native, 1 thread | WebAssembly, 1 thread |
| --- | --- | --- | --- |
| A recording of 132 s | 1.4 s | 2.8 s | 10.7 s |
| Event loop blocked meanwhile | 1 ms | 1 ms | 10.7 s |
| Live audio of 44 s, given as fast as it is taken | 6.0 s | 9.8 s | 25.7 s |

The audio is a clip of 11 seconds, repeated; the times are the middle of three runs for the recording, and of one run for
live audio. Measured with version 0.1.0; WebAssembly is upstream's own build with relaxed SIMD, from the same commit of the
engine, called directly. In a worker it does not block the event loop either, and its build with threads was not
measured. To repeat this: `bench/compare.mjs`.

## Known limits

- The last word of a recording can be lost when a short pause comes before it
  ([upstream issue 107](https://github.com/dkaraush/tinyasr/issues/107)). A fix is included, but does not help always.
- Very short or unclear recordings, such as one or two words cut out of a sentence, can give an empty text.
- Quality differs between languages. In a small check with 136 recordings in 68 languages, 4% of the characters were wrong
  on average; Hebrew was the weakest.
- Language detection was right for 118 of the same 136 with all languages as candidates. Give it few.
- Speakers are not told apart, and speech is not translated.
- On Windows ARM64 the process crashed once, in a test, and the cause is not known
  ([issue 11](https://github.com/khurshidbakhromov/tinyasr-node/issues/11)). If that happens to you, please say so there.

## Feedback wanted

This is a young package. Most useful now:

- **Your language**: how good is the text? Report
  [wrong transcriptions](https://github.com/khurshidbakhromov/tinyasr-node/issues/new?template=transcription.yml).
- **Your system**: does it install and run? Live audio on macOS has been tested least. Report
  [bugs](https://github.com/khurshidbakhromov/tinyasr-node/issues/new?template=bug.yml).
- **The API**: what is missing or awkward, and what keeps you from using it? Tell it in
  [Discussions](https://github.com/khurshidbakhromov/tinyasr-node/discussions).

Pull requests are welcome; for something large, please open an issue first.

## Development

```sh
npm ci
npm run build      # needs Rust
npm test           # downloads ~250 MB of models the first time
npm run build:panic && npm run test:panic
npm run pack:all && npm run test:install
```

The engine is in `vendor/tinyasr`, copied by `scripts/vendor-engine.mjs` from a fixed commit, with the changes in
`vendor/patches`. To release, set the version in `package.json` and push the tag `v<version>`: CI builds, tests and
publishes the packages.

## License

[Apache-2.0](LICENSE), as TinyASR and its models. The libraries in the addon are listed in
[THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).
