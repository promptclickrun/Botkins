//! This computer's side of the recipe market (`recipe-market-host.mjs`): the signed catalog and its
//! cache, the short-lived review tokens that bind a preview to an install, the install itself into
//! `<workspace>/a2ui-recipes/`, the owner's draft reviews, and the staging of a publish review.
//!
//! A recipe from the market is somebody else's. A token is good for one person on one computer for
//! ten minutes, and the install commits the exact bytes that were reviewed, after the live catalog
//! has been asked again whether they are still listed and unchanged.

use std::{
    cmp::Ordering,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use base64::Engine as _;
use bk_base::{Json, Map, Result, Value, js, refuse, time};
use parking_lot::Mutex;
use serde_json::json;

use crate::{
    drafts::{Around, Current, RecipeDraftReviews, checked_recipe, recipe_draft_args},
    files::write_atomic,
    library::{Ask, Library, load_builtin_recipes, resolve_recipe_id},
    market::{
        CURRENT_A2UI_CATALOG_VERSION, Catalog, CatalogEntry, Fut, HttpMarketFetch, MAX_CATALOG_BYTES, MarketFetch, MarketOptions, PreviewOptions,
        RECIPE_MARKET, RECIPE_MARKET_PUBLIC_KEY, VerifiedAsset, build_recipe_publish_review_bundle, check_recipe_compatibility,
        expand_recipe_to_preview_surface, fetch_signed_recipe_catalog, fetch_verified_recipe_asset, sha256_hex, validate_marketplace_recipe,
    },
    recipe::{ValidateOptions, is_local_recipe_id, parse_recipe_id, validate_recipe},
    util::locale_cmp,
};

const REVIEW_TOKEN_TTL_MS: i64 = 10 * 60 * 1000;
const MAX_REVIEW_TOKENS: usize = 64;
const CATALOG_CACHE_TTL_MS: i64 = 60 * 1000;

/// What the host needs to know of this computer.
pub trait Computer: Send + Sync {
    /// Who this computer is, so a review token can't be used on another. Empty means `"local"`.
    fn host_id(&self) -> String {
        "local".into()
    }
    /// The ids of the bots here.
    fn bot_ids(&self) -> Vec<String>;
    /// Every workflow, as the workflows list gives them.
    fn workflows(&self) -> Vec<Value> {
        Vec::new()
    }
}

/// Hands a confirmed publish to somewhere that reviews it, instead of staging it in a file.
pub trait SubmitPublish: Send + Sync {
    /// Takes the submission record; gives `{ submissionId?, prUrl? }`.
    fn submit(&self, record: Value) -> Fut<'_, Result<Value>>;
}

/// A recipe found in the folder, with what its install left beside it.
#[derive(Clone, Debug)]
pub struct Installed {
    pub id: String,
    pub version: String,
    pub title: String,
    pub description: String,
    pub author: Value,
    pub tags: Value,
    pub min_catalog_version: Value,
    pub sha256: String,
    pub bytes: usize,
    pub path: String,
    pub source: String,
    pub license: String,
    pub installed_at: String,
    pub recipe: Value,
}

#[derive(Clone)]
struct Token {
    host_id: String,
    actor: String,
    id: String,
    version: String,
    sha256: String,
    bytes: usize,
    raw_bytes: Vec<u8>,
    entry: CatalogEntry,
    recipe: Value,
    expires_at: i64,
}

struct Cached {
    catalog: Catalog,
    at: i64,
}

/// `compareSemver`: the numbers before the first `-`, then the whole text.
fn compare_semver(a: &str, b: &str) -> Ordering {
    let parts = |text: &str| -> Vec<f64> { text.split('-').next().unwrap_or_default().split('.').map(js::parse_number).collect() };
    let (pa, pb) = (parts(a), parts(b));
    for at in 0..3 {
        let one = |list: &[f64]| list.get(at).copied().filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(0.0);
        let diff = one(&pa) - one(&pb);
        if diff != 0.0 {
            return if diff.is_nan() {
                Ordering::Equal
            } else if diff < 0.0 {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
    }
    locale_cmp(a, b)
}

fn paths(dir: &Path, id: &Value) -> Result<(PathBuf, PathBuf, PathBuf)> {
    let Some(parsed) = parse_recipe_id(id) else { refuse!("Invalid recipe id \"{}\".", js::string(id)) };
    if parsed.publisher.is_empty() || parsed.publisher.contains(['/', '\\']) || parsed.publisher.starts_with('.') {
        refuse!("Invalid recipe path.");
    }
    let base = dir.join(&parsed.publisher);
    Ok((base.join(format!("{}.recipe.json", parsed.slug)), base.join(format!("{}.meta.json", parsed.slug)), dir.join(format!("{}.recipe.json", parsed.slug))))
}

fn whole_version(value: Option<&Value>) -> Option<i64> {
    value.filter(|v| crate::recipe::is_integer(v)).and_then(Value::as_f64).filter(|n| *n >= 1.0).map(|n| n as i64)
}

fn put(out: &mut Map, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        out.insert(key.into(), value.clone());
    }
}

struct Draftable {
    library: Library,
    computer: Arc<dyn Computer>,
}

impl Around for Draftable {
    fn host_id(&self) -> String {
        host_id_of(self.computer.as_ref())
    }

    fn current(&self, id: &str) -> Result<Option<Current>> {
        let Some(current) = self.library.get_recipe(&Value::String(id.to_owned()), &Ask::default())? else { return Ok(None) };
        if current.truthy("readOnly") || current.at("envelope").text("id") != Some(id) {
            refuse!("Choose another name for this local recipe.");
        }
        Ok(Some(Current { sha256: current.text("sha256").unwrap_or_default().to_owned(), preferences: self.library.read_recipe_settings(id)? }))
    }

    fn bot_ids(&self) -> Vec<String> {
        self.computer.bot_ids()
    }

    fn workflows(&self) -> Option<Vec<Value>> {
        Some(self.computer.workflows())
    }
}

fn host_id_of(computer: &dyn Computer) -> String {
    let id = computer.host_id();
    if id.is_empty() { "local".into() } else { id }
}

/// The market for one computer.
pub struct RecipeMarketHost {
    library: Library,
    recipes_dir: PathBuf,
    computer: Arc<dyn Computer>,
    origin: String,
    public_key: String,
    fetch: Arc<dyn MarketFetch>,
    host_catalog_version: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    submit_publish: Option<Arc<dyn SubmitPublish>>,
    drafts: RecipeDraftReviews,
    tokens: Mutex<Vec<(String, Token)>>,
    cache: Mutex<Option<Cached>>,
}

impl RecipeMarketHost {
    /// The market host of the computer whose folder is `dir`, speaking to the real market.
    pub fn new(dir: impl Into<PathBuf>, computer: Arc<dyn Computer>) -> Result<Self> {
        let fetch: Arc<dyn MarketFetch> = Arc::new(HttpMarketFetch::new()?);
        Ok(Self::with(dir, computer, fetch, RECIPE_MARKET.to_owned(), RECIPE_MARKET_PUBLIC_KEY.to_owned()))
    }

    /// The same, with its own fetcher, origin and signing key: for a market that isn't the real one.
    pub fn with(dir: impl Into<PathBuf>, computer: Arc<dyn Computer>, fetch: Arc<dyn MarketFetch>, origin: String, public_key: String) -> Self {
        let library = Library::new(dir);
        let now: Arc<dyn Fn() -> i64 + Send + Sync> = Arc::new(time::now_ms);
        let around = Arc::new(Draftable { library: library.clone(), computer: computer.clone() });
        Self {
            recipes_dir: library.dir().join("a2ui-recipes"),
            drafts: RecipeDraftReviews::new(around, now.clone(), CURRENT_A2UI_CATALOG_VERSION),
            library,
            computer,
            origin,
            public_key,
            fetch,
            host_catalog_version: CURRENT_A2UI_CATALOG_VERSION,
            now,
            submit_publish: None,
            tokens: Mutex::new(Vec::new()),
            cache: Mutex::new(None),
        }
    }

    /// Takes time from `now` (milliseconds): for tests.
    pub fn with_clock(mut self, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        let around = Arc::new(Draftable { library: self.library.clone(), computer: self.computer.clone() });
        self.drafts = RecipeDraftReviews::new(around, now.clone(), self.host_catalog_version);
        self.now = now;
        self
    }

    /// Hands confirmed publishes to `submit`.
    pub fn with_submit(mut self, submit: Arc<dyn SubmitPublish>) -> Self {
        self.submit_publish = Some(submit);
        self
    }

    /// Hands confirmed publishes to `submit`, or stages them in a file again.
    pub fn set_submit(&mut self, submit: Option<Arc<dyn SubmitPublish>>) {
        self.submit_publish = submit;
    }

    /// The newest catalog this host draws.
    pub fn host_catalog_version(&self) -> i64 {
        self.host_catalog_version
    }

    /// Who this computer is.
    pub fn host_id(&self) -> String {
        host_id_of(self.computer.as_ref())
    }

    /// `market.recipeDraftPreview`: a recipe the owner wrote or was given, held for review.
    pub fn draft_preview(&self, json: &Value, actor: &str) -> Result<Value> {
        if actor != "owner" {
            refuse!("Only the owner can review a recipe draft.");
        }
        self.drafts.preview(json, false)
    }

    /// A draft an agent brings, held for the owner's review. The owner's own link between a button
    /// and a workflow is never shown to it, and it can't replace a recipe that has one.
    pub fn agent_preview(&self, json: &Value) -> Result<Value> {
        self.drafts.preview(json, true)
    }

    /// `market.recipeDraftInstall`: saves a reviewed draft.
    pub fn draft_install(&self, token: &str, options: &Value, actor: &str) -> Result<Value> {
        if actor != "owner" {
            refuse!("Only the owner can install a recipe draft.");
        }
        let reviewed = self.drafts.take(token, options)?;
        self.library.save_reviewed_recipe(&reviewed.envelope, &reviewed.sha256, reviewed.if_match.as_deref(), &reviewed.preferences)
    }

    /// `market.recipeDraftExport`: the file of a recipe that is here and is the owner's, or of one the
    /// signed market really lists.
    pub async fn draft_export(&self, raw_id: &Value, actor: &str) -> Result<Value> {
        if actor != "owner" {
            refuse!("Only the owner can export a recipe.");
        }
        recipe_draft_args("market.recipeDraftExport", std::slice::from_ref(raw_id))?;
        let id = resolve_recipe_id(raw_id);
        if load_builtin_recipes()?.iter().any(|builtin| builtin.id == id) || is_local_recipe_id(&id) {
            let stored = self.library.get_recipe(&Value::String(id.clone()), &Ask::default())?;
            let found =
                stored.filter(|stored| stored.at("envelope").text("id") == Some(id.as_str()) && !(is_local_recipe_id(&id) && stored.truthy("readOnly")));
            let Some(found) = found else { refuse!("Local recipe not found.") };
            return Ok(found.at("envelope").clone());
        }
        // An installed file is no proof of a signed release. The live catalog and the asset are
        // checked, without the preview's way out for delisted files and without a token.
        let catalog = self.fetch_catalog(true).await?;
        let mut listed: Vec<&CatalogEntry> = catalog.recipes.iter().filter(|entry| entry.id == id && !entry.revoked).collect();
        listed.sort_by(|a, b| compare_semver(&b.version, &a.version));
        let Some(entry) = listed.first() else { refuse!("Signed recipe not found in the Marketplace.") };
        let verified = self.verified_asset(entry).await?;
        checked_recipe(&Value::String(verified.raw_text), self.host_catalog_version)
    }

    async fn verified_asset(&self, entry: &CatalogEntry) -> Result<VerifiedAsset> {
        fetch_verified_recipe_asset(self.fetch.as_ref(), &entry.to_value(), Some(&self.origin), self.host_catalog_version).await
    }

    /// Scans `<workspace>/a2ui-recipes/` for installed recipes: `<publisher>/<slug>.recipe.json`, flat
    /// `*.recipe.json`, and the drafts the library indexes. What can't be read or checked is left out.
    pub fn list_installed(&self) -> Vec<Installed> {
        let mut installed: Vec<Installed> = Vec::new();
        if !self.recipes_dir.exists() {
            return installed;
        }
        let read = |file: &Path, meta: Option<&Path>, draft: Option<(&str, &str)>| -> Option<Installed> {
            let raw = fs::read(file).ok()?;
            let text = String::from_utf8_lossy(&raw).into_owned();
            let recipe = if draft.is_some() {
                let options = ValidateOptions { allowed_publishers: Some(vec!["local".into()]), stored: true };
                Some(validate_recipe(&Value::String(text), &options)).filter(|checked| checked.valid()).and_then(|checked| checked.recipe)
            } else {
                let options = MarketOptions { current_catalog_version: Some(self.host_catalog_version), stored: true };
                Some(validate_marketplace_recipe(&Value::String(text), &options)).filter(|checked| checked.valid()).and_then(|checked| checked.recipe)
            };
            let recipe = recipe?;
            let sha256 = sha256_hex(&raw);
            if let Some((id, digest)) = draft
                && (recipe.text("id") != Some(id) || sha256 != digest)
            {
                return None;
            }
            let meta = meta
                .filter(|meta| meta.exists())
                .and_then(|meta| fs::read(meta).ok())
                .and_then(|bytes| crate::jsfmt::js_parse(&String::from_utf8_lossy(&bytes)).ok());
            let meta_text =
                |key: &str, otherwise: &str| meta.as_ref().and_then(|meta| meta.text(key)).filter(|text| !text.is_empty()).unwrap_or(otherwise).to_owned();
            let item = Installed {
                id: recipe.text("id").unwrap_or_default().to_owned(),
                version: recipe.text("version").unwrap_or_default().to_owned(),
                title: recipe.text("title").unwrap_or_default().to_owned(),
                description: recipe.text("description").unwrap_or_default().to_owned(),
                author: recipe.get("author").cloned().unwrap_or(Value::Null),
                tags: recipe.get("tags").cloned().unwrap_or(Value::Null),
                min_catalog_version: recipe.get("minCatalogVersion").cloned().unwrap_or(Value::Null),
                bytes: raw.len(),
                path: file.to_string_lossy().into_owned(),
                source: meta_text("source", "local"),
                license: meta_text("license", "MIT"),
                installed_at: meta_text("installedAt", ""),
                sha256,
                recipe,
            };
            Some(item)
        };
        let add = |installed: &mut Vec<Installed>, item: Option<Installed>| {
            if let Some(item) = item {
                match installed.iter().position(|held| held.id == item.id) {
                    Some(at) => installed[at] = item,
                    None => installed.push(item),
                }
            }
        };

        let Ok(listing) = fs::read_dir(&self.recipes_dir) else { return Vec::new() };
        let mut names: Vec<_> = listing.filter_map(std::result::Result::ok).collect();
        names.sort_by_key(fs::DirEntry::file_name);
        for entry in names {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "blobs" {
                continue;
            }
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_file() && name.ends_with(".recipe.json") {
                add(&mut installed, read(&entry.path(), None, None));
            } else if kind.is_dir() {
                let Ok(children) = fs::read_dir(entry.path()) else { continue };
                let mut children: Vec<_> = children.filter_map(std::result::Result::ok).collect();
                children.sort_by_key(fs::DirEntry::file_name);
                for child in children {
                    let child_name = child.file_name().to_string_lossy().into_owned();
                    if !child.file_type().is_ok_and(|kind| kind.is_file()) || !child_name.ends_with(".recipe.json") {
                        continue;
                    }
                    let slug = &child_name[..child_name.len() - ".recipe.json".len()];
                    add(&mut installed, read(&child.path(), Some(&entry.path().join(format!("{slug}.meta.json"))), None));
                }
            }
        }

        // The active drafts the library indexes: `index.json` and `blobs/<digest>.recipe.json`.
        let index = self.recipes_dir.join("index.json");
        if index.exists()
            && let Some(parsed) = fs::read(&index).ok().and_then(|bytes| crate::jsfmt::js_parse(&String::from_utf8_lossy(&bytes)).ok())
        {
            let recipes = parsed.get("recipes").filter(|recipes| recipes.is_object()).cloned().unwrap_or(Value::Null);
            for (id, rec) in recipes.as_object().map(crate::util::entries).unwrap_or_default() {
                if installed.iter().any(|held| held.id == *id) || !(rec.is_object() || rec.is_array()) {
                    continue;
                }
                let active = rec.get("activeVersion").map(js::string).unwrap_or_default();
                let digest = rec
                    .at("versions")
                    .get(active.as_str())
                    .and_then(|version| version.get("digest"))
                    .filter(|digest| bk_base::json::truthy(digest))
                    .or_else(|| rec.get("activeDigest"));
                let Some(digest) = digest
                    .and_then(Value::as_str)
                    .filter(|digest| digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                else {
                    continue;
                };
                let blob = self.recipes_dir.join("blobs").join(format!("{digest}.recipe.json"));
                if blob.exists() {
                    add(&mut installed, read(&blob, None, Some((id, digest))));
                }
            }
        }
        installed
    }

    /// The installed recipe of this id, if there is one.
    pub fn read_installed_recipe(&self, id: &str) -> Option<Installed> {
        self.list_installed().into_iter().find(|held| held.id == id)
    }

    /// The signed catalog, held for a minute unless a fresh one is asked for.
    pub async fn fetch_catalog(&self, force_refresh: bool) -> Result<Catalog> {
        let ts = (self.now)();
        if !force_refresh && let Some(held) = self.cache.lock().as_ref().filter(|held| ts - held.at < CATALOG_CACHE_TTL_MS) {
            return Ok(held.catalog.clone());
        }
        let catalog = fetch_signed_recipe_catalog(self.fetch.as_ref(), Some(&self.origin), &self.public_key, MAX_CATALOG_BYTES).await?;
        *self.cache.lock() = Some(Cached { catalog: catalog.clone(), at: ts });
        Ok(catalog)
    }

    fn prune_tokens(&self) {
        let ts = (self.now)();
        let mut tokens = self.tokens.lock();
        tokens.retain(|(_, token)| token.expires_at > ts);
        while tokens.len() > MAX_REVIEW_TOKENS {
            tokens.remove(0);
        }
    }

    fn forget(&self, token: &str) {
        self.tokens.lock().retain(|(held, _)| held != token);
    }

    fn client_version(&self, options: Option<&Value>) -> i64 {
        whole_version(options).unwrap_or(self.host_catalog_version)
    }

    /// `market.recipeList`: the signed market's recipes with what is installed, and how each fits this
    /// computer and the app that asks.
    pub async fn list(&self, opts: &Value) -> Value {
        let client_version = self.client_version(opts.get("clientCatalogVersion"));
        let force_refresh = opts.get("refresh") == Some(&Value::Bool(true));
        let installed = self.list_installed();
        let (catalog, error) = match self.fetch_catalog(force_refresh).await {
            Ok(catalog) => (Some(catalog), String::new()),
            Err(error) => (None, error.message().to_owned()),
        };
        let host = json!(self.host_catalog_version);
        let client = json!(client_version);
        let compat = |min: &Value| check_recipe_compatibility(min, Some(&host), Some(&client));

        // The newest SemVer of each non-revoked recipe leads its listing.
        let mut latest: Vec<&CatalogEntry> = Vec::new();
        let mut versions: Vec<(&str, Vec<&str>)> = Vec::new();
        for entry in catalog.iter().flat_map(|catalog| catalog.recipes.iter()).filter(|entry| !entry.revoked) {
            match versions.iter_mut().find(|(id, _)| *id == entry.id) {
                Some((_, list)) => list.push(&entry.version),
                None => versions.push((&entry.id, vec![&entry.version])),
            }
            match latest.iter().position(|held| held.id == entry.id) {
                Some(at) if compare_semver(&entry.version, &latest[at].version) == Ordering::Greater => latest[at] = entry,
                Some(_) => {}
                None => latest.push(entry),
            }
        }

        let mut items: Vec<Value> = Vec::new();
        for entry in &latest {
            let inst = installed.iter().find(|held| held.id == entry.id);
            let compatibility = compat(&json!(entry.min_catalog_version));
            let identical = inst.is_some_and(|inst| inst.sha256 == entry.asset.sha256);
            let mut list: Vec<&str> = versions.iter().find(|(id, _)| *id == entry.id).map(|(_, list)| list.clone()).unwrap_or_else(|| vec![&entry.version]);
            list.sort_by(|a, b| compare_semver(b, a));
            items.push(json!({
                "id": entry.id, "publisher": entry.publisher, "slug": entry.slug, "version": entry.version, "versions": list, "title": entry.title,
                "description": entry.description, "author": entry.author, "license": entry.license, "tags": entry.tags, "minCatalogVersion": entry.min_catalog_version,
                "publishedAt": entry.published_at, "sha256": entry.asset.sha256, "bytes": entry.asset.bytes,
                "installed": inst.is_some(), "installedVersion": inst.map(|inst| &inst.version), "installedSha256": inst.map(|inst| &inst.sha256),
                "identicalInstalled": identical, "updateAvailable": inst.is_some() && !identical, "delisted": false,
                "compatible": compatibility.compatible, "updateRequired": !compatibility.compatible, "compatibility": compatibility.to_value(),
            }));
        }

        // A delisted recipe stays visible as an installed one, so the cards made from it keep working.
        for inst in &installed {
            if latest.iter().any(|entry| entry.id == inst.id) {
                continue;
            }
            let parsed = parse_recipe_id(&Value::String(inst.id.clone()));
            let compatibility = compat(&inst.min_catalog_version);
            items.push(json!({
                "id": inst.id, "publisher": parsed.as_ref().map_or("local", |id| id.publisher.as_str()), "slug": parsed.as_ref().map_or(inst.id.as_str(), |id| id.slug.as_str()),
                "version": inst.version, "versions": [inst.version], "title": inst.title, "description": inst.description, "author": inst.author, "license": inst.license,
                "tags": inst.tags, "minCatalogVersion": inst.min_catalog_version, "publishedAt": inst.installed_at, "sha256": inst.sha256, "bytes": inst.bytes,
                "installed": true, "installedVersion": inst.version, "installedSha256": inst.sha256, "identicalInstalled": true, "updateAvailable": false,
                "delisted": inst.source == "marketplace", "compatible": compatibility.compatible, "updateRequired": !compatibility.compatible,
                "compatibility": compatibility.to_value(),
            }));
        }
        items.sort_by(|a, b| locale_cmp(a.text("title").unwrap_or_default(), b.text("title").unwrap_or_default()));

        let mut out = Map::new();
        out.insert("origin".into(), json!(catalog.as_ref().map_or(self.origin.as_str(), |catalog| catalog.origin.as_str())));
        out.insert("revision".into(), json!(catalog.as_ref().map_or("", |catalog| catalog.revision.as_str())));
        out.insert("publishedAt".into(), json!(catalog.as_ref().map_or("", |catalog| catalog.published_at.as_str())));
        out.insert("hostCatalogVersion".into(), host);
        out.insert("clientCatalogVersion".into(), client);
        if !error.is_empty() {
            out.insert("error".into(), json!(error));
        }
        out.insert("recipes".into(), Value::Array(items));
        Value::Object(out)
    }

    /// `market.recipePreview`: fetches and checks the exact bytes of a recipe, draws a card from its
    /// sample data, and gives a review token bound to this computer, this person, and these bytes.
    /// `version_or_opts` is a version, or `{ version?, clientCatalogVersion? }`.
    pub async fn preview(&self, id: &Value, version_or_opts: &Value, actor: &str) -> Result<Value> {
        let Some(parsed_id) = parse_recipe_id(id) else { refuse!("Invalid recipe id \"{}\".", js::string(id)) };
        let id_text = id.as_str().unwrap_or_default();
        if is_local_recipe_id(id_text) && actor != "owner" {
            refuse!("Only the owner can preview a private recipe.");
        }
        let version: Option<String> = match version_or_opts {
            Value::String(text) => Some(text.clone()),
            other => other.text("version").map(str::to_owned),
        }
        .filter(|text| !text.is_empty());
        let client_version =
            if version_or_opts.is_object() { self.client_version(version_or_opts.get("clientCatalogVersion")) } else { self.host_catalog_version };
        let actor = if actor.is_empty() { "owner" } else { actor };
        let at = version.as_ref().map(|version| format!("@{version}")).unwrap_or_default();
        let _ = parsed_id;

        // The owner has to be able to inspect and remove a local workflow link without a network.
        let catalog = if is_local_recipe_id(id_text) {
            Catalog { origin: String::new(), key_id: String::new(), revision: String::new(), published_at: String::new(), recipes: Vec::new() }
        } else {
            self.fetch_catalog(false).await?
        };
        let mut matching: Vec<&CatalogEntry> =
            catalog.recipes.iter().filter(|entry| entry.id == id_text && version.as_ref().is_none_or(|v| &entry.version == v)).collect();
        let options = PreviewOptions {
            surface_id: None,
            stored: false,
            host_catalog_version: Some(json!(self.host_catalog_version)),
            client_catalog_version: Some(json!(client_version)),
        };
        if matching.is_empty() {
            // An installed recipe that was delisted, or is local, is shown without issuing a token.
            if let Some(inst) = self.read_installed_recipe(id_text).filter(|inst| version.as_ref().is_none_or(|v| &inst.version == v)) {
                let expanded = expand_recipe_to_preview_surface(&inst.recipe, &PreviewOptions { stored: true, ..options })?;
                let mut out = Map::new();
                out.insert("reviewToken".into(), Value::Null);
                out.insert("expiresAt".into(), Value::Null);
                out.insert("hostId".into(), json!(self.host_id()));
                out.insert("actor".into(), json!(actor));
                for (key, value) in [("id", &inst.id), ("version", &inst.version), ("title", &inst.title), ("description", &inst.description)] {
                    out.insert(key.into(), json!(value));
                }
                out.insert("author".into(), inst.author.clone());
                out.insert("license".into(), json!(inst.license));
                out.insert("tags".into(), inst.tags.clone());
                out.insert("minCatalogVersion".into(), inst.min_catalog_version.clone());
                out.insert("sha256".into(), json!(inst.sha256));
                out.insert("bytes".into(), json!(inst.bytes));
                out.insert("recipe".into(), inst.recipe.clone());
                put(&mut out, "sampleData", inst.recipe.get("sampleData"));
                out.insert("surface".into(), expanded.surface.unwrap_or(Value::Null));
                out.insert("updateRequired".into(), json!(expanded.update_required));
                out.insert("compatibility".into(), expanded.compatibility.to_value());
                out.insert("fallbackText".into(), json!(expanded.fallback_text));
                out.insert("installed".into(), json!(true));
                out.insert("installedVersion".into(), json!(inst.version));
                out.insert("installedSha256".into(), json!(inst.sha256));
                out.insert("identicalInstalled".into(), json!(true));
                out.insert("updateAvailable".into(), json!(false));
                out.insert("delisted".into(), json!(inst.source == "marketplace"));
                return Ok(Value::Object(out));
            }
            refuse!("Recipe \"{id_text}\"{at} was not found in the Marketplace.");
        }

        matching.retain(|entry| !entry.revoked);
        if matching.is_empty() {
            refuse!("Recipe \"{id_text}\"{at} has been revoked in the Marketplace.");
        }
        matching.sort_by(|a, b| compare_semver(&b.version, &a.version));
        let entry = matching[0].clone();
        let verified = self.verified_asset(&entry).await?;
        let expanded = expand_recipe_to_preview_surface(&verified.recipe, &options)?;
        let inst = self.read_installed_recipe(&entry.id);
        let identical = inst.as_ref().is_some_and(|inst| inst.sha256 == verified.sha256);

        self.prune_tokens();
        let mut review_token = Value::Null;
        let mut expires_at = Value::Null;
        if !expanded.update_required {
            let created = (self.now)();
            let token = format!("rvw_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<24>()));
            expires_at = json!(created + REVIEW_TOKEN_TTL_MS);
            review_token = json!(token);
            self.tokens.lock().push((
                token,
                Token {
                    host_id: self.host_id(),
                    actor: actor.to_owned(),
                    id: entry.id.clone(),
                    version: entry.version.clone(),
                    sha256: verified.sha256.clone(),
                    bytes: verified.bytes,
                    raw_bytes: verified.raw_bytes.clone(),
                    entry: entry.clone(),
                    recipe: verified.recipe.clone(),
                    expires_at: created + REVIEW_TOKEN_TTL_MS,
                },
            ));
        }
        let mut out = Map::new();
        out.insert("reviewToken".into(), review_token);
        out.insert("expiresAt".into(), expires_at);
        out.insert("hostId".into(), json!(self.host_id()));
        out.insert("actor".into(), json!(actor));
        out.insert("id".into(), json!(entry.id));
        out.insert("version".into(), json!(entry.version));
        out.insert("title".into(), json!(entry.title));
        out.insert("description".into(), json!(entry.description));
        out.insert("author".into(), entry.author.clone());
        out.insert("license".into(), json!(entry.license));
        out.insert("tags".into(), json!(entry.tags));
        out.insert("minCatalogVersion".into(), json!(entry.min_catalog_version));
        out.insert("sha256".into(), json!(verified.sha256));
        out.insert("bytes".into(), json!(verified.bytes));
        out.insert("recipe".into(), verified.recipe.clone());
        put(&mut out, "sampleData", verified.recipe.get("sampleData"));
        out.insert("surface".into(), expanded.surface.unwrap_or(Value::Null));
        out.insert("updateRequired".into(), json!(expanded.update_required));
        out.insert("compatibility".into(), expanded.compatibility.to_value());
        out.insert("fallbackText".into(), json!(expanded.fallback_text));
        out.insert("installed".into(), json!(inst.is_some()));
        out.insert("installedVersion".into(), json!(inst.as_ref().map(|inst| &inst.version)));
        out.insert("installedSha256".into(), json!(inst.as_ref().map(|inst| &inst.sha256)));
        out.insert("identicalInstalled".into(), json!(identical));
        out.insert("updateAvailable".into(), json!(inst.is_some() && !identical));
        out.insert("delisted".into(), json!(false));
        Ok(Value::Object(out))
    }

    /// `market.recipeInstall`: commits the exact bytes that were reviewed, once the live catalog
    /// still lists them unchanged. Installing what is already there changes nothing.
    pub async fn install(&self, review_token: &Value, opts: &Value, actor: &str) -> Result<Value> {
        let Some(token) = review_token.as_str().filter(|token| token.starts_with("rvw_")) else {
            refuse!("Preview the recipe first to obtain a valid review token.")
        };
        self.prune_tokens();
        let record = self.tokens.lock().iter().find(|(held, _)| held == token).map(|(_, record)| record.clone());
        let Some(record) = record else { refuse!("That recipe preview expired or is no longer valid. Preview the recipe again.") };
        let caller = if actor.is_empty() { "owner" } else { actor };
        if record.host_id != self.host_id() {
            refuse!("That review token belongs to a different host. Preview the recipe on this host first.");
        }
        if record.actor != caller {
            refuse!("That review token was issued for a different person. Preview the recipe yourself first.");
        }
        if let Some(expected) = opts.get("expectedHostId").filter(|expected| bk_base::json::truthy(expected))
            && expected.as_str() != Some(self.host_id().as_str())
        {
            refuse!("Selected host mismatch. Preview the recipe on the target host first.");
        }

        // The live catalog is asked again, so a revoked or changed recipe is refused before it is written.
        let live = self.fetch_catalog(true).await?;
        let Some(entry) = live.recipes.iter().find(|entry| entry.id == record.id && entry.version == record.version).filter(|entry| !entry.revoked) else {
            self.forget(token);
            refuse!("This recipe was revoked or removed from the Marketplace since your preview.")
        };
        if entry.asset.sha256 != record.sha256 || entry.asset.bytes != record.bytes as u64 {
            self.forget(token);
            refuse!("This recipe's digest changed since your preview. Preview the updated recipe again.");
        }
        let host = json!(self.host_catalog_version);
        let compat = check_recipe_compatibility(record.recipe.at("minCatalogVersion"), Some(&host), Some(&host));
        if !compat.host_supported {
            refuse!("{}", compat.reason);
        }
        if sha256_hex(&record.raw_bytes) != record.sha256 {
            self.forget(token);
            refuse!("Reviewed recipe bytes failed integrity verification.");
        }

        let existing = self.read_installed_recipe(&record.id);
        if let Some(existing) = existing.as_ref().filter(|existing| existing.sha256 == record.sha256) {
            self.forget(token);
            return Ok(
                json!({ "status": "unchanged", "unchanged": true, "id": record.id, "version": record.version, "sha256": record.sha256, "bytes": record.bytes, "path": existing.path }),
            );
        }

        let (recipe_path, meta_path, _) = paths(&self.recipes_dir, &json!(record.id))?;
        write_atomic(&recipe_path, &record.raw_bytes, true)?;
        let meta = json!({
            "source": "marketplace", "id": record.id, "version": record.version, "sha256": record.sha256, "bytes": record.bytes,
            "license": record.entry.license, "origin": self.origin, "installedAt": time::iso((self.now)()),
        });
        write_atomic(&meta_path, format!("{}\n", js::stringify_indented(&meta, 2)).as_bytes(), true)?;
        self.forget(token);
        Ok(json!({
            "status": if existing.is_some() { "updated" } else { "installed" }, "unchanged": false, "id": record.id, "version": record.version,
            "sha256": record.sha256, "bytes": record.bytes, "path": recipe_path.to_string_lossy(),
        }))
    }

    /// `market.recipeUninstall`: takes a recipe out of the folder. Cards already drawn keep their surfaces.
    pub fn uninstall(&self, id: &Value, actor: &str) -> Result<Value> {
        if parse_recipe_id(id).is_none() {
            refuse!("Invalid recipe id \"{}\".", js::string(id));
        }
        if actor != "owner" {
            refuse!("Only the owner can uninstall a recipe.");
        }
        let id_text = id.as_str().unwrap_or_default();
        if is_local_recipe_id(id_text) {
            let preferences = self.library.read_recipe_settings(id_text)?;
            if preferences.binding.as_ref().is_some_and(bk_base::json::truthy) {
                self.library.write_recipe_preferences(id_text, &preferences.to_value())?;
            }
            if self.library.uninstall_local_recipe(id_text)? {
                return Ok(json!({ "id": id_text, "removed": true }));
            }
        }
        let (recipe_path, meta_path, flat_path) = paths(&self.recipes_dir, id)?;
        let mut removed = false;
        for target in [&recipe_path, &meta_path] {
            if target.exists() {
                let _ = fs::remove_file(target);
                removed = true;
            }
        }
        if !removed
            && flat_path.exists()
            && let Some(parsed) = fs::read(&flat_path).ok().and_then(|bytes| crate::jsfmt::js_parse(&String::from_utf8_lossy(&bytes)).ok())
            && parsed.text("id") == Some(id_text)
        {
            let _ = fs::remove_file(&flat_path);
            removed = true;
        }
        Ok(json!({ "id": id_text, "removed": removed }))
    }

    /// Prepares the review bundle of a local recipe (`recipe_library` op `publish`). Nothing is
    /// uploaded, and nothing is marked published, before the owner confirms.
    pub fn prepare_publish(&self, id: &str, license: Option<&str>, destination: Option<&str>) -> Result<Value> {
        let Some(inst) = self.read_installed_recipe(id) else { refuse!("Local recipe \"{id}\" was not found in {}.", self.recipes_dir.display()) };
        let bundle = build_recipe_publish_review_bundle(
            &inst.recipe,
            license.unwrap_or("MIT"),
            destination.unwrap_or("botkins-marketplace"),
            self.host_catalog_version,
        )?;
        Ok(json!({ "status": "awaiting_confirmation", "published": false, "reviewBundle": bundle }))
    }

    /// Stages (or hands on) a publish the owner confirmed, for the exact bundle they reviewed. It never
    /// says `published: true`: that is for the signed catalog to say once it serves the recipe.
    pub async fn submit_confirmed_publish(&self, bundle: &Value, owner_confirmed: bool, confirmed_sha256: &str) -> Result<Value> {
        if !owner_confirmed {
            refuse!("Publishing a recipe requires explicit owner confirmation in trusted UI.");
        }
        let (Some(public_json), Some(bundle_sha)) = (bundle.text("publicJson"), bundle.text("sha256")) else {
            refuse!("A prepared recipe review bundle is required.")
        };
        let recomputed = sha256_hex(public_json.as_bytes());
        if recomputed != bundle_sha || (!confirmed_sha256.is_empty() && confirmed_sha256 != recomputed) {
            refuse!("Recipe bytes changed after review. Prepare a fresh publish review bundle.");
        }
        let submission_id = format!("sub_{}", &bk_base::uuid().replace('-', "")[..16]);
        let mut record = Map::new();
        record.insert("submissionId".into(), json!(submission_id));
        record.insert("status".into(), json!("submitted"));
        record.insert("published".into(), json!(false));
        for key in ["id", "version", "author", "license", "destination", "targetPath"] {
            put(&mut record, key, bundle.get(key));
        }
        record.insert("sha256".into(), json!(recomputed));
        put(&mut record, "bytes", bundle.get("bytes"));
        record.insert("submittedAt".into(), json!(time::iso((self.now)())));
        record.insert("publicJson".into(), json!(public_json));
        let record = Value::Object(record);

        let summary = |extra: Option<(&str, Value)>, id: String, message: &str| {
            let mut out = Map::new();
            out.insert("submissionId".into(), json!(id));
            out.insert("status".into(), json!("submitted"));
            out.insert("published".into(), json!(false));
            put(&mut out, "id", record.get("id"));
            put(&mut out, "version", record.get("version"));
            put(&mut out, "targetPath", record.get("targetPath"));
            out.insert("sha256".into(), json!(recomputed));
            if let Some((key, value)) = extra {
                out.insert(key.into(), value);
            }
            out.into_iter().chain([("message".to_owned(), json!(message))]).collect::<Map>()
        };
        if let Some(submit) = &self.submit_publish {
            let remote = submit.submit(record.clone()).await?;
            let id = remote.text("submissionId").filter(|id| !id.is_empty()).map_or(submission_id, str::to_owned);
            let extra = remote.get("prUrl").filter(|url| bk_base::json::truthy(url)).map(|url| ("prUrl", url.clone()));
            return Ok(Value::Object(summary(
                extra,
                id,
                "Submission queued for review. This recipe is not published until merged and served by the signed Marketplace catalog.",
            )));
        }
        let staged = self.recipes_dir.join(".submissions").join(format!("{submission_id}.json"));
        write_atomic(&staged, format!("{}\n", js::stringify_indented(&record, 2)).as_bytes(), true)?;
        let extra = Some(("stagedPath", json!(staged.to_string_lossy())));
        Ok(Value::Object(summary(
            extra,
            submission_id,
            "Submission bundle staged locally. Submit a PR adding targetPath to botkins-marketplace; this recipe is not published until served by the signed catalog.",
        )))
    }
}
