//! Writing JSON as text, where this crate does it. Counted, so that what a change costs can be
//! measured: the sink of a window writes each message once, and nothing else here writes any.

use std::sync::atomic::{AtomicUsize, Ordering};

use bk_base::Value;

static WRITTEN: AtomicUsize = AtomicUsize::new(0);

/// The value as JSON text. Its length is added to [`written`].
pub fn text(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    WRITTEN.fetch_add(text.len(), Ordering::Relaxed);
    text
}

/// How many bytes were written by [`text`] so far.
pub fn written() -> usize {
    WRITTEN.load(Ordering::Relaxed)
}
