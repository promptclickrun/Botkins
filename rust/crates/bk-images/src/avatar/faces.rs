//! The faces a computer has installed: downloaded from the market and generated here
//! (`downloaded-faces.mjs`). Discovery is lazy; opening a workspace only reads local files. A face is
//! visible only after every byte has been verified and written.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, Result, Value, json};
use parking_lot::Mutex;

use super::{
    files::{private_folder, write_atomic},
    market::{Item, Market, is_face_id},
    studio::{has_saved_avatar, saved_avatar_faces, saved_avatar_source},
};

/// The library of installed faces.
pub struct DownloadedFaces {
    data_dir: PathBuf,
    dir: PathBuf,
    market: Market,
    catalog: Mutex<Vec<Item>>,
    attempted: Mutex<HashSet<String>>,
    /// One change at a time, in the order they came; a failed change doesn't hold up the next.
    changing: tokio::sync::Mutex<()>,
}

impl DownloadedFaces {
    pub fn new(data_dir: &Path, market: Market) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            dir: data_dir.join("downloaded-faces"),
            market,
            catalog: Mutex::new(Vec::new()),
            attempted: Mutex::new(HashSet::new()),
            changing: tokio::sync::Mutex::new(()),
        }
    }

    fn read(&self, id: &str) -> Option<Value> {
        if !is_face_id(id) {
            return None;
        }
        let text = std::fs::read_to_string(self.dir.join(format!("{id}.json"))).ok()?;
        match serde_json::from_str(&text) {
            Ok(face) => Some(face),
            Err(_) => {
                tracing::warn!(id, "a downloaded face is damaged");
                None
            }
        }
    }

    fn downloads(&self) -> Vec<Value> {
        let Ok(names) = std::fs::read_dir(&self.dir) else { return Vec::new() };
        let mut names: Vec<String> = names.filter_map(|name| name.ok()?.file_name().into_string().ok()).filter(|name| name.ends_with(".json")).collect();
        names.sort();
        names.iter().filter_map(|name| self.read(&name[..name.len() - 5])).collect()
    }

    /// Every installed face: downloaded ones, then the ones generated here.
    pub fn installed(&self) -> Vec<Value> {
        let mut faces = self.downloads();
        faces.extend(saved_avatar_faces(&self.data_dir));
        faces
    }

    /// A face's SVG by its id.
    pub fn source(&self, id: &str) -> Option<String> {
        self.read(id).and_then(|face| face.text("source").map(str::to_owned)).or_else(|| saved_avatar_source(&self.data_dir, id))
    }

    /// The faces the market lists.
    pub async fn browse(&self) -> Result<Vec<Value>> {
        let items = self.market.list_faces().await?;
        let shown = items.iter().map(Item::to_value).collect();
        *self.catalog.lock() = items;
        Ok(shown)
    }

    async fn install_from(&self, id: &str, item: &Item) -> Result<()> {
        if self.read(id).is_some() {
            return Ok(());
        }
        let doc = self.market.read_face(item).await?;
        let bytes = self.market.face_file(&doc, doc.text("vector").unwrap_or("head.svg")).await?;
        let colors = doc.at("colors");
        let row = json!({
            "id": id, "name": doc.at("name"), "shell": colors.at("shell"), "own": colors.at("own"), "geometry": doc.at("geometry"), "ink": colors.at("ink"),
            "source": String::from_utf8_lossy(&bytes),
        });
        private_folder(&self.dir).map_err(|error| Error::new(error.to_string()))?;
        write_atomic(&self.dir.join(format!("{id}.json")), bk_base::js::stringify(&row).as_bytes()).map_err(|error| Error::new(error.to_string()))
    }

    /// Installs a face from the open catalog.
    pub async fn install(&self, id: &str) -> Result<Vec<Value>> {
        let _turn = self.changing.lock().await;
        if self.read(id).is_none() {
            let item = self.catalog.lock().iter().find(|face| face.key == id).cloned();
            let Some(item) = item else { return Err(Error::new("Open More faces to select a download.")) };
            self.install_from(id, &item).await?;
        }
        Ok(self.installed())
    }

    /// Fetches and verifies the downloadable faces that synced bots name and this computer lacks. Each
    /// is tried once a session, so an offline or delisted one doesn't hammer the face store.
    pub async fn ensure(&self, ids: &[String]) -> Vec<Value> {
        let _turn = self.changing.lock().await;
        let mut wanted: Vec<String> = Vec::new();
        for id in ids {
            let tried = self.attempted.lock().contains(id);
            if is_face_id(id) && self.read(id).is_none() && !tried && !has_saved_avatar(&self.data_dir, id) && !wanted.contains(id) {
                wanted.push(id.clone());
            }
        }
        if wanted.is_empty() {
            return self.installed();
        }
        self.attempted.lock().extend(wanted.iter().cloned());
        let known =
            |wanted: &[String]| -> Vec<Item> { wanted.iter().filter_map(|id| self.catalog.lock().iter().find(|face| face.key == *id).cloned()).collect() };
        let mut items = known(&wanted);
        if items.len() < wanted.len() {
            match self.market.list_faces().await {
                Ok(listed) => {
                    *self.catalog.lock() = listed;
                    items = known(&wanted);
                }
                Err(_) => {
                    // Offline or store unreachable: allow retry on a future sync.
                    for id in &wanted {
                        self.attempted.lock().remove(id);
                    }
                    return self.installed();
                }
            }
        }
        for item in items {
            if self.install_from(&item.key, &item).await.is_err() {
                // Allow retry if a transient network error occurred.
                self.attempted.lock().remove(&item.key);
            }
        }
        self.installed()
    }

    /// Removes a downloaded face.
    pub async fn remove(&self, id: &str) -> Result<Vec<Value>> {
        let _turn = self.changing.lock().await;
        if !is_face_id(id) {
            return Err(Error::new("Invalid downloadable face."));
        }
        self.attempted.lock().remove(id);
        let _ = std::fs::remove_file(self.dir.join(format!("{id}.json")));
        Ok(self.installed())
    }

    /// Removes every downloaded face.
    pub async fn purge(&self) -> Vec<Value> {
        let _turn = self.changing.lock().await;
        self.attempted.lock().clear();
        let _ = std::fs::remove_dir_all(&self.dir);
        self.installed()
    }
}
