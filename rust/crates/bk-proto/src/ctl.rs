//! What `botkins-host status` and the like ask of a running host, as role `cli`.

/// How each process does: `{ version, uptime, roles, … }`.
pub const STATUS: &str = "ctl.status";
/// Everything is saved, and the host ends.
pub const SHUTDOWN: &str = "ctl.shutdown";
