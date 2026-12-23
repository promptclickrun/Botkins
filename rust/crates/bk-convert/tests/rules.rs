//! The rules of a move, kept against two computers that live in memory: nothing is removed before the
//! destination's receipt matches, a break at any call goes on or is undone, a bundle from another computer is
//! checked before a byte is written, secrets stay home, and undo puts everything back.

mod common;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, JsonMut, Value, js, json};
use bk_convert::{
    receive::Receiver,
    run::run_conversion,
    snapshot::{UndoFs, finish_interrupted_undo, list_conversion_snapshots, undo_conversion, undo_conversion_with},
    text::{CHUNK_BYTES, canonical_json, sha256_hex},
    transfer::source_fingerprint_of,
};
use common::{Fault, Live, Mem, Net, bundle_of, routines_on, run};
use tempfile::TempDir;

const BOTS: [&str; 2] = ["bot-one", "bot-two"];

struct World {
    _root: TempDir,
    live: Arc<Live>,
    net: Net,
    source_dir: PathBuf,
    target_dir: PathBuf,
}

fn world() -> World {
    let root = tempfile::tempdir().expect("a folder");
    let source_dir = root.path().join("source");
    let target_dir = root.path().join("target");
    fs::create_dir_all(&source_dir).expect("a folder");
    fs::create_dir_all(&target_dir).expect("a folder");
    let live = Arc::new(Live::new(&source_dir, vec![bundle_of("bot-one", "Ada", &[true, true, false]), bundle_of("bot-two", "Bo", &[true])]));
    let net = Net::new(&target_dir, live.clone());
    World { _root: root, live, net, source_dir, target_dir }
}

fn everything() -> Value {
    json!({ "nodeName": "Source Node", "sameForAll": { "action": "move", "targetHostId": "host-target" } })
}

fn resume() -> Value {
    json!({ "resume": true })
}

fn start(world: &World, input: &Value) -> Value {
    run(async { run_conversion(world.live.as_ref(), Some(&world.net), input, None).await.expect("the job ran")["job"].clone() })
}

/// Runs with a limit on the time it may take, as a program that stops for good looks to the next start.
fn start_for_a_while(world: &World, input: &Value) -> Option<Value> {
    run(async {
        tokio::time::timeout(Duration::from_secs(30), run_conversion(world.live.as_ref(), Some(&world.net), input, None))
            .await
            .ok()
            .map(|done| done.expect("the job ran")["job"].clone())
    })
}

fn item(job: &Value, bot: &str) -> Value {
    job.list("items").iter().find(|item| item.text("botId") == Some(bot)).cloned().unwrap_or(Value::Null)
}

fn tree(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(base: &Path, at: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        let Ok(entries) = fs::read_dir(at) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out);
            } else if let Ok(bytes) = fs::read(&path) {
                out.insert(path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"), bytes);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

fn on_one_computer_at_least(world: &World) {
    for bot in BOTS {
        assert!(world.live.has(bot) || world.net.mem.has(bot), "{bot} is on no computer");
    }
    assert!(world.live.violations().is_empty(), "{:?}", world.live.violations());
}

fn finished_on_the_target_only(world: &World) {
    assert!(world.live.violations().is_empty(), "{:?}", world.live.violations());
    for bot in BOTS {
        assert!(!world.live.has(bot), "{bot} is still here");
        assert!(world.net.mem.has(bot), "{bot} did not arrive");
    }
    assert_eq!(world.live.routines_on(), 0);
    let state = world.net.mem.state.lock();
    assert_eq!(state.bundles.get("bot-one").map(routines_on), Some(2), "the routines that were on come back on, and only those");
    assert_eq!(state.bundles.get("bot-two").map(routines_on), Some(1));
}

// ---- nothing is deleted before the receipt matches --------------------------------------------------

#[test]
fn a_clean_move_ends_with_the_bots_on_the_target_only() {
    let world = world();
    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("completed"), "{job}");
    finished_on_the_target_only(&world);
    assert_eq!(*world.live.node_host.lock(), vec!["Source Node".to_owned()]);
}

#[test]
fn a_receipt_that_does_not_match_removes_nothing() {
    let cases: [(&str, Option<Value>); 6] = [
        ("contentSha256", Some(json!("0".repeat(64)))),
        ("contentSha256", None),
        ("messageCount", Some(json!(99))),
        ("routineCount", Some(json!(0))),
        ("verification", None),
        ("extendedSha256", None),
    ];
    for (key, value) in cases {
        let world = world();
        *world.net.strip_commit.lock() = key == "verification";
        *world.net.tamper.lock() = (key.to_owned(), value);
        // The first bot's receipt is the one that is wrong: calls 0.. are begin, chunks, commit, verify.
        let mut verify_at = None;
        {
            let probe = self::world();
            start(
                &probe,
                &json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] }),
            );
            for (index, op) in probe.net.log.lock().iter().enumerate() {
                if op == "migrate.verify" {
                    verify_at = Some(index);
                }
            }
        }
        world.net.fail_at(verify_at.expect("a verify call"), Fault::Tamper);
        let input = json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] });
        let job = start(&world, &input);
        assert_eq!(job.text("status"), Some("failed"), "{key}: {job}");
        assert!(world.live.removed.lock().is_empty(), "{key}: a bot was removed on a receipt that did not match");
        assert!(world.live.has("bot-one"), "{key}");
        assert_eq!(world.live.routines_on(), 3, "{key}: the routines are back as they were");
        assert!(world.live.node_host.lock().is_empty(), "{key}: the computer must not become a node host");
        assert!(world.live.violations().is_empty(), "{key}: {:?}", world.live.violations());
        assert_ne!(item(&job, "bot-one").text("stage"), Some("cleaned"));
    }
}

#[test]
fn a_bot_that_keeps_changing_is_never_removed() {
    let world = world();
    let input = json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] });
    // The bot is edited again whenever the destination answers, so it never settles.
    let live = world.live.clone();
    *world.net.after_call.lock() = Some(Box::new(move |operation: &str| {
        if operation == "migrate.verify" {
            live.say("bot-one", "and another thing");
        }
    }));
    let job = start(&world, &input);
    assert_eq!(job.text("status"), Some("failed"), "{job}");
    assert!(job.text("error").is_some_and(|error| error.contains("keeps changing")), "{job}");
    assert!(world.live.removed.lock().is_empty());
    assert!(world.live.has("bot-one"));
    assert!(world.live.violations().is_empty());
}

#[test]
fn a_destination_that_is_not_the_owners_receives_nothing() {
    let world = world();
    world.net.mem.state.lock().refuse_peer = true;
    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("failed"), "{job}");
    assert!(world.live.removed.lock().is_empty());
    assert!(world.net.mem.bots().is_empty());
    assert_eq!(world.live.routines_on(), 3);
}

// ---- a break at any call goes on or is undone --------------------------------------------------------

fn calls_of_a_clean_run() -> usize {
    let probe = world();
    let job = start(&probe, &everything());
    assert_eq!(job.text("status"), Some("completed"));
    probe.net.count()
}

#[test]
fn a_break_at_every_call_leaves_the_bots_whole_and_a_resume_finishes_the_move() {
    let calls = calls_of_a_clean_run();
    assert_eq!(calls, 10, "begin, one chunk, commit, verify and activate for each of two bots");
    let faults = [Fault::Offline, Fault::Error, Fault::Hang, Fault::Restart];
    for at in 0..calls {
        for fault in faults {
            let label = format!("{fault:?} at call {at}");
            let world = world();
            world.net.fail_at(at, fault);
            let first = start_for_a_while(&world, &everything());
            on_one_computer_at_least(&world);
            match fault {
                Fault::Hang => assert!(first.is_none(), "{label}: the hang should not return"),
                Fault::Offline => assert_eq!(first.as_ref().and_then(|job| job.text("status")), Some("paused"), "{label}: {first:?}"),
                Fault::Error => assert_eq!(first.as_ref().and_then(|job| job.text("status")), Some("failed"), "{label}: {first:?}"),
                // A restart loses only what the destination held in memory; the move may go on or stop.
                _ => {}
            }
            // The routines were never on at both computers (the watcher records it), and before the removal
            // they are back here as they were.
            world.net.clear();
            let second = start_for_a_while(&world, &resume());
            let second = second.unwrap_or_else(|| panic!("{label}: the resume hung"));
            assert_eq!(second.text("status"), Some("completed"), "{label}: {second}");
            finished_on_the_target_only(&world);
        }
    }
}

#[test]
fn a_break_in_the_destination_after_its_answer_is_lost_is_handled_too() {
    // The destination did the work, but the answer never came: the same call again must find it done.
    let calls = calls_of_a_clean_run();
    for at in 0..calls {
        let world = world();
        *world.net.lose_answer_at.lock() = Some(at);
        let first = start_for_a_while(&world, &everything());
        assert!(first.is_some(), "call {at}");
        on_one_computer_at_least(&world);
        let second = start_for_a_while(&world, &resume()).expect("the resume returned");
        assert_eq!(second.text("status"), Some("completed"), "answer lost at call {at}: {second}");
        finished_on_the_target_only(&world);
    }
}

#[test]
fn a_crash_right_after_the_removal_ends_with_the_bot_active_on_the_target() {
    let world = world();
    *world.live.hang_after_remove.lock() = true;
    let first = start_for_a_while(&world, &everything());
    assert!(first.is_none(), "the program stopped inside the removal");
    // Gone here, verified there, not yet activated: the bot is whole on the target, and quiet.
    assert!(!world.live.has("bot-one"));
    assert!(world.net.mem.has("bot-one"));
    assert_eq!(world.net.mem.state.lock().bundles.get("bot-one").map(routines_on), Some(0));
    *world.live.hang_after_remove.lock() = false;
    let second = start_for_a_while(&world, &resume()).expect("the resume returned");
    assert_eq!(second.text("status"), Some("completed"), "{second}");
    finished_on_the_target_only(&world);
}

#[test]
fn a_destination_that_restarts_between_chunks_is_sent_everything_again() {
    let world = world();
    let input = json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] });
    let probe = self::world();
    start(&probe, &input);
    let commit_at = probe.net.log.lock().iter().position(|op| op == "migrate.commit").expect("a commit");
    world.net.fail_at(commit_at, Fault::Restart);
    let job = start(&world, &input);
    assert_eq!(job.text("status"), Some("failed"), "{job}");
    assert!(world.live.has("bot-one"));
    assert_eq!(world.live.routines_on(), 3);
    world.net.clear();
    let job = start(&world, &resume());
    assert_eq!(job.text("status"), Some("completed"), "{job}");
    assert!(!world.live.has("bot-one"));
    assert!(world.net.mem.has("bot-one"));
    assert!(world.live.violations().is_empty());
}

#[test]
fn a_bot_changed_after_the_check_is_sent_again_before_the_removal() {
    let world = world();
    let input = json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] });
    *world.live.refuse_remove.lock() = 1;
    let first = start(&world, &input);
    assert_eq!(first.text("status"), Some("failed"), "{first}");
    assert_eq!(item(&first, "bot-one").text("stage"), Some("verified"));
    assert_eq!(world.live.routines_on(), 3, "a failed removal gives the routines back");
    world.live.say("bot-one", "a reply that came in meanwhile");
    let second = start(&world, &resume());
    assert_eq!(second.text("status"), Some("completed"), "{second}");
    let there = world.net.mem.state.lock().bundles.get("bot-one").cloned().expect("the bot arrived");
    let texts: Vec<String> = there.list("chats").iter().flat_map(|chat| chat.list("messages")).map(|message| js::string(message.at("text"))).collect();
    assert!(texts.contains(&"a reply that came in meanwhile".to_owned()), "{texts:?}");
    assert!(!world.live.has("bot-one"));
    assert!(world.live.violations().is_empty());
}

#[test]
fn an_interrupted_replacement_cannot_resume_into_a_removal() {
    let world = world();
    let input = json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] });
    *world.live.refuse_remove.lock() = 1;
    start(&world, &input);
    world.live.say("bot-one", "late reply");
    // The program stops at the first call of the replacement, after the checkpoint was cleared.
    world.net.fail_at(world.net.count(), Fault::Hang);
    assert!(start_for_a_while(&world, &resume()).is_none());
    let saved = world.live.job().expect("a saved job");
    let saved = item(&saved, "bot-one");
    assert_eq!(saved.text("stage"), Some("transferring"), "{saved}");
    assert!(saved.at("sourceFingerprint").is_null(), "the verified checkpoint must be gone");
    assert!(world.live.has("bot-one"));
    world.net.clear();
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    assert!(world.live.violations().is_empty());
}

#[test]
fn routines_run_at_one_computer_only() {
    let world = world();
    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("completed"));
    // The destination is told to switch routines on only after the bots were removed here.
    let log = world.net.log.lock().clone();
    let last_activate = log.iter().rposition(|op| op == "migrate.activate").expect("an activation");
    let last_verify = log.iter().rposition(|op| op == "migrate.verify").expect("a verification");
    assert!(last_verify < last_activate);
    assert!(world.live.violations().is_empty());
}

// ---- a bundle from another computer is checked before a byte is written --------------------------------

fn bundle_bytes() -> (Vec<u8>, Value) {
    let bundle = bundle_of("bot-in", "Inbound", &[true]);
    let manifest = bk_convert::manifest::compute_bundle_manifest(&bundle);
    (js::stringify(&bundle).into_bytes(), manifest)
}

fn begin(id: &str, bytes: &[u8], manifest: &Value) -> Value {
    json!({ "transferId": id, "jobId": "job-1", "botId": "bot-in", "manifest": manifest.clone(), "payloadSha256": sha256_hex(bytes), "totalChunks": bytes.len().div_ceil(CHUNK_BYTES), "totalBytes": bytes.len() })
}

fn blob(id: &str, extra: Value) -> Value {
    let mut start = json!({ "transferId": id, "sha256": sha256_hex(b"x"), "totalBytes": 1, "totalChunks": 1 });
    for (key, value) in extra.as_object().cloned().unwrap_or_default() {
        start.put(&key, value);
    }
    start
}

#[test]
fn every_limit_is_checked_before_a_byte_is_written() {
    let (bytes, manifest) = bundle_bytes();
    let big = |chunks: usize| json!({ "totalChunks": chunks });
    let cases: Vec<(&str, &str, Value, &str)> = vec![
        (
            "no chunks",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("totalChunks", 0);
                b
            },
            "Invalid migration chunk count.",
        ),
        (
            "too many chunks",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("totalChunks", 601);
                b
            },
            "Invalid migration chunk count.",
        ),
        (
            "a fraction of a chunk",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("totalChunks", 1.5);
                b
            },
            "Invalid migration chunk count.",
        ),
        (
            "no bytes",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("totalBytes", 0);
                b
            },
            "Migration payload exceeds maximum size.",
        ),
        (
            "too many bytes",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("totalBytes", 24 * 1024 * 1024 + 1);
                b
            },
            "Migration payload exceeds maximum size.",
        ),
        (
            "no transfer id",
            "migrate.begin",
            {
                let mut b = begin("t-1", &bytes, &manifest);
                b.put("transferId", "");
                b
            },
            "Missing transfer ID.",
        ),
        ("an unknown operation", "migrate.fly", json!({ "transferId": "t-1" }), "Unknown migration operation."),
        ("a chunk of nothing", "migrate.chunk", json!({ "transferId": "t-1" }), "Unknown or expired migration staging session."),
    ];
    let _ = big;
    for (label, operation, payload, expected) in cases {
        let dir = tempfile::tempdir().expect("a folder");
        let receiver = Receiver::new(Mem::new(dir.path()));
        let error = run(async { receiver.receive("peer", operation, &payload).await }).expect_err(label);
        assert_eq!(error.message(), expected, "{label}");
        assert!(tree(dir.path()).is_empty(), "{label}: files were written");
        assert!(receiver.destination().bots().is_empty(), "{label}: something was imported");
    }
}

#[test]
fn a_session_checks_each_chunk_and_the_whole_before_importing() {
    let (bytes, manifest) = bundle_bytes();
    let dir = tempfile::tempdir().expect("a folder");
    let receiver = Receiver::new(Mem::new(dir.path()));
    let call = |operation: &'static str, payload: Value| run(async { receiver.receive("peer", operation, &payload).await });
    call("migrate.begin", begin("t-2", &bytes, &manifest)).expect("begin");

    // A chunk with the wrong sum, the wrong index and the wrong shape are refused.
    let good = json!({ "transferId": "t-2", "index": 0, "data": STANDARD.encode(&bytes), "sha256": sha256_hex(&bytes) });
    let mut wrong_sum = good.clone();
    wrong_sum.put("sha256", sha256_hex(b"other"));
    assert_eq!(call("migrate.chunk", wrong_sum).expect_err("sum").message(), "Chunk checksum mismatch.");
    let mut wrong_index = good.clone();
    wrong_index.put("index", 5);
    assert_eq!(call("migrate.chunk", wrong_index).expect_err("index").message(), "Invalid chunk index.");
    assert_eq!(call("migrate.chunk", json!({ "transferId": "t-2", "index": 0 })).expect_err("shape").message(), "Invalid chunk payload.");

    // Committing before every chunk is here is refused, and imports nothing.
    assert!(call("migrate.commit", json!({ "transferId": "t-2" })).expect_err("early").message().starts_with("Incomplete migration transfer (0/1"));
    assert!(receiver.destination().bots().is_empty());

    // A peer that is not the one that began cannot use the session.
    let other = run(async { receiver.receive("someone-else", "migrate.chunk", &good).await });
    assert_eq!(other.expect_err("peer").message(), "Unknown or expired migration staging session.");

    call("migrate.chunk", good).expect("chunk");
    call("migrate.commit", json!({ "transferId": "t-2" })).expect("commit");
    assert_eq!(receiver.destination().bots(), vec!["bot-in".to_owned()]);
    assert!(tree(dir.path()).is_empty(), "the staged files go away with the session");
}

#[test]
fn a_bundle_that_is_not_what_was_announced_is_refused_before_the_import() {
    let (bytes, manifest) = bundle_bytes();
    let cases: Vec<(&str, Vec<u8>, Value, &str)> = vec![
        (
            "changed bytes",
            bytes.iter().map(|byte| if *byte == b'I' { b'J' } else { *byte }).collect(),
            manifest.clone(),
            "Migration bundle checksum mismatch before import.",
        ),
        ("not JSON", b"not json at all".to_vec(), json!({}), "Migration bundle JSON is invalid."),
        (
            "another sum",
            bytes.clone(),
            {
                let mut m = manifest.clone();
                m.put("contentSha256", "f".repeat(64));
                m
            },
            "Migration bundle checksum mismatch before import.",
        ),
        (
            "another extended sum",
            bytes.clone(),
            {
                let mut m = manifest.clone();
                m.put("extendedSha256", "f".repeat(64));
                m
            },
            "Migration bundle extended checksum mismatch before import.",
        ),
    ];
    for (label, sent, announced, expected) in cases {
        let dir = tempfile::tempdir().expect("a folder");
        let receiver = Receiver::new(Mem::new(dir.path()));
        let call = |operation: &'static str, payload: Value| run(async { receiver.receive("peer", operation, &payload).await });
        call("migrate.begin", begin("t-3", &sent, &announced)).expect("begin");
        call("migrate.chunk", json!({ "transferId": "t-3", "index": 0, "data": STANDARD.encode(&sent), "sha256": sha256_hex(&sent) })).expect("chunk");
        let error = call("migrate.commit", json!({ "transferId": "t-3" })).expect_err(label);
        assert_eq!(error.message(), expected, "{label}");
        assert!(receiver.destination().bots().is_empty(), "{label}");
    }
}

#[test]
fn files_are_checked_against_their_limits_and_names() {
    let (bytes, manifest) = bundle_bytes();
    let sum = sha256_hex(b"x");
    let cases: Vec<(&str, Value, &str)> = vec![
        ("a bad checksum", blob("t-4", json!({ "goalId": "goal-1", "relPath": "files/a.txt", "sha256": "nope" })), "Invalid attachment checksum."),
        ("a wrong chunk count", blob("t-4", json!({ "goalId": "goal-1", "relPath": "files/a.txt", "totalChunks": 3 })), "Invalid attachment chunk count."),
        ("a goal id with a slash", blob("t-4", json!({ "goalId": "../x", "relPath": "files/a.txt" })), "Invalid goal ID for attachment."),
        ("a path that climbs out", blob("t-4", json!({ "goalId": "goal-1", "relPath": "files/../a.txt" })), "Invalid attachment path."),
        ("an absolute path", blob("t-4", json!({ "goalId": "goal-1", "relPath": "/etc/passwd" })), "Invalid attachment path."),
        (
            "more than 50 MiB",
            blob(
                "t-4",
                json!({ "goalId": "goal-1", "relPath": "files/a.txt", "totalBytes": 50 * 1024 * 1024 + 1, "totalChunks": (50 * 1024 * 1024 + 1usize).div_ceil(CHUNK_BYTES) }),
            ),
            "Attachment exceeds size limit.",
        ),
        ("a frame id that climbs", blob("t-4", json!({ "kind": "frame", "frameId": "../f", "relPath": "db.sqlite" })), "Invalid frame ID for panel asset."),
        (
            "a frame path that climbs",
            blob("t-4", json!({ "kind": "frame", "frameId": "0b0c3e5a-1111-4222-8333-444455556666", "relPath": "../a.png" })),
            "Invalid panel asset path.",
        ),
    ];
    for (label, payload, expected) in cases {
        let dir = tempfile::tempdir().expect("a folder");
        let receiver = Receiver::new(Mem::new(dir.path()));
        run(async { receiver.receive("peer", "migrate.begin", &begin("t-4", &bytes, &manifest)).await }).expect("begin");
        let error = run(async { receiver.receive("peer", "migrate.blob.start", &payload).await }).expect_err(label);
        assert_eq!(error.message(), expected, "{label}");
        assert!(tree(dir.path()).is_empty(), "{label}: a file was written");
    }
    let _ = sum;
}

#[test]
fn a_file_with_the_wrong_sum_never_reaches_the_import() {
    let (bytes, manifest) = bundle_bytes();
    let dir = tempfile::tempdir().expect("a folder");
    let receiver = Receiver::new(Mem::new(dir.path()));
    let call = |operation: &'static str, payload: Value| run(async { receiver.receive("peer", operation, &payload).await });
    call("migrate.begin", begin("t-5", &bytes, &manifest)).expect("begin");
    call("migrate.blob.start", blob("t-5", json!({ "goalId": "goal-1", "relPath": "files/a.txt" }))).expect("start");
    let wrong =
        json!({ "transferId": "t-5", "goalId": "goal-1", "relPath": "files/a.txt", "index": 0, "data": STANDARD.encode(b"y"), "sha256": sha256_hex(b"x") });
    assert_eq!(call("migrate.blob.chunk", wrong).expect_err("sum").message(), "Goal attachment chunk checksum mismatch.");
    let early = json!({ "transferId": "t-5", "goalId": "goal-1", "relPath": "files/a.txt", "sha256": sha256_hex(b"x"), "totalBytes": 1 });
    assert!(call("migrate.blob.commit", early).expect_err("incomplete").message().starts_with("Incomplete attachment transfer (0/1"));
    assert!(receiver.destination().bots().is_empty());
}

// ---- secrets and sign-ins do not travel -----------------------------------------------------------------

#[test]
fn only_the_bundle_travels_and_nothing_secret_goes_with_it() {
    let world = world();
    let mut with_secret = bundle_of("bot-one", "Ada", &[true]);
    with_secret.put("vaultNote", "the sign-in is in the vault");
    let without = bundle_of("bot-one", "Ada", &[true]);
    assert_eq!(source_fingerprint_of(&with_secret), source_fingerprint_of(&without), "the vault note is not part of what a move must keep equal");

    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("completed"));
    let sent = world.net.sent.lock().clone();
    let allowed: BTreeMap<&str, &[&str]> = BTreeMap::from([
        (
            "migrate.begin",
            &["transferId", "jobId", "botId", "manifest", "payloadSha256", "totalChunks", "totalBytes", "replaceSha256", "replaceExtendedSha256"][..],
        ),
        ("migrate.chunk", &["transferId", "index", "data", "sha256"][..]),
        ("migrate.commit", &["transferId"][..]),
        ("migrate.verify", &["transferId"][..]),
        ("migrate.activate", &["transferId"][..]),
        ("migrate.rollback", &["transferId"][..]),
    ]);
    let mut chunks: BTreeMap<String, Vec<(u64, Vec<u8>)>> = BTreeMap::new();
    for call in &sent {
        let operation = call.text("op").unwrap_or("");
        let fields = allowed.get(operation).unwrap_or_else(|| panic!("an operation that is not a migration: {operation}"));
        for key in call.at("p").as_object().expect("a payload").keys() {
            assert!(fields.contains(&key.as_str()), "{operation} sent {key}");
        }
        if operation == "migrate.chunk" {
            let bytes = STANDARD.decode(call.at("p").text("data").unwrap_or("")).expect("base64");
            chunks.entry(call.at("p").text("transferId").unwrap_or("").to_owned()).or_default().push((call.at("p").at("index").as_u64().unwrap_or(0), bytes));
        }
    }
    assert_eq!(chunks.len(), 2, "one transfer for each bot");
    let secret_names = ["vault", "token", "password", "apikey", "api_key", "secret", "accesstoken", "refreshtoken", "cookie", "credential", "signin", "oauth"];
    for (transfer, mut parts) in chunks {
        parts.sort();
        let whole: Vec<u8> = parts.into_iter().flat_map(|(_, bytes)| bytes).collect();
        let bundle: Value = serde_json::from_slice(&whole).expect("the bundle");
        let bot = bundle.at("bot").text("id").unwrap_or("").to_owned();
        assert!(transfer.ends_with(&bot));
        let text = canonical_json(&bundle).to_lowercase();
        for name in secret_names {
            assert!(!text.contains(&format!("\"{name}")), "{name} travelled with {bot}");
        }
    }
}

// ---- undo restores exactly ------------------------------------------------------------------------------

fn write(root: &Path, path: &str, text: &str) {
    let full = root.join(path);
    fs::create_dir_all(full.parent().expect("a parent")).expect("a folder");
    fs::write(full, text).expect("a file");
}

fn lay_out_data(root: &Path) {
    write(root, "memory/MEMORY.md", "- remembers");
    write(root, "memory/daily/2026-01-01.md", "a day");
    write(root, "memory/.staged/draft.md", "staged");
    write(root, "memory/.upkeep-state.json", "{}");
    write(root, "files/a.txt", "file a");
    write(root, "files/sub/b.txt", "file b");
    write(root, "frames/f1/frame.json", "{\"id\":\"f1\"}");
    write(root, "skills/s1/SKILL.md", "# skill");
    write(root, "goals/g1/goal.json", "{\"id\":\"g1\"}");
    write(root, "goals/g1/attachments/a.pdf", "pdf");
    write(root, "goal-letter-state.json", "{\"sent\":1}");
    write(root, "plugins.json", "{\"on\":[\"a\"]}");
    write(root, "link/key.json", "phone link");
    write(root, "vault.json", "{\"sealed\":true}");
}

const RESTORED: [&str; 7] = ["memory/", "files/", "frames/", "skills/", "goals/", "goal-letter-state.json", "plugins.json"];

fn restored_part(tree: &BTreeMap<String, Vec<u8>>) -> BTreeMap<String, Vec<u8>> {
    tree.iter().filter(|(path, _)| RESTORED.iter().any(|name| path.starts_with(name))).map(|(path, bytes)| (path.clone(), bytes.clone())).collect()
}

#[test]
fn undo_puts_back_exactly_what_the_backup_held_and_leaves_the_link_and_vault_alone() {
    let world = world();
    lay_out_data(&world.source_dir);
    let before = tree(&world.source_dir);
    assert!(restored_part(&before).len() > 5, "the folders that are compared below hold something");
    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("completed"));
    assert!(!world.live.has("bot-one"));

    // After the move the data changed here, and the link and the vault moved on.
    fs::remove_dir_all(world.source_dir.join("memory")).expect("remove");
    write(&world.source_dir, "memory/new.md", "after");
    write(&world.source_dir, "files/a.txt", "changed");
    fs::remove_file(world.source_dir.join("files/sub/b.txt")).expect("remove");
    write(&world.source_dir, "files/extra.txt", "extra");
    fs::remove_dir_all(world.source_dir.join("frames")).expect("remove");
    write(&world.source_dir, "skills/s2/SKILL.md", "# another");
    fs::remove_file(world.source_dir.join("plugins.json")).expect("remove");
    fs::remove_file(world.source_dir.join("goal-letter-state.json")).expect("remove");
    write(&world.source_dir, "link/key.json", "a new phone link");
    write(&world.source_dir, "vault.json", "{\"sealed\":false}");

    let undone = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect("undone");
    assert_eq!(undone.at("undone"), &json!(true));
    assert_eq!(undone.at("restoredBots"), &json!(2));
    assert_eq!(undone.at("rolledBackRemoteBots").as_array().map(Vec::len), Some(2), "{undone}");

    let after = tree(&world.source_dir);
    let mut expected = restored_part(&before);
    // The two files the backup leaves out are not brought back.
    expected.retain(|path, _| path != "memory/.staged/draft.md" && path != "memory/.upkeep-state.json");
    assert_eq!(restored_part(&after), expected, "the restored folders are what the backup held");
    assert_eq!(after.get("link/key.json").map(Vec::as_slice), Some(&b"a new phone link"[..]), "the phone link is not touched");
    assert_eq!(after.get("vault.json").map(Vec::as_slice), Some(&b"{\"sealed\":false}"[..]), "the vault is not touched");

    // The bots are here again with their routines, and the destination holds none that run.
    for bot in BOTS {
        assert!(world.live.has(bot), "{bot}");
    }
    assert_eq!(world.live.routines_on(), 3);
    assert_eq!(world.net.mem.state.lock().bundles.values().map(routines_on).sum::<usize>(), 0);
    let snapshots = list_conversion_snapshots(&world.source_dir);
    assert_eq!(snapshots[0].text("status"), Some("undone"));
}

#[test]
fn undo_with_an_unreachable_destination_pauses_the_routines_here() {
    let world = world();
    start(&world, &everything());
    *world.net.hidden.lock() = true;
    let undone = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect("undone");
    assert_eq!(undone.at("rolledBackRemoteBots"), &json!([]));
    assert_eq!(undone.list("unreachableTargets").len(), 2, "{undone}");
    assert_eq!(undone.list("pausedToPreventDupes").len(), 3, "{undone}");
    assert_eq!(world.live.routines_on(), 0, "nothing may run twice while the destination cannot be asked");
    for bot in BOTS {
        assert!(world.live.has(bot));
    }
}

#[test]
fn undo_says_why_it_cannot() {
    let world = world();
    let error = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect_err("nothing to undo");
    assert_eq!(error.message(), "No conversion backup snapshot is available to undo.");

    start(&world, &everything());
    *world.live.active_turns.lock() = 1;
    let error = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect_err("chats are running");
    assert_eq!(error.message(), "Stop running chats before undoing conversion.");
    assert!(!world.live.has("bot-one"), "a refused undo changes nothing");
    *world.live.active_turns.lock() = 0;

    let snapshot = list_conversion_snapshots(&world.source_dir).remove(0);
    fs::remove_file(Path::new(snapshot.text("path").unwrap_or("")).join("workspace.json")).expect("remove");
    let error = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect_err("no backup");
    assert_eq!(error.message(), "Conversion snapshot is missing workspace backup.");
    let _ = &world.target_dir;
}

// ---- the plan is made before anything moves -------------------------------------------------------------

#[test]
fn a_plan_that_is_not_valid_changes_nothing() {
    let world = world();
    let job = run(async {
        run_conversion(world.live.as_ref(), Some(&world.net), &json!({ "nodeName": "Source Node", "sameForAll": { "action": "delete" } }), None).await
    });
    assert!(job.is_err());
    assert!(world.live.jobs.lock().is_empty());
    assert_eq!(world.net.count(), 0);
    assert!(world.live.has("bot-one") && world.live.has("bot-two"));
    assert_eq!(world.live.routines_on(), 3);
}

// ---- a destination that is absent on resume ------------------------------------------------------------

fn one_bot() -> Value {
    json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] })
}

#[test]
fn a_cleaned_move_waits_for_the_destination_and_activates_once() {
    let world = world();
    // The activation never reaches the destination: the bot is gone here and verified there.
    world.net.fail_at(4, Fault::Offline);
    let first = start(&world, &one_bot());
    assert_eq!(first.text("status"), Some("paused"), "{first}");
    assert_eq!(item(&first, "bot-one").text("stage"), Some("cleaned"));
    assert!(first.text("error").is_some_and(|error| error.contains("already verified on Target Mac; resume to finish activation.")), "{first}");
    assert!(!world.live.has("bot-one"));
    world.net.clear();

    *world.net.hidden.lock() = true;
    let calls = world.net.count();
    let paused = start(&world, &resume());
    assert_eq!(paused.text("status"), Some("paused"), "{paused}");
    assert_eq!(item(&paused, "bot-one").text("stage"), Some("cleaned"), "the checkpoint stays while the destination is absent");
    assert!(paused.text("error").is_some_and(|error| error.contains("activation will retry when it reconnects.")), "{paused}");
    assert_eq!(world.net.count(), calls, "nothing is sent to an absent destination");

    *world.net.hidden.lock() = false;
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    let activations = world.net.log.lock().iter().filter(|op| *op == "migrate.activate").count();
    assert_eq!(activations, 2, "the one that was lost, and the retry");
    assert_eq!(world.net.mem.state.lock().bundles.get("bot-one").map(routines_on), Some(2));
    assert!(world.live.violations().is_empty());
}

#[test]
fn a_verified_move_keeps_its_checkpoint_while_the_destination_is_absent() {
    let world = world();
    *world.live.refuse_remove.lock() = 1;
    let first = start(&world, &one_bot());
    assert_eq!(item(&first, "bot-one").text("stage"), Some("verified"));
    *world.net.hidden.lock() = true;
    let calls = world.net.count();
    let paused = start(&world, &resume());
    assert_eq!(paused.text("status"), Some("paused"), "{paused}");
    assert_eq!(item(&paused, "bot-one").text("stage"), Some("verified"));
    assert_eq!(world.net.count(), calls);
    assert!(world.live.has("bot-one"));
    *world.net.hidden.lock() = false;
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    assert!(!world.live.has("bot-one"));
    assert!(world.net.mem.has("bot-one"));
}

#[test]
fn a_change_outside_the_receipt_still_replaces_the_copy_before_the_removal() {
    let world = world();
    *world.live.refuse_remove.lock() = 1;
    let first = start(&world, &one_bot());
    assert_eq!(first.text("status"), Some("failed"), "{first}");
    world.live.bots.lock().get_mut("bot-one").expect("a bot").put("note", "added after the check");
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    let there = world.net.mem.state.lock().bundles.get("bot-one").cloned().expect("arrived");
    assert_eq!(there.text("note"), Some("added after the check"));
    assert!(world.live.violations().is_empty());
}

#[test]
fn a_move_cut_off_by_a_lost_connection_does_not_make_a_second_bot() {
    let world = world();
    world.net.fail_at(1, Fault::Offline);
    let first = start(&world, &one_bot());
    assert_eq!(first.text("status"), Some("paused"), "{first}");
    assert_eq!(world.live.routines_on(), 3, "the routines are back while the bot waits here");
    world.net.clear();
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    assert_eq!(world.net.mem.bots(), vec!["bot-one".to_owned()]);
    assert_eq!(world.live.bots.lock().len(), 1);
}

// ---- the receipt, the last revision and the undo hold when something goes wrong ------------------------

fn one_bot_input() -> Value {
    json!({ "nodeName": "Source Node", "botActions": [{ "botId": "bot-one", "action": "move", "targetHostId": "host-target" }, { "botId": "bot-two", "action": "keep" }] })
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("permissions");
}

#[cfg(unix)]
#[test]
fn a_receipt_that_cannot_be_written_stops_the_removal() {
    let world = world();
    let source_dir = world.source_dir.clone();
    // The backup folder becomes read-only once the destination has verified the copy, so the receipt cannot be written.
    *world.net.after_call.lock() = Some(Box::new(move |operation: &str| {
        if operation == "migrate.verify"
            && let Some(snapshot) = list_conversion_snapshots(&source_dir).first()
        {
            set_mode(Path::new(snapshot.text("path").unwrap_or("")), 0o555);
        }
    }));
    let job = start(&world, &one_bot_input());
    let snapshot = list_conversion_snapshots(&world.source_dir).remove(0);
    let folder = PathBuf::from(snapshot.text("path").unwrap_or(""));
    let writable = fs::write(folder.join("probe"), "x").is_ok();
    set_mode(&folder, 0o755);
    if writable {
        return; // a user who may write anywhere cannot make the write fail this way
    }
    assert_eq!(job.text("status"), Some("failed"), "{job}");
    assert!(world.live.removed.lock().is_empty(), "no receipt, no removal");
    assert!(world.live.has("bot-one"));
    assert_eq!(world.live.routines_on(), 3, "the routines are back here");
    assert!(snapshot.list("transfers").is_empty());
    *world.net.after_call.lock() = None;
    let done = start(&world, &resume());
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    assert!(!world.live.has("bot-one"));
    let snapshot = list_conversion_snapshots(&world.source_dir).remove(0);
    assert_eq!(snapshot.list("transfers").len(), 1, "the receipt is in the backup before the bot went: {snapshot}");
    assert!(world.live.violations().is_empty());
}

#[test]
fn an_edit_after_the_last_check_stops_the_removal_and_is_kept() {
    let probe = world();
    start(&probe, &one_bot_input());
    let exports = probe.live.exports.load(std::sync::atomic::Ordering::SeqCst);

    // The last export of a clean run is the one made for the removal, and the one before it is the check; the reply comes in between.
    let world = world();
    *world.live.edit_after_export.lock() = Some((exports - 1, "bot-one".into(), "a reply right before the removal".into()));
    let first = start(&world, &one_bot_input());
    assert_eq!(first.text("status"), Some("failed"), "{first}");
    assert!(first.text("error").is_some_and(|error| error.contains("changed on this computer")), "{first}");
    assert!(world.live.removed.lock().is_empty(), "a bot that changed is not removed");
    assert!(world.live.has("bot-one"));
    assert_eq!(world.live.routines_on(), 3);

    let second = start(&world, &resume());
    assert_eq!(second.text("status"), Some("completed"), "{second}");
    let there = world.net.mem.state.lock().bundles.get("bot-one").cloned().expect("the bot arrived");
    let texts: Vec<String> = there.list("chats").iter().flat_map(|chat| chat.list("messages")).map(|message| js::string(message.at("text"))).collect();
    assert!(texts.contains(&"a reply right before the removal".to_owned()), "the reply reached the destination: {texts:?}");
    assert!(world.live.violations().is_empty());
}

fn visible(root: &Path) -> BTreeMap<String, Vec<u8>> {
    tree(root).into_iter().filter(|(path, _)| !path.starts_with(bk_convert::text::SNAPSHOTS_DIR) && !path.starts_with(bk_convert::text::STAGING_DIR)).collect()
}

#[test]
fn an_undo_that_runs_out_of_disk_changes_nothing_and_leaves_one_copy() {
    let world = world();
    lay_out_data(&world.source_dir);
    let job = start(&world, &everything());
    assert_eq!(job.text("status"), Some("completed"));
    write(&world.source_dir, "memory/after.md", "an edit made after the move");
    write(&world.source_dir, "files/a.txt", "changed after the move");
    let before = visible(&world.source_dir);
    let there_before = world.net.mem.bots();

    let copied = std::sync::atomic::AtomicUsize::new(0);
    let full = |from: &Path, to: &Path| {
        if copied.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 3 {
            return Err(std::io::Error::from_raw_os_error(28));
        }
        fs::copy(from, to)
    };
    let error =
        run(async { undo_conversion_with(world.live.as_ref(), Some(&world.net), None, &UndoFs { copy_file: &full }).await }).expect_err("the disk is full");
    assert!(!error.message().is_empty());
    assert_eq!(visible(&world.source_dir), before, "no edit is lost and nothing was put back half way");
    assert!(
        !world.source_dir.read_dir().expect("a folder").flatten().any(|entry| entry.file_name().to_string_lossy().starts_with(".undo-")),
        "no copy is left behind"
    );
    assert_eq!(list_conversion_snapshots(&world.source_dir)[0].text("status"), Some("active"));
    assert_eq!(world.net.mem.bots(), there_before, "the destination was not asked to give anything back");
    assert!(!world.live.has("bot-one") && !world.live.has("bot-two"), "the bots are in one place only");

    // After room is made, the same undo goes through.
    let undone = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect("undone");
    assert_eq!(undone.at("undone"), &json!(true));
    assert!(world.live.has("bot-one"));
    assert_eq!(world.net.mem.state.lock().bundles.values().map(routines_on).sum::<usize>(), 0, "the destination runs none");
}

#[test]
fn a_backup_that_was_damaged_is_refused_before_anything_is_touched() {
    let world = world();
    lay_out_data(&world.source_dir);
    start(&world, &everything());
    let before = visible(&world.source_dir);
    let snapshot = list_conversion_snapshots(&world.source_dir).remove(0);
    write(Path::new(snapshot.text("path").unwrap_or("")), "memory/MEMORY.md", "- somebody changed this");
    let error = run(async { undo_conversion(world.live.as_ref(), Some(&world.net), None).await }).expect_err("damaged");
    assert!(error.message().contains("damaged") && error.message().contains("memory"), "{}", error.message());
    assert_eq!(visible(&world.source_dir), before);
    assert_eq!(world.net.mem.bots().len(), 2, "the destination was not asked to give anything back");
}

#[test]
fn an_undo_cut_short_after_the_copy_was_staged_is_finished_when_the_workspace_opens() {
    let root = tempfile::tempdir().expect("a folder");
    let dir = root.path();
    write(dir, "memory/live.md", "live");
    write(dir, "files/old.txt", "old");
    // Staged, the destinations told, then the program stopped before the swap.
    let undo = dir.join(".undo-snap-1");
    write(&undo, "new/memory/was.md", "from the backup");
    write(&undo, "journal.json", "{\"snapshotId\":\"snap-1\",\"phase\":\"swap\",\"put\":[\"memory\"],\"away\":[\"files\"]}");
    // A copy that never got its journal means nothing live was touched.
    write(dir, ".undo-snap-2/new/memory/x.md", "half");

    assert_eq!(finish_interrupted_undo(dir).expect("finished"), vec!["snap-1".to_owned()]);
    assert_eq!(fs::read_to_string(dir.join("memory/was.md")).expect("restored"), "from the backup");
    assert!(!dir.join("memory/live.md").exists());
    assert_eq!(fs::read_to_string(undo.join("old/memory/live.md")).expect("kept"), "live", "what was live is kept, not deleted");
    assert_eq!(fs::read_to_string(undo.join("old/files/old.txt")).expect("kept"), "old");
    assert!(!dir.join("files").exists());
    assert!(!dir.join(".undo-snap-2").exists());
    // Running it again changes nothing.
    assert!(finish_interrupted_undo(dir).expect("again").is_empty());
    assert_eq!(fs::read_to_string(dir.join("memory/was.md")).expect("restored"), "from the backup");
}
