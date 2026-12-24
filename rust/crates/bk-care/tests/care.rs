//! The rules of the care of the host, each on its own: what is sent and what is not, what a
//! report says, what a full disk does, what runs only while there is something to do.

mod common;

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value};
use bk_care::{
    disk::{DiskHealth, Space, WriteError},
    feature::{self, Parts},
    feedback::{Clips, Feedback, Relay},
    prune::{AutoPrune, NoKeeps, Pruner},
    release::latest_release,
    schedule::Schedule,
    sentinel::{Limits, Sentinel},
    telemetry::{MAX_QUEUE, MapEnv, Source, Telemetry, TelemetryOptions},
    tools::UpdateTools,
    web::{Net, Web, WebFailure, WebRequest, WebResponse},
};
use bk_core::{Args, BoxFuture, Call, Caller, Headless, Registry};
use common::{DAY, World, run, serve};
use parking_lot::Mutex;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

// ── the network the tests give ─────────────────────────────────────────────────────────────────

/// Keeps what it is sent and answers with a status (or fails).
struct Wire {
    status: Mutex<Option<u16>>,
    body: Mutex<String>,
    sent: Mutex<Vec<WebRequest>>,
}

impl Wire {
    fn new(status: Option<u16>) -> Arc<Self> {
        Arc::new(Self { status: Mutex::new(status), body: Mutex::new(String::new()), sent: Mutex::new(Vec::new()) })
    }
}

impl Web for Wire {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        self.sent.lock().push(request);
        let (status, body) = (*self.status.lock(), self.body.lock().clone());
        Box::pin(async move {
            match status {
                Some(status) => Ok(WebResponse { status, headers: BTreeMap::new(), body: body.into_bytes() }),
                None => Err("ECONNREFUSED".into()),
            }
        })
    }
}

/// Never answers.
struct Silent;

impl Web for Silent {
    fn send(&self, _request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        Box::pin(std::future::pending())
    }
}

async fn settle() {
    for _ in 0..40 {
        tokio::task::yield_now().await;
    }
}

fn telemetry_with(dir: &std::path::Path, web: Arc<dyn Web>, env: &[(&str, &str)], saved: Option<Value>) -> Arc<Telemetry> {
    if let Some(saved) = saved {
        std::fs::write(dir.join("telemetry.json"), saved.to_string()).unwrap();
    }
    Telemetry::new(TelemetryOptions {
        data_dir: dir.to_owned(),
        source: Source::Desktop,
        version: "2.5.1".into(),
        channel: "release".into(),
        env: Arc::new(MapEnv(env.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect())),
        config: Arc::new(|| None),
        web,
        trial: false,
        platform: "darwin".into(),
        os_release: "25.1.0".into(),
        arch: "arm64".into(),
    })
}

// ── telemetry: what is sent ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_batch_to_a_server_holds_counts_and_codes_and_nothing_a_person_wrote() {
    let (base, asked) = serve(|_| (202, vec![], String::new())).await;
    let dir = tempfile::tempdir().unwrap();
    let url = format!("{base}/v1/batch");
    let telemetry = telemetry_with(dir.path(), Arc::new(Net::new()), &[("BOTKINS_TELEMETRY_URL", &url)], None);
    telemetry.feature("chat_sent");
    // What a person or a model wrote, in every place it could be tucked into.
    telemetry.record("feature.used", json!({"feature": "/Users/me/secret/plan.md"}), None);
    telemetry.record("error", json!({"code": "ENOENT: no such file '/Users/me/secret'", "stage": "my chat about taxes"}), None);
    telemetry.record("turn.completed", json!({"outcome": "ok", "harness": "my-private-model", "kind": "chat", "text": "the reply", "path": "/Users/me"}), None);
    telemetry.record("not.an.event", json!({"a": "b"}), None);
    let run = bk_care::prune::run_from_json(json!({
        "id": "run-1", "chatId": "chat-1", "title": "Taxes for Alice", "time": 1000, "finished": 2000, "status": "Completed", "summary": "paid 1234 to bob@example.com",
        "steps": [{"id": "s", "name": "Bash", "input": "cat ~/.ssh/id_rsa", "output": "secret key", "status": "Done"}], "model": {"harness": "claude", "id": "secret-model"},
    }));
    telemetry.turn(None, &run);
    telemetry.flush().await;
    let asked = asked.lock().clone();
    assert_eq!(asked.len(), 1);
    let body = &asked[0].body;
    for leak in ["/Users", "secret", "Alice", "taxes", "bob@", "ssh", "reply", "my-private", "Taxes", "run-1", "chat-1", "id_rsa"] {
        assert!(!body.contains(leak), "{leak} in {body}");
    }
    let sent: Value = serde_json::from_str(body).unwrap();
    let names: Vec<&str> = sent.list("events").iter().filter_map(|event| event.text("name")).collect();
    assert_eq!(names, ["feature.used", "turn.completed", "turn.completed"], "only what the contract has: {sent}");
    assert_eq!(sent.at("events")[1].at("p"), &json!({"outcome": "ok", "kind": "chat"}), "what the contract has not is cut out of an event, not sent");
    assert_eq!(sent.at("events")[2].at("p").text("harness"), Some("claude"));
    assert_eq!(sent.text("source"), Some("desktop"));
}

#[tokio::test]
async fn nothing_is_sent_when_it_is_off_or_locked_off() {
    for (name, env, saved) in [
        ("the person's choice", vec![], Some(json!({"enabled": false, "offBy": "here"}))),
        ("DO_NOT_TRACK", vec![("DO_NOT_TRACK", "1")], None),
        ("BOTKINS_TELEMETRY", vec![("BOTKINS_TELEMETRY", "off")], None),
    ] {
        let (base, asked) = serve(|_| (202, vec![], String::new())).await;
        let dir = tempfile::tempdir().unwrap();
        let url = format!("{base}/v1/batch");
        let mut env = env;
        env.push(("BOTKINS_TELEMETRY_URL", &url));
        let telemetry = telemetry_with(dir.path(), Arc::new(Net::new()), &env, saved);
        telemetry.feature("chat_sent");
        telemetry.error("enoent", Some("save"));
        telemetry.flush().await;
        telemetry.close(Duration::from_millis(200)).await;
        assert!(asked.lock().is_empty(), "{name}");
        assert_eq!(telemetry.waiting().0, 0, "{name}");
        assert!(!telemetry.has_timer(), "{name}: no timer");
    }
}

#[tokio::test]
async fn a_phone_may_turn_it_off_but_not_over_a_choice_made_here() {
    let dir = tempfile::tempdir().unwrap();
    let telemetry = telemetry_with(dir.path(), Wire::new(Some(202)), &[], None);
    assert_eq!(telemetry.set_enabled(false, "phone").at("chosen"), &json!(false));
    assert_eq!(telemetry.set_enabled(true, "phone").at("chosen"), &json!(true), "a phone's own off can be undone by a phone");
    telemetry.set_enabled(false, "here");
    assert_eq!(telemetry.set_enabled(true, "phone").at("chosen"), &json!(false), "not over a choice made here");
    assert_eq!(telemetry.set_enabled(true, "here").at("chosen"), &json!(true));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("telemetry.json")).unwrap()).unwrap();
    assert_eq!(saved.at("enabled"), &json!(true));
    assert!(saved.get("offBy").is_none());
    #[cfg(unix)]
    {
        let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(dir.path().join("telemetry.json")).unwrap().permissions());
        assert_eq!(mode & 0o077, 0, "readable by this user only");
    }
}

#[tokio::test(start_paused = true)]
async fn the_queue_stays_under_its_limit_and_a_failure_backs_off_and_keeps_the_events() {
    let dir = tempfile::tempdir().unwrap();
    let wire = Wire::new(Some(500));
    let telemetry = telemetry_with(dir.path(), wire.clone(), &[], None);
    for _ in 0..(MAX_QUEUE + 200) {
        telemetry.feature("chat_sent");
    }
    settle().await;
    let (waiting, backoff) = telemetry.waiting();
    assert!(waiting <= MAX_QUEUE, "{waiting}");
    assert_eq!(backoff, Duration::from_secs(60), "one failure, one minute");
    tokio::time::advance(Duration::from_secs(61)).await;
    settle().await;
    assert_eq!(telemetry.waiting().1, Duration::from_secs(120), "the second failure doubles it");
    assert!(telemetry.waiting().0 <= MAX_QUEUE);
    for failure in 0..20 {
        tokio::time::advance(Duration::from_secs(31 * 60)).await;
        settle().await;
        assert!(telemetry.waiting().1 <= Duration::from_secs(30 * 60), "{failure}");
    }
    // A batch the Worker refuses as malformed is dropped, not kept.
    *wire.status.lock() = Some(400);
    let before = telemetry.waiting().0;
    telemetry.flush().await;
    assert!(telemetry.waiting().0 < before);
    assert_eq!(telemetry.waiting().1, Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn a_timer_exists_only_while_something_waits_and_closing_never_waits_past_its_cap() {
    let dir = tempfile::tempdir().unwrap();
    let telemetry = telemetry_with(dir.path(), Arc::new(Silent), &[], None);
    assert!(!telemetry.has_timer());
    telemetry.feature("chat_sent");
    assert!(telemetry.has_timer());
    telemetry.set_enabled(false, "here");
    assert!(!telemetry.has_timer(), "off drops what waits and the timer with it");
    telemetry.set_enabled(true, "here");
    telemetry.feature("chat_sent");
    let started = tokio::time::Instant::now();
    telemetry.close(Duration::from_millis(1500)).await;
    assert!(started.elapsed() <= Duration::from_millis(1600), "{:?}", started.elapsed());
    assert!(!telemetry.has_timer());
    telemetry.feature("chat_sent");
    assert_eq!(telemetry.waiting().0, 0, "closed, so nothing is kept");
}

#[tokio::test]
async fn closing_says_how_long_it_was_open() {
    let dir = tempfile::tempdir().unwrap();
    let wire = Wire::new(Some(202));
    let telemetry = telemetry_with(dir.path(), wire.clone(), &[], None);
    telemetry.close(Duration::from_millis(500)).await;
    let request = wire.sent.lock()[0].clone();
    let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
    assert_eq!(body.at("events")[0].text("name"), Some("session.ended"));
    assert!(body.at("events")[0].at("p").at("durationMs").as_i64().is_some_and(|ms| (0..=86_400_000).contains(&ms)));
}

// ── a report ──────────────────────────────────────────────────────────────────────────────────

struct Key;

impl Relay for Key {
    fn public_key(&self) -> String {
        "PUBLIC".into()
    }
    fn sign(&self, message: &str) -> String {
        format!("signed({message})")
    }
    fn url(&self) -> String {
        "https://relay.example/".into()
    }
}

struct Strip;

impl Clips for Strip {
    fn strip(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        (!bytes.is_empty()).then(|| bytes.to_vec())
    }
    fn seconds(&self, _bytes: &[u8]) -> Option<f64> {
        Some(3.0)
    }
}

fn feedback_with(relay: bool, web: Arc<dyn Web>, env: &[(&str, &str)]) -> (Feedback, Arc<Telemetry>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let telemetry = telemetry_with(dir.path(), Wire::new(Some(202)), &[("DO_NOT_TRACK", "1")], None);
    let env = Arc::new(MapEnv(env.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect()));
    (Feedback::new(relay.then(|| Arc::new(Key) as Arc<dyn Relay>), web, Arc::new(Strip), &telemetry, Arc::new(Headless::default()), env), telemetry, dir)
}

fn good() -> Value {
    json!({"kind": "bug", "title": "It crashes", "body": "When I open the settings it closes."})
}

#[tokio::test]
async fn a_report_is_checked_and_worded_before_anything_leaves() {
    let wire = Wire::new(Some(201));
    let (feedback, _telemetry, _dir) = feedback_with(true, wire.clone(), &[]);
    let refused = |report: Value| {
        let feedback = &feedback;
        async move { feedback.send(&report).await.unwrap_err().message().to_owned() }
    };
    assert_eq!(refused(json!({"kind": "praise", "title": "Hello there", "body": "Some words"})).await, "Choose a bug report or a feature request.");
    assert_eq!(refused(json!({"kind": "bug", "title": "abc", "body": "Some words"})).await, "Give it a title of 4 to 120 characters.");
    assert_eq!(refused(json!({"kind": "bug", "title": "x".repeat(121), "body": "Some words"})).await, "Give it a title of 4 to 120 characters.");
    assert_eq!(refused(json!({"kind": "bug", "title": "Hello there", "body": "abc"})).await, "Describe it in 4 to 8,000 characters.");
    assert_eq!(refused(json!({"kind": "bug", "title": "Hello there", "body": "y".repeat(8001)})).await, "Describe it in 4 to 8,000 characters.");
    assert_eq!(
        refused(json!({"kind": "bug", "title": "Hello there", "body": "Some words", "publicClip": {"base64": "AAAA", "publish": true}})).await,
        "Review the clip before publishing it."
    );
    assert!(wire.sent.lock().is_empty(), "a refused report is never sent");
}

#[tokio::test]
async fn a_report_is_signed_with_the_link_key_and_answers_with_the_issue() {
    let wire = Wire::new(Some(201));
    *wire.body.lock() = json!({"number": 7, "url": "https://github.com/promptclickrun/Botkins/issues/7"}).to_string();
    let (feedback, telemetry, _dir) = feedback_with(true, wire.clone(), &[]);
    // Diagnostics only when the person says so, and then only the fixed few.
    let answer = feedback
        .from_window(&json!({"kind": "bug", "title": "It crashes", "body": "When I open settings.", "diagnostics": "yes", "path": "/Users/me"}))
        .await
        .unwrap();
    assert_eq!(answer, json!({"number": 7, "url": "https://github.com/promptclickrun/Botkins/issues/7"}));
    let request = wire.sent.lock()[0].clone();
    assert_eq!(request.url, "https://relay.example/v1/feedback");
    let sent: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
    let report = sent.text("report").unwrap();
    assert_eq!(sent.text("key"), Some("PUBLIC"));
    assert_eq!(sent.text("sig"), Some(format!("signed(botkins-feedback-v1:{}:{report})", sent.at("time")).as_str()));
    assert_eq!(serde_json::from_str::<Value>(report).unwrap(), json!({"kind": "bug", "title": "It crashes", "body": "When I open settings."}));
    assert!(!report.contains("/Users"));

    wire.sent.lock().clear();
    feedback.from_window(&json!({"kind": "feature", "title": "A new thing", "body": "I would like it.", "diagnostics": true})).await.unwrap();
    let sent: Value = serde_json::from_slice(wire.sent.lock()[0].body.as_deref().unwrap()).unwrap();
    let report: Value = serde_json::from_str(sent.text("report").unwrap()).unwrap();
    assert_eq!(report.text("objectId"), telemetry.ids().text("objectId"));
    assert_eq!(report.text("app"), Some("Botkins Terminal"));
    assert!(report.get("path").is_none());
}

#[tokio::test]
async fn what_the_relay_says_is_told_in_plain_words() {
    for (status, body, said) in [
        (Some(429), "", "Too many reports at once. Try again in a minute."),
        (Some(503), "", "Reports can't be sent right now."),
        (Some(500), "", "The report couldn't be sent (500)."),
        (Some(201), "{}", "The report couldn't be sent (201)."),
        (None, "", "The report couldn't be sent. Check this computer's connection and try again."),
    ] {
        let wire = Wire::new(status);
        *wire.body.lock() = body.into();
        let (feedback, _telemetry, _dir) = feedback_with(true, wire, &[]);
        assert_eq!(feedback.send(&good()).await.unwrap_err().message(), said, "{status:?}");
    }
    let (off, _telemetry, _dir) = feedback_with(false, Wire::new(Some(201)), &[]);
    assert_eq!(off.from_window(&good()).await.unwrap_err().message(), "Feedback isn't available on this computer.");
}

#[tokio::test]
async fn a_clip_is_published_only_by_the_owner_after_review_and_never_when_the_report_changed() {
    let wire = Wire::new(Some(201));
    *wire.body.lock() = json!({"number": 8, "clipPublished": true, "url": "https://github.com/promptclickrun/Botkins/issues/8"}).to_string();
    let (feedback, _telemetry, _dir) = feedback_with(true, wire.clone(), &[("BOTKINS_FEEDBACK_CLIPS", "1")]);
    let base64 = "AAAAGGZ0eXA=";
    let hash = |title: &str| {
        Sha256::digest(bk_base::js::stringify(&json!(["bug", title, "When I open the settings it closes.", base64])).as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let report = |title: &str, confirmed: String| json!({"kind": "bug", "title": title, "body": "When I open the settings it closes.", "publicClip": {"base64": base64, "publish": true, "confirmedHash": confirmed}});
    assert_eq!(feedback.from_device(&report("It crashes", hash("It crashes")), true).await.unwrap_err().message(), "Only the owner can publish a clip.");
    assert_eq!(
        feedback.from_device(&report("It crashes!", hash("It crashes")), false).await.unwrap_err().message(),
        "Your report changed. Review the clip again."
    );
    assert!(wire.sent.lock().is_empty());
    feedback.from_device(&report("It crashes", hash("It crashes")), false).await.unwrap();
    let request = wire.sent.lock()[0].clone();
    assert_eq!(request.url, "https://relay.example/v2/feedback");
    let sent: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
    assert_eq!(sent.at("v"), &json!(2));
    assert!(sent.text("media").is_some());
}

#[test]
fn the_bots_have_two_update_tools_and_the_install_one_asks_first() {
    let tools = UpdateTools::catalog();
    let names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
    assert_eq!(names, ["check_app_update", "install_app_update"]);
    assert!(tools[0].skip_permission && !tools[1].skip_permission);
}

// ── GitHub, on this computer ──────────────────────────────────────────────────────────────────

/// The real network client, with GitHub's addresses moved to a server on this computer.
struct Moved {
    net: Net,
    to: String,
}

impl Web for Moved {
    fn send(&self, mut request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        request.url = request.url.replace("https://github.com", &format!("{}/gh", self.to)).replace("https://api.github.com", &format!("{}/api", self.to));
        self.net.send(request)
    }
}

#[tokio::test]
async fn the_latest_release_comes_from_the_release_page_and_its_list_of_files() {
    let sums = format!("{}  Botkins-1.2.3-arm64.dmg\n{} *Botkins-1.2.3.AppImage\n", "a".repeat(64), "b".repeat(64));
    let (base, asked) = serve(move |asked| match (asked.method.as_str(), asked.path.as_str()) {
        ("GET", "/gh/promptclickrun/Botkins/releases/latest") => {
            (302, vec![("location", "https://github.com/promptclickrun/Botkins/releases/tag/v1.2.3".into())], String::new())
        }
        ("GET", "/gh/promptclickrun/Botkins/releases/download/v1.2.3/SHA256SUMS") => (200, vec![], sums.clone()),
        ("HEAD", "/gh/promptclickrun/Botkins/releases/download/v1.2.3/SHA256SUMS.asc") => {
            (302, vec![("location", "https://example.invalid/x".into())], String::new())
        }
        _ => (404, vec![], String::new()),
    })
    .await;
    let web = Moved { net: Net::new(), to: base };
    let release = latest_release(&web, None, false).await.unwrap();
    assert_eq!(release.version, "1.2.3");
    assert_eq!(release.assets, ["Botkins-1.2.3-arm64.dmg", "Botkins-1.2.3.AppImage", "SHA256SUMS", "SHA256SUMS.asc"]);
    assert!(asked.lock().iter().all(|asked| !asked.path.starts_with("/api")), "the API is only the second try");
}

#[tokio::test]
async fn a_release_page_that_leads_elsewhere_is_not_believed() {
    let (base, _asked) = serve(|asked| match asked.path.as_str() {
        "/gh/promptclickrun/Botkins/releases/latest" => {
            (302, vec![("location", "https://evil.example/promptclickrun/Botkins/releases/tag/v9.9.9".into())], String::new())
        }
        _ => (404, vec![], String::new()),
    })
    .await;
    let cause = latest_release(&Moved { net: Net::new(), to: base }, None, false).await.unwrap_err();
    assert!(cause.message().contains("its release page did not lead to a stable release of Botkins (HTTP 302)"), "{}", cause.message());
}

// ── a full disk ───────────────────────────────────────────────────────────────────────────────

fn full() -> WriteError {
    WriteError { code: Some("ENOSPC".into()), errno: None, message: "no space left on device".into() }
}

#[test]
fn a_full_disk_is_said_once_and_work_goes_on_when_there_is_room() {
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let room = Arc::new(AtomicI64::new(0));
    let (now, free) = (clock.clone(), room.clone());
    let disk = Arc::new(DiskHealth::new(
        Arc::new(move || now.load(Ordering::SeqCst)),
        Arc::new(move |_| Some(Space { free: u64::try_from(free.load(Ordering::SeqCst)).unwrap(), total: 1 << 40 })),
    ));
    let heard = Arc::new(Mutex::new(Vec::<String>::new()));
    let hear = heard.clone();
    let _off = disk.on_problem(move |problem| hear.lock().push(bk_care::disk::describe(problem)));
    for _ in 0..10 {
        disk.report(&full(), "/data/state/file.json", "state");
    }
    assert_eq!(heard.lock().len(), 1, "said once");
    assert!(heard.lock()[0].contains("disk is full"), "{:?}", heard.lock());
    assert!(disk.has_current());
    assert_eq!(disk.room_again(64 << 20), 0, "no room yet");
    assert!(disk.has_current());
    room.store(10 << 30, Ordering::SeqCst);
    assert_eq!(disk.room_again(64 << 20), 1, "room again");
    assert!(!disk.has_current(), "so work goes on and the watch ends");
    disk.report(&full(), "/data/state/file.json", "state");
    assert_eq!(heard.lock().len(), 2, "a new spell is said again");
}

// ── nothing runs while its feature is off ─────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn the_automatic_prune_has_a_timer_only_while_it_is_on() {
    let world = World::new();
    world.put(vec![run("new", "c1", 100 * DAY, "Done"), run("old", "c1", 1, "Done")]).await;
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let auto = AutoPrune::timed(&world.ws, &pruner, Duration::from_secs(10), Duration::from_secs(3600), Duration::from_secs(1));
    auto.refresh();
    assert!(!auto.has_timer(), "off by default");
    world.ws.write().settings_mut()["workspacePrune"] = json!({"auto": true, "keepDays": 30, "mode": "trim"});
    auto.refresh();
    assert!(auto.has_timer());
    world.ws.write().settings_mut()["workspacePrune"] = json!({"auto": false, "keepDays": 30, "mode": "trim"});
    auto.refresh();
    assert!(!auto.has_timer(), "off again, so no timer");
    auto.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_sentinel_reads_the_workspace_and_never_writes_it() {
    let world = World::new();
    let now = bk_base::now_ms();
    let failed = |id: &str| json!({"id": id, "chatId": "c", "time": now - 60_000, "finished": now - 1000, "status": "Failed", "ending": "failed", "detail": "the model stopped at /Users/me/secret", "steps": []});
    world.put(vec![failed("r1")]).await;
    let (dir, db) = (world.data(), world.data().join("workspace.db"));
    let before = std::fs::read(&db).unwrap();
    let sentinel = Sentinel::new(&dir, Some(Vec::new()), Limits::default());
    let pass = tokio::task::spawn_blocking({
        let sentinel = sentinel.clone();
        move || sentinel.scan(now)
    })
    .await
    .unwrap()
    .unwrap();
    assert!(pass.alerts.iter().any(|alert| alert.text("detector") == Some("turnStop")), "{:?}", pass.alerts);
    let issues = std::fs::read_to_string(sentinel.issues_file()).unwrap();
    assert_eq!(issues.lines().count(), pass.alerts.len());
    assert!(!issues.contains("/Users/me"), "a path is redacted before it is written: {issues}");
    assert_eq!(std::fs::read(&db).unwrap(), before, "workspace.db is read only");
    let again = tokio::task::spawn_blocking({
        let sentinel = sentinel.clone();
        move || sentinel.scan(now + 1000)
    })
    .await
    .unwrap()
    .unwrap();
    assert!(again.skipped || again.alerts.is_empty(), "nothing changed, so nothing is said twice");
}

// ── the calls ─────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_calls_of_the_care_are_registered_and_answer() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let web = Wire::new(Some(202));
    let telemetry = telemetry_with(dir.path(), web.clone(), &[], None);
    let feedback = Arc::new(Feedback::new(None, web, Arc::new(Strip), &telemetry, Arc::new(Headless::default()), Arc::new(MapEnv(BTreeMap::new()))));
    let mut registry = Registry::default();
    let care = feature::install(
        &world.ws,
        &mut registry,
        Parts {
            updates: None,
            telemetry: telemetry.clone(),
            feedback,
            keeps: Arc::new(NoKeeps),
            sentinel: None,
            disk: Arc::new(DiskHealth::new(Arc::new(bk_base::now_ms), Arc::new(|_| None))),
            power: None,
            notice: None,
            automation: Some(Arc::new(|| json!({"routines": 2}))),
            trial: false,
            schedule: Schedule::default(),
            log: Arc::new(|_| {}),
        },
    );
    for method in [
        "appUpdateStatus",
        "checkAppUpdate",
        "installAppUpdate",
        "setAppUpdateAuto",
        "openAppRelease",
        "appInfo",
        "telemetryStatus",
        "setTelemetry",
        "sendFeedback",
        "workspaceStats",
        "workspacePrune",
    ] {
        assert!(registry.has(method), "{method}");
    }
    let call = |method: &str, args: Vec<Value>| Call {
        ws: world.ws.clone(),
        method: method.into(),
        args: Args(args),
        caller: Caller::local(),
        cancel: CancellationToken::new(),
    };
    let said = |method: &'static str, args: Vec<Value>| {
        let (registry, call) = (&registry, call(method, args));
        async move { registry.dispatch(call).expect("answered").await }
    };
    assert_eq!(said("telemetryStatus", vec![]).await.unwrap().at("enabled"), &json!(true));
    assert_eq!(said("setTelemetry", vec![json!(false)]).await.unwrap().at("enabled"), &json!(false));
    assert!(said("appUpdateStatus", vec![]).await.is_err(), "a copy with no update service says so");
    let stats = said("workspaceStats", vec![]).await.unwrap();
    assert_eq!(stats.at("automation"), &json!({"routines": 2}));
    let pruned = said("workspacePrune", vec![json!({"dryRun": true})]).await.unwrap();
    assert_eq!(pruned.at("dryRun"), &json!(true));
    assert_eq!(said("sendFeedback", vec![good()]).await.unwrap_err().message(), "Feedback isn't available on this computer.");
    // The dispatcher tells the feature which call was used; the feature counts it for telemetry.
    telemetry.set_enabled(true, "here");
    care.used("sendFeedback");
    assert_eq!(telemetry.waiting().0, 1);
    care.used("workspaceStats");
    assert_eq!(telemetry.waiting().0, 1, "only the calls that name a feature count");
}

#[tokio::test(flavor = "current_thread")]
async fn a_runtime_that_does_not_get_its_turn_is_logged_and_the_heartbeat_ends_with_its_last_listener() {
    use bk_care::{
        beat::Beat,
        stall::{Context, start_stall_watch},
    };
    let beat = Beat::new();
    assert!(!beat.is_beating(), "nobody listens, so nothing beats");
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let log = lines.clone();
    let watch = start_stall_watch(&beat, 200.0, Arc::new(Context::default), Arc::new(move |line| log.lock().push(line.to_owned())));
    assert!(beat.is_beating());
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(lines.lock().is_empty(), "a free runtime says nothing: {:?}", lines.lock());
    // The only worker is held for half a second: the beat's task gets no turn.
    std::thread::sleep(Duration::from_millis(500));
    tokio::time::sleep(Duration::from_millis(150)).await;
    let said = lines.lock().clone();
    assert!(said.iter().any(|line| line.starts_with("[stall] event loop blocked ") && line.contains("turns: none; locks: none")), "{said:?}");
    drop(watch);
    assert!(!beat.is_beating(), "the last listener is gone");
}
