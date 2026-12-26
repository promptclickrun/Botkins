//! The pure modules against what the JavaScript answers (tests/golden/pure.json).

mod common;

use std::{path::Path, sync::Arc};

use bk_base::{Json, JsonMut, Value, js, json, time::with_now};
use bk_channels::{
    audit::{ChannelAudit, Record},
    format::{format_for_channel, limit_of, prepare_outbound_chunks, split_message},
    security::{self, save_channel_attachment},
    types::{self, Attachment, Source},
};
use common::{NOW, golden, norm, same, same_ok};

fn cases(name: &str) -> Vec<Value> {
    golden("pure.json").at(name).as_array().cloned().unwrap_or_default()
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect()).unwrap_or_default()
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

#[test]
fn policies_are_made_whole_as_the_javascript_makes_them() {
    let custom = types::policy_of(
        &json!({"dm": "open", "toolProfile": "standard", "notifyPhone": true, "groups": {"enabled": true, "channels": ["G"]}, "limits": {"dailyTurnCap": 5}}),
    );
    let mut legacy = types::default_policy();
    legacy.drop_field("notifyPhone");
    legacy.put("dm", "allowlist");
    legacy.put("interimMessages", true);
    let all = cases("normalizePolicy");
    assert!(all.len() > 40);
    with_now(NOW, || {
        for case in &all {
            let base = match case.text("base") {
                Some("legacy") => legacy.clone(),
                Some("custom") => custom.clone(),
                _ => types::default_policy(),
            };
            same_ok(case, types::normalize_policy(case.at("raw"), &base));
        }
    });
}

#[test]
fn an_event_from_outside_is_cleaned_as_the_javascript_cleans_it() {
    with_now(NOW, || {
        for case in cases("inbound") {
            same_ok(&case, types::normalize_inbound_event(case.at("raw"), &[]).to_json());
        }
    });
}

#[test]
fn a_connection_is_shown_without_its_secrets() {
    with_now(NOW, || {
        for case in cases("publicConnection") {
            same_ok(&case, types::public_connection(case.at("conn"), case.get("status")));
        }
    });
}

#[test]
fn destinations_are_cleaned_and_compared() {
    for case in cases("notifyChannels") {
        same(&case, types::clean_notify_channels(case.at("raw")).map(Value::Array));
    }
    for case in cases("sameNotify") {
        let (a, b) = (list(case.at("a")), list(case.at("b")));
        assert_eq!(types::same_notify_channels(&a, &b), case.yes("same"), "{case}");
        assert_eq!(types::only_keeps_notify_channels(&a, &b), case.yes("keeps"), "{case}");
    }
    for case in cases("interim") {
        assert_eq!(types::interim_sends_live(case.at("conn")), case.yes("ok"), "{case}");
    }
    for case in cases("cleanText") {
        let max = case.whole("max").unwrap_or(0) as usize;
        same_ok(&case, Value::String(types::clean_value(case.at("text"), max)));
    }
}

#[test]
fn the_security_text_is_the_same_word_for_word() {
    for case in cases("instructions") {
        same_ok(&case, Value::String(security::channel_system_instructions(case.at("connection"))));
    }
    for case in cases("frame") {
        same_ok(&case, Value::String(security::frame_channel_message(case.at("event"), case.at("connection"))));
    }
    for case in cases("approval") {
        let profile = case.text("profile").unwrap_or("restricted");
        same_ok(&case, Value::String(security::effective_channel_approval(case.at("raw"), profile)));
    }
    for case in cases("permission") {
        let profile = case.text("profile").unwrap_or("restricted");
        same_ok(&case, security::evaluate_channel_permission(case.at("request"), profile).unwrap_or(Value::Null));
    }
    for case in cases("tools") {
        let profile = case.text("profile").unwrap_or("restricted");
        assert_eq!(security::profile_allows_tool(case.text("name").unwrap_or_default(), profile), case.yes("ok"), "{case}");
    }
}

/// The engine tells an outside sender's message from the person's own by how it begins.
#[test]
fn an_outsiders_message_begins_as_the_engine_reads_it() {
    let framed = security::frame_channel_message(&json!({"text": "hi"}), &json!({}));
    assert!(framed.starts_with(bk_core::OUTSIDE_MESSAGE), "{framed}");
}

#[test]
fn secrets_are_taken_out_of_what_leaves() {
    for case in cases("scrub") {
        let secrets: Vec<String> = case.list("secrets").iter().filter_map(Value::as_str).map(str::to_owned).collect();
        let text = if case.at("text").is_null() { String::new() } else { js::string(case.at("text")) };
        same_ok(&case, Value::String(security::scrub_secrets(&text, &secrets)));
    }
    for case in cases("attachmentTypes") {
        let kind = if case.at("type").is_null() { String::new() } else { js::string(case.at("type")) };
        assert_eq!(security::is_allowed_attachment_type(&kind, &strings(case.at("allowed"))), case.yes("ok"), "{case}");
    }
}

#[tokio::test]
async fn an_attachment_is_checked_and_saved_in_a_folder_of_its_own() {
    for case in cases("save") {
        let input = case.at("input");
        let attachment = input.at("att");
        let bytes = |value: &Value| value.as_array().map(|items| items.iter().filter_map(Value::as_u64).map(|byte| byte as u8).collect::<Vec<u8>>());
        let source = match (bytes(attachment.at("data")), bytes(attachment.at("fetch"))) {
            (Some(data), _) => Source::Data(Arc::new(data)),
            (None, Some(fetched)) => Source::Fetch(Arc::new(move |_| {
                let fetched = fetched.clone();
                Box::pin(async move { Ok(fetched) })
            })),
            _ => Source::None,
        };
        let attachment_in = Attachment {
            name: attachment.text("name").unwrap_or_default().to_owned(),
            content_type: attachment.text("contentType").unwrap_or_default().to_owned(),
            size: attachment.number("size").unwrap_or(0.0),
            url: None,
            local_path: None,
            source,
        };
        // The JavaScript reads a limit as given, with a default for one that isn't there.
        let given = input.at("limits");
        let max = given.number("maxAttachmentBytes").unwrap_or(5.0 * 1024.0 * 1024.0);
        let allowed = given.get("allowedAttachmentTypes").map_or_else(|| vec!["image/*".to_owned(), "text/plain".into(), "application/pdf".into()], strings);
        let root = tempfile::tempdir().expect("a folder");
        let connection = input.text("conn").unwrap_or("ch_1");
        let saved = save_channel_attachment(root.path(), connection, &attachment_in, max, &allowed).await;
        let got = saved.map(|saved| match saved {
            None => Value::Null,
            Some(saved) => {
                let path = saved.text("path").unwrap_or_default().to_owned();
                let relative = Path::new(&path).strip_prefix(root.path()).expect("under the root").to_string_lossy().into_owned();
                let (folder, file) = relative.split_once(std::path::MAIN_SEPARATOR).expect("a folder and a file");
                let full = root.path().join(folder).join(file);
                // Windows has no modes: the folders are the person's own. They are not compared there.
                #[cfg(not(unix))]
                let mode = |path: &Path| -> i64 {
                    assert!(path.exists(), "saved");
                    0
                };
                #[cfg(unix)]
                let mode = |path: &Path| {
                    use std::os::unix::fs::PermissionsExt;
                    i64::from(std::fs::metadata(path).expect("saved").permissions().mode() & 0o777)
                };
                json!({
                    "kind": saved.at("kind"), "name": saved.at("name"), "mime": saved.at("mime"), "size": saved.at("size"), "folder": folder, "file": &file[9..],
                    "prefixed": file.as_bytes().get(8) == Some(&b'-') && file[..8].chars().all(|c| c.is_ascii_hexdigit()),
                    "mode": mode(&full), "folderMode": mode(&root.path().join(folder)), "bytes": std::fs::read(&full).expect("bytes"),
                    "siblings": std::fs::read_dir(root.path()).expect("dir").count(),
                })
            }
        });
        // What the JavaScript read of a mode is the recording system's: Windows has its own, or none.
        #[cfg(not(unix))]
        let (case, got) = {
            let (mut case, mut got) = (case, got);
            for value in [case.get_mut("ok"), got.as_mut().ok()].into_iter().flatten().filter_map(Value::as_object_mut) {
                value.shift_remove("mode");
                value.shift_remove("folderMode");
            }
            (case, got)
        };
        if case.yes("undefined") || case.at("ok").is_null() && case.get("ok").is_some() {
            assert_eq!(got.expect("not refused"), Value::Null, "{case}");
        } else {
            same(&case, got);
        }
    }
}

#[test]
fn text_is_formatted_for_each_channel() {
    let all = cases("format");
    assert!(all.len() > 400);
    for case in all {
        let flavor = case.text("flavor").unwrap_or("plain");
        let text = if case.at("text").is_null() { String::new() } else { js::string(case.at("text")) };
        same_ok(&case, Value::String(format_for_channel(&text, flavor)));
    }
}

#[test]
fn text_is_split_where_the_javascript_splits_it() {
    let golden = golden("pure.json");
    let texts = golden.at("splitTexts");
    let all = golden.at("split").as_array().cloned().unwrap_or_default();
    assert!(all.len() > 150);
    let mut loops = 0;
    for case in all {
        let text = &texts.at(case.text("name").unwrap_or_default());
        let text = if text.is_null() { String::new() } else { js::string(text) };
        let limit = limit_of(match case.at("limit") {
            Value::String(word) if word == "undefined" => &Value::Null,
            other => other,
        });
        let chunks = split_message(&text, limit);
        if case.yes("loops") {
            // The JavaScript never ends here. This ends, within the limit, losing nothing but fences.
            loops += 1;
            assert!(!chunks.is_empty() && chunks.iter().all(|chunk| js::len(chunk) <= limit.max(64)), "{case}");
            continue;
        }
        same_ok(&case, Value::Array(chunks.into_iter().map(Value::String).collect()));
    }
    assert!(loops >= 3, "the vectors hold the inputs that make the JavaScript loop");
}

#[test]
fn a_reply_is_prepared_for_a_channel() {
    let golden = golden("pure.json");
    let texts = golden.at("prepareTexts");
    for case in golden.at("prepare").as_array().cloned().unwrap_or_default() {
        let text = texts.at(case.text("name").unwrap_or_default()).as_str().unwrap_or_default().to_owned();
        let capabilities = case.at("capabilities");
        let flavor = ["markdown", "markdownFlavor"].iter().find_map(|key| capabilities.filled(key));
        let max = if json::truthy(capabilities.at("maxLength")) { capabilities.at("maxLength").clone() } else { json!(2000) };
        let chunks = prepare_outbound_chunks(&text, flavor, &max);
        if case.yes("loops") {
            assert!(!chunks.is_empty());
            continue;
        }
        same_ok(&case, Value::Array(chunks.into_iter().map(Value::String).collect()));
    }
}

fn field(call: &Value, key: &str) -> String {
    if call.at(key).is_null() { String::new() } else { js::string(call.at(key)) }
}

#[test]
fn the_audit_log_keeps_decisions_and_never_bodies() {
    let golden = golden("pure.json");
    let audit_case = golden.at("audit");
    let dir = tempfile::tempdir().expect("a folder");
    let secrets = Arc::new(vec!["sekrit-token-1".to_owned()]);
    let audit = ChannelAudit::new(Some(dir.path()), Arc::new(move || secrets.to_vec()));
    let mut entries = Vec::new();
    with_now(NOW, || {
        for call in audit_case.list("calls") {
            let fields = ["connectionId", "kind", "senderId", "conversationId", "threadId", "decision", "reason", "turnId"].map(|key| field(call, key));
            let [connection_id, kind, sender_id, conversation_id, thread_id, decision, reason, turn_id] = &fields;
            entries.push(audit.record(Record {
                connection_id,
                kind,
                sender_id,
                conversation_id,
                thread_id,
                decision,
                reason,
                turn_id,
                reply_parts: call.at("replyParts").as_f64(),
            }));
        }
    });
    assert_eq!(norm(&Value::Array(entries)), norm(audit_case.at("entries")));
    assert!(audit_case.list("entries").len() >= 9);
    let written = std::fs::read_to_string(dir.path().join("channel-audit.jsonl")).expect("the log");
    let lines: Vec<Value> = written.lines().map(|line| Value::String(line.to_owned())).collect();
    assert_eq!(Value::Array(lines), *audit_case.at("lines"));
    assert!(!written.contains("sekrit-token-1"), "a secret is never kept");
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.path().join("channel-audit.jsonl")).expect("the log").permissions().mode() & 0o777, 0o600);
        }
    }
    for list in audit_case.list("lists") {
        let args = list.at("args");
        let limit = args.get("limit").cloned().unwrap_or(Value::Null);
        let got = audit.list(args.text("connectionId"), &limit);
        assert_eq!(norm(&Value::Array(got)), norm(list.at("ok")), "{list}");
    }

    // Memory keeps 500, and the file is cut back to 500 when it passes 2000 lines.
    let many = ChannelAudit::new(None, Arc::new(Vec::new));
    for index in 0..520 {
        many.record(Record { connection_id: "m", kind: "k", decision: &format!("d{index}"), ..Record::default() });
    }
    let listed = many.list(None, &json!(500));
    assert_eq!(listed.len() as i64, audit_case.at("many").whole("length").unwrap_or(-1));
    assert_eq!(listed[0].text("decision"), audit_case.at("many").text("last"));
    assert_eq!(listed[499].text("decision"), audit_case.at("many").text("first"));
    let big = tempfile::tempdir().expect("a folder");
    let bigger = ChannelAudit::new(Some(big.path()), Arc::new(Vec::new));
    for index in 0..2002 {
        bigger.record(Record { connection_id: "b", kind: "k", decision: &format!("d{index}"), ..Record::default() });
    }
    let lines = std::fs::read_to_string(big.path().join("channel-audit.jsonl")).expect("the log").lines().map(str::to_owned).collect::<Vec<_>>();
    let want = audit_case.at("big");
    assert_eq!(lines.len() as i64, want.whole("lines").unwrap_or(-1));
    assert_eq!(serde_json::from_str::<Value>(&lines[0]).expect("JSON").text("decision"), want.text("first"));
    assert_eq!(serde_json::from_str::<Value>(&lines[lines.len() - 1]).expect("JSON").text("decision"), want.text("last"));
    let reloaded = ChannelAudit::new(Some(big.path()), Arc::new(Vec::new)).list(None, &json!(500));
    assert_eq!(reloaded.len() as i64, want.whole("reloaded").unwrap_or(-1));
    assert_eq!(reloaded[reloaded.len() - 1].text("decision"), want.text("reloadedFirst"));

    // A log with a bad line, an empty one and values that are no entries.
    let bad = tempfile::tempdir().expect("a folder");
    std::fs::write(bad.path().join("channel-audit.jsonl"), audit_case.text("badText").unwrap_or_default()).expect("written");
    let listed = ChannelAudit::new(Some(bad.path()), Arc::new(Vec::new)).list(None, &json!(100));
    assert_eq!(norm(&Value::Array(listed)), norm(audit_case.at("badList")));
}

#[test]
fn the_audit_log_drops_old_entries_of_the_accounts_own_messages() {
    let dir = tempfile::tempdir().expect("a folder");
    let line = |decision: &str, reason: &str| format!("{{\"decision\":\"{decision}\",\"reason\":\"{reason}\"}}\n");
    // More of its own messages than memory holds, after the entries that must stay.
    let text = line("denied", "dm_off") + &line("ignored_bot", "bot_sender") + &line("ignored_bot", "self_message").repeat(500);
    std::fs::write(dir.path().join("channel-audit.jsonl"), text).expect("written");
    let listed = ChannelAudit::new(Some(dir.path()), Arc::new(Vec::new)).list(None, &json!(500));
    let reasons: Vec<_> = listed.iter().filter_map(|entry| entry.text("reason")).collect();
    assert_eq!(reasons, ["bot_sender", "dm_off"]);
}
