//! Replays what the JavaScript answered for the policy rules, the Inbox contract and the Inbox store
//! (tests/generate.mjs writes tests/golden/*.json from the real modules).

use std::{
    path::PathBuf,
    sync::Arc,
    sync::atomic::{AtomicI64, Ordering},
};

use bk_base::{Json, Value, js, json};
use bk_inbox::{
    api::{self, Calls},
    contract::{self, Context},
    fault::{Done, Fault},
    mcp,
    policy::{self, Policy},
    service::Attachment,
    store::InboxStore,
    util::sha256_hex,
    work,
};
use regex::Regex;

fn golden(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// `{ $repeat: [text, times] }` is a long text.
fn expand(value: &Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.iter().map(expand).collect()),
        Value::Object(map) if map.len() == 1 && map.contains_key("$repeat") => {
            let pair = map.at("$repeat").as_array().cloned().unwrap_or_default();
            Value::String(pair[0].as_str().unwrap_or_default().repeat(pair[1].as_u64().unwrap_or(0) as usize))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect()),
        other => other.clone(),
    }
}

/// A text of more than 200 characters is written as its length and the head of its hash.
fn compact(value: &Value) -> Value {
    match value {
        Value::String(text) if js::len(text) > 200 => Value::String(format!("$long:{}:{}", js::len(text), &sha256_hex(text)[..16])),
        Value::Array(list) => Value::Array(list.iter().map(compact).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), compact(item))).collect()),
        other => other.clone(),
    }
}

/// What an answer is: a value, or an error's code and sentence.
type Answer = Result<Value, (Option<String>, String)>;

fn fault((code, message): (Option<String>, String)) -> Answer {
    Err((code, message))
}

fn failed(error: Fault) -> Answer {
    fault((error.inbox_code().map(str::to_owned), error.message().to_owned()))
}

fn refused(error: policy::PolicyError) -> Answer {
    fault((Some(policy::PolicyError::CODE.to_owned()), error.to_string()))
}

fn expected(case: &Value) -> Answer {
    match case.get("error") {
        Some(error) => Err((error.text("code").map(str::to_owned), error.text("message").unwrap_or_default().to_owned())),
        None => Ok(case.get("ok").cloned().unwrap_or(Value::Null)),
    }
}

fn same(left: &Answer, right: &Answer) -> bool {
    match (left, right) {
        (Ok(a), Ok(b)) => serde_json::to_string(a).ok() == serde_json::to_string(b).ok(), // key order counts
        (Err(a), Err(b)) => a == b,
        _ => false,
    }
}

fn run(case: &Value) -> Answer {
    let args: Vec<Value> = case.at("args").as_array().map(|list| list.iter().map(expand).collect()).unwrap_or_default();
    let null = Value::Null;
    let arg = |index: usize| args.get(index).unwrap_or(&null);
    match case.text("fn").unwrap_or_default() {
        "wikiId" => Ok(policy::wiki_id(arg(0)).map_or(Value::Null, Value::from)),
        "cleanSelector" => policy::clean_selector(arg(0), arg(1).as_str().unwrap_or("A selector")).map(|selector| selector.to_value()).or_else(refused),
        "cleanPolicy" => policy::clean_policy(Some(arg(0)), arg(1).as_bool().unwrap_or(false)).map(|policy| policy.to_value()).or_else(refused),
        "effectivePolicy" => policy::effective_policy(Some(arg(0)), Some(arg(1))).map(|policy| policy.to_value()).or_else(refused),
        "template" => Ok(policy::template_of(arg(0).as_str().unwrap_or_default()).map_or(Value::Null, |template| template.to_value())),
        "botsWith" => {
            let policy = policy::effective_policy(Some(arg(0)), Some(arg(1))).expect("a role that holds");
            let ids: Vec<String> = arg(3).as_array().map(|list| list.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect()).unwrap_or_default();
            Ok(json!(policy::bots_with(&policy, arg(2).as_str().unwrap_or_default(), &ids)))
        }
        "command" => contract::command(arg(0)).map(|command| command.value).or_else(failed),
        "caller" => Context::from_value(arg(0), arg(1).as_bool().unwrap_or(false)).map(|ctx| ctx.to_value()).or_else(failed),
        "page" => contract::page(arg(0)).map(|page| page.value).or_else(failed),
        "batch" => contract::batch(arg(0)).map(|limit| json!({"limit": limit})).or_else(failed),
        "isTerminal" => Ok(json!(work::is_terminal(arg(0).as_str().unwrap_or_default()))),
        "isActor" => Ok(json!(work::is_external_actor(arg(0)))),
        "parseByRef" => Ok(work::parse_external_by_ref(arg(0)).map_or(Value::Null, Value::from)),
        "byRef" => Ok(json!(work::external_by_ref(arg(0).as_str().unwrap_or_default()))),
        "normalizeLineage" => Ok(work::normalize_lineage(arg(0))),
        "advanceLineage" => {
            let hop = arg(1);
            Ok(work::advance_lineage(arg(0), hop.text("wfId"), hop.text("taskId"), hop.text("actor")))
        }
        "checkTaskCycle" => Ok(allowed(work::check_task_cycle(arg(0), arg(1).as_str().unwrap_or_default(), arg(2).as_str().unwrap_or_default()))),
        "checkWorkflowTriggerCycle" => Ok(allowed(work::check_workflow_trigger_cycle(arg(0).as_str().unwrap_or_default(), arg(1)))),
        "checkWorkflowOutputCycle" => Ok(allowed(work::check_workflow_output_cycle(arg(0), arg(1).as_str(), arg(2).as_str().unwrap_or_default()))),
        "formatPrompt" => {
            let text = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
            Ok(json!(work::format_prompt(&text(arg(0)), &text(arg(1)))))
        }
        "stripMention" => Ok(json!(work::strip_mention(arg(0), arg(1).as_str().unwrap_or_default()))),
        "parseVerdict" => Ok(work::parse_verdict(arg(0), arg(1).as_str().unwrap_or_default())),
        other => panic!("unknown function {other}"),
    }
}

/// What the JavaScript guards answer: `{ ok: true }` or `{ ok: false, reason }`.
fn allowed(answer: Result<(), String>) -> Value {
    match answer {
        Ok(()) => json!({"ok": true}),
        Err(reason) => json!({"ok": false, "reason": reason}),
    }
}

fn replay(file: &str) {
    let cases = golden(file);
    let cases = cases.as_array().expect("a list of cases");
    assert!(!cases.is_empty());
    for (index, case) in cases.iter().enumerate() {
        let got = run(case).map(|value| compact(&value));
        let want = expected(case);
        assert!(same(&got, &want), "{file} case {index} {}({}): got {got:?}, wanted {want:?}", case.text("fn").unwrap_or_default(), case.at("args"));
    }
}

#[test]
fn policy_answers_as_the_javascript_does() {
    replay("policy.json");
}

#[test]
fn contract_answers_as_the_javascript_does() {
    replay("contract.json");
}

#[test]
fn decisions_match_the_javascript() {
    let table = golden("decide.json");
    let policies: Vec<Policy> = table.list("policies").iter().map(|value| policy::clean_policy(Some(value), false).expect("an effective policy")).collect();
    // A policy the JavaScript made must come back the same when it is read again.
    for (value, policy) in table.list("policies").iter().zip(&policies) {
        assert_eq!(value.to_string(), policy.to_value().to_string());
    }
    let (contexts, actions, decisions) = (table.list("contexts"), table.list("actions"), table.list("decisions"));
    let cases = table.list("cases");
    assert!(cases.len() > 1000);
    for case in cases {
        let numbers: Vec<usize> = case.as_array().expect("a case").iter().map(|n| n.as_u64().unwrap_or(0) as usize).collect();
        let got = policy::decide_value(&policies[numbers[0]], "p1", &actions[numbers[1]], &contexts[numbers[2]]).to_value();
        assert_eq!(got.to_string(), decisions[numbers[3]].to_string(), "policy {} action {} context {}", numbers[0], actions[numbers[1]], contexts[numbers[2]]);
    }
}

/// Runs the steps of one scenario against a store in a temporary folder, naming ids as the JavaScript run did.
fn scenario(name: &str, steps: &[Value]) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let now = clock.clone();
    let store = InboxStore::open(&dir.path().join("inbox.db"), Arc::new(move || now.load(Ordering::SeqCst))).expect("the store");
    let mut ids: Vec<String> = Vec::new();
    let uuid = Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern");
    let named = Regex::new(r"uuid#(\d+)").expect("a pattern");
    for (index, entry) in steps.iter().enumerate() {
        let step = entry.at("step");
        let real = |value: &Value| -> Value {
            serde_json::from_str(&named.replace_all(&value.to_string(), |c: &regex::Captures| ids[c[1].parse::<usize>().unwrap_or(1) - 1].clone()))
                .expect("JSON")
        };
        let op = step.text("op").unwrap_or_default();
        if op == "clock" {
            clock.store(1_000_000 + step.at("at").as_i64().unwrap_or(0), Ordering::SeqCst);
            continue;
        }
        let ctx = Context::from_value(&real(step.at("ctx")), false).expect("a context");
        let input = real(step.at("input"));
        let id = real(step.at("id"));
        let id = id.as_str().unwrap_or_default();
        let done: Result<Value, Fault> = match op {
            "mutate" => store.mutate(&ctx, &input, None),
            "get" => store.get(&ctx, id),
            "available" => store.available(&ctx, &input).map(Value::Array),
            "wait" => store.wait(&ctx, id),
            "read" => store.read(&ctx, &input),
            "pendingResumes" => store.pending_resumes(&ctx, &input).map(Value::Array),
            "markResumed" => store.mark_resumed(&ctx, id).map(|()| Value::Null),
            "discardResume" => store.discard_resume(&ctx, id).map(|()| Value::Null),
            "retireInbound" => store.retire_inbound(&ctx, id).map(|event| event.map_or(Value::Null, Value::from)),
            "cleanup" => store.cleanup(&ctx, &input).map(|count| json!(count)),
            "removeConversation" => store.remove_conversation(&ctx, id).map(|()| Value::Null),
            "endRemote" => {
                let fail = step.yes("failRecord");
                let lease = real(step.at("lease"));
                store
                    .end_remote(&ctx, id, lease.as_str().unwrap_or_default(), step.text("outcome").unwrap_or_default(), |_| {
                        if fail { Err(Fault::Internal("record failed".into())) } else { Ok(()) }
                    })
                    .map(Value::from)
            }
            other => panic!("unknown op {other}"),
        };
        let mut name_ids = |text: String| -> String {
            uuid.replace_all(&text, |c: &regex::Captures| {
                let id = c[0].to_owned();
                let at = ids.iter().position(|known| *known == id).unwrap_or_else(|| {
                    ids.push(id);
                    ids.len() - 1
                });
                format!("uuid#{}", at + 1)
            })
            .into_owned()
        };
        let got: Answer = match done {
            Ok(value) => Ok(serde_json::from_str(&name_ids(value.to_string())).expect("JSON")),
            Err(error) => Err((error.inbox_code().map(str::to_owned), name_ids(error.message().to_owned()))),
        };
        assert!(same(&got, &expected(entry)), "{name} step {index} ({op}): got {got:?}, wanted {:?}", expected(entry));
    }
}

#[test]
fn the_store_follows_the_javascript_through_whole_scenarios() {
    let all = golden("store.json");
    let all = all.as_object().expect("scenarios");
    assert!(all.len() >= 5);
    for (name, steps) in all {
        scenario(name, steps.as_array().expect("steps"));
    }
}

/// An API that says what it was asked, as the generator's does.
struct Echo;

impl Echo {
    fn said(call: &str, args: Vec<Value>) -> Value {
        json!({"call": call, "args": args})
    }
}

impl Calls for Echo {
    fn bots(&self) -> Done<Value> {
        Ok(Self::said("bots", vec![]))
    }

    fn read(&self, bot_id: &str, options: &Value) -> Done<Value> {
        Ok(Self::said("read", vec![json!(bot_id), options.clone()]))
    }

    fn available(&self, bot_id: &str, options: &Value) -> Done<Vec<Value>> {
        Ok(vec![Self::said("available", vec![json!(bot_id), options.clone()])])
    }

    fn get(&self, bot_id: &str, request_id: &str) -> Done<Value> {
        Ok(Self::said("get", vec![json!(bot_id), json!(request_id)]))
    }

    fn upload(&self, bot_id: &str, bytes: &[u8]) -> Done<(String, i64)> {
        let _ = bot_id;
        Ok((sha256_hex(bytes), bytes.len() as i64))
    }

    fn attachment(&self, _bot_id: &str, _event_id: &str, _attachment_id: &str) -> Done<Attachment> {
        Ok(Attachment { name: "n.txt".into(), media_type: "text/plain".into(), bytes: b"hi".to_vec() })
    }

    fn mutate(&self, bot_id: &str, input: &Value) -> Done<Value> {
        Ok(Self::said("mutate", vec![json!(bot_id), input.clone()]))
    }
}

#[test]
fn operations_check_and_order_their_fields_as_the_javascript_does() {
    let cases = golden("operations.json");
    let cases = cases.as_array().expect("cases");
    assert!(cases.len() > 400);
    for (index, case) in cases.iter().enumerate() {
        let name = case.text("name").unwrap_or_default();
        let got = api::invoke(&Echo, name, &expand(case.at("args"))).map(|value| compact(&value)).or_else(failed);
        let want = expected(case);
        assert!(same(&got, &want), "operation case {index} {name}({}): got {got:?}, wanted {want:?}", case.at("args"));
    }
}

#[test]
fn failures_are_told_as_the_javascript_tells_them() {
    let cases = golden("failures.json");
    for case in cases.as_array().expect("cases") {
        let message = case.text("message").unwrap_or_default().to_owned();
        let code = case.text("code").map(str::to_owned);
        let error = match case.text("kind") {
            Some("inbox") => Fault::inbox(contract_code(code.as_deref().unwrap_or_default()), message),
            Some("agent") => Fault::agent(code.as_deref().unwrap_or("BAD_REQUEST"), message),
            _ if case.at("errcode").as_i64().is_some() || code.as_deref() == Some("EAGAIN") => Fault::Busy,
            _ => Fault::Internal(message),
        };
        assert_eq!(api::failure_body(&error).to_string(), case.at("out").to_string());
    }
}

/// An Inbox error code is one of a fixed few; this keeps the test's copy as `&'static str`.
fn contract_code(code: &str) -> &'static str {
    [
        "CLAIMED",
        "NOT_FOUND",
        "FORBIDDEN",
        "INVALID_INPUT",
        "INVALID_STATE",
        "STALE_LEASE",
        "CURSOR_EXPIRED",
        "IDEMPOTENCY_CONFLICT",
        "UNSUPPORTED_VERSION",
        "UNAVAILABLE",
    ]
    .into_iter()
    .find(|known| *known == code)
    .unwrap_or("INTERNAL")
}

#[test]
fn mcp_answers_as_the_javascript_does() {
    let cases = golden("mcp.json");
    let cases = cases.as_array().expect("cases");
    assert!(cases.len() > 100);
    for (index, case) in cases.iter().enumerate() {
        let body = expand(case.at("body"));
        let reply = mcp::handle(&Echo, &body, case.text("version"));
        assert_eq!(i64::from(reply.status), case.at("status").as_i64().unwrap_or(0), "mcp case {index}: {body}");
        let got = reply.body.map(|value| compact(&value));
        assert_eq!(got.as_ref().map(Value::to_string), case.get("out").map(Value::to_string), "mcp case {index}: {body}");
    }
}

#[test]
fn outside_work_helpers_answer_as_the_javascript_does() {
    replay("work.json");
}

#[test]
fn addresses_are_told_private_as_the_javascript_tells_them() {
    let cases = golden("net.json");
    let cases = cases.as_array().expect("cases");
    for case in cases {
        let address = case.text("address").unwrap_or_default();
        assert_eq!(i64::from(bk_inbox::net::is_ip(address)), case.at("ip").as_i64().unwrap_or(-1), "is_ip({address:?})");
        assert_eq!(bk_inbox::net::is_private_address(address), case.at("private").as_bool().unwrap_or(false), "is_private_address({address:?})");
    }
}

#[test]
fn webhook_destinations_are_chosen_as_the_javascript_chooses_them() {
    let cases = golden("webhooks.json");
    let cases = cases.as_array().expect("cases");
    assert!(cases.len() > 20);
    for (index, case) in cases.iter().enumerate() {
        let found = bk_inbox::webhook_delivery::destinations(case.text("raw"));
        let mut got: Vec<Value> = found.iter().map(|(id, target)| json!([id, target.url.as_str(), target.fingerprint])).collect();
        let mut want: Vec<Value> = case.list("targets").to_vec();
        got.sort_by_key(Value::to_string);
        want.sort_by_key(Value::to_string);
        assert_eq!(got, want, "webhook case {index}: {:?}", case.at("raw"));
    }
}
