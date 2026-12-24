//! A home folder of each team member's own (`desktop/desktop/person-home.mjs`).
//!
//! A member's bot that runs `gh auth login` or writes a Himalaya config would write it into the
//! owner's home, where every other person's bot reads it. A member's turn gets `HOME` and the XDG
//! folders inside `<data>/people/<hash>/home` instead. This keeps people apart from each other's
//! bots; it is not an operating-system boundary.

use std::path::{Path, PathBuf};

use bk_base::{Error, Result};
use bk_state::Chat;
use sha2::{Digest, Sha256};

/// A person's home and what a program of theirs gets on top of its usual environment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Home {
    pub dir: PathBuf,
    /// `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`.
    pub env: Vec<(&'static str, String)>,
}

/// The folder name of one person: never their id itself, which a path should not carry.
pub fn folder_of(person: &str) -> String {
    let digest = Sha256::digest(format!("person:{person}").as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    hex[..32].to_owned()
}

/// `<data>/people/<hash>`: where a person's own files are kept.
pub fn person_root(data_dir: &Path, person: &str) -> PathBuf {
    data_dir.join("people").join(folder_of(person))
}

#[cfg(unix)]
fn make_private(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let mode = std::fs::metadata(dir)?.permissions().mode();
    if mode & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn make_private(dir: &Path) -> std::io::Result<()> {
    // Permissions are best effort on Windows.
    std::fs::create_dir_all(dir)
}

/// The home of the person a turn belongs to, created (0700) when missing. Nothing for the owner,
/// whose turns keep the computer's own home.
pub fn person_home(data_dir: &Path, person: &str) -> Result<Option<Home>> {
    if data_dir.as_os_str().is_empty() || person.is_empty() || person == "owner" {
        return Ok(None);
    }
    let root = person_root(data_dir, person);
    let home = root.join("home");
    let config = home.join(".config");
    let data = home.join(".local").join("share");
    let state = home.join(".local").join("state");
    let cache = home.join(".cache");
    for dir in [&root, &home, &config, &data, &state, &cache] {
        make_private(dir).map_err(|error| Error::system(format!("could not make {}: {error}", dir.display())))?;
    }
    let text = |path: &Path| path.to_string_lossy().into_owned();
    Ok(Some(Home {
        env: vec![
            ("HOME", text(&home)),
            ("USERPROFILE", text(&home)),
            ("XDG_CONFIG_HOME", text(&config)),
            ("XDG_DATA_HOME", text(&data)),
            ("XDG_STATE_HOME", text(&state)),
            ("XDG_CACHE_HOME", text(&cache)),
        ],
        dir: home,
    }))
}

/// The command environment for a turn: the same as [`person_home`].
pub fn command_home(data_dir: &Path, person: &str) -> Result<Option<Home>> {
    person_home(data_dir, person)
}

/// The person whose accounts and home a chat's turns use: whoever the chat belongs to.
pub fn person_of_chat(chat: &Chat) -> String {
    chat.created_by.clone().filter(|person| !person.is_empty()).unwrap_or_else(|| "owner".to_owned())
}
