//! The fixed scripts that read and change Mail, and the one that asks for the Automation
//! permission (`desktop/desktop/mactools-mail.mjs`).
//!
//! They are JavaScript for Automation, run by `/usr/bin/osascript -l JavaScript -e <script> <json>`.
//! Nothing a bot says is ever pasted into script text: each script reads one JSON argument, and the
//! caller has already checked every value in it. The files are the JavaScript's texts, byte for byte.

pub const MAIL_MAILBOXES: &str = include_str!("scripts/mail_mailboxes.js");
pub const MAIL_SEARCH: &str = include_str!("scripts/mail_search.js");
pub const MAIL_READ: &str = include_str!("scripts/mail_read.js");
pub const MAIL_MARK: &str = include_str!("scripts/mail_mark.js");
pub const MAIL_SEND: &str = include_str!("scripts/mail_send.js");
/// Asks an app something harmless, which is what makes macOS check (and, the first time, ask about)
/// the Automation permission. Without "launch" an app that isn't running is left alone.
pub const AUTOMATION_PROBE: &str = include_str!("scripts/automation_probe.js");
