//! The profile manager, the public profile and the login lookups against what the JavaScript answers
//! (`tests/generate.mjs` writes `tests/golden/profile.json`; `tests/scenarios.mjs` has the scenarios).
//!
//! A scenario names what the fakes do, and its steps are run on the manager one after the other. What every step
//! answered, the status after it, and every call the fakes saw (the profile service, the Link, the paired computers,
//! `changed` and the log) must be the same text.

use std::{path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::Engine;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_linkclient::{
    enroll::ProfileHost,
    error::{ErrorCode, LinkError},
    keys::{PairDevice, Pairing},
    profile::{ProfileAttempt, ProfileError},
    wire::{BoxFut, Fetch},
};
use bk_profile::{HostView, Local, LoginLookups, Options, ProfileManager, ProfileService, Remote, host_view, public_profile};
use parking_lot::Mutex;

struct Keys;

impl KeyStore for Keys {
    fn wrap(&self, text: &str) -> Result<String> {
        Ok(format!("sealed:{}", base64::engine::general_purpose::STANDARD.encode(text)))
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(wrapped.strip_prefix("sealed:")?).ok()?;
        Some(Secret::new(String::from_utf8(bytes).ok()?))
    }
}

/// What a scenario's fakes do, and what they were asked.
struct World {
    cfg: Mutex<Value>,
    calls: Mutex<Vec<Value>>,
}

struct Thrown {
    status: Option<u16>,
    message: String,
}

impl World {
    fn log(&self, call: Vec<Value>) {
        self.calls.lock().push(Value::Array(call));
    }

    /// The answer a fake gives for `holder.key`: a value, a throw, or the next of a list. Nothing when none is set.
    fn take(&self, holder: &[&str], key: &str) -> std::result::Result<Option<Value>, Thrown> {
        let mut cfg = self.cfg.lock();
        let mut at = &mut *cfg;
        for step in holder {
            at = &mut at[*step];
        }
        let Some(slot) = at.as_object_mut().and_then(|object| object.get_mut(key)) else { return Ok(None) };
        let mut answer = slot.clone();
        if let Some(list) = slot.get_mut("seq").and_then(Value::as_array_mut) {
            answer = if list.len() > 1 { list.remove(0) } else { list[0].clone() };
        }
        if let Some(thrown) = answer.get("throw").filter(|_| answer.is_object()) {
            return Err(Thrown { status: thrown.whole("status").map(|status| status as u16), message: thrown.text("message").unwrap_or_default().to_owned() });
        }
        Ok(Some(answer))
    }

    fn local_descriptor(&self) -> Value {
        let cfg = self.cfg.lock();
        let local = cfg.at("local");
        let key = match local.at("status").at("serverKey") {
            Value::Null => local.at("storeKey").clone(),
            key => key.clone(),
        };
        json!({"serverId": local.at("status").at("serverId"), "serverKey": key, "name": local.at("status").at("name"), "hosts": local.at("hosts")})
    }
}

fn defaulted(name: &str) -> Value {
    match name {
        "start" => json!({"id": "attempt_1", "verifier": "verifier-1", "code": "123456"}),
        "finish" => Value::Null,
        "home" => json!({"profile": {"id": "profile-1"}, "hosts": [], "devices": [], "pending": []}),
        "proof" => json!("ticket-1"),
        _ => json!({}),
    }
}

struct Api(Arc<World>);

impl Api {
    async fn call(&self, name: &str, args: Vec<Value>) -> std::result::Result<Value, ProfileError> {
        let mut logged = vec![json!(name)];
        logged.extend(args);
        self.0.log(logged);
        tokio::task::yield_now().await;
        match self.0.take(&["api"], name) {
            Ok(Some(answer)) => Ok(answer),
            Ok(None) => Ok(defaulted(name)),
            Err(thrown) => Err(ProfileError { status: thrown.status.unwrap_or(0), message: thrown.message }),
        }
    }
}

#[async_trait]
impl ProfileService for Api {
    async fn start(&self, label: &str) -> std::result::Result<ProfileAttempt, ProfileError> {
        let answer = self.call("start", vec![json!(label)]).await?;
        let field = |key: &str| answer.text(key).unwrap_or_default().to_owned();
        Ok(ProfileAttempt { id: field("id"), verifier: field("verifier"), url: String::new(), code: field("code") })
    }
    async fn finish(&self, attempt: &ProfileAttempt) -> std::result::Result<Option<Value>, ProfileError> {
        let answer = self.call("finish", vec![json!({"id": attempt.id, "verifier": attempt.verifier})]).await?;
        Ok(Some(answer).filter(|answer| !answer.is_null()))
    }
    async fn home(&self, token: &str) -> std::result::Result<Value, ProfileError> {
        self.call("home", vec![json!(token)]).await
    }
    async fn update(&self, token: &str, name: &str, avatar: Option<&str>) -> std::result::Result<Value, ProfileError> {
        self.call("update", vec![json!(token), json!(name), json!(avatar)]).await
    }
    async fn delete_account(&self, token: &str, confirmation_email: &str) -> std::result::Result<Value, ProfileError> {
        self.call("deleteAccount", vec![json!(token), json!(confirmation_email)]).await
    }
    async fn approve(&self, token: &str, id: &str, code: &str) -> std::result::Result<Value, ProfileError> {
        self.call("approve", vec![json!(token), json!(id), json!(code)]).await
    }
    async fn revoke(&self, token: &str, device_id: &str) -> std::result::Result<Value, ProfileError> {
        self.call("revoke", vec![json!(token), json!(device_id)]).await
    }
    async fn put_host(&self, token: &str, host: &ProfileHost) -> std::result::Result<Value, ProfileError> {
        self.call("putHost", vec![json!(token), host_json(host)]).await
    }
    async fn remove_host(&self, token: &str, server_id: &str) -> std::result::Result<Value, ProfileError> {
        self.call("removeHost", vec![json!(token), json!(server_id)]).await
    }
    async fn proof(
        &self,
        token: &str,
        purpose: &str,
        server_id: &str,
        server_key: &str,
        public_key: Option<&str>,
    ) -> std::result::Result<String, ProfileError> {
        let mut args = vec![json!(token), json!(purpose), json!(server_id), json!(server_key)];
        args.extend(public_key.map(|key| json!(key)));
        Ok(self.call("proof", args).await?.as_str().unwrap_or_default().to_owned())
    }
}

fn host_json(host: &ProfileHost) -> Value {
    let mut view = json!({"serverId": host.server_id, "serverKey": host.server_key, "name": host.name, "hosts": host.hosts});
    if host.member == Some(true) {
        view.put("member", true);
    }
    view
}

struct Link(Arc<World>);

#[async_trait]
impl Local for Link {
    fn status(&self) -> Value {
        self.0.cfg.lock().at("local").at("status").clone()
    }
    fn server_key(&self) -> String {
        self.0.cfg.lock().at("local").text("storeKey").unwrap_or_default().to_owned()
    }
    fn hosts(&self) -> Vec<String> {
        self.0.cfg.lock().at("local").texts("hosts").into_iter().map(str::to_owned).collect()
    }
    async fn set_enabled(&self, on: bool) -> Result<()> {
        self.0.log(vec![json!("setEnabled"), json!(on)]);
        tokio::task::yield_now().await;
        if let Err(thrown) = self.0.take(&["local"], "setEnabled") {
            return Err(Error::new(thrown.message));
        }
        let mut cfg = self.0.cfg.lock();
        let status = &mut cfg["local"]["status"];
        status.put("enabled", on);
        status.put("listening", on);
        Ok(())
    }
    async fn bind_owner_profile(&self, ticket: &str) -> Result<Value> {
        self.0.log(vec![json!("bindOwnerProfile"), json!(ticket)]);
        tokio::task::yield_now().await;
        match self.0.take(&["local"], "bind") {
            Ok(Some(answer)) if !answer.is_null() => Ok(answer),
            Ok(_) => Ok(self.0.local_descriptor()),
            Err(thrown) => Err(Error::new(thrown.message)),
        }
    }
    async fn unbind_owner_profile(&self, expected: &Value) -> Result<Value> {
        self.0.log(vec![json!("unbindOwnerProfile"), expected.clone()]);
        tokio::task::yield_now().await;
        match self.0.take(&["local"], "unbind") {
            Ok(answer) => Ok(answer.unwrap_or_else(|| json!({}))),
            Err(thrown) => Err(Error::new(thrown.message)),
        }
    }
}

struct Paired(Arc<World>);

struct NoTransport;

#[async_trait]
impl Fetch for NoTransport {
    async fn send(&self, _request: bk_linkclient::wire::Request) -> std::result::Result<bk_linkclient::wire::Response, bk_linkclient::error::Failure> {
        Err(bk_linkclient::error::Failure::Cancelled)
    }
}

#[async_trait]
impl Remote for Paired {
    fn list(&self) -> Vec<String> {
        self.0.cfg.lock().at("remote").texts("ids").into_iter().map(str::to_owned).collect()
    }
    fn profile_descriptor(&self, id: &str) -> Result<HostView> {
        let found = self.0.cfg.lock().at("remote").at("descriptors").at(id).clone();
        host_view(&found).ok_or_else(|| Error::new("That computer is no longer paired."))
    }
    async fn bind_profile(&self, id: &str, ticket: &str) -> Result<Value> {
        self.0.log(vec![json!("bindProfile"), json!(id), json!(ticket)]);
        tokio::task::yield_now().await;
        match self.0.take(&["remote", "bind"], id) {
            Ok(Some(answer)) => Ok(answer),
            Ok(None) => Ok(self.0.cfg.lock().at("remote").at("descriptors").at(id).clone()),
            Err(thrown) => Err(Error::new(thrown.message)),
        }
    }
    fn drop_profile_bound(&self) -> usize {
        self.0.log(vec![json!("dropProfileBound")]);
        0
    }
    fn transport(&self) -> Arc<dyn Fetch> {
        Arc::new(NoTransport)
    }
    fn adopt_pairing(&self, pairing: Pairing, name: &str, member: bool) -> Result<Value> {
        let mut options = json!({"name": name});
        if member {
            options.put("member", true);
        }
        self.0.log(vec![json!("adoptPairing"), serde_json::to_value(&pairing)?, options]);
        let mut answer = json!({"id": pairing.server_id, "name": name});
        if member {
            answer.put("member", true);
        }
        Ok(answer)
    }
    async fn connect(
        &self,
        target: &ProfileHost,
        device: &PairDevice,
        issue: &(dyn Fn(String) -> BoxFut<'static, std::result::Result<String, String>> + Send + Sync),
    ) -> std::result::Result<Pairing, LinkError> {
        self.0.log(vec![json!("connect"), host_json(target), serde_json::to_value(device).unwrap_or(Value::Null)]);
        tokio::task::yield_now().await;
        let ticket = issue("pubkey-1".to_owned()).await.map_err(|message| LinkError::new(ErrorCode::Offline, message))?;
        self.0.log(vec![json!("ticket"), json!(ticket)]);
        if let Err(thrown) = self.0.take(&["remote"], "connect") {
            return Err(LinkError::new(ErrorCode::Protocol, thrown.message));
        }
        Ok(Pairing {
            server_id: target.server_id.clone(),
            server_key: target.server_key.clone(),
            device_id: "dev-9".into(),
            secret_key: "secret-9".into(),
            hosts: target.hosts.clone(),
            name: target.name.clone(),
            member: None,
            presence_tag: None,
            extra: Map::new(),
        })
    }
}

fn open(world: &Arc<World>, file: &Path, protect: bool) -> Arc<ProfileManager> {
    let cfg = world.cfg.lock().clone();
    let (changed, logged) = (world.clone(), world.clone());
    let workspace = cfg.yes("workspace");
    let device: PairDevice = serde_json::from_value(cfg.at("device").clone()).expect("a device");
    ProfileManager::open(Options {
        file: Some(file.to_path_buf()),
        protect: protect.then(|| Arc::new(Keys) as Arc<dyn KeyStore>),
        api: Arc::new(Api(world.clone())),
        local: (!cfg.at("local").is_null()).then(|| Arc::new(Link(world.clone())) as Arc<dyn Local>),
        remote: (!cfg.at("remote").is_null()).then(|| Arc::new(Paired(world.clone())) as Arc<dyn Remote>),
        workspace: Box::new(move || workspace),
        device,
        changed: Box::new(move || changed.log(vec![json!("changed")])),
        log: Box::new(move |line| logged.log(vec![json!("log"), json!(line)])),
    })
    .expect("a profile")
}

fn view_of<T>(answer: Result<Option<T>>, show: impl Fn(T) -> Value) -> Result<Value> {
    answer.map(|answer| answer.map_or(Value::Null, show))
}

async fn run_step(world: &Arc<World>, file: &Path, manager: &mut Arc<ProfileManager>, protect: &mut bool, step: &Value) -> Value {
    let args = step.list("args");
    let arg = |at: usize| args.get(at).cloned().unwrap_or(Value::Null);
    let answered: Result<Value> = match step.text("call").unwrap_or_default() {
        "status" => Ok(manager.status(arg(0).truthy("existing"))),
        "token" => Ok(json!(manager.token())),
        "pendingUrl" => Ok(json!(manager.pending_url())),
        "start" => manager.start(arg(0).as_str()).await,
        "finish" => view_of(manager.finish().await, |value| value),
        "home" => view_of(manager.home().await, |value| value),
        "refresh" => manager.refresh(arg(0).get("retry") != Some(&Value::Bool(false))).await,
        "optOut" => manager.opt_out().await,
        "signOut" => manager.sign_out().await,
        "deleteAccount" => manager.delete_account(&arg(0)).await,
        "update" => manager.update(&arg(0), &arg(1)).await,
        "noteLocalLinkSetting" => manager.note_local_link_setting(arg(0) == Value::Bool(true)),
        "markMigrationPrompted" => manager.mark_migration_prompted(),
        "approve" => manager.approve(&arg(0), &arg(1)).await,
        "revoke" => manager.revoke(&arg(0)).await,
        "ensureLocalHost" => view_of(manager.ensure_local_host(arg(0).flag("existing")).await, |host| host.to_value()),
        "disconnectLocal" => view_of(manager.disconnect_local().await, |value| value),
        "reconnectLocal" => view_of(manager.reconnect_local().await, |host| host.to_value()),
        "bindRemote" => view_of(manager.bind_remote(arg(0).as_str().unwrap_or_default(), None).await, |host| host.to_value()),
        "bindAll" => manager.bind_all().await.map(|done| json!(done)),
        "connect" => manager.connect(&js::string(&arg(0))).await,
        "file" => {
            let kept: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("a file")).expect("json");
            Ok(match kept.text("protected") {
                Some(wrapped) => json!({"kept": {"protected": Keys.unwrap(wrapped).map(|text| text.expose().to_owned())}}),
                None => json!({"kept": kept}),
            })
        }
        "reopen" => {
            if let Some(next) = step.flag("protect") {
                *protect = next;
            }
            *manager = open(world, file, *protect);
            Ok(Value::Null)
        }
        "set" => {
            let path: Vec<&str> = step.texts("path");
            let mut cfg = world.cfg.lock();
            let mut at = &mut *cfg;
            for key in &path[..path.len() - 1] {
                at = &mut at[*key];
            }
            at[path[path.len() - 1]] = step.at("value").clone();
            Ok(Value::Null)
        }
        other => panic!("a step that is not known: {other}"),
    };
    match answered {
        Ok(result) => json!({"result": result}),
        Err(error) => json!({"error": error.message()}),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_manager_answers_as_the_javascript_does() {
    let golden: Value = serde_json::from_str(include_str!("golden/profile.json")).expect("the golden file");
    let mut steps_run = 0;
    for scenario in golden.list("scenarios") {
        let name = scenario.text("name").unwrap_or_default();
        let dir = tempfile::tempdir().expect("a folder");
        let file = dir.path().join("profile.json");
        let world = Arc::new(World { cfg: Mutex::new(scenario.clone()), calls: Mutex::new(Vec::new()) });
        let mut protect = scenario.yes("protect");
        if let Some(initial) = scenario.text("initial") {
            if initial == "SAVED" {
                let wrapped = Keys.wrap(&js::stringify(scenario.at("saved"))).expect("wrapped");
                std::fs::write(&file, js::stringify(&json!({"protected": wrapped})) + "\n").expect("a file");
            } else {
                std::fs::write(&file, initial).expect("a file");
            }
        }
        let mut manager = open(&world, &file, protect);
        let existing = scenario.yes("existing");
        let expected = scenario.list("outcome");
        for (at, step) in scenario.list("steps").iter().enumerate() {
            let mut answered = if step.text("call") == Some("parallel") {
                let work = step.list("steps").iter().map(|step| {
                    let (world, file, mut manager, mut protect) = (world.clone(), file.clone(), manager.clone(), protect);
                    let step = step.clone();
                    async move { run_step(&world, &file, &mut manager, &mut protect, &step).await }
                });
                json!({"results": futures_util::future::join_all(work).await})
            } else {
                run_step(&world, &file, &mut manager, &mut protect, step).await
            };
            answered.put("status", manager.status(existing));
            answered.put("calls", std::mem::take(&mut *world.calls.lock()));
            assert_eq!(js::stringify(&answered), js::stringify(&expected[at]), "{name}: step {at} ({})", js::stringify(step));
            steps_run += 1;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        let late = json!({"late": std::mem::take(&mut *world.calls.lock())});
        assert_eq!(js::stringify(&late), js::stringify(expected.last().expect("a last entry")), "{name}: what ran on after the last step");
    }
    println!("{steps_run} steps");
    assert!(steps_run > 200);
}

/// Here the Rust host does more than the JavaScript one, which writes over a sign-in that a locked keychain or a trial can't open.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_does_not_open_is_written_over_only_by_the_next_sign_in() {
    let golden: Value = serde_json::from_str(include_str!("golden/profile.json")).expect("the golden file");
    let signs_in = golden
        .list("scenarios")
        .iter()
        .find(|scenario| scenario.yes("protect") && scenario.list("steps").iter().any(|step| step.text("call") == Some("finish")));
    let world = Arc::new(World { cfg: Mutex::new(signs_in.expect("a scenario").clone()), calls: Mutex::new(Vec::new()) });
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("profile.json");
    let locked = "{\"protected\":\"locked-with-another-key\"}\n";
    std::fs::write(&file, locked).expect("a file");
    let kept = || std::fs::read_to_string(&file).expect("a file");
    for protect in [true, false] {
        let manager = open(&world, &file, protect);
        manager.mark_migration_prompted().expect("noted");
        manager.note_local_link_setting(false).expect("noted");
        manager.opt_out().await.expect("noted");
        assert_eq!(kept(), locked, "with a keychain: {protect}");
    }
    let manager = open(&world, &file, true);
    manager.start(None).await.expect("a sign-in begins");
    manager.finish().await.expect("signed in");
    assert!(manager.token().is_some());
    let saved: Value = serde_json::from_str(&kept()).expect("JSON");
    assert!(Keys.unwrap(saved.text("protected").expect("wrapped")).is_some(), "the new sign-in is kept");
}

#[test]
fn the_public_profile_is_the_javascripts() {
    let golden: Value = serde_json::from_str(include_str!("golden/profile.json")).expect("the golden file");
    for case in golden.list("sessions") {
        let session = case.at("session");
        let session = if session == &json!("undefined") { &Value::Null } else { session };
        assert_eq!(js::stringify(&public_profile(session).unwrap_or(Value::Null)), js::stringify(case.at("view")), "{}", js::stringify(session));
    }
}

#[tokio::test(start_paused = true)]
async fn the_login_lookups_answer_as_the_javascript_does() {
    let golden: Value = serde_json::from_str(include_str!("golden/profile.json")).expect("the golden file");
    let steps = golden.list("lookups");
    let find = Arc::new(LoginLookups::default());
    let normal = |list: Vec<Value>| list.into_iter().map(|mut entry| entry.put("id", "#")).count();
    let _ = normal;
    let mut waiting = Vec::new();
    for i in 0..8 {
        let (find, chat) = (find.clone(), json!(format!("chat-{i}")));
        let origin = if i % 2 == 1 { json!(format!("https://site{i}.example")) } else { json!({"origin": i}) };
        waiting.push(tokio::spawn(async move { find.find(&chat, &origin).await }));
    }
    tokio::task::yield_now().await;
    let requests = |find: &LoginLookups| {
        find.requests()
            .into_iter()
            .map(|mut request| {
                request.put("id", "#");
                request
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(js::stringify(&json!(requests(&find))), js::stringify(steps[0].at("requests")));
    let ninth = find.find(&json!("chat-9"), &json!("https://nine.example")).await.expect_err("busy");
    assert_eq!(ninth.message(), steps[1].text("error").unwrap_or_default());
    let ids: Vec<String> = find.requests().iter().map(|request| request.text("id").unwrap_or_default().to_owned()).collect();
    find.answer("nope", &json!([]));
    find.answer(&ids[0], &json!("not a list"));
    assert_eq!(find.requests().len() as i64, steps[2].whole("count").unwrap_or(-1));
    find.answer(
        &ids[0],
        &json!([{"id": "1", "name": "Site", "kind": "login", "extra": "dropped", "username": null, "hasTotp": false, "aliases": ["a"], "secret": "x"}, null, "text", 5,
            {"manager": "m", "vaultId": "v", "itemId": "i", "fieldId": "f", "copied": true, "linked": false, "website": "w", "source": "s"}, {}]),
    );
    find.answer(&ids[0], &json!([{"id": "late"}]));
    find.answer(&ids[1], &json!([]));
    for (i, id) in ids.iter().enumerate().skip(2) {
        find.answer(id, &json!([{"id": format!("x{i}")}]));
    }
    let mut answers = Vec::new();
    for task in waiting {
        answers.push(match task.await.expect("a task") {
            Ok(list) => json!({"ok": list}),
            Err(error) => json!({"error": error.message()}),
        });
    }
    assert_eq!(js::stringify(&json!(answers)), js::stringify(steps[3].at("answers")));
    tokio::task::yield_now().await;
    assert_eq!(find.requests().len() as i64, steps[4].whole("count").unwrap_or(-1));
    let slow = LoginLookups::default();
    let started = tokio::time::Instant::now();
    let error = slow.find(&json!("c"), &json!("o")).await.expect_err("nobody answers");
    assert_eq!(error.message(), steps[5].text("error").unwrap_or_default());
    assert_eq!(started.elapsed().as_secs() as i64, steps[5].whole("waited").unwrap_or(-1));
    assert_eq!(slow.requests().len() as i64, steps[6].whole("count").unwrap_or(-1));
}
