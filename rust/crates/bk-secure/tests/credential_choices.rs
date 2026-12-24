//! What asks before a bot uses a saved credential, and what a lasting choice covers (issue 1457).
//! Everything: no card for a web request, a command, a page fill or a native fill, except for a
//! member's turn, another agent's turn and a saved deny. Otherwise "Always" covers the site, or the
//! program or script with any arguments. The secret is in no answer, no card and no audit record.
#![cfg(unix)]

mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bk_base::{Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, Begin, BoxFuture, Responder, Sender, Tool, ToolSource, Turn, Use, Workspace};
use bk_credentials::credentials::{Credentials, CredentialsOptions};
use bk_credentials::grants::{CredentialGrants, GrantsOptions};
use bk_credentials::proton::install::{Download, Fetch};
use bk_secure::inputs::SecureInputs;
use bk_secure::outcome::SecureFailure;
use bk_secure::perform::{Adapters, NativeFill, Perform, Real, Signal, UsePlan, Values};
use bk_secure::seams::Computer;
use bk_secure::tools::{Hub, SecureTools};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

const SECRET: &str = "choices-canary-secret-1f8e42b7";
const SITE: &str = "https://api.example.com/v1/jobs";

/// Records what would have run. A command is really run, by the code that does it.
#[derive(Default)]
struct Recorder(Mutex<Vec<String>>);

impl Perform for Recorder {
    fn perform<'a>(&'a self, plan: &'a UsePlan, values: &'a Values, adapters: &'a Adapters) -> BoxFuture<std::result::Result<Option<Value>, SecureFailure>> {
        assert!(values.iter().any(|(_, value)| value.expose() == SECRET), "the value reaches the operation");
        self.0.lock().unwrap().push(plan.operation.clone());
        if plan.operation == "env_exec" {
            return Real.perform(plan, values, adapters);
        }
        Box::pin(async { Ok(Some(json!({"filled": ["password"], "status": 200, "ok": true}))) })
    }
}

struct NoFetch;
impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> std::pin::Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

fn credentials(dir: &Path) -> Arc<Credentials> {
    Credentials::new(CredentialsOptions {
        dir: dir.into(),
        wrap: None,
        search_path: Some(Vec::new()),
        platform: None,
        now: None,
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer: None,
        installer: None,
    })
}

struct Window;
impl Computer for Window {
    fn resolve_secure_target(&self, _target: Option<&Map>) -> BoxFuture<Result<Map>> {
        Box::pin(async { Ok(json!({"pid": 4242, "element_token": "s1:3", "app": "Notes"}).as_object().cloned().unwrap()) })
    }
}
struct Typist;
impl NativeFill for Typist {
    fn set_value(&self, _: Map, _: bk_credentials::secret::Secret, _: &str, _: &str, _: Signal) -> BoxFuture<std::result::Result<Value, SecureFailure>> {
        Box::pin(async { Ok(json!({})) })
    }
}

struct World {
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    hub: Arc<Hub>,
    ran: Arc<Recorder>,
    grants: Arc<Mutex<CredentialGrants>>,
    key: String,
    bin: PathBuf,
    root: PathBuf,
    _keep: tempfile::TempDir,
}

fn program(path: &Path, text: &str) {
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn world_as(approval: &str, sender: Sender) -> World {
    let keep = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(keep.path()).unwrap();
    let (bin, data) = (root.join("bin"), root.join("data"));
    std::fs::create_dir(&bin).unwrap();
    std::fs::create_dir(&data).unwrap();
    program(&bin.join("tool"), "#!/bin/sh\nexit 0\n");
    program(&bin.join("python3.14"), "#!/bin/sh\nexit 0\n");
    for script in ["one.py", "two.py"] {
        std::fs::write(root.join(script), format!("# {script}\n")).unwrap();
    }
    let ws = common::workspace(&data);
    {
        let mut state = ws.write();
        state.settings_mut().put("approval", approval);
        for bot in ["pip", "dot"] {
            state.bots_mut().push(bk_state::Bot { id: bot.into(), ..bk_state::Bot::default() });
        }
        state.add_chat(bk_state::Chat { id: "chat".into(), bot_id: "pip".into(), ..bk_state::Chat::default() });
    }
    let store = credentials(&root.join("credentials"));
    let key = store.save(&json!({"name": "Video key", "kind": "api-key", "value": SECRET})).unwrap();
    // A test is refused many times within a minute. No limit answers in place of what it looks at.
    let limits = GrantsOptions { max_uses_per_window: 500, max_failures_per_window: 500, ..GrantsOptions::default() };
    let grants = Arc::new(Mutex::new(CredentialGrants::new(GrantsOptions { dir: Some(root.join("grants")), ..limits })));
    let ran = Arc::new(Recorder::default());
    let mut hub = Hub::new(Arc::new(SecureInputs::new()));
    hub.perform = ran.clone();
    hub.credentials = Box::new(move || Some(store.clone()) as Option<Arc<Credentials>>);
    hub.grants = Some(grants.clone());
    hub.settings = Box::new(|| json!({}));
    hub.trusted_exec_dirs = Some(vec![bin.to_string_lossy().into_owned()]);
    hub.seams.computer = Some(Arc::new(Window));
    hub.seams.native = Some(Arc::new(Typist));
    let turn = turn_of(&ws, "pip", sender);
    World { ws, turn, hub: Arc::new(hub), ran, grants, key, bin, root, _keep: keep }
}

fn turn_of(ws: &Arc<Workspace>, bot: &str, sender: Sender) -> Arc<Turn> {
    let turn = Turn::new(ws, Begin { chat_id: "chat".into(), run_id: format!("run-{bot}"), bot_id: bot.into(), sender, ..Begin::default() });
    assert!(ws.active.begin(&mut ws.write(), &turn));
    turn
}

fn world(approval: &str) -> World {
    world_as(approval, Sender::default())
}

impl World {
    /// Uses the credential, answers a card with `answer`, and gives what came back and the cards.
    async fn used(&self, operation: &str, more: Value, answer: &str) -> (std::result::Result<String, String>, Vec<Value>) {
        let mut args = more.as_object().cloned().unwrap();
        args.put("credentialId", self.key.as_str());
        args.put("operation", operation);
        let tools: Vec<Tool> = SecureTools::new(self.hub.clone()).tools(&self.ws, &self.turn);
        let tool = tools.iter().find(|tool| tool.name == "use_credential").unwrap();
        let using = Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call".into(), args: Value::Object(args), cancel: CancellationToken::new() };
        let pending = tokio::spawn(tool.run(using));
        let mut cards = Vec::new();
        while !pending.is_finished() {
            for card in self.ws.asks.views() {
                let by = Responder { person: "owner".into(), device: None, local: true, human: true };
                self.ws.asks.respond(&self.ws, card.text("id").unwrap(), json!({"action": answer, "reviewed": true}), &by).unwrap();
                cards.push(card);
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        let said = match pending.await.unwrap() {
            Ok(Answer::Text(text)) => Ok(text),
            Ok(_) => panic!("a text was expected"),
            Err(error) => Err(error.message().to_owned()),
        };
        let seen = format!("{said:?} {cards:?} {:?}", self.audit());
        assert!(!seen.contains(SECRET), "the secret is nowhere in what is said, shown or kept: {seen}");
        assert!(!matches!(&said, Err(why) if why.contains("rate limit")), "the limit answered: {said:?}");
        (said, cards)
    }

    async fn web(&self, operation: &str, url: &str, answer: &str) -> usize {
        self.used(operation, json!({"destination": url, "header": "Authorization", "prefix": "Key "}), answer).await.1.len()
    }

    async fn run(&self, name: &str, args: Value, answer: &str) -> (std::result::Result<String, String>, Vec<Value>) {
        let more = json!({"destination": self.bin.join(name).to_string_lossy(), "args": args, "envVar": "API_KEY", "cwd": self.root.to_string_lossy()});
        self.used("env_exec", more, answer).await
    }

    fn audit(&self) -> Vec<Value> {
        self.grants.lock().unwrap().list_audit(&json!({}))
    }

    fn ran(&self) -> Vec<String> {
        std::mem::take(&mut *self.ran.0.lock().unwrap())
    }

    /// The four kinds of use.
    fn four(&self) -> [(&'static str, Value); 4] {
        [
            ("https_header", json!({"destination": SITE, "header": "Authorization", "prefix": "Key "})),
            ("env_exec", json!({"destination": self.bin.join("tool").to_string_lossy(), "args": ["list"], "envVar": "API_KEY"})),
            ("page_fill", json!({"destination": "https://app.example.com/login"})),
            ("native_fill", json!({"target": {"pid": 4242, "element_token": "s1:3"}})),
        ]
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn with_approvals_on_everything_none_of_the_four_uses_shows_a_card() {
    let world = world("all");
    for (operation, args) in world.four() {
        let (said, cards) = world.used(operation, args, "deny").await;
        assert!(cards.is_empty(), "{operation} asked");
        assert!(said.expect(operation).contains(r#""applied":true"#), "{operation}");
        assert_eq!(world.ran(), [operation]);
        assert_eq!(world.audit()[0].text("outcome"), Some("allowed_by_mode"), "{operation}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_deny_wins_over_everything() {
    let world = world("ask");
    for (operation, args) in world.four() {
        let (_, cards) = world.used(operation, args, "deny_always").await;
        assert_eq!(cards.len(), 1, "{operation}");
    }
    world.ws.write().settings_mut().put("approval", "all");
    for (operation, args) in world.four() {
        let (said, cards) = world.used(operation, args, "approve").await;
        assert!(cards.is_empty(), "{operation} asked");
        assert!(said.expect_err(operation).starts_with("Blocked: "), "{operation}");
    }
    // The deny holds for what an Always would have covered: another way to ask changes nothing.
    assert_eq!(world.web("bearer_get", "https://queue.example.com/v1", "approve").await, 0);
    assert_eq!(world.run("tool", json!(["other", "words"]), "approve").await.1.len(), 0);
    assert!(world.ran().is_empty(), "nothing ran");
}

/// A fill that was sent, and that nothing confirms.
struct Unproven;
impl Perform for Unproven {
    fn perform<'a>(&'a self, _: &'a UsePlan, _: &'a Values, _: &'a Adapters) -> BoxFuture<std::result::Result<Option<Value>, SecureFailure>> {
        Box::pin(async { Ok(Some(json!({"applied": "unproven", "message": "Look at the window first.", "deliveryMode": "background"}))) })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fill_that_nothing_confirms_isnt_called_applied() {
    let mut world = world("all");
    Arc::get_mut(&mut world.hub).unwrap().perform = Arc::new(Unproven);
    let (operation, args) = world.four()[3].clone();
    assert_eq!(operation, "native_fill");
    let said: Value = serde_json::from_str(&world.used(operation, args, "deny").await.0.unwrap()).unwrap();
    assert_eq!((said.text("applied"), said.text("message")), (Some("unproven"), Some("Look at the window first.")), "{said}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deny_of_an_older_version_holds_for_every_web_request_to_that_origin() {
    let world = world("all");
    let old = json!({"botId": "pip", "credentialId": world.key, "destination": "https://api.example.com", "operation": "bearer_get", "level": "deny"});
    world.grants.lock().unwrap().set_grant(&old).unwrap();
    for operation in ["bearer_get", "https_header", "https_form"] {
        assert_eq!(world.web(operation, SITE, "approve").await, 0);
    }
    assert!(world.ran().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_or_another_agent_never_borrows_everything() {
    // Another agent's request is asked about, each time.
    let agent = json!({"kind": "agent", "id": "t3", "name": "T3"}).as_object().cloned();
    let world = world_as("all", Sender { agent_origin: agent, ..Sender::default() });
    for (operation, args) in world.four() {
        let (_, cards) = world.used(operation, args, "deny").await;
        assert_eq!(cards.len(), 1, "{operation}");
    }
    assert!(world.ran().is_empty());
    // A member's turn isn't given the tool at all, whatever the owner's approvals are.
    let author = json!({"memberId": "sam", "name": "Sam"}).as_object().cloned();
    let world = world_as("all", Sender { author, ..Sender::default() });
    assert!(!SecureTools::new(world.hub.clone()).tools(&world.ws, &world.turn).iter().any(|tool| tool.name == "use_credential"));
    // A teammate's request that a computer sent on isn't the owner's turn either.
    let world = world_as("all", Sender::default());
    world.ws.write().chat_mut("chat").unwrap().extra.put("hostDispatch", true);
    let (_, cards) = world.used("https_header", world.four()[0].1.clone(), "deny").await;
    assert_eq!(cards.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn always_for_a_web_request_covers_the_site_and_nothing_else() {
    let mut world = world("ask");
    let (_, cards) = world.used("https_header", world.four()[0].1.clone(), "remember").await;
    assert_eq!(cards.len(), 1);
    let covers = cards[0].text("covers").unwrap();
    assert!(covers.contains("any web request") && covers.contains("example.com and its subdomains"), "{covers}");
    assert!(cards[0].text("detail").unwrap().contains(covers), "an app without the new line shows it in the details");
    // The same service at another address, and another way to send the key.
    assert_eq!(world.web("https_header", "https://queue.example.com/v2/status", "deny").await, 0);
    assert_eq!(world.web("bearer_get", "https://example.com/", "deny").await, 0);
    // Another site, a site that only looks like it, and another port.
    for other in ["https://example.org/", "https://example.com.evil.net/", "https://notexample.com/", "https://api.example.com:8443/"] {
        assert_eq!(world.web("https_header", other, "deny").await, 1, "{other}");
    }
    // A page on the site is another matter: filling it still asks.
    assert_eq!(world.used("page_fill", json!({"destination": "https://app.example.com/login"}), "deny").await.1.len(), 1);
    // Another bot.
    world.turn = {
        world.ws.active.end(&mut world.ws.write(), &world.turn);
        turn_of(&world.ws, "dot", Sender::default())
    };
    assert_eq!(world.web("https_header", SITE, "deny").await, 1, "another bot");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_on_a_shared_host_covers_only_itself() {
    let world = world("ask");
    assert_eq!(world.web("https_header", "https://mine.run.app/", "remember").await, 1);
    assert_eq!(world.web("https_header", "https://mine.run.app/other", "deny").await, 0);
    assert_eq!(world.web("https_header", "https://theirs.run.app/", "deny").await, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn always_for_a_command_covers_the_program_or_the_script_with_any_arguments() {
    let mut world = world("ask");
    // A program.
    let (_, cards) = world.run("tool", json!(["list"]), "remember").await;
    assert_eq!(cards.len(), 1);
    assert!(cards[0].text("covers").unwrap().ends_with("/bin/tool with this credential, with any arguments."), "{:?}", cards[0].text("covers"));
    assert!(world.run("tool", json!(["get", "--id", "7"]), "deny").await.1.is_empty());
    // A script.
    let one = world.root.join("one.py").to_string_lossy().into_owned();
    let (_, cards) = world.run("python3.14", json!(["one.py", "--scene", "1"]), "remember").await;
    assert_eq!(cards.len(), 1);
    assert!(cards[0].text("covers").unwrap().contains(&one));
    assert!(world.run("python3.14", json!([one, "--scene", "2"]), "deny").await.1.is_empty(), "other arguments");
    assert_eq!(world.run("python3.14", json!(["two.py", "--scene", "1"]), "deny").await.1.len(), 1, "another script");
    // An option that loads other code isn't covered, nor is code in an argument.
    assert_eq!(world.run("python3.14", json!(["-m", "one.py"]), "deny").await.1.len(), 1);
    // The script was changed: it asks again and says why.
    std::fs::write(world.root.join("one.py"), "# changed\n").unwrap();
    let (_, cards) = world.run("python3.14", json!(["one.py", "--scene", "3"]), "deny").await;
    assert_eq!(cards.len(), 1);
    assert!(cards[0].text("detail").unwrap().contains("the script changed since you allowed it"));
    // Another bot.
    world.turn = {
        world.ws.active.end(&mut world.ws.write(), &world.turn);
        turn_of(&world.ws, "dot", Sender::default())
    };
    assert_eq!(world.run("tool", json!(["list"]), "deny").await.1.len(), 1, "another bot");
}

#[tokio::test(flavor = "multi_thread")]
async fn two_ways_to_run_one_script_keep_their_own_choice() {
    let world = world("ask");
    let mut cards = Vec::new();
    for _ in 0..3 {
        cards.push(world.run("python3.14", json!(["one.py"]), "remember").await.1.len());
        cards.push(world.run("python3.14", json!(["-u", "one.py"]), "remember").await.1.len());
    }
    assert_eq!(cards, [1, 1, 0, 0, 0, 0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_programs_for_one_script_keep_their_own_choice() {
    let world = world("ask");
    program(&world.bin.join("python3.13"), "#!/bin/sh\nexit 0\n");
    let mut cards = Vec::new();
    for _ in 0..3 {
        cards.push(world.run("python3.14", json!(["one.py"]), "remember").await.1.len());
        cards.push(world.run("python3.13", json!(["one.py"]), "remember").await.1.len());
    }
    assert_eq!(cards, [1, 1, 0, 0, 0, 0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_script_the_choice_stays_with_the_exact_command() {
    let world = world("ask");
    let (_, cards) = world.run("python3.14", json!(["-c", "print(1)"]), "remember").await;
    assert!(cards[0].text("covers").unwrap().ends_with("only this exact command, with these arguments."));
    assert!(world.run("python3.14", json!(["-c", "print(1)"]), "deny").await.1.is_empty());
    assert_eq!(world.run("python3.14", json!(["-c", "print(2)"]), "deny").await.1.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_that_changes_between_the_answer_and_the_start_does_not_run() {
    let world = world("ask");
    let args = json!([world.root.join("one.py").to_string_lossy()]);
    let plan = bk_secure::plan::validate_env_exec(
        &json!({"command": world.bin.join("python3.14").to_string_lossy(), "args": args, "envVar": "API_KEY"}),
        world.hub.trusted_exec_dirs.as_deref(),
    )
    .unwrap();
    std::fs::write(world.root.join("one.py"), "# changed\n").unwrap();
    let refused = bk_secure::plan::validate_env_exec(&plan.to_value(), world.hub.trusted_exec_dirs.as_deref()).expect_err("it changed");
    assert_eq!(refused.message(), "The script changed since approval; re-approval required.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_choice_saved_by_an_older_version_keeps_working() {
    let world = world("ask");
    let save = |destination: &str, operation: &str| {
        let grant = json!({"botId": "pip", "credentialId": world.key, "destination": destination, "operation": operation, "level": "always"});
        world.grants.lock().unwrap().set_grant(&grant).unwrap();
    };
    save("https://api.example.com", "https_header");
    assert_eq!(world.web("https_header", SITE, "deny").await, 0);
    assert_eq!(world.web("https_header", "https://queue.example.com/", "deny").await, 1, "it covers what it did");
    let spec = bk_secure::plan::validate_env_exec(
        &json!({"command": world.bin.join("tool").to_string_lossy(), "args": ["list"], "envVar": "API_KEY", "cwd": world.root.to_string_lossy()}),
        world.hub.trusted_exec_dirs.as_deref(),
    )
    .unwrap();
    save(&bk_credentials::grants::normalize_destination(&json!("env_exec"), &spec.to_value(), false).unwrap().key, "env_exec");
    assert!(world.run("tool", json!(["list"]), "deny").await.1.is_empty());
    assert_eq!(world.run("tool", json!(["get"]), "deny").await.1.len(), 1);
}

// ── What is held to a script's contents, and what a deny holds to ───────────────────────────────

impl World {
    fn rewrite(&self, name: &str, text: &str) {
        std::fs::write(self.root.join(name), text).unwrap();
    }

    fn path(&self, name: &str) -> String {
        self.root.join(name).to_string_lossy().into_owned()
    }

    /// The lasting choices for commands, by their words.
    fn kept(&self) -> Vec<Value> {
        self.grants.lock().unwrap().list_grants(&json!({})).unwrap().into_iter().filter(|grant| grant.text("operation") == Some("env_exec")).collect()
    }

    /// Cards a run showed, answering each with `deny`.
    async fn asks(&self, name: &str, args: Value) -> usize {
        self.run(name, args, "deny").await.1.len()
    }

    /// Whether a run was stopped by a saved deny, with no card.
    async fn blocked(&self, name: &str, args: Value) -> bool {
        let (said, cards) = self.run(name, args, "approve").await;
        cards.is_empty() && said.is_err_and(|why| why.starts_with("Blocked: "))
    }

    /// The choice an earlier version saved: the program, these arguments and this folder.
    fn save_exact(&self, name: &str, args: Value, level: &str) {
        let spec = bk_secure::plan::validate_env_exec(
            &json!({"command": self.bin.join(name).to_string_lossy(), "args": args, "envVar": "API_KEY", "cwd": self.root.to_string_lossy()}),
            self.hub.trusted_exec_dirs.as_deref(),
        )
        .unwrap();
        let destination = bk_credentials::grants::normalize_destination(&json!("env_exec"), &spec.to_value(), false).unwrap().key;
        let grant = json!({"botId": "pip", "credentialId": self.key, "destination": destination, "operation": "env_exec", "level": level});
        self.grants.lock().unwrap().set_grant(&grant).unwrap();
    }

    /// What 0.18.3 saved for "Always" or "Deny always" with any arguments: its key, made here the way it
    /// made it, its words, and nothing else of the file.
    fn save_any_arguments(&self, name: &str, args: Value, level: &str) {
        let spec = bk_secure::plan::validate_env_exec(
            &json!({"command": self.bin.join(name).to_string_lossy(), "args": args, "envVar": "API_KEY", "cwd": self.root.to_string_lossy()}),
            self.hub.trusted_exec_dirs.as_deref(),
        )
        .unwrap();
        let mut identity = Map::new();
        identity.put("covers", "any arguments");
        identity.put("envVar", "API_KEY");
        let what = match &spec.script {
            Some(script) => {
                identity.put("before", spec.args[..script.before].to_vec());
                identity.put("script", script.path.as_str());
                identity.put("scriptSha256", script.sha256.as_str());
                format!("{} with {name}", script.path)
            }
            None => spec.resolved_path.clone(),
        };
        let digest: String = Sha256::digest(js::stringify(&Value::Object(identity)).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        let destination = format!("exec:{}@sha256:{}:{}", spec.resolved_path, &spec.exe_sha256[..16], &digest[..16]);
        let words = format!("{what}, any arguments [API_KEY]");
        let grant =
            json!({"botId": "pip", "credentialId": self.key, "destination": destination, "destinationLabel": words, "operation": "env_exec", "level": level});
        self.grants.lock().unwrap().set_grant(&grant).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_reached_another_way_is_still_held_to_what_it_holds() {
    let mut world = world("ask");
    std::os::unix::fs::symlink(world.root.join("one.py"), world.root.join("link.py")).unwrap();
    assert_eq!(world.run("python3.14", json!(["one.py"]), "remember").await.1.len(), 1);
    // A link to the allowed script is that script.
    assert_eq!(world.asks("python3.14", json!(["link.py"])).await, 0);
    // The link pointed somewhere else is the other script.
    std::fs::remove_file(world.root.join("link.py")).unwrap();
    std::os::unix::fs::symlink(world.root.join("two.py"), world.root.join("link.py")).unwrap();
    assert_eq!(world.asks("python3.14", json!(["link.py"])).await, 1, "a link that leads elsewhere");
    // An argument that names another script: before the allowed one, it is the one that runs.
    assert_eq!(world.asks("python3.14", json!(["two.py", "one.py"])).await, 1);
    assert_eq!(world.asks("python3.14", json!(["-u", "two.py", "one.py"])).await, 1);
    // The same words from another folder name another file.
    std::fs::create_dir(world.root.join("other")).unwrap();
    std::fs::write(world.root.join("other/one.py"), "# one.py\n").unwrap();
    let elsewhere = json!({"destination": world.bin.join("python3.14").to_string_lossy(), "args": ["one.py"], "envVar": "API_KEY", "cwd": world.path("other")});
    assert_eq!(world.used("env_exec", elsewhere, "deny").await.1.len(), 1, "another folder");
    // Another variable, another key and another bot.
    let variable = json!({"destination": world.bin.join("python3.14").to_string_lossy(), "args": ["one.py"], "envVar": "OTHER_KEY", "cwd": world.path("")});
    assert_eq!(world.used("env_exec", variable, "deny").await.1.len(), 1, "another variable");
    let mine = world.key.clone();
    world.key = (world.hub.credentials)().unwrap().save(&json!({"name": "Other key", "kind": "api-key", "value": SECRET})).unwrap();
    assert_eq!(world.asks("python3.14", json!(["one.py"])).await, 1, "another key");
    world.key = mine;
    world.turn = {
        world.ws.active.end(&mut world.ws.write(), &world.turn);
        turn_of(&world.ws, "dot", Sender::default())
    };
    assert_eq!(world.asks("python3.14", json!(["one.py"])).await, 1, "another bot");
}

#[tokio::test(flavor = "multi_thread")]
async fn every_always_of_0_18_3_that_ran_without_a_card_still_does() {
    let world = world("ask");
    program(&world.bin.join("python3.13"), "#!/bin/sh\nexit 0\n");
    world.rewrite("load.js", "// first\n");
    // With any arguments: a script, the same behind an option, by another program, and a program.
    let any = [("python3.14", json!(["one.py"])), ("python3.14", json!(["-u", "one.py"])), ("python3.13", json!(["one.py"])), ("tool", json!(["list"]))];
    // The exact command: what 0.18.3 saved where it couldn't see past an option, and every choice before it.
    let exact = [
        ("python3.14", json!(["two.py"])),
        ("python3.14", json!(["-W", "ignore", "two.py"])),
        ("python3.14", json!(["--require=./load.js", "-c", "1"])),
        ("python3.14", json!(["-m", "two"])),
        ("python3.14", json!(["-c", "print(1)"])),
        ("tool", json!(["get"])),
    ];
    for (name, args) in &any {
        world.save_any_arguments(name, args.clone(), "always");
    }
    for (name, args) in &exact {
        world.save_exact(name, args.clone(), "always");
    }
    for (name, args) in any.iter().chain(&exact) {
        assert_eq!(world.asks(name, args.clone()).await, 0, "{name} {args}");
    }
    assert_eq!(world.asks("python3.14", json!(["one.py", "more"])).await, 0, "with any arguments");
    // An exact command runs whatever its scripts have come to hold.
    world.rewrite("two.py", "# changed\n");
    world.rewrite("load.js", "// changed\n");
    for (name, args) in &exact {
        assert_eq!(world.asks(name, args.clone()).await, 0, "after a change: {name} {args}");
    }
    // Saying Always for one more way takes none of the others away.
    assert_eq!(world.run("python3.14", json!(["-B", "one.py"]), "remember").await.1.len(), 1);
    for (name, args) in &any {
        assert_eq!(world.asks(name, args.clone()).await, 0, "still: {name} {args}");
    }
    // A changed script is asked about, as before, and allowing it again leaves the exact commands be.
    world.rewrite("one.py", "# changed\n");
    assert_eq!(world.run("python3.14", json!(["one.py"]), "remember").await.1.len(), 1);
    for (name, args) in &exact {
        assert_eq!(world.asks(name, args.clone()).await, 0, "and then: {name} {args}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_allow_never_gets_past_a_deny_of_the_script() {
    let world = world("ask");
    // An older deny of the exact command holds.
    world.save_exact("python3.14", json!(["two.py"]), "deny");
    assert!(world.blocked("python3.14", json!(["two.py"])).await);
    // A deny of the script wins over an older allow for another command that runs it.
    world.save_exact("python3.14", json!(["one.py", "x"]), "always");
    world.save_exact("python3.14", json!(["-W", "ignore", "one.py"]), "always");
    assert_eq!(world.run("python3.14", json!(["one.py"]), "deny_always").await.1.len(), 1);
    assert!(world.blocked("python3.14", json!(["one.py", "x"])).await);
    assert!(world.blocked("python3.14", json!(["-W", "ignore", "one.py"])).await);
    assert!(world.ran().is_empty(), "nothing ran");
    // A chat that others write in asks, whatever was saved.
    std::fs::write(world.root.join("three.py"), "# three\n").unwrap();
    world.save_exact("python3.14", json!(["three.py"]), "always");
    world.ws.write().chat_mut("chat").unwrap().extra.put("hostDispatch", true);
    assert_eq!(world.asks("python3.14", json!(["three.py"])).await, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_deny_holds_when_the_script_or_the_program_changes() {
    let world = world("ask");
    assert_eq!(world.run("python3.14", json!(["one.py"]), "deny_always").await.1.len(), 1);
    assert_eq!(world.run("tool", json!(["list"]), "deny_always").await.1.len(), 1);
    world.rewrite("plain", "print(1)\n");
    assert_eq!(world.run("python3.14", json!(["plain"]), "deny_always").await.1.len(), 1);
    world.ws.write().settings_mut().put("approval", "all");
    world.rewrite("one.py", "# one byte more\n");
    program(&world.bin.join("tool"), "#!/bin/sh\n# updated\nexit 0\n");
    assert!(world.blocked("python3.14", json!(["one.py"])).await, "the script changed");
    assert!(world.blocked("tool", json!(["list"])).await, "the program was updated");
    // By a link, behind an option, and with more arguments.
    std::os::unix::fs::symlink(world.root.join("one.py"), world.root.join("link.py")).unwrap();
    assert!(world.blocked("python3.14", json!(["link.py", "--more"])).await, "a link");
    assert!(world.blocked("python3.14", json!(["-W", "ignore", "one.py"])).await, "behind an option");
    assert!(world.blocked("python3.14", json!(["-W", "ignore", "plain"])).await, "a script with no ending");
    // By a second name for the same file, and on a Mac by other capitals, which its disk takes for the same.
    std::fs::hard_link(world.root.join("one.py"), world.root.join("same.py")).unwrap();
    assert!(world.blocked("python3.14", json!(["same.py"])).await, "a second name");
    if cfg!(target_os = "macos") {
        assert!(world.blocked("python3.14", json!(["ONE.py"])).await, "other capitals");
        assert!(world.blocked("TOOL", json!(["list"])).await, "other capitals of the program");
    }
    assert!(world.ran().is_empty(), "nothing ran");
    // Another script is another matter.
    assert!(!world.blocked("python3.14", json!(["two.py"])).await);
    assert_eq!(world.ran(), ["env_exec"], "it ran");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_allowed_after_its_deny_in_0_18_3_stays_allowed() {
    let world = world("ask");
    let later = || std::thread::sleep(Duration::from_millis(5));
    // Denied, then changed: 0.18.3 asked again, and the answer was Always.
    world.save_any_arguments("python3.14", json!(["one.py"]), "deny");
    world.rewrite("one.py", "# changed\n");
    later();
    world.save_any_arguments("python3.14", json!(["one.py"]), "always");
    assert_eq!(world.asks("python3.14", json!(["one.py", "--more"])).await, 0, "it runs");
    assert_eq!(world.ran(), ["env_exec"]);
    world.rewrite("one.py", "# changed again\n");
    assert_eq!(world.asks("python3.14", json!(["one.py"])).await, 1, "a changed file asks, as in 0.18.3");
    // The same for an exact command, and only for that one.
    world.save_any_arguments("python3.14", json!(["two.py"]), "deny");
    later();
    world.save_exact("python3.14", json!(["-W", "ignore", "two.py"]), "always");
    assert_eq!(world.asks("python3.14", json!(["-W", "ignore", "two.py"])).await, 0, "the exact command runs");
    assert!(world.blocked("python3.14", json!(["-W", "default", "two.py"])).await, "another one doesn't");
    world.rewrite("two.py", "# changed\n");
    assert!(world.blocked("python3.14", json!(["two.py"])).await, "nor does the script itself");
    // A deny given after all that counts again, whatever was allowed before.
    later();
    assert_eq!(world.run("python3.14", json!(["one.py"]), "deny_always").await.1.len(), 1);
    world.rewrite("one.py", "# and again\n");
    assert!(world.blocked("python3.14", json!(["one.py"])).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_choice_replaces_the_one_for_the_files_older_contents() {
    let world = world("ask");
    for text in ["# first\n", "# second\n", "# third\n"] {
        world.rewrite("one.py", text);
        assert_eq!(world.run("python3.14", json!(["one.py"]), "remember").await.1.len(), 1, "{text}");
        assert_eq!(world.kept().len(), 1, "{:?}", world.kept());
    }
    // What an older entry covered asks again.
    world.rewrite("one.py", "# first\n");
    assert_eq!(world.asks("python3.14", json!(["one.py"])).await, 1);
    // A choice saved before the file was recorded on it is told by its words.
    let labelled = json!({"botId": "pip", "credentialId": world.key, "operation": "env_exec", "level": "always",
        "destination": "exec:/x@sha256:0123456789abcdef:0123456789abcdef",
        "destinationLabel": format!("{} with python3.14, any arguments [API_KEY]", world.path("two.py"))});
    world.grants.lock().unwrap().set_grant(&labelled).unwrap();
    assert_eq!(world.kept().len(), 2, "another script stays");
    assert_eq!(world.run("python3.14", json!(["two.py"]), "today").await.1.len(), 1);
    assert_eq!(world.kept().len(), 3, "0.18.3 kept no word of the options, so its choice stays: {:?}", world.kept());
    // Another variable is another choice.
    let variable = json!({"destination": world.bin.join("python3.14").to_string_lossy(), "args": ["one.py"], "envVar": "OTHER_KEY", "cwd": world.path("")});
    assert_eq!(world.used("env_exec", variable, "remember").await.1.len(), 1);
    assert_eq!(world.kept().len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_card_says_a_script_changed_only_when_its_contents_did() {
    let world = world("ask");
    let warned = |cards: &[Value]| cards[0].text("detail").unwrap().contains("the script changed since you allowed it");
    assert_eq!(world.run("python3.14", json!(["one.py"]), "remember").await.1.len(), 1);
    // Another option for the interpreter asks, and the file is as it was.
    let (_, cards) = world.run("python3.14", json!(["-u", "one.py"]), "deny").await;
    assert!(!warned(&cards), "{:?}", cards[0].text("detail"));
    assert_eq!(world.run("python3.14", json!(["-u", "one.py"]), "remember").await.1.len(), 1);
    world.rewrite("one.py", "# changed\n");
    let (_, cards) = world.run("python3.14", json!(["one.py"]), "remember").await;
    assert!(warned(&cards));
    // Allowed again as it is now, it is no news to another way of running it.
    let (_, cards) = world.run("python3.14", json!(["-B", "one.py"]), "deny").await;
    assert!(!warned(&cards), "{:?}", cards[0].text("detail"));
}
