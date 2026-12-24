//! `plugin-catalog.mjs` and `catalog-v2.mjs` against what Node answers.

mod common;

use bk_base::{Json, Value, js, json};
use bk_plugins::plugin_catalog::inspect_plugin;
use bk_plugins::util::v8_json_error;
use common::{golden, same};

#[test]
fn a_text_that_is_not_json_is_refused_in_the_words_of_v8() {
    let golden = golden("catalog");
    let mut wrong = Vec::new();
    for case in golden.list("jsonErrors") {
        let text = case.text("text").unwrap();
        let said = v8_json_error(text);
        if said != case.text("message").unwrap() {
            wrong.push(format!("{text:?}\n   rust: {said}\n   node: {}", case.text("message").unwrap()));
        }
    }
    assert!(wrong.is_empty(), "{} differ:\n{}", wrong.len(), wrong.join("\n"));
}

/// Where the folders of a case are made: the same place as the generator made them, since a plugin's place is part of what is read of it.
const ROOT: &str = "/tmp/bk-plugins-golden-catalog";

fn lay(dir: &std::path::Path, files: &Value, links: &Value) {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).unwrap();
    for (name, content) in files.as_object().unwrap() {
        if name == "@@many" {
            for index in 0..content.as_u64().unwrap() {
                let path = dir.join(format!("m/{index}.txt"));
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, "x").unwrap();
            }
            continue;
        }
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, common::expand(content)).unwrap();
    }
    // Windows gives no link to a person who is not set up to make one: a case with links says something else there.
    #[cfg(unix)]
    if let Some(links) = links.as_object() {
        for (name, target) in links {
            let path = dir.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(target.as_str().unwrap(), path).unwrap();
        }
    }
    #[cfg(not(unix))]
    let _ = links;
}

/// A place written as `<root>`.
fn placed(value: &Value, roots: &[String]) -> Value {
    let mut text = js::stringify(value);
    let mut roots = roots.to_vec();
    roots.sort_by_key(|root| std::cmp::Reverse(root.len()));
    for root in roots {
        text = text.replace(&root, "<root>");
    }
    serde_json::from_str(&text).unwrap()
}

#[cfg_attr(windows, ignore = "recorded on a Mac: modes, links and digests of Unix paths")]
#[test]
fn a_plugin_folder_is_read_and_described_as_node_does() {
    let golden = golden("catalog");
    let base = std::path::PathBuf::from(ROOT).join("inspect");
    let _ = std::fs::remove_dir_all(&base);
    for case in golden.list("inspect") {
        let name = case.text("name").unwrap();
        let dir = base.join(name);
        lay(&dir, case.at("files"), case.at("links"));
        #[cfg(unix)]
        for exec in case.list("exec") {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(dir.join(exec.as_str().unwrap()), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let out = match inspect_plugin(&Value::from(dir.to_string_lossy().into_owned())) {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "error": error.message() }),
        };
        let real = format!("/private{}", dir.display());
        same(&format!("inspect {name}"), &placed(&out, &[dir.to_string_lossy().into_owned(), real]), case.at("out"));
    }
}

mod scenario {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::{Arc, Mutex};

    use async_trait::async_trait;
    use bk_base::{Error, Json, Result, Value, js, json};
    use bk_plugins::plugin_catalog::{PluginCatalog, Record, Templates};
    use bk_plugins::plugin_sources::{Fetch, Reply};

    use super::{ROOT, common, lay, placed};
    use crate::common::{expand_deep, golden, same, shrink};

    /// A network that answers from a table, and says what it was asked.
    struct Table {
        entries: Mutex<HashMap<String, Value>>,
        calls: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl Fetch for Table {
        async fn get(&self, url: &str, accept_json: bool, etag: Option<&str>, _limit: u64) -> Result<Reply> {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            let note =
                format!("{url}{} [{}]", etag.map(|etag| format!(" [if-none-match {etag}]")).unwrap_or_default(), if accept_json { "json" } else { "bytes" });
            self.calls.lock().unwrap().push(note);
            let entry = self.entries.lock().unwrap().get(url).cloned();
            let Some(entry) = entry else { return Ok(Reply { status: 404, etag: None, content_length: None, location: None, body: Vec::new() }) };
            if let Some(status) = entry.whole("status") {
                let location = entry.text("location").map(str::to_owned);
                return Ok(Reply { status: status as u16, etag: None, content_length: None, location, body: Vec::new() });
            }
            let wanted = entry.text("etag");
            if wanted.is_some() && wanted == etag {
                return Ok(Reply { status: 304, etag: wanted.map(str::to_owned), content_length: None, location: None, body: Vec::new() });
            }
            let body = match entry.at("body") {
                Value::String(text) => text.clone(),
                long if long.get("pad").is_some() => common::expand(long),
                other => js::stringify(other),
            };
            Ok(Reply { status: 200, etag: wanted.map(str::to_owned), content_length: Some(body.len() as f64), location: None, body: body.into_bytes() })
        }
    }

    /// The template files, answered from what Node answered; the templates that come with the app are kept as they are.
    struct Parsed(Value);

    impl Templates for Parsed {
        fn parse_file(&self, text: &str, versions: &[i64]) -> Result<Value> {
            for case in self.0.list("parse") {
                let kept: Vec<i64> = case.list("versions").iter().filter_map(Value::as_i64).collect();
                if case.text("text") == Some(text) && kept == versions {
                    return match case.at("out").get("error") {
                        Some(error) => Err(Error::new(error.as_str().unwrap_or_default())),
                        None => Ok(case.at("out").at("ok").clone()),
                    };
                }
            }
            panic!("no answer for the template file {text:?} {versions:?}");
        }
        fn fields(&self, data: &Value) -> Result<Value> {
            let mut out = json!({ "name": data.at("name"), "role": data.at("role"), "summary": if bk_base::json::truthy(data.at("summary")) { Value::from(js::trim(data.text("summary").unwrap_or_default())) } else { Value::from("") }, "instructions": data.at("instructions") });
            for key in ["look", "bundle", "requires"] {
                if data.get(key).is_some() {
                    out[key] = data.at(key).clone();
                }
            }
            Ok(out)
        }
    }

    fn github(entries: &mut HashMap<String, Value>, repo: &Value) {
        let (name, git_ref, sha) = (repo.text("repo").unwrap(), repo.text("ref").unwrap(), repo.text("sha").unwrap());
        let files = repo.at("files").as_object().unwrap();
        entries.insert(format!("https://api.github.com/repos/{name}/commits/{git_ref}"), json!({ "body": { "sha": sha } }));
        let mut paths: Vec<&String> = files.keys().collect();
        paths.sort_by(|a, b| bk_plugins::util::cmp_utf16(a, b));
        let mut tree: Vec<Value> = paths
            .iter()
            .map(|path| json!({ "path": path, "type": "blob", "mode": repo.at("modes").get(path.as_str()).cloned().unwrap_or_else(|| Value::from("100644")) }))
            .collect();
        tree.push(json!({ "path": "plugins", "type": "tree" }));
        entries.insert(format!("https://api.github.com/repos/{name}/git/trees/{sha}?recursive=1"), json!({ "body": { "tree": tree } }));
        for (path, body) in files {
            entries.insert(format!("https://raw.githubusercontent.com/{name}/{sha}/{path}"), json!({ "body": body }));
            entries.insert(format!("https://raw.githubusercontent.com/{name}/{git_ref}/{path}"), json!({ "body": body }));
        }
    }

    fn tree(folder: &Path) -> Value {
        fn visit(dir: &Path, prefix: &str, out: &mut Vec<(String, String)>) {
            let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            for name in names {
                let path = dir.join(&name);
                let info = std::fs::symlink_metadata(&path).unwrap();
                #[cfg(unix)]
                let mode = format!("{:o}", std::os::unix::fs::PermissionsExt::mode(&info.permissions()) & 0o777);
                #[cfg(not(unix))]
                let mode = String::from(if info.is_dir() { "755" } else { "644" });
                if info.is_dir() {
                    out.push((format!("{prefix}{name}/"), mode));
                    visit(&path, &format!("{prefix}{name}/"), out);
                } else {
                    out.push((format!("{prefix}{name}"), mode));
                }
            }
        }
        let mut rows = Vec::new();
        visit(folder, "", &mut rows);
        Value::Object(rows.into_iter().map(|(name, mode)| (name, Value::from(mode))).collect())
    }

    fn outcome(result: Result<Value>) -> Value {
        match result {
            Ok(Value::Null) => json!({}),
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "error": error.message() }),
        }
    }

    async fn call(catalog: &PluginCatalog, method: &str, args: &[Value]) -> Value {
        let arg = |index: usize| args.get(index).cloned().unwrap_or(Value::Null);
        let result = match method {
            "marketplaces" => catalog.marketplaces().await,
            "addMarketplace" => catalog.add_marketplace(&arg(0)).await,
            "removeMarketplace" => catalog.remove_marketplace(&arg(0)).await.map(|()| Value::Null),
            "browse" => catalog.browse(&arg(0)).await,
            "preview" => catalog.preview(&arg(0)).await,
            "materialize" => catalog.materialize(&arg(0), args.get(1).filter(|revision| !revision.is_null())).await,
            "agents" => catalog.agents(&arg(0)).await,
            "agentTemplate" => catalog.agent_template(&arg(0)).await,
            "addFolder" => catalog.add_folder(&arg(0)).await,
            "forgetFolder" => catalog.forget_folder(&arg(0)).await.map(|()| Value::Null),
            "refresh" => catalog.refresh().await,
            "pruneSnapshots" => catalog.prune_snapshots(arg(0).as_array().map(Vec::as_slice).unwrap_or_default()).await.map(|removed| json!(removed)),
            "warm" => catalog.warm().await.map(|()| Value::Null),
            other => panic!("no method {other}"),
        };
        let mut out = outcome(result);
        if matches!(method, "materialize" | "addFolder")
            && let Some(ok) = out.get_mut("ok")
        {
            let folder = PathBuf::from(ok.text("folder").unwrap());
            ok["snapshot"] = tree(&folder);
        }
        out
    }

    async fn v2(catalog: &PluginCatalog, op: &Value) -> Value {
        let run = async {
            let record: Record = catalog.v2_record(op.at("id")).await?;
            let index = PluginCatalog::plugin_index(&record);
            let templates = catalog.v2_templates(&record).await?;
            let counts: bk_base::Map = record
                .v2
                .as_ref()
                .map(|v2| {
                    v2.as_object()
                        .unwrap()
                        .iter()
                        .filter(|(key, _)| *key != "commit")
                        .map(|(key, list)| (key.clone(), Value::from(list.as_array().map_or(0, Vec::len))))
                        .collect()
                })
                .unwrap_or_default();
            let mut out = json!({
                "v2": record.v2.as_ref().map_or(Value::Null, |v2| json!({ "commit": v2.at("commit"), "counts": counts })),
                "index": index,
                "templates": templates,
            });
            if let Some(error) = &record.v2_error {
                out["v2Error"] = Value::from(error.as_str());
            }
            for path in op.list("files") {
                let read = catalog.v2_file(&record, path.as_str().unwrap(), 256 * 1024).await;
                out[format!("file {}", path.as_str().unwrap()).as_str()] = match read {
                    Ok(bytes) => Value::from(String::from_utf8_lossy(&bytes).into_owned()),
                    Err(error) => Value::from(error.message()),
                };
            }
            if let Some(name) = op.text("templateFile") {
                let entry = record.v2.as_ref().unwrap().list("templates").iter().find(|template| template.text("name") == Some(name)).unwrap().clone();
                out["templateFile"] = outcome(catalog.v2_template_file(&record, &entry).await);
            }
            Ok::<Value, Error>(out)
        };
        match run.await {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "error": error.message() }),
        }
    }

    /// Key order of the answer is part of it, so what is rebuilt is rebuilt in the order Node writes it.
    fn ordered_v2(value: &Value) -> Value {
        let Some(ok) = value.get("ok") else { return value.clone() };
        let mut out = bk_base::Map::new();
        for key in ["v2", "v2Error", "index", "templates"] {
            if let Some(found) = ok.get(key) {
                out.insert(key.to_owned(), found.clone());
            }
        }
        for (key, found) in ok.as_object().unwrap() {
            if !out.contains_key(key) && key != "templateFile" {
                out.insert(key.clone(), found.clone());
            }
        }
        if let Some(found) = ok.get("templateFile") {
            out.insert("templateFile".into(), found.clone());
        }
        json!({ "ok": out })
    }

    /// A marketplace that is being read again is listed as it was kept (`before`) or as it is now. One that is listed as it was
    /// counts as what Node said; anything else stays, and so differs.
    fn as_before_or_now(out: &mut Value, node: &Value, before: &Value) {
        let Some(rows) = out.get_mut("ok").and_then(Value::as_array_mut) else { return };
        for (row, now) in rows.iter_mut().zip(node.list("ok")) {
            let Some(kept) = before.list("marketplaces").iter().find(|kept| kept.at("id") == row.at("id")) else { continue };
            let as_it_was = ["name", "source", "builtIn", "count", "updatedAt", "error"].iter().all(|key| row.at(key) == kept.at(key));
            if as_it_was && now.at("id") == row.at("id") {
                *row = now.clone();
            }
        }
    }

    #[cfg_attr(windows, ignore = "recorded on a Mac: modes, links and digests of Unix paths")]
    #[tokio::test(flavor = "multi_thread")]
    async fn marketplaces_and_plugins_are_kept_as_node_keeps_them() {
        let golden = golden("catalog");
        let scenario = golden.at("scenario");
        let root = PathBuf::from(scenario.text("root").unwrap());
        assert_eq!(root, PathBuf::from(ROOT).join("scenario"));
        let _ = std::fs::remove_dir_all(&root);
        lay(&root, scenario.at("files"), &json!({}));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            for exec in scenario.list("exec") {
                std::fs::set_permissions(root.join(exec.as_str().unwrap()), std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let mut all: HashMap<String, Value> = HashMap::new();
        for repo in scenario.list("repos") {
            github(&mut all, repo);
        }
        for (url, spec) in scenario.at("urls").as_object().unwrap() {
            all.insert(url.clone(), spec.clone());
        }
        let table = Arc::new(Table { entries: Mutex::new(HashMap::new()), calls: Mutex::new(Vec::new()) });
        let clock = Arc::new(AtomicI64::new(1_000_000));
        let dir = root.join("catalog");
        let make = || {
            let clock = clock.clone();
            PluginCatalog::with_clock(
                &Value::from(dir.to_string_lossy().into_owned()),
                table.clone(),
                Arc::new(Parsed(scenario.clone())),
                Arc::new(move || clock.load(Ordering::SeqCst)),
            )
            .unwrap()
        };
        let mut catalog = make();
        let roots = [root.to_string_lossy().into_owned(), format!("/private{}", root.display())];
        let mut last_state = Value::Null;
        for (index, op) in scenario.list("ops").iter().enumerate() {
            table.calls.lock().unwrap().clear();
            let kind = op.text("op").unwrap();
            let mut out = None;
            match kind {
                "clock" => clock.store(op.whole("at").unwrap(), Ordering::SeqCst),
                "net" => {
                    if op.yes("all") {
                        table.entries.lock().unwrap().extend(all.clone());
                    }
                    for (url, spec) in op.at("set").as_object().into_iter().flatten() {
                        table.entries.lock().unwrap().insert(url.clone(), spec.clone());
                    }
                }
                "catalog" => catalog = make(),
                "saved" => {
                    std::fs::write(dir.join("catalog.json"), js::stringify(op.at("state"))).unwrap();
                    catalog = make();
                }
                "settle" => catalog.settled().await,
                "call" => {
                    let args: Vec<Value> = op.list("args").iter().map(expand_deep).collect();
                    let mut result = call(&catalog, op.text("method").unwrap(), &args).await;
                    if let Some(ok) = result.get("ok").cloned() {
                        result = if js::len(&js::stringify(&ok)) > 6000 { json!({ "ok": shrink(ok) }) } else { json!({ "ok": ok }) };
                    }
                    out = Some(placed(&result, &roots));
                }
                "v2" => out = Some(placed(&ordered_v2(&v2(&catalog, op).await), &roots)),
                other => panic!("no step {other}"),
            }
            let what = format!("step {index}: {} {}", kind, op.text("method").unwrap_or_default());
            let settles = scenario.list("ops").get(index + 1).is_some_and(|next| next.text("op") == Some("settle"));
            if let Some(mut out) = out {
                if settles && op.text("method") == Some("marketplaces") {
                    as_before_or_now(&mut out, op.at("out"), &last_state);
                }
                same(&what, &out, op.at("out"));
            }
            // What the call left to be read in the background is compared once it has been read.
            if settles {
                catalog.settled().await;
            }
            let mut calls = table.calls.lock().unwrap().clone();
            calls.sort();
            same(&format!("{what} fetched"), &json!(calls), op.at("calls"));
            let state = match std::fs::read_to_string(dir.join("catalog.json")) {
                Ok(text) => placed(&serde_json::from_str(&text).unwrap(), &roots),
                Err(_) => Value::Null,
            };
            let expected = if op.at("state") == "same" { last_state.clone() } else { op.at("state").clone() };
            same(&format!("{what} kept"), &state, &expected);
            last_state = state;
        }
        let _ = common::golden;
    }

    /// The JavaScript host writes in one step, so there the last write is always the newest. Here two can overlap.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn marketplaces_added_at_the_same_time_are_all_there_after_a_restart() {
        const COUNT: usize = 24;
        let root = PathBuf::from(ROOT).join("together");
        let _ = std::fs::remove_dir_all(&root);
        for index in 0..COUNT {
            let folder = root.join(format!("market-{index}/.claude-plugin"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("marketplace.json"), json!({ "name": format!("market-{index}"), "plugins": [] }).to_string()).unwrap();
        }
        let table = Arc::new(Table { entries: Mutex::new(HashMap::new()), calls: Mutex::new(Vec::new()) });
        // Which write comes last is chance, so it is tried more than once.
        for round in 0..20 {
            let make = || {
                let dir = Value::from(root.join(format!("catalog-{round}")).to_string_lossy().into_owned());
                PluginCatalog::with_clock(&dir, table.clone(), Arc::new(Parsed(Value::Null)), Arc::new(|| 1_000_000)).unwrap()
            };
            let catalog = make();
            let adding: Vec<_> = (0..COUNT)
                .map(|index| {
                    let (catalog, source) = (catalog.clone(), Value::from(root.join(format!("market-{index}")).to_string_lossy().into_owned()));
                    tokio::spawn(async move { catalog.add_marketplace(&source).await.map(|_| ()) })
                })
                .collect();
            for one in adding {
                one.await.unwrap().unwrap();
            }
            let listed = make().marketplaces().await.unwrap();
            let missing: Vec<String> = (0..COUNT)
                .map(|index| format!("market-{index}"))
                .filter(|id| !listed.as_array().unwrap().iter().any(|one| one.text("id") == Some(id)))
                .collect();
            assert!(missing.is_empty(), "round {round}, not kept: {missing:?}");
        }
    }
}

/// What the generator keeps for an undefined value.
fn defined(value: &Value) -> Option<&Value> {
    if value.get("undef").is_some() { None } else { Some(value) }
}

fn index_of(entries: &[Value]) -> bk_base::Map {
    entries.iter().map(|entry| (js::string(entry.at("name")), entry.clone())).collect()
}

#[test]
fn the_version_two_listings_are_read_as_node_reads_them() {
    use bk_plugins::catalog_v2::{compare_versions, reference, resolve_refs, resolve_requires, satisfies, v2_entries};
    let golden = golden("catalog");
    let v2 = golden.at("v2");
    for case in v2.list("entries") {
        let value = common::expand_deep(case.at("value"));
        let out = json!({ "ok": v2_entries(&value).unwrap_or(Value::Null) });
        let out = if case.at("out").get("len").is_some() { common::shrink(out) } else { out };
        same(&format!("v2 entries {}", js::stringify(case.at("value")).chars().take(80).collect::<String>()), &out, case.at("out"));
    }
    for case in v2.list("compare") {
        let difference = compare_versions(case.text("a").unwrap(), case.text("b").unwrap());
        let sign = if difference > 0.0 {
            1.0
        } else if difference < 0.0 {
            -1.0
        } else {
            0.0
        };
        assert_eq!(sign, case.at("out").as_f64().unwrap(), "{case}");
    }
    for case in v2.list("satisfies") {
        let text = |key: &str| defined(case.at(key)).and_then(Value::as_str);
        assert_eq!(satisfies(text("version"), text("range")), case.at("out").as_bool().unwrap(), "{case}");
    }
    for case in v2.list("reference") {
        let found = defined(case.at("text")).and_then(reference).map_or(Value::Null, |(name, range)| json!({ "name": name, "range": range }));
        same("reference", &found, case.at("out"));
    }
    for case in v2.list("resolveRefs") {
        let list = defined(case.at("list")).cloned().unwrap_or(Value::Null);
        let index = index_of(case.list("entries"));
        let out = match resolve_refs(&list, &index, case.text("kind").unwrap(), case.text("name").unwrap()) {
            Ok(found) => {
                json!({ "ok": found.into_iter().map(|(name, range, entry)| json!({ "name": name, "range": range, "entry": entry })).collect::<Vec<_>>() })
            }
            Err(error) => json!({ "error": error.message() }),
        };
        same("resolveRefs", &out, case.at("out"));
    }
    let plugins = index_of(v2.list("plugins"));
    for case in v2.list("resolveRequires") {
        let out = match resolve_requires(case.at("requires"), v2.at("listing"), &plugins, "cat") {
            Ok(found) => json!({ "ok": found }),
            Err(error) => json!({ "error": error.message() }),
        };
        same("resolveRequires", &out, case.at("out"));
    }
}

#[test]
fn a_kept_copy_is_the_reviewed_bytes_or_it_is_not() {
    use bk_plugins::plugin_files::{hash_files, read_local_files, snapshot_stamp, verify_snapshot};
    let folder = std::path::PathBuf::from(ROOT).join("verify");
    let _ = std::fs::remove_dir_all(&folder);
    std::fs::create_dir_all(folder.join("sub")).unwrap();
    std::fs::write(folder.join("a.txt"), "one").unwrap();
    std::fs::write(folder.join("sub/b.txt"), "two").unwrap();
    let revision = hash_files(&read_local_files(&folder, true).unwrap().files);
    assert_eq!(verify_snapshot(&folder, &revision), Some(true));
    assert_eq!(verify_snapshot(&folder, &"0".repeat(64)), Some(false));
    let stamp = snapshot_stamp(&folder).expect("a folder can be walked");
    assert_eq!(snapshot_stamp(&folder).as_deref(), Some(stamp.as_str()));
    std::fs::write(folder.join("sub/b.txt"), "tw0").unwrap();
    assert_eq!(verify_snapshot(&folder, &revision), Some(false));
    assert_ne!(snapshot_stamp(&folder).as_deref(), Some(stamp.as_str()));
    std::fs::write(folder.join("sub/b.txt"), "two").unwrap();
    assert_eq!(verify_snapshot(&folder, &revision), Some(true));
    std::fs::create_dir_all(folder.join(".GIT")).unwrap();
    assert_eq!(verify_snapshot(&folder, &revision), Some(false), "a .git entry is never the reviewed copy");
    std::fs::remove_dir_all(folder.join(".GIT")).unwrap();
    // Links and modes, as macOS and Linux have them.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::os::unix::fs::symlink("a.txt", folder.join("link")).unwrap();
        assert_eq!(verify_snapshot(&folder, &revision), Some(false), "a link is never the reviewed copy");
        std::fs::remove_file(folder.join("link")).unwrap();
        std::fs::set_permissions(folder.join("a.txt"), std::fs::Permissions::from_mode(0o000)).unwrap();
        // The check could not be done (no right to read): that says nothing about the copy. A process that may read anything can read it.
        let readable = std::fs::read(folder.join("a.txt")).is_ok();
        assert_eq!(verify_snapshot(&folder, &revision), if readable { Some(true) } else { None });
        std::fs::set_permissions(folder.join("a.txt"), std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    assert_eq!(verify_snapshot(&folder.join("missing"), &revision), Some(false));
    assert_eq!(snapshot_stamp(&folder.join("missing")), None);
    assert_eq!(snapshot_stamp(&folder.join("a.txt")), None);
}

#[tokio::test]
async fn the_program_reads_an_address_as_the_javascript_does() {
    use bk_plugins::plugin_sources::{Fetch, HttpFetch};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let log = log.clone();
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 4096];
                let read = socket.read(&mut buffer).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).into_owned();
                log.lock().unwrap().push(request.clone());
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let answer = match path.as_str() {
                    "/ok" => "HTTP/1.1 200 OK\r\ncontent-length: 5\r\netag: \"e1\"\r\nconnection: close\r\n\r\nhello".to_owned(),
                    "/same" => "HTTP/1.1 304 Not Modified\r\netag: \"e1\"\r\nconnection: close\r\n\r\n".to_owned(),
                    "/missing" => "HTTP/1.1 404 Not Found\r\ncontent-length: 4\r\nconnection: close\r\n\r\nnope".to_owned(),
                    "/moved" => "HTTP/1.1 302 Found\r\nlocation: /ok\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_owned(),
                    "/big" => format!("HTTP/1.1 200 OK\r\ncontent-length: 100\r\nconnection: close\r\n\r\n{}", "x".repeat(100)),
                    _ => "HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n".to_owned() + &"y".repeat(50),
                };
                let _ = socket.write_all(answer.as_bytes()).await;
            });
        }
    });
    let fetch = HttpFetch::new().unwrap();
    let url = |path: &str| format!("http://127.0.0.1:{port}{path}");
    let ok = fetch.get(&url("/ok"), true, Some("\"e0\""), 1000).await.unwrap();
    assert_eq!((ok.status, ok.etag.as_deref(), ok.body.as_slice()), (200, Some("\"e1\""), b"hello".as_slice()));
    let request = seen.lock().unwrap()[0].to_lowercase();
    assert!(request.contains("accept: application/vnd.github+json, application/json"), "{request}");
    assert!(request.contains("if-none-match: \"e0\""), "{request}");
    assert!(request.contains("user-agent: botkins-plugin-catalog/1.0"), "{request}");
    let plain = fetch.get(&url("/ok"), false, None, 1000).await.unwrap();
    assert!(seen.lock().unwrap()[1].to_lowercase().contains("accept: application/octet-stream"));
    assert_eq!(plain.body, b"hello");
    assert_eq!(fetch.get(&url("/same"), true, Some("\"e1\""), 1000).await.unwrap().status, 304);
    let missing = fetch.get(&url("/missing"), true, None, 1000).await.unwrap();
    assert_eq!((missing.status, missing.body.len()), (404, 0), "the body of a failure is not read");
    let moved = fetch.get(&url("/moved"), true, None, 1000).await.unwrap();
    assert_eq!((moved.status, moved.location.as_deref(), moved.body.len()), (302, Some("/ok"), 0), "a redirect is not followed here");
    let big = fetch.get(&url("/big"), false, None, 10).await.unwrap();
    assert!(big.content_length.is_some_and(|length| length > 10.0) && big.body.is_empty(), "an announced size over the limit is not read");
    assert_eq!(fetch.get(&url("/stream"), false, None, 10).await.unwrap_err().message(), "Remote plugin content exceeds the download limit.");
    assert_eq!(fetch.get("http://127.0.0.1:1/x", false, None, 10).await.unwrap_err().message(), "fetch failed");
}
