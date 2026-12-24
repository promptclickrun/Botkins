//! Reach, the watchdog, the sign-in sessions, the update service's glue, the desktop's setup and
//! what `serve` does around the workspace. Nothing here starts a service manager or uses the network.
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use std::{
    collections::BTreeMap,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Result, Value, json};
use bk_service::{
    desktop::{self, Service},
    install::{BoxFuture, Unsafe},
    manager::{Found, Scope},
    reach,
    serve::{self, LinkControl, LinkFailure, LinkLine, Settings, Stopper, Stopping, UpdatesControl},
    signin::{self, OpenOptions, SignInOptions, SignIns, Times, Tool, ToolOptions, ToolOutcome, ToolRun, ToolSignIn},
    tools::{Output, Runner},
    units::Kind,
    updates::{GiveUp, Launch, Setup, TerminalUpdates, UpdateHost},
    watchdog::{self, Watchdog},
};

fn base() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("a folder");
    let path = std::fs::canonicalize(dir.path()).expect("a path");
    (dir, path)
}

fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect()
}

// ── reach ────────────────────────────────────────────────────────────────────────────────────────

#[test]
fn the_launcher_is_made_once_and_put_first_on_the_path() {
    let (_dir, root) = base();
    let mut shell = env(&[("PATH", "/usr/bin:/bin")]);
    let command = vec!["/opt/my botkins/current/bin/botkins".to_owned()];
    let made = reach::prepare_reach(&root, "/run/botkins.sock", &mut shell, &command, false).expect("made");
    assert_eq!(made.bin, root.join("run/bin"));
    assert_eq!(
        std::fs::read_to_string(&made.command).expect("a launcher"),
        "#!/bin/sh\n# Made by Botkins each time it starts. It runs this installation's own command line.\nBOTKINS_BOT_SHELL=1 exec '/opt/my botkins/current/bin/botkins' \"$@\"\n"
    );
    assert_eq!(made.command.metadata().expect("a file").permissions().mode() & 0o777, 0o755);
    assert_eq!(made.bin.metadata().expect("a folder").permissions().mode() & 0o777, 0o700);
    assert_eq!(shell["BOTKINS_SOCKET"], "/run/botkins.sock");
    assert_eq!(shell["PATH"], format!("{}:/usr/bin:/bin", made.bin.display()));
    assert!(reach::reachable(&shell));
    // Again: the PATH has it once, and a launcher that is right is not written again.
    let inode = std::os::unix::fs::MetadataExt::ino(&made.command.metadata().expect("a file"));
    reach::prepare_reach(&root, "/run/botkins.sock", &mut shell, &command, false).expect("made");
    assert_eq!(shell["PATH"], format!("{}:/usr/bin:/bin", made.bin.display()));
    assert_eq!(std::os::unix::fs::MetadataExt::ino(&made.command.metadata().expect("a file")), inode);
    // A folder with open permissions is closed, and a launcher that was changed is made right again.
    made.bin.metadata().expect("a folder");
    std::fs::set_permissions(&made.bin, std::fs::Permissions::from_mode(0o777)).expect("a mode");
    std::fs::write(&made.command, "evil").expect("changed");
    reach::prepare_reach(&root, "/run/botkins.sock", &mut shell, &command, true).expect("made");
    assert_eq!(made.bin.metadata().expect("a folder").permissions().mode() & 0o777, 0o700);
    assert!(std::fs::read_to_string(&made.command).expect("a launcher").contains("BOTKINS_BOT_SHELL=1 BOTKINS_LAUNCHED_BY=app exec"));
    // A PATH that is missing gets the shell's usual one after the launcher's folder.
    let mut bare = BTreeMap::new();
    reach::prepare_reach(&root, "/s", &mut bare, &command, false).expect("made");
    assert_eq!(bare["PATH"], format!("{}:{}", made.bin.display(), reach::DEFAULT_PATH));
    assert!(reach::prepare_reach(Path::new(""), "/s", &mut bare, &command, false).is_err());
}

fn script(root: &Path, body: &str) -> BTreeMap<String, String> {
    let bin = root.join("run/bin");
    std::fs::create_dir_all(&bin).expect("a folder");
    std::fs::write(bin.join("botkins"), format!("#!/bin/sh\n{body}\n")).expect("a script");
    std::fs::set_permissions(bin.join("botkins"), std::fs::Permissions::from_mode(0o755)).expect("a mode");
    env(&[("PATH", &format!("{}:/usr/bin:/bin", bin.display())), ("BOTKINS_SOCKET", "/run/x.sock")])
}

#[tokio::test]
async fn a_bots_shell_is_checked_the_way_a_bots_shell_runs_it() {
    let (_dir, root) = base();
    let me = std::process::id();
    let ok = reach::check_reach(&script(&root, &format!("echo '{{\"pid\":{me}}}'")), me, Duration::from_secs(20)).await;
    assert!(ok.ok && ok.pid == Some(me) && ok.launcher.as_deref().is_some_and(|launcher| launcher.ends_with("run/bin/botkins")), "{ok:?}");
    let other = reach::check_reach(&script(&root, "echo '{\"pid\":1}'"), me, Duration::from_secs(20)).await;
    assert_eq!(
        other.problem.as_deref().map(|text| text.split("`, but ").nth(1).unwrap_or("")),
        Some(format!("it reaches another Botkins (process 1, socket /run/x.sock), not this one (process {me}).").as_str())
    );
    let nothing = reach::check_reach(&script(&root, "echo '{}'"), me, Duration::from_secs(20)).await;
    assert!(nothing.problem.as_deref().is_some_and(|text| text.contains("(process undefined, socket")), "{nothing:?}");
    let failing = reach::check_reach(&script(&root, "echo 'cannot reach it' >&2; exit 3"), me, Duration::from_secs(20)).await;
    assert!(failing.problem.as_deref().is_some_and(|text| text.ends_with("`botkins status` fails there: cannot reach it.")), "{failing:?}");
    let words = reach::check_reach(&script(&root, "echo 'not json'"), me, Duration::from_secs(20)).await;
    assert!(words.problem.as_deref().is_some_and(|text| text.ends_with("`botkins status --json` does not answer with JSON.")), "{words:?}");
    let nowhere = reach::check_reach(&env(&[("PATH", "/usr/bin:/bin"), ("BOTKINS_SOCKET", "/s")]), me, Duration::from_secs(20)).await;
    assert_eq!(nowhere.problem.as_deref(), Some("A bot's shell finds no `botkins` command on its PATH."));
    let unset = reach::check_reach(&env(&[("PATH", "/usr/bin")]), me, Duration::from_secs(20)).await;
    assert_eq!(
        unset.problem.as_deref(),
        Some("BOTKINS_SOCKET is not set in this service's environment, so the `botkins` command in a bot's shell does not know where this service is.")
    );
}

// ── the watchdog ─────────────────────────────────────────────────────────────────────────────────

fn quick(probe: Arc<dyn Fn() -> bool + Send + Sync>, killed: Arc<AtomicBool>, said: Arc<Mutex<Vec<String>>>) -> watchdog::Setup {
    watchdog::Setup {
        probe,
        kill: Arc::new(move || killed.store(true, Ordering::SeqCst)),
        warn: Arc::new(move |text| said.lock().expect("lock").push(text.to_owned())),
        beat: Duration::from_millis(5),
        check: Duration::from_millis(20),
        limit: 4,
    }
}

#[test]
fn the_watchdog_says_the_host_is_alive_only_while_the_host_answers() {
    // A host that answers: no kill, and the count goes up.
    let killed = Arc::new(AtomicBool::new(false));
    let mut watching = Watchdog::start(quick(Arc::new(|| true), killed.clone(), Arc::default()));
    let patience = std::time::Instant::now() + Duration::from_secs(20);
    while watching.beats() <= 10 && std::time::Instant::now() < patience {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(watching.beats() > 10, "{}", watching.beats());
    assert!(!killed.load(Ordering::SeqCst), "an answering host is left alone");
    watching.stop();
    assert_eq!(watching.beats(), -1);
    // A host that answers and then stops answering (the probe waits for ever): killed after the limit, with a word first.
    let (answering, killed, said) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(Vec::new())));
    let probe: Arc<dyn Fn() -> bool + Send + Sync> = {
        let answering = answering.clone();
        Arc::new(move || {
            while !answering.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_secs(60));
            }
            true
        })
    };
    let mut watching = Watchdog::start(quick(probe, killed.clone(), said.clone()));
    std::thread::sleep(Duration::from_millis(150));
    assert!(!killed.load(Ordering::SeqCst));
    answering.store(false, Ordering::SeqCst);
    let hung = Instant::now();
    while !killed.load(Ordering::SeqCst) && hung.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(killed.load(Ordering::SeqCst), "a host that doesn't answer is killed");
    assert!(hung.elapsed() >= Duration::from_millis(40), "not before the limit of checks: {:?}", hung.elapsed());
    assert_eq!(said.lock().expect("lock").as_slice(), ["[watchdog] The host has not answered for 0s; restarting via systemd.\n"]);
    watching.stop();
    // A host that answers "no" is as dead as one that doesn't answer.
    let killed = Arc::new(AtomicBool::new(false));
    let mut watching = Watchdog::start(quick(Arc::new(|| false), killed.clone(), Arc::default()));
    let hung = Instant::now();
    while !killed.load(Ordering::SeqCst) && hung.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(killed.load(Ordering::SeqCst));
    watching.stop();
    // Stopped first: nothing is killed afterwards.
    let killed = Arc::new(AtomicBool::new(false));
    let mut watching = Watchdog::start(quick(Arc::new(|| false), killed.clone(), Arc::default()));
    watching.stop();
    std::thread::sleep(Duration::from_millis(200));
    assert!(!killed.load(Ordering::SeqCst));
}

#[test]
fn a_watchdog_that_cannot_ask_kills_nobody() {
    let (killed, said) = (Arc::new(AtomicBool::new(false)), Arc::default());
    let watching = Watchdog::start(quick(Arc::new(|| panic!("(on purpose) no way to ask")), killed.clone(), Arc::clone(&said)));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(watching.beats(), -1);
    assert!(!killed.load(Ordering::SeqCst) && said.lock().expect("lock").is_empty());
}

#[test]
fn only_the_packaged_service_is_ever_watched() {
    let cgroup = "0::/system.slice/botkins.service\n";
    let invoked = env(&[("INVOCATION_ID", "abc")]);
    assert!(watchdog::managed_service("linux", &invoked, Some(cgroup)));
    assert!(!watchdog::managed_service("darwin", &invoked, Some(cgroup)), "not on a Mac");
    assert!(!watchdog::managed_service("linux", &BTreeMap::new(), Some(cgroup)), "not started by systemd");
    assert!(!watchdog::managed_service("linux", &env(&[("INVOCATION_ID", "")]), Some(cgroup)));
    assert!(!watchdog::managed_service("linux", &invoked, Some("0::/user.slice/user-1000.slice/session-1.scope\n")), "not a foreground command");
    assert!(!watchdog::managed_service("linux", &invoked, Some("0::/system.slice/botkins.service.d/x\n")));
    assert!(!watchdog::managed_service("linux", &invoked, None));
    assert!(watchdog::managed_service("linux", &invoked, Some("1:name=systemd:/a\n0::/system.slice/botkins.service\n")));
    assert!(!serve::watchdog_wanted(true, &env(&[("INVOCATION_ID", "x")])), "never for a trial run");
    assert!(
        serve::stall_stacks(true, &BTreeMap::new())
            && !serve::stall_stacks(true, &env(&[("BOTKINS_STALL_STACKS", "0")]))
            && !serve::stall_stacks(false, &BTreeMap::new())
    );
}

// ── sign-in sessions ─────────────────────────────────────────────────────────────────────────────

/// A tool's own sign-in, as the web tools have it: a page to open, an address to be given back.
#[derive(Default)]
struct WebState {
    answered: Mutex<Option<String>>,
    cancelled: AtomicBool,
    finish: tokio::sync::Notify,
    followed: AtomicUsize,
}

#[derive(Clone, Default)]
struct Web(Arc<WebState>);

impl std::ops::Deref for Web {
    type Target = WebState;
    fn deref(&self) -> &WebState {
        &self.0
    }
}

impl ToolSignIn for Web {
    fn sign_in(&self, options: SignInOptions) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            (options.open)(
                "https://auth.example.com:8443/authorize?state=abc".into(),
                OpenOptions { redirect: Some("http://127.0.0.1:5555/callback".into()), code: None },
            )
            .await;
            loop {
                if self.cancelled.load(Ordering::SeqCst) {
                    return Err(Error::new("The sign-in was ended."));
                }
                if self.answered.lock().expect("lock").is_some() {
                    (options.finished)(ToolOutcome { again: false, account: Some("person@example.com\u{202e}".into()) });
                    return Ok(());
                }
                if (options.followed)() {
                    self.followed.fetch_add(1, Ordering::SeqCst);
                }
                tokio::select! { () = self.finish.notified() => {}, () = tokio::time::sleep(Duration::from_millis(5)) => {} }
            }
        })
    }
    fn answer(&self, address: &str) -> Result<()> {
        if self.answered.lock().expect("lock").is_some() {
            return Err(Error::coded("ANSWERED", "This sign-in has its answer already."));
        }
        if !address.starts_with("http://127.0.0.1:5555/callback?") || !address.contains("state=abc") {
            return Err(Error::new("That is not the address this sign-in sent the browser to.\u{202e}".to_string()));
        }
        *self.answered.lock().expect("lock") = Some(address.to_owned());
        self.finish.notify_one();
        Ok(())
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.finish.notify_one();
    }
}

fn fast() -> Times {
    Times {
        session: Duration::from_secs(60),
        keep: Duration::from_secs(60),
        answer_wait: Duration::from_secs(3),
        cancel_wait: Duration::from_millis(500),
        watch: Duration::from_millis(20),
    }
}

fn tool() -> Tool {
    Tool { id: "files".into(), name: "Files".into() }
}

async fn events(signins: &SignIns, id: &str, after: u64) -> Value {
    signins.read(id, after, 2000).await.expect("a read")
}

#[tokio::test]
async fn a_tool_signs_in_in_two_steps_with_no_terminal() {
    let signins = SignIns::new(fast());
    let web = Web::default();
    let done = Arc::new(Mutex::new(Vec::new()));
    let remember = done.clone();
    let options = ToolOptions { hold: true, done: Some(Arc::new(move |result| remember.lock().expect("lock").push(result.clone()))), ..ToolOptions::default() };
    let started = signins.start_tool(&tool(), Arc::new(web.clone()), options.clone()).await.expect("started");
    assert_eq!(started["minutes"], 10);
    let id = started["session"].as_str().expect("an id").to_owned();
    // The page to open, its host, where the browser ends up, and the one question: the address, asked for as a secret.
    let seen = events(&signins, &id, 0).await;
    let first = &seen["events"][0];
    assert_eq!(
        (first["type"].as_str(), first["host"].as_str(), first["back"].as_str()),
        (Some("open"), Some("auth.example.com:8443"), Some("http://127.0.0.1:5555/callback"))
    );
    let mut next = 0;
    let mut prompt = None;
    for _ in 0..20 {
        let now = events(&signins, &id, next).await;
        for event in now["events"].as_array().expect("events") {
            next = event["n"].as_u64().expect("a number");
            if event["type"] == "prompt" {
                prompt = Some(event.clone());
            }
        }
        if prompt.is_some() {
            break;
        }
    }
    let prompt = prompt.expect("a prompt");
    assert_eq!(prompt["secret"], true);
    assert!(
        prompt["text"]
            .as_str()
            .expect("text")
            .starts_with("When you have signed in, the browser goes to an address that starts with http://127.0.0.1:5555/callback.")
    );
    // A second `--start` gets the same sign-in, and the plain form is refused while it waits.
    let again = signins.start_tool(&tool(), Arc::new(web.clone()), options).await.expect("again");
    assert_eq!((again["session"].as_str(), again["already"].as_bool()), (Some(id.as_str()), Some(true)));
    let held = signins.start_tool(&tool(), Arc::new(web.clone()), ToolOptions::default()).await.expect_err("held");
    assert_eq!(held.code(), Some("HELD"));
    assert!(held.message().starts_with("A sign-in for Files is open and waits for its address."));
    // An address that is turned away says why, never says the address, and leaves the sign-in open.
    let wrong = "http://127.0.0.1:5555/callback?code=SECRETCODE&state=other";
    let refused = signins.answer_tool("files", &json!(wrong)).await.expect_err("refused");
    assert_eq!(refused.code(), Some("BAD_ADDRESS"));
    assert!(!refused.message().contains("SECRETCODE") && refused.message().contains("\\u{202e}"), "{refused}");
    assert!(signins.tool_session("files").is_some());
    let long = signins.answer_tool("files", &json!("x".repeat(9000))).await.expect_err("too long");
    assert_eq!((long.code(), long.message()), (Some("BAD_ADDRESS"), "That is too long to be the address."));
    let not_text = signins.answer_tool("files", &json!(5)).await.expect_err("not text");
    assert_eq!(not_text.code(), Some("BAD_ADDRESS"));
    // The right one finishes it; what the server said of the account is shown as text and cut.
    let result = signins.answer_tool("files", &json!("http://127.0.0.1:5555/callback?code=GOOD&state=abc")).await.expect("signed in");
    assert_eq!(
        result,
        json!({"id": "files", "name": "Files", "signedIn": true, "again": false, "host": "auth.example.com:8443", "account": "person@example.com\\u{202e}"})
    );
    assert_eq!(done.lock().expect("lock").len(), 1, "told once");
    // Afterwards nothing waits for an address.
    let none = signins.answer_tool("files", &json!("http://127.0.0.1:5555/callback?state=abc")).await.expect_err("none");
    assert_eq!(none.code(), Some("NO_SIGN_IN"));
    assert!(none.message().starts_with("No sign-in of this tool waits for an address."));
    // And it ended with its result for whoever reads on.
    let end = events(&signins, &id, next).await;
    assert_eq!(end["done"], true);
    assert_eq!(end["result"]["signedIn"], true);
    assert_eq!(signins.cancel_tool("files").await, json!({"cancelled": false, "finished": true}));
    // A sign-in that does not hold: one more session for the same key can start again.
    assert_eq!(signins.cancel_tool("nothing").await, json!({"cancelled": false}));
}

#[tokio::test]
async fn a_tool_s_sign_in_can_be_ended_and_a_left_one_ends_itself() {
    let signins = SignIns::new(fast());
    let web = Web::default();
    let started = signins.start_tool(&tool(), Arc::new(web.clone()), ToolOptions { hold: true, ..ToolOptions::default() }).await.expect("started");
    let id = started["session"].as_str().expect("an id").to_owned();
    assert_eq!(signins.cancel_tool("files").await, json!({"cancelled": true}));
    assert!(web.cancelled.load(Ordering::SeqCst));
    let end = events(&signins, &id, 0).await;
    assert_eq!(end["done"], true);
    assert_eq!(end["error"], "The sign-in was ended.");
    // Followed, and nobody reads: ended after the time it is given.
    let web = Web::default();
    let started = signins.start_tool(&tool(), Arc::new(web.clone()), ToolOptions { abandoned_ms: 80, ..ToolOptions::default() }).await.expect("started");
    let id = started["session"].as_str().expect("an id").to_owned();
    let waited = Instant::now();
    while !web.cancelled.load(Ordering::SeqCst) && waited.elapsed() < Duration::from_secs(3) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(web.cancelled.load(Ordering::SeqCst), "a sign-in nobody follows is ended");
    let _ = id;
    // A sign-in that somebody follows is theirs: another start is refused.
    let signins = SignIns::new(fast());
    let web = Web::default();
    let started = signins.start_tool(&tool(), Arc::new(web.clone()), ToolOptions::default()).await.expect("started");
    let id = started["session"].as_str().expect("an id").to_owned();
    let _ = signins.read(&id, 0, 10).await;
    let busy = signins.start_tool(&tool(), Arc::new(Web::default()), ToolOptions::default()).await.expect_err("busy");
    assert!(busy.message().starts_with("A sign-in to Files is already in progress, and somebody follows it."), "{busy}");
    signins.close().await;
    assert!(web.cancelled.load(Ordering::SeqCst), "closing ends every sign-in");
    let over = signins.input("nothing", &json!("x")).expect_err("over");
    assert_eq!(over.message(), "That sign-in is over.");
}

#[tokio::test]
async fn a_tools_own_sign_in_is_followed_line_by_line_and_what_is_typed_goes_to_it() {
    let signins = SignIns::new(fast());
    let started = signins
        .follow(signin::Follow {
            key: "provider:test".into(),
            what: "sign-in",
            busy: "busy".into(),
            abandoned_ms: 60_000,
            held: false,
            run: Box::new(|session| {
                Box::pin(async move {
                    let args = vec!["-c".to_owned(), "printf 'Open https://login.example.com/device and type SECRET-CODE\\n'; printf 'Paste code > '; read a; printf 'got %s\\n' \"$a\"; exit 0".to_owned()];
                    let env = vec![("PATH".to_owned(), "/usr/bin:/bin".to_owned())];
                    signin::run_tool(&session, ToolRun { file: Path::new("/bin/sh"), args: &args, env: &env, failure: "The sign-in didn't finish. " }).await?;
                    Ok(json!({"ok": true}))
                })
            }),
            finish: Box::new(|value| Box::pin(async move { Ok(value) })),
        })
        .await
        .expect("started");
    let mut seen: Vec<Value> = Vec::new();
    let mut next = 0;
    let mut typed = false;
    for _ in 0..40 {
        let now = events(&signins, &started, next).await;
        for event in now["events"].as_array().expect("events") {
            next = event["n"].as_u64().expect("a number");
            seen.push(event.clone());
        }
        if !typed && seen.iter().any(|event| event["type"] == "prompt") && now["wantsInput"] == true {
            signins.input(&started, &json!("  my-typed-code  ")).expect("typed");
            typed = true;
        }
        if now["done"] == true {
            assert!(now.get("error").is_none(), "{now}");
            break;
        }
    }
    let kinds: Vec<String> = seen
        .iter()
        .map(|event| format!("{}:{}", event["type"].as_str().unwrap_or(""), event["url"].as_str().or(event["text"].as_str()).unwrap_or("")))
        .collect();
    assert!(kinds.contains(&"open:https://login.example.com/device".to_owned()), "{kinds:?}");
    assert!(kinds.contains(&"output:Open https://login.example.com/device and type SECRET-CODE".to_owned()), "{kinds:?}");
    assert!(kinds.iter().any(|kind| kind.starts_with("prompt:")), "a question that stands still is a prompt: {kinds:?}");
    assert!(kinds.contains(&"output:got my-typed-code".to_owned()), "what was typed was trimmed and went to the tool: {kinds:?}");
    assert!(typed);
    // A tool that fails says its last line, with no address in it.
    let failed = signins
        .follow(signin::Follow {
            key: "provider:fail".into(),
            what: "sign-in",
            busy: "busy".into(),
            abandoned_ms: 60_000,
            held: false,
            run: Box::new(|session| {
                Box::pin(async move {
                    let args = vec!["-c".to_owned(), "echo 'Could not sign in, see https://help.example.com/x'; exit 2".to_owned()];
                    signin::run_tool(&session, ToolRun { file: Path::new("/bin/sh"), args: &args, env: &[], failure: "The sign-in didn't finish. " }).await?;
                    Ok(Value::Null)
                })
            }),
            finish: Box::new(|value| Box::pin(async move { Ok(value) })),
        })
        .await
        .expect("started");
    let mut after = 0;
    let end = loop {
        let now = events(&signins, &failed, after).await;
        after = now["next"].as_u64().unwrap_or(0);
        if now["done"] == true {
            break now;
        }
    };
    assert_eq!(end["error"], "The sign-in didn't finish. Could not sign in, see ");
}

#[test]
fn what_a_sign_in_server_says_is_shown_as_text_and_cut() {
    assert_eq!(signin::plain("a\u{202e}b\u{0007}c\nd"), "a\\u{202e}b\\u{7}c\\u{a}d");
    assert_eq!(signin::plain(&"x".repeat(700)).len(), 600);
    // The sign-in engine has no log of its own to write to: nothing of a session can reach one.
    let source = include_str!("../src/signin.rs");
    for word in ["tracing", "println!", "eprintln!", "log::", "dbg!"] {
        assert!(!source.contains(word), "{word} in signin.rs");
    }
}

// ── the update service's glue ────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Notes {
    info: Mutex<Vec<String>>,
    errors: Mutex<Vec<String>>,
    gave_up: Mutex<Vec<GiveUp>>,
    latest: Mutex<Option<String>>,
    run_dir: PathBuf,
}

impl UpdateHost for Notes {
    fn version(&self) -> String {
        "1.0.0".into()
    }
    fn run_dir(&self) -> PathBuf {
        self.run_dir.clone()
    }
    fn root(&self) -> PathBuf {
        self.run_dir.parent().expect("a parent").to_path_buf()
    }
    fn log_info(&self, line: &str) {
        self.info.lock().expect("lock").push(line.to_owned());
    }
    fn log_error(&self, line: &str) {
        self.errors.lock().expect("lock").push(line.to_owned());
    }
    fn latest(&self) -> Option<String> {
        self.latest.lock().expect("lock").clone()
    }
    fn give_up(&self, how: GiveUp) {
        self.gave_up.lock().expect("lock").push(how);
    }
    fn changed(&self) {}
}

#[derive(Default)]
struct Launched(Mutex<Vec<Started>>);

/// One launch: the program, its arguments and its environment.
type Started = (String, Vec<String>, Vec<(String, String)>);

impl Launch for Launched {
    fn detached(&self, program: &str, args: &[String], env: &[(String, String)]) -> std::io::Result<()> {
        self.0.lock().expect("lock").push((program.to_owned(), args.to_vec(), env.to_vec()));
        Ok(())
    }
}

struct Glue {
    _dir: tempfile::TempDir,
    root: PathBuf,
    notes: Arc<Notes>,
    launched: Arc<Launched>,
    updates: Arc<TerminalUpdates>,
    last: Arc<Mutex<Option<Value>>>,
}

fn glue(scope: Option<Scope>, platform: &str) -> Glue {
    let (dir, root) = base();
    std::fs::create_dir_all(root.join("run")).expect("a folder");
    let notes = Arc::new(Notes { run_dir: root.join("run"), ..Notes::default() });
    let launched = Arc::new(Launched::default());
    let last: Arc<Mutex<Option<Value>>> = Arc::default();
    let reading = last.clone();
    let found = scope.map(|scope| Found { kind: if platform == "darwin" { Kind::Launchd } else { Kind::Systemd }, scope, file: "/etc/x".into() });
    let mut set = Setup::new(
        vec!["/opt/botkins/current/bin/botkins".into()],
        None,
        platform,
        "x64",
        env(&[("PATH", "/usr/bin")]),
        notes.clone(),
        Arc::new(move || found.clone()),
    );
    set.launch = launched.clone();
    set.last = Some(Arc::new(move || reading.lock().expect("lock").clone()));
    set.poll = Duration::from_millis(10);
    set.started = Duration::from_millis(150);
    set.heard = Duration::from_millis(400);
    Glue { _dir: dir, root, notes: notes.clone(), launched, updates: Arc::new(TerminalUpdates::new(set)), last }
}

async fn until(what: &str, mut test: impl FnMut() -> bool) {
    let waited = Instant::now();
    while !test() {
        assert!(waited.elapsed() < Duration::from_secs(5), "{what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn the_whole_computers_service_asks_with_a_request_file_nobody_can_redirect() {
    let glue = glue(Some(Scope::System), "linux");
    std::fs::write(glue.root.join("precious"), "keep").expect("a file");
    // A link left under the request's name is not written through.
    std::os::unix::fs::symlink(glue.root.join("precious"), glue.root.join("run").join("update-requested")).expect("a link");
    assert!(glue.updates.restart(false, false).is_err());
    assert_eq!(std::fs::read_to_string(glue.root.join("precious")).expect("text"), "keep");
    std::fs::remove_file(glue.root.join("run").join("update-requested")).expect("removed");
    glue.updates.restart(false, false).expect("asked");
    let request = glue.root.join("run").join("update-requested");
    assert_eq!(request.metadata().expect("a file").permissions().mode() & 0o777, 0o600);
    assert_eq!(request.metadata().expect("a file").len(), 0);
    assert!(glue.launched.0.lock().expect("lock").is_empty(), "nothing is started by the service itself");
    // The root job takes it away and says how it ended: the watch is satisfied.
    std::fs::remove_file(&request).expect("taken");
    *glue.last.lock().expect("lock") =
        Some(json!({"at": "2025-03-04T05:06:07.000Z", "from": "1.0.0", "to": "1.1.0", "ok": true, "message": "Service files could not be written."}));
    until("the watch hears how it ended", || glue.notes.info.lock().expect("lock").iter().any(|line| line == "Update: Service files could not be written."))
        .await;
    assert!(glue.notes.gave_up.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn a_request_nobody_takes_up_is_taken_back_and_said() {
    let glue = glue(Some(Scope::System), "linux");
    glue.updates.restart(false, false).expect("asked");
    until("it gives up", || !glue.notes.gave_up.lock().expect("lock").is_empty()).await;
    assert!(!glue.root.join("run/update-requested").exists(), "the request is taken back, so a watch that starts later doesn't install unasked");
    assert_eq!(
        glue.notes.gave_up.lock().expect("lock").as_slice(),
        [GiveUp::Said(
            "The update did not start: this computer's update job did not take the request. On the computer, `botkins doctor` and `botkins update` say why."
                .into()
        )]
    );
    assert_eq!(glue.notes.errors.lock().expect("lock").len(), 1);
}

#[tokio::test]
async fn a_failed_install_is_said_and_the_same_failure_for_the_same_release_is_not_said_twice_when_nobody_asked() {
    let glue = glue(Some(Scope::System), "linux");
    *glue.notes.latest.lock().expect("lock") = Some("1.1.0".into());
    for round in 0..3 {
        let before = glue.notes.gave_up.lock().expect("lock").len();
        glue.updates.restart(true, false).expect("asked");
        std::fs::remove_file(glue.root.join("run/update-requested")).expect("taken");
        *glue.last.lock().expect("lock") = Some(
            json!({"at": format!("2025-03-04T05:06:0{round}.000Z"), "from": "1.0.0", "to": "1.1.0", "ok": false, "message": "Botkins 1.1.0 couldn't be checked."}),
        );
        until("it hears", || glue.notes.gave_up.lock().expect("lock").len() > before).await;
    }
    let told = glue.notes.gave_up.lock().expect("lock").clone();
    assert_eq!(told, [GiveUp::Said("Botkins 1.1.0 couldn't be checked.".into()), GiveUp::Quiet, GiveUp::Quiet]);
    // One that was asked for is always answered.
    glue.updates.restart(false, false).expect("asked");
    std::fs::remove_file(glue.root.join("run/update-requested")).expect("taken");
    *glue.last.lock().expect("lock") =
        Some(json!({"at": "2025-03-04T05:06:09.000Z", "from": "1.0.0", "to": "1.1.0", "ok": false, "message": "Botkins 1.1.0 couldn't be checked."}));
    until("it hears", || glue.notes.gave_up.lock().expect("lock").len() > 3).await;
    assert_eq!(glue.notes.gave_up.lock().expect("lock")[3], GiveUp::Said("Botkins 1.1.0 couldn't be checked.".into()));
    // A record without a message says the general thing.
    glue.updates.restart(false, false).expect("asked");
    std::fs::remove_file(glue.root.join("run/update-requested")).expect("taken");
    *glue.last.lock().expect("lock") = Some(json!({"at": "2025-03-04T05:06:10.000Z", "from": "1.0.0", "to": "1.1.0", "ok": false}));
    until("it hears", || glue.notes.gave_up.lock().expect("lock").len() > 4).await;
    assert_eq!(glue.notes.gave_up.lock().expect("lock")[4], GiveUp::Said("The update could not be installed.".into()));
    glue.updates.stop();
}

#[tokio::test]
async fn an_install_that_never_says_how_it_ended_is_given_up_on() {
    let glue = glue(Some(Scope::System), "linux");
    glue.updates.restart(false, false).expect("asked");
    std::fs::remove_file(glue.root.join("run/update-requested")).expect("taken");
    until("it gives up", || !glue.notes.gave_up.lock().expect("lock").is_empty()).await;
    assert_eq!(
        glue.notes.gave_up.lock().expect("lock").as_slice(),
        [GiveUp::Said("The update started and did not say how it ended. On the computer, `botkins update` says where it stands.".into())]
    );
}

#[tokio::test]
async fn one_persons_service_starts_the_install_outside_its_own_group() {
    let glue = glue(Some(Scope::User), "linux");
    glue.updates.restart(false, false).expect("asked");
    let launched = glue.launched.0.lock().expect("lock").clone();
    assert_eq!(launched.len(), 1);
    assert_eq!(launched[0].0, "systemd-run");
    assert_eq!(launched[0].1, ["--user", "--collect", "--unit=botkins-update", "/opt/botkins/current/bin/botkins", "update", "--apply"]);
    assert!(launched[0].2.contains(&("BOTKINS_DATA_DIR".to_owned(), glue.root.to_string_lossy().into_owned())));
    assert!(!glue.root.join("run/update-requested").exists());
    glue.updates.stop();
    let mac = self::glue(Some(Scope::System), "darwin");
    mac.updates.restart(false, false).expect("asked");
    let launched = mac.launched.0.lock().expect("lock").clone();
    assert_eq!(
        (launched[0].0.as_str(), launched[0].1.as_slice()),
        ("/opt/botkins/current/bin/botkins", ["update".to_owned(), "--apply".to_owned()].as_slice())
    );
    mac.updates.stop();
}

#[tokio::test]
async fn going_back_from_a_preview_is_asked_for_by_the_word_in_the_request() {
    let glue = glue(Some(Scope::System), "linux");
    let request = glue.root.join("run/update-requested");
    let host = bk_service::rights::Host::real();
    let asked_back = || bk_service::install::asked_back(&host, &glue.root, bk_service::install::REQUEST);
    assert!(!asked_back(), "no request asks for nothing");
    glue.updates.restart(false, true).expect("asked");
    assert_eq!(std::fs::read_to_string(&request).expect("text"), "back\n");
    assert!(asked_back());
    // An update asked for next, before the job came, is an update.
    glue.updates.restart(false, false).expect("asked");
    assert_eq!(std::fs::read_to_string(&request).expect("text"), "");
    assert!(!asked_back());
    // Words that are not the one word ask for an update, and so does a link.
    std::fs::write(&request, "back to 1.0.0").expect("a file");
    assert!(!asked_back());
    std::fs::remove_file(&request).expect("removed");
    std::fs::write(glue.root.join("words"), "back").expect("a file");
    std::os::unix::fs::symlink(glue.root.join("words"), &request).expect("a link");
    assert!(!asked_back());
    glue.updates.stop();
    let person = self::glue(Some(Scope::User), "linux");
    person.updates.restart(false, true).expect("asked");
    assert_eq!(person.launched.0.lock().expect("lock")[0].1[4..], ["update", "--apply", "--back"]);
    person.updates.stop();
}

#[test]
fn what_a_copy_says_when_it_cannot_update_itself() {
    let none = glue(None, "linux");
    assert_eq!(none.updates.unit_available(), (false, bk_service::updates::NO_SERVICE.to_owned()));
    assert!(!none.updates.linux());
    assert_eq!(none.updates.cannot_install(), "This copy of Botkins wasn't installed from a release, so it doesn't update itself.");
    assert!(none.updates.asset("1.2.3").is_ok());
    assert_eq!(none.updates.asset("1.2.3").expect("a name"), "botkins-terminal-1.2.3-linux-x64.tar.gz");
    assert!(none.updates.asset("x").is_err());
    let installed = glue(Some(Scope::User), "linux");
    assert!(installed.updates.unit_available().0);
    // Root's updates are not offered where root would refuse them, and the words say which folder.
    let (_dir, root) = base();
    let layout = bk_service::install::Layout {
        install_root: root.join("inst"),
        current: root.join("inst/current"),
        folder: root.join("inst/botkins-terminal-1.0.0-linux-x64"),
        version: "1.0.0".into(),
    };
    let notes = Arc::new(Notes { run_dir: root.join("run"), ..Notes::default() });
    let mut set = Setup::new(
        vec!["x".into()],
        Some(layout.clone()),
        "linux",
        "x64",
        BTreeMap::new(),
        notes,
        Arc::new(|| Some(Found { kind: Kind::Systemd, scope: Scope::System, file: "/etc/x".into() })),
    );
    let bad = Unsafe { path: layout.install_root.to_string_lossy().into_owned(), uid: 1000, mode: 0o755 };
    set.folder = Arc::new(move |_| Some(bad.clone()));
    let system = TerminalUpdates::new(set);
    let (available, words) = system.unit_available();
    assert!(!available && words.contains("does not belong to root") && words.contains("sudo chown root"), "{words}");
    assert!(system.linux() && system.auto_choice());
    assert!(system.cannot_install().starts_with("This computer can't install this release by itself"));
    let mut image = BTreeMap::new();
    image.insert("BOTKINS_IMAGE".to_owned(), "ghcr.io/example/botkins".to_owned());
    let container = TerminalUpdates::new(Setup::new(vec!["x".into()], None, "linux", "x64", image, Arc::new(Notes::default()), Arc::new(|| None)));
    assert!(container.cannot_install().contains("pull the new image (ghcr.io/example/botkins)"));
}

// ── the private desktop ──────────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Script {
    calls: Mutex<Vec<String>>,
    answers: Mutex<Vec<(String, Output)>>,
    active: Mutex<usize>,
}

impl Script {
    fn say(&self, start: &str, output: Output) {
        self.answers.lock().expect("lock").push((start.to_owned(), output));
    }
}

impl Runner for Script {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], _input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            let line = format!("{file} {}", args.join(" "));
            self.calls.lock().expect("lock").push(line.clone());
            if line.contains("ActiveState") {
                let mut active = self.active.lock().expect("lock");
                if *active > 0 {
                    *active -= 1;
                    return Output::ok("active\n");
                }
                return Output::ok("inactive\n");
            }
            self.answers
                .lock()
                .expect("lock")
                .iter()
                .rev()
                .find(|(start, _)| line.starts_with(start))
                .map_or_else(|| Output::ok(""), |(_, output)| output.clone())
        })
    }
}

fn layout_in(root: &Path) -> bk_service::install::Layout {
    let folder = root.join("inst/botkins-terminal-1.0.0-linux-x64");
    std::fs::create_dir_all(folder.join("docker/desktop")).expect("a folder");
    std::fs::write(folder.join("docker/desktop/install-tools"), "#!/bin/sh\n").expect("a helper");
    bk_service::install::Layout { install_root: root.join("inst"), current: root.join("inst/current"), folder, version: "1.0.0".into() }
}

#[tokio::test]
async fn the_desktop_is_set_up_by_a_job_of_its_own_and_only_when_it_is_wanted() {
    let (_dir, root) = base();
    let layout = layout_in(&root);
    let user = Service { kind: Kind::Systemd, scope: Scope::User };
    // Not in the new version's own layout, not systemd, not this user's service: nothing is asked.
    let script = Script::default();
    desktop::prepare_desktop_update(&user, None, &script, 1000).await.expect("nothing");
    desktop::prepare_desktop_update(&Service { kind: Kind::Launchd, scope: Scope::User }, Some(&layout), &script, 1000).await.expect("nothing");
    desktop::prepare_desktop_update(&Service { kind: Kind::Systemd, scope: Scope::System }, Some(&layout), &script, 1000).await.expect("nothing");
    assert!(script.calls.lock().expect("lock").is_empty());
    // The service can't be looked at.
    script.say("/usr/bin/systemctl --user show botkins.service", Output { code: 1, ..Output::default() });
    let error = desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect_err("refused");
    assert_eq!(error.message(), "Could not inspect the Botkins service before setting up its desktop.");
    // A service that doesn't want a managed desktop: no job.
    let script = Script::default();
    script.say("/usr/bin/systemctl --user show botkins.service", Output::ok("BOTKINS_DESKTOP=off\n"));
    desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect("nothing");
    assert!(!script.calls.lock().expect("lock").iter().any(|call| call.contains("systemd-run")));
    // One that does: the helper is asked first, and when it says more is needed, a job of its own is started.
    let script = Script::default();
    script.say("/usr/bin/systemctl --user show botkins.service", Output::ok("NODE_ENV=production BOTKINS_DESKTOP=managed\n"));
    script.say("/bin/sh ", Output { code: 1, ..Output::default() });
    desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect("started");
    let calls = script.calls.lock().expect("lock").clone();
    let helper = layout.folder.join("docker/desktop/install-tools").to_string_lossy().into_owned();
    assert!(calls.contains(&format!("/bin/sh {helper} --check")), "{calls:?}");
    assert!(calls.contains(&format!("/usr/bin/systemd-run --user --quiet --collect --unit=botkins-desktop-provision.service --property=Type=exec --property=RuntimeMaxSec=15min -- /bin/sh {helper}")), "{calls:?}");
    // The helper says it is ready: no job.
    let script = Script::default();
    script.say("/usr/bin/systemctl --user show botkins.service", Output::ok("BOTKINS_DESKTOP=managed\n"));
    desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect("ready");
    assert!(!script.calls.lock().expect("lock").iter().any(|call| call.contains("systemd-run")));
    // A job that can't be started, and isn't running either, is said.
    let script = Script::default();
    script.say("/usr/bin/systemctl --user show botkins.service", Output::ok("BOTKINS_DESKTOP=managed\n"));
    script.say("/bin/sh ", Output { code: 1, ..Output::default() });
    script.say("/usr/bin/systemd-run", Output { code: 1, ..Output::default() });
    let error = desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect_err("not started");
    assert_eq!(error.message(), "Could not start botkins-desktop-provision.service to set up the desktop.");
    // The settings the person's session has count too, and the unit's win over them.
    let script = Script::default();
    script.say("/usr/bin/systemctl --user show-environment", Output::ok("DISPLAY=:0\nBOTKINS_DESKTOP=managed\n"));
    script.say("/usr/bin/systemctl --user show botkins.service", Output::ok("BOTKINS_DESKTOP=off\n"));
    desktop::prepare_desktop_update(&user, Some(&layout), &script, 1000).await.expect("nothing");
    assert!(!script.calls.lock().expect("lock").iter().any(|call| call.contains("--check")));
}

#[tokio::test]
async fn the_host_waits_while_the_desktop_is_being_set_up() {
    let script = Script::default();
    *script.active.lock().expect("lock") = 3;
    let paused = Arc::new(AtomicUsize::new(0));
    let counted = paused.clone();
    let pause = move |time: Duration| -> BoxFuture<'static, ()> {
        assert_eq!(time, Duration::from_secs(1));
        counted.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    };
    desktop::wait_for_desktop_provision(Scope::System, &script, &pause).await;
    assert_eq!(paused.load(Ordering::SeqCst), 3);
    assert_eq!(desktop::current_scope(Some("0::/user.slice/user-1000.slice/user@1000.service/app.slice/botkins.service\n")), Scope::User);
    assert_eq!(desktop::current_scope(Some("0::/system.slice/botkins.service\n")), Scope::System);
    assert_eq!(desktop::current_scope(None), Scope::System);
}

// ── what serve does around the workspace ─────────────────────────────────────────────────────────

#[test]
fn the_pieces_of_serve() {
    let (_dir, root) = base();
    // A config file written by hand is made the service's own.
    let config = root.join("config.json");
    std::fs::write(&config, "{}").expect("a file");
    std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o664)).expect("a mode");
    serve::own_config_file(&config);
    assert_eq!(config.metadata().expect("a file").permissions().mode() & 0o777, 0o600);
    serve::own_config_file(&root.join("none.json"));
    let mut shell = BTreeMap::new();
    serve::providers_env(&[], &mut shell);
    assert!(shell.is_empty());
    serve::providers_env(&["claude".to_owned(), "copilot".to_owned()], &mut shell);
    assert_eq!(shell["BOTKINS_PROVIDERS"], "claude,copilot");
    assert_eq!(serve::key_source(&env(&[("BOTKINS_KEY_SOURCE", "file")]), "keychain"), "file");
    assert_eq!(serve::key_source(&env(&[("BOTKINS_KEY_SOURCE", "")]), "keychain"), "keychain");
    assert_eq!(serve::key_source(&BTreeMap::new(), "keychain"), "keychain");
    let addresses = vec!["a.example".to_owned()];
    assert_eq!(serve::link_settings(&BTreeMap::new(), 7777, &addresses), (7777, vec!["a.example".to_owned()]));
    assert_eq!(
        serve::link_settings(&env(&[("BOTKINS_LINK_PORT", "8123"), ("BOTKINS_PAIR_ADDRESS", "server.example:8123")]), 7777, &addresses),
        (8123, vec!["a.example".to_owned(), "server.example".to_owned()])
    );
    assert_eq!(
        serve::link_settings(&env(&[("BOTKINS_LINK_PORT", "abc"), ("BOTKINS_PAIR_ADDRESS", "10.0.0.5")]), 7777, &[]),
        (7777, vec!["10.0.0.5".to_owned()])
    );
    assert_eq!(serve::link_settings(&env(&[("BOTKINS_LINK_PORT", "123456")]), 7777, &[]).0, 7777);
    assert_eq!(serve::link_settings(&env(&[("BOTKINS_LINK_PORT", "99999")]), 7777, &[]).0, 99999);
    assert!(serve::reach_wanted(false, None) && !serve::reach_wanted(true, None) && serve::reach_wanted(true, Some(true)));
    assert_eq!(serve::starting_line("1.2.3", Path::new("/var/lib/botkins")), "Botkins 1.2.3 terminal host starting. Data folder: /var/lib/botkins");
    let line = LinkLine { listening: true, port: 7777, relay_enabled: true, devices: 0 };
    assert_eq!(
        serve::ready_lines(Path::new("/run/b.sock"), &line),
        ["Ready. Control socket: /run/b.sock. Phone link on port 7777, relay on.", "No phone is paired yet. Run `botkins pair` to show a pairing code."]
    );
    assert_eq!(
        serve::ready_lines(Path::new("/run/b.sock"), &LinkLine { relay_enabled: false, devices: 2, ..line.clone() }),
        ["Ready. Control socket: /run/b.sock. Phone link on port 7777."]
    );
    assert_eq!(
        serve::ready_lines(Path::new("/run/b.sock"), &LinkLine { listening: false, ..line }),
        ["Ready. Control socket: /run/b.sock. Phone access is off."]
    );
}

#[derive(Default)]
struct FakeLink {
    calls: Mutex<Vec<String>>,
    locked: bool,
    fail: Option<LinkFailure>,
    enabled: AtomicBool,
}

impl LinkControl for FakeLink {
    fn locked(&self) -> bool {
        self.locked
    }
    fn name(&self) -> String {
        "Old".into()
    }
    fn set_name(&self, name: &str) {
        self.calls.lock().expect("lock").push(format!("name {name}"));
    }
    fn relay_url(&self) -> String {
        "https://relay.example".into()
    }
    fn relay_enabled(&self) -> bool {
        false
    }
    fn set_relay(&self, enabled: bool, url: &str) {
        self.calls.lock().expect("lock").push(format!("relay {enabled} {url}"));
    }
    fn enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }
    fn listening(&self) -> bool {
        false
    }
    fn set_enabled(&self, on: bool) -> BoxFuture<'_, std::result::Result<(), LinkFailure>> {
        Box::pin(async move {
            self.calls.lock().expect("lock").push(format!("enabled {on}"));
            match &self.fail {
                Some(failure) => Err(failure.clone()),
                None => Ok(()),
            }
        })
    }
    fn announce(&self) {
        self.calls.lock().expect("lock").push("announce".into());
    }
}

struct FakeUpdates(Mutex<Vec<&'static str>>, bool);

impl UpdatesControl for FakeUpdates {
    fn auto_install(&self) {
        self.0.lock().expect("lock").push("auto");
    }
    fn available(&self) -> bool {
        self.1
    }
    fn check(&self) {
        self.0.lock().expect("lock").push("check");
    }
    fn stop_auto(&self) {
        self.0.lock().expect("lock").push("stop");
    }
}

fn settings() -> Settings {
    Settings {
        log_level: "debug".into(),
        updates_auto: true,
        name: "Kitchen".into(),
        relay_url: "https://relay.example".into(),
        relay_enabled: true,
        link_enabled: true,
        link_port: 7777,
    }
}

#[tokio::test]
async fn the_running_link_is_made_to_agree_with_the_settings() {
    let link = FakeLink::default();
    let updates = FakeUpdates(Mutex::default(), false);
    let (levels, errors) = (Mutex::new(Vec::new()), Mutex::new(Vec::new()));
    serve::apply(&settings(), &link, Some(&updates), &|level| levels.lock().expect("lock").push(level.to_owned()), &|line| {
        errors.lock().expect("lock").push(line.to_owned())
    })
    .await;
    assert_eq!(levels.lock().expect("lock").as_slice(), ["debug"]);
    assert_eq!(updates.0.lock().expect("lock").as_slice(), ["auto", "check"]);
    assert_eq!(link.calls.lock().expect("lock").as_slice(), ["name Kitchen", "relay true https://relay.example", "enabled true", "announce"]);
    assert!(errors.lock().expect("lock").is_empty());
    // Automatic installs off: stopped. A newer release already known: installed without a new look.
    let updates = FakeUpdates(Mutex::default(), true);
    serve::apply(&settings(), &link, Some(&updates), &|_| {}, &|_| {}).await;
    assert_eq!(updates.0.lock().expect("lock").as_slice(), ["auto"]);
    let updates = FakeUpdates(Mutex::default(), true);
    serve::apply(&Settings { updates_auto: false, ..settings() }, &link, Some(&updates), &|_| {}, &|_| {}).await;
    assert_eq!(updates.0.lock().expect("lock").as_slice(), ["stop"]);
    // The link's key can't be opened: nothing of the link is touched, and the person is told.
    let link = FakeLink { locked: true, ..FakeLink::default() };
    let errors = Mutex::new(Vec::new());
    serve::apply(&settings(), &link, None, &|_| {}, &|line| errors.lock().expect("lock").push(line.to_owned())).await;
    assert!(link.calls.lock().expect("lock").is_empty());
    assert_eq!(
        errors.lock().expect("lock").as_slice(),
        ["The phone link's key can't be opened with this host key, so phone access stays off. Run `botkins doctor`."]
    );
    // A port that is taken says which, and what to do.
    let link = FakeLink { fail: Some(LinkFailure { message: "listen failed".into(), address_in_use: true }), ..FakeLink::default() };
    let errors = Mutex::new(Vec::new());
    serve::apply(&settings(), &link, None, &|_| {}, &|line| errors.lock().expect("lock").push(line.to_owned())).await;
    assert_eq!(
        errors.lock().expect("lock").as_slice(),
        ["Phone link: listen failed Something else is using port 7777. Choose another with `botkins config set link.port`."]
    );
    assert!(!link.calls.lock().expect("lock").contains(&"announce".to_owned()));
}

struct Steps {
    log: Mutex<Vec<String>>,
    runtime_takes: Duration,
}

impl Stopping for Steps {
    fn log(&self, line: &str) {
        self.log.lock().expect("lock").push(line.to_owned());
    }
    fn stop_watchdog(&self) {
        self.log.lock().expect("lock").push("watchdog".into());
    }
    fn close_socket(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move { self.log.lock().expect("lock").push("socket".into()) })
    }
    fn close_sign_ins(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move { self.log.lock().expect("lock").push("sign-ins".into()) })
    }
    fn stop_remote(&self) {
        self.log.lock().expect("lock").push("remote".into());
    }
    fn stop_runtime(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            tokio::time::sleep(self.runtime_takes).await;
            self.log.lock().expect("lock").push("runtime".into());
        })
    }
    fn restore_console(&self) {
        self.log.lock().expect("lock").push("console".into());
    }
}

#[tokio::test]
async fn stopping_closes_the_socket_first_and_does_not_wait_for_ever_for_the_workspace() {
    let steps = Arc::new(Steps { log: Mutex::default(), runtime_takes: Duration::ZERO });
    let stopper = Stopper::new(steps.clone());
    tokio::join!(stopper.stop("signal"), stopper.stop("again"));
    assert_eq!(
        steps.log.lock().expect("lock").as_slice(),
        ["watchdog", "Botkins is stopping (signal).", "socket", "sign-ins", "remote", "runtime", "Stopped.", "console"]
    );
    let steps = Arc::new(Steps { log: Mutex::default(), runtime_takes: Duration::from_secs(30) });
    let started = Instant::now();
    Stopper::new(steps.clone()).with_wait(Duration::from_millis(50)).stop("stuck").await;
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(steps.log.lock().expect("lock").last().map(String::as_str), Some("console"));
    assert!(!steps.log.lock().expect("lock").contains(&"runtime".to_owned()));
}
