//! GitHub events through workflows on a real workspace: the queue behind an open run, the guards against loops, the filters, the
//! gaps while the relay was away, polling, the output step against a local GitHub, the signature of a webhook, and the calls of the apps.
//! Ported from desktop/test/workflows.test.mjs and desktop/test/workflow-github-ui.test.mjs.

mod common;

use std::sync::Arc;

use bk_base::{Json, Result, Value, json, time};
use bk_core::BoxFuture;
use bk_github::{
    poll::Poller,
    signature::{Rejection, accept_webhook, verify_signature},
};
use common::{World, comment_payload, frame};
use hmac::{Hmac, KeyInit, Mac};
use parking_lot::Mutex;
use sha2::Sha256;

const REPO: &str = "acme/app";

fn sign(secret: &[u8], body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("a key");
    mac.update(body);
    let hex: String = mac.finalize().into_bytes().iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256={hex}")
}

// ── the signature ────────────────────────────────────────────────────────────────────────────────

#[test]
fn a_signature_is_checked_over_the_raw_body_before_anything_is_read() {
    let secret = b"made-up-secret";
    let body = br#"{"action":"created","repository":{"full_name":"acme/app"}}"#;
    let good = sign(secret, body);
    let headers = |signature: String| {
        move |name: &str| match name {
            "x-hub-signature-256" => Some(signature.clone()),
            "x-github-event" => Some("Issues".to_owned()),
            "x-github-delivery" => Some(" abc ".to_owned()),
            _ => None,
        }
    };
    let accepted = accept_webhook(secret, body, &headers(good.clone()), "2026-01-01T00:00:00.000Z").expect("accepted");
    assert_eq!(accepted.frame.text("deliveryId"), Some("abc"));
    assert_eq!(accepted.frame.text("event"), Some("issues"));
    assert_eq!(accepted.frame.text("repository"), Some(REPO));

    // Bytes that are not JSON, with the wrong signature: the signature is what is refused, nothing was read.
    assert_eq!(accept_webhook(secret, b"not json", &headers(good.clone()), "").unwrap_err(), Rejection::BadSignature);
    // The same body with one byte changed, a signature of another secret, upper case hex, a short one, a missing prefix, none at all.
    let mut changed = body.to_vec();
    changed[3] = b'X';
    assert_eq!(accept_webhook(secret, &changed, &headers(good.clone()), "").unwrap_err(), Rejection::BadSignature);
    assert_eq!(accept_webhook(secret, body, &headers(sign(b"other", body)), "").unwrap_err(), Rejection::BadSignature);
    for bad in [good.to_uppercase().replace("SHA256=", "sha256="), good[..good.len() - 2].to_owned(), good.replace("sha256=", ""), String::new()] {
        assert_eq!(accept_webhook(secret, body, &headers(bad), "").unwrap_err(), Rejection::BadSignature);
    }
    assert!(!verify_signature(secret, body, None));
    assert!(verify_signature(secret, body, Some(&good)));
    // A good signature over a body that is not an object, with no secret, and with a header missing.
    let list = b"[1]";
    assert_eq!(accept_webhook(secret, list, &headers(sign(secret, list)), "").unwrap_err(), Rejection::BadBody);
    assert_eq!(accept_webhook(b"", body, &headers(good.clone()), "").unwrap_err(), Rejection::NoSecret);
    let no_event = |name: &str| (name == "x-hub-signature-256").then(|| good.clone());
    assert_eq!(accept_webhook(secret, body, &no_event, "").unwrap_err(), Rejection::MissingHeader);
}

// ── the queue behind an open run ─────────────────────────────────────────────────────────────────

async fn approval_workflow(world: &World, config: Value) -> String {
    let nodes = vec![
        json!({"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": config}),
        json!({"id": "p", "kind": "approval", "label": "Ship it?", "config": {"message": "Ship?"}}),
        json!({"id": "o", "kind": "output", "label": "Say", "config": {"destination": "chat", "botId": "pip", "template": "done"}}),
    ];
    let edges = vec![json!({"id": "t-p", "from": "t", "to": "p"}), json!({"id": "p-o", "from": "p", "to": "o"})];
    let made = world.call("workflowCreate", vec![json!({"name": "Gate", "nodes": nodes, "edges": edges})]).await.expect("a workflow");
    let id = made.text("id").expect("an id").to_owned();
    world.call("workflowResume", vec![id.clone().into()]).await.expect("resumed");
    id
}

fn comment_frame(delivery: &str, number: i64, comment: i64, login: &str, body: &str) -> Value {
    frame(delivery, "issue_comment", REPO, comment_payload(REPO, number, comment, login, body))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_event_on_an_item_waits_for_the_open_run_and_then_starts() {
    let world = World::new().await;
    let workflow = approval_workflow(&world, json!({"repos": [REPO], "events": ["comment"]})).await;
    let first = world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "one"), time::now_ms()).expect("first");
    assert_eq!(first[0].text("outcome"), Some("started"), "{first:?}");
    let second = world.github.receive_delivery(&comment_frame("d2", 7, 12, "alice", "two"), time::now_ms()).expect("second");
    assert_eq!(second[0].text("outcome"), Some("waiting"), "{second:?}");
    // Another item is not held up by it.
    let other = world.github.receive_delivery(&comment_frame("d3", 8, 13, "alice", "three"), time::now_ms()).expect("other");
    assert_eq!(other[0].text("outcome"), Some("started"));
    assert_eq!(world.runs().len(), 2);
    // The first run is approved: the queued event starts at once.
    let first_run = first[0].text("runId").expect("a run").to_owned();
    // The run reaches its approval a moment after it started.
    for _ in 0..300 {
        if world.runs().iter().any(|run| run.text("id") == Some(first_run.as_str()) && run.text("status") == Some("waiting_approval")) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    world.call("workflowRespondApproval", vec![first_run.into(), "p".into(), json!("approved"), Value::Null]).await.expect("approved");
    for _ in 0..200 {
        if world.runs().len() == 3 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(world.runs().len(), 3, "{:?}", world.deliveries(&workflow));
    let rows = world.deliveries(&workflow);
    let queued = rows.iter().find(|row| row.text("deliveryId") == Some("d2:comment") || row.text("deliveryId") == Some("d2")).expect("the queued row");
    assert_eq!(queued.text("outcome"), Some("started"), "{rows:?}");
    assert!(queued.text("runId").is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_event_is_started_once_even_when_two_runs_settle() {
    let world = World::new().await;
    let workflow = approval_workflow(&world, json!({"repos": [REPO], "events": ["comment"]})).await;
    let first = world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "one"), time::now_ms()).expect("first");
    world.github.receive_delivery(&comment_frame("d2", 7, 12, "alice", "two"), time::now_ms()).expect("second");
    let run = world.runs().into_iter().find(|run| run.text("id") == first[0].text("runId")).expect("the run");
    // The relay of settling is called twice for the same run (a retry of the host's own bookkeeping): the event starts once.
    let ws = world.ws.clone();
    let github = world.github.clone();
    let mut settled = run.clone();
    settled["status"] = json!("completed");
    {
        let mut state = ws.write();
        if let Some(stored) = state.doc_mut(bk_state::Docs::WorkflowRuns, run.text("id").unwrap()) {
            stored["status"] = json!("completed");
        }
    }
    let a = {
        let (ws, github, settled) = (ws.clone(), github.clone(), settled.clone());
        tokio::task::spawn_blocking(move || bk_workflows::collab::Github::run_settled(&*github, &ws, &settled))
    };
    let b = {
        let (ws, github, settled) = (ws.clone(), github.clone(), settled.clone());
        tokio::task::spawn_blocking(move || bk_workflows::collab::Github::run_settled(&*github, &ws, &settled))
    };
    a.await.expect("a");
    b.await.expect("b");
    let runs_on_item = world.runs().iter().filter(|run| run.at("context").at("number") == &json!(7)).count();
    assert_eq!(runs_on_item, 2, "{:?}", world.deliveries(&workflow));
}

// ── the guards against loops, and the filters ────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_filtered_event_is_recorded_and_starts_nothing() {
    let world = World::new().await;
    let workflow = world.github_workflow("Titles", json!({"repos": [REPO], "events": ["comment"], "titleContains": "release"})).await;
    let outcomes = world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "hello"), time::now_ms()).expect("delivered");
    assert_eq!(outcomes[0].text("outcome"), Some("skipped"), "{outcomes:?}");
    assert_eq!(outcomes[0].text("reason"), Some("filter"));
    let rows = world.deliveries(&workflow);
    assert_eq!(rows[0].text("reason"), Some("filter"));
    assert_eq!(rows[0].at("replayable"), &Value::Bool(false));
    assert!(world.runs().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_event_for_another_repository_or_event_is_not_recorded() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", json!({"repos": [REPO], "events": ["mention"]})).await;
    let elsewhere = frame("d1", "issue_comment", "other/repo", comment_payload("other/repo", 1, 1, "alice", "@botkins-agent hi"));
    assert!(world.github.receive_delivery(&elsewhere, time::now_ms()).expect("delivered").is_empty());
    assert!(world.github.receive_delivery(&comment_frame("d2", 1, 2, "alice", "no mention"), time::now_ms()).expect("delivered").is_empty());
    assert!(world.deliveries(&workflow).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_workflow_does_not_answer_what_its_own_write_caused() {
    let world = World::new().await;
    let nodes = vec![
        json!({"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": {"repos": [REPO], "events": ["comment"], "notBot": false}}),
        json!({"id": "g", "kind": "output", "label": "Reply", "config": {"destination": "github", "action": "comment", "body": "Seen {{number}}"}}),
    ];
    let made = world
        .call("workflowCreate", vec![json!({"name": "Echo", "nodes": nodes, "edges": [{"id": "t-g", "from": "t", "to": "g"}]})])
        .await
        .expect("a workflow");
    let workflow = made.text("id").expect("an id").to_owned();
    world.call("workflowResume", vec![workflow.clone().into()]).await.expect("resumed");
    let first = world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "hi"), time::now_ms()).expect("delivered");
    assert_eq!(first[0].text("outcome"), Some("started"), "{first:?}");
    world.settled().await;
    let posted = world.server.comments();
    assert_eq!(posted.len(), 1, "{:?}", world.server.requests());
    assert_eq!(posted[0].path, format!("/repos/{REPO}/issues/7/comments"));
    assert_eq!(posted[0].body.text("body"), Some("Seen 7"));
    assert_eq!(posted[0].authorization, "Bearer ghs_madeUpInstallationToken1234567890");
    // GitHub tells the host of the comment the app made: the same workflow does not start again on it.
    let mut echo = comment_payload(REPO, 7, 99, "botkins-agent[bot]", "Seen 7");
    echo["comment"]["user"]["type"] = json!("Bot");
    echo["sender"] = json!({"login": "botkins-agent[bot]", "type": "Bot"});
    let again = world.github.receive_delivery(&frame("d2", "issue_comment", REPO, echo), time::now_ms()).expect("delivered");
    assert_eq!(again[0].text("outcome"), Some("skipped"), "{again:?}");
    assert_eq!(again[0].text("reason"), Some("self"));
    assert_eq!(world.runs().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_chain_of_bot_events_on_one_item_is_cut_after_three() {
    let world = World::new().await;
    let workflow = world.github_workflow("Chain", json!({"repos": [REPO], "events": ["comment"], "notBot": false})).await;
    let mut outcomes = Vec::new();
    for index in 0..5 {
        let mut payload = comment_payload(REPO, 7, 200 + index, "botkins-agent[bot]", "again");
        payload["comment"]["user"]["type"] = json!("Bot");
        payload["sender"] = json!({"login": "botkins-agent[bot]", "type": "Bot"});
        let sent = world.github.receive_delivery(&frame(&format!("c{index}"), "issue_comment", REPO, payload), time::now_ms()).expect("delivered");
        outcomes.push(format!("{}/{}", sent[0].text("outcome").unwrap_or_default(), sent[0].text("reason").unwrap_or_default()));
        world.settled().await;
    }
    assert_eq!(world.runs().iter().filter(|run| run.text("workflowId") == Some(workflow.as_str())).count(), 3, "{outcomes:?}");
    assert!(outcomes[3].starts_with("skipped") && outcomes[4].starts_with("skipped"), "{outcomes:?}");
}

// ── the relay was away ───────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_gap_while_the_relay_was_away_is_noted_on_every_trigger() {
    let world = World::new().await;
    let workflow = world.github_workflow("Gap", json!({"repos": [REPO], "events": ["mention"]})).await;
    world.call("workflowResume", vec![workflow.clone().into()]).await.expect("resumed");
    let start = time::now_ms();
    world.github.on_relay_state(true);
    world.github.on_relay_state(false);
    world.github.on_relay_state(true);
    let rows = world.deliveries(&workflow);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].text("reason"), Some("offline"));
    assert!(rows[0].text("deliveryId").is_some_and(|id| id.starts_with("offline:")));
    assert!(time::parse(rows[0].text("receivedAt").unwrap_or_default()).unwrap_or(0) >= start - 1000);
    // A drop that never happened leaves no mark.
    let quiet = World::new().await;
    let quiet_workflow = quiet.github_workflow("Quiet", json!({"repos": [REPO], "events": ["mention"]})).await;
    quiet.call("workflowResume", vec![quiet_workflow.clone().into()]).await.expect("resumed");
    quiet.github.on_relay_state(true);
    assert!(quiet.deliveries(&quiet_workflow).is_empty());
    // The relay is told which repositories to send when it connects.
    assert!(world.relay.repos.lock().iter().any(|repos| repos == &vec![REPO.to_owned()]));
}

// ── polling ──────────────────────────────────────────────────────────────────────────────────────

struct Listing {
    batches: Mutex<Vec<Result<Value>>>,
    looks: Mutex<usize>,
}

impl Poller for Listing {
    fn poll(&self, _repo: &str, _config: &Value) -> BoxFuture<Result<Value>> {
        *self.looks.lock() += 1;
        let next = {
            let mut batches = self.batches.lock();
            if batches.is_empty() { Ok(json!({"prs": []})) } else { batches.remove(0) }
        };
        Box::pin(async move { next })
    }
}

fn pr(number: i64, title: &str) -> Value {
    json!({"number": number, "title": title, "url": format!("https://github.com/acme/app/pull/{number}"), "author": {"login": "alice"}, "updatedAt": "2026-01-01T00:00:00Z", "state": "OPEN", "headRefName": "feature", "baseRefName": "main"})
}

/// When the look that saved the trigger's cursor was made, or 0 before any did.
fn saved_at(world: &World, workflow: &str) -> f64 {
    world.ws.read().key("workflowGithubCursors").at(&format!("{workflow}:t:{REPO}")).number("lastPollAt").unwrap_or(0.0)
}

/// Waits until the timer's look through `listing` is over: it saved a cursor newer than `before`.
async fn timer_look_done(world: &World, listing: &Listing, workflow: &str, before: f64) {
    for _ in 0..300 {
        if *listing.looks.lock() >= 1 && saved_at(world, workflow) > before {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the timer made no look");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_look_remembers_and_the_next_fires_what_is_new() {
    let world = World::new().await;
    let listing = Arc::new(Listing {
        batches: Mutex::new(vec![Ok(json!({"prs": [pr(1, "Old")]})), Ok(json!({"prs": [pr(1, "Old"), pr(2, "New")]}))]),
        looks: Mutex::new(0),
    });
    world.github.set_poller(listing.clone());
    // A new trigger is due at once: the timer makes the first look, which only remembers what is there.
    let workflow = world.github_workflow("Polled", json!({"repos": [REPO], "events": ["pr.opened"], "pollMinutes": 7})).await;
    timer_look_done(&world, &listing, &workflow, 0.0).await;
    assert!(world.runs().is_empty(), "the first look fired {:?}", world.runs());
    assert_eq!(*listing.looks.lock(), 1);
    // The next looks are the timer's own too. A saved cursor doesn't say that its look let go of the trigger, and `poll_once`
    // skips until it has. After a restart every trigger is due at once with no look under way, and the poller is in before
    // the features start. So each restart makes the one look that is checked: the new pull request is fired once, and no old
    // one again.
    let (old, new, newer) = (pr(1, "Old"), pr(2, "New"), pr(3, "Newer"));
    let looks =
        [(json!([old, new]), vec![json!(2)]), (json!([old, new, newer]), vec![json!(3), json!(2)]), (json!([old, new, newer]), vec![json!(3), json!(2)])];
    let mut world = world;
    for (there, fired) in looks {
        let before = saved_at(&world, &workflow);
        let after = Arc::new(Listing { batches: Mutex::new(vec![Ok(json!({"prs": there}))]), looks: Mutex::new(0) });
        world = world.restart_polling(after.clone()).await;
        timer_look_done(&world, &after, &workflow, before).await;
        assert_eq!(*after.looks.lock(), 1, "{there}");
        let rows = world.deliveries(&workflow);
        assert_eq!(rows.iter().map(|row| row.at("number").clone()).collect::<Vec<_>>(), fired, "{there}");
        assert!(rows.iter().all(|row| row.text("event") == Some("pr.opened")), "{rows:?}");
    }
    assert_eq!(*listing.looks.lock(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_look_waits_the_whole_interval_and_a_workflow_that_is_off_is_not_looked_at() {
    let world = World::new().await;
    let listing = Arc::new(Listing { batches: Mutex::new(vec![Err(bk_base::Error::new("gh is down"))]), looks: Mutex::new(0) });
    world.github.set_poller(listing.clone());
    let workflow = world.github_workflow("Polled", json!({"repos": [REPO], "events": ["pr.opened"], "pollMinutes": 7})).await;
    for _ in 0..300 {
        if *listing.looks.lock() >= 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(*listing.looks.lock(), 1, "the timer made no look");
    let schedule = world.github.schedule();
    assert_eq!(schedule.len(), 1);
    // The failed look is quiet, and the next is due an interval after it, not at once: seven minutes here.
    let due = schedule[0].1;
    let now = time::now_ms();
    assert!(due > now + 6 * 60_000 && due <= now + 7 * 60_000, "{due} from {now}");
    assert!(world.runs().is_empty());
    assert!(world.ws.read().key("workflowGithubCursors").at(&format!("{workflow}:t:{REPO}")).is_null(), "a failed look left a cursor");
    // Under a minute is a minute; none or nonsense is five.
    for (minutes, wait) in [(json!(0.2), 60_000), (json!(null), 300_000), (json!("x"), 300_000), (json!(3), 180_000)] {
        world
            .call(
                "workflowUpdate",
                vec![
                    workflow.clone().into(),
                    json!({"nodes": [
                        {"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": {"repos": [REPO], "events": ["pr.opened"], "pollMinutes": minutes}},
                        {"id": "o", "kind": "output", "label": "Say", "config": {"destination": "chat", "botId": "pip", "template": "x"}},
                    ]}),
                ],
            )
            .await
            .expect("updated");
        let before = time::now_ms();
        world.github.poll_once(&workflow, "t").await.expect("a look");
        let due = world.github.schedule()[0].1;
        assert!(due >= before + wait && due <= time::now_ms() + wait, "{minutes}: {due} - {before}");
    }
    // A workflow that is paused is not on the schedule, and no timer waits.
    world.call("workflowPause", vec![workflow.clone().into()]).await.expect("paused");
    assert!(world.github.schedule().is_empty());
    assert!(!world.github.is_scheduled());
}

// ── the output step against a local GitHub ───────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_output_step_without_an_app_or_a_sign_in_says_so_and_sends_nothing() {
    let world = World::new().await;
    *world.relay.token.lock() = None;
    let nodes = vec![
        json!({"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": {"repos": [REPO], "events": ["comment"]}}),
        json!({"id": "g", "kind": "output", "label": "Reply", "config": {"destination": "github", "action": "comment", "body": "hi"}}),
    ];
    let made = world
        .call("workflowCreate", vec![json!({"name": "Mute", "nodes": nodes, "edges": [{"id": "t-g", "from": "t", "to": "g"}]})])
        .await
        .expect("a workflow");
    let workflow = made.text("id").expect("an id").to_owned();
    world.call("workflowResume", vec![workflow.into()]).await.expect("resumed");
    world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "hi"), time::now_ms()).expect("delivered");
    world.settled().await;
    assert_eq!(world.runs()[0].text("status"), Some("failed"), "{:?}", world.runs()[0]);
    assert!(world.server.comments().is_empty());
}

// ── the calls of the apps ────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_owner_sets_up_a_repository_and_the_status_shows_it() {
    let world = World::new().await;
    let status = world
        .call("githubAgentSetRepo", vec!["Acme/App".into(), json!({"answerMentions": true, "defaultBotId": "Scout", "allowlist": ["@Carol", "dave"]})])
        .await
        .expect("set");
    assert_eq!(status.list("repos")[0].text("fullName"), Some(REPO), "{status:?}");
    assert_eq!(status.list("repos")[0].at("answerMentions"), &Value::Bool(true));
    assert_eq!(status.list("repos")[0].text("defaultBotId"), Some("scout"));
    assert_eq!(status.at("eventsOn"), &Value::Bool(true));
    assert_eq!(world.relay.repos.lock().last().cloned(), Some(vec![REPO.to_owned()]), "the relay is told to send this repository");
    let refused = world.call("githubAgentSetRepo", vec!["not a repo".into(), json!({})]).await.expect_err("refused");
    assert_eq!(refused.message(), "Invalid repository \"not a repo\". Use owner/repo.");
    let refused = world.call("githubAgentSetRepo", vec![REPO.into(), json!({"defaultBotId": "nobody"})]).await.expect_err("refused");
    assert_eq!(refused.message(), "Bot \"nobody\" was not found.");
    let settings = world.call("githubAgentSetSettings", vec![json!({"relayUserTokenFallback": true})]).await.expect("settings");
    assert_eq!(settings.at("relayUserTokenFallback"), &Value::Bool(true));
    assert_eq!(*world.relay.fallback.lock(), vec![true]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn installations_come_from_the_relay_and_the_owner_can_disconnect_one() {
    let world = World::new().await;
    let url = world.call("githubAgentInstallUrl", vec![]).await.expect("a link");
    assert_eq!(url.text("url"), Some("https://github.com/apps/botkins-agent/installations/new?state=signed"));
    *world.relay.installations.lock() = json!({"ok": true, "appSlug": "Botkins-Agent", "installations": [
        {"installationId": 5, "accountLogin": "acme", "accountType": "Organization", "installerLogin": "alice", "repos": ["Acme/App"], "boundAt": 1}
    ]});
    let status = world.call("githubAgentRefresh", vec![]).await.expect("refreshed");
    assert_eq!(status.list("installations")[0].text("accountLogin"), Some("acme"), "{status:?}");
    assert_eq!(status.list("installations")[0].text("manageUrl"), Some("https://github.com/settings/installations/5"));
    // The installer may ask without a lookup.
    world.call("githubAgentSetRepo", vec![REPO.into(), json!({"answerMentions": true})]).await.expect("set");
    *world.server.github.permission.lock() = "none".into();
    let outcome = world.github.handle_delivery(&comment_frame("d1", 7, 11, "alice", "@botkins-agent hi"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("outcome"), Some("started"), "{outcome:?}");
    assert!(!world.server.requests().iter().any(|request| request.path.contains("/collaborators/")));
    let gone = world.call("githubAgentUnbind", vec![json!(5)]).await.expect("unbound");
    assert_eq!(*world.relay.unbound.lock(), vec![5]);
    assert!(gone.at("installations").as_array().is_some_and(Vec::is_empty), "{gone:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_deliveries_of_a_trigger_are_listed_without_their_payload() {
    let world = World::new().await;
    let workflow = world.github_workflow("Mentions", json!({"repos": [REPO], "events": ["mention"]})).await;
    world.github.receive_delivery(&comment_frame("d1", 7, 11, "alice", "@botkins-agent hi"), time::now_ms()).expect("delivered");
    let listed = world.call("workflowGithubDeliveries", vec![workflow.clone().into()]).await.expect("listed");
    let rows = listed.as_array().expect("a list");
    assert_eq!(rows.len(), 1);
    assert!(!rows[0].has("payloadJson") && !rows[0].has("claiming") && !rows[0].has("claimedAt") && !rows[0].has("phase"), "{rows:?}");
    let node = world.call("workflowGithubDeliveries", vec![workflow.clone().into(), "nope".into()]).await.expect("listed");
    assert!(node.as_array().is_some_and(Vec::is_empty));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_status_without_gh_says_what_is_missing() {
    let world = World::new().await;
    let status = world.call("workflowGithubStatus", vec![json!({"includeRepos": true})]).await.expect("status");
    assert_eq!(status.at("installed"), &Value::Bool(false), "{status:?}");
    assert!(!status.to_string().contains("ghs_"));
    let refused = world.call("workflowGithubSignInStart", vec![]).await.expect_err("no gh");
    assert_eq!(refused.message(), "GitHub CLI (gh) is not installed on this computer. Install it from https://cli.github.com/ first.");
    let cancelled = world.call("workflowGithubSignInCancel", vec![]).await.expect("cancelled");
    assert_eq!(cancelled.at("installed"), &Value::Bool(false));
    let catalog = world.call("workflowGithubCatalog", vec![json!({"repos": [REPO], "includeLabels": true, "includeAssignees": true})]).await.expect("catalog");
    assert_eq!(catalog, json!({"repos": [REPO], "labels": [], "assignees": []}));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_mention_handles_are_brought_to_the_new_name_when_the_host_starts() {
    let world = World::new().await;
    let nodes = vec![
        json!({"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": {"repos": [REPO], "events": ["mention"], "mentionHandle": "@Botkins-Bot, @someone", "mentionHandles": ["@botkins-bot", "BOTKINS-BOT", "other"]}}),
    ];
    let made = world.call("workflowCreate", vec![json!({"name": "Old", "nodes": nodes, "edges": []})]).await.expect("a workflow");
    let id = made.text("id").expect("an id").to_owned();
    // The saved copy is read as an older version wrote it.
    {
        let mut state = world.ws.write();
        let stored = state.doc_mut(bk_state::Docs::Workflows, &id).expect("stored");
        stored["nodes"][0]["config"]["mentionHandle"] = json!("@Botkins-Bot, @someone");
        stored["nodes"][0]["config"]["mentionHandles"] = json!(["@botkins-bot", "BOTKINS-BOT", "other"]);
    }
    let again = world.restart().await;
    let state = again.ws.read();
    let config = state.doc(bk_state::Docs::Workflows, &id).expect("stored").list("nodes")[0].at("config").clone();
    assert_eq!(config.text("mentionHandle"), Some("@botkins-agent, @someone"), "{config:?}");
    assert_eq!(config.at("mentionHandles"), &json!(["botkins-agent", "other"]));
}
