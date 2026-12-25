//! The Proton Pass connection, as `desktop/test/proton-pass.test.mjs` tests it. The `pass-cli` tool is
//! a small script (`tests/fake-pass-cli.js`, run with Node) that keeps a record of how it was called
//! and answers with the shapes of the public documentation; no Proton account is asked. Windows runs
//! only programs, so there `examples/fake_pass_cli.rs` stands in front of the script. Skipped with a
//! note when Node isn't installed.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    proton::{
        install::{Download, Fetch},
        setup::{ProtonSetup, Timer},
    },
};

const TOKEN: &str = "pst_test2Y3z::testSecretSentinel";
const PASSWORD: &str = "secret-fixture-password";
const URL: &str = "https://account.proton.me/pass/cli?challenge=example";
const START: i64 = 1_795_000_000_000;

struct NoFetch;

impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

fn node() -> Option<PathBuf> {
    let name = format!("node{}", std::env::consts::EXE_SUFFIX);
    let on_path = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|folder| folder.join(&name)).collect::<Vec<_>>();
    std::iter::once(PathBuf::from("/opt/homebrew/opt/node@24/bin/node"))
        .chain(on_path)
        .find(|node| Command::new(node).arg("--version").output().is_ok_and(|out| out.status.success()))
}

struct Fixture {
    dir: tempfile::TempDir,
    credentials: Arc<Credentials>,
    clock: Arc<AtomicI64>,
}

impl Fixture {
    fn setup(&self) -> &Arc<ProtonSetup> {
        self.credentials.proton()
    }

    fn calls(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("calls")).unwrap_or_default().lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
    }

    fn reopen(&self) -> Arc<Credentials> {
        open(self.dir.path(), &self.clock, None)
    }
}

fn open(dir: &Path, clock: &Arc<AtomicI64>, timer: Option<Timer>) -> Arc<Credentials> {
    let clock = clock.clone();
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap: None,
        search_path: Some(vec![dir.to_path_buf()]),
        platform: None,
        now: Some(Arc::new(move || clock.load(Ordering::SeqCst))),
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer,
        installer: None,
    })
}

#[cfg(unix)]
fn install_tool(dir: &Path, _node: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let tool = dir.join("pass-cli");
    std::fs::write(&tool, script).expect("writes the tool");
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).expect("makes it runnable");
}

/// The launcher, which Cargo puts in `examples` some folders above this test, and what it is to run.
#[cfg(windows)]
fn install_tool(dir: &Path, node: &Path, script: &str) {
    let here = std::env::current_exe().expect("the test's own path");
    let launcher = here.ancestors().map(|folder| folder.join("examples/fake_pass_cli.exe")).find(|path| path.exists());
    let launcher = launcher.expect("build the example first: cargo test -p bk-credentials builds it");
    let file = dir.join("fake-pass-cli.js");
    std::fs::write(&file, script).expect("writes the script");
    std::fs::write(dir.join("pass-cli.run"), format!("{}\n{}", node.display(), file.display())).expect("says what to run");
    std::fs::copy(launcher, dir.join("pass-cli.exe")).expect("copies the launcher");
}

/// A folder with a `pass-cli` that behaves as `mode` says. `None` when there is no Node.
fn fixture(mode: &str, timer: Option<Timer>) -> Option<Fixture> {
    let Some(node) = node() else {
        eprintln!("note: Node isn't installed, so the Proton Pass tool can't be played here; this test was skipped.");
        return None;
    };
    let dir = tempfile::tempdir().expect("a temporary folder");
    let quote = |text: &str| serde_json::to_string(text).expect("quotes");
    let script = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake-pass-cli.js"))
        .expect("reads the script")
        .replace("#!NODE", &format!("#!{}", node.display()))
        .replace("@DIR@", &quote(&dir.path().to_string_lossy()))
        .replace("@MODE@", &quote(mode))
        .replace("@CALLS@", &quote(&dir.path().join("calls").to_string_lossy()))
        .replace("@TOKEN@", &quote(TOKEN))
        .replace("@URL@", &quote(URL))
        .replace("@PASSWORD@", &quote(PASSWORD))
        .replace("@RETRY@", &quote(&dir.path().join("retry").to_string_lossy()));
    install_tool(dir.path(), &node, &script);
    let clock = Arc::new(AtomicI64::new(START));
    let credentials = open(dir.path(), &clock, timer);
    Some(Fixture { dir, credentials, clock })
}

async fn until(setup: &Arc<ProtonSetup>, session: &str, predicate: impl Fn(&Value) -> bool) -> Value {
    // On Windows each call of the tool starts two programs, and a sign-in starts PowerShell too.
    for _ in 0..if cfg!(windows) { 6000 } else { 500 } {
        let view = setup.read(&json!({ "session": session })).expect("reads");
        if predicate(&view) {
            return view;
        }
        assert!(!view.yes("done"), "Setup finished before the expected event: {}", view.text("error").unwrap_or_default());
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("Proton setup did not reach the expected state");
}

fn has_event(view: &Value, kind: &str) -> bool {
    view.at("events").as_array().is_some_and(|events| events.iter().any(|event| event.text("type") == Some(kind)))
}

fn count_events(view: &Value, kind: &str) -> usize {
    view.at("events").as_array().map_or(0, |events| events.iter().filter(|event| event.text("type") == Some(kind)).count())
}

fn session_of(started: &Value) -> String {
    started.text("session").expect("a session").to_owned()
}

async fn connect(setup: &Arc<ProtonSetup>) -> (Value, Value) {
    let session = session_of(&setup.start(&json!({})).expect("starts"));
    let view = until(setup, &session, |next| has_event(next, "choose-vaults")).await;
    setup.input(&json!({ "session": session, "vaultIds": ["shared"] })).expect("answers");
    let done = until(setup, &session, |next| next.yes("done")).await;
    assert!(done.at("error").is_null(), "{}", done.at("error"));
    assert_eq!(done.at("result").text("state"), Some("ready"));
    (view, done)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn existing_references_migrate_by_share_id_and_unshared_ids_and_flags_never_reach_the_agent() {
    let Some(f) = fixture("retry", None) else { return };
    let credentials = &f.credentials;
    let link = |vault: &'static str, name: &'static str| {
        let credentials = credentials.clone();
        async move {
            credentials.link(&json!({ "manager": "protonpass", "vaultId": vault, "itemId": "item", "fieldId": "password", "name": name })).await.expect("links")
        }
    };
    let shared = link("shared", "Shared").await;
    let other = link("private", "Private").await;
    assert_eq!(credentials.read(&other).await.expect("reads").expose(), "linked-value");
    let (view, done) = connect(f.setup()).await;
    let choose = view.at("events").as_array().expect("events").iter().find(|event| event.text("type") == Some("choose-vaults")).expect("an event").clone();
    assert_eq!(
        choose.at("vaults").as_array().expect("vaults").iter().map(|vault| vault.at("suggested").clone()).collect::<Vec<_>>(),
        [json!(true), json!(true)]
    );
    assert_eq!(done.at("result").at("sharedVaults"), &json!(["Shared"]));
    assert_eq!(credentials.read(&shared).await.expect("reads").expose(), "linked-value");
    let checked = credentials.check(&other).await;
    assert!(checked.text("message").is_some_and(|message| message.to_lowercase().contains("not shared with botkins")), "{checked}");
    assert!(credentials.items("protonpass", &json!("-flag"), &json!("")).await.expect_err("refused").message().contains("isn't valid"));
    assert_eq!(credentials.vaults("protonpass").await.expect("lists"), [json!({ "id": "shared", "name": "Shared" })]);
    let listed = credentials.items("protonpass", &json!("shared"), &json!("")).await.expect("lists");
    assert_eq!(listed[0].at("id"), "item");
    assert_eq!(listed[0].at("subtitle"), "member@example.com");
    let totp =
        credentials.link(&json!({ "manager": "protonpass", "vaultId": "shared", "itemId": "item", "fieldId": "totp", "name": "Code" })).await.expect("links");
    assert_eq!(credentials.read(&totp).await.expect("reads").expose(), "123456");
    let log = f.calls();
    let grant = log.iter().find(|call| call.at("argv")[1] == "access").expect("an access call");
    assert_eq!(grant.at("argv").as_array().expect("argv")[4..], [json!("--share-id"), json!("shared"), json!("--role"), json!("viewer")]);
    assert_eq!(log.iter().filter(|call| call.at("argv")[0] == "login" && call.text("kind") == Some("agent")).count(), 2);
    assert!(log.iter().filter(|call| call.at("argv")[0] == "item" && call.text("kind") != Some("legacy")).all(|call| call.text("reason").is_some()));
    assert!(log.iter().any(|call| call.at("argv").as_array().is_some_and(|argv| argv.contains(&json!("--force")))));
    let everything = serde_json::to_string(&json!({ "log": log, "view": view, "done": done })).expect("serializes");
    assert!(!everything.contains(TOKEN));
    assert!(!std::fs::read_to_string(f.dir.path().join("credentials.json")).expect("reads").contains(TOKEN));
    let reopened = f.reopen();
    assert_eq!(reopened.read(&shared).await.expect("reads").expose(), "linked-value");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_newly_created_vault_and_an_existing_vault_map_to_their_own_agent_shares_in_any_order() {
    let Some(f) = fixture("dedicated", None) else { return };
    let session = session_of(&f.setup().start(&json!({})).expect("starts"));
    until(f.setup(), &session, |view| has_event(view, "choose-vaults")).await;
    f.setup().input(&json!({ "session": session, "vaultIds": ["shared"], "createDedicated": true })).expect("answers");
    let done = until(f.setup(), &session, |view| view.yes("done")).await;
    assert_eq!(done.at("result").text("state"), Some("ready"), "{}", done.at("error"));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(f.dir.path().join("credentials.json")).expect("reads")).expect("JSON");
    assert_eq!(
        saved.at("proton").at("vaults"),
        &json!([{ "id": "shared", "name": "Shared", "agentShareId": "agent-share" }, { "id": "dedicated", "name": "Botkins", "agentShareId": "agent-dedicated" }])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_rejects_and_revokes_the_agent_when_its_vault_access_is_wrong_extra_or_missing() {
    for mode in ["wrong", "extra", "missing"] {
        let Some(f) = fixture(mode, None) else { return };
        let session = session_of(&f.setup().start(&json!({})).expect("starts"));
        until(f.setup(), &session, |view| has_event(view, "choose-vaults")).await;
        f.setup().input(&json!({ "session": session, "vaultIds": ["shared"] })).expect("answers");
        let done = until(f.setup(), &session, |view| view.yes("done")).await;
        assert!(done.text("error").is_some_and(|error| error.contains("exactly the selected vaults")), "{mode}: {}", done.at("error"));
        let saved = std::fs::read_to_string(f.dir.path().join("credentials.json")).unwrap_or_default();
        assert!(!saved.contains("\"proton\""), "{mode}: no connection was kept");
        assert!(f.calls().iter().any(|call| call.at("argv")[0] == "agent" && call.at("argv")[1] == "delete"), "{mode}: the agent was deleted");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_session_is_refreshed_after_two_hours_and_expiry_never_falls_back_to_the_owners_session() {
    let Some(f) = fixture("", None) else { return };
    f.clock.store(1_795_000_000_000, Ordering::SeqCst);
    assert_eq!(f.setup().status(false).await.text("state"), Some("signed-out"));
    connect(f.setup()).await;
    f.clock.fetch_add(2 * 3_600_000, Ordering::SeqCst);
    f.credentials.item("protonpass", &json!("shared"), &json!("item")).await.expect("reads");
    assert_eq!(f.calls().iter().filter(|call| call.at("argv")[0] == "login" && call.text("kind") == Some("agent")).count(), 2);
    f.clock.fetch_add(351 * 86_400_000, Ordering::SeqCst);
    assert_eq!(f.setup().status(false).await.text("state"), Some("expiring"));
    f.clock.fetch_add(16 * 86_400_000, Ordering::SeqCst);
    assert_eq!(f.setup().status(false).await.text("state"), Some("expired"));
    let error = f.credentials.item("protonpass", &json!("shared"), &json!("item")).await.expect_err("expired");
    assert!(error.message().to_lowercase().contains("expired"), "{}", error.message());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_extra_password_only_goes_through_the_fifo_and_three_wrong_answers_are_rejected() {
    let Some(f) = fixture("password", None) else { return };
    let setup = f.setup();
    let session = session_of(&setup.start(&json!({})).expect("starts"));
    for attempt in 1..=3 {
        until(setup, &session, |view| count_events(view, "extra-password") == attempt).await;
        setup.input(&json!({ "session": session, "extraPassword": format!("{PASSWORD}-wrong") })).expect("answers");
    }
    let done = until(setup, &session, |view| view.yes("done")).await;
    assert!(done.text("error").is_some_and(|error| error.to_lowercase().contains("extra password")), "{}", done.at("error"));
    let everything = serde_json::to_string(&json!({ "done": done, "calls": f.calls() })).expect("serializes");
    assert!(!everything.contains(PASSWORD));
    let right = session_of(&setup.start(&json!({})).expect("starts"));
    until(setup, &right, |view| has_event(view, "extra-password")).await;
    setup.input(&json!({ "session": right, "extraPassword": PASSWORD })).expect("answers");
    until(setup, &right, |view| has_event(view, "choose-vaults")).await;
    setup.cancel(&json!({ "session": right })).await.expect("cancels");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_kills_login_removes_its_directory_and_attempts_both_forms_of_logout() {
    let Some(f) = fixture("hang", None) else { return };
    let session = session_of(&f.setup().start(&json!({})).expect("starts"));
    until(f.setup(), &session, |view| has_event(view, "open")).await;
    f.setup().cancel(&json!({ "session": session })).await.expect("cancels");
    assert!(f.setup().read(&json!({ "session": session })).expect("reads").yes("done"));
    assert!(f.calls().iter().any(|call| call.at("argv")[0] == "logout" && call.at("argv").as_array().is_some_and(|argv| argv.contains(&json!("--force")))));
    let left: Vec<String> = std::fs::read_dir(f.dir.path().join("proton-pass"))
        .map(|dir| dir.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    assert!(!left.iter().any(|name| name.starts_with(".login-")), "{left:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_gives_back_when_the_setup_is_over_already() {
    let Some(f) = fixture("", None) else { return };
    let session = session_of(&f.setup().start(&json!({})).expect("starts"));
    until(f.setup(), &session, |view| has_event(view, "choose-vaults")).await;
    f.setup().input(&json!({ "session": session, "vaultIds": ["shared"] })).expect("answers");
    until(f.setup(), &session, |view| view.yes("done")).await;
    // Nobody listened when it ended, and what it said then still counts.
    for _ in 0..2 {
        let input = json!({ "session": session });
        let canceled = tokio::time::timeout(Duration::from_secs(5), f.setup().cancel(&input)).await;
        canceled.expect("cancel waits for a setup that is over").expect("cancels");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_setup_that_panics_is_over_and_leaves_room_for_the_next() {
    let timer: Timer = Arc::new(|_, _| panic!("a setup that panics"));
    let Some(f) = fixture("", Some(timer)) else { return };
    let session = session_of(&f.setup().start(&json!({})).expect("starts"));
    let done = until(f.setup(), &session, |view| view.yes("done")).await;
    assert_eq!(done.text("error"), Some("Something went wrong with Proton Pass. Try again."));
    let input = json!({ "session": session });
    let canceled = tokio::time::timeout(Duration::from_secs(5), f.setup().cancel(&input)).await;
    canceled.expect("cancel waits for a setup that is gone").expect("cancels");
    f.setup().start(&json!({})).expect("the next one starts");
}

/// The delay a test timer was asked for, and the callback it was to run.
type Deadline = (Duration, Box<dyn FnOnce() + Send>);

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_login_deadline_is_eleven_minutes_and_uses_the_same_cleanup_as_cancel() {
    let deadline: Arc<Mutex<Option<Deadline>>> = Arc::default();
    let seen = deadline.clone();
    let timer: Timer = Arc::new(move |delay, callback| {
        *seen.lock().expect("lock") = Some((delay, callback));
        Box::new(|| {})
    });
    let Some(f) = fixture("hang", Some(timer)) else { return };
    let session = session_of(&f.setup().start(&json!({})).expect("starts"));
    until(f.setup(), &session, |view| has_event(view, "open")).await;
    let (delay, callback) = deadline.lock().expect("lock").take().expect("a deadline was set");
    assert_eq!(delay, Duration::from_secs(11 * 60));
    callback();
    let done = until(f.setup(), &session, |view| view.yes("done")).await;
    assert!(done.text("error").is_some_and(|error| error.to_lowercase().contains("timed out")), "{}", done.at("error"));
    assert!(f.calls().iter().any(|call| call.at("argv").as_array().is_some_and(|argv| argv.contains(&json!("--force")))));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_errors_are_classified_without_exposing_output() {
    for mode in ["plan", "offline"] {
        let Some(f) = fixture(mode, None) else { return };
        let session = session_of(&f.setup().start(&json!({})).expect("starts"));
        let done = until(f.setup(), &session, |view| view.yes("done")).await;
        assert_eq!(done.text("code"), Some(mode));
        assert_eq!(f.setup().status(false).await.text("code"), Some(mode));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disconnect_waits_for_a_new_proton_login_deletes_the_agent_and_never_restores_full_account_access() {
    let Some(f) = fixture("", None) else { return };
    connect(f.setup()).await;
    let started = f.setup().disconnect().await.expect("disconnects");
    assert_eq!(started.text("state"), Some("signing-in"));
    let done = until(f.setup(), &session_of(&started), |view| view.yes("done")).await;
    assert_eq!(done.at("result").text("state"), Some("signed-out"));
    assert!(f.calls().iter().any(|call| call.at("argv")[0] == "agent" && call.at("argv")[1] == "delete"));
    let error = f.setup().run(&|_| vec!["vault".into(), "list".into()], None).await.expect_err("signed out");
    assert!(error.message().to_lowercase().contains("sign in"), "{}", error.message());
}
