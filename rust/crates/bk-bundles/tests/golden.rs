//! The Rust code against the real JavaScript: the same workspace exports the same bundle, a conversion replayed into the Rust
//! receiver answers with the same receipts, and what the JavaScript wrote to disk is what Rust writes.

mod common;

use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::BTreeMap;

use bk_base::{Json, Value};
use bk_convert::source::{ExportOptions, Source};
use bk_node::ports::Conversions;
use bk_teamwork::peers::Peer;
use common::{PROFILE, World, rebuild, run, scenario};

/// The first place where two values differ, for a message that says where.
fn first_difference(path: &str, got: &Value, want: &Value) -> Option<String> {
    match (got, want) {
        (Value::Object(a), Value::Object(b)) => {
            for (key, value) in b {
                match a.get(key) {
                    None => return Some(format!("{path}/{key}: missing, want {value}")),
                    Some(held) => {
                        if let Some(found) = first_difference(&format!("{path}/{key}"), held, value) {
                            return Some(found);
                        }
                    }
                }
            }
            a.keys().find(|key| !b.contains_key(*key)).map(|key| format!("{path}/{key}: unexpected {}", a[key]))
        }
        (Value::Array(a), Value::Array(b)) => {
            for (at, (x, y)) in a.iter().zip(b).enumerate() {
                if let Some(found) = first_difference(&format!("{path}/{at}"), x, y) {
                    return Some(found);
                }
            }
            (a.len() != b.len()).then(|| format!("{path}: {} items, want {}", a.len(), b.len()))
        }
        _ => (got != want).then(|| format!("{path}: got {got}, want {want}")),
    }
}

fn same(got: &Value, want: &Value, what: &str) {
    if let Some(found) = first_difference("", got, want) {
        panic!("{what} differs at {found}");
    }
}

fn options(version: i64) -> ExportOptions {
    ExportOptions { schema_version: version, frame_blob_snapshot_dir: None }
}

#[test]
fn the_rich_bot_exports_the_bundle_the_javascript_made() {
    run(async {
        let scenario = scenario("rich");
        let world = rebuild(scenario);
        let bot = scenario.at("ids").text("bot").expect("a bot");
        let exported = world.bundles.local().expect("open").export_bot(bot, scenario.at("host"), scenario.at("prior"), &options(2)).expect("a bundle");
        same(&exported.payload, scenario.at("export").at("payload"), "the bundle");
        same(&exported.manifest, scenario.at("export").at("manifest"), "the manifest");
    });
}

#[test]
fn a_bot_with_continuity_data_is_refused_for_an_old_destination() {
    run(async {
        let scenario = scenario("rich");
        let world = rebuild(scenario);
        let bot = scenario.at("ids").text("bot").expect("a bot");
        let error = world.bundles.local().expect("open").export_bot(bot, scenario.at("host"), scenario.at("prior"), &options(1)).err().expect("a refusal");
        assert_eq!(error.message(), scenario.at("exportV1").text("e").unwrap_or_default());
    });
}

#[test]
fn the_inventory_matches_the_javascript() {
    run(async {
        let scenario = scenario("rich");
        let world = rebuild(scenario);
        let got = world.bundles.local().expect("open").inventory();
        same(&got, scenario.at("inventory"), "the inventory");
    });
}

const SKIPPED: [&str; 8] = ["workspace.json", "workspace.db", "node-convert-snapshots", "node-convert-staging", "link", "vault.json", "vault.key", "wiki"];

/// Every id the program makes at random is hidden, so two runs can be compared.
fn masked(text: &str) -> String {
    use std::sync::LazyLock;
    static ID: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern"));
    ID.replace_all(text, "<id>").into_owned()
}

fn fingerprint(rel: &str, bytes: &[u8]) -> Option<(String, String)> {
    if SKIPPED.iter().any(|top| rel.split('/').next() == Some(*top)) || rel.contains(".tmp") || rel.starts_with("workspace.") {
        return None;
    }
    let body = match std::str::from_utf8(bytes) {
        Ok(text) => masked(text),
        Err(_) => bk_convert::text::sha256_hex(bytes),
    };
    Some((masked(rel), body))
}

fn disk(world: &World) -> BTreeMap<String, String> {
    fn walk(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out);
            } else if let Ok(bytes) = std::fs::read(&path) {
                let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
                out.extend(fingerprint(&rel, &bytes));
            }
        }
    }
    let mut found = Vec::new();
    walk(&world.data(), &world.data(), &mut found);
    found.into_iter().collect()
}

fn golden_disk(files: &Value) -> BTreeMap<String, String> {
    files
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(rel, data)| fingerprint(rel, &STANDARD.decode(data.as_str().unwrap_or_default()).unwrap_or_default()))
        .collect()
}

/// The answer without the id the target gave the new bot, which differs from run to run.
fn without_target_ids(value: &Value) -> Value {
    let mut copy = value.clone();
    if let Some(map) = copy.as_object_mut() {
        map.shift_remove("targetBotId");
    }
    copy
}

fn sender() -> Peer {
    Peer {
        profile_id: PROFILE.into(),
        server_id: "host-source".into(),
        server_key: "host-source-key".into(),
        name: "Source Mac".into(),
        target_id: "host-target".into(),
        target_key: "host-target-key".into(),
        target_name: "Target Mac".into(),
    }
}

/// Every call of the real conversion, in order, sent to a Rust target.
async fn replay(scenario: &Value) -> World {
    let (source, target) = (World::new("host-source"), World::new("host-target"));
    source.link(&target);
    // The JavaScript target started with the spaces every workspace has.
    let spaces: Vec<Value> = scenario.at("targetBefore").list("spaces").to_vec();
    *target.ws.write().docs_mut(bk_state::Docs::Spaces) = spaces;
    let peer = sender();
    for (at, call) in scenario.list("calls").iter().enumerate() {
        let operation = call.text("op").unwrap_or_default();
        let answer = target.bundles.receive_migration(&peer, operation, call.at("p").clone()).await;
        match (answer, call.get("o"), call.get("e")) {
            (Ok(got), Some(want), _) => same(&without_target_ids(&got), &without_target_ids(want), &format!("the answer to call {at} ({operation})")),
            (Err(error), _, Some(want)) => assert_eq!(error.message(), want.text("message").unwrap_or_default(), "the refusal of call {at} ({operation})"),
            (other, ..) => panic!("call {at} ({operation}) went differently: {other:?}"),
        }
    }
    target
}

#[test]
fn the_calls_of_a_real_conversion_get_the_same_answers_and_leave_the_same_files() {
    run(async {
        let scenario = scenario("rich");
        let target = replay(scenario).await;
        assert_eq!(target.bot_ids().len(), 1, "the bots of the target");
        // The JavaScript workspace starts with bots of its own; their files are not part of the move.
        let theirs: Vec<String> = scenario
            .at("targetState")
            .list("bots")
            .iter()
            .filter_map(|bot| bot.text("id"))
            .filter(|id| Some(*id) != scenario.text("targetBot"))
            .map(str::to_owned)
            .collect();
        let mut wanted = golden_disk(scenario.at("targetTree"));
        wanted.retain(|rel, _| !theirs.iter().any(|id| rel.contains(id.as_str())));
        same_files(&disk(&target), &wanted);
    });
}

/// Says which files are only on one side, or hold something else.
fn same_files(got: &BTreeMap<String, String>, want: &BTreeMap<String, String>) {
    let mut problems: Vec<String> = Vec::new();
    for (rel, body) in want {
        match got.get(rel) {
            None => problems.push(format!("missing {rel}")),
            Some(held) if held != body => problems.push(format!("{rel} holds {held:?}, want {body:?}")),
            _ => {}
        }
    }
    problems.extend(got.keys().filter(|rel| !want.contains_key(*rel)).map(|rel| format!("unexpected {rel}")));
    assert!(problems.is_empty(), "the files differ:\n{}", problems.join("\n"));
}

/// What the state holds of one bot: the bot, its chats and runs, its panels, goals and frames, with the ids hidden.
fn state_of_bot(state: &Value, bot: &str) -> Value {
    let list = |key: &str| state.list(key).to_vec();
    let chats: Vec<Value> = list("chats").into_iter().filter(|chat| chat.text("botId") == Some(bot)).collect();
    let chat_ids: Vec<String> = chats.iter().filter_map(|chat| chat.text("id").map(str::to_owned)).collect();
    let runs: Vec<Value> = list("runs").into_iter().filter(|run| run.text("chatId").is_some_and(|id| chat_ids.iter().any(|held| held == id))).collect();
    let panels: Vec<Value> = list("panels").into_iter().filter(|panel| panel.text("botId") == Some(bot)).collect();
    let goals: Vec<Value> = list("board").into_iter().filter(|item| item.text("kind") == Some("goal") && item.text("botId") == Some(bot)).collect();
    let bots: Vec<Value> = list("bots").into_iter().filter(|item| item.text("id") == Some(bot)).collect();
    let frames: Vec<Value> = list("frames").into_iter().filter(|item| item.text("botId") == Some(bot)).collect();
    let text = serde_json::json!({ "bots": bots, "chats": chats, "runs": runs, "panels": panels, "goals": goals, "frames": frames }).to_string();
    serde_json::from_str(&masked(&text)).expect("JSON")
}

#[test]
fn the_moved_bot_has_the_same_state_as_the_javascript_made() {
    run(async {
        let scenario = scenario("rich");
        let target = replay(scenario).await;
        let moved = target.bot_ids()[0].clone();
        let state = {
            let state = target.ws.read();
            bk_bundles::restore::state_value(&state)
        };
        same(
            &state_of_bot(&state, &moved),
            &state_of_bot(scenario.at("targetState"), scenario.text("targetBot").unwrap_or_default()),
            "the state of the moved bot",
        );
    });
}

/// A real JavaScript computer on the other end of two pipes, or none when this machine has no Node that can run it.
struct JsComputer {
    child: std::process::Child,
    input: std::process::ChildStdin,
    output: std::io::BufReader<std::process::ChildStdout>,
}

impl JsComputer {
    fn start() -> Option<Self> {
        use std::process::{Command, Stdio};
        let candidates = [std::env::var("NODE").unwrap_or_default(), "/opt/homebrew/opt/node@24/bin/node".into(), "node".into()];
        for node in candidates.iter().filter(|node| !node.is_empty()) {
            let works = Command::new(node)
                .args(["-e", "require('node:sqlite')"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success());
            if !works {
                continue;
            }
            let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/js_target.mjs");
            let mut child = Command::new(node).arg(script).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
            let input = child.stdin.take()?;
            let output = std::io::BufReader::new(child.stdout.take()?);
            return Some(Self { child, input, output });
        }
        None
    }

    fn ask(&mut self, operation: &str, payload: &Value) -> bk_base::Result<Value> {
        use std::io::{BufRead, Write};
        let line = serde_json::json!({ "op": operation, "payload": payload }).to_string();
        writeln!(self.input, "{line}").map_err(|error| bk_base::Error::new(error.to_string()))?;
        let mut answer = String::new();
        self.output.read_line(&mut answer).map_err(|error| bk_base::Error::new(error.to_string()))?;
        let answer: Value = serde_json::from_str(&answer).map_err(|error| bk_base::Error::new(error.to_string()))?;
        match answer.get("err") {
            Some(error) => Err(match error.text("code") {
                Some(code) => bk_base::Error::coded(code, error.text("message").unwrap_or_default()),
                None => bk_base::Error::new(error.text("message").unwrap_or_default()),
            }),
            None => Ok(answer.at("ok").clone()),
        }
    }
}

impl Drop for JsComputer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn a_bundle_made_in_rust_is_imported_by_the_real_javascript_with_the_same_receipt() {
    let Some(computer) = JsComputer::start() else {
        eprintln!("skipped: no Node with node:sqlite on this machine");
        return;
    };
    run(async move {
        let scenario = scenario("rich");
        let source = rebuild(scenario);
        let target = World::new("host-target");
        source.link(&target);
        let computer = std::sync::Arc::new(parking_lot::Mutex::new(computer));
        let talk = computer.clone();
        // Everything the source says to the other computer goes to the JavaScript one instead.
        *source.wire.intercept.lock() = Some(Box::new(move |operation, payload| Some(talk.lock().ask(operation, payload))));
        let input = scenario.at("input").clone();
        let result = source.call("nodeConvertRun", vec![input]).await.expect("a run");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{}", result.at("job").text("error").unwrap_or_default());
        let rich = scenario.at("ids").text("bot").expect("a bot");
        assert!(!source.has_bot(rich), "the bot is gone from the source only after the JavaScript computer read it back");
        let theirs = computer.lock().ask("@state", &Value::Null).expect("a state");
        assert!(theirs.list("bots").iter().any(|bot| bot.text("name") == Some("Rich")), "the JavaScript computer has the bot");
        let record = theirs.at("imports").as_object().and_then(|imports| imports.values().next()).cloned().expect("a record");
        assert_eq!(record.text("status"), Some("committed"));
    });
}
