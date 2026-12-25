//! The boxes the person's devices draw pages in. Each app says its own when it shows one (a Duo says
//! another when folded), and a bot's check uses them.

use std::path::PathBuf;

use bk_base::{Json as _, Value, js, json, now_ms};
use parking_lot::Mutex;

/// The most remembered, and the most one check draws.
const KEPT: usize = 8;
const DRAWN: usize = 4;
/// A screen not seen for this long is no longer the person's.
const FORGET_MS: i64 = 90 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Screen {
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// Room above the page's start, under the app's floating controls.
    pub top: u32,
    at: i64,
}

impl Screen {
    pub fn new(label: &str, width: u32, height: u32, top: u32) -> Self {
        Self { label: label.to_owned(), width, height, top, at: now_ms() }
    }
}

pub struct Screens {
    file: PathBuf,
    held: Mutex<Option<Vec<Screen>>>,
}

fn parse(row: &Value) -> Option<Screen> {
    let size = |key: &str| u32::try_from(row.whole(key)?).ok();
    let (width, height, top) = (size("width")?, size("height")?, size("top").unwrap_or(0));
    if !(200..=4000).contains(&width) || !(200..=4000).contains(&height) || top > 400 {
        return None;
    }
    let label: String = row.text("label").unwrap_or("Screen").chars().filter(|c| !c.is_control()).take(40).collect();
    Some(Screen { label, width, height, top, at: row.whole("at").unwrap_or_else(now_ms) })
}

impl Screens {
    pub fn new(file: PathBuf) -> Self {
        Self { file, held: Mutex::new(None) }
    }

    fn with<T>(&self, run: impl FnOnce(&mut Vec<Screen>) -> T) -> T {
        let mut held = self.held.lock();
        let list = held.get_or_insert_with(|| {
            let rows = serde_json::from_str::<Value>(&std::fs::read_to_string(&self.file).unwrap_or_default()).unwrap_or(Value::Null);
            rows.as_array().into_iter().flatten().filter_map(parse).collect()
        });
        run(list)
    }

    /// Notes what an app said, `{label, width, height, top}`. Anything else is left out.
    pub fn note(&self, said: &Value) {
        let Some(mut screen) = parse(said) else { return };
        screen.at = now_ms();
        let written = self.with(|list| {
            let same = list.iter().position(|row| (row.width, row.height, row.top) == (screen.width, screen.height, screen.top));
            // The same box again within an hour is not worth a write.
            if same.is_some_and(|at| screen.at - list[at].at < 60 * 60 * 1000 && list[at].label == screen.label) {
                return None;
            }
            if let Some(at) = same {
                list.remove(at);
            }
            list.insert(0, screen.clone());
            list.truncate(KEPT);
            Some(Value::Array(
                list.iter().map(|row| json!({"label": row.label, "width": row.width, "height": row.height, "top": row.top, "at": row.at})).collect(),
            ))
        });
        if let Some(rows) = written
            && let Err(error) = std::fs::write(&self.file, js::stringify(&rows))
        {
            tracing::warn!("Couldn't note a screen's size: {error}");
        }
    }

    /// The screens a check draws: the ones seen lately, newest first, or a phone and a computer.
    pub fn sizes(&self) -> Vec<Screen> {
        let now = now_ms();
        let seen: Vec<Screen> = self.with(|list| list.iter().filter(|row| now - row.at < FORGET_MS).take(DRAWN).cloned().collect());
        if !seen.is_empty() {
            return seen;
        }
        vec![Screen::new("iPhone", 393, 818, 111), Screen::new("Computer", 720, 800, 0)]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_apps_say_is_checked_and_remembered() {
        let dir = tempfile::tempdir().unwrap();
        let screens = Screens::new(dir.path().join("screens.json"));
        assert_eq!(screens.sizes().iter().map(|screen| screen.label.as_str()).collect::<Vec<_>>(), ["iPhone", "Computer"]);
        screens.note(&json!({"label": "iPhone Duo folded", "width": 382, "height": 657, "top": 0}));
        screens.note(&json!({"label": "iPhone Duo open", "width": 867, "height": 648, "top": 0}));
        screens.note(&json!({"label": "broken", "width": 1, "height": 648}));
        screens.note(&json!("not a screen"));
        let kept = Screens::new(dir.path().join("screens.json")).sizes();
        assert_eq!(kept.iter().map(|screen| (screen.label.as_str(), screen.width)).collect::<Vec<_>>(), [("iPhone Duo open", 867), ("iPhone Duo folded", 382)]);
    }
}
