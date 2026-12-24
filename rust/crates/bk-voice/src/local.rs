//! Local speech on this computer: reading voices run the pinned `ptts` binary and speech to text
//! runs the pinned `sherpa-onnx-offline` program on an installed model folder, one process per
//! request, started on demand and gone when it answers: nothing stays running while idle. Neither
//! reaches the internet (a local folder and files from it).
//!
//! Follows desktop/desktop/speech/local-speech.mjs (`LocalSpeech`, `durationDelta`, `sherpaText`,
//! `runPtts`, `runSherpa`).

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, js};
use bk_core::BoxFuture;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt as _;

use crate::{
    catalog::Model,
    installer::{Fetcher, Options, SpeechModels},
    voice::{LocalHelper, LocalModels, Sample},
};

const MAX_SECONDS: u64 = 120;
/// The samples that ship with the app, by the name the catalog gives them.
const SAMPLES: [(&str, &[u8]); 1] = [("phonon-31m-en.wav", include_bytes!("../samples/phonon-31m-en.wav"))];

/// Phonon's `duration_delta` for a speed: 0 at 1x, -0.3 at 2x (faster), 0.3 at 0.5x.
pub fn duration_delta(speed: f64) -> f64 {
    let speed = if speed.is_finite() { speed.clamp(0.5, 2.0) } else { 1.0 };
    let delta = js::round(-0.3 * speed.log2() * 1000.0) / 1000.0;
    if delta == 0.0 { 0.0 } else { delta }
}

/// The text from sherpa-onnx-offline's output: one JSON object per file, on stdout.
pub fn sherpa_text(stdout: &str) -> Option<String> {
    stdout.split('\n').find_map(|line| {
        let start = line.find('{')?;
        let parsed: Value = serde_json::from_str(&line[start..]).ok()?;
        parsed.text("text").map(|text| js::trim(text).to_owned())
    })
}

/// What a program wrote when it ended well.
pub struct Output {
    pub stdout: String,
}

/// A program that failed: the last of what it said, for the log (never shown).
#[derive(Debug)]
pub struct Failed {
    pub detail: String,
}

/// Runs a program. A test puts its own here.
pub trait Runner: Send + Sync {
    /// `env` is added to what the program is started with.
    fn run(&self, binary: PathBuf, args: Vec<String>, env: Vec<(String, String)>, max_output: usize) -> BoxFuture<std::result::Result<Output, Failed>>;
}

/// Starts the program as a process, for at most two minutes.
pub struct Process;

fn last(text: &str, count: usize) -> String {
    js::tail(text, count).to_owned()
}

impl Runner for Process {
    fn run(&self, binary: PathBuf, args: Vec<String>, env: Vec<(String, String)>, max_output: usize) -> BoxFuture<std::result::Result<Output, Failed>> {
        Box::pin(async move {
            let mut command = tokio::process::Command::new(&binary);
            command.args(&args).envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
            #[cfg(windows)]
            command.creation_flags(0x0800_0000);
            let mut child = command.spawn().map_err(|error| Failed { detail: error.to_string() })?;
            let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
            let work = async {
                let read = async |stream: &mut Option<tokio::process::ChildStdout>| {
                    let mut text = Vec::new();
                    if let Some(stream) = stream {
                        let _ = stream.take(max_output as u64 + 1).read_to_end(&mut text).await;
                    }
                    text
                };
                let read_err = async |stream: &mut Option<tokio::process::ChildStderr>| {
                    let mut text = Vec::new();
                    if let Some(stream) = stream {
                        let _ = stream.take(64 * 1024).read_to_end(&mut text).await;
                    }
                    text
                };
                let (stdout, stderr) = tokio::join!(read(&mut out), read_err(&mut err));
                let status = child.wait().await;
                (stdout, stderr, status)
            };
            let Ok((stdout, stderr, status)) = tokio::time::timeout(Duration::from_secs(MAX_SECONDS), work).await else {
                return Err(Failed { detail: "timed out".to_owned() });
            };
            let stderr = String::from_utf8_lossy(&stderr).into_owned();
            match status {
                Ok(status) if status.success() && stdout.len() <= max_output => Ok(Output { stdout: String::from_utf8_lossy(&stdout).into_owned() }),
                Ok(status) => {
                    let said = if stderr.is_empty() { status.to_string() } else { stderr };
                    Err(Failed { detail: last(&said, 400) })
                }
                Err(error) => Err(Failed { detail: error.to_string() }),
            }
        })
    }
}

/// What `LocalSpeech` is made with.
pub struct LocalOptions {
    pub data_dir: PathBuf,
    pub fetcher: Arc<dyn Fetcher>,
    pub changed: Arc<dyn Fn() + Send + Sync>,
    /// Where the ptts binary is, or nothing.
    pub ptts: Option<PathBuf>,
    /// Where the sherpa-onnx program is, or nothing.
    pub sherpa: Option<PathBuf>,
    pub runner: Arc<dyn Runner>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

pub struct LocalSpeech {
    ptts: Option<PathBuf>,
    sherpa: Option<PathBuf>,
    runner: Arc<dyn Runner>,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    store: Arc<SpeechModels>,
}

/// A folder for one run, for the person alone, gone when dropped.
struct Work(PathBuf);

impl Work {
    fn new(prefix: &str) -> Result<Self> {
        let name: String = bk_base::random_bytes::<8>().iter().map(|byte| format!("{byte:02x}")).collect();
        let path = std::env::temp_dir().join(format!("{prefix}{name}"));
        let mut dirs = std::fs::DirBuilder::new();
        bk_base::os::DirBuilderExt::mode(&mut dirs, 0o700);
        dirs.create(&path).map_err(|error| Error::system(error.to_string()))?;
        Ok(Self(path))
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl LocalSpeech {
    pub fn new(options: LocalOptions) -> Arc<Self> {
        let LocalOptions { data_dir, fetcher, changed, ptts, sherpa, runner, log } = options;
        let engines = {
            let (ptts, sherpa) = (ptts.is_some(), sherpa.is_some());
            Arc::new(move || {
                let mut engines = std::collections::HashSet::new();
                if ptts {
                    engines.insert("phonon".to_owned());
                }
                if sherpa {
                    engines.insert("parakeet".to_owned());
                }
                engines
            })
        };
        let mut store = Options::new(data_dir.join("speech-models"), fetcher);
        store.changed = changed;
        store.engines = engines;
        let store = SpeechModels::new(store);
        Arc::new(Self { ptts, sherpa, runner, log, store })
    }

    /// Reads which models are installed.
    pub async fn load(&self) {
        self.store.load().await;
    }

    pub fn store(&self) -> &Arc<SpeechModels> {
        &self.store
    }

    async fn read(&self, id: &str, text: &str, voice: Option<&str>, speed: f64) -> Result<Vec<u8>> {
        let model = self.store.model(id)?;
        let binary = match (&self.ptts, model.host_engine.as_deref()) {
            (Some(binary), Some("phonon")) => binary.clone(),
            _ => return Err(Error::new(format!("{} can't run on this computer yet.", model.name))),
        };
        if !self.store.is_installed(&model.id) {
            return Err(Error::new(format!("Install {} in Settings › Voice › Local models first.", model.name)));
        }
        let known = voice.is_some_and(|voice| model.voices.iter().any(|item| item.text("id") == Some(voice)));
        let work = Work::new("botkins-tts-")?;
        let out = work.0.join("speech.wav");
        let mut args: Vec<String> = [
            "--model".into(),
            self.store.folder(model).to_string_lossy().into_owned(),
            "--quant".into(),
            "q8".into(),
            "--lang".into(),
            "en".into(),
            "-o".into(),
            out.to_string_lossy().into_owned(),
        ]
        .to_vec();
        if let Some(voice) = voice.filter(|voice| known && Some(*voice) != model.default_voice.as_deref()) {
            args.extend(["--voice".to_owned(), voice.to_owned()]);
        }
        let delta = duration_delta(speed);
        if delta != 0.0 {
            args.extend(["--condition".to_owned(), format!("duration_delta={}", js::number(delta))]);
        }
        args.extend(["--".to_owned(), text.to_owned()]);
        let env = vec![("HF_HUB_OFFLINE".to_owned(), "1".to_owned()), ("RUST_LOG".to_owned(), "warn".to_owned())];
        if let Err(failed) = self.runner.run(binary, args, env, 4 * 1024 * 1024).await {
            (self.log)(&format!("speech: ptts failed: {}", failed.detail));
            return Err(Error::new("The local speech model couldn't read that."));
        }
        tokio::fs::read(&out).await.map_err(|error| Error::system(error.to_string()))
    }

    async fn write(&self, id: &str, wav: &[u8]) -> Result<String> {
        let model = self.store.model(id)?;
        if model.kind != "stt" {
            return Err(Error::new(format!("{} doesn't do speech to text.", model.name)));
        }
        let binary = match (&self.sherpa, model.host_engine.as_deref()) {
            (Some(binary), Some("parakeet")) => binary.clone(),
            _ => return Err(Error::new(format!("{} can't run on this computer yet.", model.name))),
        };
        if !self.store.is_installed(&model.id) {
            return Err(Error::new(format!("Install {} in Settings › Voice › Local models first.", model.name)));
        }
        let folder = self.store.folder(model);
        let path = |name: &str| -> String {
            let prefix = format!("{name}.");
            let file = model.files.iter().find(|file| file.path.starts_with(&prefix)).map_or("", |file| file.path.as_str());
            folder.join(file).to_string_lossy().into_owned()
        };
        let work = Work::new("botkins-stt-")?;
        let input = work.0.join("speech.wav");
        tokio::fs::write(&input, wav).await.map_err(|error| Error::system(error.to_string()))?;
        // Parakeet reads a minute of speech in a few seconds on four threads; more threads gain little.
        let threads = std::thread::available_parallelism().map_or(1, |count| count.get().saturating_sub(1).clamp(1, 4));
        let args = vec![
            format!("--tokens={}", folder.join("tokens.txt").to_string_lossy()),
            format!("--encoder={}", path("encoder")),
            format!("--decoder={}", path("decoder")),
            format!("--joiner={}", path("joiner")),
            "--model-type=nemo_transducer".to_owned(),
            format!("--num-threads={threads}"),
            input.to_string_lossy().into_owned(),
        ];
        let said = match self.runner.run(binary, args, Vec::new(), 8 * 1024 * 1024).await {
            Ok(output) => sherpa_text(&output.stdout).ok_or_else(|| Failed { detail: format!("sherpa-onnx gave no text: {}", last(&output.stdout, 400)) }),
            Err(failed) => Err(failed),
        };
        said.map_err(|failed| {
            (self.log)(&format!("speech: sherpa-onnx failed: {}", failed.detail));
            Error::new("The local speech model couldn't read that.")
        })
    }

    /// A sample to hear before choosing. Not installed: the verified WAV shipped with the app, so
    /// nothing is downloaded. Installed: live synthesis with the chosen voice. Changes no setting.
    pub async fn sample(&self, id: &str, voice: Option<&str>, text: Option<&str>) -> Result<Sample> {
        let model: &Model = self.store.model(id)?;
        if self.store.is_installed(&model.id) && self.ptts.is_some() && model.host_engine.as_deref() == Some("phonon") {
            let said = text.filter(|text| !text.is_empty()).or(model.preview.as_ref().map(|sample| sample.text.as_str())).unwrap_or("Hello from Botkins.");
            let audio = self.read(&model.id, said, voice, 1.0).await?;
            return Ok(Sample { audio, format: "wav", source: "live" });
        }
        let Some(sample) = &model.preview else { return Err(Error::new(format!("There's no sample of {} yet.", model.name))) };
        let bytes = SAMPLES.iter().find(|(file, _)| *file == sample.file).map(|(_, bytes)| *bytes);
        let verified = bytes.filter(|bytes| Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>() == sample.sha256);
        match verified {
            Some(bytes) => Ok(Sample { audio: bytes.to_vec(), format: "wav", source: "sample" }),
            None => Err(Error::new(format!("Botkins couldn't verify the sample of {}.", model.name))),
        }
    }
}

impl LocalHelper for LocalSpeech {
    fn models(&self) -> Vec<Value> {
        self.store.list()
    }

    fn transcribe(&self, wav: Vec<u8>, model: String, _language: Option<String>) -> BoxFuture<Result<String>> {
        // Parakeet finds the language itself, so the language is not passed on.
        let this = self.clone_handle();
        Box::pin(async move { this.write(&model, &wav).await })
    }

    fn synthesize(&self, text: String, model: String, voice: Option<String>, speed: f64) -> BoxFuture<Result<Vec<u8>>> {
        let this = self.clone_handle();
        Box::pin(async move { this.read(&model, &text, voice.as_deref(), speed).await })
    }
}

impl LocalSpeech {
    fn clone_handle(&self) -> Arc<Self> {
        Arc::new(Self { ptts: self.ptts.clone(), sherpa: self.sherpa.clone(), runner: self.runner.clone(), log: self.log.clone(), store: self.store.clone() })
    }
}

impl LocalModels for LocalSpeech {
    fn list(&self) -> Vec<Value> {
        self.store.list()
    }

    fn plan(&self, id: &str) -> Result<Value> {
        self.store.plan(id)
    }

    fn install(&self, id: &str) -> Result<Value> {
        self.store.install(id)
    }

    fn status(&self, job: &str) -> Value {
        self.store.status(job)
    }

    fn cancel(&self, id: String) -> BoxFuture<Result<Value>> {
        let store = self.store.clone();
        Box::pin(async move { store.cancel(&id).await })
    }

    fn remove(&self, id: String) -> BoxFuture<Result<Value>> {
        let store = self.store.clone();
        Box::pin(async move { store.remove(&id).await })
    }

    fn preview(&self, id: String, voice: Option<String>, text: Option<String>) -> BoxFuture<Result<Sample>> {
        let this = self.clone_handle();
        Box::pin(async move { this.sample(&id, voice.as_deref(), text.as_deref()).await })
    }
}
