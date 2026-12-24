//! Small helpers every role shares: logging, ids, and the clock.

use std::time::{SystemTime, UNIX_EPOCH};

use tracing_subscriber::EnvFilter;

/// Logs to stderr. `BOTKINS_LOG` sets the filter (`info` by default, `debug`, `bk_link=trace`, …).
/// Each line already carries the module, which names the role.
pub fn init_logging(role: &str) {
    let filter = EnvFilter::try_from_env("BOTKINS_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let ansi = std::env::var_os("NO_COLOR").is_none() && std::io::IsTerminal::is_terminal(&std::io::stderr());
    // Who reads the log may be gone (the app was force-quit), and then nothing can be written. The
    // logger would say so on that same stream, which panics whatever logged, often what was
    // about to stop the host.
    let _ =
        tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).with_ansi(ansi).with_target(true).log_internal_errors(false).try_init();
    tracing::debug!(role, pid = std::process::id(), "logging started");
}

/// A random UUID (version 4), the id format the Node host uses for bots, chats and runs.
pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Unix time in milliseconds.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
