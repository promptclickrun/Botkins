//! Marketplace format version 2 ("marketplace-v2-v1"): the listings of skills, packs, templates, personalities and hooks that the
//! marketplaces offer, their reviews, and installing a reviewed one. Follows the class `MarketV2` of `desktop/desktop/catalog-v2.mjs`;
//! the pure parts of that file (what an entry must look like, `name@range`) are `bk_plugins::catalog_v2`.
//!
//! Everything is read at one commit of the catalog: the listing, each skill folder (every file pinned by its Git blob id) and each
//! template file. An install names that commit, and is refused when the catalog has moved on since the review. Installing never runs
//! anything, and nothing changes until a review's token comes back with the person's yes.

use std::{cmp::Ordering, path::Path, sync::Arc};

use base64::Engine as _;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, refuse};
use bk_core::BoxFuture;
use bk_plugins::{
    catalog_v2::{SEMVER, compare_versions, resolve_requires},
    hooks::{hook_limits, normalize_hook},
    install_bots::install_bots,
    plugin_catalog::{PluginCatalog, Record, agent_category_name},
    plugin_sources::Origin,
    plugins::Plugins,
    skill_format::slug,
    skills_catalog::SkillsCatalog,
    template_bundle::stored_bundle,
};
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;

/// The capability of the calls of this marketplace format.
pub const MARKETPLACE_V2: &str = "marketplace-v2-v1";
const MAX_IMAGE: u64 = 1024 * 1024;
const MAX_PLUGIN_BYTES: u64 = 8 * 1024 * 1024;
const MAX_HOOK_FILE: u64 = 64 * 1024;
const REVIEW_TTL: i64 = 10 * 60_000;
const MAX_REVIEWS: usize = 32;
const REOPEN: &str = "Open the review again before installing.";
const CHANGED: &str = "The catalog changed after this review. Open it again.";

static SHA256: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("a fixed pattern"));
static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]").expect("a fixed pattern"));
static FRONT_MATTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(---|\+\+\+)[ \t]*\r?(\n|$)").expect("a fixed pattern"));

// ── What this computer can give a skill ──────────────────────────────────────────────────────

/// The capabilities this computer gives a bot now: a shell, the node and python commands, a paired browser, the network.
pub fn tools_here(path: &str, browser: bool) -> Value {
    let on_path = |names: &[&str]| -> bool {
        std::env::split_paths(path).filter(|dir| !dir.as_os_str().is_empty()).any(|dir| {
            names.iter().any(|name| ["", ".exe", ".cmd"].iter().any(|ext| std::fs::metadata(dir.join(format!("{name}{ext}"))).is_ok_and(|meta| meta.is_file())))
        })
    };
    json!({ "shell": true, "node": on_path(&["node"]), "python": on_path(&["python3", "python"]), "browser": browser, "network": true })
}

fn tool_words(tool: &str) -> &'static str {
    match tool {
        "shell" => "a shell",
        "node" => "the node command",
        "python" => "python",
        "browser" => "a paired browser",
        "network" => "the network",
        _ => "undefined",
    }
}

/// The sentences for a skill's needed capabilities that this computer can't give a bot now.
pub fn tool_warnings(requires: &Value, here: &Value) -> Vec<String> {
    requires
        .list("tools")
        .iter()
        .filter(|tool| !truthy(here.at(tool.as_str().unwrap_or("undefined"))))
        .map(|tool| format!("This skill needs {}, which bots on this computer can't use now.", tool_words(tool.as_str().unwrap_or_default())))
        .collect()
}

fn by_units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// What changed between two pinned folders (`{ path: blob }`): `{ added, changed, removed }`, each sorted.
pub fn file_diff(before: &Map, after: &Map) -> Value {
    let mut added = Vec::new();
    let mut changed = Vec::new();
    for (path, sha) in after {
        match before.get(path) {
            None => added.push(path.clone()),
            Some(kept) if kept != sha => changed.push(path.clone()),
            Some(_) => {}
        }
    }
    let mut removed: Vec<String> = before.keys().filter(|path| !after.contains_key(*path)).cloned().collect();
    added.sort_by(|a, b| by_units(a, b));
    changed.sort_by(|a, b| by_units(a, b));
    removed.sort_by(|a, b| by_units(a, b));
    json!({ "added": added, "changed": changed, "removed": removed })
}

fn listing_id(name: &str, market: &str) -> String {
    format!("{name}@{market}")
}

fn split_id(id: &Value, what: &str) -> Result<(String, String)> {
    let Some(id) = id.as_str().filter(|id| js::len(id) <= 300) else { refuse!("Choose a {what} from the marketplace.") };
    match id.rfind('@') {
        Some(at) if at > 0 => Ok((id[..at].to_owned(), id[at + 1..].to_owned())),
        _ => refuse!("Choose a {what} from the marketplace."),
    }
}

fn installed_revision(row: &Value) -> String {
    match row.at("revision") {
        Value::Null => row
            .text("folder")
            .filter(|folder| !folder.is_empty())
            .map(|folder| Path::new(folder.trim_end_matches('/')).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default())
            .unwrap_or_default(),
        other => js::string(other),
    }
}

fn revision_mismatch(row: &Value, id: &str, installed: &str, reviewed: &str) -> Error {
    let name = if row.at("preview").at("name").is_null() { id.to_owned() } else { js::string(row.at("preview").at("name")) };
    Error::new(format!(
        "Plugin \"{name}\" ({id}) is already installed at revision {}, not the reviewed revision {}. Update or review it in Marketplace › Plugins first, then try again.",
        js::head(installed, 12),
        js::head(reviewed, 12)
    ))
}

fn without(value: &Value, key: &str) -> Value {
    let mut out = value.clone();
    out.drop_field(key);
    out
}

// ── What the marketplace needs of the rest of the host ───────────────────────────────────────

/// The parts of the host the marketplace works with: the catalogs and installed plugins, the bots, the shared skills and the hooks.
pub trait MarketHost: Send + Sync {
    fn catalog(&self) -> &PluginCatalog;
    fn skills(&self) -> &SkillsCatalog;
    fn plugins(&self) -> &Plugins;
    /// The bots as the state keeps them (`{ id, name, catalogSkills? … }`).
    fn bots(&self) -> Vec<Value>;
    /// What a marketplace listing installed under a shared skill's name (`skillState.listings[name]`).
    fn shared_listing(&self, name: &str) -> Option<Value>;
    /// The shared skills, each `{ name, origin, … }`.
    fn shared_skills(&self) -> Vec<Value>;
    fn remove_shared_skill(&self, name: &str) -> Result<()>;
    fn remove_bot_catalog_skill(&self, bot: &str, name: &str) -> Result<()>;
    /// The hooks on this computer, as saved.
    fn hooks(&self) -> Vec<Value>;
    fn create_hook(&self, input: &Value, source: &Value) -> Result<Value>;
    /// Changes a hook, and says where it came from now (`source`).
    fn update_hook(&self, id: &str, patch: &Value, source: &Value) -> Result<Value>;
    /// Makes a bot from a template's fields; `active_routines` are the routines that start on.
    fn add_bot(&self, data: &Value, person: &str, active_routines: &[String]) -> Result<String>;
    fn delete_bot(&self, id: &str) -> BoxFuture<Result<()>>;
    /// Whether a browser is paired.
    fn browser_paired(&self) -> bool;
    /// A bot's profile file (empty when it has none).
    fn read_profile(&self, bot: &str, file: &str) -> Result<String>;
    /// Checks that an installed plugin is the reviewed bytes still.
    fn assert_intact(&self, row: &Value) -> Result<()> {
        self.plugins().assert_intact(row)
    }
}

struct Review {
    value: Value,
    expires: i64,
}

enum Undo {
    Uninstall(String),
    Restore { id: String, previous: Value, next: Value, revision: String },
}

/// Plugins given to bots, with what undoes it.
struct Applied {
    plugins: Vec<String>,
    undo: Vec<Undo>,
}

enum Step {
    Install,
    Noop,
    Widen { previous: Value, next: Value },
}

/// How a skill that was installed for a pack is taken away again.
struct SkillUndo {
    name: String,
    installed: String,
    existed: bool,
    fresh_bots: Vec<String>,
    all: bool,
}

/// The version 2 listings of every marketplace, with their reviews and installs.
pub struct MarketV2 {
    host: Arc<dyn MarketHost>,
    reviews: Mutex<Vec<(String, Review)>>,
    tools: Arc<dyn Fn() -> Value + Send + Sync>,
}

impl MarketV2 {
    pub fn new(host: Arc<dyn MarketHost>) -> Self {
        let here = host.clone();
        let tools: Arc<dyn Fn() -> Value + Send + Sync> = Arc::new(move || tools_here(&std::env::var("PATH").unwrap_or_default(), here.browser_paired()));
        Self { host, reviews: Mutex::new(Vec::new()), tools }
    }

    /// What this computer can give a skill, as `tools_here`; a test fixes it.
    pub fn with_tools(mut self, tools: Arc<dyn Fn() -> Value + Send + Sync>) -> Self {
        self.tools = tools;
        self
    }

    fn remember(&self, value: Value) -> String {
        let now = bk_base::now_ms();
        let mut reviews = self.reviews.lock();
        reviews.retain(|(_, item)| item.expires >= now);
        if reviews.len() >= MAX_REVIEWS {
            reviews.remove(0);
        }
        let token = bk_base::uuid();
        reviews.push((token.clone(), Review { value, expires: now + REVIEW_TTL }));
        token
    }

    /// What a review's token stands for, while it lasts.
    pub fn recall(&self, token: &Value) -> Result<Value> {
        let now = bk_base::now_ms();
        let hit =
            token.as_str().and_then(|token| self.reviews.lock().iter().find(|(kept, _)| kept == token).map(|(_, item)| (item.value.clone(), item.expires)));
        match hit {
            Some((value, expires)) if expires >= now => Ok(value),
            _ => Err(Error::new("Open the review again before installing.")),
        }
    }

    pub fn forget(&self, token: &Value) {
        if let Some(token) = token.as_str() {
            self.reviews.lock().retain(|(kept, _)| kept != token);
        }
    }

    /// One marketplace with its version 2 listings, read at its commit.
    async fn record(&self, market: &str) -> Result<Record> {
        let record = self.host.catalog().v2_record(&Value::from(market)).await?;
        if record.v2.is_none() {
            refuse!("That marketplace lists no skills, packs or templates.");
        }
        Ok(record)
    }

    fn commit_of(record: &Record) -> Value {
        record.v2.as_ref().map_or(Value::Null, |v2| v2.at("commit").clone())
    }

    fn v2_of(record: &Record) -> &Value {
        static NONE: LazyLock<Value> = LazyLock::new(|| json!({}));
        record.v2.as_ref().unwrap_or(&NONE)
    }

    /// Where a skill folder's files come from: the catalog's repository at its commit, or its folder.
    fn skill_item(record: &Record, entry: &Value) -> Result<Value> {
        let source = match &record.source_info {
            Some(Origin::Github { repo, .. }) => json!({ "type": "github", "repo": repo }),
            Some(Origin::Local { root, .. }) => json!({ "type": "local", "root": root.to_string_lossy() }),
            _ => refuse!("Skills from {} can't be installed: its catalog is not a GitHub repository or a folder.", record.name),
        };
        let mut item = json!({
            "id": listing_id(&js::string(entry.at("name")), &record.id), "name": entry.at("name"), "version": entry.at("version"), "catalog": record.id,
            "catalogName": record.name, "commit": Self::commit_of(record), "path": entry.at("path"), "license": entry.at("license"),
        });
        if truthy(entry.at("author")) {
            item.put("author", entry.at("author").clone());
        }
        item.put("source", source);
        Ok(item)
    }

    /// Who has a catalog skill now: the shared skills ("all") and the bots that have it for themselves, each with its version.
    fn installs(&self, catalog_id: &str, name: &str) -> Value {
        let shared = self.host.shared_listing(name).filter(|listing| listing.text("catalog") == Some(catalog_id) && listing.text("name") == Some(name));
        let bots: Vec<Value> = self
            .host
            .bots()
            .iter()
            .filter_map(|bot| {
                let own = bot.list("catalogSkills").iter().find(|skill| skill.text("catalog") == Some(catalog_id) && skill.text("name") == Some(name))?;
                Some(json!({ "id": bot.at("id"), "name": bot.at("name"), "version": own.at("version") }))
            })
            .collect();
        let mut out = Map::new();
        if let Some(shared) = shared {
            out.insert("shared".into(), json!({ "version": shared.at("version"), "commit": shared.at("commit") }));
        }
        out.insert("bots".into(), Value::Array(bots));
        Value::Object(out)
    }

    fn versions_of(installed: &Value) -> Vec<String> {
        let shared = installed.at("shared").at("version");
        std::iter::once(shared).chain(installed.list("bots").iter().map(|bot| bot.at("version"))).filter(|version| truthy(version)).map(js::string).collect()
    }

    fn skill_listing(&self, record: &Record, entry: &Value) -> Value {
        let installed = self.installs(&record.id, &js::string(entry.at("name")));
        let version = js::string(entry.at("version"));
        let update = Self::versions_of(&installed).iter().any(|kept| SEMVER.is_match(kept) && compare_versions(&version, kept) > 0.0);
        let mut out = json!({ "id": listing_id(&js::string(entry.at("name")), &record.id), "kind": "skill", "name": entry.at("name"), "version": entry.at("version"), "summary": entry.at("summary") });
        if truthy(entry.at("category")) {
            out.put("category", entry.at("category").clone());
            out.put("categoryName", entry.text("category").and_then(agent_category_name).map_or(Value::Null, Value::from));
        }
        if truthy(entry.at("keywords")) {
            out.put("keywords", entry.at("keywords").clone());
        }
        if truthy(entry.at("author")) {
            out.put("author", entry.at("author").clone());
        }
        out.put("license", entry.at("license").clone());
        out.put("requires", entry.at("requires").clone());
        out.put("hasPreview", truthy(entry.at("preview")));
        out.put("marketplace", record.id.clone());
        out.put("marketplaceName", record.name.clone());
        out.put("commit", Self::commit_of(record));
        if truthy(installed.at("shared")) || !installed.list("bots").is_empty() {
            out.put("installed", installed);
        }
        if update {
            out.put("update", true);
        }
        out.put("warnings", json!(tool_warnings(entry.at("requires"), &(self.tools)())));
        out
    }

    /// A catalog hook as Market lists it, with the hooks on this computer that came from it.
    fn hook_listing(&self, record: &Record, entry: &Value) -> Value {
        let id = listing_id(&js::string(entry.at("name")), &record.id);
        let installed: Vec<Value> = self
            .host
            .hooks()
            .iter()
            .filter(|row| row.at("source").text("listing") == Some(id.as_str()))
            .map(|row| json!({ "id": row.at("id"), "version": row.at("source").at("version"), "enabled": !row.no("enabled"), "bots": row.at("bots") }))
            .collect();
        let mut out = json!({ "id": id, "kind": "hook", "name": entry.at("name"), "version": entry.at("version"), "summary": entry.at("summary") });
        if truthy(entry.at("category")) {
            out.put("category", entry.at("category").clone());
            out.put("categoryName", entry.text("category").and_then(agent_category_name).map_or(Value::Null, Value::from));
        }
        if truthy(entry.at("keywords")) {
            out.put("keywords", entry.at("keywords").clone());
        }
        if truthy(entry.at("author")) {
            out.put("author", entry.at("author").clone());
        }
        if truthy(entry.at("license")) {
            out.put("license", entry.at("license").clone());
        }
        out.put("marketplace", record.id.clone());
        out.put("marketplaceName", record.name.clone());
        out.put("commit", Self::commit_of(record));
        if !installed.is_empty() {
            let version = js::string(entry.at("version"));
            let update = installed.iter().any(|one| one.text("version").is_some_and(|kept| SEMVER.is_match(kept) && compare_versions(&version, kept) > 0.0));
            out.put("installed", Value::Array(installed));
            if update {
                out.put("update", true);
            }
        }
        out
    }

    /// Every skill, pack and template the marketplaces list in format version 2, the built-in Botkins one first.
    pub async fn list(&self) -> Result<Value> {
        let records = self.host.catalog().v2_records().await?;
        let mut template_lists = Vec::new();
        for record in &records {
            template_lists.push(if record.v2.is_some() { self.host.catalog().v2_templates(record).await? } else { Vec::new() });
        }
        let (mut skills, mut packs, mut templates, mut hooks, mut errors) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for (record, found) in records.iter().zip(template_lists) {
            if let Some(error) = record.v2_error.as_ref().filter(|error| !error.is_empty()) {
                errors.push(json!({ "marketplace": record.id, "error": error }));
            }
            let Some(v2) = &record.v2 else { continue };
            for entry in v2.list("skills") {
                skills.push(self.skill_listing(record, entry));
            }
            for entry in v2.list("packs") {
                let mut pack = json!({ "id": listing_id(&js::string(entry.at("name")), &record.id), "kind": "pack", "name": entry.at("name"), "version": entry.at("version"), "summary": entry.at("summary") });
                if truthy(entry.at("category")) {
                    pack.put("category", entry.at("category").clone());
                }
                if truthy(entry.at("author")) {
                    pack.put("author", entry.at("author").clone());
                }
                pack.put("skills", entry.at("skills").clone());
                pack.put("plugins", entry.at("plugins").clone());
                pack.put("marketplace", record.id.clone());
                pack.put("marketplaceName", record.name.clone());
                pack.put("commit", Self::commit_of(record));
                packs.push(pack);
            }
            templates.extend(found);
            for entry in v2.list("hooks") {
                hooks.push(self.hook_listing(record, entry));
            }
        }
        let mut out = json!({ "skills": skills, "packs": packs, "templates": templates, "hooks": hooks });
        if !errors.is_empty() {
            out.put("errors", Value::Array(errors));
        }
        Ok(out)
    }

    /// A catalog hook's review: its file read at the catalog's commit and checked as a hook is saved, shown whole (the command a person
    /// agrees to run). The install takes the reviewed hook from the review itself, never the file again, so a catalog that changes after
    /// the review installs nothing new.
    pub async fn hook_preview(&self, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "hook")?;
        let record = self.record(&market).await?;
        let Some(entry) = Self::v2_of(&record).list("hooks").iter().find(|hook| hook.text("name") == Some(name.as_str())).cloned() else {
            refuse!("That hook is no longer in this marketplace.");
        };
        let bytes = self.host.catalog().v2_file(&record, entry.text("source").unwrap_or_default(), MAX_HOOK_FILE).await?;
        let raw: Value = match std::str::from_utf8(&bytes) {
            Ok(text) => serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)).map_err(|_| Error::new("This hook's file is not JSON."))?,
            Err(_) => refuse!("This hook's file is not JSON."),
        };
        if raw.text("format") != Some("botkins.hook") || raw.at("version").as_f64() != Some(1.0) {
            refuse!("This hook's file is not a Botkins hook (format botkins.hook, version 1).");
        }
        let mut fields = raw.as_object().cloned().unwrap_or_default();
        fields.shift_remove("format");
        fields.shift_remove("version");
        if fields.keys().any(|key| !["name", "description", "event", "command", "conditions", "timeoutSec"].contains(&key.as_str())) {
            refuse!("This hook's file has fields Botkins does not read.");
        }
        let command = if fields.at("command").is_null() { String::new() } else { js::string(fields.at("command")) };
        if HIDDEN.is_match(&command.replace(['\t', '\n'], "")) {
            refuse!("This hook's command has hidden characters.");
        }
        fields.insert("bots".into(), Value::from("all"));
        let hook = Value::Object(normalize_hook(&Value::Object(fields), &Map::new())?);
        let listing = self.hook_listing(&record, &entry);
        let token = self.remember(json!({ "kind": "hook", "id": id, "commit": Self::commit_of(&record), "hook": hook, "version": entry.at("version") }));
        let mut shown = json!({ "name": hook.at("name") });
        if truthy(hook.at("description")) {
            shown.put("description", hook.at("description").clone());
        }
        shown.put("event", hook.at("event").clone());
        shown.put("command", hook.at("command").clone());
        if truthy(hook.at("conditions")) {
            shown.put("conditions", hook.at("conditions").clone());
        }
        shown.put("timeoutSec", hook.at("timeoutSec").clone());
        let mut out = listing;
        out.put("hook", shown);
        out.put("commandLimit", hook_limits::COMMAND);
        out.put("token", token);
        Ok(out)
    }

    /// Installs the reviewed hook, for the bots chosen (all bots when none are). Never runs it.
    pub fn hook_install(&self, token: &Value, options: &Value) -> Result<Value> {
        let review = self.recall(token)?;
        if review.text("kind") != Some("hook") {
            refuse!("Open the hook's review again.");
        }
        self.forget(token);
        let source = json!({ "listing": review.at("id"), "version": review.at("version"), "commit": review.at("commit") });
        // An update replaces the hook it came from in place (same id, history and data folder), so the old version never runs beside the
        // new one. With more than one copy installed, the first is updated.
        let existing = self.host.hooks().into_iter().find(|row| row.at("source").at("listing") == review.at("id"));
        if let Some(existing) = existing {
            // The review's hook was checked with the all-bots default: never take that. The installed hook keeps its bots and its on/off
            // state unless the person chose new ones for this install.
            let mut patch = without(review.at("hook"), "bots");
            if patch.at("description").is_null() {
                patch.put("description", Value::Null);
            }
            if patch.at("conditions").is_null() {
                patch.put("conditions", Value::Null);
            }
            patch.put("bots", if options.at("bots").is_null() { existing.at("bots").clone() } else { options.at("bots").clone() });
            patch.put("enabled", options.at("enabled").as_bool().unwrap_or(!existing.no("enabled")));
            let saved = self.host.update_hook(existing.text("id").unwrap_or_default(), &patch, &source)?;
            let mut out = saved;
            out.put("source", source);
            return Ok(out);
        }
        let mut input = review.at("hook").clone();
        input.put("bots", if options.at("bots").is_null() { Value::from("all") } else { options.at("bots").clone() });
        if options.no("enabled") {
            input.put("enabled", false);
        }
        self.host.create_hook(&input, &source)
    }

    fn personality_listing(record: &Record, entry: &Value) -> Value {
        json!({
            "id": listing_id(&js::string(entry.at("name")), &record.id), "name": entry.at("displayName"), "summary": entry.at("summary"), "author": entry.at("author"),
            "version": entry.at("version"), "marketplaceName": record.name, "example": entry.at("example"),
        })
    }

    pub async fn personality_list(&self) -> Result<Value> {
        let (mut items, mut errors) = (Vec::new(), Vec::new());
        for record in self.host.catalog().v2_records().await? {
            let error = record.error.clone().filter(|error| !error.is_empty()).or_else(|| record.v2_error.clone().filter(|error| !error.is_empty()));
            if let Some(error) = error {
                errors.push(Value::from(format!("{}: {error}", record.name)));
            }
            for entry in record.v2.as_ref().map(|v2| v2.list("personalities")).unwrap_or_default() {
                items.push(Self::personality_listing(&record, entry));
            }
        }
        Ok(json!({ "items": items, "errors": errors }))
    }

    pub async fn personality_preview(&self, bot: &Value, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "personality")?;
        let record = self.record(&market).await?;
        let Some(entry) = Self::v2_of(&record).list("personalities").iter().find(|personality| personality.text("name") == Some(name.as_str())).cloned() else {
            refuse!("That personality is no longer in this marketplace.");
        };
        let source = Self::personality_listing(&record, &entry);
        let bytes = self.host.catalog().v2_file(&record, entry.text("source").unwrap_or_default(), MAX_PLUGIN_BYTES).await?;
        let Ok(text) = String::from_utf8(bytes) else { refuse!("The encoded data was not valid for encoding utf-8") };
        let plain = text.replace("\r\n", "").replace(['\t', '\n'], "");
        if js::trim(&text).is_empty() || FRONT_MATTER.is_match(&text) || text.contains("<!--") || HIDDEN.is_match(&plain) {
            refuse!("A personality needs plain Markdown without front matter or hidden text.");
        }
        let current = if bot.is_null() { String::new() } else { self.host.read_profile(&js::string(bot), "PERSONALITY.md")? };
        let token = self.remember(json!({ "kind": "personality", "source": source, "text": text, "current": current, "botId": bot }));
        let mut out = source;
        out.put("text", text);
        out.put("current", current);
        out.put("token", token);
        Ok(out)
    }

    /// A skill's preview picture as a data URL, read at the catalog's commit.
    pub async fn image(&self, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "skill")?;
        let record = self.record(&market).await?;
        let entry = Self::v2_of(&record).list("skills").iter().find(|skill| skill.text("name") == Some(name.as_str())).cloned();
        let Some(preview) = entry.as_ref().and_then(|entry| entry.text("preview")).filter(|preview| !preview.is_empty()) else {
            refuse!("This skill has no picture.")
        };
        let bytes = self.host.catalog().v2_file(&record, preview, MAX_IMAGE).await?;
        let lower = preview.to_lowercase();
        let kind = if lower.ends_with(".png") {
            "image/png"
        } else if lower.ends_with(".webp") {
            "image/webp"
        } else {
            "image/jpeg"
        };
        Ok(Value::from(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))))
    }

    /// One catalog skill's review: its SKILL.md, every file (executables marked), what it needs, and the change from an installed version.
    async fn skill_review(&self, record: &Record, entry: &Value) -> Result<Value> {
        let preview = self.host.skills().listing_preview(&Self::skill_item(record, entry)?).await?;
        let name = js::string(entry.at("name"));
        let installed = self.installs(&record.id, &name);
        let own_files = |bot: &Value| -> Option<Value> {
            let bots = self.host.bots();
            let found = bots.iter().find(|row| row.at("id") == bot.at("id"))?;
            let skill = found
                .list("catalogSkills")
                .iter()
                .find(|skill| skill.text("catalog") == Some(record.id.as_str()) && skill.text("name") == Some(name.as_str()))?;
            Some(skill.at("files").clone()).filter(truthy)
        };
        let shared_files =
            if truthy(installed.at("shared")) { self.host.shared_listing(&name).map(|listing| listing.at("files").clone()).filter(truthy) } else { None };
        let pinned = shared_files.into_iter().chain(installed.list("bots").iter().filter_map(own_files)).next();
        let mut versions = Self::versions_of(&installed);
        versions.sort_by(|a, b| compare_versions(a, b).partial_cmp(&0.0).unwrap_or(Ordering::Equal));
        let version = js::string(entry.at("version"));
        let mut out = preview.clone();
        out.put("listing", self.skill_listing(record, entry));
        if let (Some(from), Some(pinned)) = (versions.first(), pinned.as_ref().and_then(Value::as_object))
            && compare_versions(&version, from) > 0.0
        {
            let mut update = json!({ "from": from, "to": version });
            let diff = file_diff(pinned, preview.at("pins").as_object().unwrap_or(&Map::new()));
            for (key, value) in diff.as_object().into_iter().flatten() {
                update.put(key, value.clone());
            }
            out.put("update", update);
        }
        Ok(out)
    }

    pub async fn skill_preview(&self, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "skill")?;
        let record = self.record(&market).await?;
        let Some(entry) = Self::v2_of(&record).list("skills").iter().find(|skill| skill.text("name") == Some(name.as_str())).cloned() else {
            refuse!("That skill is no longer in {}.", record.name);
        };
        Ok(without(&self.skill_review(&record, &entry).await?, "pins"))
    }

    /// Installs a reviewed catalog skill: for every bot (`bots` "all", the shared skills) or for the bots named.
    pub async fn skill_install(&self, token: &Value, options: &Value) -> Result<Value> {
        let replace = if options.at("replace").is_null() { json!([]) } else { options.at("replace").clone() };
        self.host.skills().install(token.as_str().unwrap_or_default(), Some(&replace), &json!({ "bots": options.at("bots") })).await
    }

    /// The plugins of a pack or template, each with its review (revision, what it runs and reaches) and whether it's installed.
    async fn plugin_reviews(&self, record: &Record, names: &[String]) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        for name in names {
            let id = format!("{name}@{}", record.id);
            let preview = self.host.plugins().preview(&Value::from(id.as_str())).await?;
            let row = self.host.plugins().records().into_iter().find(|row| row.at("preview").text("id") == Some(id.as_str()));
            let mut one = json!({ "id": id, "name": if preview.at("name").is_null() { Value::from(name.as_str()) } else { preview.at("name").clone() } });
            for key in ["version", "description"] {
                if truthy(preview.at(key)) {
                    one.put(key, preview.at(key).clone());
                }
            }
            one.put("revision", preview.at("revision").clone());
            one.put("contents", preview.at("contents").clone());
            one.put("config", preview.at("config").clone());
            if truthy(preview.at("warnings")) {
                one.put("warnings", preview.at("warnings").clone());
            }
            if let Some(row) = row {
                let current = installed_revision(&row);
                one.put("installed", json!({ "bots": row.at("bots"), "enabled": row.at("enabled"), "revision": current, "matchesRevision": Some(current.as_str()) == preview.text("revision") }));
            }
            out.push(one);
        }
        Ok(out)
    }

    pub async fn pack_preview(&self, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "pack")?;
        let record = self.record(&market).await?;
        let v2 = Self::v2_of(&record);
        let Some(pack) = v2.list("packs").iter().find(|pack| pack.text("name") == Some(name.as_str())).cloned() else {
            refuse!("That pack is no longer in {}.", record.name)
        };
        let resolved =
            resolve_requires(&json!({ "skills": pack.at("skills"), "plugins": pack.at("plugins") }), v2, &PluginCatalog::plugin_index(&record), &record.name)?;
        let mut skills = Vec::new();
        for entry in resolved.list("skills") {
            skills.push(self.skill_review(&record, entry).await?);
        }
        let names: Vec<String> = resolved.list("plugins").iter().map(js::string).collect();
        let plugins = self.plugin_reviews(&record, &names).await?;
        let token = self.remember(json!({
            "kind": "pack", "id": id, "commit": Self::commit_of(&record),
            "skills": skills.iter().map(|skill| skill.at("token").clone()).collect::<Vec<_>>(),
            "plugins": plugins.iter().map(|plugin| json!({ "id": plugin.at("id"), "revision": plugin.at("revision") })).collect::<Vec<_>>(),
        }));
        Ok(json!({
            "id": id, "name": pack.at("name"), "version": pack.at("version"), "summary": pack.at("summary"), "marketplace": record.id, "marketplaceName": record.name,
            "commit": Self::commit_of(&record), "token": token, "skills": skills.iter().map(|skill| without(skill, "pins")).collect::<Vec<_>>(), "plugins": plugins,
        }))
    }

    /// Checks every plugin dependency against installed plugins before modifying skills or creating a bot: any already-installed plugin
    /// must be intact on disk and at the exact reviewed revision.
    fn preflight_plugins(&self, plugins: &[Value]) -> Result<()> {
        let rows = self.host.plugins().records();
        for plugin in plugins {
            let (id, revision) = (js::string(plugin.at("id")), plugin.at("revision"));
            let Some(revision) = revision.as_str().filter(|revision| SHA256.is_match(revision)) else { refuse!("{REOPEN}") };
            let Some(row) = rows.iter().find(|row| row.at("preview").text("id") == Some(id.as_str())) else { continue };
            let current = installed_revision(row);
            if current != revision {
                return Err(revision_mismatch(row, &id, &current, revision));
            }
            self.host.assert_intact(row)?;
        }
        Ok(())
    }

    async fn undo_all(&self, undo: Vec<Undo>) -> Result<()> {
        let mut failed = false;
        for step in undo.into_iter().rev() {
            let done = match step {
                Undo::Uninstall(id) => self.host.plugins().uninstall(&Value::from(id), None).await,
                Undo::Restore { id, previous, next, revision } => {
                    self.host.plugins().restore_bots(&Value::from(id), &previous, &next, Some(&Value::from(revision))).await
                }
            };
            failed |= done.is_err();
        }
        if failed {
            refuse!("Botkins couldn't undo all plugin changes. Check which bots use each plugin in Marketplace › Plugins.");
        }
        Ok(())
    }

    /// Gives plugins, at the revisions reviewed, to `bots`. Rolls back earlier plugin changes automatically if a later plugin fails.
    async fn apply_plugins(&self, plugins: &[Value], bots: &Value) -> Result<Applied> {
        let mut done = Vec::new();
        let mut undo: Vec<Undo> = Vec::new();
        let outcome: Result<()> = async {
            for plugin in plugins {
                let (id, revision) = (js::string(plugin.at("id")), plugin.at("revision"));
                let Some(revision) = revision.as_str().filter(|revision| SHA256.is_match(revision)).map(str::to_owned) else { refuse!("{REOPEN}") };
                let step = {
                    let rows = self.host.plugins().records();
                    match rows.iter().find(|row| row.at("preview").text("id") == Some(id.as_str())) {
                        None => Step::Install,
                        Some(row) => {
                            let current = installed_revision(row);
                            if current != revision {
                                return Err(revision_mismatch(row, &id, &current, &revision));
                            }
                            self.host.assert_intact(row)?;
                            if row.at("bots") == "all" {
                                Step::Noop
                            } else {
                                let previous: Vec<Value> = row.list("bots").to_vec();
                                let next = if bots == "all" {
                                    Value::from("all")
                                } else {
                                    let mut merged = previous.clone();
                                    for bot in bots.as_array().into_iter().flatten() {
                                        if !merged.contains(bot) {
                                            merged.push(bot.clone());
                                        }
                                    }
                                    Value::Array(merged)
                                };
                                let unchanged =
                                    next.as_array().is_some_and(|next| next.len() == previous.len() && next.iter().all(|bot| previous.contains(bot)));
                                if unchanged { Step::Noop } else { Step::Widen { previous: Value::Array(previous), next } }
                            }
                        }
                    }
                };
                match step {
                    Step::Install => {
                        self.host.plugins().install(&Value::from(id.as_str()), &json!({ "revision": revision, "bots": bots }), None).await?;
                        undo.push(Undo::Uninstall(id.clone()));
                    }
                    Step::Widen { previous, next } => {
                        self.host.plugins().set_bots(&Value::from(id.as_str()), &next, &json!({ "revision": revision })).await?;
                        undo.push(Undo::Restore { id: id.clone(), previous, next, revision: revision.clone() });
                    }
                    Step::Noop => {}
                }
                done.push(id);
            }
            Ok(())
        }
        .await;
        match outcome {
            Ok(()) => Ok(Applied { plugins: done, undo }),
            Err(error) => {
                self.undo_all(undo).await?;
                Err(error)
            }
        }
    }

    /// Gives plugins, at the revisions reviewed, to `bots`: installs one that isn't installed, and widens the bots of one that is only
    /// after verifying its installed copy is intact and still at the reviewed revision. Rolls back earlier plugin changes if a later one fails.
    async fn give_plugins(&self, plugins: &[Value], bots: &Value) -> Result<Vec<String>> {
        Ok(self.apply_plugins(plugins, bots).await?.plugins)
    }

    /// Notes which targets did not already have `name` before a pack skill commits, for taking only the new copies away again.
    fn skill_rollback(&self, name: &str, bots: &Value) -> SkillUndo {
        if bots == "all" {
            let id = slug(name);
            let existed = self
                .host
                .shared_skills()
                .iter()
                .any(|skill| skill.text("origin") == Some("botkins") && skill.text("name").is_some_and(|own| own == name || slug(own) == id));
            return SkillUndo { name: name.to_owned(), installed: name.to_owned(), existed, fresh_bots: Vec::new(), all: true };
        }
        let known = self.host.bots();
        let fresh_bots = bots
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| {
                !known
                    .iter()
                    .find(|bot| bot.text("id") == Some(id))
                    .is_some_and(|bot| bot.list("catalogSkills").iter().any(|skill| skill.text("name") == Some(name)))
            })
            .map(str::to_owned)
            .collect();
        SkillUndo { name: name.to_owned(), installed: name.to_owned(), existed: false, fresh_bots, all: false }
    }

    fn undo_skill(&self, undo: &SkillUndo) {
        if undo.all {
            if undo.existed {
                return;
            }
            let id = slug(&undo.name);
            let hit = self
                .host
                .shared_skills()
                .into_iter()
                .find(|skill| skill.text("origin") == Some("botkins") && skill.text("name").is_some_and(|own| own == undo.installed || slug(own) == id));
            if let Some(name) = hit.as_ref().and_then(|hit| hit.text("name")) {
                let _ = self.host.remove_shared_skill(name);
            }
            return;
        }
        for bot in &undo.fresh_bots {
            let has = self
                .host
                .bots()
                .iter()
                .find(|row| row.text("id") == Some(bot))
                .is_some_and(|row| row.list("catalogSkills").iter().any(|skill| skill.text("name") == Some(undo.name.as_str())));
            if has {
                let _ = self.host.remove_bot_catalog_skill(bot, &undo.name);
            }
        }
    }

    fn chosen_bots(&self, selection: &Value) -> Result<Value> {
        install_bots(&json!({ "bots": self.host.bots() }), selection)
    }

    /// Installs every skill and plugin of a reviewed pack for `bots` ("all" or bot ids). Shared skills that would replace one need `replace`.
    pub async fn pack_install(&self, token: &Value, options: &Value) -> Result<Value> {
        let review = self.recall(token)?;
        if review.text("kind") != Some("pack") {
            refuse!("Open the pack's review again.");
        }
        if options.has("commit") && options.at("commit") != review.at("commit") {
            refuse!("{CHANGED}");
        }
        let bots = self.chosen_bots(options.at("bots"))?;
        let replace = if options.at("replace").is_null() { json!([]) } else { options.at("replace").clone() };
        self.preflight_plugins(review.list("plugins"))?;
        let mut prepared = Vec::new();
        let mut conflicts: Vec<Value> = Vec::new();
        for skill in review.list("skills") {
            let plan = self.host.skills().prepare(skill.as_str().unwrap_or_default(), Some(&replace), &json!({ "bots": bots })).await?;
            if plan.conflicts.is_empty() {
                prepared.push(plan);
            } else {
                conflicts.extend(plan.conflicts.iter().map(|conflict| Value::from(conflict.as_str())));
            }
        }
        if !conflicts.is_empty() {
            let mut unique: Vec<Value> = Vec::new();
            for conflict in conflicts {
                if !unique.contains(&conflict) {
                    unique.push(conflict);
                }
            }
            return Ok(json!({ "added": [], "conflicts": unique, "plugins": [] }));
        }
        let Applied { plugins, undo } = self.apply_plugins(review.list("plugins"), &bots).await?;
        let mut added: Vec<Value> = Vec::new();
        let mut undone: Vec<SkillUndo> = Vec::new();
        for plan in prepared {
            let name = plan.name.clone();
            undone.push(self.skill_rollback(&name, &bots));
            let result = match plan.commit() {
                Ok(result) => result,
                Err(error) => {
                    undone.iter().rev().for_each(|step| self.undo_skill(step));
                    self.undo_all(undo).await?;
                    return Err(error);
                }
            };
            if !result.list("conflicts").is_empty() {
                undone.iter().rev().for_each(|step| self.undo_skill(step));
                self.undo_all(undo).await?;
                return Ok(json!({ "added": [], "conflicts": result.at("conflicts"), "plugins": [] }));
            }
            if let Some(first) = result.list("added").first() {
                if let Some(step) = undone.last_mut() {
                    step.installed = js::string(first);
                }
                added.extend(result.list("added").iter().cloned());
            }
        }
        self.forget(token);
        Ok(json!({ "added": added, "conflicts": [], "plugins": plugins }))
    }

    /// A version 3 template's whole review: who the bot is and its full instructions, each catalog skill (version, license, files,
    /// executables, what it needs and whether the computer has it), its private skills in full, each plugin with what it runs and
    /// reaches, and every routine with its schedule, whether it starts active, and its full prompt.
    pub async fn template_preview(&self, id: &Value) -> Result<Value> {
        let (name, market) = split_id(id, "template")?;
        let record = self.record(&market).await?;
        let v2 = Self::v2_of(&record);
        let Some(entry) = v2.list("templates").iter().find(|template| template.text("name") == Some(name.as_str())).cloned() else {
            refuse!("That template is no longer in {}.", record.name);
        };
        let template = self.host.catalog().v2_template_file(&record, &entry).await?;
        let requires = if truthy(template.at("requires")) { template.at("requires").clone() } else { json!({}) };
        let resolved = resolve_requires(&requires, v2, &PluginCatalog::plugin_index(&record), &record.name)?;
        let mut skills = Vec::new();
        for skill in resolved.list("skills") {
            skills.push(without(&self.skill_review(&record, skill).await?, "pins"));
        }
        let names: Vec<String> = resolved.list("plugins").iter().map(js::string).collect();
        let plugins = self.plugin_reviews(&record, &names).await?;
        let routines: Vec<Value> = template
            .at("bundle")
            .list("routines")
            .iter()
            .map(|routine| {
                let mut routine = routine.clone();
                routine.put("active", routine.yes("active"));
                routine
            })
            .collect();
        let token = self.remember(json!({
            "kind": "template", "id": id, "commit": Self::commit_of(&record), "template": template,
            "skills": skills.iter().map(|skill| skill.at("token").clone()).collect::<Vec<_>>(),
            "plugins": plugins.iter().map(|plugin| json!({ "id": plugin.at("id"), "revision": plugin.at("revision") })).collect::<Vec<_>>(),
        }));
        let mut out = json!({
            "id": id, "token": token, "commit": Self::commit_of(&record), "marketplace": record.id, "marketplaceName": record.name, "version": entry.at("version"),
            "name": template.at("name"), "role": template.at("role"), "summary": if template.at("summary").is_null() { Value::from("") } else { template.at("summary").clone() },
            "instructions": template.at("instructions"),
        });
        if truthy(template.at("look")) {
            out.put("look", template.at("look").clone());
        }
        if truthy(template.at("requires")) {
            out.put("requires", template.at("requires").clone());
        }
        let packs: Vec<Value> = resolved
            .list("packs")
            .iter()
            .map(|pack| json!({ "name": pack.at("name"), "version": pack.at("version"), "summary": pack.at("summary") }))
            .collect();
        out.put("packs", Value::Array(packs));
        out.put("skills", Value::Array(skills));
        out.put("privateSkills", if truthy(template.at("bundle").at("skills")) { template.at("bundle").at("skills").clone() } else { json!([]) });
        out.put("plugins", Value::Array(plugins));
        out.put("routines", Value::Array(routines));
        Ok(out)
    }

    /// Makes the bot of a reviewed template: the bot with its private skills and the routines left on (paused unless the template marks
    /// one active), then its catalog skills and pack contents for that bot only. A failure after the bot is made takes the bot away again.
    pub async fn template_install(&self, token: &Value, options: &Value, person: &str) -> Result<Value> {
        let review = self.recall(token)?;
        if review.text("kind") != Some("template") {
            refuse!("Open the template's review again.");
        }
        if options.has("commit") && options.at("commit") != review.at("commit") {
            refuse!("{CHANGED}");
        }
        let template = review.at("template");
        let routines: &[Value] = template.at("bundle").list("routines");
        let on: Vec<Value> = match options.get("routines") {
            None => routines.iter().map(|routine| routine.at("name").clone()).collect(),
            Some(list) if list.as_array().is_some_and(|list| list.iter().all(Value::is_string)) => list.as_array().cloned().unwrap_or_default(),
            Some(_) => refuse!("Choose the routines to keep."),
        };
        let kept: Vec<Value> = routines.iter().filter(|routine| on.contains(routine.at("name"))).cloned().collect();
        let mut bundle = Map::new();
        if truthy(template.at("bundle").at("skills")) {
            bundle.insert("skills".into(), template.at("bundle").at("skills").clone());
        }
        if !kept.is_empty() {
            bundle.insert("routines".into(), Value::Array(kept.clone()));
        }
        let bundle = stored_bundle(Some(&Value::Object(bundle)));
        let mut data = json!({
            "name": if options.at("name").is_null() { template.at("name").clone() } else { options.at("name").clone() },
            "role": template.at("role"), "instructions": template.at("instructions"),
        });
        if truthy(template.at("summary")) {
            data.put("summary", template.at("summary").clone());
        }
        if truthy(template.at("look")) {
            data.put("look", template.at("look").clone());
        }
        if let Some(bundle) = bundle.filter(|bundle| truthy(bundle.at("skills")) || truthy(bundle.at("routines"))) {
            data.put("bundle", bundle);
        }
        self.preflight_plugins(review.list("plugins"))?;
        let active: Vec<String> = kept.iter().filter(|routine| routine.yes("active")).map(|routine| js::string(routine.at("name"))).collect();
        let bot = self.host.add_bot(&data, person, &active)?;
        let made: Result<Value> = async {
            let mut added: Vec<Value> = Vec::new();
            for skill in review.list("skills") {
                let installed = self.host.skills().install(skill.as_str().unwrap_or_default(), Some(&json!([])), &json!({ "bots": [bot] })).await?;
                added.extend(installed.list("added").iter().cloned());
            }
            let plugins = self.give_plugins(review.list("plugins"), &json!([bot])).await?;
            self.forget(token);
            Ok(json!({ "botId": bot, "skills": added, "plugins": plugins }))
        }
        .await;
        match made {
            Ok(done) => Ok(done),
            Err(error) => {
                let _ = self.host.delete_bot(&bot).await;
                Err(error)
            }
        }
    }
}
