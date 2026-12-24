//! The script that fills a page in an isolated world (`desktop/desktop/browser/secure-fill-dom.mjs`).
//!
//! The browser crate injects it; its functions are self-contained so a value is passed as a
//! structured argument and never written into the source of a script. Only the two host-side
//! constants are Rust: the script stays the JavaScript file's own text.

/// The page script, as written in the JavaScript file.
pub const SECURE_FILL_DOM: &str = include_str!("../../../../desktop/desktop/browser/secure-fill-dom.mjs");

/// The name of the isolated world the script runs in.
pub const SECURE_WORLD_NAME: &str = "Botkins secure input";

/// The kinds of field whose value is a secret.
pub const SENSITIVE_FIELD_KINDS: [&str; 7] = ["password", "secret", "code", "card-number", "card-expiry", "card-cvv", "id-number"];
