//! Replays what `continuity-guard.mjs` answered.

mod common;

use std::collections::HashSet;

use bk_base::{Json, JsonMut, Value, json::json};
use bk_memory::ground::Ground as _;
use bk_memory::guard::*;
use common::{World, replay};

fn world() -> World {
    let spec: Value = serde_json::from_str(include_str!("golden/guard_world.json")).expect("a world");
    World::new(&spec, "/nowhere".into())
}

fn strs(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

fn base(extra: &Value) -> Value {
    let mut entry = json!({"v": 1, "id": "mem_01ABCDEFGHJKMNPQRSTVWXYZ00", "kind": "world", "text": "Likes oat milk", "confidence": 0.9, "sensitivity": "normal",
        "source": {"type": "chat", "chatId": "c-own", "message": 0, "messageTime": 1000, "botId": "pip", "runId": "r1"}, "by": "bot", "bots": ["pip"], "createdAt": 1, "observedAt": 1, "updatedAt": 1});
    for (key, value) in extra.as_object().into_iter().flatten() {
        entry.put(key, value.clone());
    }
    entry
}

fn expand(arg: &Value) -> Value {
    arg.get("$entry").map_or_else(|| arg.clone(), base)
}

fn ok<T: Into<Value>>(value: T) -> Option<Result<Value, String>> {
    Some(Ok(value.into()))
}

fn opt(value: Option<&str>) -> Option<Result<Value, String>> {
    Some(Ok(value.map_or(Value::Null, Value::from)))
}

fn reason(result: Result<(), String>) -> Option<Result<Value, String>> {
    Some(Ok(match result {
        Ok(()) => json!({"ok": true}),
        Err(reason) => json!({"ok": false, "reason": reason}),
    }))
}

#[test]
fn what_the_guard_answers_is_what_javascript_answered() {
    let world = world();
    replay("guard", |case| {
        let a = &case.a;
        let text = a.first().and_then(Value::as_str).unwrap_or_default();
        match case.f.as_str() {
            "stripHidden" => ok(strip_hidden(text, a[1].as_bool().unwrap_or(false))),
            "scrubText" => ok(scrub_text(text, a[1].as_bool().unwrap_or(false), &[])),
            "isSensitiveText" => ok(is_sensitive_text(text)),
            "sanitizeFeedBriefText" => ok(sanitize_feed_brief_text(text, &[])),
            "findSecretOrId" => opt(find_secret_or_id(text)),
            "findInstructionInjection" => Some(Ok(find_instruction_injection(text, a[1].as_bool().unwrap_or(true)).map_or(Value::Null, Value::from))),
            "isPreciseLocationText" => ok(is_precise_location_text(text)),
            "stripPreciseLocationLines" => ok(strip_precise_location_lines(text)),
            "sanitizeOutboundImportText" => ok(sanitize_outbound_import_text(text)),
            "normalizeContinuityText" => ok(normalize_continuity_text(text)),
            "continuityTextHash" => ok(continuity_text_hash(text, a[1].as_str().unwrap_or_default())),
            "truncateUtf8Bytes" => ok(truncate_utf8_bytes(text, a[1].as_i64().unwrap_or(0))),
            "detectSensitiveKind" => {
                let found = detect_sensitive_kind(text, &a[1]);
                ok(json!({"sensitive": found.sensitive, "sensitivity": found.sensitivity, "categories": found.categories}))
            }
            "isChildRelation" => ok(is_child_relation(a[0].as_str(), a[1].as_bool().unwrap_or(false))),
            "isUrlFetchTool" => ok(is_url_fetch_tool(text)),
            "extractDirectFetchArgUrls" => {
                let mut out = Vec::new();
                extract_direct_fetch_arg_urls(text, &a[1], &mut out);
                ok(out)
            }
            "extractUrls" => {
                let mut out = Vec::new();
                extract_urls(&a[0], &mut out, 0);
                ok(out)
            }
            "collectRunFetchedUrls" => {
                let extra = strs(&a[1]);
                ok(collect_run_fetched_urls(&a[0], &extra))
            }
            "normalizeProvenanceSource" | "sanitizeProvenance" => {
                let options = &a[1];
                let can = options.yes("canAccess");
                let can_access: &dyn Fn(&str) -> bool = &move |_| can;
                let rules = SourceRules {
                    fetched_urls: strs(options.at("fetchedUrls")).into_iter().map(str::to_owned).collect::<HashSet<_>>(),
                    is_member: options.yes("isMember"),
                    can_access_chat: Some(can_access),
                    secrets: Vec::new(),
                };
                if case.f == "normalizeProvenanceSource" {
                    Some(Ok(normalize_provenance_source(&a[0], &rules).unwrap_or(Value::Null)))
                } else {
                    Some(Ok(sanitize_provenance(&a[0], &rules).unwrap_or(Value::Null)))
                }
            }
            "isOwnerOnlyChat" => ok(world.chat(text).is_some_and(|chat| is_owner_only_chat(&world, chat))),
            "isPrivateChatOf" => ok(world.chat(text).is_some_and(|chat| is_private_chat_of(&world, chat, a[1].as_str().unwrap_or_default()))),
            "resolveChatSource" => Some(Ok(match resolve_chat_source(&world, &a[0]) {
                Ok(found) => json!({"ok": true, "index": found.index, "chat": found.chat.id}),
                Err(reason) => json!({"ok": false, "reason": reason}),
            })),
            "validateSource" => {
                let options = &a[1];
                let known: Option<HashSet<String>> = options.get("known").map(|ids| strs(ids).into_iter().map(str::to_owned).collect());
                let known_fn = |id: &str| known.as_ref().is_some_and(|set| set.contains(id));
                let by = options.get("by");
                let rules = SourceOptions {
                    known_entry_ids: known.as_ref().map(|_| &known_fn as &dyn Fn(&str) -> bool),
                    allow_tool_source: options.yes("allowToolSource"),
                    by,
                };
                let ground: Option<&dyn bk_memory::ground::Ground> = if options.yes("noWs") { None } else { Some(&world) };
                reason(validate_source(ground, &a[0], &rules))
            }
            "validateEntrySchema" => reason(validate_entry_schema(&expand(&a[0]))),
            "continuityGuard" => {
                let candidate = expand(&a[0]);
                let options = GuardOptions {
                    ground: Some(&world),
                    forbid_sensitive: a[1].yes("forbidSensitive"),
                    require_source: a[1].yes("requireSource"),
                    ..GuardOptions::default()
                };
                Some(Ok(continuity_guard(&candidate, &options).to_value()))
            }
            _ => None,
        }
    });
}

#[test]
fn a_chat_a_guest_wrote_in_is_nobodys_private_chat() {
    let world = world();
    let mut chat = world.chat("c-own").expect("a chat of the owner's").clone();
    assert!(is_private_chat_of(&world, &chat, "owner"));
    chat.extra.insert("hadGuest".into(), true.into());
    assert!(!is_private_chat_of(&world, &chat, "owner"));
}
