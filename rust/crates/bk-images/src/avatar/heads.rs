//! The heads of the design kit and which of them a phone's capabilities may pick from
//! (`link/botkin-heads.mjs`). Names, orders and capability words are the ones the apps know.

use super::market::FACE_CAP;

/// Keeps the original ordering for bots whose default look is derived from their id.
pub const ORIGINAL_HEAD_IDS: [&str; 20] = [
    "beacon", "crumb", "fathom", "goggle", "luna", "morel", "muse", "oakley", "pearl", "pip", "posy", "pounce", "ramble", "skiff", "spool", "sprig", "tinker",
    "toast", "wick", "wicket",
];
pub const HEADS_CAPABILITY: &str = "botkin-heads-v2";
const FULL_CATALOG: &str = "botkin-heads-v3";
/// The capabilities a host announces for heads.
pub const HEAD_CAPABILITIES: [&str; 3] = [HEADS_CAPABILITY, FULL_CATALOG, FACE_CAP];

const FIRST_CATALOG_EXTRA: [&str; 3] = ["drip", "orbit", "pebble"];
const LATER: [&str; 7] = ["brim", "clover", "dune", "gloop", "mallow", "ripple", "wisp"];

fn in_first(id: &str) -> bool {
    ORIGINAL_HEAD_IDS.contains(&id) || FIRST_CATALOG_EXTRA.contains(&id)
}

/// Every head id, sorted.
pub fn head_ids() -> Vec<&'static str> {
    let mut ids: Vec<&'static str> = ORIGINAL_HEAD_IDS.iter().chain(FIRST_CATALOG_EXTRA.iter()).chain(LATER.iter()).copied().collect();
    ids.sort_unstable();
    ids
}

/// The three picker lists, built once, keeping the supplied artwork and display order.
pub struct HeadPicker<T> {
    all: Vec<T>,
    first: Vec<T>,
    original: Vec<T>,
}

impl<T: Clone> HeadPicker<T> {
    pub fn new(heads: Vec<T>, id: impl Fn(&T) -> &str) -> Self {
        let original = heads.iter().filter(|head| ORIGINAL_HEAD_IDS.contains(&id(head))).cloned().collect();
        let first = heads.iter().filter(|head| in_first(id(head))).cloned().collect();
        Self { all: heads, first, original }
    }

    /// The heads a device that announced these capabilities may pick from.
    pub fn pick(&self, capabilities: &[&str]) -> &[T] {
        if capabilities.contains(&FULL_CATALOG) {
            &self.all
        } else if capabilities.contains(&HEADS_CAPABILITY) {
            &self.first
        } else {
            &self.original
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_sees_the_heads_its_capabilities_name() {
        let heads: Vec<String> = head_ids().iter().map(|id| (*id).to_owned()).collect();
        assert_eq!(heads.len(), 30);
        let picker = HeadPicker::new(heads, |id| id.as_str());
        assert_eq!(picker.pick(&[]).len(), 20);
        assert_eq!(picker.pick(&[HEADS_CAPABILITY]).len(), 23);
        assert_eq!(picker.pick(&[HEADS_CAPABILITY, "botkin-heads-v3"]).len(), 30);
    }
}
