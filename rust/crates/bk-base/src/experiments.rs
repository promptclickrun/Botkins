//! Process-local engineering trials. Each switch is independent. There is no
//! on-disk setting, app method or tool argument that can change these switches.

use std::sync::LazyLock;

static SWITCHES: LazyLock<String> = LazyLock::new(|| std::env::var("BOTKINS_EXPERIMENTS").unwrap_or_default());

pub fn enabled(name: &str) -> bool {
    !name.is_empty() && SWITCHES.split(',').any(|entry| entry.trim() == name)
}
