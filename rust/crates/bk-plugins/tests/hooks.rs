//! `hooks.mjs` against what Node answers: what is saved, how conditions match, and a store run through scripted operations.

#![cfg(unix)]

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use async_trait::async_trait;
use bk_base::json::{Json, number};
use bk_base::{Map, Value, js, json};
use bk_plugins::hooks::{self as hk, HookHandlers, Hooks, HooksHost, ProcessRunner};
use bk_plugins::process::{HookOptions, HookRun};
use bk_plugins::runtime::{SharedStops, new_stops};
use bk_plugins::util::cmp_utf16;
use common::{expand_deep, golden, same, shrink};
use regex::Regex;

fn answer(result: bk_base::Result<Value>) -> Value {
    match result {
        Ok(value) => json!({ "ok": shrink(value) }),
        Err(error) => json!({ "error": error.message() }),
    }
}

#[test]
fn names_limits_and_saved_hooks() {
    let golden = golden("hooks");
    same("events", &json!(hk::hook_events()), golden.at("events"));
    same("tool events", &json!(hk::TOOL_EVENTS), golden.at("toolEvents"));
    same("methods", &json!(hk::HOOK_METHODS), golden.at("methods"));
    assert_eq!(hk::HOOKS_CAPABILITY, golden.text("capability").unwrap());
    let limits = golden.at("limits");
    assert_eq!(hk::hook_limits::NAME as u64, limits.at("name").as_u64().unwrap());
    assert_eq!(hk::hook_limits::DESCRIPTION as u64, limits.at("description").as_u64().unwrap());
    assert_eq!(hk::hook_limits::COMMAND as u64, limits.at("command").as_u64().unwrap());
    assert_eq!(hk::hook_limits::PATTERNS as u64, limits.at("patterns").as_u64().unwrap());
    assert_eq!(hk::hook_limits::PATTERN as u64, limits.at("pattern").as_u64().unwrap());
    assert_eq!(hk::hook_limits::BOTS as u64, limits.at("bots").as_u64().unwrap());
    assert_eq!(hk::hook_limits::HOOKS as u64, limits.at("hooks").as_u64().unwrap());
    assert_eq!(hk::HOOK_RUNS_KEPT as u64, golden.at("kept").as_u64().unwrap());
    for case in golden.list("event") {
        let got = hk::hook_event(case.at("value"));
        // JavaScript answers a function for "constructor" and an object for "__proto__" (they are keys of every object), which no hook can use. Here they are no event.
        let expected = if case.at("out") == "<not a name>" { None } else { case.at("out").as_str() };
        assert_eq!(got, expected, "{case}");
    }
    for case in golden.list("normalize") {
        let before = case.get("before").map(expand_deep).unwrap_or_else(|| json!({}));
        let got = hk::normalize_hook(&expand_deep(case.at("input")), before.as_object().unwrap()).map(Value::Object);
        // (The one case of the event above.)
        if case.at("input").at("event") == "constructor" {
            assert!(got.is_err());
            continue;
        }
        same(&format!("{}", case.at("input")), &answer(got), case.at("out"));
    }
    for case in golden.list("revision") {
        same("revision", &json!({ "ok": hk::hook_revision(case.at("hook")) }), case.at("out"));
    }
    for case in golden.list("filesOf") {
        same(&format!("{}", case.at("args")), &json!({ "ok": hk::files_of(case.at("args")) }), case.at("out"));
    }
    for case in golden.list("matches") {
        let input = if case.has("undef") || case.at("input").is_null() && case.has("undef") { Value::Null } else { case.at("input").clone() };
        same(&format!("{case}"), &json!({ "ok": hk::matches(case.at("hook"), &input) }), case.at("out"));
    }
}

/// A handler that answers what it is told and keeps what it is asked.
struct Fixed {
    names: Vec<String>,
    answer: Option<Value>,
    seen: Mutex<Vec<Value>>,
}

#[async_trait]
impl HookHandlers for Fixed {
    fn names(&self) -> Vec<String> {
        self.names.clone()
    }
    async fn call(&self, _name: &str, input: &Value) -> Option<Value> {
        self.seen.lock().unwrap().push(input.clone());
        self.answer.clone()
    }
}

fn fixed(names: &[&str], answer: Option<Value>) -> Arc<Fixed> {
    Arc::new(Fixed { names: names.iter().map(|name| (*name).to_owned()).collect(), answer, seen: Mutex::new(Vec::new()) })
}

fn undefined(value: &Value) -> Option<Value> {
    if value.has("undef") { None } else { Some(value.clone()) }
}

#[tokio::test]
async fn what_an_earlier_hook_changed_is_passed_on() {
    let golden = golden("hooks");
    for case in golden.list("carried") {
        let first = fixed(&["onPreToolUse"], undefined(case.at("answer")));
        let second = fixed(&["onPreToolUse"], Some(json!({ "additionalContext": "second" })));
        let combined = hk::combine_hooks(Some(first), Some(second.clone() as Arc<dyn HookHandlers>)).unwrap();
        let out = combined.call("onPreToolUse", case.at("input")).await.unwrap_or(Value::Null);
        same(&format!("{case}"), &out, case.at("out"));
        same("seen", &Value::Array(second.seen.lock().unwrap().clone()), case.at("seen"));
    }
    for case in golden.list("merged") {
        let second = fixed(&["onPreToolUse"], undefined(case.at("b")));
        let combined = hk::combine_hooks(Some(fixed(&["onPreToolUse"], undefined(case.at("a")))), Some(second.clone() as Arc<dyn HookHandlers>)).unwrap();
        let out = combined.call("onPreToolUse", &json!({ "toolName": "t" })).await.unwrap_or(Value::Null);
        same(&format!("{case}"), &out, case.at("out"));
        assert_eq!(second.seen.lock().unwrap().len() as u64, case.at("seenSecond").as_u64().unwrap(), "{case}");
    }
    let handlers = |value: &Value| -> Option<Arc<dyn HookHandlers>> {
        value.as_array().map(|names| fixed(&names.iter().filter_map(Value::as_str).collect::<Vec<_>>(), Some(json!(1))) as Arc<dyn HookHandlers>)
    };
    let shapes: [(&str, Option<Value>, Option<Value>); 9] = [
        ("both undefined", None, None),
        ("first empty, second none", Some(json!([])), None),
        ("first none, second has", None, Some(json!(["onA"]))),
        ("first has, second none", Some(json!(["onA"])), None),
        ("first empty, second empty", Some(json!([])), Some(json!([]))),
        ("first has, second empty", Some(json!(["onA"])), Some(json!([]))),
        ("first empty, second has", Some(json!([])), Some(json!(["onB"]))),
        ("disjoint", Some(json!(["onA"])), Some(json!(["onB"]))),
        ("overlap", Some(json!(["onA", "onC"])), Some(json!(["onB", "onA"]))),
    ];
    let same_one = |a: &Option<Arc<dyn HookHandlers>>, b: &Option<Arc<dyn HookHandlers>>| match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b)),
        _ => false,
    };
    for (name, first, second) in shapes {
        let (first, second) = (first.as_ref().and_then(handlers), second.as_ref().and_then(handlers));
        let combined = hk::combine_hooks(first.clone(), second.clone());
        let expected = golden.list("combine").iter().find(|case| case.text("name") == Some(name)).unwrap();
        let names = combined.as_ref().map_or(Value::Null, |combined| json!(combined.names()));
        same(name, &names, expected.at("names"));
        assert_eq!(same_one(&combined, &first), expected.at("sameAsFirst").as_bool().unwrap(), "{name}");
        assert_eq!(same_one(&combined, &second), expected.at("sameAsSecond").as_bool().unwrap(), "{name}");
    }
}

// ---- the store ----

struct Host {
    dir: PathBuf,
    notified: AtomicUsize,
    secrets: Mutex<Option<Vec<String>>>,
    notes: Mutex<Vec<Value>>,
    stops: Mutex<Option<SharedStops>>,
    env: HashMap<String, String>,
}

impl HooksHost for Host {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn notify(&self) {
        self.notified.fetch_add(1, Ordering::SeqCst);
    }
    fn active_secrets(&self) -> Option<Vec<String>> {
        self.secrets.lock().unwrap().clone()
    }
    fn plugin_note(&self, chat_id: &str, line: &str) {
        self.notes.lock().unwrap().push(json!([chat_id, line]));
    }
    fn stops_for(&self, _chat_id: &str) -> Option<SharedStops> {
        self.stops.lock().unwrap().clone()
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.env.get(name).cloned()
    }
}

struct Script {
    answers: Mutex<HashMap<String, Vec<Value>>>,
    calls: Mutex<Vec<Value>>,
    host: Arc<Host>,
}

#[async_trait]
impl ProcessRunner for Script {
    async fn run(&self, command: &str, input: &Value, options: &HookOptions<'_>) -> HookRun {
        let mut env: Vec<&(String, String)> = options.env.iter().collect();
        env.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
        let env: Map = env.into_iter().map(|(key, value)| (key.clone(), Value::String(value.clone()))).collect();
        let first_secret = self.host.secrets.lock().unwrap().as_ref().and_then(|secrets| secrets.first().cloned()).unwrap_or_default();
        let redact = options.redact.map_or(Value::Null, |redact| json!(redact(&format!("<{first_secret}>"))));
        let overlap = if options.redact.is_some() { json!(options.redact_overlap) } else { Value::Null };
        self.calls.lock().unwrap().push(json!({ "command": command, "input": input, "options": { "cwd": options.cwd.to_string_lossy(), "env": env, "timeoutMs": number(options.timeout_ms), "redact": redact, "redactOverlap": overlap } }));
        let mut answers = self.answers.lock().unwrap();
        let shown = match answers.get_mut(command) {
            Some(list) if list.len() > 1 => Some(list.remove(0)),
            Some(list) => list.first().cloned(),
            None => None,
        };
        let Some(shown) = shown else {
            return HookRun { output: None, code: Some(1), timed_out: false, error: None, stderr: String::new(), stderr_cut: false, ms: 1 };
        };
        HookRun {
            output: shown.at("output").as_str().map(str::to_owned),
            code: shown.at("code").as_i64().map(|code| code as i32),
            timed_out: shown.at("timedOut") == &Value::Bool(true),
            error: shown.at("error").as_str().map(str::to_owned),
            stderr: shown.at("stderr").as_str().unwrap_or_default().to_owned(),
            stderr_cut: shown.at("stderrCut") == &Value::Bool(true),
            ms: shown.at("ms").as_u64().unwrap_or(1),
        }
    }
}

#[test]
fn only_the_marketplace_says_where_a_hook_came_from() {
    let dir = std::env::temp_dir().join(format!("bk-plugins-hook-source-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let host = Arc::new(Host {
        dir: dir.clone(),
        notified: AtomicUsize::new(0),
        secrets: Mutex::new(Some(Vec::new())),
        notes: Mutex::new(Vec::new()),
        stops: Mutex::new(None),
        env: HashMap::new(),
    });
    let script = Arc::new(Script { answers: Mutex::new(HashMap::new()), calls: Mutex::new(Vec::new()), host: host.clone() });
    let hooks = Hooks::open(host, script).unwrap();
    let first = json!({ "listing": "a@m", "version": "1.0.0", "commit": "c1" });
    let made = hooks.create(&json!({ "name": "A", "event": "preToolUse", "command": "echo a" }), Some("owner"), Some(&first)).unwrap();
    let id = made.text("id").unwrap().to_owned();
    assert_eq!(made.at("source"), &first);

    // An ordinary update keeps the source and cannot replace it.
    let spoof = json!({ "listing": "evil@m", "version": "9", "commit": "x" });
    let saved = hooks.update(&id, &json!({ "name": "B", "source": spoof })).unwrap();
    assert_eq!(saved.at("source"), &first);
    assert_eq!(hooks.find(&id).unwrap().get("source"), Some(&first));

    // The marketplace's update replaces it in the same save, and the revision is the one of the new hook.
    let next = json!({ "listing": "a@m", "version": "2.0.0", "commit": "c2" });
    let (saves, generation) = (hooks.revision(), hooks.generation());
    let saved = hooks.update_with_source(&id, &json!({ "command": "echo b", "source": spoof }), &next).unwrap();
    assert_eq!(saved.at("source"), &next);
    assert_eq!(hooks.find(&id).unwrap().get("source"), Some(&next));
    assert_eq!((hooks.revision() - saves, hooks.generation() - generation), (1, 1));
    assert_eq!(saved.at("revision"), &json!(hk::hook_revision(&json!({ "event": "preToolUse", "command": "echo b", "timeoutSec": saved.at("timeoutSec") }))));
    assert_eq!(saved.text("name"), Some("B"));

    // What is on disk is what was returned.
    let reopened = std::fs::read_to_string(dir.join("hooks.json")).unwrap();
    let rows: Value = serde_json::from_str(&reopened).unwrap();
    assert_eq!(&rows[0]["source"], &next);
    let _ = std::fs::remove_dir_all(&dir);
}

static HOOK_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"hook_[0-9a-f]{16}").unwrap());
static UUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap());
static TIMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(\\?)"(created|updated|started|timestamp)\\?":\s*(?:\\?"[^"\\]*\\?"|\d+)"#).unwrap());
static TEMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.tmp-\d+-[0-9a-f]{8}").unwrap());

/// The ids and the times of a run are not the same twice. Each id is a number in the order it comes.
fn flat(text: &str) -> String {
    let mut hooks: HashMap<String, usize> = HashMap::new();
    let text = HOOK_ID.replace_all(text, |found: &regex::Captures| {
        let next = hooks.len() + 1;
        format!("#hook{}", hooks.entry(found[0].to_owned()).or_insert(next))
    });
    let mut uuids: HashMap<String, usize> = HashMap::new();
    let text = UUID.replace_all(&text, |found: &regex::Captures| {
        let next = uuids.len() + 1;
        format!("#id{}", uuids.entry(found[0].to_owned()).or_insert(next))
    });
    let text = TIMES.replace_all(
        &text,
        |found: &regex::Captures| if found[1].is_empty() { format!("\"{}\":\"<t>\"", &found[2]) } else { format!("\\\"{}\\\":\\\"<t>\\\"", &found[2]) },
    );
    TEMP.replace_all(&text, ".tmp-<pid>-<id>").into_owned()
}

fn hooks_file_stats(file: &Path) -> Option<usize> {
    std::fs::read_to_string(file).ok().map(|text| text.split('\n').count() - 1)
}

#[tokio::test]
async fn the_store_keeps_and_runs_hooks_as_node_does() {
    let golden = golden("hooks");
    let env: HashMap<String, String> =
        golden.at("hostEnv").as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned())).collect();
    for scenario in golden.list("scenarios") {
        let name = scenario.text("name").unwrap();
        let root = PathBuf::from("/tmp/bk-plugins-golden-hooks").join(name);
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("ws");
        std::fs::create_dir_all(&dir).unwrap();
        let host = Arc::new(Host {
            dir: dir.clone(),
            notified: AtomicUsize::new(0),
            secrets: Mutex::new(Some(Vec::new())),
            notes: Mutex::new(Vec::new()),
            stops: Mutex::new(None),
            env: env.clone(),
        });
        let script = Arc::new(Script { answers: Mutex::new(HashMap::new()), calls: Mutex::new(Vec::new()), host: host.clone() });
        let mut hooks = Hooks::open(host.clone(), script.clone()).unwrap();
        let mut ids: Vec<String> = Vec::new();
        let id_of = |ids: &Vec<String>, n: Option<u64>, id: Option<&str>| -> String {
            match (n, id) {
                (Some(n), _) if n > 0 => ids.get(n as usize - 1).cloned().unwrap_or_else(|| "hook_unknown".into()),
                (_, Some(id)) => id.to_owned(),
                _ => "hook_unknown".into(),
            }
        };
        let mut results: Vec<Value> = Vec::new();
        for op in scenario.list("ops") {
            let kind = op.text("op").unwrap();
            let which = id_of(&ids, op.at("hook").as_u64(), op.text("id"));
            let mut out = json!({ "op": kind });
            let mut result: Option<bk_base::Result<Value>> = None;
            match kind {
                "create" => {
                    let made = hooks.create(&expand_deep(op.at("input")), op.text("by"), op.get("source"));
                    if let Ok(row) = &made {
                        ids.push(row.at("id").as_str().unwrap().to_owned());
                    }
                    result = Some(made);
                }
                "fill" => {
                    for i in 0..op.at("count").as_u64().unwrap() {
                        match hooks.create(&json!({ "name": format!("n{i}"), "event": "sessionStart", "command": format!("c{i}") }), None, None) {
                            Ok(row) => ids.push(row.at("id").as_str().unwrap().to_owned()),
                            Err(error) => {
                                result = Some(Err(error));
                                break;
                            }
                        }
                    }
                }
                "update" => result = Some(hooks.update(&which, &expand_deep(op.at("patch")))),
                "enable" => result = Some(hooks.set_enabled(&which, op.at("enabled") == &Value::Bool(true))),
                "remove" => result = Some(hooks.remove(&which)),
                "runs" => result = Some(hooks.runs(&which, op.at("limit"))),
                "get" => result = Some(hooks.get(&which)),
                "list" => result = Some(Ok(Value::Array(hooks.list()))),
                "forBot" => result = Some(Ok(json!(hooks.for_bot(op.text("bot").unwrap()).iter().map(|row| row.at("id").clone()).collect::<Vec<_>>()))),
                "script" => {
                    for (command, shown) in op.at("answers").as_object().unwrap() {
                        let list = match expand_deep(shown) {
                            Value::Array(items) => items,
                            other => vec![other],
                        };
                        script.answers.lock().unwrap().insert(command.clone(), list);
                    }
                }
                "secrets" => {
                    *host.secrets.lock().unwrap() =
                        op.at("value").as_array().map(|list| list.iter().map(|secret| secret.as_str().unwrap().to_owned()).collect())
                }
                "sharedStops" => *host.stops.lock().unwrap() = (op.at("on") == &Value::Bool(true)).then(new_stops),
                "test" => result = Some(hooks.test(&which, op.get("sample").map(expand_deep).as_ref()).await),
                "session" => {
                    let chain: Vec<String> = op.list("chain").iter().map(|n| id_of(&ids, n.as_u64(), None)).collect();
                    let session = hooks.session(op.text("bot").unwrap(), op.text("chat").unwrap(), &chain);
                    let mut calls: Vec<Value> = Vec::new();
                    for call in op.list("calls") {
                        let handler = call.text("handler").unwrap();
                        let produced = match &session {
                            Some(session) if session.names().iter().any(|name| name == handler) => {
                                session.call(handler, &expand_deep(call.at("input"))).await.unwrap_or(Value::Null)
                            }
                            _ => json!("no handler"),
                        };
                        let mut with = call.clone();
                        with["out"] = produced;
                        calls.push(with);
                    }
                    result = Some(Ok(
                        json!({ "ids": session.as_ref().map_or(Value::Null, |session| Value::Array(session.ids.clone())), "names": session.as_ref().map_or(Value::Null, |session| json!(session.names())), "calls": calls }),
                    ));
                }
                "reopen" | "reopenStats" => {
                    hooks = Hooks::open(host.clone(), script.clone()).unwrap();
                    let list = hooks.list();
                    result = Some(Ok(if kind == "reopen" {
                        json!({ "list": list, "runs": ids.iter().map(|id| hooks.runs(id, &Value::Null).unwrap_or_else(|error| json!({ "error": error.message() }))).collect::<Vec<_>>() })
                    } else {
                        json!({ "count": list.len(), "runCounts": list.iter().map(|row| row.at("runCount").clone()).collect::<Vec<_>>(), "last": list.iter().map(|row| row.at("lastRun").at("outcome").clone()).collect::<Vec<_>>() })
                    }));
                }
                "files" => {
                    let text = |file: &str| std::fs::read_to_string(dir.join(file)).map_or(Value::Null, Value::String);
                    let mut names: Vec<String> = std::fs::read_dir(&dir)
                        .unwrap()
                        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                        .filter(|name| !name.ends_with(".jsonl") && name != "hooks.json")
                        .collect();
                    names.sort_by(|a, b| cmp_utf16(a, b));
                    let mut data: Vec<usize> = std::fs::read_dir(dir.join(".botkins-hook-data"))
                        .map(|list| {
                            list.map(|entry| {
                                let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                                ids.iter().position(|id| *id == name).map_or(0, |at| at + 1)
                            })
                            .collect()
                        })
                        .unwrap_or_default();
                    data.sort_unstable();
                    result = Some(Ok(json!({ "hooks": text("hooks.json"), "runs": text("hook-runs.jsonl"), "dir": names, "data": data })));
                }
                "filesStats" => {
                    let bytes = std::fs::read_to_string(dir.join("hooks.json")).ok().map(|text| js::len(&text));
                    result = Some(Ok(
                        json!({ "hooksLines": hooks_file_stats(&dir.join("hooks.json")), "runsLines": hooks_file_stats(&dir.join("hook-runs.jsonl")), "hooksBytes": bytes }),
                    ));
                }
                "stateStats" => {
                    result = Some(Ok(
                        json!({ "notify": host.notified.load(Ordering::SeqCst), "revision": hooks.revision(), "generation": hooks.generation(), "calls": script.calls.lock().unwrap().drain(..).count() }),
                    ))
                }
                "state" => {
                    let calls: Vec<Value> = script.calls.lock().unwrap().drain(..).collect();
                    result = Some(Ok(
                        json!({ "notify": host.notified.load(Ordering::SeqCst), "notes": host.notes.lock().unwrap().clone(), "revision": hooks.revision(), "generation": hooks.generation(), "calls": calls }),
                    ));
                }
                "chain" => result = Some(Ok(hooks.chain_of(op.text("token").unwrap()).map_or(Value::Null, |chain| json!(chain)))),
                "writeFile" => std::fs::write(dir.join(op.text("name").unwrap()), op.text("text").unwrap()).unwrap(),
                "dataDir" => result = Some(hooks.data_dir(&which).map(|path| json!(path.to_string_lossy()))),
                "call" => {
                    let args: Vec<Value> = op
                        .list("args")
                        .iter()
                        .map(|arg| arg.get("$hook").and_then(Value::as_u64).map_or_else(|| arg.clone(), |n| json!(id_of(&ids, Some(n), None))))
                        .collect();
                    result = Some(hooks.call(op.text("method").unwrap(), &args).await);
                }
                other => panic!("unknown op {other}"),
            }
            match result {
                Some(Ok(value)) => out["out"] = value,
                Some(Err(error)) => out["error"] = json!(error.message()),
                None => {}
            }
            results.push(out);
        }
        let text = flat(&js::stringify(&Value::Array(results)).replace(root.to_string_lossy().as_ref(), "<root>"));
        let got: Value = serde_json::from_str(&text).unwrap();
        for (index, (got, expected)) in got.as_array().unwrap().iter().zip(scenario.list("results")).enumerate() {
            same(&format!("{name}: op {index} ({})", scenario.list("ops")[index].at("op")), got, expected);
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
