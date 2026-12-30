//! Node.js addon for the TinyASR engine (vendor/tinyasr). Internal: the public API is lib/index.ts, which checks the
//! arguments and names the errors.
//!
//! No recognition runs on the JavaScript thread. Loading, each transcription and each live stream get a thread of
//! their own that settles promises. The engine's `Session` borrows its `Models` and is not `Send`, so a stream's
//! thread owns both for the whole life of the stream and takes its audio from a channel; no unsafe code is needed.
#![deny(unsafe_code)]

mod audio;

use std::any::Any;
use std::fs::File;
use std::io::{BufReader, Cursor, Read};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;

use napi::bindgen_prelude::*;
use napi::{Env, JsDeferred};
use napi_derive::napi;

use audio::{Resampler, Wav};

type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;
type Deferred<T> = JsDeferred<T, Resolver<T>>;

/// A failure: what kind (lib/index.ts makes it the error's `code`) and why.
#[derive(Clone)]
struct Fail(&'static str, String);

type Outcome<T> = std::result::Result<T, Fail>;

impl From<Fail> for Error {
    fn from(Fail(kind, why): Fail) -> Error {
        Error::from_reason(format!("{kind}: {why}"))
    }
}

fn model_fail(why: impl Into<String>) -> Fail {
    Fail("MODEL", why.into())
}

fn audio_fail(why: impl Into<String>) -> Fail {
    Fail("AUDIO", why.into())
}

fn closed(what: &str) -> Fail {
    Fail("CLOSED", format!("the {what} is closed"))
}

/// A recognized word, times in seconds from the start of the audio. `join`: no space before it.
#[napi(object, object_from_js = false)]
pub struct Word {
    pub text: String,
    pub start: f64,
    pub end: f64,
    pub join: bool,
}

/// `kind` says which other fields are set: commit, replace (words), partial (open, tail), eou (at, p).
#[napi(object, object_from_js = false)]
pub struct StreamEvent {
    pub kind: &'static str,
    pub words: Option<Vec<Word>>,
    pub open: Option<Vec<Word>>,
    pub tail: Option<Vec<Word>>,
    pub at: Option<f64>,
    pub p: Option<f64>,
}

#[napi(object, object_from_js = false)]
pub struct FileResult {
    pub words: Vec<Word>,
    /// Seconds of audio.
    pub duration: f64,
}

/// The language heard, by its code among the candidates, and its probability among them.
#[napi(object, object_from_js = false)]
pub struct Detected {
    pub language: String,
    pub probability: f64,
}

#[napi(object, object_to_js = false)]
pub struct Settings {
    pub language: String,
    pub beam: Option<u32>,
    pub phrases: Option<Vec<String>>,
    pub phrase_score: Option<f64>,
    /// Of raw samples; a WAV file says its own.
    pub sample_rate: u32,
    /// Live only.
    pub low_cpu: Option<bool>,
}

impl Settings {
    fn beam(&self) -> usize {
        self.beam.map_or(tinyasr::DEFAULT_BEAM, |b| b.max(1) as usize)
    }

    fn score(&self) -> f32 {
        self.phrase_score.unwrap_or(0.0) as f32 // 0: the engine's default
    }

    fn phrases(&self) -> Vec<&str> {
        self.phrases.iter().flatten().map(String::as_str).collect()
    }
}

/// f32 to f64 without digits the engine never meant (0.52, not 0.5199999809).
fn num(x: f32) -> f64 {
    (x as f64 * 1000.0).round() / 1000.0
}

fn words(ws: Vec<tinyasr::Word>) -> Vec<Word> {
    ws.into_iter().map(|w| Word { text: w.text, start: num(w.start), end: num(w.end), join: w.join }).collect()
}

fn event(e: tinyasr::Event) -> StreamEvent {
    let none = StreamEvent { kind: "", words: None, open: None, tail: None, at: None, p: None };
    match e {
        tinyasr::Event::Commit(ws) => StreamEvent { kind: "commit", words: Some(words(ws)), ..none },
        tinyasr::Event::Replace(ws) => StreamEvent { kind: "replace", words: Some(words(ws)), ..none },
        tinyasr::Event::Partial { open, tail } => {
            StreamEvent { kind: "partial", open: Some(words(open)), tail: Some(words(tail)), ..none }
        }
        tinyasr::Event::Eou { at, p } => StreamEvent { kind: "eou", at: Some(num(at)), p: Some(num(p)), ..none },
    }
}

/// Runs `f`; an engine panic becomes an error.
fn guard<T>(f: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|p: Box<dyn Any + Send>| {
        let why = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned());
        Err(Fail("ENGINE", format!("the engine panicked: {}", why.unwrap_or_else(|| "unknown reason".into()))))
    })
}

/// Only in the build that test/panic.mjs makes: the phrase "panic!" stands for a bug in the engine.
fn panic_if_asked(s: &Settings) {
    if cfg!(feature = "panic-test") && s.phrases().contains(&"panic!") {
        panic!("as asked");
    }
}

fn settle<T: ToNapiValue + Send + 'static>(d: Deferred<T>, r: Outcome<T>) {
    match r {
        Ok(v) => d.resolve(Box::new(move |_| Ok(v))),
        Err(e) => d.reject(e.into()),
    }
}

fn start(name: &str, f: impl FnOnce() + Send + 'static) -> Result<()> {
    let t = thread::Builder::new().name(name.into()).spawn(f);
    t.map(drop).map_err(|e| Fail("ENGINE", format!("cannot start a thread: {e}")).into())
}

/// Loads a recognizer (.tzf), Silero VAD (.onnx) and, if given, the paragraph model (.tpar), all uncompressed.
#[napi(ts_return_type = "Promise<NativeModel>")]
pub fn load_model(env: &Env, asr: String, vad: String, paragraphs: Option<String>, threads: u32) -> Result<Object<'_>> {
    let (d, promise): (Deferred<NativeModel>, _) = env.create_deferred()?;
    start("tinyasr-load", move || {
        let r = guard(|| {
            // the engine's own message for a missing file does not say which
            for path in [&asr, &vad].into_iter().chain(&paragraphs) {
                File::open(path).map_err(|e| model_fail(format!("cannot read {path}: {e}")))?;
            }
            let mut m = tinyasr::Models::load_file(PathBuf::from(&asr), PathBuf::from(&vad))
                .map_err(|e| model_fail(format!("{e} (loading {asr} and {vad})")))?;
            if let Some(p) = &paragraphs {
                m.set_para_file(Some(p.as_ref())).map_err(|e| model_fail(format!("{e} (loading {p})")))?;
            }
            m.set_threads(threads.max(1) as usize);
            Ok(NativeModel { m: Mutex::new(Some(Arc::new(m))) })
        });
        settle(d, r);
    })?;
    Ok(promise)
}

/// Asks a running transcription to stop.
#[napi]
#[derive(Default)]
pub struct Canceller {
    flag: Arc<AtomicBool>,
}

#[napi]
impl Canceller {
    #[napi(constructor)]
    pub fn new() -> Canceller {
        Canceller::default()
    }

    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
    }
}

/// Audio as JavaScript gives it: the path of a WAV file, mono samples, or the bytes of a WAV file.
#[napi]
pub type Audio = Either4<String, Float32Array, Int16Array, Uint8Array>;

/// Audio on its way to a thread; a file is opened there.
enum Source {
    File(String),
    Bytes(Vec<u8>),
    Samples(Vec<f32>, u32),
}

impl Source {
    /// Copies what JavaScript may change once the call has returned.
    fn new(audio: Audio, rate: u32) -> Source {
        match audio {
            Either4::A(path) => Source::File(path),
            Either4::B(x) => Source::Samples(x.iter().map(|&x| audio::clean(x)).collect(), rate),
            Either4::C(x) => Source::Samples(x.iter().map(|&x| audio::from_i16(x)).collect(), rate),
            Either4::D(b) => Source::Bytes(b.to_vec()),
        }
    }
}

/// Seconds of audio read at a time.
const BLOCK_S: usize = 10;

/// Whether to go on reading.
type More = bool;

/// Reads `source` in blocks of 16 kHz mono; returns the length of what was read in seconds.
fn feed(source: Source, mut to: impl FnMut(&[f32]) -> Outcome<More>) -> Outcome<f64> {
    match source {
        Source::File(path) => {
            let f = File::open(&path).map_err(|e| audio_fail(format!("cannot read {path}: {e}")))?;
            feed_wav(BufReader::new(f), to).map_err(|e| match e {
                Fail("AUDIO", why) => audio_fail(format!("{path}: {why}")),
                e => e,
            })
        }
        Source::Bytes(b) => feed_wav(Cursor::new(b), to),
        Source::Samples(x, rate) => {
            audio::check_rate(rate).map_err(audio_fail)?;
            let mut rs = Resampler::new(rate);
            let duration = seconds(x.len(), rate);
            for c in x.chunks(rate as usize * BLOCK_S) {
                if !to(&rs.push(c.to_vec()))? {
                    return Ok(duration);
                }
            }
            to(&rs.finish())?;
            Ok(duration)
        }
    }
}

fn feed_wav(r: impl Read, mut to: impl FnMut(&[f32]) -> Outcome<More>) -> Outcome<f64> {
    let mut wav = Wav::open(r).map_err(audio_fail)?;
    let mut rs = Resampler::new(wav.rate);
    let mut total = 0;
    loop {
        let x = wav.read(wav.rate as usize * BLOCK_S).map_err(audio_fail)?;
        if x.is_empty() {
            to(&rs.finish())?;
            break;
        }
        total += x.len();
        if !to(&rs.push(x))? {
            break;
        }
    }
    Ok(seconds(total, wav.rate))
}

fn seconds(samples: usize, rate: u32) -> f64 {
    (samples as f64 / rate as f64 * 1000.0).round() / 1000.0
}

fn aborted() -> Fail {
    Fail("ABORTED", "the call was cancelled".into())
}

fn transcribe(m: &tinyasr::Models, source: Source, s: &Settings, stop: &AtomicBool) -> Outcome<FileResult> {
    let mut t = tinyasr::Transcription::new(m, &s.language, s.beam()).map_err(|e| Fail("LANGUAGE", e))?;
    t.set_context_phrases(&s.phrases(), s.score());
    panic_if_asked(s);
    let mut out = Vec::new();
    let mut drain = |t: &mut tinyasr::Transcription| loop {
        if stop.load(Ordering::Relaxed) {
            return Err(aborted());
        }
        match t.next() {
            Some(ws) => out.extend(ws),
            None => return Ok(()),
        }
    };
    // decoded as it is read, so the engine's audio window stays small however long the recording
    let duration = feed(source, |x| {
        t.push(x);
        drain(&mut t).map(|()| true)
    })?;
    t.finish();
    drain(&mut t)?;
    Ok(FileResult { words: words(out), duration })
}

/// Loaded model files; any number of transcriptions and streams can share one.
#[napi]
pub struct NativeModel {
    m: Mutex<Option<Arc<tinyasr::Models>>>,
}

#[napi]
impl NativeModel {
    fn models(&self) -> Outcome<Arc<tinyasr::Models>> {
        self.m.lock().ok().and_then(|m| m.clone()).ok_or_else(|| closed("model"))
    }

    /// Frees the models as soon as what is running on them ends.
    #[napi]
    pub fn close(&self) {
        if let Ok(mut m) = self.m.lock() {
            m.take();
        }
    }

    #[napi]
    pub fn languages(&self) -> Result<Vec<String>> {
        Ok(self.models()?.langs().into_iter().map(String::from).collect())
    }

    #[napi(ts_return_type = "Promise<FileResult>")]
    pub fn transcribe<'e>(
        &self,
        env: &'e Env,
        audio: Audio,
        settings: Settings,
        canceller: &Canceller,
    ) -> Result<Object<'e>> {
        let m = self.models()?;
        let (d, promise): (Deferred<FileResult>, _) = env.create_deferred()?;
        let stop = canceller.flag.clone();
        let source = Source::new(audio, settings.sample_rate);
        start("tinyasr-file", move || {
            let r = guard(|| transcribe(&m, source, &settings, &stop));
            drop(m);
            settle(d, r);
        })?;
        Ok(promise)
    }

    /// Opens a live stream; its audio is mono at `settings.sample_rate`.
    #[napi]
    pub fn stream(&self, settings: Settings) -> Result<NativeStream> {
        let m = self.models()?;
        audio::check_rate(settings.sample_rate).map_err(audio_fail)?;
        let (tx, rx) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        start("tinyasr-live", move || live(&m, &settings, rx, &stopped))?;
        Ok(NativeStream { tx: Mutex::new(Some(tx)), stop })
    }
}

/// Which of `candidates` is spoken: the likeliest, in the minute from where the speech starts. None: no speech, or
/// tinylid (`model`, tinylid.bin) knows none of them.
#[napi(ts_return_type = "Promise<Detected | null>")]
#[allow(clippy::too_many_arguments)] // called from one place, lib/index.ts
pub fn detect_language<'e>(
    env: &'e Env,
    model: String,
    vad: String,
    audio: Audio,
    sample_rate: u32,
    candidates: Vec<String>,
    threads: u32,
    canceller: &Canceller,
) -> Result<Object<'e>> {
    let (d, promise): (Deferred<Option<Detected>>, _) = env.create_deferred()?;
    let stop = canceller.flag.clone();
    let source = Source::new(audio, sample_rate);
    start("tinyasr-language", move || {
        let r = guard(|| {
            let read = |path: &str| std::fs::read(path).map_err(|e| model_fail(format!("cannot read {path}: {e}")));
            let mut lid = tinyasr::lid::Model::from_bytes(&read(&model)?)
                .map_err(|e| model_fail(format!("{e} (loading {model})")))?;
            lid.set_vad(&read(&vad)?).map_err(|e| model_fail(format!("{e} (loading {vad})")))?;
            lid.set_threads(threads.max(1) as usize);
            detect(&lid, source, &candidates, &stop)
        });
        settle(d, r);
    })?;
    Ok(promise)
}

fn detect(
    lid: &tinyasr::lid::Model,
    source: Source,
    candidates: &[String],
    stop: &AtomicBool,
) -> Outcome<Option<Detected>> {
    const SECOND: usize = tinyasr::SAMPLE_RATE as usize;
    let mut x: Vec<f32> = Vec::new();
    let mut heard = false;
    feed(source, |block| {
        if stop.load(Ordering::Relaxed) {
            return Err(aborted());
        }
        x.extend_from_slice(block);
        if !heard {
            // the engine listens to the first 30 s of speech: let a long silence or music before it go
            let first = lid.speech_ranges(&x).and_then(|r| r.first().copied());
            heard = first.is_some();
            // the end is kept: speech may have just begun there
            x.drain(..first.map_or(x.len().saturating_sub(SECOND), |(start, _)| start));
        }
        Ok(x.len() < 60 * SECOND)
    })?;
    if stop.load(Ordering::Relaxed) {
        return Err(aborted());
    }
    let candidates: Vec<&str> = candidates.iter().map(String::as_str).collect();
    let found = if heard { lid.detect(&x, &candidates) } else { None };
    Ok(found.map(|(language, p)| Detected { language, probability: num(p) }))
}

enum Cmd {
    Push(Vec<f32>, Deferred<Vec<StreamEvent>>),
    Finish(Deferred<Vec<StreamEvent>>),
}

/// The thread of one stream: ends when the stream is closed or its JavaScript object is gone.
fn live(m: &tinyasr::Models, settings: &Settings, rx: Receiver<Cmd>, stop: &AtomicBool) {
    let mut rs = Resampler::new(settings.sample_rate);
    let mut session = guard(|| {
        let opt = tinyasr::Options {
            beam: settings.beam(),
            low_cpu: settings.low_cpu.unwrap_or(false),
            ..Default::default()
        };
        let mut s = tinyasr::Session::new(m, &settings.language, opt).map_err(|e| Fail("LANGUAGE", e))?;
        s.set_context_phrases(&settings.phrases(), settings.score());
        panic_if_asked(settings);
        Ok(s)
    });
    for cmd in rx {
        let (d, pcm) = match cmd {
            Cmd::Push(pcm, d) => (d, Some(pcm)),
            Cmd::Finish(d) => (d, None),
        };
        let r = match &mut session {
            _ if stop.load(Ordering::Relaxed) => Err(closed("stream")),
            Err(e) => Err(e.clone()),
            Ok(s) => guard(|| {
                let Some(x) = pcm else {
                    let mut es = s.push(&rs.finish());
                    es.extend(s.finish());
                    return Ok(es);
                };
                let mut es = vec![];
                // a second at a time, so that a long push does not hold up a close
                for x in x.chunks(settings.sample_rate as usize) {
                    if stop.load(Ordering::Relaxed) {
                        return Err(closed("stream"));
                    }
                    es.extend(s.push(&rs.push(x.to_vec())));
                }
                Ok(es)
            }),
        };
        // after a panic the session's state is unknown: every later call fails with the same reason
        if let (Err(e), true) = (&r, session.is_ok()) {
            session = Err(e.clone());
        }
        settle(d, r.map(|es| es.into_iter().map(event).collect()));
    }
}

/// A live recognition. Calls run one after another, in the order they were made.
#[napi]
pub struct NativeStream {
    tx: Mutex<Option<Sender<Cmd>>>,
    stop: Arc<AtomicBool>,
}

#[napi]
impl NativeStream {
    fn send<'e>(&self, env: &'e Env, cmd: impl FnOnce(Deferred<Vec<StreamEvent>>) -> Cmd) -> Result<Object<'e>> {
        let tx = self.tx.lock().ok().and_then(|tx| tx.clone()).ok_or_else(|| closed("stream"))?;
        let (d, promise) = env.create_deferred()?;
        tx.send(cmd(d)).map_err(|_| closed("stream"))?;
        Ok(promise)
    }

    #[napi(ts_return_type = "Promise<Array<StreamEvent>>")]
    pub fn push<'e>(&self, env: &'e Env, pcm: Either<Float32Array, Int16Array>) -> Result<Object<'e>> {
        let pcm = match pcm {
            Either::A(x) => x.iter().map(|&x| audio::clean(x)).collect(),
            Either::B(x) => x.iter().map(|&x| audio::from_i16(x)).collect(),
        };
        self.send(env, |d| Cmd::Push(pcm, d))
    }

    /// Ends the audio; resolves to the last events.
    #[napi(ts_return_type = "Promise<Array<StreamEvent>>")]
    pub fn finish<'e>(&self, env: &'e Env) -> Result<Object<'e>> {
        self.send(env, Cmd::Finish)
    }

    /// Ends the stream's thread; calls still waiting fail.
    #[napi]
    pub fn close(&self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Ok(mut tx) = self.tx.lock() {
            tx.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_panic_becomes_an_error() {
        let Err(Fail(kind, why)) = guard::<()>(|| panic!("bad {}", 1)) else { panic!("no error") };
        assert_eq!((kind, why.as_str()), ("ENGINE", "the engine panicked: bad 1"));
    }
}
