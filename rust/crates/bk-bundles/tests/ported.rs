//! The tests of `desktop/test/node-convert.test.mjs` from the v1 and v2 digest test onward, run on two Rust computers. The
//! legacy computers of the JavaScript tests are stand-ins that answer the way an older host does.

mod common;

use std::{collections::BTreeMap, sync::Arc};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, JsonMut, Value, json};
use bk_convert::{
    manifest::{compute_bundle_manifest, verify_transfer_receipt},
    source::{ExportOptions, Exported, Source},
    text::{locale_compare, sha256_hex},
};
use bk_node::ports::Conversions;
use bk_teamwork::peers::Peer;
use common::{PROFILE, World, add_bot, add_bot_to, add_chat, add_routine, edit_message, live_routines, push_message, put_chat, put_memory, run};
use parking_lot::Mutex;

fn export(world: &World, bot: &str) -> Exported {
    world
        .bundles
        .local()
        .expect("open")
        .export_bot(bot, &json!({}), &Value::Null, &ExportOptions { schema_version: 2, frame_blob_snapshot_dir: None })
        .expect("a bundle")
}

/// The exact manifest digest of the first version: ordinary messages hash only role, text and time.
fn legacy_canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(legacy_canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|key| format!("{}:{}", serde_json::to_string(key).unwrap_or_default(), legacy_canonical(&map[*key])))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => other.to_string(),
    }
}

fn legacy_v1_sha(bundle: &Value) -> String {
    let text = |value: &Value, key: &str| value.text(key).unwrap_or_default().to_owned();
    let sorted = |mut items: Vec<Value>, key: &str| {
        items.sort_by(|a, b| locale_compare(a.text(key).unwrap_or_default(), b.text(key).unwrap_or_default()));
        items
    };
    let bot = bundle.at("bot");
    let list_or = |key: &str| if bot.at(key).is_array() { bot.at(key).clone() } else { json!([]) };
    let feed = bundle.text("feedTaste").map(|text| text.replace("\r\n", "\n").trim().to_owned()).unwrap_or_default();
    let mut profiles: Vec<(String, Value)> = bundle
        .at("profileFiles")
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, text)| text.as_str().is_some_and(|text| !text.is_empty()))
        .map(|(key, text)| (key.clone(), text.clone()))
        .collect();
    profiles.sort_by(|a, b| locale_compare(&a.0, &b.0));
    let mut chats: Vec<Value> = bundle
        .list("chats")
        .iter()
        .map(|chat| {
            json!({
                "title": text(chat, "title"), "main": json!(chat.yes("main")),
                "messages": chat.list("messages").iter().map(|msg| json!({"role": text(msg, "role"), "text": text(msg, "text"), "time": msg.at("time").as_i64().unwrap_or(0)})).collect::<Vec<_>>(),
                "schedules": chat.list("schedules").iter().map(|sched| json!({"name": text(sched, "name"), "prompt": text(sched, "prompt"), "cron": text(sched, "cron"), "timezone": text(sched, "timezone"), "recurring": sched.yes("recurring"), "routine": sched.yes("routine")})).collect::<Vec<_>>(),
            })
        })
        .collect();
    chats.sort_by(|a, b| match (a.yes("main"), b.yes("main")) {
        (x, y) if x == y => locale_compare(a.text("title").unwrap_or_default(), b.text("title").unwrap_or_default()),
        (true, _) => std::cmp::Ordering::Less,
        _ => std::cmp::Ordering::Greater,
    });
    let panels = sorted(bundle.list("panels").iter().map(|panel| json!({"key": text(panel, "key"), "title": text(panel, "title"), "blocks": if panel.at("blocks").is_array() { panel.at("blocks").clone() } else { json!([]) }})).collect(), "key");
    let skills = sorted(
        bundle
            .list("skills")
            .iter()
            .map(|skill| {
                let files = sorted(
                    skill
                        .list("files")
                        .iter()
                        .map(|file| json!({"relPath": text(file, "relPath"), "sha256": sha256_hex(text(file, "contentBase64"))}))
                        .collect(),
                    "relPath",
                );
                json!({"name": text(skill, "name"), "files": files})
            })
            .collect(),
        "name",
    );
    let plugins = sorted(
        bundle
            .list("pluginEnablement")
            .iter()
            .map(|item| json!({"id": item.at("id").clone(), "name": item.at("name").clone(), "scope": item.at("scope").clone()}))
            .collect(),
        "id",
    );
    let refs = sorted(
        bundle
            .list("projectRefs")
            .iter()
            .map(|item| json!({"id": item.at("id").clone(), "name": item.at("name").clone(), "folder": text(item, "folder")}))
            .collect(),
        "id",
    );
    let mut normalized = json!({
        "bot": {"name": text(bot, "name"), "role": text(bot, "role"), "instructions": text(bot, "instructions"), "summary": text(bot, "summary"), "skillsOff": list_or("skillsOff"), "mcpOff": list_or("mcpOff")},
        "profileFiles": profiles.into_iter().collect::<serde_json::Map<String, Value>>(),
        "memory": bundle.text("memory").unwrap_or_default().replace("\r\n", "\n").trim(),
        "chats": chats, "panels": panels, "skills": skills, "pluginEnablement": plugins, "projectRefs": refs,
    });
    if !feed.is_empty() {
        normalized.put("feedTaste", feed);
    }
    sha256_hex(legacy_canonical(&normalized))
}

/// What a first-version destination reports back: ten fields, no more.
fn legacy_receipt(manifest: &Value) -> Value {
    let mut out = bk_base::Map::new();
    for key in [
        "chatCount",
        "messageCount",
        "routineCount",
        "panelCount",
        "profileFileCount",
        "skillCount",
        "pluginCount",
        "projectRefCount",
        "memoryBytes",
        "contentSha256",
    ] {
        out.insert(key.into(), manifest.at(key).clone());
    }
    Value::Object(out)
}

fn move_plan(source: &World, bot: &str, target: &str, name: &str) -> Value {
    let actions: Vec<Value> = source
        .bot_ids()
        .into_iter()
        .map(|id| if id == bot { json!({"botId": id, "action": "move", "targetHostId": target}) } else { json!({"botId": id, "action": "keep"}) })
        .collect();
    json!({"nodeName": name, "botActions": actions})
}

fn sender(server: &str, target: &str) -> Peer {
    Peer {
        profile_id: PROFILE.into(),
        server_id: server.into(),
        server_key: format!("{server}-key"),
        name: "Old Mac".into(),
        target_id: target.into(),
        target_key: format!("{target}-key"),
        target_name: "Target".into(),
    }
}

/// What an older computer answers while a move runs: it takes the bundle in chunks and checks only the first digest.
#[derive(Default)]
struct Legacy {
    chunks: BTreeMap<u64, String>,
    expected: String,
    receipt: Value,
    committed: bool,
}

fn legacy_target(target: &World, source: &World, bot: &str) {
    let state = Arc::new(Mutex::new(Legacy::default()));
    let caps = target.node.capabilities();
    let (ws, local, bot) = (target.ws.clone(), source.bundles.local().expect("open"), bot.to_owned());
    *source.wire.intercept.lock() = Some(Box::new(move |operation, payload| {
        let mut held = state.lock();
        match operation {
            "capabilities" => {
                let mut old = caps.clone();
                old.drop_field("migrationReceiptVersion");
                old.drop_field("capabilities");
                Some(Ok(old))
            }
            "migrate.begin" => {
                held.chunks.clear();
                held.expected = payload.at("manifest").text("contentSha256").unwrap_or_default().to_owned();
                Some(Ok(json!({"status": "ready", "alreadyImported": false, "receivedChunks": []})))
            }
            "migrate.chunk" => {
                held.chunks.insert(payload.at("index").as_u64().unwrap_or(0), payload.text("data").unwrap_or_default().to_owned());
                Some(Ok(json!({"received": payload.at("index").clone()})))
            }
            "migrate.commit" => {
                let joined: String = held.chunks.values().cloned().collect();
                let bundle: Value = serde_json::from_slice(&STANDARD.decode(joined).unwrap_or_default()).unwrap_or(Value::Null);
                let computed = legacy_v1_sha(&bundle);
                assert_eq!(computed, held.expected, "the older target accepts the digest of the first version");
                held.committed = true;
                let exported =
                    local.export_bot(&bot, &json!({}), &Value::Null, &ExportOptions { schema_version: 2, frame_blob_snapshot_dir: None }).expect("a bundle");
                let mut manifest = exported.manifest.clone();
                manifest.put("contentSha256", computed);
                held.receipt = legacy_receipt(&manifest);
                add_bot_to(&ws, "legacy-bot-1", bundle.at("bot").text("name").unwrap_or_default());
                Some(Ok(json!({"status": "committed", "botId": "legacy-bot-1", "verification": held.receipt.clone()})))
            }
            "migrate.verify" => {
                assert!(held.committed);
                Some(Ok(json!({"ok": true, "botId": "legacy-bot-1", "verification": held.receipt.clone()})))
            }
            "migrate.activate" => Some(Ok(json!({"activated": true, "routines": 1}))),
            _ => None,
        }
    }));
}

#[test]
fn the_first_version_digest_holds_in_both_directions_when_messages_carry_a_run_id() {
    run(async {
        let source = World::new("src");
        let legacy = World::new("host-target");
        source.link(&legacy);
        add_bot(&source, "bot-ordinary", "OrdinaryRunIdBot");
        add_bot(&source, "bot-keep", "Keeper");
        put_memory(&source, "bot-ordinary", "Prefers morning summaries.");
        add_routine(&source, "bot-ordinary", true);
        push_message(
            &source,
            "chat-bot-ordinary",
            json!({"role": "assistant", "text": "Completed regular reply.", "time": 1_700_000_005_000i64, "runId": "run_chat_42"}),
        );

        let exported = export(&source, "bot-ordinary");
        let manifest = &exported.manifest;
        assert_eq!(manifest.at("receiptVersion"), &json!(2));
        assert_eq!(manifest.at("traceCount"), &json!(0));
        assert_eq!(manifest.at("proactiveCardRefCount"), &json!(0));
        assert_eq!(manifest.at("requiresExtendedReceipt"), &json!(false));
        assert_eq!(
            manifest.text("contentSha256"),
            Some(legacy_v1_sha(&exported.payload).as_str()),
            "the first-version digest matches for ordinary messages with a run id"
        );
        assert!(manifest.at("extendedSha256").is_string());

        // Taking the run id off keeps the first-version digest and changes the extended one.
        let last = source.ws.read().chat("chat-bot-ordinary").map(|chat| chat.messages.len()).unwrap_or(0) - 1;
        edit_message(&source, "chat-bot-ordinary", last, |message| {
            message.run_id = None;
        });
        let without = export(&source, "bot-ordinary");
        assert_eq!(without.manifest.at("contentSha256"), manifest.at("contentSha256"));
        assert_ne!(without.manifest.at("extendedSha256"), manifest.at("extendedSha256"));
        edit_message(&source, "chat-bot-ordinary", last, |message| {
            message.run_id = Some("run_chat_42".into());
        });

        // A new source, an older destination: it checks only the first-version digest and answers with ten fields.
        legacy_target(&legacy, &source, "bot-ordinary");
        let result = source.call("nodeConvertRun", vec![move_plan(&source, "bot-ordinary", "host-target", "Edge Node")]).await.expect("a run");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{result}");
        assert!(!source.has_bot("bot-ordinary"), "the source bot goes only after the first-version receipt passed");
        assert!(legacy.ws.read().bots().iter().any(|bot| bot.name == "OrdinaryRunIdBot"));

        // An older source, a new destination: the receipt it gets back matches the ten fields byte for byte.
        let old_source = World::new("host-legacy-src");
        let fresh = World::new("host-target");
        old_source.link(&fresh);
        add_bot(&old_source, "bot-old", "LegacyOriginBot");
        put_memory(&old_source, "bot-old", "Kept on old host.");
        push_message(
            &old_source,
            "chat-bot-old",
            json!({"role": "assistant", "text": "Regular chat reply.", "time": 1_700_000_009_000i64, "runId": "run_legacy_1"}),
        );
        assert_eq!(fresh.node.capabilities().at("migrationReceiptVersion"), &json!(2));
        let old = export(&old_source, "bot-old");
        let mut v1_manifest = old.manifest.clone();
        v1_manifest.put("contentSha256", legacy_v1_sha(&old.payload));
        let v1_manifest = legacy_receipt(&v1_manifest);
        let bytes = serde_json::to_vec(&old.payload).expect("JSON");
        let digest = sha256_hex(&bytes);
        let peer = sender("host-legacy-src", "host-target");
        let begin = fresh
            .bundles
            .receive_migration(
                &peer,
                "migrate.begin",
                json!({"transferId": "mig-legacy-to-v2", "botId": "bot-old", "botName": "LegacyOriginBot", "manifest": v1_manifest, "totalChunks": 1, "totalBytes": bytes.len()}),
            )
            .await
            .expect("a begin");
        assert_eq!(begin.text("status"), Some("ready"));
        assert_eq!(begin.at("receiptVersion"), &json!(2));
        fresh
            .bundles
            .receive_migration(&peer, "migrate.chunk", json!({"transferId": "mig-legacy-to-v2", "index": 0, "data": STANDARD.encode(&bytes), "sha256": digest}))
            .await
            .expect("a chunk");
        let commit = fresh.bundles.receive_migration(&peer, "migrate.commit", json!({"transferId": "mig-legacy-to-v2"})).await.expect("a commit");
        assert_eq!(commit.text("status"), Some("imported"));
        let verified = fresh.bundles.receive_migration(&peer, "migrate.verify", json!({"transferId": "mig-legacy-to-v2"})).await.expect("a verify");
        assert_eq!(verified.text("status"), Some("imported"));
        assert_eq!(legacy_receipt(verified.at("verification")), v1_manifest, "the new destination's receipt matches the older source's byte for byte");
        assert!(verify_transfer_receipt(&v1_manifest, verified.at("verification")).ok);
        assert_eq!(live_routines(&fresh, commit.text("targetBotId").unwrap_or_default()), 0);
    });
}

/// A first-version destination that answers `migrate.begin` and refuses everything after it; the operations it saw are kept.
fn old_host_that_stops_at_begin(source: &World, target: &World, name: &str, says_it_is_old: bool) -> Arc<Mutex<Vec<String>>> {
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    let mut caps = target.node.capabilities();
    if says_it_is_old {
        caps.drop_field("migrationReceiptVersion");
        caps.drop_field("capabilities");
        caps.put("name", name);
    }
    *source.wire.intercept.lock() = Some(Box::new(move |operation, _| {
        if operation == "capabilities" {
            return Some(Ok(caps.clone()));
        }
        if operation.starts_with("migrate.") {
            log.lock().push(operation.to_owned());
            return Some(if operation == "migrate.begin" {
                Ok(json!({"status": "ready", "alreadyImported": false, "receivedChunks": []}))
            } else {
                Err(bk_base::Error::new(format!("Should never reach {operation}")))
            });
        }
        None
    }));
    seen
}

fn add_run_to(world: &World, run: Value) {
    use bk_state::Doc;
    world.ws.write().add_run(bk_state::Run::from_map(run.as_object().cloned().unwrap_or_default()));
}

fn bot_summary(world: &World, bot: &str) -> Value {
    world.bundles.local().expect("open").inventory().list("bots").iter().find(|item| item.text("id") == Some(bot)).cloned().expect("a bot in the inventory")
}

#[test]
fn trace_bearing_and_proactive_card_bots_need_an_updated_destination_and_refuse_older_ones_safely() {
    run(async {
        // A bot with a proactive trace.
        {
            let (source, target) = (World::new("src"), World::new("host-target"));
            source.link(&target);
            add_bot(&source, "bot-traced", "TracedBot");
            add_bot(&source, "bot-keep", "Keeper");
            add_routine(&source, "bot-traced", true);
            let known = |id: &str| id == "bot-traced";
            let store = bk_proactive::traces::Store { dir: &source.data(), known: &known };
            bk_proactive::traces::append_trace(
                &store,
                "bot-traced",
                &json!({"runId": "run_trace_compat_1", "at": common::FIXED_NOW, "wakeReason": "sweep", "outcome": "alerted", "cardId": "card_trace_compat_1"}),
                common::FIXED_NOW,
            )
            .expect("a trace");
            let summary = bot_summary(&source, "bot-traced");
            assert_eq!(summary.at("traceCount"), &json!(1));
            assert_eq!(summary.at("requiresExtendedReceipt"), &json!(true));

            // The plan refuses an older destination and accepts an updated one.
            let ops = old_host_that_stops_at_begin(&source, &target, "Older Mac", true);
            let input = move_plan(&source, "bot-traced", "host-target", "Edge Node");
            let planned = source.call("nodeConvertPlan", vec![input.clone()]).await.expect("a plan");
            assert_eq!(planned.at("valid"), &json!(false));
            assert!(planned.at("errors").to_string().contains("Update Botkins on Older Mac"), "{planned}");
            *source.wire.intercept.lock() = None;
            let planned = source.call("nodeConvertPlan", vec![input.clone()]).await.expect("a plan");
            assert_eq!(planned.at("valid"), &json!(true), "{planned}");

            // A move to an older destination stops before any chunk and leaves the bot and its routine as they were.
            let ops_called = {
                // Its capabilities say it is current, but its begin answer has no receipt version.
                old_host_that_stops_at_begin(&source, &target, "Older Mac", false)
            };
            let result = source.call("nodeConvertRun", vec![input]).await.expect("a run");
            assert_eq!(result.at("job").text("status"), Some("failed"), "{result}");
            let item = result.at("job").list("items").iter().find(|item| item.text("botId") == Some("bot-traced")).cloned().expect("an item");
            assert_eq!(item.text("stage"), Some("failed"));
            assert!(item.text("error").unwrap_or_default().contains("Update Botkins"), "{item}");
            assert_eq!(ops_called.lock().clone(), vec!["migrate.begin".to_owned()], "it must refuse before uploading chunks or committing");
            assert!(source.has_bot("bot-traced"));
            assert_eq!(live_routines(&source, "bot-traced"), 1, "the routine is on again here");

            // An older receipt cannot vouch for it, and the traces stay out of the continuity files.
            let exported = export(&source, "bot-traced");
            assert!(exported.payload.at("continuity").at("files").get("traces.jsonl").is_none(), "traces stay in payload.traces");
            let check = verify_transfer_receipt(&exported.manifest, &legacy_receipt(&exported.manifest));
            assert!(!check.ok && check.incompatible);
            assert!(check.reason.unwrap_or_default().contains("Update Botkins"));
            drop(ops);
        }

        // A bot with no traces file, only a proactive alert card.
        {
            let (source, target) = (World::new("src"), World::new("host-target"));
            source.link(&target);
            add_bot(&source, "bot-card", "CardOnlyBot");
            add_bot(&source, "bot-keep", "Keeper");
            common::push_message(
                &source,
                "chat-bot-card",
                json!({"role": "assistant", "text": "Order 42 was delivered.", "time": 1_700_000_012_000i64, "proactiveRunId": "run_card_only_1",
                    "alert": {"cardId": "card_1", "runId": "run_card_only_1", "title": "Order 42 was delivered"}}),
            );
            let summary = bot_summary(&source, "bot-card");
            assert_eq!(summary.at("traceCount"), &json!(0));
            assert_eq!(summary.at("proactiveCardRefCount"), &json!(1));
            assert_eq!(summary.at("requiresExtendedReceipt"), &json!(true));
            let _ = old_host_that_stops_at_begin(&source, &target, "Older Mac", true);
            let planned = source.call("nodeConvertPlan", vec![move_plan(&source, "bot-card", "host-target", "Edge Node")]).await.expect("a plan");
            assert_eq!(planned.at("valid"), &json!(false));
            assert!(planned.at("errors").to_string().contains("Update Botkins on Older Mac"));
            let exported = export(&source, "bot-card");
            let check = verify_transfer_receipt(&exported.manifest, &legacy_receipt(&exported.manifest));
            assert!(!check.ok && check.incompatible);
        }
    });
}

#[test]
fn saved_fork_alerts_need_an_updated_destination_and_fail_the_read_back_when_stale_or_removed() {
    run(async {
        let (source, legacy) = (World::new("src"), World::new("host-target"));
        source.link(&legacy);
        add_bot(&source, "bot-fork", "SavedForkAlertBot");
        add_bot(&source, "bot-keep", "Keeper");
        add_routine(&source, "bot-fork", true);
        let fork_run = "run_fork_alert_1";
        add_run_to(
            &source,
            json!({"id": fork_run, "chatId": "chat-bot-fork", "botId": "bot-fork", "status": "Done", "proactive": true, "time": 1_700_000_020_000i64, "delivery": {"to": "chat", "chatId": "chat-bot-fork"}}),
        );
        source.ws.write().chat_mut("chat-bot-fork").expect("a chat").extra.insert(
            "savedForks".into(),
            json!({"fork-archive-1": {"title": "Archived fork", "messages": [
                {"role": "user", "text": "Check my shipments.", "time": 1_700_000_019_000i64},
                {"role": "assistant", "text": "Order 88 was delivered.", "time": 1_700_000_020_000i64, "proactiveRunId": fork_run, "alert": {"runId": fork_run, "offer": {"label": "Track", "prompt": "Track 88"}}},
            ]}}),
        );
        // No traces and no top-level alert, yet the fork's alert is counted and needs an updated destination.
        let summary = bot_summary(&source, "bot-fork");
        assert_eq!(
            (summary.at("traceCount"), summary.at("proactiveCardRefCount"), summary.at("requiresExtendedReceipt")),
            (&json!(0), &json!(1), &json!(true))
        );
        let exported = export(&source, "bot-fork");
        assert_eq!(exported.manifest.at("traceCount"), &json!(0));
        assert_eq!(exported.manifest.at("proactiveCardRefCount"), &json!(1));
        assert_eq!(exported.manifest.at("requiresExtendedReceipt"), &json!(true));
        assert_eq!(exported.manifest.text("contentSha256"), Some(legacy_v1_sha(&exported.payload).as_str()), "the fork refs only enter the extended digest");

        let _ = old_host_that_stops_at_begin(&source, &legacy, "Older Mac", true);
        let input = move_plan(&source, "bot-fork", "host-target", "Edge Node");
        let planned = source.call("nodeConvertPlan", vec![input.clone()]).await.expect("a plan");
        assert_eq!(planned.at("valid"), &json!(false));
        let ops = old_host_that_stops_at_begin(&source, &legacy, "Older Mac", false);
        let attempt = source.call("nodeConvertRun", vec![input]).await.expect("a run");
        assert_eq!(attempt.at("job").text("status"), Some("failed"));
        assert_eq!(ops.lock().clone(), vec!["migrate.begin".to_owned()], "a fork-only alert must stop before the chunks");
        assert!(source.has_bot("bot-fork"));
        assert_eq!(live_routines(&source, "bot-fork"), 1);
        *source.wire.intercept.lock() = None;

        // A full import where the run id already exists on the destination rebinds the fork's alert and passes the receipt.
        let target = World::new("v2-target");
        let other_side = World::new("src-host");
        other_side.link(&target);
        add_run_to(&target, json!({"id": fork_run, "chatId": "other-chat", "botId": "other-bot", "status": "Done", "time": 1_700_000_010_000i64}));
        let peer = sender("src-host", "v2-target");
        let bytes = serde_json::to_vec(&exported.payload).expect("JSON");
        let digest = sha256_hex(&bytes);
        let call = |operation: &'static str, payload: Value| {
            let (target, peer) = (&target, &peer);
            async move { target.bundles.receive_migration(peer, operation, payload).await }
        };
        call("migrate.begin", json!({"transferId": "tr-fork-v2", "jobId": "job-fork-v2", "totalChunks": 1, "totalBytes": bytes.len(), "manifest": exported.manifest, "payloadSha256": digest})).await.expect("a begin");
        call("migrate.chunk", json!({"transferId": "tr-fork-v2", "index": 0, "data": STANDARD.encode(&bytes), "sha256": digest})).await.expect("a chunk");
        let committed = call("migrate.commit", json!({"transferId": "tr-fork-v2"})).await.expect("a commit");
        assert!(verify_transfer_receipt(&exported.manifest, committed.at("verification")).ok, "{committed}");
        let imported = committed.text("targetBotId").unwrap_or_default().to_owned();
        let chat_id = target.ws.read().chats().iter().find(|chat| chat.bot_id == imported).map(|chat| chat.id.clone()).expect("an imported chat");
        let alert_run = |target: &World| {
            let state = target.ws.read();
            state
                .chat(&chat_id)
                .and_then(|chat| {
                    chat.extra
                        .get("savedForks")
                        .map(|forks| forks.at("fork-archive-1").list("messages").get(1).map(|message| message.at("alert").at("runId").clone()))
                })
                .flatten()
        };
        let rebound = alert_run(&target).expect("the fork alert");
        assert_ne!(rebound, json!(fork_run), "the run id that collided was rebound on the destination");

        let verify = || call("migrate.verify", json!({"transferId": "tr-fork-v2"}));
        // A stale alert run id fails the read-back.
        let set_alert = |value: Value| {
            let mut state = target.ws.write();
            let chat = state.chat_mut(&chat_id).expect("a chat");
            if let Some(forks) = chat.extra.get_mut("savedForks") {
                forks.at_mut_path("fork-archive-1").expect("a fork")["messages"][1]["alert"]["runId"] = value;
            }
        };
        set_alert(json!(fork_run));
        let stale = verify().await.expect("a verify");
        assert!(!verify_transfer_receipt(&exported.manifest, stale.at("verification")).ok, "a stale fork alert fails the read-back");
        set_alert(rebound.clone());
        let again = verify().await.expect("a verify");
        assert!(verify_transfer_receipt(&exported.manifest, again.at("verification")).ok, "{again}");

        // A removed alert fails it too.
        let removed = {
            let mut state = target.ws.write();
            let chat = state.chat_mut(&chat_id).expect("a chat");
            let messages = chat
                .extra
                .get_mut("savedForks")
                .and_then(|forks| forks.get_mut("fork-archive-1"))
                .and_then(|fork| fork.get_mut("messages"))
                .and_then(Value::as_array_mut)
                .expect("messages");
            messages.pop().expect("a message")
        };
        let missing = verify().await.expect("a verify");
        assert!(!verify_transfer_receipt(&exported.manifest, missing.at("verification")).ok);
        assert_eq!(missing.at("verification").at("proactiveCardRefCount"), &json!(0));
        let mut state = target.ws.write();
        let messages = state
            .chat_mut(&chat_id)
            .expect("a chat")
            .extra
            .get_mut("savedForks")
            .and_then(|forks| forks.get_mut("fork-archive-1"))
            .and_then(|fork| fork.get_mut("messages"))
            .and_then(Value::as_array_mut)
            .expect("messages");
        messages.push(removed);
    });
}

trait AtPath {
    fn at_mut_path(&mut self, key: &str) -> Option<&mut Value>;
}

impl AtPath for Value {
    fn at_mut_path(&mut self, key: &str) -> Option<&mut Value> {
        self.get_mut(key)
    }
}

/// One whole transfer of a bundle to a computer, as a source sends it: begin, one chunk, commit.
async fn deliver(target: &World, peer: &Peer, payload: &Value, manifest: &Value, transfer: &str, bot: &str) -> bk_base::Result<(Value, Value)> {
    let bytes = serde_json::to_vec(payload).expect("JSON");
    let digest = sha256_hex(&bytes);
    let begin = target
        .bundles
        .receive_migration(peer, "migrate.begin", json!({"transferId": transfer, "jobId": "job-1", "botId": bot, "manifest": manifest, "payloadSha256": digest, "totalChunks": 1, "totalBytes": bytes.len()}))
        .await?;
    target
        .bundles
        .receive_migration(peer, "migrate.chunk", json!({"transferId": transfer, "index": 0, "data": STANDARD.encode(&bytes), "sha256": digest}))
        .await?;
    let commit = target.bundles.receive_migration(peer, "migrate.commit", json!({"transferId": transfer})).await?;
    Ok((begin, commit))
}

#[test]
fn a_populated_feed_taste_round_trips_through_export_import_and_both_receipt_versions() {
    run(async {
        let taste = "Likes concise morning digests.\nSkip noisy promo cards and weekend nudges.";
        // A new source, an older destination.
        let (source, legacy) = (World::new("src"), World::new("host-target"));
        source.link(&legacy);
        add_bot(&source, "bot-taste", "FeedTasteBot");
        add_bot(&source, "bot-keep", "Keeper");
        put_memory(&source, "bot-taste", "Prefers short summaries.");
        add_routine(&source, "bot-taste", true);
        source.write("memory/bot-taste/feed-taste.md", &format!("{taste}\n"));
        let exported = export(&source, "bot-taste");
        assert_eq!(exported.payload.text("feedTaste"), Some(taste));
        assert_eq!(exported.manifest.at("requiresExtendedReceipt"), &json!(false));
        assert_eq!(
            exported.manifest.text("contentSha256"),
            Some(legacy_v1_sha(&exported.payload).as_str()),
            "the first-version digest includes the normalized taste"
        );
        let mut without = exported.payload.clone();
        without.drop_field("feedTaste");
        assert_ne!(exported.manifest.text("contentSha256"), Some(legacy_v1_sha(&without).as_str()), "a populated taste changes the first-version digest");
        legacy_target(&legacy, &source, "bot-taste");
        let moved = source.call("nodeConvertRun", vec![move_plan(&source, "bot-taste", "host-target", "Edge Node")]).await.expect("a run");
        assert_eq!(moved.at("job").text("status"), Some("completed"), "{moved}");
        assert!(!source.has_bot("bot-taste"), "the source goes only after the first-version taste receipt passed");

        // An older source with a taste, a new destination.
        let (old_source, v2) = (World::new("host-legacy-src"), World::new("host-target"));
        old_source.link(&v2);
        add_bot(&old_source, "bot-old", "LegacyTasteSource");
        put_memory(&old_source, "bot-old", "Kept concise.");
        old_source.write("memory/bot-old/feed-taste.md", &format!("{taste}\n"));
        let old = export(&old_source, "bot-old");
        let mut v1_manifest = old.manifest.clone();
        v1_manifest.put("contentSha256", legacy_v1_sha(&old.payload));
        let v1_manifest = legacy_receipt(&v1_manifest);
        let (_, committed) =
            deliver(&v2, &sender("host-legacy-src", "host-target"), &old.payload, &v1_manifest, "mig-taste-v1-to-v2", "bot-old").await.expect("a transfer");
        assert_eq!(legacy_receipt(committed.at("verification")), v1_manifest);
        assert!(verify_transfer_receipt(&v1_manifest, committed.at("verification")).ok);
        let imported = committed.text("targetBotId").unwrap_or_default().to_owned();
        assert_eq!(v2.read(&format!("memory/{imported}/feed-taste.md")).unwrap_or_default().trim(), taste, "the taste reached the disk");

        // A taste changed behind the receipt's back fails the read-back under both versions.
        v2.write(&format!("memory/{imported}/feed-taste.md"), "Tampered taste summary.\n");
        let verified = v2
            .bundles
            .receive_migration(&sender("host-legacy-src", "host-target"), "migrate.verify", json!({"transferId": "mig-taste-v1-to-v2"}))
            .await
            .expect("a verify");
        assert!(!verify_transfer_receipt(&old.manifest, verified.at("verification")).ok, "a tampered taste fails the second-version receipt");
        assert!(!verify_transfer_receipt(&v1_manifest, verified.at("verification")).ok, "and the first-version receipt");
    });
}

#[test]
fn feed_taste_crosses_versions_in_both_directions_without_drift() {
    run(async {
        // A new source with a taste and nothing else, an older destination that omits the new manifest fields.
        let (source, old) = (World::new("host-source"), World::new("host-target"));
        source.link(&old);
        add_bot(&source, "bot-mover", "FeedTasteBot");
        add_bot(&source, "bot-keep", "Keeper");
        put_memory(&source, "bot-mover", "- Prefers deep technical essays");
        source.write("memory/bot-mover/feed-taste.md", "# Feed Taste\n- Likes systems engineering.\n");
        let exported = export(&source, "bot-mover");
        assert!(exported.payload.text("feedTaste").unwrap_or_default().contains("systems engineering"));
        assert!(exported.payload.at("continuity").at("files").get("feed-taste.md").is_none(), "the taste is in feedTaste and not in the continuity files");
        let (target_node, peer) = (old.bundles.clone(), sender("host-source", "host-target"));
        let handle = tokio::runtime::Handle::current();
        *source.wire.intercept.lock() = Some(Box::new(move |operation, payload| match operation {
            "capabilities" => Some(Ok(json!({"capabilities": []}))),
            "migrate.begin" => {
                for field in ["goalCount", "goalAttachmentCount", "continuityFileCount"] {
                    assert!(payload.at("manifest").get(field).is_none(), "an older manifest has no {field}");
                }
                None
            }
            "migrate.commit" => {
                let answer = tokio::task::block_in_place(|| handle.block_on(target_node.receive_migration(&peer, operation, payload.clone())));
                Some(answer.map(|mut answer| {
                    for field in ["goalCount", "goalAttachmentCount", "continuityFileCount"] {
                        if let Some(verification) = answer.at_mut_path("verification") {
                            verification.drop_field(field);
                        }
                    }
                    answer
                }))
            }
            _ => None,
        }));
        let moved = source.call("nodeConvertRun", vec![move_plan(&source, "bot-mover", "host-target", "Node V2")]).await.expect("a run");
        assert_eq!(moved.at("job").text("status"), Some("completed"), "{moved}");
        let on_old = old.bot_ids();
        assert_eq!(on_old.len(), 1);
        assert!(old.read(&format!("memory/{}/feed-taste.md", on_old[0])).unwrap_or_default().contains("systems engineering"));

        // An older source sends a first-version bundle with a taste to a new destination.
        let v2 = World::new("host-target");
        let sender_world = World::new("host-v1-source");
        sender_world.link(&v2);
        let mut v1_payload = exported.payload.clone();
        v1_payload.put("version", 1);
        v1_payload.drop_field("continuity");
        v1_payload.drop_field("goals");
        let v1_manifest = compute_bundle_manifest(&v1_payload);
        assert!(v1_manifest.get("goalCount").is_none() && v1_manifest.get("continuityFileCount").is_none());
        let (begin, commit) =
            deliver(&v2, &sender("host-v1-source", "host-target"), &v1_payload, &v1_manifest, "xfer-v1-to-v2", "bot-mover").await.expect("a transfer");
        assert_eq!(begin.text("status"), Some("ready"));
        assert!(commit.at("verification").get("goalCount").is_none(), "the read-back of a first-version bundle has no second-version keys");
        assert_eq!(commit.at("verification").at("contentSha256"), v1_manifest.at("contentSha256"), "the taste is not counted twice");
        assert!(verify_transfer_receipt(&v1_manifest, commit.at("verification")).ok);
        let imported = commit.text("targetBotId").unwrap_or_default().to_owned();
        assert!(v2.read(&format!("memory/{imported}/feed-taste.md")).unwrap_or_default().contains("systems engineering"));
    });
}

/// A memory record the way the JavaScript tests write them.
fn record(id: &str, kind: &str, text: &str, bots: &[&str], source: Value, at: i64) -> Value {
    json!({"v": 1, "id": id, "kind": kind, "text": text, "confidence": 0.95, "sensitivity": "normal", "source": source, "by": "bot", "bots": bots, "createdAt": at, "updatedAt": at})
}

fn write_jsonl(world: &World, rel: &str, records: &[Value]) {
    let text: String = records.iter().map(|record| format!("{record}\n")).collect();
    world.write(rel, &text);
}

fn read_jsonl(world: &World, rel: &str) -> Vec<Value> {
    world.read(rel).unwrap_or_default().lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

/// Sends a bundle with no bot id in `migrate.begin`, as the tests of the JavaScript do; the commit answer or its refusal.
async fn send_plain(target: &World, peer: &Peer, payload: &Value, manifest: &Value, transfer: &str) -> bk_base::Result<Value> {
    let bytes = serde_json::to_vec(payload).expect("JSON");
    let digest = sha256_hex(&bytes);
    target
        .bundles
        .receive_migration(
            peer,
            "migrate.begin",
            json!({"transferId": transfer, "jobId": "job-1", "manifest": manifest, "totalChunks": 1, "totalBytes": bytes.len()}),
        )
        .await?;
    target
        .bundles
        .receive_migration(peer, "migrate.chunk", json!({"transferId": transfer, "index": 0, "data": STANDARD.encode(&bytes), "sha256": digest}))
        .await?;
    target.bundles.receive_migration(peer, "migrate.commit", json!({"transferId": transfer})).await
}

#[cfg(unix)]
#[test]
fn a_scoped_transfer_exports_only_proven_bot_records_refuses_links_and_legacy_pages_and_rebuilds_the_views() {
    run(async {
        let (source, target) = (World::new("src-b1"), World::new("host-target"));
        source.link(&target);
        let (alpha, beta) = ("alpha-id", "beta-id");
        add_bot(&source, alpha, "AlphaMove");
        add_bot(&source, beta, "BetaStay");
        put_memory(&source, alpha, "Alpha hot fact.");
        put_memory(&source, beta, "Beta hot fact.");
        let chat = |bot: &str| format!("chat-{bot}");
        let src = |bot: &str, time: i64| json!({"type": "chat", "chatId": chat(bot), "message": 0, "messageTime": time, "botId": bot});
        source.write(
            "memory/@owner/people/index.json",
            &serde_json::to_string_pretty(&json!([
                {"slug": "alice", "label": "Alice Chen", "relation": "colleague", "bots": [alpha, beta]},
                {"slug": "carol", "label": "Carol BetaOnly", "relation": "vendor", "bots": [beta]},
                {"slug": "dave", "label": "Dave Legacy", "privateBetaNote": "BETA-ONLY-META"},
            ]))
            .expect("JSON"),
        );
        write_jsonl(
            &source,
            "memory/@owner/people/alice.jsonl",
            &[
                record("mem_alice_alpha", "world", "Alice leads the desktop roadmap.", &[alpha], src(alpha, 1_700_001_000_000), 1_700_001_000_000),
                record("mem_alice_beta", "world", "BETA-PRIVATE-ALICE-FACT", &[beta], src(beta, 1_700_001_001_000), 1_700_001_001_000),
            ],
        );
        write_jsonl(
            &source,
            "memory/@owner/people/dave.jsonl",
            &[
                record("mem_dave_alpha", "world", "Dave handles build tooling.", &[alpha], src(alpha, 1_700_001_000_000), 1_700_001_002_000),
                record("mem_dave_beta", "world", "BETA-PRIVATE-DAVE-FACT", &[beta], src(beta, 1_700_001_001_000), 1_700_001_003_000),
            ],
        );
        source.write("memory/@owner/people/alice.md", "# Alice\n- BETA-PRIVATE-MARKDOWN\n");
        // Files outside the data folder, reached by links from the people store, the daily log and the bank.
        let outside = source.dir.path().join("outside");
        std::fs::create_dir_all(&outside).expect("a folder");
        let escaped = outside.join("secret.jsonl");
        std::fs::write(
            &escaped,
            format!(
                "{}\n",
                record(
                    "mem_escaped_1",
                    "opinion",
                    "OUTSIDE-SYMLINK-SECRET",
                    &[alpha],
                    json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": alpha}),
                    1_700_001_004_000
                )
            ),
        )
        .expect("a file");
        for rel in ["memory/@owner/people/escaped.jsonl", &format!("memory/{alpha}/daily/2026-12-09.jsonl"), "memory/@owner/bank/opinion.jsonl"] {
            std::fs::create_dir_all(source.file(rel).parent().expect("a parent")).expect("a folder");
            std::os::unix::fs::symlink(&escaped, source.file(rel)).expect("a link");
        }

        let exported = export(&source, alpha);
        let people = exported.payload.at("continuity").at("owner").at("people");
        let mut pages: Vec<&String> = people.at("pages").as_object().expect("pages").keys().collect();
        pages.sort();
        assert_eq!(pages, ["alice.jsonl", "dave.jsonl"]);
        assert!(people.at("pages").get("alice.md").is_none(), "legacy pages are never exported");
        assert!(people.at("pages").get("escaped.jsonl").is_none(), "linked pages are left out");
        let text = exported.payload.to_string();
        assert!(!text.contains("BETA-PRIVATE") && !text.contains("BETA-ONLY-META") && !text.contains("OUTSIDE-SYMLINK-SECRET"));
        assert!(people.list("index").iter().all(|entry| entry.text("slug") != Some("carol")), "another bot's entries are left out");
        assert_eq!(
            people.list("index").iter().find(|entry| entry.text("slug") == Some("dave")),
            Some(&json!({"slug": "dave", "label": "Dave Legacy", "bots": [alpha]}))
        );

        // What the destination already had must survive.
        target.write("memory/@owner/people/alice.md", "# Alice\n- TARGET-EXISTING-MARKDOWN\n");
        target.write(
            "memory/@owner/people/index.json",
            &serde_json::to_string_pretty(&json!([
                {"slug": "alice", "label": "Alice TargetLabel", "relation": "mentor", "bots": ["target-other"]},
                {"slug": "target-secret", "label": "Target Untagged Secret"},
            ]))
            .expect("JSON"),
        );
        write_jsonl(
            &target,
            "memory/@owner/people/alice.jsonl",
            &[record(
                "mem_alice_target_other",
                "world",
                "TARGET-OTHER-BOT-ALICE-FACT",
                &["target-other"],
                json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": "target-other"}),
                1_700_000_001_000,
            )],
        );

        let peer = sender("src-b1", "host-target");
        let committed = send_plain(&target, &peer, &exported.payload, &exported.manifest, "tr-b1-good").await.expect("a commit");
        assert!(verify_transfer_receipt(&exported.manifest, committed.at("verification")).ok);
        assert_eq!(target.read("memory/@owner/people/alice.md").as_deref(), Some("# Alice\n- TARGET-EXISTING-MARKDOWN\n"));
        let alice = read_jsonl(&target, "memory/@owner/people/alice.jsonl");
        assert!(alice.iter().any(|r| r.text("id") == Some("mem_alice_target_other")));
        assert!(alice.iter().any(|r| r.text("id") == Some("mem_alice_alpha")));
        assert!(!alice.iter().any(|r| r.text("id") == Some("mem_alice_beta")));
        let imported = committed.text("targetBotId").unwrap_or_default().to_owned();
        let derived = target.read(&format!("memory/{imported}/derived/people-index.md")).unwrap_or_default();
        assert!(derived.contains("Alice Chen") && derived.contains("Alice leads the desktop roadmap."), "{derived}");
        for hidden in ["TARGET-OTHER-BOT", "Target Untagged Secret", "BETA-PRIVATE"] {
            assert!(!derived.contains(hidden), "{hidden} is in the rebuilt view");
        }

        // Crafted bundles with legacy pages or paths above the store are refused before anything changes.
        let bots_before = target.bot_ids().len();
        for (label, change) in [
            ("legacy-md", Box::new(|p: &mut Value| p["continuity"]["owner"]["people"]["pages"]["alice.md"] = json!("OVERWRITTEN")) as Box<dyn Fn(&mut Value)>),
            ("traversal-page", Box::new(|p: &mut Value| p["continuity"]["owner"]["people"]["pages"]["../escape.jsonl"] = json!("{}\n"))),
            ("traversal-continuity", Box::new(|p: &mut Value| p["continuity"]["files"]["../escape.txt"] = json!("bad"))),
        ] {
            let mut bad = exported.payload.clone();
            bad["bot"]["id"] = json!(format!("bad-{label}"));
            change(&mut bad);
            let refused = send_plain(&target, &peer, &bad, &compute_bundle_manifest(&bad), &format!("tr-b1-{label}")).await.expect_err("a refusal");
            assert!(refused.message().contains("Refusing out-of-scope"), "{label}: {}", refused.message());
        }
        assert_eq!(target.bot_ids().len(), bots_before);
        assert_eq!(target.read("memory/@owner/people/alice.md").as_deref(), Some("# Alice\n- TARGET-EXISTING-MARKDOWN\n"));
    });
}

#[test]
fn transfer_translates_provenance_across_daily_bank_and_named_records_and_marks_unmoved_sources_missing() {
    run(async {
        let (source, target) = (World::new("src-b2"), World::new("host-target"));
        source.link(&target);
        let (alpha, beta) = ("alpha-id", "beta-id");
        add_bot(&source, alpha, "AlphaProv");
        add_bot(&source, beta, "BetaUnmoved");
        let (moved_at, unmoved_at) = (1_700_002_000_000i64, 1_700_002_005_000i64);
        let (moved_run, unmoved_run) = ("run_prov_moved_1", "run_prov_unmoved_1");
        put_chat(
            &source,
            "chat-alpha-id",
            "Cycling Chat",
            vec![json!({"role": "user", "text": "I prefer cycling to work on Tuesdays.", "time": moved_at, "runId": moved_run})],
        );
        put_chat(
            &source,
            "chat-beta-id",
            "Beta Unmoved Chat",
            vec![json!({"role": "user", "text": "Unmoved source text from beta.", "time": unmoved_at, "runId": unmoved_run})],
        );
        add_run_to(&source, json!({"id": moved_run, "chatId": "chat-alpha-id", "botId": alpha, "status": "Done", "time": moved_at}));
        add_run_to(&source, json!({"id": unmoved_run, "chatId": "chat-beta-id", "botId": beta, "status": "Done", "time": unmoved_at}));
        let moved_src = json!({"type": "chat", "chatId": "chat-alpha-id", "message": 0, "messageTime": moved_at, "botId": alpha, "runId": moved_run});
        let unmoved_src = json!({"type": "chat", "chatId": "chat-beta-id", "message": 0, "messageTime": unmoved_at, "botId": beta, "runId": unmoved_run});

        // A daily record without an explicit bots field, a bank record and two named records, each with a moved and an unmoved source.
        let mut no_bots = record("day_prov_moved", "episode", "Commuted by bicycle on Tuesday.", &[], moved_src.clone(), moved_at);
        no_bots.drop_field("bots");
        no_bots.put("confidence", 0.9);
        write_jsonl(
            &source,
            &format!("memory/{alpha}/daily/2026-12-10.jsonl"),
            &[no_bots, record("day_prov_unmoved", "episode", "Referenced a fact from an unmoved chat.", &[alpha], unmoved_src.clone(), unmoved_at)],
        );
        write_jsonl(
            &source,
            "memory/@owner/bank/world.jsonl",
            &[
                record("mem_prov_moved", "world", "Owner prefers cycling to work on Tuesdays.", &[alpha], moved_src.clone(), moved_at),
                record("mem_prov_unmoved", "world", "Owner keeps spare bike tubes in the garage.", &[alpha], unmoved_src.clone(), unmoved_at),
            ],
        );
        source.write("memory/@owner/people/index.json", &json!([{"slug": "maya", "label": "Maya", "bots": [alpha]}]).to_string());
        write_jsonl(
            &source,
            "memory/@owner/people/maya.jsonl",
            &[
                record("mem_peep_moved", "world", "Maya joins the Tuesday bike commute.", &[alpha], moved_src, moved_at),
                record("mem_peep_unmoved", "world", "Maya recommended a local bike shop.", &[alpha], unmoved_src, unmoved_at),
            ],
        );

        // The destination already uses the bot id, both chat ids and the moved run id.
        add_bot_to(&target.ws, alpha, "CollidingBot");
        put_chat(
            &target,
            "chat-alpha-id",
            "UNRELATED DESTINATION MOVED COLLISION",
            vec![json!({"role": "user", "text": "WRONG COLLISION CHAT", "time": moved_at})],
        );
        add_chat(
            &target,
            json!({"id": "chat-beta-id", "botId": alpha, "title": "UNRELATED DESTINATION UNMOVED COLLISION", "main": false, "messages": [{"role": "user", "text": "WRONG UNMOVED COLLISION CHAT", "time": unmoved_at}]}),
        );
        add_run_to(&target, json!({"id": moved_run, "chatId": "chat-alpha-id", "botId": alpha, "status": "Done", "time": moved_at}));

        let exported = export(&source, alpha);
        let committed = send_plain(&target, &sender("src-b2", "host-target"), &exported.payload, &exported.manifest, "tr-b2").await.expect("a commit");
        let check = verify_transfer_receipt(&exported.manifest, committed.at("verification"));
        assert!(check.ok, "remapped provenance must pass the transfer receipt: {check:?}");

        let target_bot = committed.text("targetBotId").unwrap_or_default().to_owned();
        assert_ne!(target_bot, alpha);
        let (chat_id, run_id) = {
            let state = target.ws.read();
            let chat = state.chats().iter().find(|chat| chat.bot_id == target_bot).expect("the imported chat");
            let run = state.runs().iter().find(|run| run.bot_id.as_deref() == Some(target_bot.as_str())).expect("the imported run");
            assert!(chat.id != "chat-alpha-id" && run.id != moved_run);
            (chat.id.clone(), run.id.clone())
        };
        for caller in ["owner", "bot"] {
            for id in ["day_prov_moved", "mem_prov_moved", "mem_peep_moved"] {
                let explained = explain(&target, &target_bot, id, caller);
                assert_eq!(explained.at("count"), &json!(1), "{caller} finds {id}");
                let src = explained.list("entries")[0].at("source").clone();
                assert_eq!(src.text("status"), Some("found"), "{caller}: {id}: {src}");
                assert_eq!(src.text("chatId"), Some(chat_id.as_str()));
                assert_eq!(src.text("runId"), Some(run_id.as_str()));
                assert_eq!(src.text("botId"), Some(target_bot.as_str()));
                let excerpt = src.text("excerpt").unwrap_or_default().to_lowercase();
                assert!(excerpt.contains("cycling to work on tuesdays") && !excerpt.contains("wrong collision chat"), "{excerpt}");
            }
            for id in ["day_prov_unmoved", "mem_prov_unmoved", "mem_peep_unmoved"] {
                let explained = explain(&target, &target_bot, id, caller);
                assert_eq!(explained.at("count"), &json!(1), "{caller} finds {id}");
                let src = explained.list("entries")[0].at("source").clone();
                assert_eq!(src.text("status"), Some("missing"), "{caller}: {id}: {src}");
                assert_eq!(src.at("unmoved"), &json!(true));
                assert!(src.get("chatId").is_none() && src.get("excerpt").is_none(), "{src}");
            }
        }
    });
}

/// Why a bot believes something, as memory answers it on a computer.
fn explain(world: &World, bot: &str, id: &str, caller: &str) -> Value {
    let state = world.ws.read();
    bk_memory::recall::explain_tiered_memory(&bk_memory::live::Live::new(&world.ws, &state), bot, &json!({"id": id, "caller": caller})).expect("an explanation")
}

/// The conversion plan that moves one bot to `host-target` and keeps the rest.
fn move_only(source: &World, bot: &str, name: &str) -> Value {
    move_plan(source, bot, "host-target", name)
}

#[test]
fn the_receipt_covers_page_only_named_payloads_and_slug_only_index_labels_and_a_tampered_label_fails_before_the_source_is_touched() {
    run(async {
        // A page-only people payload still needs the extended receipt.
        let (source, target) = (World::new("src-b3"), World::new("host-target"));
        source.link(&target);
        let bot = "page-only";
        add_bot(&source, bot, "PageOnlyBot");
        let sam = |bot: &str, id: &str, text: &str, at: i64| {
            record(id, "world", text, &[bot], json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": bot}), at)
        };
        write_jsonl(&source, "memory/@owner/people/sam.jsonl", &[sam(bot, "mem_sam_only", "Sam coordinates Tuesday releases.", 1_700_003_000_000)]);
        assert!(source.bundles.local().expect("open").bot_has_continuity_data(bot));
        let page_only = export(&source, bot);
        assert_eq!(page_only.manifest.at("requiresExtendedReceipt"), &json!(true));
        assert_eq!(page_only.manifest.at("peoplePageCount"), &json!(1));
        assert_eq!(page_only.manifest.at("peopleIndexCount"), &json!(0));

        // Changing a label of the index changes the extended digest.
        source.write("memory/@owner/people/index.json", &json!([{"slug": "sam", "label": "Sam Original", "bots": [bot]}]).to_string());
        let original = export(&source, bot);
        source.write("memory/@owner/people/index.json", &json!([{"slug": "sam", "label": "Sam Renamed", "bots": [bot]}]).to_string());
        let renamed = export(&source, bot);
        assert_eq!(original.manifest.at("peopleIndexCount"), &json!(1));
        assert_ne!(original.manifest.at("extendedSha256"), renamed.manifest.at("extendedSha256"));

        // A bot id that the destination already uses is remapped and the conversion completes.
        add_bot_to(&target.ws, bot, "ExistingIdBot");
        let moved = source.call("nodeConvertRun", vec![move_only(&source, bot, "Edge Node")]).await.expect("a run");
        assert_eq!(moved.at("job").text("status"), Some("completed"), "{moved}");
        assert!(!source.has_bot(bot), "the source loses the bot only after the remap was read back");
        let copy = target.ws.read().bots().iter().find(|b| b.name == "PageOnlyBot").map(|b| b.id.clone()).expect("the moved bot");
        assert_ne!(copy, bot);

        // A label changed on the destination before the read-back fails the receipt and removes nothing.
        let (tamper_source, tamper_target) = (World::new("src-b3t"), World::new("host-target"));
        tamper_source.link(&tamper_target);
        let tamper = "tamper-guard";
        add_bot(&tamper_source, tamper, "TamperGuardBot");
        tamper_source.write("memory/@owner/people/index.json", &json!([{"slug": "sam", "label": "Sam Authentic", "bots": [tamper]}]).to_string());
        write_jsonl(&tamper_source, "memory/@owner/people/sam.jsonl", &[sam(tamper, "mem_sam_auth", "Sam authentic note.", 1_700_003_001_000)]);
        let index = tamper_target.file("memory/@owner/people/index.json");
        *tamper_source.wire.intercept.lock() = Some(Box::new(move |operation, _| {
            if operation == "migrate.verify" {
                let mut current: Value = serde_json::from_str(&std::fs::read_to_string(&index).expect("an index")).expect("JSON");
                current[0]["label"] = json!("Sam Tampered");
                std::fs::write(&index, current.to_string()).expect("a write");
            }
            None
        }));
        let failed = tamper_source.call("nodeConvertRun", vec![move_only(&tamper_source, tamper, "Edge Node")]).await.expect("a run answers");
        assert_eq!(failed.at("job").text("status"), Some("failed"), "a tampered label must fail the read-back: {failed}");
        assert!(tamper_source.has_bot(tamper), "nothing is removed when the receipt fails");
        assert!(read_jsonl(&tamper_source, "memory/@owner/people/sam.jsonl").iter().any(|r| r.text("id") == Some("mem_sam_auth")));
    });
}

#[cfg(unix)]
#[test]
fn links_above_the_data_folder_are_followed_while_links_inside_it_are_still_refused() {
    run(async {
        let outer = tempfile::tempdir().expect("a folder");
        let real = outer.path().join("real-parent");
        let link = outer.path().join("link-parent");
        for name in ["src", "tgt"] {
            std::fs::create_dir_all(real.join(name)).expect("a folder");
        }
        std::os::unix::fs::symlink(&real, &link).expect("a link");
        let open = |id: &str, name: &str| World::at(id, Arc::new(bk_bundles::NoHooks), tempfile::tempdir().expect("a folder"), link.join(name));
        let (source, target) = (open("src-anc", "src"), open("host-target", "tgt"));
        source.link(&target);

        let bot = "ancestor-bot";
        add_bot(&source, bot, "AncestorLinkBot");
        put_memory(&source, bot, "- Prefers espresso\n");
        let legacy = json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": bot});
        let mut daily = record("mem_ancestor_daily", "episode", "Checked macOS symlinked temp directory transfer.", &[], legacy.clone(), 1_700_004_001_000);
        daily.drop_field("bots");
        write_jsonl(&source, &format!("memory/{bot}/daily/2026-04-01.jsonl"), &[daily]);
        write_jsonl(
            &source,
            "memory/@owner/bank/rule.jsonl",
            &[record(
                "mem_ancestor_bank",
                "rule",
                "Always verify passport expiration under symlinked ancestor paths.",
                &[bot],
                legacy.clone(),
                1_700_004_001_500,
            )],
        );
        source.write("memory/@owner/people/index.json", &json!([{"slug": "jordan", "label": "Jordan", "bots": [bot]}]).to_string());
        write_jsonl(
            &source,
            "memory/@owner/people/jordan.jsonl",
            &[record("mem_ancestor_jordan", "world", "Jordan works in Austin.", &[bot], legacy.clone(), 1_700_004_002_000)],
        );
        let before = export(&source, bot);
        assert!(
            before.payload.at("continuity").at("owner").list("bank").iter().any(|entry| entry.text("id") == Some("mem_ancestor_bank")),
            "the bank is exported under a linked ancestor"
        );

        let moved = source.call("nodeConvertRun", vec![move_only(&source, bot, "Mac Ancestor Node")]).await.expect("a run");
        assert_eq!(moved.at("job").text("status"), Some("completed"), "{moved}");
        let copy = target.ws.read().bots().iter().find(|b| b.name == "AncestorLinkBot").map(|b| b.id.clone()).expect("the moved bot");
        assert!(read_jsonl(&target, "memory/@owner/people/jordan.jsonl").iter().any(|r| r.text("id") == Some("mem_ancestor_jordan")));
        assert_eq!(explain(&target, &copy, "mem_ancestor_bank", "owner").at("count"), &json!(1));

        // Links inside the data folder that point outside it stay refused.
        let secret = outer.path().join("outside-secret.jsonl");
        std::fs::write(
            &secret,
            format!(
                "{}\n",
                record(
                    "mem_outside_leak",
                    "opinion",
                    "Leaked outside bank file.",
                    &[&copy],
                    json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": copy}),
                    1_700_004_003_000
                )
            ),
        )
        .expect("a file");
        std::fs::create_dir_all(target.file(&format!("memory/{copy}/daily"))).expect("a folder");
        std::os::unix::fs::symlink(&secret, target.file(&format!("memory/{copy}/daily/2026-04-02.jsonl"))).expect("a link");
        std::os::unix::fs::symlink(&secret, target.file("memory/@owner/bank/opinion.jsonl")).expect("a link");
        let after = export(&target, &copy);
        let files: Vec<&String> = after.payload.at("continuity").at("files").as_object().map(|files| files.keys().collect()).unwrap_or_default();
        assert!(!files.iter().any(|path| path.contains("2026-04-02.jsonl")), "a daily link that leaves the folder is skipped");
        assert!(files.iter().any(|path| path.contains("2026-04-01.jsonl")), "the real daily file is still exported");
        let bank = after.payload.at("continuity").at("owner").list("bank");
        assert!(!bank.iter().any(|entry| entry.text("id") == Some("mem_outside_leak")), "a bank link that leaves the folder is skipped");
        assert!(bank.iter().any(|entry| entry.text("id") == Some("mem_ancestor_bank")));
    });
}

/// A person or group record of the named stores, with its subject.
fn subject_record(id: &str, kind: &str, text: &str, bot: &str, subject: (&str, &str), sensitivity: &str, at: i64) -> Value {
    let mut item = record(id, kind, text, &[bot], json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": bot}), at);
    item.put("by", "migration");
    item.put("confidence", if sensitivity == "sensitive" || id.contains("ZOE") || id.contains("MIA") { 0.95 } else { 0.9 });
    item.put("sensitivity", sensitivity);
    item.put("subject", json!({"type": subject.0, "slug": subject.1}));
    item
}

#[test]
fn a_bundle_import_rebuilds_the_closeness_ranked_people_index_within_its_cap_and_the_domain_views() {
    run(async {
        let (source, target) = (World::new("src-c6"), World::new("host-target"));
        source.link(&target);
        let bot = "bot-r1";
        add_bot(&source, bot, "R1Bot");
        let now = bk_base::time::now_ms();
        let day = 24 * 60 * 60 * 1000i64;
        let mut index = vec![
            json!({"slug": "zoe-partner", "name": "Zoe Lin", "aliases": ["Zo"], "relation": "partner", "lastSeen": now, "mentions": [now, now - day], "mentionCount": 2, "bots": [bot], "createdAt": now - day, "updatedAt": now}),
            json!({"slug": "aaron-distant", "name": "Aaron Cole", "aliases": [], "relation": "contact", "lastSeen": now - 120 * day, "mentions": [now - 120 * day], "mentionCount": 1, "bots": [bot], "createdAt": now - 120 * day, "updatedAt": now - 120 * day}),
            json!({"slug": "mia-child", "name": "Mia Lin", "aliases": ["Mimi"], "relation": "daughter", "isChild": true, "lastSeen": now - day, "mentions": [now - day], "mentionCount": 1, "bots": [bot], "createdAt": now - day, "updatedAt": now - day}),
        ];
        let page = |slug: &str, entry: Value| write_jsonl(&source, &format!("memory/@owner/people/{slug}.jsonl"), &[entry]);
        page(
            "zoe-partner",
            subject_record(
                "ppl_01MIGZOE000000000000000001",
                "person",
                "Designs ceramic lamp shades in Seattle.",
                bot,
                ("person", "zoe-partner"),
                "normal",
                now,
            ),
        );
        page(
            "aaron-distant",
            subject_record(
                "ppl_01MIGAARON0000000000000001",
                "person",
                "Met once at a packaging workshop.",
                bot,
                ("person", "aaron-distant"),
                "normal",
                now - 120 * day,
            ),
        );
        page(
            "mia-child",
            subject_record(
                "ppl_01MIGMIA000000000000000001",
                "person",
                "Takes beginner cello lessons on Thursdays.",
                bot,
                ("person", "mia-child"),
                "sensitive",
                now - day,
            ),
        );
        for i in 0..40i64 {
            let (slug, at) = (format!("filler-{i:02}"), now - (i + 10) * day);
            index.push(json!({"slug": slug, "name": format!("Contact {i:02}"), "aliases": [], "relation": "contact", "lastSeen": at, "mentions": [at], "mentionCount": 1, "bots": [bot], "createdAt": at, "updatedAt": at}));
            page(
                &slug,
                subject_record(
                    &format!("ppl_01MIGFIL{i:02}0000000000000001"),
                    "person",
                    &format!("Synthetic migrated contact number {i} working on industrial typography."),
                    bot,
                    ("person", &slug),
                    "normal",
                    at,
                ),
            );
        }
        source.write("memory/@owner/people/index.json", &serde_json::to_string_pretty(&index).expect("JSON"));
        source.write("memory/@owner/groups/index.json", &json!([{"slug": "cedar-club", "name": "Cedar Club", "aliases": ["Book Club"], "relation": "book club", "lastSeen": now, "mentions": [now, now - day], "mentionCount": 2, "bots": [bot], "createdAt": now - day, "updatedAt": now}]).to_string());
        write_jsonl(
            &source,
            "memory/@owner/groups/cedar-club.jsonl",
            &[subject_record("grp_01MIGCEDAR0000000000000001", "group", "Meets every third Thursday evening.", bot, ("group", "cedar-club"), "normal", now)],
        );
        let domain = |id: &str, kind: &str, domain: &str, text: &str, sensitivity: &str, confidence: f64| {
            let mut item = subject_record(id, kind, text, bot, ("person", "x"), sensitivity, now);
            item.drop_field("subject");
            item.put("domain", domain);
            item.put("confidence", confidence);
            item
        };
        write_jsonl(
            &source,
            "memory/@owner/bank/opinion.jsonl",
            &[domain("mem_01MIGFOOD00000000000000001", "opinion", "food", "Prefers black sesame gelato.", "normal", 0.9)],
        );
        write_jsonl(
            &source,
            "memory/@owner/bank/world.jsonl",
            &[
                domain("mem_01MIGHEALTH00000000000001", "world", "health", "Schedules annual dental cleanings in May.", "sensitive", 0.95),
                domain("mem_01MIGFIN000000000000000001", "world", "finance", "Holds a retirement brokerage account.", "sensitive", 0.95),
            ],
        );

        let exported = export(&source, bot);
        let committed = send_plain(&target, &sender("src-c6", "host-target"), &exported.payload, &exported.manifest, "tr-c6-r1").await.expect("a commit");
        assert!(verify_transfer_receipt(&exported.manifest, committed.at("verification")).ok);
        let imported = committed.text("targetBotId").unwrap_or_default().to_owned();
        let derived = |rel: &str| target.file(&format!("memory/{imported}/derived/{rel}"));

        assert!(derived("people-index.md").exists());
        assert!(!derived("groups-index.md").exists(), "an unused groups index is never written");
        let people = std::fs::read_to_string(derived("people-index.md")).expect("an index");
        let people = people.trim();
        assert!(people.len() <= 2048, "over the cap: {}", people.len());
        let lines: Vec<&str> = people.split('\n').collect();
        assert!(lines[0].starts_with("- Zoe Lin (Zo) \u{b7} partner"), "the closest person is first: {}", lines[0]);
        assert!(lines.contains(&"- Mia Lin \u{b7} daughter"), "a child shows name and relation only");
        assert!(!people.contains("Mimi") && !people.contains("cello lessons"));
        assert!(people.contains("Cedar Club (Book Club) \u{b7} book club"), "groups are in the people index");
        assert!(!people.contains("Aaron Cole"), "a distant contact is cut by the cap");

        let digest = std::fs::read_to_string(derived("domains.md")).expect("a digest");
        assert!(digest.lines().any(|line| line.starts_with("- food:") && line.contains("black sesame gelato")), "{digest}");
        let lower = digest.to_lowercase();
        assert!(!["dental", "brokerage", "health", "finance"].iter().any(|word| lower.contains(word)), "{digest}");
        assert!(derived("domains/food.md").exists());
        assert!(!derived("domains/health.md").exists() && !derived("domains/finance.md").exists());
    });
}

/// The page of a person or group as a bot reads it.
fn read_page(world: &World, bot: &str, slug: &str) -> Value {
    let state = world.ws.read();
    let live = bk_memory::live::Live::new(&world.ws, &state);
    let kind = Value::Null;
    bk_memory::people_ops::read_person_page(
        &live,
        &bk_memory::people_ops::ReadOpts { bot_id: Some(bot), caller: "bot", slug, query: "", kind: &kind, now: bk_base::time::now_ms() },
    )
    .expect("a page")
}

fn people_index_of(world: &World, bot: &str) -> String {
    let state = world.ws.read();
    let live = bk_memory::live::Live::new(&world.ws, &state);
    bk_memory::people::render_people_index_for_bot(&live, bot, bk_base::time::now_ms(), bk_memory::people::PEOPLE_PROMPT_MAX_BYTES).expect("an index")
}

#[test]
fn a_mixed_origin_transfer_drops_the_other_bots_summary_and_later_saves_keep_the_colliding_slug_rows() {
    run(async {
        let (source, target) = (World::new("src-s6"), World::new("host-target"));
        source.link(&target);
        let now = bk_base::time::now_ms();
        for (world, ids) in [(&source, vec!["bot-a", "bot-b"]), (&target, vec!["target-other"])] {
            for id in ids {
                add_bot(world, id, id);
            }
        }
        let alice = |name: &str, alias: &str, relation: &str, summary: &str, by: &str, bots: Value| json!({"slug": "alice", "name": name, "aliases": [alias], "relation": relation, "summary": summary, "summaryBy": by, "lastSeen": now, "mentions": [now], "mentionCount": 1, "bots": bots, "createdAt": now, "updatedAt": now});
        let fact = |id: &str, text: &str, bot: &str| {
            let mut item = subject_record(id, "person", text, bot, ("person", "alice"), "normal", now);
            item.put("by", "bot");
            item
        };
        source.write(
            "memory/@owner/people/index.json",
            &json!([alice("Alice Alpha", "AA-Src", "coworker", "Bot A private summary", "bot-a", json!(["bot-a", "bot-b"]))]).to_string(),
        );
        write_jsonl(
            &source,
            "memory/@owner/people/alice.jsonl",
            &[
                fact("ppl_01SENT5A000000000000000001", "Bot A fact about Alice.", "bot-a"),
                fact("ppl_01SENT5B000000000000000001", "Bot B fact about Alice.", "bot-b"),
            ],
        );

        // The other bot's summary does not leave with a bot that did not write it.
        let for_b = export(&source, "bot-b");
        let row_b =
            for_b.payload.at("continuity").at("owner").at("people").list("index").iter().find(|row| row.text("slug") == Some("alice")).cloned().expect("a row");
        assert!(row_b.get("summary").is_none() && row_b.get("summaryBy").is_none(), "{row_b}");
        let for_a = export(&source, "bot-a");
        let row_a =
            for_a.payload.at("continuity").at("owner").at("people").list("index").iter().find(|row| row.text("slug") == Some("alice")).cloned().expect("a row");
        assert_eq!(row_a.text("summary"), Some("Bot A private summary"));

        // The destination already has its own bot's private page with the same slug.
        target.write(
            "memory/@owner/people/index.json",
            &json!([alice("Alice Target", "AT-Private", "mentor", "Target private summary", "target-other", json!(["target-other"]))]).to_string(),
        );
        write_jsonl(&target, "memory/@owner/people/alice.jsonl", &[fact("ppl_01SENT6T000000000000000001", "Target-other fact about Alice.", "target-other")]);
        let committed = send_plain(&target, &sender("src-s6", "host-target"), &for_a.payload, &for_a.manifest, "tr-s6").await.expect("a commit");
        let moved = committed.text("targetBotId").unwrap_or_default().to_owned();

        // An unrelated save must keep both rows.
        {
            let state = target.ws.read();
            let live = bk_memory::live::Live::new(&target.ws, &state);
            let effects = bk_memory::live::Effects::new(&bk_memory::ground::Alone);
            let input = json!({"kind": "person", "name": "Unrelated Bob", "relation": "friend", "fact": "Builds model trains."});
            bk_memory::people_ops::People { ws: &live, nb: &effects }
                .upsert(&input, &bk_memory::people_ops::Upsert::owner(bk_base::time::now_ms()))
                .expect("a save");
        }
        let after: Value = serde_json::from_str(&target.read("memory/@owner/people/index.json").expect("an index")).expect("JSON");
        assert_eq!(after.as_array().expect("rows").iter().filter(|row| row.text("slug") == Some("alice")).count(), 2, "both rows of the slug stay");

        let theirs = read_page(&target, "target-other", "alice");
        assert_eq!(theirs.at("found"), &json!(true));
        assert_eq!(theirs.text("name"), Some("Alice Target"));
        assert_eq!(theirs.at("aliases"), &json!(["AT-Private"]));
        assert_eq!(theirs.text("summary"), Some("Target private summary"));
        let markdown = theirs.text("markdown").unwrap_or_default();
        assert!(!["Alice Alpha", "AA-Src", "Bot A fact"].iter().any(|word| markdown.contains(word)), "{markdown}");

        let ours = read_page(&target, &moved, "alice");
        assert_eq!(ours.at("found"), &json!(true));
        assert_eq!(ours.text("name"), Some("Alice Alpha"));
        assert_eq!(ours.at("aliases"), &json!(["AA-Src"]));
        assert_eq!(ours.text("summary"), Some("Bot A private summary"));
        let markdown = ours.text("markdown").unwrap_or_default();
        assert!(!["Alice Target", "AT-Private", "Target-other fact"].iter().any(|word| markdown.contains(word)), "{markdown}");

        let theirs = people_index_of(&target, "target-other");
        assert!(theirs.contains("Alice Target (AT-Private)") && !theirs.contains("Alice Alpha") && !theirs.contains("AA-Src"), "{theirs}");
        let ours = people_index_of(&target, &moved);
        assert!(ours.contains("Alice Alpha (AA-Src)") && !ours.contains("Alice Target") && !ours.contains("AT-Private"), "{ours}");
    });
}

/// Runs something of the people graph on a computer, the way a call of the app would.
fn people<T>(world: &World, work: impl FnOnce(&bk_memory::people_ops::People) -> T) -> T {
    let state = world.ws.read();
    let live = bk_memory::live::Live::new(&world.ws, &state);
    let effects = bk_memory::live::Effects::new(&bk_memory::ground::Alone);
    work(&bk_memory::people_ops::People { ws: &live, nb: &effects })
}

fn owner_saves(world: &World, input: Value, now: i64) -> Value {
    people(world, |people| people.upsert(&input, &bk_memory::people_ops::Upsert::owner(now))).expect("a save")
}

fn bot_saves(world: &World, bot: &str, input: Value, now: i64) -> Value {
    let source = json!({"type": "legacy", "file": "MEMORY.md", "line": 1, "botId": bot});
    people(world, |people| people.upsert(&input, &bk_memory::people_ops::Upsert::bot(bot, Some(source), true, now))).expect("a save")
}

/// The refusal of a call of the people graph; the call must fail.
fn refusal<T>(answer: Result<T, String>) -> String {
    answer.err().expect("a refusal")
}

/// A row of the people index in the shape the tests of the JavaScript use.
fn row(slug: &str, name: &str, aliases: &[&str], relation: &str, summary: &str, bot: &str, now: i64) -> Value {
    json!({"slug": slug, "name": name, "aliases": aliases, "relation": relation, "summary": summary, "summaryBy": bot, "summaryBots": [bot], "lastSeen": now, "mentions": [now], "mentionCount": 1, "bots": [bot], "createdAt": now, "updatedAt": now})
}

fn fact_of(id: &str, text: &str, bot: &str, slug: &str, at: i64) -> Value {
    let mut item = subject_record(id, "person", text, bot, ("person", slug), "normal", at);
    item.put("by", "bot");
    item
}

fn add_index_rows(world: &World, rows: Vec<Value>) {
    let mut all: Vec<Value> = world.read("memory/@owner/people/index.json").and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    all.extend(rows);
    world.write("memory/@owner/people/index.json", &Value::Array(all).to_string());
}

fn index_rows(world: &World, slug: &str) -> Vec<Value> {
    let all: Vec<Value> = world.read("memory/@owner/people/index.json").and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    all.into_iter().filter(|row| row.text("slug") == Some(slug)).collect()
}

fn entries(world: &World, slug: &str) -> Vec<Value> {
    bk_memory::people::read_entity_entries(&world.data(), "person", slug).expect("entries")
}

fn entry(world: &World, slug: &str, id: &str) -> Value {
    entries(world, slug).into_iter().find(|item| item.text("id") == Some(id)).unwrap_or_else(|| panic!("no entry {id}"))
}

fn ids_of(value: &Value, key: &str) -> Vec<String> {
    let mut ids: Vec<String> = value.list(key).iter().filter_map(|id| id.as_str().map(str::to_owned)).collect();
    ids.sort();
    ids
}

/// Moves one bot with `send_plain` and gives the id it got.
async fn move_with(source: &World, target: &World, bot: &str, from: &str, transfer: &str) -> String {
    let exported = export(source, bot);
    let committed = send_plain(target, &sender(from, "host-target"), &exported.payload, &exported.manifest, transfer).await.expect("a commit");
    committed.text("targetBotId").unwrap_or_default().to_owned()
}

#[test]
fn an_owner_summary_for_one_bot_stays_out_of_another_bots_export_and_colliding_slug_changes_refuse_ambiguity_and_keep_the_siblings() {
    run(async {
        let (source, target) = (World::new("src-r2"), World::new("host-target"));
        source.link(&target);
        let now = bk_base::time::now_ms();
        add_bot(&source, "bot-a", "Bot A");
        add_bot(&source, "bot-b", "Bot B");

        // A summary the owner wrote for bot A does not leave with bot B, even after bot B adds to the page while sharing is on.
        owner_saves(
            &source,
            json!({"kind": "person", "name": "Quinn Ray", "relation": "friend", "summary": "Owner summary for A only", "fact": "Bot A fact.", "botId": "bot-a"}),
            now,
        );
        source.call("setPreferences", vec![json!({"continuityShare": "people"})]).await.expect("preferences");
        bot_saves(&source, "bot-b", json!({"kind": "person", "slug": "quinn-ray", "fact": "Bot B fact.", "botId": "bot-b"}), now + 1000);
        source.call("setPreferences", vec![json!({"continuityShare": "off"})]).await.expect("preferences");
        let quinn = |bot: &str| {
            export(&source, bot)
                .payload
                .at("continuity")
                .at("owner")
                .at("people")
                .list("index")
                .iter()
                .find(|row| row.text("slug") == Some("quinn-ray"))
                .cloned()
                .expect("a row")
        };
        let for_b = quinn("bot-b");
        assert!(for_b.get("summary").is_none() && for_b.get("summaryBots").is_none(), "{for_b}");
        assert_eq!(quinn("bot-a").text("summary"), Some("Owner summary for A only"));

        // The destination has its own bot's page of the same slug, a fact of it and an erased fact.
        add_bot(&target, "target-other", "Target Other");
        let mut target_row = row("alice", "Alice Target", &["AT-Private"], "mentor", "Target private summary", "target-other", now);
        target_row.put("bots", json!(["target-other"]));
        add_index_rows(&target, vec![target_row]);
        let mut erased = subject_record("ppl_01R2ERASE00000000000000001", "person", "", "target-other", ("person", "alice"), "normal", now - 5000);
        erased.put("by", "owner");
        erased.put("tombstone", json!({"at": now - 4000, "by": "owner", "reason": "erased"}));
        erased.put("textHash", "hmac-preserve-erased-tombstone-sentinel");
        write_jsonl(
            &target,
            "memory/@owner/people/alice.jsonl",
            &[fact_of("ppl_01R2SIBT000000000000000001", "Target-other fact on alice.", "target-other", "alice", now), erased],
        );

        // Bot A's own page of the same slug moves over.
        add_index_rows(&source, vec![row("alice", "Alice Alpha", &["AA-Alpha"], "coworker", "Alpha summary", "bot-a", now)]);
        let mut second = fact_of("ppl_01R2SIBA000000000000000002", "Alpha fact two on alice.", "bot-a", "alice", now + 100);
        second.put("createdAt", now + 100);
        write_jsonl(
            &source,
            "memory/@owner/people/alice.jsonl",
            &[fact_of("ppl_01R2SIBA000000000000000001", "Alpha fact one on alice.", "bot-a", "alice", now), second],
        );
        let moved = move_with(&source, &target, "bot-a", "src-r2", "tr-r2").await;

        // Requests that could mean either row are refused before anything is written.
        let delete = people(&target, |people| people.delete(&json!("person"), &json!("alice"), "owner", now + 10, None));
        assert!(refusal(delete).contains("Multiple bot-scoped"));
        let erase = people(&target, |people| people.erase(&json!({"kind": "person", "slug": "alice"}), now + 10));
        assert!(refusal(erase).contains("Multiple bot-scoped"));
        let save = people(&target, |people| {
            people.upsert(&json!({"kind": "person", "slug": "alice", "relation": "changed"}), &bk_memory::people_ops::Upsert::owner(now + 10))
        });
        assert!(refusal(save).contains("Multiple bot-scoped"));

        // A merge by the moved bot reads only its own row.
        bot_saves(&target, &moved, json!({"kind": "person", "name": "Alice Dup", "fact": "Moved bot dup fact.", "botId": moved}), now + 200);
        let (kind, from, into) = (json!("person"), json!("alice-dup"), json!("alice"));
        let merged = people(&target, |people| {
            people.merge(&bk_memory::people_ops::Merge {
                kind: &kind,
                source_slug: &from,
                target_slug: &into,
                source_bot_id: None,
                target_bot_id: None,
                bot_id: Some(&moved),
                by: "bot",
                now: now + 300,
                rebuild_derived: true,
            })
        })
        .expect("a merge");
        assert_eq!(merged.at("record").text("name"), Some("Alice Alpha"));
        let text = merged.at("record").to_string();
        assert!(!text.contains("Alice Target") && !text.contains("AT-Private") && !text.contains("target-other"), "{text}");

        // Forgetting a fact of the moved bot leaves the other bot's page alone.
        let (id, none) = (json!("ppl_01R2SIBA000000000000000001"), Value::Null);
        people(&target, |people| {
            people.forget(&bk_memory::people_ops::Forget {
                entry_id: &id,
                kind: &none,
                slug: &none,
                text: &none,
                bot_id: None,
                by: "owner",
                now: now + 400,
                rebuild_derived: true,
            })
        })
        .expect("a forget");
        let theirs = read_page(&target, "target-other", "alice");
        assert_eq!(theirs.text("name"), Some("Alice Target"));
        assert_eq!(theirs.at("bots"), &json!(["target-other"]));
        assert_eq!(theirs.list("facts").len(), 1);

        // Erasing the moved bot's row removes only that row and its facts.
        people(&target, |people| people.erase(&json!({"kind": "person", "slug": "alice", "botId": moved}), now + 500)).expect("an erase");
        let left = index_rows(&target, "alice");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].text("name"), Some("Alice Target"));
        assert_eq!(left[0].at("bots"), &json!(["target-other"]));
        let sibling = entry(&target, "alice", "ppl_01R2SIBT000000000000000001");
        assert_eq!(sibling.text("text"), Some("Target-other fact on alice."));
        assert_eq!(entry(&target, "alice", "ppl_01R2ERASE00000000000000001").text("textHash"), Some("hmac-preserve-erased-tombstone-sentinel"));
        let hit = entry(&target, "alice", "ppl_01R2SIBA000000000000000002");
        assert!(hit.at("tombstone").text("reason") == Some("erased") && hit.text("textHash").is_some(), "the erased row's fact has its hash: {hit}");

        // A second row for the moved bot is deleted without touching the sibling or the erase hash.
        add_index_rows(
            &target,
            vec![
                json!({"slug": "alice", "name": "Alice Temp", "aliases": [], "relation": "", "lastSeen": now, "mentions": [now], "mentionCount": 1, "bots": [moved], "createdAt": now, "updatedAt": now}),
            ],
        );
        people(&target, |people| people.delete(&json!("person"), &json!("alice"), "owner", now + 600, Some(&moved))).expect("a delete");
        let left = index_rows(&target, "alice");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].text("name"), Some("Alice Target"));
        assert!(entry(&target, "alice", "ppl_01R2SIBT000000000000000001").get("tombstone").is_none(), "the sibling fact is still live");
        assert!(entries(&target, "alice").iter().any(|item| item.text("textHash") == Some("hmac-preserve-erased-tombstone-sentinel")));
    });
}

#[test]
fn settings_edits_keep_the_export_summary_private_and_the_hourly_child_pass_changes_only_the_row_of_the_bot_that_heard_it() {
    run(async {
        let (source, target) = (World::new("src-r3"), World::new("host-target"));
        source.link(&target);
        let now = bk_base::time::now_ms();
        add_bot(&source, "bot-a", "Bot A");
        add_bot(&source, "bot-b", "Bot B");

        owner_saves(
            &source,
            json!({"kind": "person", "name": "Tessa Export", "relation": "friend", "summary": "Owner A-only export summary", "fact": "Bot A fact.", "botId": "bot-a"}),
            now,
        );
        source.call("setPreferences", vec![json!({"continuityShare": "people"})]).await.expect("preferences");
        bot_saves(&source, "bot-b", json!({"kind": "person", "slug": "tessa-export", "fact": "Bot B fact.", "botId": "bot-b"}), now + 500);
        owner_saves(
            &source,
            json!({"kind": "person", "slug": "tessa-export", "name": "Tessa Export", "aliases": [], "relation": "close friend", "summary": "Owner A-only export summary", "isChild": false}),
            now + 600,
        );
        source.call("setPreferences", vec![json!({"continuityShare": "off"})]).await.expect("preferences");
        let tessa = export(&source, "bot-b")
            .payload
            .at("continuity")
            .at("owner")
            .at("people")
            .list("index")
            .iter()
            .find(|row| row.text("slug") == Some("tessa-export"))
            .cloned()
            .expect("a row");
        assert!(tessa.get("summary").is_none(), "a settings edit must not give bot B the summary of bot A: {tessa}");

        add_bot(&target, "target-other", "Target Other");
        add_index_rows(&target, vec![row("alice", "Alice Target", &["AT-Adult"], "mentor", "Adult mentor summary", "target-other", now)]);
        let mut theirs = fact_of("ppl_01R3TARSIB0000000000000001", "Shared keyword fact owned by target-other.", "target-other", "alice", now);
        theirs.put("confidence", 0.85);
        write_jsonl(&target, "memory/@owner/people/alice.jsonl", &[theirs]);
        add_index_rows(&source, vec![row("alice", "Alice Alpha", &["AA-Child"], "family", "Alpha summary", "bot-a", now)]);
        let mut ours = fact_of("ppl_01R3ALPSIB0000000000000001", "Shared keyword fact owned by alpha.", "bot-a", "alice", now);
        ours.put("confidence", 0.85);
        write_jsonl(&source, "memory/@owner/people/alice.jsonl", &[ours]);
        let moved = move_with(&source, &target, "bot-a", "src-r3", "tr-r3").await;

        // A selector that spans both rows is refused.
        let both = json!({"kind": "person", "slug": "alice", "bots": ["target-other", moved], "fact": "Nope."});
        let refused = people(&target, |people| people.upsert(&both, &bk_memory::people_ops::Upsert::owner(now + 10)));
        assert!(refusal(refused).contains("Ambiguous bot selector"));

        // A replacement aimed at the moved bot changes only its fact.
        owner_saves(
            &target,
            json!({"kind": "person", "slug": "alice", "bots": [moved], "fact": "Updated alpha fact on alice.", "replaces": "Shared keyword"}),
            now + 20,
        );
        let sibling = entry(&target, "alice", "ppl_01R3TARSIB0000000000000001");
        assert!(sibling.get("supersededBy").is_none());
        assert_eq!(sibling.text("text"), Some("Shared keyword fact owned by target-other."));

        // The hourly pass learns that the moved bot's Alice is a child and tightens that row only.
        add_chat(
            &target,
            json!({"id": "chat-r3-child", "botId": moved, "title": "Child chat", "createdBy": "owner", "messages": [{"role": "user", "text": "Alice Alpha is my daughter.", "time": now + 5000}]}),
        );
        let clock = now + 10_000;
        let options = bk_upkeep::runner::Options { now: Some(Arc::new(move || clock)), timer: false, ..Default::default() };
        let upkeep = bk_upkeep::runner::Upkeep::new(&target.ws, bk_upkeep::links::Links::default(), options);
        for pass in bk_upkeep::people::passes() {
            upkeep.register_pass(pass).expect("a pass");
        }
        let ran = upkeep
            .run_pass("people", bk_upkeep::runner::RunOptions { force: true, window: Some("2026-12-10T18:hourly".into()), ..Default::default() })
            .await
            .expect("a run");
        assert_eq!(ran.text("status"), Some("promoted"), "{ran}");

        let theirs = read_page(&target, "target-other", "alice");
        assert_eq!(theirs.at("found"), &json!(true));
        assert_eq!(theirs.text("name"), Some("Alice Target"));
        assert_ne!(theirs.at("isChild"), &json!(true));
        assert_eq!(theirs.text("summary"), Some("Adult mentor summary"));
        let sibling = entry(&target, "alice", "ppl_01R3TARSIB0000000000000001");
        assert_eq!(sibling.text("sensitivity"), Some("normal"));
        assert!(sibling.get("supersededBy").is_none(), "child upkeep on the other row must not retire this fact");
        let ours = read_page(&target, &moved, "alice");
        assert_eq!(ours.at("found"), &json!(true));
        assert_eq!(ours.at("isChild"), &json!(true));
    });
}

#[test]
fn a_colliding_slug_erase_keeps_untouched_siblings_refuses_a_shared_fact_before_writing_and_a_global_erase_takes_every_row() {
    run(async {
        let (source, target) = (World::new("src-r4"), World::new("host-target"));
        source.link(&target);
        let now = bk_base::time::now_ms();
        add_bot(&source, "bot-a", "Bot A");
        add_bot(&target, "target-other", "Target Other");

        // (a) A sibling row that has no page of facts yet.
        add_index_rows(&target, vec![row("alice", "Alice Meta Only", &["AMO"], "mentor", "Target metadata-only sibling summary", "target-other", now)]);
        add_index_rows(&source, vec![row("alice", "Alice Migrated", &["AMig"], "coworker", "Migrated summary", "bot-a", now)]);
        write_jsonl(
            &source,
            "memory/@owner/people/alice.jsonl",
            &[fact_of("ppl_01R4META000000000000000001", "Migrated alpha fact on alice.", "bot-a", "alice", now)],
        );
        move_with(&source, &target, "bot-a", "src-r4", "tr-r4a").await;
        people(&target, |people| people.erase(&json!({"id": "ppl_01R4META000000000000000001"}), now + 500)).expect("an erase");
        let left = index_rows(&target, "alice");
        assert_eq!(left.len(), 1, "the untouched metadata-only sibling survives the erase of the other row");
        assert_eq!(left[0].text("name"), Some("Alice Meta Only"));
        assert_eq!(left[0].text("summary"), Some("Target metadata-only sibling summary"));
        assert_eq!(left[0].at("bots"), &json!(["target-other"]));

        // (b) Two rows for bob that point at one fact that both bots own.
        add_bot(&source, "bot-b", "Bot B");
        add_index_rows(&target, vec![row("bob", "Bob Target", &["BT"], "friend", "Target Bob summary", "target-other", now)]);
        write_jsonl(
            &target,
            "memory/@owner/people/bob.jsonl",
            &[fact_of("ppl_01R4SHRD000000000000000001", "Shared migrated fact on bob.", "target-other", "bob", now)],
        );
        add_index_rows(&source, vec![row("bob", "Bob Migrated", &["BM"], "colleague", "Migrated Bob summary", "bot-b", now)]);
        let mut only = fact_of("ppl_01R4ONLY000000000000000001", "Bot-b-only fact on bob.", "bot-b", "bob", now + 100);
        only.put("source", json!({"type": "legacy", "file": "MEMORY.md", "line": 2, "botId": "bot-b"}));
        write_jsonl(
            &source,
            "memory/@owner/people/bob.jsonl",
            &[fact_of("ppl_01R4SHRD000000000000000001", "Shared migrated fact on bob.", "bot-b", "bob", now), only],
        );
        let moved = move_with(&source, &target, "bot-b", "src-r4", "tr-r4b").await;

        let (before_index, before_page) =
            (target.read("memory/@owner/people/index.json").expect("an index"), target.read("memory/@owner/people/bob.jsonl").expect("a page"));
        assert_eq!(index_rows(&target, "bob").len(), 2);
        assert_eq!(ids_of(&entry(&target, "bob", "ppl_01R4SHRD000000000000000001"), "bots"), {
            let mut both = vec!["target-other".to_owned(), moved.clone()];
            both.sort();
            both
        });

        // A single-bot erase cannot be told apart from the sibling's fact: refused with nothing written.
        let refused = people(&target, |people| people.erase(&json!({"kind": "person", "slug": "bob", "botId": moved}), now + 1000));
        assert!(refusal(refused).contains("Cannot isolate single-bot erase"));
        assert_eq!(target.read("memory/@owner/people/index.json").as_deref(), Some(before_index.as_str()));
        assert_eq!(target.read("memory/@owner/people/bob.jsonl").as_deref(), Some(before_page.as_str()));

        // A scoped delete takes the moved bot off the shared fact and leaves the sibling live.
        people(&target, |people| people.delete(&json!("person"), &json!("bob"), "owner", now + 1100, Some(&moved))).expect("a delete");
        let left = index_rows(&target, "bob");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].text("name"), Some("Bob Target"));
        let shared = entry(&target, "bob", "ppl_01R4SHRD000000000000000001");
        assert!(shared.get("tombstone").is_none(), "the sibling row's fact stays live");
        assert_eq!(shared.at("bots"), &json!(["target-other"]));

        // A stale retry for the moved bot is refused and never falls back to the row that is left.
        let (stale_index, stale_page) =
            (target.read("memory/@owner/people/index.json").expect("an index"), target.read("memory/@owner/people/bob.jsonl").expect("a page"));
        let again = people(&target, |people| people.delete(&json!("person"), &json!("bob"), "owner", now + 1150, Some(&moved)));
        assert!(refusal(again).contains("not found for bot"));
        let again = people(&target, |people| people.erase(&json!({"kind": "person", "slug": "bob", "botId": moved}), now + 1160));
        assert!(refusal(again).contains("not found for bot"));
        assert_eq!(target.read("memory/@owner/people/index.json").as_deref(), Some(stale_index.as_str()));
        assert_eq!(target.read("memory/@owner/people/bob.jsonl").as_deref(), Some(stale_page.as_str()));

        // With both rows back, an erase that says it is global takes every row.
        target.write("memory/@owner/people/index.json", &before_index);
        target.write("memory/@owner/people/bob.jsonl", &before_page);
        let erased = people(&target, |people| people.erase(&json!({"kind": "person", "slug": "bob", "global": true}), now + 1200)).expect("a global erase");
        assert!(matches!(erased, bk_memory::people_ops::Erase::Page { .. }));
        assert!(index_rows(&target, "bob").is_empty());
        let remaining = entries(&target, "bob");
        assert!(
            !remaining.is_empty()
                && remaining
                    .iter()
                    .all(|item| item.at("tombstone").text("reason") == Some("erased") && item.text("text") == Some("") && item.text("textHash").is_some()),
            "{remaining:?}"
        );
    });
}
