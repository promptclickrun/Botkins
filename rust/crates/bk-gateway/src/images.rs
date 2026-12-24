//! The most images one model request carries. Follows `desktop/desktop/providers/shared/images.mjs`.
//!
//! Some models refuse a request with more (Gemini through GitHub Copilot takes 10), and screenshots
//! a bot reads pile up in its conversation until every later request fails. The session keeps every
//! image; only what is sent is trimmed.
//!
//! Eviction happens in batches down to `KEEP_IMAGES` when the count crosses the limit, and the
//! session remembers which earlier images were dropped. Otherwise a sliding window would change a
//! different old message on every screenshot after the eighth and bust the whole prompt cache on
//! every turn.

use indexmap::IndexSet;

/// The most images one model request carries.
pub const MAX_IMAGES: usize = 8;
/// How many images stay after a batch is left out.
pub const KEEP_IMAGES: usize = 4;
/// What takes an image's place in a request.
pub const IMAGE_LEFT_OUT: &str =
    "[An earlier image was left out of this request to stay under the model's image limit. Read the file again if you need to see it.]";

/// The images a session has left out so far, by their slot's name.
#[derive(Clone, Debug, Default)]
pub struct ImageCapState {
    pub evicted: IndexSet<String>,
}

/// One content list of a request: how the images in it are known, and where they are.
pub struct ImageSlots {
    /// The tool call or message the list belongs to.
    pub key: String,
    /// Which parts of the list are images.
    pub images: Vec<bool>,
}

/// The image parts to leave out, as (list, part) positions, in order. Stateful callers keep what
/// was left out; the limit is then met by dropping down to `keep` at once. `None` when nothing is
/// left out.
pub fn cap_images(lists: &[ImageSlots], max: usize, keep: usize, mut state: Option<&mut ImageCapState>) -> Option<Vec<(usize, usize)>> {
    let slots: Vec<(usize, usize, String)> = lists
        .iter()
        .enumerate()
        .flat_map(|(i, list)| list.images.iter().enumerate().filter(|(_, image)| **image).map(move |(j, _)| (i, j, format!("tr:{}:{j}", list.key))))
        .collect();
    if slots.is_empty() {
        return None;
    }
    let stateful = state.is_some();
    let evicted_before: IndexSet<String> = state.as_ref().map(|state| state.evicted.clone()).unwrap_or_default();
    let active: Vec<&(usize, usize, String)> = slots.iter().filter(|(_, _, key)| !(stateful && evicted_before.contains(key))).collect();
    let mut to_evict: IndexSet<String> =
        if stateful { slots.iter().filter(|(_, _, key)| evicted_before.contains(key)).map(|(_, _, key)| key.clone()).collect() } else { IndexSet::new() };
    if active.len() > max {
        // Stateless callers keep up to `max`; stateful sessions evict down to `keep` so the next
        // `max - keep` image reads reuse the exact same prompt prefix.
        let retain = if stateful { keep.min(max) } else { max };
        for (_, _, key) in &active[..active.len() - retain] {
            to_evict.insert(key.clone());
            if let Some(state) = state.as_deref_mut() {
                state.evicted.insert(key.clone());
            }
        }
    }
    if to_evict.is_empty() {
        return None;
    }
    let out: Vec<(usize, usize)> = slots.iter().filter(|(_, _, key)| to_evict.contains(key)).map(|(i, j, _)| (*i, *j)).collect();
    (!out.is_empty()).then_some(out)
}
