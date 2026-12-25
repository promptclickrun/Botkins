//! What a bot's HTML page needs to be shown full size: the versions the bot sent, the sizes of the
//! person's screens, and WebKit to draw the page at those sizes (the `page_check` tool, and the picture
//! on a page's card). WebKit is the Mac's own there. Elsewhere it is one pinned build, downloaded the
//! first time a bot checks a page and never before.

pub mod draw;
pub mod engine;
pub mod screens;
pub mod versions;

use std::path::{Path, PathBuf};

use bk_base::{Error, Result};
use sha2::{Digest, Sha256};

pub use draw::{Shot, View};
pub use engine::Engine;
pub use screens::{Screen, Screens};
pub use versions::{Kept, Versions};

/// The largest page kept, drawn or checked.
pub const MAX_PAGE: u64 = 16 * 1024 * 1024;
/// The most pictures kept for cards.
const MAX_PICTURES: usize = 200;

pub struct Pages {
    pub versions: Versions,
    pub screens: Screens,
    data: PathBuf,
    /// One WebKit draws at a time: it takes a few hundred megabytes.
    drawing: tokio::sync::Mutex<()>,
}

impl Pages {
    /// The pages of the workspace whose data folder this is.
    pub fn new(data: &Path) -> Self {
        Self {
            versions: Versions::new(data.join("page-versions")),
            screens: Screens::new(data.join("page-screens.json")),
            data: data.to_path_buf(),
            drawing: tokio::sync::Mutex::new(()),
        }
    }

    /// Draws a finished document at each view. `fetch` downloads WebKit when it isn't here; without it
    /// the answer is none where there is no WebKit yet.
    pub async fn draw(&self, document: &str, views: &[View], fetch: bool) -> Result<Option<Vec<Shot>>> {
        let _one = self.drawing.lock().await;
        let engine = match engine::installed(&self.data) {
            Some(engine) => engine,
            None if fetch => engine::install(&self.data).await?,
            None => return Ok(None),
        };
        match draw::draw(&engine, document, views).await {
            Ok(shots) => Ok(Some(shots)),
            // The Mac's own WebKit didn't work here (a headless session, say): the download may.
            Err(error) if engine == Engine::System && fetch => {
                tracing::warn!("The system's WebKit couldn't draw a page: {error}");
                let engine = engine::install(&self.data).await?;
                draw::draw(&engine, document, views).await.map(Some)
            }
            Err(error) => Err(error),
        }
    }

    /// The picture on a page's card, as a JPEG: kept by the file's version, so it is drawn once. None
    /// while there is no WebKit (nothing is downloaded for a card).
    pub async fn picture(&self, path: &str, version: &str, width: u32, document: impl FnOnce() -> Result<String>) -> Result<Option<Vec<u8>>> {
        let width = width.clamp(320, 440);
        let dir = self.data.join("page-pictures");
        let name = hex(&Sha256::digest(format!("{path}\0{version}\0{width}")));
        let file = dir.join(format!("{}.jpg", &name[..32]));
        if let Ok(bytes) = tokio::fs::read(&file).await {
            return Ok(Some(bytes));
        }
        if engine::installed(&self.data).is_none() {
            return Ok(None);
        }
        let view = View { label: "card".into(), width, height: width * 5 / 4, top: 0, scale: 1.5, tap: Vec::new() };
        let Some(mut shots) = self.draw(&document()?, &[view], false).await? else { return Ok(None) };
        let Some(shot) = shots.pop() else { return Ok(None) };
        let io = |error: std::io::Error| Error::system(error.to_string());
        tokio::fs::create_dir_all(&dir).await.map_err(io)?;
        trim(&dir, MAX_PICTURES);
        tokio::fs::write(&file, &shot.picture).await.map_err(io)?;
        Ok(Some(shot.picture))
    }
}

/// Removes the oldest files of a folder until fewer than `keep` are left.
fn trim(dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<_> = entries.flatten().filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path()))).collect();
    if files.len() < keep {
        return;
    }
    files.sort();
    for (_, path) in files.iter().take(files.len() - keep + 1) {
        let _ = std::fs::remove_file(path);
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_oldest_pictures_go_first() {
        let dir = tempfile::tempdir().unwrap();
        for n in 0..5 {
            let file = dir.path().join(format!("{n}.jpg"));
            std::fs::write(&file, b"x").unwrap();
            std::fs::File::options().write(true).open(&file).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(100 + n)).unwrap();
        }
        trim(dir.path(), 3);
        let mut left: Vec<String> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["3.jpg", "4.jpg"]);
    }
}
