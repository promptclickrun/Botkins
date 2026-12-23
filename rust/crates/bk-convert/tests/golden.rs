//! The Rust code against the real JavaScript: every pure function on the same inputs, the receiver on the
//! same calls, and whole conversions against the answers a JavaScript target gave.

mod common;

use std::{io::Read, sync::Arc};

use bk_base::{Json, JsonMut, Value, js, json};
use bk_convert::{
    manifest::{bundle_has_continuity_data, compute_bundle_manifest, verify_transfer_receipt},
    plan::{build_conversion_plan, conversion_targets, summarize_job, target_supports_continuity},
    receive::{Receiver, decode_base64},
    run::run_conversion,
    snapshot::undo_conversion,
    text::canonical_json,
    zip::{Entry, zip},
};
use common::{FIXED_NOW, Mem, Replay, Stand, expand, golden, run};
use parking_lot::Mutex;

/// Compares two values the way the JavaScript would write them, key order included.
fn same(got: &Value, want: &Value, what: &str) {
    assert_eq!(js::stringify(got), js::stringify(want), "{what}");
}

#[test]
fn canonical_json_matches_javascript() {
    for case in golden().list("canonical") {
        let value: Value = serde_json::from_str(case.text("i").unwrap_or("null")).expect("a JSON input");
        assert_eq!(canonical_json(&value), case.text("o").unwrap_or(""), "canonical JSON of {}", case.at("i"));
    }
}

#[test]
fn manifests_match_javascript() {
    let cases = golden().list("manifests");
    assert!(cases.len() >= 17);
    for (index, case) in cases.iter().enumerate() {
        assert!(case.get("e").is_none(), "the JavaScript refused manifest case {index}");
        same(&compute_bundle_manifest(case.at("i")), case.at("o"), &format!("manifest {index}"));
    }
    for (index, case) in golden().list("continuity").iter().enumerate() {
        assert_eq!(bundle_has_continuity_data(case.at("i")), case.at("o").as_bool().unwrap_or(false), "continuity data of bundle {index}");
    }
}

#[test]
fn receipts_match_javascript() {
    let manifests = golden().list("receiptManifests");
    let mut checked = 0;
    for case in golden().list("receipts") {
        let expected = &manifests[case.at("x").as_u64().unwrap_or(0) as usize];
        let mut actual = expected.clone();
        if let Some(key) = case.text("k") {
            if case.yes("del") {
                actual.as_object_mut().map(|fields| fields.shift_remove(key));
            } else {
                actual.put(key, case.at("v").clone());
            }
        }
        same(&verify_transfer_receipt(expected, &actual).to_value(), case.at("o"), &format!("receipt {}", js::stringify(case)));
        checked += 1;
    }
    for case in golden().list("receiptPairs") {
        same(&verify_transfer_receipt(case.at("x"), case.at("a")).to_value(), case.at("o"), &format!("receipt of {}", js::stringify(case)));
        checked += 1;
    }
    assert!(checked > 400);
}

#[test]
fn base64_is_read_as_buffer_from_reads_it() {
    for case in golden().list("base64") {
        let hex: String = decode_base64(case.text("i").unwrap_or("")).iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hex, case.text("o").unwrap_or(""), "base64 of {:?}", case.at("i"));
    }
}

struct Listed {
    name: String,
    method: u16,
    crc: u32,
    size: u32,
    flags: u16,
    time: u16,
    date: u16,
    attributes: u32,
    sha: String,
}

fn le16(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn le32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn read_zip(bytes: &[u8]) -> Vec<Listed> {
    let end = bytes.len() - 22;
    let count = le16(bytes, end + 10) as usize;
    let mut at = le32(bytes, end + 16) as usize;
    let mut out = Vec::new();
    for _ in 0..count {
        let (method, stored, name_length) = (le16(bytes, at + 10), le32(bytes, at + 20) as usize, le16(bytes, at + 28) as usize);
        let offset = le32(bytes, at + 42) as usize;
        let name = String::from_utf8(bytes[at + 46..at + 46 + name_length].to_vec()).expect("a UTF-8 name");
        let data_at = offset + 30 + le16(bytes, offset + 26) as usize + le16(bytes, offset + 28) as usize;
        let raw = &bytes[data_at..data_at + stored];
        let content = if method == 8 {
            let mut inflated = Vec::new();
            flate2::read::DeflateDecoder::new(raw).read_to_end(&mut inflated).expect("a deflate stream");
            inflated
        } else {
            raw.to_vec()
        };
        out.push(Listed {
            name,
            method,
            crc: le32(bytes, at + 16),
            size: le32(bytes, at + 24),
            flags: le16(bytes, at + 8),
            time: le16(bytes, at + 12),
            date: le16(bytes, at + 14),
            attributes: le32(bytes, at + 38),
            sha: bk_convert::text::sha256_hex(&content),
        });
        at += 46 + name_length;
    }
    out
}

#[test]
fn zip_matches_javascript() {
    for case in golden().list("zips") {
        let files: Vec<Entry> = case
            .list("i")
            .iter()
            .map(|file| {
                let hex = file.text("data").unwrap_or("");
                let data: Vec<u8> = (0..hex.len() / 2).map(|at| u8::from_str_radix(&hex[at * 2..at * 2 + 2], 16).unwrap_or(0)).collect();
                Entry { path: file.text("path").unwrap_or("").to_owned(), data, time: (2026, 1, 15, 12, 30, 46) }
            })
            .collect();
        match (zip(&files), case.text("e")) {
            (Err(error), Some(message)) => assert_eq!(error.message(), message),
            (Ok(bytes), None) => {
                let listed = read_zip(&bytes);
                let want = case.at("o").list("entries");
                assert_eq!(listed.len(), want.len());
                for (got, want) in listed.iter().zip(want) {
                    assert_eq!(got.name, want.text("name").unwrap_or(""));
                    assert_eq!(u64::from(got.method), want.at("method").as_u64().unwrap_or(99), "method of {}", got.name);
                    assert_eq!(u64::from(got.crc), want.at("crc").as_u64().unwrap_or(0), "crc of {}", got.name);
                    assert_eq!(u64::from(got.size), want.at("size").as_u64().unwrap_or(0));
                    assert_eq!(u64::from(got.flags), want.at("flags").as_u64().unwrap_or(0));
                    assert_eq!(u64::from(got.time), want.at("dosTime").as_u64().unwrap_or(0), "time of {}", got.name);
                    assert_eq!(u64::from(got.date), want.at("dosDate").as_u64().unwrap_or(0), "date of {}", got.name);
                    assert_eq!(u64::from(got.attributes), want.at("attributes").as_u64().unwrap_or(0));
                    assert_eq!(got.sha, want.text("contentSha256").unwrap_or(""));
                }
            }
            (got, want) => panic!("zip of {}: got {:?}, the JavaScript said {want:?}", js::stringify(case.at("i")), got.map(|bytes| bytes.len())),
        }
    }
}

#[test]
fn plans_match_javascript() {
    let g = golden();
    // Spelled as the system spells a path: the folder in the answers was recorded on a Mac.
    let dir: std::path::PathBuf = std::path::Path::new(g.text("planDir").unwrap_or("")).components().collect();
    let cases = g.list("plans");
    assert!(cases.len() >= 19);
    for (index, case) in cases.iter().enumerate() {
        let hosts: Vec<Value> = if case.has("hosts") { case.list("hosts").to_vec() } else { g.list("planHosts").to_vec() };
        let got = build_conversion_plan(g.at("planInventory"), g.text("planHostName").unwrap_or(""), &dir, case.at("i"), &hosts);
        match (got, case.text("e")) {
            (Ok(plan), None) => {
                let mut want = case.at("o").clone();
                // What Node's `path.join` gives for it on Windows.
                if let Some(folder) = want.text("snapshotDir").filter(|_| cfg!(windows)).map(|folder| folder.replace('/', "\\")) {
                    want.put("snapshotDir", folder);
                }
                same(&plan, &want, &format!("plan {index}: {}", js::stringify(case.at("i"))));
            }
            (Err(error), Some(message)) => assert_eq!(error.message(), message, "plan {index}"),
            (got, want) => panic!("plan {index}: got {:?}, the JavaScript said {want:?}", got.map(|plan| js::stringify(&plan))),
        }
    }
}

#[test]
fn targets_match_javascript() {
    let g = golden();
    for case in g.list("targets") {
        same(&Value::Array(conversion_targets(case.list("i"))), case.at("o"), "conversion targets");
        let supports: Vec<bool> = case.at("o").as_array().map_or_else(Vec::new, |hosts| hosts.iter().map(target_supports_continuity).collect());
        let want: Vec<bool> = g.list("targetsSupport").iter().map(|flag| flag.as_bool().unwrap_or(false)).collect();
        assert_eq!(supports, want);
    }
    assert_eq!(summarize_job(&Value::Null), Value::Null);
}

/// What the receiver answered, as far as it does not depend on how a workspace stores a bot.
fn answered(op: &str, value: &Value) -> Value {
    match op {
        "migrate.commit" | "migrate.verify" => {
            // A workspace reads a bot back from what it stored, so the extended digest of a bundle made by hand is the
            // workspace's own; the digests of real exports are held to the JavaScript in the conversions below.
            let mut verification = value.at("verification").clone();
            if let Some(fields) = verification.as_object_mut() {
                fields.shift_remove("extendedSha256");
            }
            let mut out = json!({ "status": value.at("status").clone(), "targetBotId": value.at("targetBotId").clone(), "verification": verification });
            if value.has("alreadyImported") {
                out.put("alreadyImported", value.at("alreadyImported").clone());
            }
            out
        }
        "migrate.activate" | "migrate.rollback" => json!({ "status": value.at("status").clone(), "targetBotId": value.at("targetBotId").clone() }),
        _ => value.clone(),
    }
}

#[test]
fn the_receiver_matches_javascript_step_by_step() {
    let mut steps = 0;
    for sequence in golden().list("receiver") {
        let temp = tempfile::tempdir().expect("a temporary folder");
        let mem = Mem::new(temp.path());
        let receiver = Receiver::new(mem);
        run(async {
            for (index, step) in sequence.list("steps").iter().enumerate() {
                let op = step.text("op").unwrap_or("");
                let payload = expand(step.at("p"));
                let who = if step.text("who") == Some("other") { "peer-2" } else { "peer-1" };
                let got = receiver.receive(who, op, &payload).await;
                let what =
                    format!("{} step {index} {op} {}", sequence.text("name").unwrap_or(""), js::stringify(step.at("p")).chars().take(200).collect::<String>());
                match (got, step.text("e")) {
                    (Ok(value), None) => same(&answered(op, &value), &answered(op, step.at("o")), &what),
                    (Err(error), Some(message)) => assert_eq!(error.message(), message, "{what}"),
                    (got, want) => {
                        panic!("{what}: got {:?}, the JavaScript said {want:?} / {}", got.map(|value| js::stringify(&value)), js::stringify(step.at("o")))
                    }
                }
                steps += 1;
            }
        });
    }
    assert!(steps >= 200, "{steps} steps replayed");
}

/// A job of the JavaScript run and one of the Rust run, with what differs by design written alike.
fn normal(job: &Value, own: &str, recorded: &str) -> Value {
    let mut text = js::stringify(job).replace(own, recorded);
    if let Some(path) = job.text("snapshotPath") {
        let written = js::stringify(&json!(path));
        text = text.replace(&written[1..written.len() - 1], "<path>");
    }
    if let Some(id) = job.text("snapshotId") {
        text = text.replace(id, "<snapshot>");
    }
    serde_json::from_str(&text).expect("JSON again")
}

#[test]
fn whole_conversions_match_what_a_javascript_target_answered() {
    let runs = golden().list("runs");
    assert_eq!(runs.len(), 6);
    let mut steps = 0;
    for recorded in runs {
        let temp = tempfile::tempdir().expect("a temporary folder");
        let job_id = Arc::new(Mutex::new(None));
        let source = Stand::new(temp.path(), recorded, job_id.clone());
        let replay = Replay::new(recorded, job_id.clone());
        let all = recorded.list("runs");
        run(async {
            let mut recorded_job: Option<String> = None;
            for (index, step) in all.iter().enumerate() {
                *replay.hide.lock() = step.yes("hide");
                let mut input = step.at("input").clone();
                // The JavaScript names a job by its own id.
                if let (Some(id), Some(mine)) = (input.text("jobId").map(str::to_owned), job_id.lock().clone()) {
                    let _ = id;
                    input.put("jobId", mine);
                }
                let remote: Option<&dyn bk_convert::source::Remote> = if step.yes("remote") { Some(&replay) } else { None };
                let got = run_conversion(&source, remote, &input, None).await;
                let what = format!("{} / {}", recorded.text("name").unwrap_or(""), step.text("label").unwrap_or(""));
                match (got, step.text("e")) {
                    (Ok(done), None) => {
                        let own = job_id.lock().clone().unwrap_or_default();
                        let want_id = step.at("job").text("id").unwrap_or("").to_owned();
                        let normalized = normal(done.at("job"), &own, &want_id);
                        same(&normalized, &normal(step.at("job"), &want_id, &want_id), &what);
                        recorded_job = Some(want_id);
                    }
                    (Err(error), Some(message)) => assert_eq!(error.message(), message, "{what}"),
                    (got, want) => panic!("{what}: got {:?}, the JavaScript said {want:?}", got.map(|done| js::stringify(&done))),
                }
                // The rollback calls of the undo come after the last step.
                let total = recorded.list("calls").len() - recorded.at("extra").list("undoCalls").len();
                let next = all.get(index + 1).map_or(total, |next| next.at("from").as_u64().unwrap_or(0) as usize);
                assert_eq!(replay.position(), next, "{what}: the calls this step made");
                steps += 1;
            }
            let _ = recorded_job;
        });
        check_effects(recorded, &source);
    }
    assert!(steps >= 15);
}

/// What the JavaScript left behind, in the terms of the stand-in.
fn check_effects(recorded: &Value, source: &Stand) {
    let effects = source.effects.lock();
    let name = recorded.text("name").unwrap_or("");
    if name.contains("checksum") {
        assert!(effects.removed.is_empty(), "nothing is removed when the checksum did not match");
        assert_eq!(effects.restored.len(), 1, "the routines come back");
        assert!(recorded.at("extra").yes("sourceRoutineEnabled") && recorded.at("extra").yes("sourceStillHasBot"));
        assert!(effects.node_host.is_empty(), "the node role is not turned on by a failed conversion");
    }
}

#[test]
fn undo_asks_the_destination_to_give_the_bot_back() {
    let recorded = &golden().list("runs")[0];
    let temp = tempfile::tempdir().expect("a temporary folder");
    let job_id = Arc::new(Mutex::new(None));
    let source = Stand::new(temp.path(), recorded, job_id.clone());
    let replay = Replay::new(recorded, job_id.clone());
    run(async {
        // The conversion first, so that the snapshot names the transfer.
        let first = &recorded.list("runs")[1];
        let done = run_conversion(&source, Some(&replay), first.at("input"), None).await.expect("the conversion runs");
        assert_eq!(done.at("job").text("status"), Some("completed"));
        // Then the undo, with only the rollback call left in the recording.
        let want = recorded.at("extra").at("undo").at("o");
        let rollback = Replay { calls: recorded.at("extra").list("undoCalls").to_vec(), cursor: Mutex::new(0), ..Replay::new(recorded, job_id.clone()) };
        *source.restore_with.lock() = Some((want.at("restoredBots").as_u64().unwrap_or(0) as usize, want.at("restoredChats").as_u64().unwrap_or(0) as usize));
        let undone = undo_conversion(&source, Some(&rollback), None).await.expect("the undo runs");
        assert_eq!(rollback.position(), 1);
        let mut got = undone.as_object().cloned().unwrap_or_default();
        for key in ["snapshotPath", "snapshotId", "nodeHost"] {
            got.shift_remove(key);
        }
        let mut wanted = want.as_object().cloned().unwrap_or_default();
        for key in ["snapshotPath", "snapshotId", "nodeHost"] {
            wanted.shift_remove(key);
        }
        let own = job_id.lock().clone().unwrap_or_default();
        let recorded_id = Replay::new(recorded, job_id.clone()).recorded_job_id;
        assert_eq!(js::stringify(&Value::Object(got)).replace(&own, &recorded_id), js::stringify(&Value::Object(wanted)));
    });
    let _ = FIXED_NOW;
}
