//! How the owner's devices are reached away from home, and what they are told while the app is closed.
//!
//! The relay link (a socket to the relay the person chose, with sealed frames), push notifications
//! to phones and watches, the live cards on the lock screen, the alerts and links of shared spaces,
//! and the notifications of the desktop.
//!
//! Follows mobile/link-host/{relay,relay-socket,push,cards,space-alerts,space-links}.mjs and
//! desktop/desktop/notify.mjs.

pub mod cards;
pub mod feature;
pub mod net;
pub mod notify;
pub mod push;
pub mod relay;
pub mod space;
pub mod taken;
pub mod text;

/// What JavaScript's `\s` stands for in a character class, written out: Rust's differs (U+0085 is in it, U+FEFF is not).
pub(crate) const SPACE: &str = r"[\t\n\u{000B}\u{000C}\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";
