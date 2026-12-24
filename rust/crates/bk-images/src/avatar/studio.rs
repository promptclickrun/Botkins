//! The avatar studio: previews being drawn, the person's saved generated avatars, and the calls that
//! manage them (`avatar-studio.mjs`). Save takes a preview token, never model output, paths or images
//! from a caller. A saved avatar is `generated-avatars/<id>.json` under the data folder, and its id is
//! the digest of its drawing, so what is read back can be checked to be what was saved.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::Workspace;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::{sync::watch, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use super::{
    files::{private_folder, write_atomic},
    market::{face_id, is_face_id},
    model::{AVATAR_TIMEOUT, AvatarError, Drawing as Drawn, Refine, draw_avatar},
    render::{Face, compile},
};

const EXPIRES: Duration = Duration::from_secs(30 * 60);
const WAITS: Duration = Duration::from_secs(15);

fn library(dir: &Path) -> PathBuf {
    dir.join("generated-avatars")
}

fn saved_file(dir: &Path, id: &str) -> PathBuf {
    library(dir).join(format!("{id}.json"))
}

/// Whether the avatar is in the library.
pub fn has_saved_avatar(dir: &Path, id: &str) -> bool {
    is_face_id(id) && saved_file(dir, id).exists()
}

/// A drawing's id: the digest of its JSON.
pub fn drawing_id(drawing: &Value) -> String {
    face_id(&Sha256::digest(js::stringify(drawing).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>())
}

fn entry(face: &Value) -> Value {
    json!({"id": face.at("id"), "name": face.at("drawing").at("name")})
}

fn read_face(dir: &Path, id: &str) -> Result<Option<Value>> {
    if !has_saved_avatar(dir, id) {
        return Ok(None);
    }
    let text = std::fs::read_to_string(saved_file(dir, id)).map_err(|error| Error::new(error.to_string()))?;
    let face: Value = serde_json::from_str(&text).map_err(|_| Error::new("This saved avatar is damaged."))?;
    if face.text("id") != Some(id) || drawing_id(face.at("drawing")) != id {
        return Err(Error::new("This saved avatar is damaged."));
    }
    Ok(Some(face))
}

/// A saved avatar as the renderers have it installed.
fn installed(face: &Value) -> Value {
    let mut out = bk_base::Map::new();
    out.insert("id".into(), face.at("id").clone());
    out.insert("name".into(), face.at("drawing").at("name").clone());
    out.insert("source".into(), face.at("source").clone());
    out.insert("geometry".into(), face.at("geometry").clone());
    for (key, value) in face.at("colors").as_object().into_iter().flatten() {
        out.insert(key.clone(), value.clone());
    }
    out.insert("generated".into(), json!(true));
    Value::Object(out)
}

/// The saved avatars, installed. A damaged one is left out and said in the log.
pub fn saved_avatar_faces(dir: &Path) -> Vec<Value> {
    let Ok(names) = std::fs::read_dir(library(dir)) else { return Vec::new() };
    let mut names: Vec<String> = names.filter_map(|name| name.ok()?.file_name().into_string().ok()).filter(|name| name.ends_with(".json")).collect();
    names.sort();
    names
        .iter()
        .filter_map(|name| match read_face(dir, &name[..name.len() - 5]) {
            Ok(face) => face.as_ref().map(installed),
            Err(error) => {
                tracing::warn!(file = %name, reason = error.message(), "could not load a saved avatar");
                None
            }
        })
        .collect()
}

/// A saved avatar's SVG, or nothing.
pub fn saved_avatar_source(dir: &Path, id: &str) -> Option<String> {
    match read_face(dir, id) {
        Ok(face) => face?.text("source").map(str::to_owned),
        Err(error) => {
            tracing::warn!(reason = error.message(), "could not render a saved avatar");
            None
        }
    }
}

/// Paired computers send structured paths only. Revalidate and serialize here, never forward remote markup.
pub async fn render_generated_face(id: &str, drawing: &Value) -> Result<Value> {
    if !is_face_id(id) {
        return Err(Error::new("Choose a saved avatar."));
    }
    let face = compile(drawing, false).await.map_err(|fault| Error::new(fault.message()))?;
    let mut whole = face.to_value();
    if drawing_id(whole.at("drawing")) != id {
        return Err(Error::new("The drawing did not match the requested avatar."));
    }
    whole.put("id", id);
    Ok(installed(&whole))
}

/// The arguments of an avatar call as a phone may send them, cut to their shape and refused with a sentence.
pub fn avatar_args(method: &str, args: &[Value]) -> Result<Value> {
    let refuse = |text: &str| Err(Error::new(text));
    let input = args.first().filter(|input| input.is_object() && args.len() == 1);
    let Some(input) = input else { return refuse("Choose an avatar action.") };
    let token =
        |input: &Value| input.text("token").filter(|token| token.len() == 48 && token.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))).map(str::to_owned);
    match method {
        "avatars.list" => Ok(json!({})),
        "avatars.generate" => {
            if input.has("refine") {
                let only = input.as_object().is_some_and(|fields| fields.keys().all(|key| key == "refine"));
                let refine = input.text("refine").filter(|refine| only && refine.len() == 48 && refine.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
                return match refine {
                    Some(refine) => Ok(json!({"refine": refine})),
                    None => refuse("Choose an avatar preview to refine."),
                };
            }
            match input.text("description").filter(|text| !js::trim(text).is_empty() && js::len(text) <= 200 && !text.contains('\0')) {
                Some(text) => Ok(json!({"description": js::trim(text)})),
                None => refuse("Describe the avatar in up to 200 characters."),
            }
        }
        "avatars.read" => match (input.text("id").filter(|id| is_face_id(id)), input.text("format").filter(|format| ["drawing", "layers"].contains(format))) {
            (Some(id), Some(format)) => Ok(json!({"id": id, "format": format})),
            _ => refuse("Choose a saved avatar."),
        },
        _ => {
            let Some(token) = token(input) else { return refuse("Choose an avatar preview.") };
            if method == "avatars.result" && matches!(input.at("stage").as_i64(), Some(0 | 1)) && input.at("stage").is_number() {
                return Ok(json!({"token": token, "stage": input.at("stage")}));
            }
            Ok(json!({"token": token}))
        }
    }
}

struct Saved {
    id: String,
    face: Face,
}

struct Job {
    description: String,
    cancel: CancellationToken,
    stage: AtomicU8,
    saved: Mutex<Option<Arc<Saved>>>,
    error: Mutex<Option<AvatarError>>,
    wrote: AtomicBool,
    moved: watch::Sender<u64>,
    expiry: Mutex<Option<JoinHandle<()>>>,
}

impl Job {
    fn finished(&self) -> bool {
        self.saved.lock().is_some() || self.error.lock().is_some()
    }

    fn nudge(&self) {
        self.moved.send_modify(|count| *count += 1);
    }
}

/// The studio of one computer.
pub struct Studio {
    data_dir: PathBuf,
    timeout: Duration,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
}

impl Studio {
    pub fn new(data_dir: &Path) -> Arc<Self> {
        Arc::new(Self { data_dir: data_dir.to_path_buf(), timeout: AVATAR_TIMEOUT, jobs: Mutex::new(HashMap::new()) })
    }

    /// A studio whose model calls end after `timeout` (a test's).
    pub fn with_timeout(data_dir: &Path, timeout: Duration) -> Arc<Self> {
        Arc::new(Self { data_dir: data_dir.to_path_buf(), timeout, jobs: Mutex::new(HashMap::new()) })
    }

    fn get(&self, token: &str) -> Result<Arc<Job>> {
        self.jobs.lock().get(token).cloned().ok_or_else(|| Error::new("That avatar preview expired. Generate it again."))
    }

    /// Stops a preview and forgets it.
    pub fn cancel(&self, input: &Value) {
        let token = input.text("token").unwrap_or("");
        let job = self.jobs.lock().remove(token);
        if let Some(job) = job {
            if let Some(expiry) = job.expiry.lock().take() {
                expiry.abort();
            }
            job.cancel.cancel();
            job.nudge();
        }
    }

    /// Starts drawing; the token is how the preview is asked for, refined, saved or stopped.
    pub fn generate(self: &Arc<Self>, ws: &Arc<Workspace>, input: &Value) -> Result<Value> {
        let request = avatar_args("avatars.generate", std::slice::from_ref(input))?;
        let parent = match request.text("refine") {
            Some(token) => Some(self.get(token)?),
            None => None,
        };
        let parent_face = match &parent {
            Some(parent) => Some(parent.saved.lock().clone().ok_or_else(|| Error::new("Wait for the avatar preview before refining it."))?),
            None => None,
        };
        // Refine owns a distinct job. Stop, failure and expiry cannot replace the original.
        let description =
            parent.as_ref().map(|parent| parent.description.clone()).or_else(|| request.text("description").map(str::to_owned)).unwrap_or_default();
        let token: String = bk_base::random_bytes::<24>().iter().map(|byte| format!("{byte:02x}")).collect();
        let (moved, _) = watch::channel(0);
        let job = Arc::new(Job {
            description,
            cancel: CancellationToken::new(),
            stage: AtomicU8::new(0),
            saved: Mutex::new(None),
            error: Mutex::new(None),
            wrote: AtomicBool::new(false),
            moved,
            expiry: Mutex::new(None),
        });
        self.jobs.lock().insert(token.clone(), job.clone());
        let studio = self.clone();
        let expiring = token.clone();
        *job.expiry.lock() = Some(tokio::spawn(async move {
            tokio::time::sleep(EXPIRES).await;
            studio.cancel(&json!({"token": expiring}));
        }));
        let (ws, studio_timeout) = (ws.clone(), self.timeout);
        let drawing_job = job.clone();
        tokio::spawn(async move {
            let refine = parent_face.as_ref().map(|saved| Refine {
                drawing: saved.face.drawing.to_value(),
                preview: saved.face.preview.clone(),
                face: saved.face.clone(),
            });
            let watching = drawing_job.clone();
            let on_compile: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                watching.stage.store(1, Ordering::SeqCst);
                watching.nudge();
            });
            let drawn = draw_avatar(
                &ws,
                Drawn {
                    description: &drawing_job.description,
                    refine: refine.as_ref(),
                    cancel: drawing_job.cancel.clone(),
                    timeout: studio_timeout,
                    on_compile: Some(on_compile),
                },
            )
            .await;
            match drawn {
                Ok(face) if !drawing_job.cancel.is_cancelled() => {
                    let id = drawing_id(&face.drawing.to_value());
                    *drawing_job.saved.lock() = Some(Arc::new(Saved { id, face }));
                }
                Ok(_) => *drawing_job.error.lock() = Some(AvatarError::new("cancelled")),
                Err(error) => *drawing_job.error.lock() = Some(error),
            }
            drawing_job.nudge();
        });
        Ok(json!({"token": token}))
    }

    /// The preview when it is ready, or how far it is. Waits up to 15 s for the stage to change.
    pub async fn result(&self, input: &Value) -> Result<Value> {
        let args = avatar_args("avatars.result", std::slice::from_ref(input))?;
        let token = args.text("token").unwrap_or("");
        let job = self.get(token)?;
        let mut watch = job.moved.subscribe();
        watch.borrow_and_update();
        let stage = args.at("stage").as_u64();
        if stage.is_none_or(|stage| stage == u64::from(job.stage.load(Ordering::SeqCst))) && !job.finished() {
            tokio::select! {
                _ = watch.changed() => {}
                () = tokio::time::sleep(WAITS) => {}
            }
        }
        self.get(token)?;
        let failed = job.error.lock().clone();
        if let Some(error) = failed {
            self.cancel(&json!({"token": token}));
            return Err(error.into());
        }
        let saved = job.saved.lock().clone();
        let Some(saved) = saved else { return Ok(json!({"pending": true, "stage": job.stage.load(Ordering::SeqCst)})) };
        Ok(json!({"pending": false, "id": saved.id, "name": saved.face.drawing.name, "preview": format!("data:image/png;base64,{}", saved.face.preview)}))
    }

    /// Keeps a preview in the library.
    pub fn save(&self, input: &Value) -> Result<Value> {
        let args = avatar_args("avatars.save", std::slice::from_ref(input))?;
        let job = self.get(args.text("token").unwrap_or(""))?;
        let Some(saved) = job.saved.lock().clone() else { return Err(Error::new("Wait for the avatar preview before saving.")) };
        let mut whole = saved.face.to_value();
        whole.drop_field("preview");
        whole.put("id", saved.id.as_str());
        if !job.wrote.load(Ordering::SeqCst) {
            private_folder(&library(&self.data_dir)).map_err(|error| Error::new(error.to_string()))?;
            write_atomic(&saved_file(&self.data_dir, &saved.id), js::stringify(&whole).as_bytes()).map_err(|error| Error::new(error.to_string()))?;
            job.wrote.store(true, Ordering::SeqCst);
        }
        Ok(entry(&whole))
    }

    /// The saved avatars: id and name.
    pub fn list(&self) -> Value {
        Value::Array(saved_avatar_faces(&self.data_dir).iter().map(|face| json!({"id": face.at("id"), "name": face.at("name")})).collect())
    }

    /// A saved avatar's drawing, or its compiled pieces.
    pub fn read(&self, input: &Value) -> Result<Value> {
        let args = avatar_args("avatars.read", std::slice::from_ref(input))?;
        let Some(face) = read_face(&self.data_dir, args.text("id").unwrap_or(""))? else { return Ok(Value::Null) };
        if args.text("format") == Some("drawing") {
            return Ok(face.at("drawing").clone());
        }
        let mut out = entry(&face);
        for key in ["colors", "geometry", "original", "layers"] {
            out.put(key, face.at(key).clone());
        }
        Ok(out)
    }

    /// Stops every preview.
    pub fn close(&self) {
        let tokens: Vec<String> = self.jobs.lock().keys().cloned().collect();
        for token in tokens {
            self.cancel(&json!({"token": token}));
        }
    }
}
