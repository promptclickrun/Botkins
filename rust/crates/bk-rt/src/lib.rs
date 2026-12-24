//! Shared plumbing for Botkins roles.

pub mod env;
pub mod hub;
pub mod look;
pub mod paths;
pub mod util;

pub use paths::Paths;
pub use util::{init_logging, now_ms, uuid};

/// What the supervisor hands a role when it starts it.
#[derive(Clone, Debug)]
pub struct RoleContext {
    pub paths: Paths,
    /// This boot's secret (`BOTKINS_BOOT`).
    pub boot: String,
}

impl RoleContext {
    pub fn from_env(paths: Paths) -> Self {
        Self { paths, boot: std::env::var("BOTKINS_BOOT").unwrap_or_default() }
    }
}
