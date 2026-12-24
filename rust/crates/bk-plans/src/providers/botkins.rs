//! Botkins' own harness as a provider. Follows `desktop/desktop/providers/botkins/index.mjs`, which
//! is a harness: it runs other providers' models and has none of its own, so it is listed by the
//! `harnesses` call only. The Rust host has the one engine, built in, so it is always installed.

use bk_base::{Result, Value, json};
use bk_core::BoxFuture;

use crate::provider::{Provider, ready};

/// The harness' id.
pub const BOTKINS_ID: &str = "botkins";

/// Botkins' own harness.
pub struct Botkins {
    version: String,
}

impl Botkins {
    pub fn new(version: &str) -> Self {
        Self { version: version.to_owned() }
    }
}

impl Provider for Botkins {
    fn id(&self) -> &str {
        BOTKINS_ID
    }

    fn name(&self) -> String {
        "Botkins".to_owned()
    }

    fn description(&self) -> String {
        "Botkins runs the conversation and tools.".to_owned()
    }

    fn harness(&self) -> bool {
        true
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        ready(Ok(json!({ "installed": true, "version": self.version, "connected": true, "signIn": null, "signOut": false })))
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        ready(Ok(Vec::new()))
    }
}
