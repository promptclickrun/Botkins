//! Installs, checks and removes local speech models (`catalog`) under `<data>/speech-models`.
//!
//! Each file is streamed through SHA-256 with a size cap, kept in a staging folder, and the whole
//! model is renamed into place only when every file matches, so a failure never leaves a
//! half-installed model, and a download that is cut off is never used. The files are large, so the
//! staging folder survives a cancel or a lost connection and the next install resumes each file with
//! an HTTP Range request (a server that ignores Range sends it whole and it is hashed again).
//!
//! Follows desktop/desktop/speech/installer.mjs (`SpeechModels`).

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, watch},
};
use tokio_util::sync::CancellationToken;

use crate::catalog::{CATALOG, File, Model, unknown};

const MARKER: &str = "installed.json";
const STAGE: &str = ".partial";
const CANCELED: &str = "Install canceled.";

fn damaged() -> Error {
    Error::new("The download was damaged. Try again.")
}

/// What a download answered: its status, and the body as it comes.
pub struct Fetched {
    pub status: u16,
    pub body: mpsc::Receiver<Result<Vec<u8>>>,
}

/// Gets a file, following redirects. `from` is where a resumed download starts (0 for all).
pub trait Fetcher: Send + Sync {
    /// An error means nothing answered.
    fn get(&self, url: String, from: u64) -> BoxFuture<Result<Fetched>>;
}

/// The real network.
pub struct NetworkFetcher {
    client: reqwest::Client,
}

impl NetworkFetcher {
    pub fn new() -> Result<Arc<Self>> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(10))
            .connect_timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|error| Error::system(format!("the HTTP client could not start: {error}")))?;
        Ok(Arc::new(Self { client }))
    }
}

impl Fetcher for NetworkFetcher {
    fn get(&self, url: String, from: u64) -> BoxFuture<Result<Fetched>> {
        let client = self.client.clone();
        Box::pin(async move {
            let mut request = client.get(&url);
            if from > 0 {
                request = request.header("Range", format!("bytes={from}-"));
            }
            let mut response = request.send().await.map_err(|_| Error::system("nothing answered"))?;
            let status = response.status().as_u16();
            let (tell, body) = mpsc::channel(4);
            tokio::spawn(async move {
                loop {
                    match response.chunk().await {
                        Ok(Some(chunk)) => {
                            if tell.send(Ok(chunk.to_vec())).await.is_err() {
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(_) => {
                            let _ = tell.send(Err(Error::system("the connection was lost"))).await;
                            break;
                        }
                    }
                }
            });
            Ok(Fetched { status, body })
        })
    }
}

/// SHA-256 of a file on disk, streamed, continuing `sha`.
pub async fn hash_file(path: &Path, mut sha: Sha256) -> std::io::Result<Sha256> {
    use tokio::io::AsyncReadExt as _;
    let mut file = tokio::fs::File::open(path).await?;
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            return Ok(sha);
        }
        sha.update(&buffer[..read]);
    }
}

fn hex(sha: Sha256) -> String {
    sha.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Clone)]
struct Job {
    id: String,
    model: String,
    /// "downloading", "done", "failed" or "canceled".
    state: &'static str,
    received: u64,
    total: u64,
    error: Option<String>,
    cancel: CancellationToken,
    finished: watch::Receiver<bool>,
}

/// What `SpeechModels` is made with.
pub struct Options {
    /// Where models live (`<data>/speech-models`).
    pub dir: PathBuf,
    pub fetcher: Arc<dyn Fetcher>,
    /// The engines this computer can run, by their name in the catalog.
    pub engines: Arc<dyn Fn() -> HashSet<String> + Send + Sync>,
    /// Called when a job's state or progress changes (the link resends the voice part).
    pub changed: Arc<dyn Fn() + Send + Sync>,
    pub catalog: Vec<Model>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Options {
    pub fn new(dir: impl Into<PathBuf>, fetcher: Arc<dyn Fetcher>) -> Self {
        Self { dir: dir.into(), fetcher, engines: Arc::new(HashSet::new), changed: Arc::new(|| {}), catalog: CATALOG.clone(), now: Arc::new(bk_base::now_ms) }
    }
}

#[derive(Default)]
struct State {
    jobs: HashMap<String, Job>,
    installed: HashMap<String, bool>,
    last_push: i64,
}

pub struct SpeechModels {
    dir: PathBuf,
    fetcher: Arc<dyn Fetcher>,
    engines: Arc<dyn Fn() -> HashSet<String> + Send + Sync>,
    changed: Arc<dyn Fn() + Send + Sync>,
    catalog: Vec<Model>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    state: Mutex<State>,
}

impl SpeechModels {
    pub fn new(options: Options) -> Arc<Self> {
        let Options { dir, fetcher, engines, changed, catalog, now } = options;
        Arc::new(Self { dir, fetcher, engines, changed, catalog, now, state: Mutex::new(State::default()) })
    }

    pub fn model(&self, id: &str) -> Result<&Model> {
        self.catalog.iter().find(|model| model.id == id).ok_or_else(unknown)
    }

    pub fn folder(&self, model: &Model) -> PathBuf {
        self.dir.join(&model.id)
    }

    fn supported(&self, model: &Model) -> bool {
        model.host_engine.as_ref().is_some_and(|engine| (self.engines)().contains(engine))
    }

    /// Reads which models are installed (by marker and sizes; hashes were checked at install).
    pub async fn load(&self) {
        for model in &self.catalog {
            let complete = self.complete(model).await;
            self.state.lock().installed.insert(model.id.clone(), complete);
        }
        (self.changed)();
    }

    async fn complete(&self, model: &Model) -> bool {
        let folder = self.folder(model);
        let Ok(marker) = tokio::fs::read_to_string(folder.join(MARKER)).await else { return false };
        let Ok(marker) = serde_json::from_str::<Value>(&marker) else { return false };
        if marker.text("version") != Some(model.version.as_str()) {
            return false;
        }
        for file in &model.files {
            match tokio::fs::symlink_metadata(folder.join(&file.path)).await {
                Ok(info) if info.is_file() && info.len() == file.size => {}
                _ => return false,
            }
        }
        true
    }

    pub fn is_installed(&self, id: &str) -> bool {
        self.state.lock().installed.get(id) == Some(&true)
    }

    /// The list for Settings: catalog facts, this computer's state and any job's progress.
    pub fn list(&self) -> Vec<Value> {
        self.catalog
            .iter()
            .map(|model| {
                let job = self.state.lock().jobs.get(&model.id).cloned();
                let mut out = json!({
                    "id": model.id,
                    "kind": model.kind,
                    "name": model.name,
                    "detail": model.detail,
                    "license": model.license,
                    "licenseUrl": model.license_url,
                    "attribution": model.attribution,
                    "languages": model.languages,
                    "voices": model.voices,
                    "sizeBytes": model.bytes(),
                    "sizeMB": js::round(model.bytes() as f64 / 1e6),
                    "minPhoneRamMB": model.min_phone_ram_mb,
                    "supported": self.supported(model),
                    "installed": self.is_installed(&model.id),
                    "preview": model.preview.is_some() || self.is_installed(&model.id),
                });
                if let Some(job) = job {
                    let mut shown = json!({"id": job.id, "state": job.state, "received": job.received, "total": job.total});
                    if let Some(error) = job.error.filter(|error| !error.is_empty()) {
                        shown.put("error", error);
                    }
                    out.put("job", shown);
                }
                out
            })
            .collect()
    }

    /// What an install will do, shown before it starts: the size and where it goes.
    pub fn plan(&self, id: &str) -> Result<Value> {
        let model = self.model(id)?;
        Ok(
            json!({"id": model.id, "name": model.name, "sizeBytes": model.bytes(), "destination": self.folder(model).to_string_lossy(), "license": model.license, "files": model.files.len(), "supported": self.supported(model)}),
        )
    }

    /// Starts (or resumes) an install. Answers at once with `{ jobId }`; progress shows in `list`.
    pub fn install(self: &Arc<Self>, id: &str) -> Result<Value> {
        let model = self.model(id)?.clone();
        if !self.supported(&model) {
            return Err(Error::new(format!("{} can't run on this computer yet.", model.name)));
        }
        if self.is_installed(&model.id) {
            return Ok(json!({"jobId": null, "installed": true}));
        }
        let (tell, finished) = watch::channel(false);
        let job = {
            let mut state = self.state.lock();
            if let Some(running) = state.jobs.get(&model.id).filter(|job| job.state == "downloading") {
                return Ok(json!({"jobId": running.id}));
            }
            let job = Job {
                id: bk_base::random_bytes::<9>().iter().map(|byte| format!("{byte:02x}")).collect(),
                model: model.id.clone(),
                state: "downloading",
                received: 0,
                total: model.bytes(),
                error: None,
                cancel: CancellationToken::new(),
                finished,
            };
            state.jobs.insert(model.id.clone(), job.clone());
            job
        };
        (self.changed)();
        let models = self.clone();
        let job_id = job.id.clone();
        tokio::spawn(async move {
            let result = models.run(&model, &job).await;
            {
                let mut state = models.state.lock();
                match result {
                    Ok(()) => {
                        state.installed.insert(model.id.clone(), true);
                        state.jobs.remove(&model.id);
                    }
                    Err(_) if job.cancel.is_cancelled() => {
                        state.jobs.remove(&model.id);
                    }
                    Err(error) => {
                        if let Some(shown) = state.jobs.get_mut(&model.id).filter(|shown| shown.id == job.id) {
                            shown.state = "failed";
                            shown.error =
                                Some(if error.is_system() { "The model couldn't be downloaded. Try again.".to_owned() } else { error.message().to_owned() });
                        }
                    }
                }
            }
            (models.changed)();
            let _ = tell.send(true);
        });
        Ok(json!({"jobId": job_id}))
    }

    pub fn status(&self, job_id: &str) -> Value {
        let state = self.state.lock();
        match state.jobs.values().find(|job| job.id == job_id) {
            Some(job) => {
                let mut out = json!({"jobId": job_id, "model": job.model, "state": job.state, "received": job.received, "total": job.total});
                if let Some(error) = job.error.as_ref().filter(|error| !error.is_empty()) {
                    out.put("error", error.clone());
                }
                out
            }
            None => json!({"jobId": job_id, "state": "gone"}),
        }
    }

    /// Stops a download. What was fetched stays in the staging folder, so Install resumes it.
    pub async fn cancel(&self, id: &str) -> Result<Value> {
        let model = self.model(id)?;
        let job = self.state.lock().jobs.get(&model.id).cloned();
        let Some(job) = job else { return Ok(json!({"canceled": false})) };
        job.cancel.cancel();
        let mut finished = job.finished.clone();
        let _ = finished.wait_for(|done| *done).await;
        Ok(json!({"canceled": true}))
    }

    /// Deletes the model and anything staged for it. Not while it downloads.
    pub async fn remove(&self, id: &str) -> Result<Value> {
        let model = self.model(id)?;
        {
            let mut state = self.state.lock();
            if state.jobs.get(&model.id).is_some_and(|job| job.state == "downloading") {
                return Err(Error::new("Cancel the download first."));
            }
            state.jobs.remove(&model.id);
        }
        for folder in [self.folder(model), self.dir.join(STAGE).join(&model.id)] {
            if let Err(error) = tokio::fs::remove_dir_all(&folder).await
                && error.kind() != std::io::ErrorKind::NotFound
            {
                return Err(Error::system(error.to_string()));
            }
        }
        self.state.lock().installed.insert(model.id.clone(), false);
        (self.changed)();
        Ok(json!({"removed": true}))
    }

    fn progress(&self, model: &str, bytes: u64) {
        let now = (self.now)();
        let push = {
            let mut state = self.state.lock();
            if let Some(job) = state.jobs.get_mut(model) {
                job.received += bytes;
            }
            let due = now - state.last_push >= 250;
            if due {
                state.last_push = now;
            }
            due
        };
        if push {
            (self.changed)();
        }
    }

    async fn run(&self, model: &Model, job: &Job) -> Result<()> {
        let stage = self.dir.join(STAGE).join(&model.id);
        make_dir(&stage)?;
        for file in &model.files {
            if job.cancel.is_cancelled() {
                return Err(Error::new(CANCELED));
            }
            self.fetch_file(model, file, &stage.join(&file.path), job).await?;
        }
        let at = bk_base::time::iso((self.now)());
        let marker = format!("{}\n", js::stringify(&json!({"id": model.id, "version": model.version, "at": at})));
        crate::voice::write_private(&stage.join(MARKER), &marker).map_err(|error| Error::system(error.to_string()))?;
        if job.cancel.is_cancelled() {
            return Err(Error::new(CANCELED));
        }
        let folder = self.folder(model);
        if let Err(error) = tokio::fs::remove_dir_all(&folder).await
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(Error::system(error.to_string()));
        }
        tokio::fs::rename(&stage, &folder).await.map_err(|error| Error::system(error.to_string()))
    }

    /// One file: kept if already complete, resumed from what is staged, else downloaded whole.
    async fn fetch_file(&self, model: &Model, file: &File, path: &Path, job: &Job) -> Result<()> {
        if let Some(parent) = path.parent() {
            make_dir(parent)?;
        }
        let io = |error: std::io::Error| Error::system(error.to_string());
        let mut have = tokio::fs::metadata(path).await.map_or(0, |info| info.len());
        if have > file.size {
            remove_file(path).await?;
            have = 0;
        }
        if have == file.size {
            if hex(hash_file(path, Sha256::new()).await.map_err(io)?) == file.sha256 {
                self.progress(&model.id, have);
                return Ok(());
            }
            remove_file(path).await?;
            have = 0;
        }
        let mut sha = Sha256::new();
        if have > 0 {
            sha = hash_file(path, sha).await.map_err(io)?;
        }
        let fetched = tokio::select! {
            () = job.cancel.cancelled() => return Err(Error::new(CANCELED)),
            fetched = self.fetcher.get(file.url.clone(), have) => fetched,
        };
        let Ok(fetched) = fetched else { return Err(Error::new("Botkins couldn't download the model. Check the internet connection and try again.")) };
        if !matches!(fetched.status, 200 | 206) {
            return Err(Error::new("Botkins couldn't download the model. Check the internet connection and try again."));
        }
        // A server that ignores Range answers 200 with the whole file: start that file again.
        if fetched.status == 200 && have > 0 {
            return self.stream(model, file, path, job, fetched, Sha256::new(), 0, false).await;
        }
        self.progress(&model.id, have);
        self.stream(model, file, path, job, fetched, sha, have, have > 0).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn stream(&self, model: &Model, file: &File, path: &Path, job: &Job, mut fetched: Fetched, mut sha: Sha256, start: u64, append: bool) -> Result<()> {
        let io = |error: std::io::Error| Error::system(error.to_string());
        let mut open = tokio::fs::OpenOptions::new();
        if append {
            open.append(true).create(true);
        } else {
            open.write(true).create(true).truncate(true);
        }
        #[cfg(unix)]
        open.mode(0o600);
        let mut out = open.open(path).await.map_err(io)?;
        let mut length = start;
        loop {
            let chunk = tokio::select! {
                () = job.cancel.cancelled() => return Err(Error::new(CANCELED)),
                chunk = fetched.body.recv() => chunk,
            };
            match chunk {
                None => break,
                Some(Err(error)) => return Err(error),
                Some(Ok(chunk)) => {
                    length += chunk.len() as u64;
                    if length > file.size {
                        // A stream that runs over its size is damaged: what was kept of it is not kept.
                        drop(out);
                        remove_file(path).await?;
                        return Err(damaged());
                    }
                    sha.update(&chunk);
                    self.progress(&model.id, chunk.len() as u64);
                    out.write_all(&chunk).await.map_err(io)?;
                }
            }
        }
        out.flush().await.map_err(io)?;
        drop(out);
        if length != file.size || hex(sha) != file.sha256 {
            remove_file(path).await?;
            return Err(damaged());
        }
        Ok(())
    }
}

fn make_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::DirBuilderExt as _;
    let mut dirs = std::fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    dirs.mode(0o700);
    dirs.create(path).map_err(|error| Error::system(error.to_string()))
}

async fn remove_file(path: &Path) -> Result<()> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(Error::system(error.to_string())),
    }
}
