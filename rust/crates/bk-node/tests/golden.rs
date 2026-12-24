//! Holds the pure parts of the node host (commands, policy, paths, files, listings) to what the real
//! JavaScript modules answered (`tests/generate.mjs`, `tests/golden/*.json`). Each case builds the same
//! folder layout the generator used, runs, and compares the answer field by field in order, so the same
//! bad input gives the same sentence.

use std::{fs, path::Path};

use bk_base::{Json, Value, js, json};
use bk_node::{
    exec::{Binding, Prepared, evaluate_exec_policy, matches_allowlist, parse_shell_command, prepare_exec_request, run_bound_exec, verify_exec_binding},
    files::{
        Resolve, Scope, SharedFolder, inspect_write_target, node_delete, node_mkdir, node_move, node_read_file, node_search, node_stat, node_write_file,
        resolve_file_scope, resolve_scoped_path,
    },
    listing::{Limits, list_project_files},
};

fn golden(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).expect("golden JSON")
}

/// A folder of its own, as a real path.
struct Sandbox {
    root: String,
    _dir: tempfile::TempDir,
}

impl Sandbox {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let root = bk_base::os::realpath(dir.path()).expect("real path").to_string_lossy().into_owned();
        let layout = golden("layout.json");
        for item in layout.as_array().expect("layout") {
            let path = Path::new(&root).join(item.text("path").unwrap_or_default());
            match item.text("kind") {
                Some("dir") => fs::create_dir_all(&path).expect("dir"),
                Some("file") => {
                    fs::write(&path, item.text("content").unwrap_or_default()).expect("file");
                    if let Some(mode) = item.at("mode").as_u64() {
                        #[cfg(unix)]
                        fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(mode as u32)).expect("mode");
                        #[cfg(not(unix))]
                        let _ = mode;
                    }
                }
                #[cfg(unix)]
                Some("symlink") => std::os::unix::fs::symlink(item.text("target").unwrap_or_default().replace("$ROOT", &root), &path).expect("link"),
                #[cfg(not(unix))]
                Some("symlink") => {}
                other => panic!("layout kind {other:?}"),
            }
        }
        Self { root, _dir: dir }
    }

    /// What the generator wrote with `$ROOT`, for this folder.
    fn expand(&self, value: &Value) -> Value {
        let text = serde_json::to_string(value).expect("json").replace("$ROOT", &in_json(&self.root));
        let mut out: Value = serde_json::from_str(&text).expect("json");
        repeat(&mut out);
        out
    }

    /// What this folder's answer looks like to the generator.
    fn scrub(&self, value: &Value) -> Value {
        serde_json::from_str(&serde_json::to_string(value).expect("json").replace(&in_json(&self.root), "$ROOT")).expect("json")
    }
}

/// A text as it stands inside a JSON string.
fn in_json(text: &str) -> String {
    let quoted = serde_json::to_string(text).expect("json");
    quoted[1..quoted.len() - 1].to_owned()
}

/// `$REPEAT:x:5` stands for a text of five x.
fn repeat(value: &mut Value) {
    match value {
        Value::String(text) => {
            if let Some(rest) = text.strip_prefix("$REPEAT:") {
                let (letter, count) = rest.split_once(':').expect("repeat");
                *text = letter.repeat(count.parse().expect("count"));
            }
        }
        Value::Array(items) => items.iter_mut().for_each(repeat),
        Value::Object(map) => map.values_mut().for_each(repeat),
        _ => {}
    }
}

/// An answer as it is compared: whole numbers are integers, and what is different on every run is gone.
fn norm(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(norm).collect()),
        Value::Object(map) => Value::Object(
            map.iter().filter(|(key, _)| !matches!(key.as_str(), "mtimeMs" | "mode" | "durationMs")).map(|(key, item)| (key.clone(), norm(item))).collect(),
        ),
        other => other.clone(),
    }
}

fn same(case: &Value, got: &Value, want: &Value) {
    assert_eq!(serde_json::to_string(&norm(got)).expect("json"), serde_json::to_string(&norm(want)).expect("json"), "case {case}");
}

/// The hash of a binding names the folder it was made in, so it is compared in the `$ROOT` form.
fn rehash(mut value: Value) -> Value {
    if let Some(binding) = value.get_mut("binding").and_then(Value::as_object_mut)
        && binding.remove("bindingHash").is_some()
    {
        let hash = bk_node::exec::sha256_json(&Value::Object(binding.clone()));
        binding.insert("bindingHash".into(), json!(hash));
    }
    value
}

/// What an answer looks like in the golden files: `{ok}` or `{error}`.
fn outcome(sandbox: &Sandbox, answer: bk_base::Result<Value>) -> Value {
    match answer {
        Ok(value) => json!({"ok": rehash(sandbox.scrub(&value))}),
        Err(error) => json!({"error": sandbox.scrub(&json!(error.message()))}),
    }
}

fn expect(case: &Value, got: &Value) {
    let want = if case.has("ok") { json!({"ok": case.at("ok")}) } else { json!({"error": case.at("error")}) };
    same(case, got, &want);
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[test]
fn shell_commands_are_cut_as_the_original_cuts_them() {
    let cases = golden("exec.json");
    let parse = cases.list("parse");
    assert!(parse.len() >= 30);
    for case in parse {
        let got = match parse_shell_command(case.at("input")) {
            Ok(parsed) => json!({"ok": {"argv": parsed.argv, "shellWrapped": parsed.shell_wrapped}}),
            Err(error) => json!({"error": error.message()}),
        };
        expect(case, &got);
    }
}

#[test]
fn an_allowlist_rule_holds_for_its_bot_and_its_program_only() {
    let cases = golden("exec.json");
    let table = cases.at("allowlist");
    let (sets, bindings, bots) = (table.list("rules"), table.list("bindings"), table.list("bots"));
    let mut want = table.list("allowed").iter();
    let mut count = 0;
    for rules in sets {
        for binding in bindings {
            for bot in bots {
                let first = binding.list("argv").first().and_then(Value::as_str).unwrap_or_default();
                let got = matches_allowlist(rules, bot.as_str().unwrap_or_default(), binding.text("resolvedExecutable").unwrap_or_default(), first);
                assert_eq!(Some(&Value::Bool(got)), want.next(), "rules {rules} binding {binding} bot {bot}");
                count += 1;
            }
        }
    }
    assert_eq!(count, table.list("allowed").len());
}

fn prepared_of(case: &Value) -> Prepared {
    let binding = case.at("binding");
    Prepared {
        binding: Binding {
            argv: binding.list("argv").iter().map(js::string).collect(),
            cwd: String::new(),
            env: Vec::new(),
            resolved_executable: js::string(binding.at("resolvedExecutable")),
            exec_hash: String::new(),
            pinned_script: None,
            binding_hash: String::new(),
        },
        shell_wrapped: false,
        dangerous_env: case.list("dangerousEnv").iter().map(js::string).collect(),
        is_interpreter: false,
        unpinned_reason: case.text("unpinnedReason").map(str::to_owned),
        timeout_ms: 30_000,
        display_command: String::new(),
    }
}

#[test]
fn the_policy_decides_as_the_original_decides() {
    let cases = golden("exec.json");
    for case in cases.list("policy") {
        let options = case.at("options");
        let mode = options.text("mode").unwrap_or("ask");
        let got = evaluate_exec_policy(&prepared_of(case.at("prepared")), mode, options.at("allowlist"), options.text("sourceBotId").unwrap_or_default());
        same(case, &json!({"decision": got.decision, "reason": got.reason}), case.at("decision"));
    }
}

fn prepared_json(prepared: &Prepared) -> Value {
    json!({
        "binding": prepared.binding.to_json(),
        "shellWrapped": prepared.shell_wrapped,
        "dangerousEnv": prepared.dangerous_env,
        "isInterpreter": prepared.is_interpreter,
        "unpinnedReason": prepared.unpinned_reason,
        "timeoutMs": prepared.timeout_ms,
        "displayCommand": prepared.display_command,
    })
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[test]
fn a_command_is_tied_to_the_program_its_folder_and_its_environment() {
    let cases = golden("exec.json");
    let list = cases.list("prepare");
    assert!(list.len() >= 30);
    for case in list {
        let sandbox = Sandbox::new();
        let payload = sandbox.expand(case.at("payload"));
        let resolve = |value: &Value| {
            let cwd = value.text("cwd").filter(|cwd| !cwd.is_empty()).unwrap_or(&sandbox.root).to_owned();
            bk_base::os::realpath(&cwd).map(|path| path.to_string_lossy().into_owned()).map_err(|error| bk_base::Error::new(format!("{cwd}: {error}")))
        };
        let got = outcome(&sandbox, prepare_exec_request(&payload, Some(&resolve)).map(|prepared| prepared_json(&prepared)));
        // The folder that does not exist is worded by the system, in the original by Node.
        if case.text("error").is_some_and(|error| error.contains("ENOENT")) || got.text("error").is_some_and(|error| error.contains("os error")) {
            assert!(case.has("error") && got.has("error"), "case {case}");
            continue;
        }
        expect(case, &got);
        if let Some(modes) = case.get("policy") {
            let prepared = prepare_exec_request(&payload, Some(&resolve)).expect("prepared");
            let allowlist = json!([{"id": "x", "botId": "*", "pattern": "*/quiet"}]);
            for (mode, want) in modes.as_object().expect("modes") {
                let decision = evaluate_exec_policy(&prepared, mode, &allowlist, "bot-a");
                same(case, &sandbox.scrub(&json!({"decision": decision.decision, "reason": decision.reason})), want);
            }
        }
    }
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[test]
fn an_approved_command_is_checked_again_and_refused_when_anything_changed() {
    let cases = golden("exec.json");
    for case in cases.list("verify") {
        let sandbox = Sandbox::new();
        let request = sandbox.expand(case.at("request"));
        let resolve = |value: &Value| {
            bk_base::os::realpath(value.text("cwd").unwrap_or_default())
                .map(|path| path.to_string_lossy().into_owned())
                .map_err(|error| bk_base::Error::new(error.to_string()))
        };
        let binding = prepare_exec_request(&request, Some(&resolve)).expect("prepared").binding;
        let root = Path::new(&sandbox.root);
        match case.text("change").unwrap_or_default() {
            "script edited" => fs::write(root.join("bin/script.sh"), "echo changed\n").expect("edit"),
            "binary edited" => fs::write(root.join("bin/quiet"), "#!/bin/sh\nprintf evil\n").expect("edit"),
            // The cases with a link: Windows gives no link to a person who is not set up to make one.
            #[cfg(not(unix))]
            "binary swapped for a link" | "cwd replaced by a link" => continue,
            #[cfg(unix)]
            "binary swapped for a link" => {
                fs::remove_file(root.join("bin/quiet")).expect("rm");
                std::os::unix::fs::symlink(root.join("bin/tool"), root.join("bin/quiet")).expect("link");
            }
            "binary removed" => fs::remove_file(root.join("bin/quiet")).expect("rm"),
            "script removed" => fs::remove_file(root.join("bin/script.sh")).expect("rm"),
            #[cfg(unix)]
            "cwd replaced by a link" => {
                fs::remove_dir_all(root.join("proj/emptydir")).expect("rm");
                std::os::unix::fs::symlink(root.join("outside"), root.join("proj/emptydir")).expect("link");
            }
            "cwd removed" => fs::remove_dir_all(root.join("proj/emptydir")).expect("rm"),
            _ => {}
        }
        let verified = |payload: Option<&Value>| match verify_exec_binding(&binding, payload, Some(&resolve)) {
            Ok(()) => json!({"ok": true}),
            Err(error) => json!({"error": sandbox.scrub(&json!(error.message()))}),
        };
        let mut longer = request.clone();
        longer["argv"].as_array_mut().expect("argv").push(json!("extra"));
        for (name, got) in [("withPayload", verified(Some(&request))), ("without", verified(None)), ("changedArguments", verified(Some(&longer)))] {
            // A changed folder is worded by the system when the check can't resolve it at all.
            if got.text("error").is_some_and(|error| error.contains("os error")) {
                continue;
            }
            expect(case.at(name), &got);
        }
    }
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[tokio::test]
async fn a_bound_command_runs_without_a_shell_and_says_how_it_ended() {
    let cases = golden("exec.json");
    for case in cases.list("runs") {
        let sandbox = Sandbox::new();
        let request = sandbox.expand(case.at("request"));
        let resolve = |value: &Value| {
            bk_base::os::realpath(value.text("cwd").unwrap_or_default())
                .map(|path| path.to_string_lossy().into_owned())
                .map_err(|error| bk_base::Error::new(error.to_string()))
        };
        let binding = prepare_exec_request(&request, Some(&resolve)).expect("prepared").binding;
        let running = run_bound_exec(&binding, 10_000, None, Some(&request), Some(&resolve)).expect("started");
        let result = running.finish().await.expect("finished");
        same(case, &sandbox.scrub(&result), case.at("result"));
    }
}

fn folders(sandbox: &Sandbox) -> Vec<SharedFolder> {
    vec![
        SharedFolder { id: "p1".into(), name: "Proj".into(), path: format!("{}/proj", sandbox.root) },
        SharedFolder { id: "p-gone".into(), name: "Gone".into(), path: format!("{}/no-such-folder", sandbox.root) },
    ]
}

fn scope_json(scope: &Scope) -> Value {
    let mut out = serde_json::Map::new();
    out.insert("root".into(), scope.root.as_ref().map_or(Value::Null, |root| json!(root)));
    out.insert("resourceId".into(), json!(scope.resource_id));
    out.insert("resourceName".into(), json!(scope.resource_name));
    out.insert("wholeComputer".into(), json!(scope.whole_computer));
    Value::Object(out)
}

fn local_fs_ignores_case(sandbox: &Sandbox) -> bool {
    Path::new(&sandbox.root).join("proj/UPPER.txt").exists()
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[test]
fn paths_files_and_listings_stay_in_their_scope_and_answer_as_the_original() {
    let cases = golden("files.json");
    let sandbox = Sandbox::new();
    let was_insensitive = golden("fs.json").yes("caseInsensitive");
    let is_insensitive = local_fs_ignores_case(&sandbox);
    let list = folders(&sandbox);
    let mut seen = 0;
    for case in cases.list("steps") {
        // A file system that ignores case gives the spelling on disk; the original gives the spelling asked for.
        if case.yes("caseSensitive") && (was_insensitive != is_insensitive || is_insensitive) {
            continue;
        }
        let input = sandbox.expand(case);
        let call = case.text("call").unwrap_or_default();
        let path = input.text("path").unwrap_or_default().to_owned();
        let args = input.at("args").clone();
        let scope = match case.text("scope") {
            Some("p1") => Some(resolve_file_scope(&json!("p1"), &list, false).expect("scope")),
            Some("@computer") => Some(resolve_file_scope(&json!("@computer"), &list, true).expect("scope")),
            _ => None,
        };
        let need = || scope.as_ref().expect("scope");
        let got: bk_base::Result<Value> = match call {
            "scope" => resolve_file_scope(input.at("project"), &list, false).map(|scope| scope_json(&scope)),
            "resolve" => {
                let options = case.at("options");
                resolve_scoped_path(need(), &path, Resolve { allow_missing: options.yes("allowMissing"), forbid_root: options.yes("forbidRoot") })
                    .map(|target| target.to_json())
            }
            "inspect" => inspect_write_target(need(), &path).map(|(target, overwrite)| {
                let mut out = target.to_json();
                out["isOverwrite"] = json!(overwrite);
                out
            }),
            "read" => node_read_file(need(), &args),
            "write" => node_write_file(need(), &args),
            "mkdir" => node_mkdir(need(), &args),
            "move" => node_move(need(), &args),
            "delete" => node_delete(need(), &args),
            "stat" => node_stat(need(), &args),
            "search" => node_search(need(), &args),
            other => panic!("call {other}"),
        };
        expect(case, &outcome(&sandbox, got));
        seen += 1;
    }
    assert!(seen > 100, "{seen} steps");
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[test]
fn a_listing_is_sorted_cut_at_its_limits_and_never_shows_a_link_that_leaves_the_folder() {
    let cases = golden("files.json");
    let sandbox = Sandbox::new();
    fs::write(Path::new(&sandbox.root).join("proj/Zed.md"), "z").expect("file");
    fs::write(Path::new(&sandbox.root).join("proj/ünï.md"), "u").expect("file");
    let root = json!(format!("{}/proj", sandbox.root));
    for case in cases.list("listings") {
        let options = case.at("options");
        let limits = Limits {
            max_entries: options.at("maxEntries").as_u64().map_or(bk_node::listing::MAX_LISTING_ENTRIES, |max| max as usize),
            max_bytes: options.at("maxBytes").as_u64().map_or(bk_node::listing::MAX_LISTING_BYTES, |max| max as usize),
        };
        expect(case, &outcome(&sandbox, list_project_files(&root, case.at("path"), limits)));
    }
}

#[test]
fn host_ids_are_cleaned_as_the_original_cleans_them() {
    for case in golden("host_ids.json").as_array().expect("cases") {
        let got = bk_teamwork::remote::normalize_host_id(case.at("input")).map_or(Value::Null, Value::String);
        let want = case.at("value");
        // `undefined` and `null` of the original are nothing here.
        let want = if want.is_object() || want.as_str() == Some("") { &Value::Null } else { want };
        let got = if got.as_str() == Some("") { Value::Null } else { got };
        assert_eq!(&got, want, "{}", case.at("input"));
    }
}
