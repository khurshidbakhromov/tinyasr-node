//! Node.js addon for the TinyASR engine (vendor/tinyasr).
//!
//! No recognition runs on the JavaScript thread. Loading, each transcription and each live stream get a thread of
//! their own that settles promises. The engine's `Session` borrows its `Models` and is not `Send`, so a stream's
//! thread owns both for the whole life of the stream and takes its audio from a channel; no unsafe code is needed.
#![deny(unsafe_code)]

use std::any::Any;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;

use napi::bindgen_prelude::*;
use napi::{Env, JsDeferred};
use napi_derive::napi;

type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;
type Deferred<T> = JsDeferred<T, Resolver<T>>;

/// A recognized word. Times are seconds from the start of the audio.
#[napi(object)]
pub struct Word {
    pub text: String,
    pub start: f64,
    pub end: f64,
    /// Written without a space before it.
    pub join: bool,
}

/// What a live stream reports. `type` says which other fields are set.
#[napi(object, object_from_js = false)]
pub struct StreamEvent {
    #[napi(js_name = "type", ts_type = "'commit' | 'replace' | 'partial' | 'eou'")]
    pub kind: &'static str,
    /// commit: final words to append; replace: all final words so far, reformatted
    pub words: Option<Vec<Word>>,
    /// partial: words not final yet, from the full-context pass
    pub open: Option<Vec<Word>>,
    /// partial: the newest words, from the streaming pass, to show after `open`
    pub tail: Option<Vec<Word>>,
    /// eou: time of the pause
    pub at: Option<f64>,
    /// eou: probability that the speaker has finished
    pub p: Option<f64>,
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

fn panic_text(p: Box<dyn Any + Send>) -> String {
    let why = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned());
    format!("tinyasr engine panicked: {}", why.unwrap_or_else(|| "unknown reason".into()))
}

/// Runs `f`; an engine panic becomes an error.
fn guard<T>(f: impl FnOnce() -> std::result::Result<T, String>) -> std::result::Result<T, String> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|p| Err(panic_text(p)))
}

fn settle<T: ToNapiValue + Send + 'static>(d: Deferred<T>, r: std::result::Result<T, String>) {
    match r {
        Ok(v) => d.resolve(Box::new(move |_| Ok(v))),
        Err(e) => d.reject(Error::from_reason(e)),
    }
}

fn start(name: &str, f: impl FnOnce() + Send + 'static) -> Result<()> {
    let t = thread::Builder::new().name(name.into()).spawn(f);
    t.map(drop).map_err(|e| Error::from_reason(format!("cannot start a thread: {e}")))
}

/// Loads a recognizer (.tzf) and Silero VAD (.onnx), both uncompressed. `threads`: how many threads one recognition
/// may use (default 1).
#[napi(ts_return_type = "Promise<Model>")]
pub fn load_model(env: &Env, asr_path: String, vad_path: String, threads: Option<u32>) -> Result<Object<'_>> {
    let (d, promise): (Deferred<Model>, _) = env.create_deferred()?;
    start("tinyasr-load", move || {
        let r = guard(|| {
            let mut m = tinyasr::Models::load_file(PathBuf::from(asr_path), PathBuf::from(vad_path))?;
            m.set_threads(threads.unwrap_or(1).max(1) as usize);
            Ok(Model { m: Arc::new(m) })
        });
        settle(d, r);
    })?;
    Ok(promise)
}

/// Loaded model files; any number of transcriptions and streams can share one.
#[napi]
pub struct Model {
    m: Arc<tinyasr::Models>,
}

#[napi]
impl Model {
    /// Codes of the languages this model recognizes.
    #[napi(getter)]
    pub fn languages(&self) -> Vec<String> {
        self.m.langs().into_iter().map(String::from).collect()
    }

    /// Transcribes a whole recording: 16 kHz mono samples in [-1, 1]. The samples are copied before this returns.
    #[napi(ts_return_type = "Promise<Array<Word>>")]
    pub fn transcribe<'e>(
        &self,
        env: &'e Env,
        pcm: Float32Array,
        language: String,
        beam: Option<u32>,
    ) -> Result<Object<'e>> {
        let (d, promise): (Deferred<Vec<Word>>, _) = env.create_deferred()?;
        let (m, pcm) = (self.m.clone(), pcm.to_vec());
        start("tinyasr-file", move || {
            let r = guard(|| {
                let mut t = tinyasr::Transcription::new(&m, &language, beam_width(beam))?;
                let mut out = Vec::new();
                // in pieces, so the engine's sliding window stays small
                for chunk in pcm.chunks(tinyasr::SAMPLE_RATE as usize * 10) {
                    t.push(chunk);
                    out.extend(t.by_ref().flatten());
                }
                t.finish();
                out.extend(t.by_ref().flatten());
                Ok(words(out))
            });
            drop(m);
            settle(d, r);
        })?;
        Ok(promise)
    }

    /// Opens a live stream in one language.
    #[napi(ts_return_type = "Promise<Stream>")]
    pub fn stream<'e>(&self, env: &'e Env, language: String, beam: Option<u32>) -> Result<Object<'e>> {
        let (d, promise): (Deferred<Stream>, _) = env.create_deferred()?;
        let m = self.m.clone();
        start("tinyasr-live", move || live(&m, &language, beam_width(beam), d))?;
        Ok(promise)
    }
}

fn beam_width(beam: Option<u32>) -> usize {
    beam.map_or(tinyasr::DEFAULT_BEAM, |b| b.max(1) as usize)
}

enum Cmd {
    Push(Vec<f32>, Deferred<Vec<StreamEvent>>),
    Finish(Deferred<Vec<StreamEvent>>),
}

/// The thread of one stream: ends when the JavaScript object is gone.
fn live(m: &tinyasr::Models, language: &str, beam: usize, opened: Deferred<Stream>) {
    let opt = tinyasr::Options { beam, ..Default::default() };
    let mut s = match guard(|| tinyasr::Session::new(m, language, opt)) {
        Ok(s) => s,
        Err(e) => return settle(opened, Err(e)),
    };
    let (tx, rx): (Sender<Cmd>, Receiver<Cmd>) = channel();
    settle(opened, Ok(Stream { tx: Mutex::new(tx) }));
    // after a panic the session's state is unknown: every later call fails with the same reason
    let mut broken: Option<String> = None;
    for cmd in rx {
        let (d, pcm) = match cmd {
            Cmd::Push(pcm, d) => (d, Some(pcm)),
            Cmd::Finish(d) => (d, None),
        };
        let r = match &broken {
            Some(why) => Err(why.clone()),
            None => guard(|| {
                Ok(match pcm {
                    Some(x) => s.push(&x),
                    None => s.finish(),
                })
            }),
        };
        if let Err(why) = &r {
            broken = Some(why.clone());
        }
        settle(d, r.map(|es| es.into_iter().map(event).collect()));
    }
}

/// A live recognition. Calls run one after another, in the order they were made.
#[napi]
pub struct Stream {
    tx: Mutex<Sender<Cmd>>,
}

#[napi]
impl Stream {
    fn send<'e>(&self, env: &'e Env, cmd: impl FnOnce(Deferred<Vec<StreamEvent>>) -> Cmd) -> Result<Object<'e>> {
        let (d, promise) = env.create_deferred()?;
        let sent = self.tx.lock().map(|tx| tx.send(cmd(d)).is_ok()).unwrap_or(false);
        if sent { Ok(promise) } else { Err(Error::from_reason("the stream's thread is gone")) }
    }

    /// Feeds 16 kHz mono samples in [-1, 1], any number of them; resolves to what changed.
    #[napi(ts_return_type = "Promise<Array<StreamEvent>>")]
    pub fn push<'e>(&self, env: &'e Env, pcm: Float32Array) -> Result<Object<'e>> {
        let pcm = pcm.to_vec();
        self.send(env, |d| Cmd::Push(pcm, d))
    }

    /// Ends the audio; resolves to the last events. Audio pushed later is ignored.
    #[napi(ts_return_type = "Promise<Array<StreamEvent>>")]
    pub fn finish<'e>(&self, env: &'e Env) -> Result<Object<'e>> {
        self.send(env, Cmd::Finish)
    }
}
