//! What a move must keep true, whatever goes wrong on the way: nothing leaves the source before the destination read it back,
//! a crash or a lost answer at any step leaves the bot whole on one computer and its routines on at most one, undo puts every
//! file back, no secret is sent, links are refused, and a bundle that reaches outside the bot's folders leaves nothing behind.

mod common;

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, JsonMut, Map, Value, json};
use bk_bundles::{Hooks, NoHooks, VaultView};
use bk_convert::{
    manifest::compute_bundle_manifest,
    source::{ExportOptions, Source},
    text::sha256_hex,
};
use bk_node::ports::Conversions;
use bk_teamwork::peers::Peer;
use common::{Fault, PROFILE, World, add_bot, add_routine, live_routines, rebuild, run, scenario};

fn rich_ids() -> (String, String) {
    let ids = scenario("rich").at("ids");
    (ids.text("bot").unwrap_or_default().to_owned(), ids.text("main").unwrap_or_default().to_owned())
}

/// The target of the moves: a Rust computer with the spaces every workspace has.
fn target_world(id: &str) -> World {
    let target = World::new(id);
    *target.ws.write().docs_mut(bk_state::Docs::Spaces) = scenario("rich").at("targetBefore").list("spaces").to_vec();
    target
}

/// A source with the rich bot and a target that can be reached from it.
fn pair() -> (World, World) {
    let source = rebuild(scenario("rich"));
    let target = target_world("tgt");
    source.link(&target);
    (source, target)
}

fn plan(source: &World, target: &str) -> Value {
    let (rich, _) = rich_ids();
    let actions: Vec<Value> = source
        .bot_ids()
        .into_iter()
        .map(|id| if id == rich { json!({"botId": id, "action": "move", "targetHostId": target}) } else { json!({"botId": id, "action": "keep"}) })
        .collect();
    json!({"nodeName": "Rich Node", "botActions": actions})
}

/// The bots called Rich on a computer.
fn rich_copies(world: &World) -> Vec<String> {
    world.ws.read().bots().iter().filter(|bot| bot.name == "Rich").map(|bot| bot.id.clone()).collect()
}

fn routines_of(world: &World, name: &str) -> usize {
    let ids: Vec<String> = world.ws.read().bots().iter().filter(|bot| bot.name == name).map(|bot| bot.id.clone()).collect();
    ids.iter().map(|id| live_routines(world, id)).sum()
}

#[test]
fn nothing_leaves_the_source_before_the_destination_read_back_what_was_sent() {
    run(async {
        let (source, target) = pair();
        let (rich, _) = rich_ids();
        // The destination reads back something else than what was sent: the source must keep the bot and its routines.
        let (ws, seen_at_verify) = (source.ws.clone(), Arc::new(AtomicBool::new(false)));
        let seen = seen_at_verify.clone();
        let wrong = scenario("rich").at("receipt").clone();
        let bot = rich.clone();
        *source.wire.intercept.lock() = Some(Box::new(move |operation, _| {
            if operation != "migrate.verify" {
                return None;
            }
            seen.store(ws.read().bot(&bot).is_some(), Ordering::SeqCst);
            let mut receipt = wrong.clone();
            receipt.put("contentSha256", "0".repeat(64));
            Some(Ok(json!({"status": "imported", "targetBotId": "x", "verification": receipt})))
        }));
        let result = source.call("nodeConvertRun", vec![plan(&source, "tgt")]).await.expect("a run answers");
        assert_eq!(result.at("job").text("status"), Some("failed"), "{result}");
        assert!(seen_at_verify.load(Ordering::SeqCst), "the bot was still here when it was read back");
        assert!(source.has_bot(&rich), "a mismatch removes nothing");
        assert_eq!(routines_of(&source, "Rich"), 1, "the routine that was on is on again here");
        assert_eq!(routines_of(&target, "Rich"), 0, "and never on there");
    });
}

#[test]
fn a_bot_is_removed_only_after_the_receipt_and_before_the_routines_start_there() {
    run(async {
        let (source, target) = pair();
        let (rich, _) = rich_ids();
        let (ws, gone_at_activate) = (source.ws.clone(), Arc::new(AtomicBool::new(false)));
        let flag = gone_at_activate.clone();
        let bot = rich.clone();
        *source.wire.intercept.lock() = Some(Box::new(move |operation, _| {
            if operation == "migrate.activate" {
                flag.store(ws.read().bot(&bot).is_none(), Ordering::SeqCst);
            }
            None
        }));
        let result = source.call("nodeConvertRun", vec![plan(&source, "tgt")]).await.expect("a run");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{result}");
        assert!(gone_at_activate.load(Ordering::SeqCst), "the routines start there only once the original is gone");
        assert_eq!(rich_copies(&target).len(), 1);
        assert_eq!(routines_of(&target, "Rich"), 1);
        assert_eq!(routines_of(&source, "Rich"), 0);
    });
}

#[test]
fn a_crash_or_a_lost_answer_at_any_step_keeps_the_bot_whole_and_the_routines_on_one_computer() {
    run(async {
        // A first run with no fault says how many calls a move makes.
        let steps = {
            let (source, _target) = pair();
            source.call("nodeConvertRun", vec![plan(&source, "tgt")]).await.expect("a run");
            source.wire.calls.lock().len()
        };
        assert!(steps >= 15, "{steps} calls");
        let (rich, _) = rich_ids();
        let mut interrupted = 0;
        for at in 0..steps {
            for deliver in [false, true] {
                let (source, target) = pair();
                let input = plan(&source, "tgt");
                *source.wire.fault.lock() = Some(Fault { at, deliver });
                let first = source.call("nodeConvertRun", vec![input.clone()]).await;
                interrupted += usize::from(first.as_ref().map_or(true, |done| done.at("job").text("status") != Some("completed")));
                let what = format!("call {at}, {}", if deliver { "arrived, answer lost" } else { "never arrived" });
                // After the cut: the bot is whole here or there, and its routines are on one of them.
                let here = source.has_bot(&rich);
                let there = rich_copies(&target).len();
                assert!(here || there == 1, "{what}: the bot is nowhere ({first:?})");
                let (on_source, on_target) = (routines_of(&source, "Rich"), routines_of(&target, "Rich"));
                assert!(on_source == 0 || on_target == 0, "{what}: routines on both ({on_source} and {on_target})");
                // Then the move is taken up again and ends with exactly one active copy.
                *source.wire.fault.lock() = None;
                let again = source.call("nodeConvertRun", vec![json!({"resume": true, "nodeName": "Rich Node"})]).await.expect("a resumed run");
                assert_eq!(again.at("job").text("status"), Some("completed"), "{what}: {again}");
                assert!(!source.has_bot(&rich), "{what}");
                assert_eq!(rich_copies(&target).len(), 1, "{what}");
                assert_eq!(routines_of(&target, "Rich"), 1, "{what}");
                assert_eq!(routines_of(&source, "Rich"), 0, "{what}");
            }
        }
        assert!(interrupted >= steps, "the faults really cut the moves short: {interrupted} of {}", steps * 2);
    });
}

/// What an undo must give back: every file by its checksum (the move's own folders aside), and the state that holds the bots.
fn kept(world: &World) -> (BTreeMap<String, String>, Value) {
    let mut files: BTreeMap<String, String> = BTreeMap::new();
    for (rel, sum) in common::tree(&world.data()) {
        let top = rel.split('/').next().unwrap_or_default();
        if top.starts_with("node-convert-") || top.starts_with(".undo-") || rel.starts_with("workspace.") || rel.contains(".tmp") {
            continue;
        }
        files.insert(rel, sum.as_str().unwrap_or_default().to_owned());
    }
    let state = bk_bundles::restore::state_value(&world.ws.read());
    let mut held = Map::new();
    for key in ["bots", "chats", "runs", "panels", "board", "spaces", "tasks", "workflows", "frames"] {
        held.insert(key.into(), state.at(key).clone());
    }
    (files, Value::Object(held))
}

#[test]
fn undo_puts_every_file_and_every_row_back() {
    run(async {
        let (source, target) = pair();
        let before = kept(&source);
        let result = source.call("nodeConvertRun", vec![plan(&source, "tgt")]).await.expect("a run");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{result}");
        assert_ne!(kept(&source).0, before.0, "the move changed this computer");
        let undone = source.call("nodeConvertUndo", vec![json!({})]).await.expect("an undo");
        assert_eq!(undone.at("undone"), &json!(true), "{undone}");
        let after = kept(&source);
        assert_eq!(after.0, before.0, "every file is back, byte for byte");
        assert_eq!(after.1, before.1, "and every row");
        // The copy that went away is switched off there: the routines are here again and only here.
        assert_eq!(routines_of(&target, "Rich"), 0);
        assert_eq!(routines_of(&source, "Rich"), 1);
    });
}

struct Vaulted;

#[async_trait]
impl Hooks for Vaulted {
    fn vault(&self) -> VaultView {
        let mut entries = Map::new();
        entries.insert("v1".into(), json!({"label": "GitHub", "kind": "token", "owner": "owner", "value": "VAULT-SECRET-VALUE-1"}));
        entries.insert("v2".into(), json!({"label": "Mail", "kind": "password", "owner": "owner", "value": "VAULT-SECRET-VALUE-2"}));
        VaultView { entries, locked: false }
    }
}

#[test]
fn no_secret_is_in_a_bundle() {
    run(async {
        let scenario = scenario("rich");
        let source = World::with_hooks("src", Arc::new(Vaulted));
        let rebuilt = rebuild(scenario);
        // The same data in a workspace whose vault has secrets and whose folders hold a vault, a link and tokens.
        for (rel, data) in scenario.at("before").at("files").as_object().into_iter().flatten() {
            if !rel.starts_with("workspace.json") {
                source.write(rel, &String::from_utf8_lossy(&STANDARD.decode(data.as_str().unwrap_or_default()).unwrap_or_default()));
            }
        }
        drop(rebuilt);
        source.write("vault.json", "{\"v1\":\"VAULT-SECRET-VALUE-1\"}");
        source.write("vault.key", "VAULT-KEY-MATERIAL");
        source.write("link/pairing.json", "{\"token\":\"LINK-TOKEN-SECRET\"}");
        source.write("link/identity.key", "LINK-PRIVATE-KEY");
        bk_bundles::restore::put_state(&mut source.ws.write(), scenario.at("before").at("state").as_object().cloned().unwrap_or_default(), &[]);
        let (rich, _) = rich_ids();
        let exported = source
            .bundles
            .local()
            .expect("open")
            .export_bot(&rich, scenario.at("host"), scenario.at("prior"), &ExportOptions { schema_version: 2, frame_blob_snapshot_dir: None })
            .expect("a bundle");
        let text = format!("{}{}", exported.payload, exported.manifest);
        for secret in ["VAULT-SECRET-VALUE-1", "VAULT-SECRET-VALUE-2", "VAULT-KEY-MATERIAL", "LINK-TOKEN-SECRET", "LINK-PRIVATE-KEY"] {
            assert!(!text.contains(secret), "{secret} is in the bundle");
        }
        assert_eq!(exported.payload.at("vaultNote").at("leftBehindCount"), &json!(2), "only how many were left behind");
        // The backup of an undo does not take them either.
        let snapshot = bk_convert::snapshot::create_conversion_snapshot(&source.bundles.local().expect("open"), "job", "Node").expect("a snapshot");
        let backup = std::path::PathBuf::from(snapshot.text("path").unwrap_or_default());
        assert!(!backup.join("vault.json").exists() && !backup.join("vault.key").exists() && !backup.join("link").exists());
    });
}

#[cfg(unix)]
/// A file outside the data folder that nothing may read through a link.
fn outside(world: &World) -> std::path::PathBuf {
    let path = world.dir.path().join("outside-secret.txt");
    std::fs::write(&path, "OUTSIDE-SECRET-CONTENT").expect("a file");
    path
}

#[cfg(unix)]
#[test]
fn links_inside_a_bots_folders_are_never_followed() {
    run(async {
        let scenario = scenario("rich");
        let source = rebuild(scenario);
        let secret = outside(&source);
        let (rich, _) = rich_ids();
        let link = |at: &str| {
            let path = source.file(at);
            std::fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
            std::os::unix::fs::symlink(&secret, &path).expect("a link");
        };
        link(&format!("memory/{rich}/leak.md"));
        link("goals/goal-top/notes/leak.md");
        link("goals/goal-top/files/leak.bin");
        link("skills/deploy-helper/leak.txt");
        std::os::unix::fs::symlink(secret.parent().expect("a folder"), source.file(&format!("memory/{rich}/linked-folder"))).expect("a link");
        let options = ExportOptions { schema_version: 2, frame_blob_snapshot_dir: None };
        let exported =
            source.bundles.local().expect("open").export_bot(&rich, scenario.at("host"), scenario.at("prior"), &options).expect("a bundle without them");
        assert!(!exported.payload.to_string().contains("OUTSIDE-SECRET-CONTENT"));
        assert!(!exported.payload.to_string().contains("leak"), "{}", exported.payload.at("continuity").at("files"));
        // A panel page that is a link stops the export, since the page itself would be read through it.
        let frame = "11111111-1111-4111-8111-111111111111";
        std::fs::remove_file(source.file(&format!("frames/{frame}.html"))).expect("a file");
        std::os::unix::fs::symlink(&secret, source.file(&format!("frames/{frame}.html"))).expect("a link");
        let refused = source.bundles.local().expect("open").export_bot(&rich, scenario.at("host"), scenario.at("prior"), &options);
        assert!(refused.is_err(), "a panel page that is a link is refused");
    });
}

/// A bundle sent the way a source sends it; what the last call answered.
async fn send(target: &World, payload: &Value, transfer: &str) -> bk_base::Result<Value> {
    let peer = Peer {
        profile_id: PROFILE.into(),
        server_id: "src".into(),
        server_key: "src-key".into(),
        name: "Source Mac".into(),
        target_id: target.id.clone(),
        target_key: format!("{}-key", target.id),
        target_name: "Target".into(),
    };
    let bytes = serde_json::to_vec(payload).expect("JSON");
    let begin = json!({
        "transferId": transfer, "jobId": "job-1", "botId": payload.at("bot").at("id").clone(), "manifest": compute_bundle_manifest(payload),
        "payloadSha256": sha256_hex(&bytes), "totalChunks": 1, "totalBytes": bytes.len(),
    });
    target.bundles.receive_migration(&peer, "migrate.begin", begin).await?;
    target
        .bundles
        .receive_migration(&peer, "migrate.chunk", json!({"transferId": transfer, "index": 0, "data": STANDARD.encode(&bytes), "sha256": sha256_hex(&bytes)}))
        .await?;
    target.bundles.receive_migration(&peer, "migrate.commit", json!({"transferId": transfer})).await
}

/// The rich bundle without the parts that need files beside it.
fn plain_payload() -> Value {
    let mut payload = scenario("rich").at("export").at("payload").clone();
    payload.put("frames", json!({}));
    for goal in payload.get_mut("goals").and_then(Value::as_array_mut).into_iter().flatten() {
        goal.put("attachments", json!([]));
    }
    payload
}

#[test]
fn a_bundle_that_names_a_path_outside_the_bots_folders_is_refused_and_leaves_nothing_behind() {
    run(async {
        type Mutation = (&'static str, Box<dyn Fn(&mut Value)>);
        let mutations: Vec<Mutation> = vec![
            ("a memory file above the folder", Box::new(|p| p.at_mut("continuity").at_mut("files").put("../escape.txt", "bad"))),
            ("an absolute memory file", Box::new(|p| p.at_mut("continuity").at_mut("files").put("/tmp/escape.txt", "bad"))),
            (
                "a people page above the store",
                Box::new(|p| p.at_mut("continuity").at_mut("owner").at_mut("people").at_mut("pages").put("../escape.jsonl", "{}\n")),
            ),
            ("a legacy markdown page", Box::new(|p| p.at_mut("continuity").at_mut("owner").at_mut("people").at_mut("pages").put("alice.md", "OVERWRITTEN"))),
            ("a skill file above the skill", Box::new(|p| p.at_mut("skills").at_index(0).at_mut("files").at_index(0).put("relPath", "../../escape.txt"))),
            ("a goal file above the goal", Box::new(|p| p.at_mut("goals").at_index(0).at_mut("textFiles").put("../evil.md", "bad"))),
        ];
        for (what, change) in mutations {
            let target = target_world("tgt");
            let before = common::tree(&target.data());
            let mut payload = plain_payload();
            change(&mut payload);
            let answer = send(&target, &payload, "t-escape").await;
            assert!(answer.is_err(), "{what} was accepted: {answer:?}");
            assert!(target.bot_ids().is_empty(), "{what}: a bot was left behind");
            let after = common::tree(&target.data());
            let added: Vec<&String> =
                after.keys().filter(|rel| !before.contains_key(*rel) && !rel.starts_with("workspace.") && !rel.starts_with("node-convert-")).collect();
            assert!(added.is_empty(), "{what}: files were left behind: {added:?}");
            assert!(!target.dir.path().join("escape.txt").exists() && !target.dir.path().join("data/escape.txt").exists(), "{what}");
        }
    });
}

#[cfg(unix)]
#[test]
fn a_destination_bank_file_that_is_a_link_stops_the_import_and_leaves_nothing_behind() {
    run(async {
        let target = target_world("tgt");
        let secret = outside(&target);
        std::fs::create_dir_all(target.file("memory/@owner/bank")).expect("a folder");
        std::os::unix::fs::symlink(&secret, target.file("memory/@owner/bank/world.jsonl")).expect("a link");
        let before = common::tree(&target.data());
        let answer = send(&target, &plain_payload(), "t-bank").await;
        assert!(answer.is_err(), "{answer:?}");
        assert!(target.bot_ids().is_empty());
        assert_eq!(std::fs::read_to_string(&secret).unwrap_or_default(), "OUTSIDE-SECRET-CONTENT", "what the link points at is untouched");
        let after = common::tree(&target.data());
        let added: Vec<&String> =
            after.keys().filter(|rel| !before.contains_key(*rel) && !rel.starts_with("workspace.") && !rel.starts_with("node-convert-")).collect();
        assert!(added.is_empty(), "{added:?}");
    });
}

trait Walk {
    fn at_mut(&mut self, key: &str) -> &mut Value;
    fn at_index(&mut self, index: usize) -> &mut Value;
}

impl Walk for Value {
    fn at_mut(&mut self, key: &str) -> &mut Value {
        if !self.is_object() {
            *self = json!({});
        }
        self.as_object_mut().expect("an object").entry(key).or_insert(Value::Null)
    }

    fn at_index(&mut self, index: usize) -> &mut Value {
        &mut self.as_array_mut().expect("an array")[index]
    }
}

/// The tool rules of a bot as the database holds them.
fn tool_rules(world: &World, bot: &str) -> Vec<Vec<Value>> {
    world.ws.store().query("SELECT scope, target, setting FROM bot_tool_policy WHERE bot_id = ? ORDER BY scope, target", &[json!(bot)]).expect("rows")
}

/// What a routine is limited to, as the database holds it.
fn routine_limits(world: &World, routine: &str) -> Vec<Vec<Value>> {
    world
        .ws
        .store()
        .query("SELECT target, level FROM scope_tool_policy WHERE scope_kind = 'routine' AND scope_id = ? ORDER BY target", &[json!(routine)])
        .expect("rows")
}

fn uses(world: &World, bot: &str) -> Vec<Vec<Value>> {
    world.ws.store().query("SELECT tool, count FROM tool_usage WHERE bot_id = ?", &[json!(bot)]).expect("rows")
}

#[test]
fn a_move_leaves_the_tool_rules_and_what_was_learned_so_undo_brings_the_bot_back_with_them() {
    run(async {
        let source = World::with_features("src", |ws, registry| {
            bk_tools::feature::install(ws, registry);
            bk_learning::feature::install(ws, registry);
        });
        let target = World::new("tgt");
        source.link(&target);
        add_bot(&source, "bot-a", "Alpha");
        add_bot(&source, "bot-k", "Keeper");
        source.call("setBotToolPolicy", vec![json!("bot-a"), json!("browser"), json!("off")]).await.expect("a rule");
        source.write("hill-climber/bot-a/state.json", "{\"learned\":true}");
        add_routine(&source, "bot-a", true);
        source.call("setRoutineToolScope", vec![json!("chat-bot-a"), json!("browser"), json!("off")]).await.expect("a limit");
        let used = "INSERT INTO tool_usage (bot_id, tool, count, last_used) VALUES ('bot-a', 'web_search', 3, 1)";
        source.ws.store().execute(used, &[]).expect("a count");
        let rules = tool_rules(&source, "bot-a");
        assert_eq!(rules.len(), 1);
        let limits = routine_limits(&source, "chat-bot-a");
        assert_eq!(limits.len(), 1);

        let input =
            json!({"nodeName": "Edge Node", "botActions": [{"botId": "bot-a", "action": "move", "targetHostId": "tgt"}, {"botId": "bot-k", "action": "keep"}]});
        let moved = source.call("nodeConvertRun", vec![input]).await.expect("a run");
        assert_eq!(moved.at("job").text("status"), Some("completed"), "{moved}");
        assert!(!source.has_bot("bot-a"));
        // `removeBotForConversion` leaves both here, and the undo snapshot holds neither.
        assert_eq!(tool_rules(&source, "bot-a"), rules, "the bot's tool rules stay");
        assert_eq!(routine_limits(&source, "chat-bot-a"), limits, "and the limits of its routine");
        assert_eq!(uses(&source, "bot-a"), [[json!("web_search"), json!(3)]]);
        assert_eq!(source.read("hill-climber/bot-a/state.json").as_deref(), Some("{\"learned\":true}"));

        let snapshot = moved.at("job").text("snapshotId").expect("a snapshot").to_owned();
        source.call("nodeConvertUndo", vec![json!(snapshot)]).await.expect("an undo");
        assert!(source.has_bot("bot-a"));
        assert_eq!(tool_rules(&source, "bot-a"), rules, "a bot brought back still has what it was forbidden");
        assert_eq!(routine_limits(&source, "chat-bot-a"), limits);
        assert_eq!(source.read("hill-climber/bot-a/state.json").as_deref(), Some("{\"learned\":true}"));
    });
}

#[test]
fn a_stop_in_the_middle_of_a_removal_gets_the_learned_folder_back_at_the_next_start() {
    run(async {
        let dir = tempfile::tempdir().expect("a folder");
        let data = dir.path().join("data");
        let aside = data.join("hill-climber/.moving-bot-a");
        std::fs::create_dir_all(&aside).expect("a folder");
        std::fs::write(aside.join("state.json"), "{}").expect("a file");
        let world = World::at("src", Arc::new(NoHooks), dir, data);
        assert_eq!(world.read("hill-climber/bot-a/state.json").as_deref(), Some("{}"));
        assert!(!world.file("hill-climber/.moving-bot-a").exists());
    });
}
