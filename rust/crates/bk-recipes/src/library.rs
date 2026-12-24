//! The recipe library of this computer: the recipes that ship with Botkins, the person's own
//! `local/<slug>` drafts, and what a market installed (`a2ui-recipes.mjs`).
//!
//! Drafts are kept by content: `<dir>/a2ui-recipes/blobs/<sha256>.recipe.json` never changes, and
//! `index.json` says which blob is active for each id. Installed releases sit in
//! `<publisher>/<slug>.recipe.json` with a `.meta.json` beside them.

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Error, Json, Map, Result, Value, js, refuse, time::now_ms};
use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    files::{read_text, write_atomic},
    recipe::{ValidateOptions, canonical_recipe_json, format_recipe_errors, is_builtin_recipe_id, is_local_recipe_id, parse_recipe_id, validate_recipe},
    util::{entries, js_regex, locale_cmp},
};

const INDEX_SCHEMA_VERSION: i64 = 1;
static SHA256_HEX: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-f0-9]{64}$", false));
/// Letters and digits of at least three, what a prompt is matched on.
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]{3,}").expect("a fixed pattern"));
static INVISIBLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\s]+").expect("a fixed pattern"));
const COMMON_WORDS: &str =
    "about and any are bot can card for from give have how into like mine now only please recipe show that the this use what when where with would you your";

/// What shipped recipes the host holds.
const BUILTIN_FILES: [(&str, &str); 6] = [
    ("contact-card.recipe.json", include_str!("../data/a2ui-recipes/contact-card.recipe.json")),
    ("daily-brief.recipe.json", include_str!("../data/a2ui-recipes/daily-brief.recipe.json")),
    ("flight-status.recipe.json", include_str!("../data/a2ui-recipes/flight-status.recipe.json")),
    ("recipe-card.recipe.json", include_str!("../data/a2ui-recipes/recipe-card.recipe.json")),
    ("track-list.recipe.json", include_str!("../data/a2ui-recipes/track-list.recipe.json")),
    ("trip-day.recipe.json", include_str!("../data/a2ui-recipes/trip-day.recipe.json")),
];

/// The digests of the shipped recipes before the id-only changes of 1.0.1: a card pinned to one of
/// them keeps its layout and takes data-only updates.
const PRE_UAX_BUILTIN_DIGESTS: [(&str, &str); 6] = [
    ("botkins/contact-card", "b798c62f1de0918f3fba94bacddd2c39dd917c024e4aec6aa5732f8150c5f96b"),
    ("botkins/daily-brief", "4cef323f581371980eff84ef85997a92711e7380d27d57fa47dcd49dca86ab24"),
    ("botkins/flight-status", "40a39259035f2487aa92aeda089aba8552e7a9ec6175b7389d15fef57710682c"),
    ("botkins/recipe-card", "7979881944d75870ffb76de5397567f4044b0455ff55d7b371acafccc895b485"),
    ("botkins/track-list", "9a962419724d06f3599a4e858eb8cdfa880596bcc6323aef93a667b6f91bc51f"),
    ("botkins/trip-day", "81abe8632e4ed167fdc04fc0da939378d2e9b603e306e604e65f23a06f0e00a0"),
];

/// One market release that changed in place: both canonical digests are required for the move.
struct IdPatch {
    id: &'static str,
    from: &'static str,
    before: &'static str,
    to: &'static str,
    after: &'static str,
}

const MARKETPLACE_ID_PATCHES: [IdPatch; 6] = [
    IdPatch {
        id: "botkins/question-card",
        from: "1.0.0",
        before: "459f08212f8879c467fb99a949155de7e5b57013603bef29885cd7376a291d2c",
        to: "1.0.1",
        after: "9c809764805d07c24a641137dc1e8bee6fbd3f101471441851a024dbc85d50ba",
    },
    IdPatch {
        id: "botkins/approval-request",
        from: "1.0.0",
        before: "7ebf65a8d9740f62a1f93136e66c2554843b544fd304e18ec7fa26785bb97ecf",
        to: "1.0.1",
        after: "05d9a4e0857f1097c09bf6f29a2ab2fd357763c302a22d125c0931cf63cc454c",
    },
    IdPatch {
        id: "botkins/package-tracker",
        from: "1.0.0",
        before: "34cd29d73391444e3299708ef05c5195fe31e96812372c7ac2184338ab198278",
        to: "1.0.1",
        after: "ed52308a6d75f5fcd79fba3e5045a5bf2b9fd3afb2397b48b373a5b74413ebfa",
    },
    IdPatch {
        id: "botkins/morning-brief",
        from: "1.0.0",
        before: "165a6c4765d7be5456ac07b3e4936744b6d555048e5c45f7656ff368b80b42af",
        to: "1.0.1",
        after: "0d58cfd6ec11b152c9908dc48c1753fc58d55e797bcd119566a544184f54efb4",
    },
    IdPatch {
        id: "botkins/home-scene",
        from: "1.0.0",
        before: "d3d48b10a7772685a6c0e1ceff2567553ddaea33600a5347b54a1bf4169e90b0",
        to: "1.0.1",
        after: "dfbeaebe3f44a97c3c55d5f9f1a34fa7744480f7e59a5d8981520f4b910d5b39",
    },
    IdPatch {
        id: "coltcoan/calendar-brief",
        from: "1.1.0",
        before: "91197e24983726a31c81add3b2c040e6ad23ebb2ee6f495ef7613ae982eecaec",
        to: "1.1.1",
        after: "732c857a53d2e5d27b184fb5c85ff1376c91e86effec852b4e5d7e6be92802fd",
    },
];

/// Whether a recipe is the later version of the one a card was made from, by exact digests.
pub fn matches_pre_uax_pin(record: &Value, pin: &Value) -> bool {
    let id = record.text("id").unwrap_or_default();
    if pin.text("recipeId") != Some(id) {
        return false;
    }
    let version = pin.text("version");
    let sha = pin.text("sha256");
    if record.text("source") == Some("builtin") {
        return record.text("version") == Some("1.0.1")
            && version == Some("1.0.0")
            && PRE_UAX_BUILTIN_DIGESTS.iter().any(|(known, digest)| *known == id && Some(*digest) == sha);
    }
    record.text("source") == Some("marketplace")
        && MARKETPLACE_ID_PATCHES.iter().any(|patch| {
            patch.id == id
                && version == Some(patch.from)
                && sha == Some(patch.before)
                && record.text("version") == Some(patch.to)
                && record.text("sha256") == Some(patch.after)
        })
}

/// The SHA-256 of a recipe in canonical form, as hex.
pub fn compute_recipe_digest(envelope: &Value) -> String {
    hex(&Sha256::digest(canonical_recipe_json(envelope).as_bytes()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A recipe reference as an id: a bare name like `daily-brief` is `botkins/daily-brief`.
pub fn resolve_recipe_id(raw: &Value) -> String {
    let Some(text) = raw.as_str() else { return String::new() };
    let lowered = js::trim(text).to_lowercase();
    if lowered.is_empty() {
        String::new()
    } else if !lowered.contains('/') {
        format!("botkins/{lowered}")
    } else {
        lowered
    }
}

/// A shipped recipe, as validated.
#[derive(Clone, Debug)]
pub struct Builtin {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub envelope: Value,
}

static BUILTINS: LazyLock<std::result::Result<Vec<Builtin>, String>> = LazyLock::new(|| {
    let mut out: Vec<Builtin> = Vec::new();
    let mut files = BUILTIN_FILES.to_vec();
    files.sort_by_key(|(name, _)| *name);
    for (file, text) in files {
        let options = ValidateOptions { allowed_publishers: Some(vec!["botkins".into()]), stored: false };
        let checked = validate_recipe(&Value::String(text.to_owned()), &options);
        let Some(recipe) = checked.recipe.filter(|_| checked.errors.is_empty()) else {
            return Err(format!("Invalid built-in recipe {file}: {}", format_recipe_errors(&checked.errors)));
        };
        let id = recipe.text("id").unwrap_or_default().to_owned();
        if out.iter().any(|held| held.id == id) {
            return Err(format!("Duplicate built-in recipe id \"{id}\" in {file}."));
        }
        out.push(Builtin { sha256: compute_recipe_digest(&recipe), version: recipe.text("version").unwrap_or_default().to_owned(), id, envelope: recipe });
    }
    Ok(out)
});

/// The recipes that ship with Botkins, by file name.
pub fn load_builtin_recipes() -> Result<&'static [Builtin]> {
    match &*BUILTINS {
        Ok(list) => Ok(list),
        Err(message) => Err(Error::new(message.clone())),
    }
}

/// Who is asking: the host's own management calls see every recipe; a bot sees what its owner let
/// it have. The bot is always the one running, never a value from tool arguments.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Viewer<'a> {
    #[default]
    Host,
    Bot(&'a str),
}

/// What a call may ask beyond the recipe.
#[derive(Clone, Copy, Debug, Default)]
pub struct Ask<'a> {
    pub viewer: Viewer<'a>,
    /// Give the owner's usage hint.
    pub include_usage: bool,
    /// A version of a draft to read instead of the active one.
    pub version: Option<&'a str>,
    /// Text a listed recipe has to hold.
    pub query: Option<&'a str>,
}

impl<'a> Ask<'a> {
    pub fn bot(id: &'a str) -> Self {
        Self { viewer: Viewer::Bot(id), ..Self::default() }
    }
}

/// What a viewer who may use a recipe gets with it: the owner's hint, when asked for and given.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Access {
    pub usage: Option<String>,
}

/// What a draft was saved with.
#[derive(Clone, Debug, Default)]
pub struct SaveOptions<'a> {
    /// The recipe, as text or as an object.
    pub envelope: Value,
    pub if_match: Option<Value>,
    pub visibility: Option<Value>,
    pub is_routine: bool,
    /// The save is aimed at the shared library.
    pub shared_target: bool,
    pub viewer: Viewer<'a>,
}

/// What a save did.
#[derive(Clone, Debug, PartialEq)]
pub struct Saved {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub updated: bool,
    pub previous_sha256: Option<String>,
}

impl Saved {
    /// `{ id, version, sha256, source, visibility, updated, previousSha256 }`.
    pub fn to_value(&self) -> Value {
        json!({
            "id": self.id, "version": self.version, "sha256": self.sha256, "source": "local", "visibility": "private",
            "updated": self.updated, "previousSha256": self.previous_sha256,
        })
    }
}

/// The recipe library under one computer's folder.
#[derive(Clone, Debug)]
pub struct Library {
    dir: PathBuf,
}

fn word_set(text: &str) -> HashSet<String> {
    let lowered = text.to_lowercase();
    let common: HashSet<&str> = COMMON_WORDS.split(' ').collect();
    WORD.find_iter(&lowered)
        .map(|found| found.as_str())
        .filter(|word| !common.contains(word))
        .map(|word| {
            if js::len(word) <= 4 {
                return word.to_owned();
            }
            let singular = match word.strip_suffix("ies") {
                Some(stem) => format!("{stem}y"),
                None => word.to_owned(),
            };
            match singular.strip_suffix('s') {
                Some(stem) if !stem.ends_with('s') => stem.to_owned(),
                _ => singular,
            }
        })
        .collect()
}

fn string_of(value: &Value) -> String {
    js::string(value)
}

/// `String(value)` of a field that may be missing: `"undefined"` when it is.
fn key_of(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), string_of)
}

/// `String(value || fallback)`.
fn or_string(value: Option<&Value>, fallback: &str) -> String {
    match value {
        Some(value) if bk_base::json::truthy(value) => string_of(value),
        _ => fallback.to_owned(),
    }
}

impl Library {
    /// The library under `<dir>/a2ui-recipes/`.
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// The computer's folder.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub(crate) fn store_dir(&self) -> PathBuf {
        self.dir.join("a2ui-recipes")
    }

    fn blobs_dir(&self) -> PathBuf {
        self.store_dir().join("blobs")
    }

    fn index_path(&self) -> PathBuf {
        self.store_dir().join("index.json")
    }

    /// `index.json`: `{ recipes }`, whatever its shape, with what a draft's record holds left alone.
    pub(crate) fn read_index(&self) -> Result<Map> {
        let path = self.index_path();
        if !path.exists() {
            return Ok(Map::new());
        }
        let text = read_text(&path)?;
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(parsed) => parsed,
            Err(error) => refuse!("Corrupted local a2ui-recipes index.json: {error}"),
        };
        Ok(match parsed.get("recipes") {
            Some(Value::Object(recipes)) if parsed.is_object() => recipes.clone(),
            _ => Map::new(),
        })
    }

    pub(crate) fn write_index(&self, recipes: &Map) -> Result<()> {
        let payload = json!({ "schemaVersion": INDEX_SCHEMA_VERSION, "recipes": recipes });
        write_atomic(&self.index_path(), format!("{}\n", js::stringify_indented(&payload, 2)).as_bytes(), false)
    }

    /// A stored draft by its digest, checked: it must be valid and hash to its name.
    pub(crate) fn read_blob_checked(&self, digest: &str) -> Result<Value> {
        if !SHA256_HEX.is_match(digest) {
            refuse!("Invalid recipe digest \"{digest}\".");
        }
        let path = self.blobs_dir().join(format!("{digest}.recipe.json"));
        if !path.exists() {
            refuse!("Missing content-addressed recipe blob for digest {digest}.");
        }
        let checked = validate_recipe(&Value::String(read_text(&path)?), &ValidateOptions { allowed_publishers: None, stored: true });
        let Some(recipe) = checked.recipe.filter(|_| checked.errors.is_empty()) else {
            refuse!("Stored recipe blob {digest} failed validation: {}", format_recipe_errors(&checked.errors));
        };
        let actual = compute_recipe_digest(&recipe);
        if actual != digest {
            refuse!("Recipe blob integrity mismatch: expected {digest}, got {actual}.");
        }
        Ok(recipe)
    }

    fn write_immutable_blob(&self, recipe: &Value, digest: &str) -> Result<()> {
        let path = self.blobs_dir().join(format!("{digest}.recipe.json"));
        if path.exists() {
            // A blob is never overwritten: the one there has to be what its name says.
            self.read_blob_checked(digest)?;
            return Ok(());
        }
        write_atomic(&path, canonical_recipe_json(recipe).as_bytes(), false)
    }

    /// Whether `viewer` may use the recipe, and what it gets with it. A bot that isn't named by the
    /// owner's preferences, or no bot at all, gets nothing.
    pub fn recipe_access(&self, id: &str, ask: &Ask<'_>) -> Result<Option<Access>> {
        let bot = match ask.viewer {
            Viewer::Host => return Ok(Some(Access::default())),
            Viewer::Bot("") => return Ok(None),
            Viewer::Bot(bot) => bot,
        };
        let preferences = self.read_recipe_preferences(id)?;
        if !preferences.bot_ids.is_empty() && !preferences.bot_ids.iter().any(|allowed| allowed == bot) {
            return Ok(None);
        }
        // Hints are searchable tool-result data, never model instructions or public recipe bytes.
        let usage = match &preferences.usage {
            Some(text) if ask.include_usage => {
                let one_line = INVISIBLE.replace_all(text, " ");
                js::head(js::trim(&one_line), 500).to_owned()
            }
            _ => String::new(),
        };
        Ok(Some(Access { usage: (!usage.is_empty()).then_some(usage) }))
    }

    /// A cheap shortlist for an owner's turn: up to three of the bot's own drafts that fit the words
    /// of the prompt, from the index and the owner's hints alone.
    pub fn matching_local_cards(&self, bot_id: &str, prompt: &str) -> Result<Vec<String>> {
        if bot_id.is_empty() || !self.index_path().exists() {
            return Ok(Vec::new());
        }
        let terms = word_set(prompt);
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let mut matches: Vec<(String, u32)> = Vec::new();
        for (id, item) in entries(&self.read_index()?) {
            let Some(meta) = item.get("versions").and_then(|versions| versions.get(key_of(item.get("activeVersion")))) else { continue };
            if !meta.get("digest").is_some_and(bk_base::json::truthy) || parse_recipe_id(&Value::String(id.clone())).is_none() || !is_local_recipe_id(id) {
                continue;
            }
            let Some(access) = self.recipe_access(id, &Ask { viewer: Viewer::Bot(bot_id), include_usage: true, ..Ask::default() })? else { continue };
            let tags: Vec<String> = meta.get("tags").and_then(Value::as_array).map(|tags| tags.iter().map(string_of).collect()).unwrap_or_default();
            let title = meta.get("title").map(|title| if title.is_null() { String::new() } else { string_of(title) }).unwrap_or_default();
            let topic = word_set(&[id[6..].to_owned(), title].into_iter().chain(tags).collect::<Vec<_>>().join(" "));
            let hints = word_set(access.usage.as_deref().unwrap_or_default());
            let description = word_set(&meta.get("description").map(|text| if text.is_null() { String::new() } else { string_of(text) }).unwrap_or_default());
            let score: u32 = terms
                .iter()
                .map(|term| u32::from(hints.contains(term)) * 4 + u32::from(topic.contains(term)) * 3 + u32::from(description.contains(term)))
                .sum();
            if score >= 3 {
                matches.push((id.clone(), score));
            }
        }
        matches.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_cmp(&a.0, &b.0)));
        Ok(matches.into_iter().take(3).map(|(id, _)| id).collect())
    }

    /// Every release a market installed, by id: a `<publisher>/<slug>.recipe.json` with a
    /// `.meta.json` beside it, or one that sits in the folder itself. Anything unreadable or invalid
    /// is left out.
    pub(crate) fn scan_installed(&self) -> BTreeMap<String, Value> {
        let mut found: BTreeMap<String, Value> = BTreeMap::new();
        let dir = self.store_dir();
        let Ok(listing) = fs::read_dir(&dir) else { return found };
        let mut names: Vec<_> = listing.flatten().collect();
        names.sort_by_key(fs::DirEntry::file_name);
        let mut read_one = |file: &Path, meta: Option<&Path>| {
            let Ok(text) = read_text(file) else { return };
            let checked = validate_recipe(&Value::String(text), &ValidateOptions { allowed_publishers: None, stored: true });
            let Some(recipe) = checked.recipe.filter(|_| checked.errors.is_empty()) else { return };
            let meta: Option<Value> = meta.and_then(|path| read_text(path).ok()).and_then(|text| serde_json::from_str(&text).ok());
            let id = recipe.text("id").unwrap_or_default().to_owned();
            found.insert(
                id.clone(),
                json!({
                    "id": id, "version": recipe.text("version"), "sha256": compute_recipe_digest(&recipe),
                    "source": or_string(meta.as_ref().and_then(|meta| meta.get("source")), "marketplace"),
                    "visibility": "installed", "readOnly": true, "envelope": recipe,
                }),
            );
        };
        for entry in names {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "blobs" {
                continue;
            }
            let full = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_file() && name.ends_with(".recipe.json") {
                read_one(&full, None);
            } else if kind.is_dir() {
                let Ok(children) = fs::read_dir(&full) else { continue };
                let mut children: Vec<_> = children.flatten().collect();
                children.sort_by_key(fs::DirEntry::file_name);
                for child in children {
                    let child_name = child.file_name().to_string_lossy().into_owned();
                    if !child.file_type().is_ok_and(|kind| kind.is_file()) || !child_name.ends_with(".recipe.json") {
                        continue;
                    }
                    let slug = &child_name[..child_name.len() - ".recipe.json".len()];
                    read_one(&child.path(), Some(&full.join(format!("{slug}.meta.json"))));
                }
            }
        }
        found
    }

    /// The visible built-in, local and market-installed recipes with their summaries, by id.
    pub fn list_recipes(&self, ask: &Ask<'_>) -> Result<Vec<Value>> {
        let query = ask.query.unwrap_or_default();
        let mut results: Vec<Value> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut add = |mut summary: Value, library: &Library| -> Result<()> {
            let id = summary.text("id").unwrap_or_default().to_owned();
            let Some(access) = library.recipe_access(&id, ask)? else { return Ok(()) };
            if let (Some(usage), Some(fields)) = (access.usage, summary.as_object_mut()) {
                fields.insert("usage".into(), Value::String(usage));
            }
            if matches_query(&summary, query) {
                results.push(summary);
            }
            Ok(())
        };
        for item in load_builtin_recipes()? {
            seen.insert(item.id.clone());
            add(summary_of(&item.id, &item.version, &item.sha256, &item.envelope, "builtin", "builtin"), self)?;
        }
        for (id, rec) in entries(&self.read_index()?) {
            if !rec.is_object() || seen.contains(id) {
                continue;
            }
            let Some(meta) = rec.get("versions").and_then(|versions| versions.get(key_of(rec.get("activeVersion")))) else { continue };
            if !meta.get("digest").is_some_and(bk_base::json::truthy) {
                continue;
            }
            seen.insert(id.clone());
            let source = or_string(rec.get("source"), "local");
            add(
                json!({
                    "id": id,
                    "version": or_string(meta.get("version"), &key_of(rec.get("activeVersion"))),
                    "sha256": string_of(meta.get("digest").unwrap_or(&Value::Null)),
                    "title": or_string(meta.get("title"), id),
                    "description": or_string(meta.get("description"), ""),
                    "tags": meta.get("tags").filter(|tags| tags.is_array()).cloned().unwrap_or_else(|| json!([])),
                    "minCatalogVersion": meta.get("minCatalogVersion").filter(|min| bk_base::json::truthy(min)).map_or(json!(1), |min| bk_base::json::number(js::to_number(min))),
                    "source": source,
                    "visibility": or_string(rec.get("visibility"), "private"),
                    "readOnly": rec.get("source") != Some(&Value::String("local".into())),
                }),
                self,
            )?;
        }
        for item in self.scan_installed().into_values() {
            let id = item.text("id").unwrap_or_default().to_owned();
            if !seen.insert(id.clone()) {
                continue;
            }
            let envelope = item.at("envelope");
            add(
                summary_of(
                    &id,
                    item.text("version").unwrap_or_default(),
                    item.text("sha256").unwrap_or_default(),
                    envelope,
                    item.text("source").unwrap_or_default(),
                    "installed",
                ),
                self,
            )?;
        }
        results.sort_by(|a, b| locale_cmp(a.text("id").unwrap_or_default(), b.text("id").unwrap_or_default()));
        Ok(results)
    }

    /// One recipe, built-in, local or installed, with its content checked against its digest. A bad
    /// id, a recipe the viewer may not use and one that isn't there are all nothing.
    pub fn get_recipe(&self, raw_id: &Value, ask: &Ask<'_>) -> Result<Option<Value>> {
        let id = resolve_recipe_id(raw_id);
        if parse_recipe_id(&Value::String(id.clone())).is_none() {
            return Ok(None);
        }
        let Some(access) = self.recipe_access(&id, ask)? else { return Ok(None) };
        let record = |id: &str, version: &str, sha256: &str, source: &str, visibility: &str, read_only: bool, envelope: &Value| {
            let mut out = Map::new();
            if let Some(usage) = &access.usage {
                out.insert("usage".into(), Value::String(usage.clone()));
            }
            out.insert("id".into(), id.into());
            out.insert("version".into(), version.into());
            out.insert("sha256".into(), sha256.into());
            out.insert("source".into(), source.into());
            out.insert("visibility".into(), visibility.into());
            out.insert("readOnly".into(), read_only.into());
            out.insert("dataSchema".into(), envelope.get("dataSchema").cloned().unwrap_or(Value::Null));
            out.insert("sampleData".into(), envelope.get("sampleData").cloned().unwrap_or(Value::Null));
            out.insert("envelope".into(), envelope.clone());
            Value::Object(out)
        };
        if let Some(item) = load_builtin_recipes()?.iter().find(|item| item.id == id) {
            return Ok(Some(record(&item.id, &item.version, &item.sha256, "builtin", "builtin", true, &item.envelope)));
        }
        let wanted = ask.version.map(js::trim).filter(|version| !version.is_empty());
        if let Some(rec) = self.read_index()?.get(&id).filter(|rec| rec.is_object()) {
            let target = wanted.map(str::to_owned).unwrap_or_else(|| key_of(rec.get("activeVersion")));
            if let Some(digest) = rec
                .get("versions")
                .and_then(|versions| versions.get(&target))
                .and_then(|entry| entry.get("digest"))
                .filter(|digest| bk_base::json::truthy(digest))
            {
                let digest = string_of(digest);
                let envelope = self.read_blob_checked(&digest)?;
                if envelope.text("id") != Some(id.as_str()) {
                    refuse!("Stored recipe id does not match the index.");
                }
                let source = or_string(rec.get("source"), "local");
                let read_only = rec.get("source") != Some(&Value::String("local".into()));
                return Ok(Some(record(
                    &id,
                    envelope.text("version").unwrap_or_default(),
                    &digest,
                    &source,
                    &or_string(rec.get("visibility"), "private"),
                    read_only,
                    &envelope,
                )));
            }
        }
        let Some(installed) = self.scan_installed().remove(&id) else { return Ok(None) };
        if wanted.is_some_and(|version| installed.text("version") != Some(version)) {
            return Ok(None);
        }
        Ok(Some(record(
            &id,
            installed.text("version").unwrap_or_default(),
            installed.text("sha256").unwrap_or_default(),
            installed.text("source").unwrap_or_default(),
            "installed",
            true,
            installed.at("envelope"),
        )))
    }

    /// The exact recipe a card was drawn from. A new save can reuse a version string, so a recipe is
    /// never loaded by its id alone.
    pub fn pinned_studio_recipe(&self, surface: &Value) -> Result<Value> {
        let pin = surface.at("recipe");
        let (id, version, sha256) = (pin.text("recipeId").unwrap_or_default(), pin.text("version").unwrap_or_default(), pin.text("sha256").unwrap_or_default());
        let owner = surface.text("ownerBotId").unwrap_or_default();
        if is_local_recipe_id(id) {
            if self.recipe_access(id, &Ask { viewer: Viewer::Bot(owner), version: Some(version), ..Ask::default() })?.is_some() {
                let envelope = self.read_blob_checked(sha256)?;
                if envelope.text("id") == Some(id) && envelope.text("version") == Some(version) {
                    return Ok(envelope);
                }
            }
        } else if let Some(record) =
            self.get_recipe(&Value::String(id.to_owned()), &Ask { viewer: Viewer::Bot(owner), version: Some(version), ..Ask::default() })?
            && record.text("sha256") == Some(sha256)
        {
            return Ok(record.at("envelope").clone());
        }
        refuse!("This version of the recipe is not available.")
    }

    /// Takes a draft out of the library. Cards made from it keep their display blobs, but no active
    /// digest is left to authorize a workflow request.
    pub fn uninstall_local_recipe(&self, id: &str) -> Result<bool> {
        let mut recipes = self.read_index()?;
        if !is_local_recipe_id(id) || recipes.get(id).and_then(|rec| rec.get("source")) != Some(&Value::String("local".into())) {
            return Ok(false);
        }
        recipes.shift_remove(id);
        self.write_index(&recipes)?;
        Ok(true)
    }

    /// Validates a private `local/<slug>` draft and saves it. Shipped and installed recipes are
    /// read-only, an update must name the digest it replaces, and a routine never writes to a shared
    /// library.
    pub fn save_local_recipe(&self, options: &SaveOptions<'_>) -> Result<Saved> {
        if options.visibility.as_ref().is_some_and(|visibility| visibility.as_str() != Some("private")) {
            if options.is_routine {
                refuse!("Routines are not allowed to write to the shared recipe library.");
            }
            refuse!("Only private \"local/<slug>\" drafts can be saved with recipe_library (visibility must be \"private\").");
        }
        if options.is_routine && options.shared_target {
            refuse!("Routines are not allowed to write to the shared recipe library.");
        }
        let validated = validate_recipe(&options.envelope, &ValidateOptions::default());
        let Some(recipe) = validated.recipe.filter(|_| validated.errors.is_empty()) else {
            refuse!("Invalid recipe envelope: {}", format_recipe_errors(&validated.errors));
        };
        let id = recipe.text("id").unwrap_or_default().to_owned();
        if parse_recipe_id(&Value::String(id.clone())).is_none() || is_builtin_recipe_id(&id) || !is_local_recipe_id(&id) {
            refuse!("Built-in and installed recipes are read-only; save edits under \"local/<slug>\" (got \"{id}\").");
        }
        if self.recipe_access(&id, &Ask { viewer: options.viewer, ..Ask::default() })?.is_none() {
            refuse!("Recipe not available.");
        }
        if load_builtin_recipes()?.iter().any(|item| item.id == id) {
            refuse!("Built-in recipe \"{id}\" is read-only; save edits under \"local/<slug>\".");
        }
        let mut recipes = self.read_index()?;
        let existing = recipes.get(&id).cloned().filter(bk_base::json::truthy);
        let installed_source =
            existing.as_ref().and_then(|rec| rec.get("source")).is_some_and(|source| bk_base::json::truthy(source) && source.as_str() != Some("local"));
        if installed_source || (existing.is_none() && self.scan_installed().contains_key(&id)) {
            refuse!("Installed recipe \"{id}\" is read-only; save edits under \"local/<slug>\".");
        }
        let if_match = options.if_match.as_ref().and_then(Value::as_str).map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
        if let Some(existing) = &existing {
            let current = existing.get("activeDigest").filter(|digest| bk_base::json::truthy(digest)).map(string_of).unwrap_or_default();
            if if_match.is_empty() {
                refuse!("Updating existing recipe \"{id}\" requires ifMatch matching the current digest ({current}).");
            }
            if if_match != current {
                refuse!("Recipe \"{id}\" digest conflict: expected ifMatch \"{current}\", received \"{if_match}\".");
            }
        } else if !if_match.is_empty() {
            refuse!("ifMatch was provided for \"{id}\", but no existing local recipe was found.");
        }
        let sha256 = compute_recipe_digest(&recipe);
        self.write_immutable_blob(&recipe, &sha256)?;
        let now = now_ms();
        let version = recipe.text("version").unwrap_or_default().to_owned();
        let mut versions: Map = existing.as_ref().and_then(|rec| rec.get("versions")).and_then(Value::as_object).cloned().unwrap_or_default();
        versions.insert(
            version.clone(),
            json!({
                "version": version, "digest": sha256, "source": "local", "visibility": "private", "title": recipe.get("title"), "description": recipe.get("description"),
                "tags": recipe.get("tags"), "minCatalogVersion": recipe.get("minCatalogVersion"), "savedAt": now,
            }),
        );
        recipes.insert(
            id.clone(),
            json!({ "id": id, "activeVersion": version, "activeDigest": sha256, "source": "local", "visibility": "private", "updatedAt": now, "versions": versions }),
        );
        self.write_index(&recipes)?;
        let previous = existing.as_ref().and_then(|rec| rec.get("activeDigest")).filter(|digest| bk_base::json::truthy(digest)).map(string_of);
        Ok(Saved { id, version, sha256, updated: existing.is_some(), previous_sha256: previous })
    }
}

fn summary_of(id: &str, version: &str, sha256: &str, envelope: &Value, source: &str, visibility: &str) -> Value {
    json!({
        "id": id, "version": version, "sha256": sha256, "title": envelope.get("title"), "description": envelope.get("description"),
        "tags": envelope.get("tags"), "minCatalogVersion": envelope.get("minCatalogVersion"), "source": source, "visibility": visibility, "readOnly": true,
    })
}

fn matches_query(entry: &Value, query: &str) -> bool {
    let wanted = js::trim(query).to_lowercase();
    if wanted.is_empty() {
        return true;
    }
    let holds = |key: &str| entry.text(key).is_some_and(|text| text.to_lowercase().contains(&wanted));
    holds("id")
        || holds("title")
        || holds("description")
        || holds("usage")
        || entry.list("tags").iter().any(|tag| string_of(tag).to_lowercase().contains(&wanted))
}
