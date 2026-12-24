//! What the JavaScript answers (`node tests/generate.mjs`), asked of the Rust.

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_compute::{
    Compute, Lease, Options, Request,
    host::{capacity, key, select},
    runner::{Command, Env, budget, classify, environment, node_args},
    system::{Identity, Sample, effective, isolation, linux_record, same_process, tree},
};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/compute.json")).expect("the golden file")
}

fn cases<'a>(golden: &'a Value, name: &str) -> &'a [Value] {
    golden.list(name)
}

fn number(value: &Value) -> f64 {
    match value {
        Value::String(text) if text == "NaN" => f64::NAN,
        other => js::to_number(other),
    }
}

fn env_of(value: &Value) -> Env {
    value.as_object().map(|map| map.iter().map(|(name, value)| (name.clone(), value.as_str().unwrap_or_default().to_owned())).collect()).unwrap_or_default()
}

fn env_value(env: &Env) -> Value {
    Value::Object(env.iter().map(|(name, value)| (name.clone(), json!(value))).collect())
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(|item| item.as_str().unwrap_or_default().to_owned()).collect()).unwrap_or_default()
}

fn sample_of(value: &Value) -> Sample {
    let get = |name: &str| value.get(name).filter(|found| !found.is_null()).map(js::to_number);
    Sample { cores: get("cores").unwrap_or(f64::NAN), pressure: get("pressure"), runnable: get("runnable"), load1: get("load1"), lag: get("lag") }
}

#[test]
fn commands_are_recognised_as_the_javascript_does() {
    let golden = golden();
    let mut count = 0;
    for case in cases(&golden, "classify") {
        let command = case.text("command").unwrap_or_default();
        // Recorded on a Mac, where a backslash is no separator: Node on Windows reads these as this does.
        if cfg!(windows) && command.contains('\\') {
            continue;
        }
        let job = classify(&Command::Text(command.to_owned()));
        let mut got = json!({"kind": job.kind});
        if let Some(requested) = job.requested {
            got.put("requested", requested);
        }
        assert_eq!(got, case.at("answer").clone(), "command {:?}", js::head(command, 80));
        count += 1;
    }
    for case in cases(&golden, "classifyArgv").iter().take(cases(&golden, "classifyArgv").len() - 1) {
        let argv = strings(case.at("command"));
        if cfg!(windows) && argv.iter().any(|word| word.contains('\\')) {
            continue;
        }
        let job = classify(&Command::Argv(argv.clone()));
        let mut got = json!({"kind": job.kind});
        if let Some(requested) = job.requested {
            got.put("requested", requested);
        }
        assert_eq!(&got, case.at("answer").at("ok"), "argv {argv:?}");
        count += 1;
    }
    // The JavaScript refuses an empty vector with a TypeError; there is nothing in it to recognise.
    assert_eq!(classify(&Command::Argv(Vec::new())).kind, "unknown");
    assert!(count > 150);
}

#[test]
fn test_runs_are_held_to_their_budget() {
    let golden = golden();
    for case in cases(&golden, "budget") {
        let args = strings(case.at("args"));
        let workers = number(case.at("workers"));
        let got = budget(&args, workers).map_or(Value::Null, |out| json!(out));
        assert_eq!(&got, case.at("answer"), "args {args:?} workers {workers}");
        let job = classify(&Command::Argv(std::iter::once("node".to_owned()).chain(args.clone()).collect()));
        assert_eq!(job.requested.map_or(Value::Null, |requested| json!(requested)), case.at("explicit").clone(), "explicit of {args:?}");
    }
    for case in cases(&golden, "environment") {
        let got = environment(&env_of(case.at("base")), number(case.at("workers")));
        assert_eq!(env_value(&got), case.at("answer").clone(), "base {} workers {}", case.at("base"), case.at("workers"));
    }
    for case in cases(&golden, "nodeArgs") {
        let mut env = env_of(case.at("env"));
        let out = node_args(&strings(case.at("args")), &mut env, "file:///x/compute/file-progress.mjs");
        assert_eq!(json!(out), case.at("out").clone(), "case {case}");
        assert_eq!(env_value(&env), case.at("after").clone(), "environment after {case}");
    }
}

#[test]
fn capacity_and_the_queue_order_are_the_javascripts() {
    let golden = golden();
    for case in cases(&golden, "capacity") {
        assert_eq!(json!(capacity(&sample_of(case.at("sample")))), case.at("answer").clone(), "sample {}", case.at("sample"));
    }
    for case in cases(&golden, "key") {
        let value = case.at("value");
        let text = match value {
            Value::Null => String::new(),
            Value::String(text) if text == "@@undefined" => String::new(),
            Value::Bool(false) => String::new(),
            other if js::to_number(other) == 0.0 && !other.is_string() => String::new(),
            other => js::string(other),
        };
        assert_eq!(key(&text).map_or(Value::Null, Value::String), case.at("answer").clone(), "key of {value}");
    }
    for case in cases(&golden, "select") {
        let rows: Vec<Map> = case.list("rows").iter().filter_map(|row| row.as_object().cloned()).collect();
        let last = case.text("last");
        let got = select(&rows, case.whole("now").unwrap_or(0), last).and_then(|row| row.text("id")).map_or(Value::Null, |id| json!(id));
        assert_eq!(&got, case.at("answer"), "queue {case}");
    }
}

#[test]
fn the_computer_is_read_as_the_javascript_reads_it() {
    let golden = golden();
    for case in cases(&golden, "effective") {
        assert_eq!(json!(effective(case.whole("affinity").unwrap_or(1) as usize, &strings(case.at("quotas")))), case.at("answer").clone(), "case {case}");
    }
    for case in cases(&golden, "isolation") {
        let got = isolation(case.yes("linux"), case.yes("v2"), case.yes("writable"));
        assert_eq!(json!(got), case.at("answer").clone(), "case {case}");
    }
    for case in cases(&golden, "linuxRecord") {
        let got = linux_record(case.text("stat").unwrap_or_default(), case.text("boot").unwrap_or_default(), number(case.at("ticks")), number(case.at("page")));
        assert_eq!(got.map_or(Value::Null, |record| record.to_value()), case.at("answer").at("ok").clone(), "case {case}");
    }
    let identity = |value: &Value| {
        value
            .as_object()
            .and_then(|_| Identity::from_value(value))
            .or_else(|| value.as_object().map(|map| Identity { pid: map.get("pid").and_then(Value::as_i64).unwrap_or(0), birth: String::new() }))
    };
    for case in cases(&golden, "sameProcess") {
        let (a, b) = (identity(case.at("a")), identity(case.at("b")));
        assert_eq!(json!(same_process(a.as_ref(), b.as_ref())), case.at("answer").clone(), "case {case}");
    }
    for case in cases(&golden, "tree") {
        let rows: Vec<bk_compute::system::Proc> = case
            .list("rows")
            .iter()
            .map(|row| bk_compute::system::Proc {
                pid: row.whole("pid").unwrap_or(0),
                parent: row.whole("parent").unwrap_or(0),
                group: None,
                birth: row.text("birth").unwrap_or_default().to_owned(),
                running: false,
                cpu_ms: 0.0,
                memory: 0.0,
                unread: 0,
            })
            .collect();
        let prior: Vec<_> = case
            .list("prior")
            .iter()
            .map(|row| bk_compute::system::Proc {
                pid: row.whole("pid").unwrap_or(0),
                parent: 0,
                group: None,
                birth: row.text("birth").unwrap_or_default().to_owned(),
                running: false,
                cpu_ms: 0.0,
                memory: 0.0,
                unread: 0,
            })
            .collect();
        let leader = Identity::from_value(case.at("leader")).expect("a leader");
        let got: Vec<i64> = tree(&rows, &leader, &prior).iter().map(|row| row.pid).collect();
        assert_eq!(json!(got), case.at("answer").clone(), "case {case}");
    }
}

/// Plays a list of operations on real leases, as `generate.mjs` did on the JavaScript's.
async fn play(ops: &[Value]) -> Vec<Value> {
    let dir = tempfile::tempdir().expect("a folder");
    let mut hosts: HashMap<String, Arc<Compute>> = HashMap::new();
    let mut last: Option<Arc<Compute>> = None;
    let mut leases: HashMap<String, Lease> = HashMap::new();
    let mut pending: HashMap<String, tokio::task::JoinHandle<bk_base::Result<Lease>>> = HashMap::new();
    let mut ids: HashMap<String, String> = HashMap::new();
    let mut out = Vec::new();
    let mut id = |value: &str| -> String {
        let next = ids.len() + 1;
        ids.entry(value.to_owned()).or_insert_with(|| format!("#{next}")).clone()
    };
    let queued = |host: &Compute| host.view().list("jobs").iter().filter(|job| job.text("state") == Some("queued")).count();
    for step in ops {
        let host = step.text("name").and_then(|name| hosts.get(name)).cloned();
        let as_name = step.text("as").unwrap_or_default().to_owned();
        let clean = |job: &Value, id: &mut dyn FnMut(&str) -> String| -> Value {
            let mut done = Map::new();
            for (name, value) in job.as_object().cloned().unwrap_or_default() {
                let kept = match name.as_str() {
                    "id" => json!(id(value.as_str().unwrap_or_default())),
                    "host" if bk_base::json::truthy(&value) => json!("<host>"),
                    // Windows is asked through PowerShell, which the computer that runs this may not have.
                    "supervisor" => json!(if bk_base::json::truthy(&value) || cfg!(windows) { Value::String("<supervisor>".into()) } else { Value::Null }),
                    "created" | "started" | "ended" | "heartbeat" if bk_base::json::truthy(&value) => json!("<t>"),
                    "elapsed" => json!("<t>"),
                    "root" if bk_base::json::truthy(&value) => json!("<process>"),
                    _ => value,
                };
                done.insert(name, kept);
            }
            Value::Object(done)
        };
        let result = match step.text("op").unwrap_or_default() {
            "open" => {
                let sample = sample_of(step.at("sample"));
                let opened = Compute::open(dir.path(), Options { sample: Arc::new(move || sample.clone()), ..Options::default() }).expect("opens");
                hosts.insert(step.text("name").unwrap_or_default().to_owned(), opened.clone());
                last = Some(opened);
                Value::Null
            }
            "close" => {
                host.expect("a host").close();
                Value::Null
            }
            "acquire" => {
                let host = host.expect("a host");
                let request = request_of(step.at("request"));
                if step.flag("wait") == Some(false) {
                    pending.insert(as_name, tokio::spawn(async move { host.acquire(&request, None).await }));
                    Value::Null
                } else {
                    match host.acquire(&request, None).await {
                        Ok(lease) => {
                            let answer = json!({"workers": lease.workers, "background": lease.background});
                            leases.insert(as_name, lease);
                            answer
                        }
                        Err(error) => json!({"error": error.message()}),
                    }
                }
            }
            "until" => {
                let host = host.expect("a host");
                for _ in 0..400 {
                    if queued(&host) as i64 == step.whole("queued").unwrap_or(0) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                json!(queued(&host))
            }
            "result" => match pending.remove(&as_name).expect("a waiting acquire").await.expect("a task") {
                Ok(lease) => {
                    let answer = json!({"workers": lease.workers});
                    leases.insert(as_name, lease);
                    answer
                }
                Err(error) => json!({"error": error.message()}),
            },
            "finish" => {
                leases[&as_name].finish(step.yes("uncertain"));
                Value::Null
            }
            "update" => {
                // Where no process list can be had (an emulator has no PowerShell), this one is known by its number.
                let me = i64::from(std::process::id());
                let rows = bk_compute::system::processes(Some(me)).await.expect("a list");
                // Windows lists every process, whichever is asked for.
                let own = rows.iter().find(|row| row.pid == me).map_or_else(|| Identity { pid: me, birth: String::new() }, Identity::of);
                let mut patch: bk_compute::Patch = Vec::new();
                for (name, value) in step.at("changes").as_object().cloned().unwrap_or_default() {
                    let value = match (name.as_str(), &value) {
                        ("supervisor", Value::String(text)) if text == "@wrong" => json!({"pid": i64::from(std::process::id()), "birth": "wrong"}),
                        ("root", Value::Object(root)) if root.text("pid") == Some("@self") => {
                            json!({"pid": own.pid, "birth": if root.text("birth") == Some("@birth") { own.birth.clone() } else { root.text("birth").unwrap_or_default().to_owned() }})
                        }
                        _ => value,
                    };
                    patch.push((Box::leak(name.into_boxed_str()), Some(value)));
                }
                leases[&as_name].update(patch);
                Value::Null
            }
            "job" => {
                let job = last.as_ref().expect("a host").read(&leases[&as_name].id).map_or(Value::Null, Value::Object);
                clean(&job, &mut id)
            }
            "cancelled" => json!(leases[&as_name].cancelled()),
            "view" => {
                let mut view = host.expect("a host").view();
                let jobs: Vec<Value> = view.list("jobs").to_vec().iter().map(|job| clean(job, &mut id)).collect();
                view.put("jobs", jobs);
                view
            }
            "recover" => {
                host.expect("a host").recover().await;
                Value::Null
            }
            "cancelRun" => {
                host.expect("a host").cancel_run(step.text("run").unwrap_or_default());
                Value::Null
            }
            "cancelSession" => {
                host.expect("a host").cancel_session(step.text("token").unwrap_or_default());
                Value::Null
            }
            "owns" => json!(host.expect("a host").owns(step.text("run").unwrap_or_default(), step.text("tool").unwrap_or_default())),
            "pressure" => {
                host.expect("a host").pressure(step.yes("busy"));
                Value::Null
            }
            "note" => {
                host.expect("a host").note(
                    step.text("token").unwrap_or_default(),
                    step.text("tool").unwrap_or_default(),
                    step.text("command"),
                    step.yes("background"),
                );
                Value::Null
            }
            "claim" => host
                .expect("a host")
                .claim(step.text("token").unwrap_or_default(), step.text("command").unwrap_or_default())
                .map_or(Value::Null, |claimed| json!({"tool": claimed.tool, "background": i64::from(claimed.background)})),
            "count" => json!(host.expect("a host").rows("jobs")),
            "calls" => json!(host.expect("a host").rows("calls")),
            "stoppedCount" => json!(host.expect("a host").rows("stopped")),
            other => panic!("unknown op {other}"),
        };
        out.push(result);
    }
    for host in hosts.values() {
        host.close();
    }
    out
}

fn request_of(value: &Value) -> Request {
    let text = |name: &str| value.text(name).map(str::to_owned);
    Request {
        kind: text("kind").unwrap_or_default(),
        requested: value.whole("requested").map(|requested| requested as u64),
        project: text("project"),
        bot: text("bot"),
        chat: text("chat"),
        run: text("run"),
        tool: text("tool"),
        cwd: text("cwd"),
        refs: None,
        token: text("token"),
        claim: value
            .object("claim")
            .map(|claim| bk_compute::Claimed { tool: claim.text("tool").unwrap_or_default().to_owned(), background: claim.truthy("background") }),
        interactive: value.yes("interactive"),
        background: value.yes("background"),
        exclusive: value.yes("exclusive"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn leases_behave_as_the_javascripts_do() {
    let golden = golden();
    let scenarios = golden.at("scenarios").as_object().expect("scenarios");
    assert_eq!(scenarios.len(), 7);
    // Recovery looks for the processes a command left. Windows lists them through PowerShell, which an emulator hasn't.
    let listed = !cfg!(windows) || !bk_compute::system::processes(None).await.unwrap_or_default().is_empty();
    for (name, scenario) in scenarios {
        if !listed && name == "recovery" {
            eprintln!("No process list here: the recovery scenario is not checked.");
            continue;
        }
        let steps = play(scenario.list("ops")).await;
        let expected = scenario.list("steps");
        assert_eq!(steps.len(), expected.len(), "scenario {name}");
        for (at, (got, want)) in steps.iter().zip(expected).enumerate() {
            assert_eq!(got, want, "scenario {name}, step {at}: {}", scenario.list("ops")[at]);
        }
    }
}
