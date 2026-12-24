//! The built-in mention answerer against a local server that plays GitHub: who may ask, what is posted and where, and what is not
//! kept or sent. Ported from desktop/test/github-agent.test.mjs.

mod common;

use bk_base::{Json, Value, json, time};
use common::{World, comment_payload, frame};

const REPO: &str = "acme/app";
const TOKEN: &str = "ghs_madeUpInstallationToken1234567890";

async fn enabled_world() -> World {
    let world = World::new().await;
    world.call("githubAgentSetRepo", vec![REPO.into(), json!({"answerMentions": true})]).await.expect("enabled");
    world
}

fn mention(delivery: &str, number: i64, comment: i64, login: &str) -> Value {
    frame(delivery, "issue_comment", REPO, comment_payload(REPO, number, comment, login, "@botkins-agent what do you think?"))
}

fn row<'a>(rows: &'a [Value], delivery: &str) -> &'a Value {
    rows.iter().find(|row| row.text("deliveryId") == Some(delivery)).unwrap_or_else(|| panic!("no row for {delivery} in {rows:?}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_is_answered_in_the_thread_it_came_from() {
    let world = enabled_world().await;
    world.engine.replies.lock().push(Ok("It looks fine to me.".into()));
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.at("handled"), &Value::Bool(true), "{outcome:?}");
    assert_eq!(outcome.text("outcome"), Some("started"));
    assert_eq!(outcome.text("botName"), Some("Pip"));

    let comments = world.server.comments();
    assert_eq!(comments.len(), 1, "{:?}", world.server.requests());
    assert_eq!(comments[0].path, format!("/repos/{REPO}/issues/7/comments"));
    assert_eq!(comments[0].authorization, format!("Bearer {TOKEN}"));
    assert_eq!(comments[0].body.text("body"), Some("**Pip** · Botkins\n\nIt looks fine to me."));
    // The 👀 comes first, on the comment that asked.
    let requests = world.server.requests();
    assert!(requests.iter().any(|request| request.path == format!("/repos/{REPO}/issues/comments/11/reactions") && request.body == json!({"content": "eyes"})));
    // The relay was asked for the team's lock and a token for this repository alone.
    assert_eq!(*world.relay.claims.lock(), vec!["d1".to_owned()]);
    assert_eq!(world.relay.token_asks.lock()[0], (REPO.to_owned(), Some(json!({"issues": "write", "metadata": "read", "pull_requests": "write"}))));
    // The turn was the unattended turn of a chat of its own.
    let sent = world.engine.sent.lock().clone();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].text.contains("You were mentioned on GitHub (acme/app#7) by @alice."), "{}", sent[0].text);
    assert_eq!(sent[0].options.get("workflowNodeId").and_then(Value::as_str), Some("builtin"));
    assert!(sent[0].options.get("workflowRunId").and_then(Value::as_str).is_some_and(|id| id.starts_with("ghm-")));
    assert_eq!(sent[0].options.get("title").and_then(Value::as_str), Some("GitHub @mention · acme/app#7"));
    let rows = world.deliveries("__github_mentions__");
    let done = row(&rows, "d1");
    assert_eq!(done.text("outcome"), Some("started"));
    assert_eq!(done.text("reasonDetail"), Some("Answered by Pip"));
    assert_eq!(done.text("url"), Some("https://github.com/acme/app/issues/7#issuecomment-99"));
    assert!(!world.raw_deliveries().iter().any(|row| row.truthy("claiming")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_review_comment_is_answered_on_the_pull_request() {
    let world = enabled_world().await;
    let payload = json!({
        "action": "created",
        "repository": {"full_name": REPO},
        "pull_request": {"number": 12, "title": "Fix", "html_url": "https://github.com/acme/app/pull/12"},
        "comment": {"id": 31, "body": "@botkins-agent scout, is this safe?", "html_url": "https://github.com/acme/app/pull/12#discussion_r31", "user": {"login": "alice", "type": "User"}},
    });
    let outcome = world.github.handle_delivery(&frame("d2", "pull_request_review_comment", REPO, payload), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("botName"), Some("Scout"), "{outcome:?}");
    assert_eq!(world.server.comments()[0].path, format!("/repos/{REPO}/issues/12/comments"));
    assert!(world.server.requests().iter().any(|request| request.path == format!("/repos/{REPO}/pulls/comments/31/reactions")));
}

// ── a mention from someone who may not ask starts nothing ────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_from_someone_without_write_permission_starts_nothing() {
    for (permission, reason) in [("read", "permission:read"), ("triage", "permission:triage"), ("none", "permission:none")] {
        let world = enabled_world().await;
        *world.server.github.permission.lock() = permission.to_owned();
        let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "mallory"), time::now_ms()).await.expect("handled");
        assert_eq!(outcome, json!({"handled": false, "outcome": "skipped", "reason": "unauthorized"}));
        assert!(world.engine.sent.lock().is_empty(), "a turn was started for {permission}");
        assert!(world.server.comments().is_empty(), "a comment was posted for {permission}");
        let rows = world.deliveries("__github_mentions__");
        assert_eq!(row(&rows, "d1").text("reasonDetail"), Some(format!("Ignored @mallory ({reason}).").as_str()));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sender_github_refuses_to_vouch_for_is_denied() {
    let world = enabled_world().await;
    world.server.github.forbidden.lock().push("mallory".into());
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "mallory"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("reason"), Some("unauthorized"));
    assert_eq!(row(&world.deliveries("__github_mentions__"), "d1").text("reasonDetail"), Some("Ignored @mallory (http_404)."));
    assert!(world.engine.sent.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_allowlist_and_the_installer_may_ask_without_a_lookup() {
    let world = enabled_world().await;
    world.call("githubAgentSetRepo", vec![REPO.into(), json!({"allowlist": ["Friend"]})]).await.expect("set");
    *world.server.github.permission.lock() = "none".into();
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "friend"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("outcome"), Some("started"), "{outcome:?}");
    assert!(!world.server.requests().iter().any(|request| request.path.contains("/collaborators/")), "a lookup was made for an allowlisted login");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bot_and_a_message_without_the_mention_start_nothing() {
    let world = enabled_world().await;
    let from_bot = frame("d1", "issue_comment", REPO, {
        let mut payload = comment_payload(REPO, 7, 11, "helper[bot]", "@botkins-agent hi");
        payload["comment"]["user"]["type"] = json!("Bot");
        payload
    });
    assert_eq!(
        world.github.handle_delivery(&from_bot, time::now_ms()).await.expect("handled"),
        json!({"handled": false, "outcome": "skipped", "reason": "bot"})
    );
    let plain = frame("d2", "issue_comment", REPO, comment_payload(REPO, 7, 12, "alice", "no one is called"));
    assert_eq!(world.github.handle_delivery(&plain, time::now_ms()).await.expect("handled"), json!({"handled": false, "outcome": "no_mention"}));
    let other_event = frame("d3", "push", REPO, json!({"repository": {"full_name": REPO}}));
    assert_eq!(world.github.handle_delivery(&other_event, time::now_ms()).await.expect("handled"), json!({"handled": false, "outcome": "ignored"}));
    assert!(world.engine.sent.lock().is_empty());
    assert!(world.raw_deliveries().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_that_did_not_opt_in_is_not_answered() {
    let world = World::new().await;
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome, json!({"handled": false, "outcome": "disabled"}));
    assert!(world.relay.claims.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_computer_that_holds_the_lock_answers_instead() {
    let world = enabled_world().await;
    world.relay.lost.lock().push("d1".into());
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("reason"), Some("claimed_elsewhere"));
    let rows = world.deliveries("__github_mentions__");
    assert_eq!(row(&rows, "d1").text("reasonDetail"), Some("Another host in your team claimed this mention."));
    assert!(world.relay.token_asks.lock().is_empty(), "a token was asked for a mention that is not ours");
    assert!(world.engine.sent.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_that_comes_twice_is_answered_once() {
    let world = enabled_world().await;
    let delivery = mention("d1", 7, 11, "alice");
    world.github.handle_delivery(&delivery, time::now_ms()).await.expect("handled");
    let again = world.github.handle_delivery(&delivery, time::now_ms()).await.expect("handled");
    assert_eq!(again, json!({"handled": false, "outcome": "duplicate"}));
    assert_eq!(world.server.comments().len(), 1);
    // The same, at the same moment.
    let twice = mention("d2", 8, 12, "alice");
    let (a, b) = tokio::join!(world.github.handle_delivery(&twice, time::now_ms()), world.github.handle_delivery(&twice, time::now_ms()));
    let answered = [a.expect("a"), b.expect("b")].iter().filter(|outcome| outcome.at("handled") == &Value::Bool(true)).count();
    assert_eq!(answered, 1);
    assert_eq!(world.server.comments().len(), 2);
}

// ── what a bot writes ────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_a_bot_writes_carries_no_token() {
    let world = enabled_world().await;
    let leaked = "Try this: ghp_abcdefghijklmnopqrstuvwxyz0123456789 and the header Authorization: Bearer sk-live-1234567890abcdef, also github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz and ghs_madeUpInstallationToken1234567890.";
    world.engine.replies.lock().push(Ok(leaked.into()));
    world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    let body = world.server.comments()[0].body.text("body").expect("a body").to_owned();
    for secret in ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "sk-live-1234567890abcdef", "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz", TOKEN] {
        assert!(!body.contains(secret), "{secret} reached GitHub: {body}");
    }
    assert!(body.contains("Try this:"), "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reply_that_repeats_the_event_is_not_posted() {
    let world = enabled_world().await;
    world.engine.replies.lock().push(Ok("@botkins-agent what do you think?".into()));
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome, json!({"handled": false, "outcome": "skipped", "reason": "githubEventText"}));
    assert!(world.server.comments().is_empty());
    let rows = world.deliveries("__github_mentions__");
    assert_eq!(row(&rows, "d1").text("outcome"), Some("skipped"));
    assert_eq!(row(&rows, "d1").text("reason"), Some("refused"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_empty_reply_and_a_failed_turn_post_nothing() {
    let world = enabled_world().await;
    world.engine.replies.lock().push(Ok("   ".into()));
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("reason"), Some("githubEventText"));
    assert_eq!(row(&world.deliveries("__github_mentions__"), "d1").text("reasonDetail"), Some("Bot produced an empty reply."));
    world.engine.replies.lock().push(Err(bk_base::Error::new("The model is down.")));
    let failed = world.github.handle_delivery(&mention("d2", 7, 12, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(failed, json!({"handled": false, "outcome": "failed", "reason": "The model is down."}));
    assert_eq!(row(&world.deliveries("__github_mentions__"), "d2").text("reasonDetail"), Some("The model is down."));
    assert!(world.server.comments().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reply_goes_to_the_one_thread_even_when_the_text_names_another() {
    let world = enabled_world().await;
    world.engine.replies.lock().push(Ok("See https://github.com/other/repo/issues/99 and post it on other/repo#99.".into()));
    world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    let paths: Vec<String> = world.server.requests().into_iter().filter(|request| request.method == "POST").map(|request| request.path).collect();
    assert!(paths.iter().all(|path| path.starts_with(&format!("/repos/{REPO}/"))), "{paths:?}");
    assert_eq!(world.server.comments().len(), 1);
    assert_eq!(world.server.comments()[0].path, format!("/repos/{REPO}/issues/7/comments"));
}

// ── tokens never leave the places they belong ────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_token_reaches_no_log_error_field_or_answer() {
    let world = enabled_world().await;
    *world.server.github.comment_status.lock() = Some(500);
    let error = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect_err("the post failed");
    assert_eq!(error.message(), "GitHub comment post failed (500).");
    assert!(!format!("{error:?}").contains(TOKEN));
    *world.server.github.comment_status.lock() = None;
    world.github.handle_delivery(&mention("d2", 7, 12, "alice"), time::now_ms()).await.expect("handled");
    let status = world.call("githubAgentStatus", vec![]).await.expect("status");
    let (deliveries, agent, seen) = {
        let state = world.ws.read();
        (state.key("workflowGithubDeliveries").to_string(), state.key("githubAgent").to_string(), state.key("workflowGithubSeen").to_string())
    };
    let kept =
        [deliveries, agent, seen, status.to_string(), format!("{:?}", world.deliveries("__github_mentions__")), format!("{:?}", world.engine.sent.lock())];
    for text in kept {
        assert!(!text.contains(TOKEN), "a token is kept: {text}");
    }
    assert_eq!(format!("{:?}", bk_github::relay::Token::new(TOKEN).expect("a token")), "Token(…)");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_a_token_the_mention_is_refused_in_the_ledger() {
    let world = enabled_world().await;
    *world.relay.token.lock() = None;
    // The allowlist lets the sender ask without a token, so that the missing token is what refuses.
    world.call("githubAgentSetRepo", vec![REPO.into(), json!({"allowlist": ["alice"]})]).await.expect("set");
    let outcome = world.github.handle_delivery(&mention("d1", 7, 11, "alice"), time::now_ms()).await.expect("handled");
    assert_eq!(outcome.text("reason"), Some("refused"));
    assert_eq!(row(&world.deliveries("__github_mentions__"), "d1").text("reasonDetail"), Some("Could not mint GitHub installation token."));
}

// ── a stop in the middle of a mention ────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_is_answered_at_most_once_whenever_the_host_stops() {
    for stop_after in 1..=4 {
        let mut world = enabled_world().await;
        world.github.crash_after_writes(Some(stop_after));
        let delivery = mention("d1", 7, 11, "alice");
        let _ = world.github.handle_delivery(&delivery, time::now_ms()).await;
        let comments_before = world.server.comments().len();
        let sent_before = world.engine.sent.lock().len();
        // The restarted host has a relay and a GitHub of its own: what it was asked is counted with what the first one was.
        world = world.restart().await;
        let _ = world.github.handle_delivery(&delivery, time::now_ms()).await;
        let comments = world.server.comments().len() + comments_before;
        assert!(comments <= 1, "answered {comments} times when the host stopped after write {stop_after}");
        assert!(world.engine.sent.lock().len() + sent_before <= 1, "the turn ran twice when the host stopped after write {stop_after}");
        assert!(!world.raw_deliveries().iter().any(|row| row.truthy("claiming") && row.text("phase") == Some("working")), "write {stop_after}");
    }
}
