//! The names of the harness engines (`harness/engines.mjs`), as far as usage needs them.
//!
//! Both built-in harnesses share the "botkins" provider and its conversation ids. The engine
//! selection is separate from the provider.

pub const DEFAULT_HARNESS_ENGINE: &str = "botkins";
pub const LEGACY_HARNESS_ENGINE: &str = "legacy";
pub const HARNESS_ENGINE_VALUES: [&str; 2] = [DEFAULT_HARNESS_ENGINE, LEGACY_HARNESS_ENGINE];

/// Reads old workspaces, session ownership and older clients: "next" is the default engine and
/// "standard" the legacy one. Nothing else is an engine, and nothing is ever defaulted.
pub fn normalize_harness_engine(value: &str) -> Option<&'static str> {
    match value {
        "next" | DEFAULT_HARNESS_ENGINE => Some(DEFAULT_HARNESS_ENGINE),
        "standard" | LEGACY_HARNESS_ENGINE => Some(LEGACY_HARNESS_ENGINE),
        _ => None,
    }
}
