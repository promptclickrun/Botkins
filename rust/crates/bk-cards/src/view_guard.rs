//! What a page a bot wrote runs first: the guard that takes away peer-to-peer connections and nested
//! frames. Follows `desktop/desktop/view-guard.mjs`; the script itself is kept as the JavaScript file
//! the apps share, byte for byte.

pub use crate::unshadow::unshadow;

/// Runs in the page's own world, before the app's bridge and before any of the page's own code.
pub const VIEW_GUARD: &str = include_str!("../data/view-guard.js");

/// A page as it is served: the guard first, in a script of its own at the very start of the document.
/// `rest` is the page with the app's own additions already in it (the bot's part unshadowed).
pub fn guarded_page(rest: &str) -> String {
    format!("<!doctype html><script>{VIEW_GUARD}</script>{rest}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guard_comes_first() {
        let page = guarded_page("<p>x</p>");
        assert!(page.starts_with("<!doctype html><script>(() => {"));
        assert!(page.ends_with("})();</script><p>x</p>"));
    }
}
