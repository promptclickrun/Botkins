//! What the supervisor's process does around the host's processes, on Windows: nothing. There is
//! no `botkins serve` here, no service and no `botkins` command in a bot's shell, as in JavaScript
//! (`terminal/control-start.mjs`, `terminal/reach.mjs`). The names are those of `launch.rs`.

use std::{
    convert::Infallible,
    path::{Path, PathBuf},
};

use bk_control::paths::Paths;
use tokio_util::sync::CancellationToken;

const NOT_HERE: &str = "Running Botkins without its window works on macOS and Linux. On Windows, use the Botkins app.";

/// What `botkins-host serve` was asked.
#[allow(dead_code, reason = "`main.rs` fills it as on the other systems, and nothing here reads it")]
pub struct Asked {
    pub data_dir: Option<PathBuf>,
    pub socket: Option<PathBuf>,
    pub trial: bool,
}

/// A headless start. None is ever made here.
pub struct Serving {
    pub paths: Paths,
    never: Infallible,
}

/// The watchdog of a headless start.
pub enum Watchdog {}

impl Drop for Watchdog {
    fn drop(&mut self) {
        match *self {}
    }
}

impl Serving {
    /// Refuses: there is nothing to prepare.
    pub async fn prepare(_asked: Asked) -> Result<Self, String> {
        Err(NOT_HERE.into())
    }

    pub fn env(&self) -> Vec<(String, String)> {
        match self.never {}
    }

    pub fn watchdog(&self, _hub: bk_rt::Paths, _boot: String) -> Option<Watchdog> {
        match self.never {}
    }

    pub async fn stop_desktop(&mut self) {
        match self.never {}
    }
}

/// What the desktop app's processes are started with for a bot's shell: nothing.
pub fn app_reach(_root: &Path) -> Vec<(String, String)> {
    Vec::new()
}

pub fn no_reach() -> Vec<(String, String)> {
    Vec::new()
}

pub fn quiet_logging() {}

pub async fn until_asked(_hub: bk_rt::Paths, _boot: String, _stop: CancellationToken) {}
