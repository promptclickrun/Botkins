//! What the pictures need from the rest of the host and the host can give in only one place: Azure
//! Foundry's own model provider, the files a chat knows about, and the person's ChatGPT plan. Each
//! is small, and a test gives its own. (The JavaScript reaches them by `ws.providers`, `ws.artifacts`
//! and `ws.artifactEvents`.)

use std::path::{Path, PathBuf};

use bk_state::Chat;

/// The Azure Foundry model provider: where it is and whether it has a key. Never the key but to send it.
pub trait Foundry: Send + Sync {
    fn endpoint(&self) -> String;
    fn api_version(&self) -> String;
    fn has_key(&self) -> bool;
    fn key(&self) -> Option<String>;
}

/// The files the bots keep and the chats show.
pub trait Pictures: Send + Sync {
    /// The folders a bot's files for this chat are in (the only places it may send a picture from).
    fn roots(&self, _chat: &Chat, _bot: &str) -> Vec<PathBuf> {
        Vec::new()
    }
    /// Whether this canonical path is an upload or a picture sent before in this chat.
    fn recorded_in(&self, _chat: &str, _path: &Path) -> bool {
        false
    }
    /// Records a picture made for a chat, so both apps open, save and share it like any other.
    fn record(&self, _path: &Path, _bot: &str, _chat: &str) {}
}

/// The seams that nobody gave: a host with no Foundry, and files that nothing records.
#[derive(Clone, Copy, Debug, Default)]
pub struct Nothing;

impl Pictures for Nothing {}
