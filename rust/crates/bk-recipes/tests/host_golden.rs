//! This computer's side of the recipe market, held to `recipe-market-host.mjs` on a real folder with a
//! fake market (`tests/golden/host.json.gz`): every answer, and every file left behind.

mod common;

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Value, js, time::with_now};
use bk_recipes::{
    market::{Fetched, Fut, MarketFetch, RECIPE_MARKET, Unreachable},
    market_host::{Computer, RecipeMarketHost, SubmitPublish},
};
use common::{apply, base, golden, hash, kind};
use parking_lot::Mutex;
use serde_json::json;

const NOW: i64 = 1_700_000_000_000;

#[derive(Default)]
struct World {
    files: HashMap<String, Vec<u8>>,
    host: String,
    workflows: Vec<Value>,
}

struct Market(Arc<Mutex<World>>);

impl MarketFetch for Market {
    fn get<'a>(&'a self, url: &'a str, _limit: usize) -> Fut<'a, Result<Fetched, Unreachable>> {
        Box::pin(async move {
            Ok(match self.0.lock().files.get(url) {
                Some(body) => Fetched { status: 200, url: Some(url.to_owned()), content_length: None, body: body.clone() },
                None => Fetched { status: 404, ..Fetched::default() },
            })
        })
    }
}

struct Here(Arc<Mutex<World>>);

impl Computer for Here {
    fn host_id(&self) -> String {
        self.0.lock().host.clone()
    }

    fn bot_ids(&self) -> Vec<String> {
        vec!["b1".into(), "b2".into()]
    }

    fn workflows(&self) -> Vec<Value> {
        self.0.lock().workflows.clone()
    }
}

struct Remote(Value);

impl SubmitPublish for Remote {
    fn submit(&self, _record: Value) -> Fut<'_, bk_base::Result<Value>> {
        Box::pin(async move { Ok(self.0.clone()) })
    }
}

fn listing(dir: &Path) -> BTreeMap<String, String> {
    fn walk(at: &Path, rel: &str, out: &mut BTreeMap<String, String>, staged: &regex::Regex) {
        let Ok(read) = fs::read_dir(at) else { return };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if entry.file_type().unwrap().is_dir() {
                walk(&entry.path(), &path, out, staged);
            } else {
                let shown = staged.replace(&path, "sub_X").into_owned();
                let content = if path.starts_with("a2ui-recipes/.submissions/") {
                    "staged".to_owned()
                } else {
                    hash(&String::from_utf8_lossy(&fs::read(entry.path()).unwrap()))
                };
                out.insert(shown, content);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, "", &mut out, &regex::Regex::new("sub_[0-9a-f]{16}").unwrap());
    out
}

/// What a result says once the places and the random parts of it are replaced as the generator does.
fn cleaned(value: Value, dir: &str) -> Value {
    match value {
        Value::String(text) => {
            let mut text = text.replace(dir, "<dir>");
            // Windows names a file in the folder with `\`, in both hosts, and the Mac's recorded answers with `/`: alone,
            // and inside an error's sentence.
            if cfg!(windows) {
                text = regex::Regex::new(r"<dir>(\\[^\\\s]+)+").unwrap().replace_all(&text, |path: &regex::Captures| path[0].replace('\\', "/")).into_owned();
            }
            let text = regex::Regex::new("sub_[0-9a-f]{16}").unwrap().replace(&text, "sub_X").into_owned();
            Value::String(regex::Regex::new("(rvw_|draft_)[A-Za-z0-9_-]{32}").unwrap().replace(&text, "${1}<token>").into_owned())
        }
        Value::Array(list) => Value::Array(list.into_iter().map(|item| cleaned(item, dir)).collect()),
        Value::Object(fields) => Value::Object(fields.into_iter().map(|(key, item)| (key, cleaned(item, dir))).collect()),
        other => other,
    }
}

fn recipe_of(spec: &Value) -> Value {
    if spec.get("b").is_some() { apply(base(spec.text("b").unwrap()), spec["o"].as_array().unwrap()) } else { spec.clone() }
}

fn outcome(result: bk_base::Result<Value>) -> Value {
    match result {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "err": error.message() }),
    }
}

#[test]
fn the_market_host_does_to_a_folder_what_javascript_does() {
    let vectors = golden("host");
    let key = kind(&vectors, "key");
    let run = kind(&vectors, "steps");
    let dir = tempfile::tempdir().unwrap();
    let shown_dir = dir.path().to_string_lossy().into_owned();
    let world = Arc::new(Mutex::new(World { host: "h1".into(), ..World::default() }));
    let clock = Arc::new(AtomicI64::new(NOW));
    let ticking = clock.clone();
    let mut assets: HashMap<String, Vec<u8>> = HashMap::new();
    for (url, text) in key["assets"].as_object().unwrap() {
        assets.insert(url.clone(), text.as_str().unwrap().as_bytes().to_vec());
    }
    let mut host = RecipeMarketHost::with(
        dir.path(),
        Arc::new(Here(world.clone())),
        Arc::new(Market(world.clone())),
        RECIPE_MARKET.to_owned(),
        key.text("publicKey").unwrap().to_owned(),
    )
    .with_clock(Arc::new(move || ticking.load(Ordering::SeqCst)));
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let (mut token, mut previewed, mut draft, mut sha, mut current) = (None::<String>, None::<String>, None::<String>, None::<String>, None::<String>);
    let mut bundle: Option<Value> = None;

    for (at, step) in run["steps"].as_array().unwrap().iter().enumerate() {
        let (spec, want) = (&step[0], &step[1]);
        let actor = spec.text("actor").unwrap_or("owner").to_owned();
        let now = clock.load(Ordering::SeqCst);
        let got: Value = with_now(now, || {
            runtime.block_on(async {
                match spec.text("op").unwrap() {
                    "catalog" => {
                        let mut files = assets.clone();
                        files.insert(format!("{RECIPE_MARKET}/v1/recipes/catalog.json"), spec.text("catalog").unwrap().as_bytes().to_vec());
                        world.lock().files = files;
                        json!({ "ok": null })
                    }
                    "advance" => {
                        clock.fetch_add(spec["ms"].as_i64().unwrap(), Ordering::SeqCst);
                        json!({ "ok": null })
                    }
                    "host" => {
                        world.lock().host = spec.text("id").unwrap().to_owned();
                        json!({ "ok": null })
                    }
                    "workflows" => {
                        let all = kind(&golden("drafts"), "workflows");
                        world.lock().workflows = vec![all["cases"][0][0].clone()];
                        json!({ "ok": null })
                    }
                    "list" => json!({ "ok": host.list(spec.get("opts").unwrap_or(&json!({}))).await }),
                    "preview" => {
                        let id = spec.get("id").cloned().unwrap_or(Value::Null);
                        let versions = spec.get("v").cloned().unwrap_or(Value::Null);
                        let result = host.preview(&id, &versions, spec.text("actor").unwrap_or("owner")).await.map(|mut review| {
                            if let Some(held) = review.text("reviewToken") {
                                token = Some(held.to_owned());
                            }
                            previewed = review.text("reviewToken").map(str::to_owned);
                            for key in ["recipe", "sampleData"] {
                                let part = review.get(key).cloned();
                                if let (Some(part), Some(fields)) = (part, review.as_object_mut()) {
                                    fields.insert(key.into(), Value::String(hash(&js::stringify(&part))));
                                }
                            }
                            if let Some(surface) = review.get("surface").filter(|surface| !surface.is_null()).cloned() {
                                let mut surface = surface;
                                if let Some(fields) = surface.as_object_mut() {
                                    fields.remove("createdAt");
                                    fields.remove("updatedAt");
                                }
                                review["surface"] = Value::String(hash(&js::stringify(&surface)));
                            }
                            review
                        });
                        outcome(result)
                    }
                    "install" => {
                        let given = match spec.get("token") {
                            Some(Value::String(text)) if text == "@last-token" => token.clone().map_or(Value::Null, Value::String),
                            Some(Value::String(text)) if text == "@last-preview" => previewed.clone().map_or(Value::Null, Value::String),
                            Some(other) => other.clone(),
                            None => Value::Null,
                        };
                        outcome(host.install(&given, spec.get("opts").unwrap_or(&json!({})), &actor).await)
                    }
                    "installed" => {
                        let list: Vec<Value> = host
                            .list_installed()
                            .into_iter()
                            .map(|inst| {
                                json!({
                                    "id": inst.id, "version": inst.version, "title": inst.title, "description": inst.description, "author": inst.author, "tags": inst.tags,
                                    "minCatalogVersion": inst.min_catalog_version, "sha256": inst.sha256, "bytes": inst.bytes, "path": inst.path, "source": inst.source,
                                    "license": inst.license, "installedAt": inst.installed_at, "recipe": hash(&js::stringify(&inst.recipe)),
                                })
                            })
                            .collect();
                        json!({ "ok": list })
                    }
                    "uninstall" => outcome(host.uninstall(&spec["id"], &actor)),
                    "draftPreview" => {
                        let text = js::stringify(&recipe_of(&spec["recipe"]));
                        outcome(host.draft_preview(&Value::String(text), &actor).map(|mut review| {
                            draft = review.text("reviewToken").map(str::to_owned);
                            sha = review.text("sha256").map(str::to_owned);
                            current = review.text("existingSha256").map(str::to_owned);
                            let envelope = review.at("envelope").clone();
                            review["envelope"] = Value::String(hash(&js::stringify(&envelope)));
                            review
                        }))
                    }
                    "draftInstall" => {
                        let mut options = spec.get("options").cloned().unwrap_or_else(|| json!({}));
                        match options.get("ifMatch").and_then(Value::as_str) {
                            Some("@last-sha") => options["ifMatch"] = json!(sha),
                            Some("@current") => match &current {
                                Some(held) => options["ifMatch"] = json!(held),
                                None => {
                                    options.as_object_mut().unwrap().remove("ifMatch");
                                }
                            },
                            _ => {}
                        }
                        outcome(host.draft_install(draft.as_deref().unwrap_or_default(), &options, &actor))
                    }
                    "draftExport" => outcome(host.draft_export(&spec["id"], &actor).await.map(|recipe| Value::String(hash(&js::stringify(&recipe))))),
                    "raw" => {
                        let file = dir.path().join(spec.text("file").unwrap());
                        fs::create_dir_all(file.parent().unwrap()).unwrap();
                        fs::write(file, spec.text("text").map_or_else(|| js::stringify(&recipe_of(&spec["recipe"])), str::to_owned)).unwrap();
                        json!({ "ok": null })
                    }
                    "prepare" => {
                        let opts = spec.get("opts").cloned().unwrap_or_else(|| json!({}));
                        outcome(host.prepare_publish(spec.text("id").unwrap(), opts.text("license"), opts.text("destination")).map(|mut prepared| {
                            bundle = Some(prepared["reviewBundle"].clone());
                            for key in ["publicJson", "componentText", "sampleData"] {
                                let part = prepared["reviewBundle"][key].clone();
                                let text = part.as_str().map_or_else(|| js::stringify(&part), str::to_owned);
                                prepared["reviewBundle"][key] = Value::String(hash(&text));
                            }
                            prepared
                        }))
                    }
                    "submit" => {
                        let given = match spec.get("bundle") {
                            Some(Value::String(text)) if text == "@prepared" => bundle.clone().unwrap_or(Value::Null),
                            Some(other) => other.clone(),
                            None => Value::Null,
                        };
                        let confirmed = match spec.get("sha") {
                            Some(Value::String(text)) if text == "@bundle-sha" => bundle.as_ref().and_then(|b| b.text("sha256")).unwrap_or_default().to_owned(),
                            Some(Value::String(text)) => text.clone(),
                            _ => String::new(),
                        };
                        host.set_submit(spec.get("remote").map(|remote| Arc::new(Remote(remote.clone())) as Arc<dyn SubmitPublish>));
                        let result = outcome(host.submit_confirmed_publish(&given, spec.get("confirmed") == Some(&Value::Bool(true)), &confirmed).await);
                        host.set_submit(None);
                        result
                    }
                    other => panic!("{other}"),
                }
            })
        });
        assert_eq!(cleaned(got, &shown_dir), cleaned(want.clone(), &shown_dir), "step {at}: {spec}");
    }
    assert_eq!(serde_json::to_value(listing(dir.path())).unwrap(), run["files"], "files left behind");
}
