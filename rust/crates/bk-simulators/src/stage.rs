//! The native touch helper that a packaged Mac carries: downloaded once, from a pinned release of
//! `expo-device-hub`, checked against its checksum and unpacked next to the app. Follows
//! `desktop/scripts/simulator-touch.mjs`.

use std::{
    io::Read,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Result};
use sha2::{Digest, Sha512};

/// Where the pinned release is.
pub const HELPER_URL: &str = "https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz";
/// The SHA-512 of that file, in base64 (the registry's own `integrity` without its prefix).
pub const HELPER_INTEGRITY: &str = "TpGCGXt8iOpAI0JJ1kiMGiYjy9pc06LrytZDJx+toQF7qy/utTGUblCUgr5wLr8PN11fQ7c9ZSQzMqP5Ff7OOg==";
/// How long the download may take.
pub const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(90);
/// The helper's file, under the folder it is unpacked in.
pub const HELPER_FILE: &str = "native/serve-sim-native.node";

const DIST: &str = "package/vendor/serve-sim/dist";
const LICENSES: [(&str, &str); 2] = [("LICENSE-serve-sim", "package/vendor/serve-sim/LICENSE"), ("LICENSE-expo-device-hub", "package/LICENSE")];

/// How a file is fetched. The caller gives its https client, so a test needs no network.
#[async_trait]
pub trait Download: Send + Sync {
    /// The status and the whole body of the file at `url`.
    async fn get(&self, url: &str, timeout: Duration) -> Result<(u16, Vec<u8>)>;
}

/// Where the helper of a packaged app is: `<resources>/simulator-touch/native/serve-sim-native.node`.
pub fn bundled_helper(resources: &Path) -> PathBuf {
    resources.join("simulator-touch").join(HELPER_FILE)
}

/// What one file of the package becomes.
enum Piece {
    Folder,
    File(Vec<u8>, u32),
    Link(PathBuf),
}

fn strip(path: &Path, count: usize) -> Option<PathBuf> {
    let parts: Vec<Component> = path.components().collect();
    if parts.len() <= count || !parts.iter().all(|part| matches!(part, Component::Normal(_))) {
        return None;
    }
    Some(parts[count..].iter().collect())
}

/// Reads the pieces the helper needs, and the licenses, out of the package. Nothing is written yet.
fn read_package(package: &[u8]) -> Result<Vec<(PathBuf, Piece)>> {
    let broken = |error: std::io::Error| Error::new(format!("Simulator helper download is damaged: {error}"));
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(package));
    let mut pieces = Vec::new();
    for entry in archive.entries().map_err(broken)? {
        let mut entry = entry.map_err(broken)?;
        let path = entry.path().map_err(broken)?.into_owned();
        let name = path.to_string_lossy().trim_end_matches('/').to_owned();
        let target = if name == format!("{DIST}/{HELPER_FILE}")
            || name == format!("{DIST}/bin/LiveKitWebRTC.framework")
            || name.starts_with(&format!("{DIST}/bin/LiveKitWebRTC.framework/"))
        {
            strip(&path, 4)
        } else if let Some((license, _)) = LICENSES.iter().find(|(_, source)| *source == name) {
            Some(PathBuf::from(license))
        } else {
            None
        };
        let Some(target) = target else { continue };
        let kind = entry.header().entry_type();
        let piece = if kind.is_dir() {
            Piece::Folder
        } else if kind.is_symlink() {
            let link = entry.link_name().map_err(broken)?.map(|link| link.into_owned()).unwrap_or_default();
            if link.is_absolute() || link.components().any(|part| matches!(part, Component::ParentDir)) {
                return Err(Error::new("Simulator helper download is damaged: a link leaves the helper's folder."));
            }
            Piece::Link(link)
        } else if kind.is_file() {
            let mode = entry.header().mode().unwrap_or(0o644);
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(broken)?;
            Piece::File(data, mode)
        } else {
            continue;
        };
        pieces.push((target, piece));
    }
    for (license, source) in LICENSES {
        if !pieces.iter().any(|(target, _)| target == Path::new(license)) {
            return Err(Error::new(format!("Simulator helper download is damaged: {source} is missing.")));
        }
    }
    if !pieces.iter().any(|(target, _)| target == Path::new(HELPER_FILE)) {
        return Err(Error::new("Simulator helper download is damaged: the helper is missing."));
    }
    Ok(pieces)
}

fn write_pieces(dest: &Path, pieces: Vec<(PathBuf, Piece)>) -> std::io::Result<()> {
    std::fs::create_dir_all(dest)?;
    for (target, piece) in pieces {
        let path = dest.join(&target);
        match piece {
            Piece::Folder => std::fs::create_dir_all(&path)?,
            Piece::File(data, mode) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&path, data)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode & 0o777))?;
                }
                #[cfg(not(unix))]
                let _ = mode;
            }
            Piece::Link(link) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let _ = std::fs::remove_file(&path);
                #[cfg(unix)]
                std::os::unix::fs::symlink(link, &path)?;
                #[cfg(not(unix))]
                let _ = link;
            }
        }
    }
    Ok(())
}

/// Downloads the pinned release and unpacks the helper, the LiveKit framework it links and the two
/// licenses into `dest`. A download that is cut off, has another checksum or is not a package is
/// refused before anything is written.
pub async fn stage_simulator_touch(dest: &Path, download: &dyn Download) -> Result<()> {
    stage_from(dest, download, HELPER_URL, HELPER_INTEGRITY).await
}

/// [`stage_simulator_touch`] for another file and checksum, for a test.
pub async fn stage_from(dest: &Path, download: &dyn Download, url: &str, integrity: &str) -> Result<()> {
    let (status, body) = download.get(url, DOWNLOAD_TIMEOUT).await?;
    if !(200..300).contains(&status) {
        return Err(Error::new(format!("Simulator helper download failed: HTTP {status}")));
    }
    if STANDARD.encode(Sha512::digest(&body)) != integrity {
        return Err(Error::new("Simulator helper checksum mismatch"));
    }
    let pieces = read_package(&body)?;
    write_pieces(dest, pieces)?;
    Ok(())
}
