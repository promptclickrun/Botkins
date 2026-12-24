//! The GitHub part of the host: what it keeps, the calls of the apps, and what the workflows ask of it.
//!
//! Follows the `workflowGithub*` and `githubAgent*` handlers of desktop/desktop/runtime.mjs, the GitHub parts of
//! desktop/desktop/workflows.mjs (the timers, the cursors, the relay state) and `GithubAgentManager`. The ingress of deliveries is in
//! [`crate::ingress`], the answering of mentions in [`crate::mentions`], the polling in [`crate::polling`].

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, time};
use bk_core::{BoxFuture, Feature, Registry, Workspace};
use bk_state::{Docs, State};
use bk_workflows::{
    Workflows,
    collab::{AskModel, Failure, Github, GithubOutput},
};
use parking_lot::{Mutex, RwLock};
use tokio::task::JoinHandle;

use crate::{
    agent::{self, AGENT},
    auth::GithubAuth,
    events::normalize_github_trigger_config,
    gh::{GhExec, SystemGh},
    jsx::or_empty,
    ledger::{self, Cursor},
    mentions::{EngineRunner, MentionRunner},
    output::{GithubClient, OutputError, RestClient, RestOptions, Step, WorkspaceActions, execute_github_output_node, redact_secrets},
    poll::{GhPoller, Poller},
    relay::{GithubRelay, NoRelay},
};

/// Tells the owner something: the key of the notice, its title and its text. The reminders of the host show it.
pub type Notice = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

/// What can be put in place of what the host brings: the relay, the writes to GitHub, the poller, the runner of mention turns.
pub(crate) struct Parts {
    pub relay: Arc<dyn GithubRelay>,
    pub client: Arc<dyn GithubClient>,
    /// Whether `client` is the one this crate made (and so is made again when the relay or the address changes).
    pub own_client: bool,
    pub poller: Arc<dyn Poller>,
    pub runner: Arc<dyn MentionRunner>,
    pub notice: Option<Notice>,
    pub api_base: String,
}

/// What changes while the host runs.
#[derive(Default)]
pub(crate) struct Inner {
    /// The triggers (`workflow:node`) that are being looked at now.
    pub polling: HashSet<String>,
    pub last_poll: HashMap<String, i64>,
    pub cursors: HashMap<String, Cursor>,
    pub relay_connected: bool,
    pub lost_at: Option<i64>,
    /// `repository|object` → when a mention was answered with a reaction.
    pub acked: HashMap<String, i64>,
    /// The deliveries that are being worked on at this moment.
    pub in_flight: HashSet<String>,
    /// The mentions seen, the newest last (500 at most).
    pub seen_mentions: VecDeque<String>,
    /// The installation the owner is disconnecting: not a revocation to warn about.
    pub own_unbind: Option<i64>,
    pub timer: Option<JoinHandle<()>>,
    /// Test seam: how many more writes of a delivery are made before the host "dies".
    pub crash_after: Option<usize>,
}

/// GitHub in the host.
pub struct GithubFeature {
    pub(crate) me: Weak<GithubFeature>,
    pub(crate) ws: Weak<Workspace>,
    pub(crate) workflows: Weak<Workflows>,
    /// The sign-in of `gh`, for the triggers' polling and the catalogs.
    pub auth: Arc<GithubAuth>,
    pub(crate) gh: Arc<dyn GhExec>,
    pub(crate) parts: RwLock<Parts>,
    pub(crate) inner: Mutex<Inner>,
    /// The logins of Botkins' own bots, whose events never start the workflow that wrote them.
    pub(crate) bot_logins: Vec<Value>,
}

/// Puts GitHub in the host and gives it to workflows. `workflows` is what [`bk_workflows::install`] gave.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, workflows: &Arc<Workflows>) -> Arc<GithubFeature> {
    install_with(ws, registry, workflows, Arc::new(SystemGh::default()))
}

/// [`install`], with a stand-in for `gh`.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, workflows: &Arc<Workflows>, gh: Arc<dyn GhExec>) -> Arc<GithubFeature> {
    let auth = GithubAuth::new(gh.clone());
    let me = Arc::new_cyclic(|me: &Weak<GithubFeature>| {
        let relay: Arc<dyn GithubRelay> = Arc::new(NoRelay);
        let api_base = crate::output::API_BASE.to_owned();
        let client = make_client(ws, &relay, &gh, &auth, &api_base);
        GithubFeature {
            me: me.clone(),
            ws: Arc::downgrade(ws),
            workflows: Arc::downgrade(workflows),
            auth: auth.clone(),
            gh: gh.clone(),
            parts: RwLock::new(Parts {
                relay,
                client,
                own_client: true,
                poller: Arc::new(GhPoller::new(auth.clone())),
                runner: Arc::new(EngineRunner),
                notice: None,
                api_base,
            }),
            inner: Mutex::new(Inner::default()),
            bot_logins: vec![Value::String(agent::DEFAULT_AGENT_SLUG.into())],
        }
    });
    ws.add_feature(me.clone());
    workflows.set_github(me.clone());
    me.register(registry);
    me
}

fn make_client(ws: &Arc<Workspace>, relay: &Arc<dyn GithubRelay>, gh: &Arc<dyn GhExec>, auth: &Arc<GithubAuth>, api_base: &str) -> Arc<dyn GithubClient> {
    let weak = Arc::downgrade(ws);
    // The app must be the author of every write on a repository that is bound to it.
    let requires_app = Arc::new(move |repo: &str| {
        let Some(ws) = weak.upgrade() else { return false };
        let state = ws.read();
        let agent = state.key(AGENT);
        let lower = repo.to_lowercase();
        agent.at("repos").at(&lower).at("answerMentions").as_bool() == Some(true)
            || agent.list("installations").iter().any(|inst| inst.list("repos").iter().any(|name| name.as_str() == Some(lower.as_str())))
    });
    let mut options = RestOptions::new(relay.clone(), gh.clone(), requires_app);
    options.api_base = api_base.to_owned();
    options.catalog = Some(auth.clone());
    match RestClient::new(options) {
        Ok(client) => Arc::new(client),
        Err(_) => Arc::new(Unavailable),
    }
}

/// The client of a host whose TLS roots could not be loaded: every write is refused with the reason.
struct Unavailable;

impl GithubClient for Unavailable {
    fn list_labels(&self, _repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        Box::pin(async { Err(OutputError::plain("GitHub could not be reached.")) })
    }
    fn list_assignees(&self, _repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        Box::pin(async { Err(OutputError::plain("GitHub could not be reached.")) })
    }
    fn add_reaction(&self, _repo: &str, _reaction: crate::output::Reaction) -> BoxFuture<std::result::Result<crate::output::Reacted, OutputError>> {
        Box::pin(async { Err(OutputError::plain("GitHub could not be reached.")) })
    }
    fn execute_action(&self, _spec: crate::output::ActionSpec) -> BoxFuture<std::result::Result<crate::output::ActionResult, OutputError>> {
        Box::pin(async { Err(OutputError::plain("GitHub could not be reached.")) })
    }
}

impl GithubFeature {
    pub(crate) fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    pub(crate) fn workflows(&self) -> Result<Arc<Workflows>> {
        self.workflows.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    pub(crate) fn relay(&self) -> Arc<dyn GithubRelay> {
        self.parts.read().relay.clone()
    }

    pub(crate) fn client(&self) -> Arc<dyn GithubClient> {
        self.parts.read().client.clone()
    }

    pub(crate) fn api_base(&self) -> String {
        self.parts.read().api_base.clone()
    }

    /// The workflows as the state keeps them.
    pub(crate) fn all_workflows(&self) -> Vec<Value> {
        self.ws().map(|ws| ws.read().docs(Docs::Workflows).to_vec()).unwrap_or_default()
    }

    /// Puts in the relay: the bridge to the computer's connection with it.
    pub fn set_relay(&self, relay: Arc<dyn GithubRelay>) {
        let mut parts = self.parts.write();
        parts.relay = relay;
        self.remake_client(&mut parts);
    }

    /// Puts in another address for GitHub's API (for a test's own server, or an enterprise host).
    pub fn set_api_base(&self, api_base: &str) {
        let mut parts = self.parts.write();
        parts.api_base = api_base.trim_end_matches('/').to_owned();
        self.remake_client(&mut parts);
    }

    /// Puts in another client for the writes of workflows.
    pub fn set_client(&self, client: Arc<dyn GithubClient>) {
        let mut parts = self.parts.write();
        parts.client = client;
        parts.own_client = false;
    }

    /// Puts in another poller of repositories.
    pub fn set_poller(&self, poller: Arc<dyn Poller>) {
        self.parts.write().poller = poller;
    }

    /// Puts in another way to run a mention's turn.
    pub fn set_runner(&self, runner: Arc<dyn MentionRunner>) {
        self.parts.write().runner = runner;
    }

    /// Puts in what tells the owner something (the reminders' notice).
    pub fn set_notice(&self, notice: Notice) {
        self.parts.write().notice = Some(notice);
    }

    fn remake_client(&self, parts: &mut Parts) {
        if !parts.own_client {
            return;
        }
        if let Some(ws) = self.ws.upgrade() {
            parts.client = make_client(&ws, &parts.relay, &self.gh, &self.auth, &parts.api_base);
        }
    }

    /// The repositories the workflows watch, and where mentions are answered: what the relay is subscribed to.
    pub fn subscribed_repos(&self) -> Vec<String> {
        let Ok(ws) = self.ws() else { return Vec::new() };
        let mut merged = ledger::collect_enabled_github_repos(&self.all_workflows());
        merged.extend(agent::mention_enabled_repos(&ws.read()));
        merged.sort();
        merged.dedup();
        merged.truncate(100);
        merged
    }

    fn tell_notice(&self) -> impl FnMut(&str, &str, &str) + '_ {
        let notice = self.parts.read().notice.clone();
        move |key, title, body| {
            if let Some(notice) = &notice {
                notice(key, title, body);
            }
        }
    }

    // ── what the apps are shown ─────────────────────────────────────────────────────────────────

    /// What Settings › GitHub shows. It holds no token.
    pub fn agent_status(&self) -> Result<Value> {
        let ws = self.ws()?;
        let connected = self.relay().is_connected();
        let watched = ledger::collect_enabled_github_repos(&self.all_workflows()).len();
        let mut state = ws.write();
        Ok(agent::status(&mut state, connected, watched))
    }

    /// Takes in the installations the relay pushed or gave.
    pub fn sync_installations(&self, info: &Value) -> Result<Value> {
        let ws = self.ws()?;
        let own = self.inner.lock().own_unbind;
        {
            let mut notify = self.tell_notice();
            let mut state = ws.write();
            agent::sync_installations(&mut state, info, time::now_ms(), own, &mut notify);
        }
        self.notify_repos_changed();
        self.agent_status()
    }

    /// Tells the relay which repositories to send, and looks again at what is to be polled.
    pub(crate) fn notify_repos_changed(&self) {
        let repos = self.subscribed_repos();
        self.relay().repos_changed(&repos);
        self.reschedule();
    }

    fn set_settings(&self, patch: &Value) -> Result<Value> {
        let ws = self.ws()?;
        let allow = {
            let mut state = ws.write();
            agent::set_settings(&mut state, patch)
        };
        self.relay().user_token_fallback_changed(allow);
        self.agent_status()
    }

    fn set_repo(&self, repo: &Value, patch: &Value) -> Result<Value> {
        let ws = self.ws()?;
        {
            let mut state = ws.write();
            let bots: Vec<Value> = state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect();
            agent::set_repo_config(&mut state, repo, patch, &bots).map_err(Error::new)?;
        }
        self.notify_repos_changed();
        self.agent_status()
    }

    async fn install_url(&self) -> Result<Value> {
        let slug = {
            let ws = self.ws()?;
            let state = ws.read();
            agent::app_slug(&state)
        };
        self.relay().create_install_url(&slug).await
    }

    /// Asks the relay which installations this computer has. A relay that can't say changes nothing.
    pub async fn ask_installations(&self) {
        if let Err(error) = self.refresh().await {
            tracing::debug!("GitHub installations: {}", error.message());
        }
    }

    /// The installations known from before, for a new connection with the relay.
    pub fn known_installations(&self) -> Vec<Value> {
        self.ws().map(|ws| agent::known_installations(&ws.read())).unwrap_or_default()
    }

    /// Whether a computer without an installation may show the relay the person's own sign-in.
    pub fn falls_back_to_the_person(&self) -> bool {
        self.ws().is_ok_and(|ws| agent::falls_back_to_the_person(&ws.read()))
    }

    async fn refresh(&self) -> Result<Value> {
        let answer = self.relay().list_installations().await?;
        // An answer that isn't one (relay down, a failed call) keeps the list as it was.
        if answer.truthy("ok") && answer.at("installations").is_array() {
            return self.sync_installations(&answer);
        }
        self.agent_status()
    }

    async fn unbind(&self, id: i64) -> Result<Value> {
        // The owner's own choice: not a revocation to warn about.
        self.inner.lock().own_unbind = Some(id);
        let answer = self.relay().unbind_installation(id).await?;
        if answer.truthy("ok") {
            return self.sync_installations(&json!({"installations": answer.at("installations").clone()}));
        }
        let ws = self.ws()?;
        {
            let mut state = ws.write();
            agent::ensure_github_agent_state(&mut state);
            if let Some(list) = agent::agent(&mut state).get_mut("installations").and_then(Value::as_array_mut) {
                list.retain(|inst| inst.at("installationId").as_i64() != Some(id));
            }
        }
        self.notify_repos_changed();
        self.agent_status()
    }

    // ── the relay's connection ──────────────────────────────────────────────────────────────────

    /// The relay connected or lost its connection. After a loss, the gap is noted on every trigger and what was missed is polled.
    pub fn on_relay_state(&self, connected: bool) {
        self.on_relay_state_at(connected, time::now_ms());
    }

    pub(crate) fn on_relay_state_at(&self, connected: bool, now: i64) {
        let (was_up, lost) = {
            let mut inner = self.inner.lock();
            let was_up = inner.relay_connected;
            inner.relay_connected = connected;
            if was_up && !connected {
                inner.lost_at = Some(now);
            }
            (was_up, if !was_up && connected { inner.lost_at.take() } else { None })
        };
        if was_up || !connected {
            return;
        }
        self.notify_repos_changed();
        if let Some(lost_at) = lost {
            if let Ok(ws) = self.ws() {
                let workflows = self.all_workflows();
                let mut state = ws.write();
                ledger::record_github_offline_gap(&mut state, &workflows, lost_at, now, now);
            }
            self.poll_all_enabled();
        }
    }

    /// One bounded poll of every trigger that has repositories (after the relay was away).
    pub fn poll_all_enabled(&self) {
        crate::polling::poll_all(self);
    }

    // ── workflows ask ───────────────────────────────────────────────────────────────────────────

    fn migrate_state(&self, state: &mut State) {
        ledger::ensure_github_workflow_stores(state);
        agent::ensure_github_agent_state(state);
        migrate_deprecated_handles(state);
    }
}

pattern!(OLD_BOT, r"(?i)(?-u:\b)botkins-bot(?-u:\b)");

/// Saved GitHub triggers whose mention handles name the old `@botkins-bot` get `@botkins-agent`.
fn migrate_deprecated_handles(state: &mut State) {
    for workflow in state.docs_mut(Docs::Workflows).iter_mut() {
        let Some(nodes) = workflow.get_mut("nodes").and_then(Value::as_array_mut) else { continue };
        for node in nodes {
            if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("github") {
                continue;
            }
            let Some(config) = node.get_mut("config").filter(|config| bk_base::json::truthy(config)) else { continue };
            if let Some(handle) = config.text("mentionHandle").map(str::to_owned)
                && OLD_BOT.is_match(&handle)
            {
                config.put("mentionHandle", crate::events::replace_botkins_bot(&handle));
            }
            if let Some(list) = config.get("mentionHandles").and_then(Value::as_array).cloned() {
                let mut changed = false;
                let mut next: Vec<Value> = Vec::new();
                for handle in &list {
                    let raw = js::trim(&or_empty(handle)).to_owned();
                    let bare = raw.trim_start_matches('@').to_lowercase();
                    let replaced = if bare == "botkins-bot" { "botkins-agent".to_owned() } else { bare.clone() };
                    if replaced != bare {
                        changed = true;
                    }
                    if !replaced.is_empty() && !next.iter().any(|known| known.as_str() == Some(replaced.as_str())) {
                        next.push(Value::String(replaced));
                    }
                }
                if changed {
                    config.put("mentionHandles", Value::Array(next));
                }
            }
        }
    }
}

impl Github for GithubFeature {
    fn normalize_trigger_config(&self, config: &Value) -> Value {
        normalize_github_trigger_config(config)
    }

    fn repos_changed(&self) {
        self.notify_repos_changed();
    }

    fn migrate(&self, state: &mut State) {
        self.migrate_state(state);
    }

    fn run_settled(&self, ws: &Arc<Workspace>, run: &Value) {
        if let Err(error) = self.dequeue_next_waiting(ws, run, time::now_ms()) {
            tracing::warn!("GitHub queue: {}", error.message());
        }
    }

    fn revoked(&self, state: &State, workflow: &Value) -> Option<Value> {
        let agent = state.key(AGENT);
        let status = json!({"revoked": agent.at("revoked").clone(), "installations": agent.at("installations").clone()});
        agent::workflow_github_revoked(workflow, &status)
    }

    fn output(&self, ws: &Arc<Workspace>, input: GithubOutput, model: AskModel) -> BoxFuture<std::result::Result<Value, Failure>> {
        let ws = ws.clone();
        let client = self.client();
        Box::pin(async move {
            let store = WorkspaceActions(ws.clone());
            let scrub = {
                let ws = ws.clone();
                move |text: &str| redact_secrets(&ws.scrub(text))
            };
            let step = Step {
                workflow: &input.workflow,
                run: &input.run,
                node: &input.node,
                client: &*client,
                store: &store,
                run_model: Some(model),
                pass: input.pass,
                allow_uncertain_retry: input.allow_uncertain_retry,
                scrub: &scrub,
            };
            execute_github_output_node(step).await.map_err(OutputError::into_failure)
        })
    }
}

impl Feature for GithubFeature {
    fn migrate(&self, state: &mut State) {
        self.migrate_state(state);
    }

    fn start(&self, ws: &Arc<Workspace>) {
        {
            let mut state = ws.write();
            ledger::ensure_github_workflow_stores(&mut state);
            let mut cursors = HashMap::new();
            if let Some(stored) = state.key(ledger::CURSORS).as_object() {
                for (key, raw) in stored {
                    if let Some(cursor) = ledger::deserialize_github_cursor(raw) {
                        cursors.insert(key.clone(), cursor);
                    }
                }
            }
            self.inner.lock().cursors = cursors;
        }
        self.recover();
        self.reschedule();
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        if let Some(timer) = self.inner.lock().timer.take() {
            timer.abort();
        }
        self.auth.stop();
        Box::pin(async {})
    }
}

impl GithubFeature {
    /// What the apps call. Every `githubAgent*` call is the owner's; the team's table says so.
    fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.call("workflowGithubStatus", move |call| {
            let me = me.clone();
            async move { Ok(me.auth.status(call.args.at(0).yes("includeRepos")).await) }
        });
        let me = self.clone();
        registry.call("workflowGithubSignInStart", move |_call| {
            let me = me.clone();
            async move { me.auth.start_sign_in().await }
        });
        let me = self.clone();
        registry.call("workflowGithubSignInCancel", move |_call| {
            let me = me.clone();
            async move { Ok(me.auth.cancel_sign_in().await) }
        });
        let me = self.clone();
        registry.call("workflowGithubCatalog", move |call| {
            let me = me.clone();
            async move { Ok(me.auth.catalog(call.args.at(0)).await) }
        });
        registry.answer("workflowGithubDeliveries", |call| {
            let workflow = call.args.text(0).unwrap_or_default();
            let node = call.args.text(1);
            let mut state = call.ws.write();
            Ok(Value::Array(ledger::list_github_deliveries(&mut state, workflow, node, &json!(50))))
        });
        let me = self.clone();
        registry.answer("workflowGithubReplayLast", move |call| me.replay_last(call.args.text(0).unwrap_or_default(), call.args.text(1), call.caller.member()));
        let me = self.clone();
        registry.answer("githubAgentStatus", move |_call| me.agent_status());
        let me = self.clone();
        registry.call("githubAgentInstallUrl", move |_call| {
            let me = me.clone();
            async move { me.install_url().await }
        });
        let me = self.clone();
        registry.call("githubAgentRefresh", move |_call| {
            let me = me.clone();
            async move { me.refresh().await }
        });
        let me = self.clone();
        registry.answer("githubAgentSetRepo", move |call| me.set_repo(call.args.at(0), call.args.at(1)));
        let me = self.clone();
        registry.answer("githubAgentSetSettings", move |call| me.set_settings(call.args.at(0)));
        let me = self.clone();
        registry.call("githubAgentUnbind", move |call| {
            let me = me.clone();
            async move { me.unbind(call.args.whole(0).unwrap_or(0)).await }
        });
    }

    /// A verified delivery from the relay: the workflows are given it, then the mention answerer. A failure of the first does not
    /// keep the second from hearing it.
    pub async fn on_delivery(&self, frame: &Value) -> Value {
        let now = time::now_ms();
        if let Err(error) = self.receive_delivery(frame, now) {
            tracing::warn!("GitHub relay delivery (workflows): {}", error.message());
        }
        match self.handle_delivery(frame, now).await {
            Ok(outcome) => outcome,
            Err(error) => {
                tracing::warn!("GitHub relay delivery (mentions): {}", error.message());
                json!({"handled": false, "outcome": "failed", "reason": error.message()})
            }
        }
    }

    /// The installations the relay pushed.
    pub fn on_installations(&self, info: &Value) {
        if let Err(error) = self.sync_installations(info) {
            tracing::warn!("GitHub installations sync: {}", error.message());
        }
    }

    /// Writes the knowledge of what was done to a delivery (see the crash seam of the tests).
    pub(crate) fn crash_point(&self) -> Result<()> {
        let mut inner = self.inner.lock();
        match inner.crash_after.as_mut() {
            Some(0) => Err(Error::new("The host stopped.")),
            Some(left) => {
                *left -= 1;
                if *left == 0 { Err(Error::new("The host stopped.")) } else { Ok(()) }
            }
            None => Ok(()),
        }
    }

    /// Test seam: the host "dies" after this many more writes of a delivery's progress, and does nothing more of it.
    pub fn crash_after_writes(&self, writes: Option<usize>) {
        self.inner.lock().crash_after = writes;
    }
}
