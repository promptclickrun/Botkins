//! What the stores hold across the whole data folder: texts that were erased, ids of live entries
//! (so a derived source can name them), and the bank for curation (`upkeep-staging.mjs`).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Json, Value, js};
use bk_memory::{
    guard::{OWNER_SCOPE, continuity_text_hash, is_bot_id, normalize_continuity_text},
    memory::MEMORY_MAX,
};

use super::{
    jsonl::{add_text_hashes, erase_keys, parse_lines_lenient},
    paths::{Stamp, assert_no_symlinks, read_bytes, slow},
};

const BANK_FILES: [&str; 5] = ["world.jsonl", "experience.jsonl", "opinion.jsonl", "rule.jsonl", "reflection.jsonl"];

/// The entries of a folder that are not links, with their names, or none when it can't be listed.
fn entries(dir: &Path, folder: &Path) -> Vec<(String, PathBuf, fs::FileType)> {
    let Ok(safe) = assert_no_symlinks(dir, folder) else { return Vec::new() };
    let Ok(read) = fs::read_dir(&safe) else { return Vec::new() };
    read.flatten()
        .filter_map(|entry| {
            let kind = entry.file_type().ok()?;
            (!kind.is_symlink()).then(|| (entry.file_name().to_string_lossy().into_owned(), entry.path(), kind))
        })
        .collect()
}

/// The bot folders of `memory/`: names that are bot ids, not the owner's.
fn bot_folders(dir: &Path) -> Vec<(String, PathBuf)> {
    entries(dir, &dir.join("memory"))
        .into_iter()
        .filter(|(name, _, kind)| kind.is_dir() && name != OWNER_SCOPE && is_bot_id(name))
        .map(|(name, path, _)| (name, path))
        .collect()
}

fn goal_folders(dir: &Path) -> Vec<PathBuf> {
    entries(dir, &dir.join("goals")).into_iter().filter(|(_, _, kind)| kind.is_dir()).map(|(_, path, _)| path).collect()
}

/// Whose a store is.
#[derive(Clone, Debug, PartialEq)]
enum Whose {
    /// The owner's bank.
    Bank,
    /// The other stores of the owner.
    Owner,
    /// What a bot wrote down on a day.
    Daily(String),
    /// The other stores of a bot.
    Bot(String),
    /// The progress of a goal.
    Goal,
}

/// Every store of the host that holds entries: the JSONL files, and each bot's `alignment/state.json`.
fn stores(dir: &Path) -> Vec<(PathBuf, Whose)> {
    let mut found = Vec::new();
    let all_in = |found: &mut Vec<(PathBuf, Whose)>, folder: PathBuf, whose: Whose| {
        let files = entries(dir, &folder).into_iter().filter(|(name, _, kind)| kind.is_file() && name.ends_with(".jsonl"));
        found.extend(files.map(|(_, path, _)| (path, whose.clone())));
    };
    let one = |found: &mut Vec<(PathBuf, Whose)>, file: PathBuf, whose: Whose| {
        if let Ok(safe) = assert_no_symlinks(dir, &file) {
            found.push((safe, whose));
        }
    };
    let owner = dir.join("memory").join(OWNER_SCOPE);
    all_in(&mut found, owner.join("bank"), Whose::Bank);
    all_in(&mut found, owner.join("people"), Whose::Owner);
    all_in(&mut found, owner.join("groups"), Whose::Owner);
    one(&mut found, owner.join("goal-leads.jsonl"), Whose::Owner);
    for (id, bot) in bot_folders(dir) {
        all_in(&mut found, bot.join("daily"), Whose::Daily(id.clone()));
        for file in ["alignment/repairs.jsonl", "alignment/state.json", "traces.jsonl", "goal-leads.jsonl"] {
            one(&mut found, bot.join(file), Whose::Bot(id.clone()));
        }
    }
    for goal in goal_folders(dir) {
        one(&mut found, goal.join("progress.jsonl"), Whose::Goal);
    }
    found
}

/// What a validation needs of one store.
struct Store {
    stamp: Stamp,
    whose: Whose,
    /// The hashes of the texts that were erased from it.
    erased: HashSet<String>,
    /// The ids of its live entries.
    live: Vec<String>,
    /// Its entries, when they were asked for.
    entries: Vec<Value>,
}

impl Store {
    fn read(path: &Path, stamp: Stamp, whose: Whose, keys: &[String], keep: bool) -> Option<Self> {
        slow();
        let bytes = read_bytes(path, None)?;
        let rows = if path.extension().is_some_and(|kind| kind == "json") {
            serde_json::from_slice::<Value>(&bytes).ok()?.list("items").to_vec()
        } else {
            parse_lines_lenient(&String::from_utf8_lossy(&bytes))
        };
        let (mut erased, mut live) = (HashSet::new(), Vec::new());
        for row in &rows {
            if row.at("tombstone").text("reason") == Some("erased") {
                erased.extend(row.filled("textHash").map(str::to_owned));
                add_text_hashes(&mut erased, row.at("text"), keys);
            }
            if !bk_base::json::truthy(row.at("tombstone")) {
                live.extend(row.filled("id").map(str::to_owned));
            }
        }
        Some(Self { stamp, whose, erased, live, entries: if keep { rows } else { Vec::new() } })
    }
}

/// What the stores of the whole data folder say. They are many and can be large: read them while the state is free, and
/// [`Self::refresh`] them with the state, which reads again only the files that somebody wrote in between.
pub struct Stores {
    dir: PathBuf,
    host_key: String,
    /// Whether the entries of the owner's bank are kept, for [`Self::bank`].
    keep_bank: bool,
    /// The keys that erased text is hashed with.
    pub keys: Vec<String>,
    held: HashMap<PathBuf, Store>,
}

impl Stores {
    pub fn read(dir: &Path, host_key: &str, keep_bank: bool) -> Self {
        let mut stores = Self { dir: dir.to_owned(), host_key: host_key.to_owned(), keep_bank, keys: Vec::new(), held: HashMap::new() };
        stores.refresh();
        stores
    }

    /// Reads what isn't as it was: a file with another size, time or number, and all of them when the erase key changed.
    pub fn refresh(&mut self) {
        let keys = erase_keys(&self.dir, &self.host_key);
        let mut before = std::mem::take(&mut self.held);
        if keys != self.keys {
            before.clear();
            self.keys = keys;
        }
        for (path, whose) in stores(&self.dir) {
            // Before the file is read, so that a write in the middle of it shows the next time.
            let Some(stamp) = Stamp::of(&path) else { continue };
            let store = match before.remove(&path).filter(|store| store.stamp == stamp) {
                Some(store) => Some(store),
                None => {
                    let keep = self.keep_bank && whose == Whose::Bank;
                    Store::read(&path, stamp, whose, &self.keys, keep)
                }
            };
            if let Some(store) = store {
                self.held.insert(path, store);
            }
        }
    }

    /// The hashes of every text that was erased, anywhere (§4.5).
    pub fn erased(&self) -> HashSet<String> {
        self.held.values().flat_map(|store| store.erased.iter().cloned()).collect()
    }

    /// The ids of every live entry a derived source may name: the owner's, the goals', and those of this bot, or of the days of
    /// every bot when there is none.
    pub fn live_ids(&self, bot_id: Option<&str>) -> HashSet<String> {
        let bot_id = bot_id.filter(|id| is_bot_id(id));
        let named = |whose: &Whose| match (whose, bot_id) {
            (Whose::Bank | Whose::Owner | Whose::Goal, _) | (Whose::Daily(_), None) => true,
            (Whose::Daily(id) | Whose::Bot(id), Some(bot)) => id == bot,
            (Whose::Bot(_), None) => false,
        };
        self.held.values().filter(|store| named(&store.whose)).flat_map(|store| store.live.iter().cloned()).collect()
    }

    /// The owner's bank entries, for the demotion check of the curation pass.
    pub fn bank(&self) -> Vec<Value> {
        let file = |name: &str| self.held.iter().find(|(path, store)| store.whose == Whose::Bank && path.file_name().is_some_and(|file| file == name));
        BANK_FILES.iter().filter_map(|name| file(name)).flat_map(|(_, store)| store.entries.iter().cloned()).collect()
    }
}

/// Whether the curation pass may take a line out of MEMORY.md: only when a live bank entry says the same
/// and (the file is over 80% full, or the entry was superseded).
pub fn can_bank_curate_demote(line: &str, live_memory_length: usize, bank: &[Value], keys: &[String]) -> bool {
    let norm = normalize_continuity_text(line);
    if norm.is_empty() {
        return true;
    }
    let stripped = js::trim(strip_bullet(line));
    let norm_stripped = if stripped.is_empty() { norm.clone() } else { normalize_continuity_text(stripped) };
    let mut hashes = HashSet::new();
    for key in keys {
        hashes.insert(continuity_text_hash(line, key));
        if !stripped.is_empty() {
            hashes.insert(continuity_text_hash(stripped, key));
        }
    }
    let matching: Vec<&Value> = bank
        .iter()
        .filter(|entry| {
            if !bk_base::json::truthy(entry) || bk_base::json::truthy(entry.at("tombstone")) {
                return false;
            }
            if let Some(text) = entry.text("text") {
                let folded = normalize_continuity_text(text);
                if folded == norm || folded == norm_stripped {
                    return true;
                }
            }
            entry.filled("textHash").is_some_and(|hash| hashes.contains(hash))
        })
        .collect();
    if matching.is_empty() {
        return false;
    }
    let over = live_memory_length as f64 > MEMORY_MAX as f64 * 0.8;
    matching.iter().any(|entry| bk_base::json::truthy(entry.at("supersededBy")) || over)
}

/// `text.replace(/^[-*]\s+/, "")`.
pub fn strip_bullet(text: &str) -> &str {
    if let Some(rest) = text.strip_prefix(['-', '*'])
        && rest.chars().next().is_some_and(js::is_space)
    {
        return js::trim_start(rest);
    }
    text
}
