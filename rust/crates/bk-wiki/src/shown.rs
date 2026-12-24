//! Text as a person sees it, after what a bot says to the app alone is taken out. The rules are the
//! plugins crate's (`shown-text.mjs`); nothing here needs its own copy.

pub use bk_plugins::shown::{has_unplain, has_unshown, plain_text, shown_text};
