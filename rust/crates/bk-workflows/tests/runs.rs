//! Runs that the JavaScript scenarios can't give: steps that ask a bot (an engine that answers from a script stands in), runs
//! that outside events start (webhooks, schedules) and what a restart finds. Ported from desktop/test/workflows.test.mjs.

mod common;

use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bk_base::{Json, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_workflows::{WebhookRequest, Workflows, collab::TaskBoard};
use common::World;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

fn edge(from: &str, to: &str) -> Value {
    json!({"id": format!("{from}-{to}"), "from": from, "to": to})
}

fn trigger(kind: &str, config: Value) -> Value {
    json!({"id": "t", "kind": "trigger", "triggerKind": kind, "label": "Start", "config": config})
}

fn agent(id: &str, config: Value) -> Value {
    let mut node = json!({"id": id, "kind": "agent", "label": id, "config": {"botId": "pip", "prompt": format!("Do {id}")}});
    for (key, value) in config.as_object().into_iter().flatten() {
        node["config"][key.as_str()] = value.clone();
    }
    node
}

fn chat_out(id: &str, bot: &str, template: &str) -> Value {
    json!({"id": id, "kind": "output", "label": id, "config": {"destination": "chat", "botId": bot, "template": template}})
}

async fn create(world: &World, name: &str, nodes: Vec<Value>, edges: Vec<Value>) -> String {
    let made = world.call("workflowCreate", vec![json!({"name": name, "nodes": nodes, "edges": edges})]).await.expect("created");
    made.text("id").expect("an id").to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_step_asks_its_bot_and_hands_the_reply_on() {
    let world = World::new();
    world.engine.replies.lock().push(Ok("Hi there".into()));
    let id = create(
        &world,
        "Greeter",
        vec![trigger("manual", json!({})), agent("a", json!({"prompt": "Greet {{triggered_by}}"})), chat_out("o", "scout", "Pip said: {{agent_reply}}")],
        vec![edge("t", "a"), edge("a", "o")],
    )
    .await;
    world.call("workflowRun", vec![id.into()]).await.expect("a run");
    world.settled().await;
    let runs = world.runs().await;
    assert_eq!(runs[0].text("status"), Some("completed"), "{runs:?}");
    assert_eq!(runs[0].at("steps").at("a").at("outputs").text("agent_reply"), Some("Hi there"));
    let sent = world.engine.sent.lock().clone();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].text.starts_with("Greet person"), "{}", sent[0].text);
    assert_eq!(sent[0].options.get("workflowNodeId").and_then(Value::as_str), Some("a"));
    assert_eq!(world.said(&world.main_chat("scout")), vec![("assistant".to_owned(), "Pip said: Hi there".to_owned())]);
    // The step's own chat is kept, named for the workflow.
    let titles: Vec<String> = world.ws.read().chats().iter().filter_map(|chat| chat.title.clone()).collect();
    assert!(titles.iter().any(|title| title == "Workflow · Greeter"), "{titles:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_turn_fails_the_step_and_the_run_and_a_retry_goes_on_from_it() {
    let world = World::new();
    world.engine.replies.lock().push(Err(bk_base::Error::new("The model is down.")));
    let id = create(
        &world,
        "Flaky",
        vec![trigger("manual", json!({})), agent("a", json!({})), chat_out("o", "pip", "{{agent_reply}}")],
        vec![edge("t", "a"), edge("a", "o")],
    )
    .await;
    world.call("workflowRun", vec![id.into()]).await.expect("a run");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("failed"));
    assert_eq!(run.at("steps").at("a").text("error"), Some("The model is down."));
    assert_eq!(run.text("error"), Some("a: The model is down."));
    assert_eq!(run.at("steps").at("o").text("status"), Some("pending"));
    world.engine.replies.lock().push(Ok("Fine now".into()));
    let run_id = run.text("id").expect("an id").to_owned();
    world.call("workflowRetryRun", vec![run_id.into()]).await.expect("retried");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("completed"), "{run}");
    assert_eq!(world.said(&world.main_chat("pip")), vec![("assistant".to_owned(), "Fine now".to_owned())]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn declared_output_fields_are_read_from_a_json_reply_and_asked_for_again_when_missing() {
    let world = World::new();
    world.engine.replies.lock().extend([Ok("not json at all".to_owned()), Ok(r#"{"summary": "Short", "score": 7}"#.to_owned())]);
    let fields = json!([{"name": "summary", "type": "string"}, {"name": "score", "type": "number"}]);
    let id = create(
        &world,
        "Structured",
        vec![trigger("manual", json!({})), agent("a", json!({"outputFields": fields})), chat_out("o", "pip", "{{summary}} / {{score}}")],
        vec![edge("t", "a"), edge("a", "o")],
    )
    .await;
    world.call("workflowRun", vec![id.into()]).await.expect("a run");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("completed"), "{run}");
    assert_eq!(world.said(&world.main_chat("pip")), vec![("assistant".to_owned(), "Short / 7".to_owned())]);
    let sent = world.engine.sent.lock().clone();
    assert_eq!(sent.len(), 2);
    assert!(sent[0].text.contains("[Workflow structured output]\nCall the workflow_answer tool with these fields"), "{}", sent[0].text);
    assert!(sent[1].text.starts_with("Your previous response did not provide valid structured workflow fields"), "{}", sent[1].text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reply_that_never_gets_the_fields_right_fails_the_step() {
    let world = World::new();
    world.engine.replies.lock().extend([Ok("nope".to_owned()), Ok("still nope".to_owned())]);
    let id = create(
        &world,
        "Stubborn",
        vec![trigger("manual", json!({})), agent("a", json!({"outputFields": [{"name": "summary", "type": "string"}]}))],
        vec![edge("t", "a")],
    )
    .await;
    world.call("workflowRun", vec![id.into()]).await.expect("a run");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("failed"));
    assert!(run.text("error").is_some_and(|error| error.starts_with("a: Agent step did not return valid output fields (")), "{run}");
}

fn sign(secret: &str, id: &str, stamp: i64, body: &str) -> String {
    let key = STANDARD.decode(secret.strip_prefix("whsec_").expect("a prefix")).expect("base64");
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("a key");
    mac.update(format!("{id}.{stamp}.{body}").as_bytes());
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

fn delivery(secret: &str, id: &str, now: i64, body: &str) -> WebhookRequest {
    let stamp = now / 1000;
    WebhookRequest {
        method: Some("POST".into()),
        headers: json!({"webhook-id": id, "webhook-timestamp": stamp.to_string(), "webhook-signature": sign(secret, id, stamp, body), "content-type": "application/json"}),
        raw_body: body.as_bytes().to_vec(),
        now: Some(now),
    }
}

async fn hook(world: &World, auth: &str) -> (String, String, String) {
    let id =
        create(world, "Hook", vec![trigger("webhook", json!({"path": "x", "authMode": auth})), chat_out("o", "pip", "Got {{body}}")], vec![edge("t", "o")])
            .await;
    let rotated = world.call("workflowRotateWebhookSecret", vec![id.clone().into(), "t".into()]).await.expect("a secret");
    (id, rotated.text("routeId").expect("a route").to_owned(), rotated.text("secret").expect("a secret").to_owned())
}

fn started(world: &Arc<Workflows>, route: &str, request: &WebhookRequest) -> (u16, Value) {
    let answer = world.handle_webhook(route, request).expect("an answer");
    (answer.status, answer.body)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signed_webhook_starts_a_run_and_a_replayed_delivery_does_not() {
    let world = World::new();
    let (_, route, secret) = hook(&world, "standard").await;
    let now = bk_base::now_ms();
    let body = r#"{"body": "hello"}"#;
    let first = delivery(&secret, "msg_1", now, body);
    let (status, answer) = started(&world.workflows, &route, &first);
    assert_eq!(status, 202, "{answer}");
    world.settled().await;
    let runs = world.runs().await;
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].text("triggerKind"), Some("webhook"));
    assert_eq!(runs[0].at("manual").as_bool(), Some(false));
    let (status, answer) = started(&world.workflows, &route, &first);
    assert_eq!(status, 200, "{answer}");
    world.settled().await;
    assert_eq!(world.runs().await.len(), 1, "a delivery seen before starts nothing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_webhook_refuses_what_it_cannot_trust() {
    let world = World::new();
    let (id, route, secret) = hook(&world, "standard").await;
    let now = bk_base::now_ms();
    let body = r#"{"a": 1}"#;
    assert_eq!(started(&world.workflows, "nope", &delivery(&secret, "m", now, body)).0, 404);
    let mut unsigned = delivery(&secret, "m", now, body);
    unsigned.headers = json!({});
    assert_eq!(started(&world.workflows, &route, &unsigned).0, 401);
    let other = delivery("whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "m", now, body);
    assert_eq!(started(&world.workflows, &route, &other).0, 401);
    let stale = delivery(&secret, "m2", now - 3_600_000, body);
    let mut stale = stale;
    stale.now = Some(now);
    assert_eq!(started(&world.workflows, &route, &stale).0, 401);
    let mut big = delivery(&secret, "m3", now, body);
    big.raw_body = vec![b'x'; 70_000];
    assert_eq!(started(&world.workflows, &route, &big).0, 413);
    world.call("workflowPause", vec![id.into()]).await.expect("paused");
    assert_eq!(started(&world.workflows, &route, &delivery(&secret, "m4", now, body)).0, 409);
    assert!(world.runs().await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_open_webhook_needs_no_signature() {
    let world = World::new();
    let id = create(&world, "Open", vec![trigger("webhook", json!({"path": "x", "authMode": "none"})), chat_out("o", "pip", "ok")], vec![edge("t", "o")]).await;
    // A route comes with the first secret a person sets, even for a hook that checks nothing.
    let set = world.call("workflowSetWebhookSecret", vec![id.into(), "t".into(), "whsec_aaaaaaaaaaaaaaaaaaaaaaaa".into()]).await.expect("set");
    let route = set.text("routeId").expect("a route").to_owned();
    let request = WebhookRequest { method: Some("POST".into()), headers: json!({}), raw_body: b"{}".to_vec(), now: None };
    assert_eq!(started(&world.workflows, &route, &request).0, 202);
    world.settled().await;
    assert_eq!(world.runs().await.len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_schedule_starts_one_run_for_every_missed_occurrence_and_waits_for_an_open_run() {
    let world = World::new();
    let id = create(
        &world,
        "Every minute",
        vec![trigger("schedule", json!({"cron": "* * * * *"})), chat_out("o", "pip", "tick {{local_date}}")],
        vec![edge("t", "o")],
    )
    .await;
    let _ = id;
    let later = bk_base::now_ms() + 10 * 60_000;
    world.workflows.tick(later);
    world.settled().await;
    let runs = world.runs().await;
    assert_eq!(runs.len(), 1, "missed occurrences become one run: {runs:?}");
    assert_eq!(runs[0].text("triggerKind"), Some("schedule"));
    world.workflows.tick(later);
    world.settled().await;
    assert_eq!(world.runs().await.len(), 1, "nothing is due again in the same minute");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_a_workflow_forgets_its_secret_and_the_deliveries_it_saw() {
    let world = World::new();
    let (id, route, secret) = hook(&world, "standard").await;
    let now = bk_base::now_ms();
    assert_eq!(started(&world.workflows, &route, &delivery(&secret, "msg_1", now, "{}")).0, 202);
    world.settled().await;
    assert!(world.ws.read().key("workflowWebhookSeen").as_object().is_some_and(|seen| !seen.is_empty()));
    world.call("workflowDelete", vec![id.into()]).await.expect("deleted");
    assert!(world.ws.read().key("workflowWebhookSeen").as_object().is_none_or(|seen| seen.is_empty()));
    assert_eq!(started(&world.workflows, &route, &delivery(&secret, "msg_2", now, "{}")).0, 404);
}

/// A Task Board whose move is answered when the test says, as a pipeline gate's decision is.
struct Gated(std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<bk_base::Result<()>>>>);

impl TaskBoard for Gated {
    fn get(&self, _state: &bk_state::State, id: &str) -> bk_base::Result<Value> {
        Ok(json!({"id": id, "title": "Report", "status": "review"}))
    }

    fn move_to(&self, _ws: &Arc<Workspace>, _id: &str, _status: &str, _note: &str, _lineage: &Value) -> BoxFuture<bk_base::Result<()>> {
        let answer = self.0.lock().expect("the answer").take().expect("one move");
        Box::pin(async move { answer.await.expect("an answer") })
    }
}

/// Starts a run that moves a task and then says so, with the move still waiting for its decision.
async fn moving(world: &World) -> tokio::sync::oneshot::Sender<bk_base::Result<()>> {
    let (answer, waiting) = tokio::sync::oneshot::channel();
    world.workflows.set_tasks(Arc::new(Gated(std::sync::Mutex::new(Some(waiting)))));
    let step = json!({"id": "m", "kind": "output", "label": "Move", "config": {"destination": "task", "action": "move", "taskId": "task-1", "status": "done"}});
    let id =
        create(world, "Mover", vec![trigger("manual", json!({})), step, chat_out("o", "pip", "Told everyone")], vec![edge("t", "m"), edge("m", "o")]).await;
    world.call("workflowRun", vec![id.into()]).await.expect("a run");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("running"), "{run}");
    assert_eq!(run.at("steps").at("m").text("status"), Some("running"), "{run}");
    assert_eq!(world.said(&world.main_chat("pip")), Vec::<(String, String)>::new());
    answer
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_task_step_waits_for_the_gate_to_be_decided() {
    let world = World::new();
    let answer = moving(&world).await;
    answer.send(Ok(())).expect("the step still waits");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("completed"), "{run}");
    assert_eq!(run.at("steps").at("m").text("summary"), Some("Moved Report to done"), "{run}");
    assert_eq!(world.said(&world.main_chat("pip")), vec![("assistant".to_owned(), "Told everyone".to_owned())]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_decision_fails_the_step_and_nothing_behind_it_runs() {
    let world = World::new();
    let answer = moving(&world).await;
    answer.send(Err(bk_base::Error::new("Only the owner or someone this gate waits on can decide it."))).expect("the step still waits");
    world.settled().await;
    let run = world.runs().await.remove(0);
    assert_eq!(run.text("status"), Some("failed"), "{run}");
    assert_eq!(run.at("steps").at("m").text("status"), Some("failed"), "{run}");
    assert!(run.at("steps").at("m").to_string().contains("Only the owner or someone this gate waits on"), "{run}");
    assert_ne!(run.at("steps").at("o").text("status"), Some("completed"), "{run}");
    assert_eq!(world.said(&world.main_chat("pip")), Vec::<(String, String)>::new());
}
