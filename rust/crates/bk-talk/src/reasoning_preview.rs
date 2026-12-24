//! The live thinking preview. Follows mobile/link-host/reasoning-preview.mjs.

use bk_base::{Json, Value, js};

/// One block of thinking: its words and who thought them.
#[derive(Clone, Copy, Debug)]
pub struct Thought<'a> {
    /// The reasoning text.
    pub text: &'a str,
    /// The bot it belongs to.
    pub bot_id: Option<&'a str>,
}

/// The thoughts of a run's `reasoning` list.
pub fn thoughts(items: &[Value]) -> Vec<Thought<'_>> {
    items.iter().map(|item| Thought { text: item.text("text").unwrap_or_default(), bot_id: item.text("botId") }).collect()
}

/// The desktop's live thinking preview: the last 4,000 characters for the current speaker.
pub fn reasoning_preview(items: &[Thought<'_>], bot_id: Option<&str>) -> String {
    let mut tail: Vec<&str> = Vec::new();
    let mut remaining = 4000;
    for item in items.iter().rev() {
        if remaining == 0 {
            break;
        }
        if item.text.is_empty() || bot_id.is_some_and(|id| !id.is_empty() && item.bot_id != Some(id)) {
            continue;
        }
        if !tail.is_empty() {
            let separator = js::tail("\n\n", remaining);
            tail.push(separator);
            remaining -= js::len(separator);
            if remaining == 0 {
                break;
            }
        }
        let suffix = js::tail(item.text, remaining);
        tail.push(suffix);
        remaining -= js::len(suffix);
    }
    tail.reverse();
    tail.concat()
}
