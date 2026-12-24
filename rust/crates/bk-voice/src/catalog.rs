//! The local speech models Botkins knows. The list ships inside the app, so there is no catalog
//! server and no separate signature: every file is pinned by its immutable URL, exact size and
//! SHA-256, and the installer refuses anything else. A new model or version is a change to the
//! list (`catalog.json`, written by `tests/catalog.mjs` from the JavaScript catalog) and a release.
//!
//! Follows desktop/desktop/speech/catalog.mjs.

use std::sync::LazyLock;

use bk_base::{Error, Result, Value, refuse};
use serde::Deserialize;

/// One file of a model, pinned.
#[derive(Clone, Debug, Deserialize)]
pub struct File {
    pub path: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

/// The sample of a model that ships with the app.
#[derive(Clone, Debug, Deserialize)]
pub struct Sample {
    pub file: String,
    pub size: u64,
    pub sha256: String,
    pub text: String,
}

/// A model: what it is, what runs it and the files it is made of.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    /// "stt" or "tts".
    pub kind: String,
    pub name: String,
    pub detail: String,
    pub engine: String,
    /// The engine that runs the model on this computer ("phonon", "parakeet"), or none yet.
    pub host_engine: Option<String>,
    pub version: String,
    pub license: String,
    pub license_url: String,
    pub attribution: String,
    pub languages: Vec<String>,
    pub default_voice: Option<String>,
    pub voices: Vec<Value>,
    pub files: Vec<File>,
    pub preview: Option<Sample>,
    #[serde(rename = "minPhoneRamMB")]
    pub min_phone_ram_mb: u64,
}

impl Model {
    /// All the bytes of its files.
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|file| file.size).sum()
    }
}

/// The models of this release.
pub static CATALOG: LazyLock<Vec<Model>> = LazyLock::new(|| serde_json::from_str(include_str!("catalog.json")).unwrap_or_default());

/// The model by this id.
pub fn model(id: &str) -> Option<&'static Model> {
    CATALOG.iter().find(|model| model.id == id)
}

fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_part(text: &str) -> bool {
    (1..=128).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && text != "."
        && text != ".."
}

/// Every rule a catalog entry must keep. Fails on the first broken one.
pub fn verify(catalog: &[Model]) -> Result<()> {
    let mut ids: Vec<&str> = Vec::new();
    for model in catalog {
        let id_ok = model.id.len() <= 64
            && model.id.as_bytes().first().is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
            && model.id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-'));
        if !id_ok || ids.contains(&model.id.as_str()) {
            refuse!("Bad or repeated model id: {}", model.id);
        }
        ids.push(&model.id);
        if model.kind != "stt" && model.kind != "tts" {
            refuse!("{}: kind must be stt or tts", model.id);
        }
        if model.license.is_empty() || model.license_url.is_empty() {
            refuse!("{}: a license is required", model.id);
        }
        if model.files.is_empty() {
            refuse!("{}: no files", model.id);
        }
        let mut paths: Vec<&str> = Vec::new();
        for file in &model.files {
            if !file.path.split('/').all(is_part) || paths.contains(&file.path.as_str()) {
                refuse!("{}: bad file path {}", model.id, file.path);
            }
            paths.push(&file.path);
            let Ok(url) = url::Url::parse(&file.url) else { refuse!("{}: bad file address", model.id) };
            let host = url.host_str().unwrap_or("");
            if url.scheme() != "https" || !matches!(host, "huggingface.co" | "github.com") {
                refuse!("{}: file URL must be https on a pinned host", model.id);
            }
            let path = url.path();
            let pinned = |after: &str| path.split(after).nth(1).is_some_and(|rest| rest.len() > 41 && rest.as_bytes()[40] == b'/' && is_hex(&rest[..40]));
            if host == "huggingface.co" && !pinned("/resolve/") {
                refuse!("{}: Hugging Face files must be pinned to a commit", model.id);
            }
            if host == "github.com" && !path.split("/releases/download/").nth(1).is_some_and(|rest| rest.contains('/') && !rest.starts_with('/')) {
                refuse!("{}: GitHub files must be release assets", model.id);
            }
            if file.size == 0 {
                refuse!("{}: bad size for {}", model.id, file.path);
            }
            if !is_hash(&file.sha256) {
                refuse!("{}: bad sha256 for {}", model.id, file.path);
            }
        }
        if model.preview.as_ref().is_some_and(|sample| !is_hash(&sample.sha256) || !is_part(&sample.file)) {
            refuse!("{}: bad preview", model.id);
        }
        if model.kind == "tts" && model.voices.is_empty() {
            refuse!("{}: a reading model needs voices", model.id);
        }
    }
    Ok(())
}

fn is_hex(text: &str) -> bool {
    text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// What is wrong with a model that isn't known.
pub fn unknown() -> Error {
    Error::new("Botkins doesn't know that speech model.")
}
