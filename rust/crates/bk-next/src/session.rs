//! A conversation and its turns, permissions, hooks and ordered workspace events.
//! Botkins turns run in the native loop. The legacy session protocol is used only
//! by callers that explicitly supply a separate engine.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::Duration,
};

use bk_proto::session::{Added, Opened, Send as SendParams, Sent, Spec, ToolAnswer, Words};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::oneshot,
    time::{Instant, sleep, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::{
    api::{self, ApiError, CALL, segment},
    bridge::Endpoint,
    config::{self, AGENT, COMPACTION_SYSTEM},
    failure::{self, Failure, Outcome},
    gateway::Connection,
    host::{Host, Server, lock},
    liveness::{self, PROBE, QUIET_CHECK},
    registry::SessionEntry,
    rules::{Basis, NATIVE_READ_TOOLS, NATIVE_TOOLS},
    scrub::Scrubber,
    turn::{After, Ctx, Live, Turn, failure_text},
    wording::{BRAND, botkins_wording},
    workspace::Workspace,
};

#[path = "native/jobs.rs"]
pub(crate) mod jobs;
#[path = "native/mod.rs"]
mod native;
pub(crate) use native::Program;

/// Synthesized by the Rust loop for receipt-verified context. Never a live tool id.
pub(crate) const HISTORY_CALL_PREFIX: &str = "call_bk_history_";

/// How long a stopped turn waits for the engine to say that it stopped.
const STOP_WAIT: Duration = Duration::from_secs(10);
/// How long the engine may take to look at a session.
const LOOK: Duration = Duration::from_secs(15);
/// How long a turn waits for tool servers other than its own bridge to connect.
const MCP_WAIT: Duration = Duration::from_secs(10);
/// How long a tool call may wait for the engine's word of it.
const TOOL_TIME_MS: u64 = 86_400_000;
/// How often a running command is asked for what it printed.
const SHELL_EVERY: Duration = Duration::from_millis(1500);
/// The first wait before a command is asked again to go to the background, and twice as long each time.
const RELEASE_EVERY: Duration = Duration::from_millis(100);
/// How long a Stop waits for the receipts of the commands that a steer moved.
const RECEIPT_WAIT: Duration = Duration::from_secs(2);
/// What a prompt hook that blocks says.
pub const PLAN_LINE: &str = "Plan mode: do not change any file. Work out a plan, show it, and ask before carrying it out.\n\n";
/// The engine session's agent in plan mode.
pub const PLAN_AGENT: &str = "plan";
/// Every native plan-mode turn is read-only.
pub const PLAN_MODE: &str = "Plan mode: inspect only what you need. Do not run commands, change files, delegate or implement.";
/// Only a host draft (`planReview`) is saved as a plan file and reviewed in chat.
pub const PLAN_REVIEW: &str = "Plan mode: inspect only what you need. Do not run commands, change files, delegate or implement.\nThe person has asked for a written plan. Botkins saves your response as a Markdown file and asks for approval in chat. Do not write the file yourself or wait for an answer.\nReturn exactly two short plain sentences summarizing the proposed work, then a blank line, a single '# Title' and the complete Markdown plan with '## Section' headings. Include how to verify the result. Do not wrap the document in a code fence.";

/// The engine's session, as it was last told to be.
#[derive(Clone, Debug)]
pub struct Attached {
    pub id: String,
    pub folder: String,
    pub agent: String,
    pub model: Value,
    pub rules: Value,
    pub variables: Option<Value>,
}

pub struct Session {
    pub id: String,
    /// The name of this chat's tool bridge toward the engine.
    pub bridge: String,
    /// Names this session in the gateway's registry: an entry is removed by its owner only.
    pub owner: u64,
    pub(crate) host: Weak<Host>,
    workspace: Arc<dyn Workspace>,
    /// Held while the chat is opened or a turn runs: one thing at a time.
    pub(crate) work: tokio::sync::Mutex<()>,
    /// Keeps messages added to a running turn in the order they were sent.
    pub(crate) steering: tokio::sync::Mutex<()>,
    /// Held while it is settled what a compaction keeps: requests of one chat can come at the same time.
    pub(crate) settling: tokio::sync::Mutex<()>,
    pub(crate) state: Mutex<State>,
    // A warm session keeps the same directory capability, including across reopen.
    #[cfg(target_os = "linux")]
    native_root: std::sync::OnceLock<Outcome<Arc<std::fs::File>>>,
}

pub struct State {
    pub spec: Option<Spec>,
    pub engine: Option<Attached>,
    /// The run of the engine this chat was last opened on.
    pub generation: Option<u64>,
    pub endpoint: Option<Endpoint>,
    /// The conversation so far, for an engine session that doesn't have it: told once, with the next message.
    pub lost: String,
    pub connections: Vec<Connection>,
    /// How much of its model a chat can fill, in tokens.
    pub window: Option<u64>,
    /// What the chat keeps when it is compacted.
    pub(crate) compacting: crate::kept::Compacting,
    /// What the harness adds to the bot's instructions now, looked up when the session was opened.
    pub(crate) added: Added,
    /// The prompt with all that is current, for the first request after a compaction.
    pub(crate) renewed: Option<String>,
    pub images: bool,
    pub plan_mode: bool,
    pub live: Live,
    /// Accepted native follow-ups, drained between complete generations.
    native_inbox: Option<Vec<Value>>,
    /// Botkins' tools that run now, by the engine's id for the call.
    pub running: HashMap<String, CancellationToken>,
    pub used: Instant,
    pub parked: Option<Instant>,
    pub sending: bool,
    pub closed: bool,
    pub stop_requested: bool,
    /// What the result filter made of each result it was given, by call and text; the oldest goes at 500.
    /// The skills of the spec, read when the spec's skills or plugins change.
    pub skills: Option<(String, Arc<crate::skills::Support>)>,
    pub filtered: HashMap<String, String>,
    pub filtered_order: VecDeque<String>,
    pub needs_sync: bool,
    pub reused_warm: bool,
    pub release_after_turn: bool,
    pub cache_ready: bool,
    pub mcp_secrets: Vec<String>,
    pub unavailable: Vec<String>,
    pub mcp_resolved: Map<String, Value>,
    pub(crate) native_catalog: native::Catalog,
    pub plan: Value,
    pub plan_set: bool,
    /// How many permission and question cards are open.
    pub open_cards: usize,
    pub mcp_grants: Vec<(String, Instant)>,
    pub(crate) helper_routes: Vec<crate::mcp_relay::HelperRoute>,
    pub scrubber: Option<((u64, usize, usize), Arc<Scrubber>)>,
    pub secrets_version: u64,
    pub send_timing: std::collections::HashSet<String>,
    pub registered_id: Option<String>,
    pub active_bridge: usize,
    pub hook_session_started: bool,
    pub hook_session_ended: bool,
    pub resumed: bool,
    /// The commands of the engine's own shell that hold capacity, by the engine's id for the call.
    pub(crate) native_jobs: crate::execution::NativeJobs,
    /// The tool calls the session has seen, and what each MCP server last listed, for the `/` menu.
    pub(crate) seen_tools: crate::server_tools::Seen,
    pub(crate) mcp_listings: crate::server_tools::Listings,
}

impl Session {
    pub(crate) fn bridge_name(id: &str) -> String {
        let digest = hex::encode(Sha256::digest(id.as_bytes()));
        format!("botkins-{}", &digest[..16])
    }

    pub fn new(id: &str, host: Weak<Host>, owner: u64, workspace: Arc<dyn Workspace>) -> Self {
        Self {
            id: id.to_owned(),
            bridge: Self::bridge_name(id),
            owner,
            host,
            workspace,
            work: tokio::sync::Mutex::new(()),
            steering: tokio::sync::Mutex::new(()),
            settling: tokio::sync::Mutex::new(()),
            #[cfg(target_os = "linux")]
            native_root: Default::default(),
            state: Mutex::new(State {
                spec: None,
                engine: None,
                generation: None,
                endpoint: None,
                lost: String::new(),
                connections: Vec::new(),
                window: None,
                compacting: Default::default(),
                added: Added::default(),
                renewed: None,
                images: true,
                plan_mode: false,
                live: Live::default(),
                native_inbox: None,
                running: HashMap::new(),
                used: Instant::now(),
                parked: None,
                sending: false,
                closed: false,
                stop_requested: false,
                skills: None,
                filtered: HashMap::new(),
                filtered_order: VecDeque::new(),
                needs_sync: false,
                reused_warm: false,
                release_after_turn: false,
                cache_ready: false,
                mcp_secrets: Vec::new(),
                unavailable: Vec::new(),
                mcp_resolved: Map::new(),
                native_catalog: Default::default(),
                plan: json!({"rows": [], "dependencies": []}),
                plan_set: false,
                open_cards: 0,
                mcp_grants: Vec::new(),
                helper_routes: Vec::new(),
                scrubber: None,
                secrets_version: 0,
                send_timing: Default::default(),
                registered_id: None,
                active_bridge: 0,
                hook_session_started: false,
                hook_session_ended: false,
                resumed: false,
                native_jobs: HashMap::new(),
                seen_tools: Default::default(),
                mcp_listings: HashMap::new(),
            }),
        }
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    pub(crate) fn host(&self) -> Outcome<Arc<Host>> {
        self.host.upgrade().ok_or_else(|| Failure::new(format!("{BRAND} is stopping.")))
    }

    pub(crate) fn native_helper(&self) -> bool {
        self.host.upgrade().is_some_and(|host| host.rust_loop.is_some())
            && self.lock().spec.as_ref().is_some_and(|spec| spec.more.get("helper") == Some(&Value::Bool(true)))
    }

    /// Never borrow another ask's credential on a reused helper session id.
    async fn mcp_auth(&self, host: &Host, request: &Value) -> Outcome<Value> {
        if !self.native_helper() {
            return host.workspace.mcp_auth(&self.id, request).await;
        }
        let current = || {
            let state = self.lock();
            let turn = state.live.turn.as_ref()?;
            (!state.closed && !state.stop_requested && !turn.interrupted && !turn.ended && !turn.cancel.is_cancelled())
                .then(|| (turn.id.clone(), turn.cancel.clone()))
        };
        let denied = || Failure::new("This teammate request is no longer active.");
        let (id, cancel) = current().ok_or_else(denied)?;
        let answer = host.workspace.mcp_auth_for_turn(&self.id, &id, request, &cancel).await?;
        if current().is_none_or(|(now, _)| now != id) {
            return Err(denied());
        }
        Ok(answer)
    }

    /// A token for a server whose sign-in renews, from the person's sign-in, if this session still uses that server.
    pub async fn sign_in(&self, name: &str, url: &Value, server_id: &Value, reason: &str, rejected: Option<&str>) -> Option<crate::mcp_relay::Token> {
        let admitted = || {
            let state = self.lock();
            !state.closed
                && state.spec.as_ref().is_some_and(|spec| {
                    !spec.sources_only
                        && spec.mcp_servers.get(name).is_some_and(|server| server.get("oauthId") == Some(server_id) && server.get("url") == Some(url))
                })
        };
        if !admitted() {
            return None;
        }
        let host = self.host().ok()?;
        let mut request = json!({"server": name, "url": url, "serverId": server_id, "reason": reason});
        if let Some(rejected) = rejected.filter(|token| !token.is_empty()) {
            request["rejectedAccessToken"] = json!(rejected);
        }
        let answer = self.mcp_auth(&host, &request).await.ok()?;
        if !admitted() {
            return None;
        }
        let token = crate::mcp_relay::Token::from_value(&answer)?;
        let mut state = self.lock();
        if !state.mcp_secrets.contains(&token.access_token) {
            state.mcp_secrets.push(token.access_token.clone());
        }
        Some(token)
    }

    pub fn is_working(&self) -> bool {
        self.lock().live.turn.is_some()
    }

    pub fn is_sending(&self) -> bool {
        self.lock().sending
    }

    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }

    pub fn is_parked(&self) -> bool {
        self.lock().parked.is_some()
    }

    pub fn generation(&self) -> Option<u64> {
        self.lock().generation
    }

    pub fn last_used(&self) -> Instant {
        self.lock().used
    }

    pub fn spec(&self) -> Option<Spec> {
        self.lock().spec.clone()
    }

    pub fn reference(&self) -> Option<String> {
        self.lock().engine.as_ref().map(|engine| engine.id.clone())
    }

    /// The secrets only this session knows: a server's headers, a sign-in's token.
    fn own_secrets(&self, state: &State) -> Vec<String> {
        let mut own = state.mcp_secrets.clone();
        if let Some(endpoint) = &state.endpoint {
            own.push(endpoint.secret.clone());
        }
        own
    }

    /// Everything a tell of this session needs, with the matcher for every secret it must hide.
    pub(crate) fn ctx(&self, state: &mut State) -> Ctx {
        let scrubber = match self.host() {
            Ok(host) => {
                let key = (host.secrets_version(), state.mcp_secrets.len(), host.bridge.secrets().len());
                let fresh = state.scrubber.as_ref().is_some_and(|(held, _)| *held == key);
                if !fresh {
                    let own = self.own_secrets(state);
                    state.scrubber = Some((key, Arc::new(host.scrubber(&own))));
                }
                state.scrubber.as_ref().map(|(_, scrubber)| scrubber.clone()).unwrap_or_default()
            }
            Err(_) => Arc::default(),
        };
        let workspace = self.workspace.clone();
        let spec = state.spec.as_ref();
        Ctx {
            session: self.id.clone(),
            bridge: self.bridge.clone(),
            workspace,
            scrubber,
            model: spec.and_then(|spec| spec.model.get("model")).and_then(Value::as_str).unwrap_or_default().to_owned(),
            window: state.window,
            mcp_servers: spec.map(|spec| spec.mcp_servers.keys().cloned().collect()).unwrap_or_default(),
            plan_rows: state.plan.get("rows").cloned().unwrap_or_else(|| json!([])),
            sources_only: spec.is_some_and(|spec| spec.sources_only),
        }
    }

    /// Tells the workspace something of this session.
    pub fn emit(&self, kind: &str, data: Value, id: Option<String>) {
        let mut state = self.lock();
        let ctx = self.ctx(&mut state);
        state.live.emit(&ctx, kind, data, id, None);
    }

    pub fn intent(&self, intent: &str) {
        self.emit("assistant.intent", json!({"intent": intent}), None);
    }

    /// Text hidden of secrets, for what the person reads.
    pub(crate) fn scrub(&self, text: &str) -> String {
        let mut state = self.lock();
        self.ctx(&mut state).scrubber.replace(text)
    }

    fn stopped(&self) -> bool {
        let state = self.lock();
        state.stop_requested || state.closed
    }

    fn mark_timing(&self, phase: &str) {
        self.gateway_timing(phase, json!(bk_base::now_ms()));
    }

    fn gateway_timing(&self, phase: &str, value: Value) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        if phase == "cacheWrites" {
            let hour = value["cacheWrite1h"].as_u64().unwrap_or_default();
            let total = hour.saturating_add(value["cacheWrite5m"].as_u64().unwrap_or_default());
            if total > 0 {
                let held = &mut state.live.reported_cache_writes;
                if held.len() == 64 {
                    held.remove(0);
                }
                held.push((total, hour));
            }
            return;
        }
        if phase == "answers" {
            state.live.answers = value.as_str().map(str::to_owned);
            return;
        }
        if phase == "contextBreakdown" {
            if value.is_object() {
                state.live.last_context_breakdown = Some(value.clone());
                if let Some(turn) = state.live.turn.as_mut() {
                    turn.context_breakdown = Some(value);
                }
            }
            return;
        }
        if !state.sending || state.live.turn.is_none() || !state.send_timing.insert(phase.to_owned()) {
            return;
        }
        let ctx = self.ctx(&mut state);
        let data = if phase == "toolSchema" { json!({"phases":{}, "toolSchema":value}) } else { json!({"phases":{(phase):value}}) };
        state.live.emit(&ctx, "turn.timing", data, None, None);
    }

    // ── Opening ─────────────────────────────────────────────────────────────────────────────────

    /// What `session.open` answers once the session is bound to its spec.
    pub fn opened(&self) -> Opened {
        let state = self.lock();
        let model = state.spec.as_ref().map(|spec| {
            let mut model = Map::new();
            model.insert("model".into(), spec.model.get("model").cloned().unwrap_or(Value::Null));
            if let Some(effort) = spec.model.get("reasoningEffort") {
                model.insert("reasoningEffort".into(), effort.clone());
            }
            Value::Object(model)
        });
        let native_history = self.host.upgrade().is_some_and(|host| host.rust_loop.is_some());
        Opened {
            native_history,
            resumed: if native_history {
                state.spec.as_ref().is_some_and(|spec| {
                    !spec.temporary && (spec.has_replies || spec.established || spec.more.get("nativeHistoryRequired").and_then(Value::as_bool) == Some(true))
                })
            } else {
                state.engine.is_some() && (state.reused_warm || state.lost.is_empty())
            },
            harness: "botkins".into(),
            model: model.unwrap_or(Value::Null),
            added: Some(state.added.clone()),
        }
    }

    /// Looks up what the harness adds to the bot's instructions, for this use of the session.
    pub(crate) async fn look_up_added(self: &Arc<Self>) {
        let Some(spec) = self.spec() else { return };
        let (folder, coding) = (std::path::PathBuf::from(&spec.folder), spec.coding);
        #[cfg(target_os = "linux")]
        let native = (!spec.sources_only && self.host.upgrade().is_some_and(|host| host.rust_loop.is_some())).then(|| self.clone());
        let guidance = tokio::task::spawn_blocking(move || {
            #[cfg(target_os = "linux")]
            if let Some(session) = native
                && !session.pin_native_workspace(&folder)
            {
                // Never refresh the chat's instructions from a retargeted workspace.
                return String::new();
            }
            bk_prompt::project_context(&folder, coding)
        })
        .await
        .unwrap_or_default();
        let mode = if spec.unattended {
            "unattended"
        } else if spec.autonomous {
            "autonomous"
        } else {
            "attended"
        };
        let skills = self.skill_support(&spec).instructions.clone();
        self.lock().added = Added { skills, guidance, mode: mode.into() };
    }

    // A session-end hook must run while the closing turn can still answer
    // workspace calls. Keep only ordinary private chats in the native cache.
    fn native_candidate(spec: &Spec) -> bool {
        !spec.temporary
            && !spec.sources_only
            && !spec.unattended
            && spec.bot_id.is_some()
            && spec.more.get("sharedChat") != Some(&Value::Bool(true))
            && !spec.plugin_hooks.iter().any(|name| name == "onSessionEnd")
    }

    /// Whether a parked session can take the next turn's spec without being opened again.
    pub fn can_reuse(&self, next: &Spec, generation: Option<u64>) -> bool {
        let state = self.lock();
        let Some(spec) = state.spec.as_ref() else { return false };
        !next.temporary
            && !state.closed
            && state.parked.is_some()
            && !state.sending
            && !state.release_after_turn
            && spec.bot_id == next.bot_id
            && spec.folder == next.folder
            && spec.sources_only == next.sources_only
            && spec.code_mode == next.code_mode
            && if self.host.upgrade().is_some_and(|host| host.rust_loop.is_some()) {
                (next.established || next.has_replies)
                    && Self::native_candidate(next)
                    && spec.approval == next.approval
                    && spec.profile_tools == next.profile_tools
                    && spec.shell_home == next.shell_home
                    && spec.native_plan == next.native_plan
                    && spec.coding == next.coding
                    && spec.autonomous == next.autonomous
                    && spec.plugin_revision == next.plugin_revision
                    && spec.plugin_hooks == next.plugin_hooks
                    && spec.plugins == next.plugins
            } else {
                state.engine.is_some() && generation.is_some() && state.generation == generation
            }
    }

    /// Binds a parked session to a follow-up turn's spec without rewriting what didn't change.
    pub fn reopen(&self, spec: Spec) {
        let host = self.host();
        let mut state = self.lock();
        state.parked = None;
        state.closed = false;
        state.plan_mode = spec.native_plan;
        if let Ok(host) = &host {
            self.tell_compaction(host, &spec);
        }
        let policy = spec.claude_policy.clone();
        state.spec = Some(spec);
        state.needs_sync = state.engine.is_some();
        state.stop_requested = false;
        state.reused_warm = true;
        state.resumed = true;
        state.used = Instant::now();
        drop(state);
        self.tell_claude_policy(policy.as_ref());
    }

    fn binding(&self, spec: Spec) {
        let mut state = self.lock();
        state.plan_mode = spec.native_plan;
        if !state.plan_set {
            let saved = self.stored_plan(&spec);
            if let Some(saved) = saved {
                state.plan = saved;
            }
        }
        let policy = spec.claude_policy.clone();
        state.spec = Some(spec);
        state.closed = false;
        drop(state);
        self.tell_claude_policy(policy.as_ref());
    }

    /// The model selection as the gateway is asked for connections: with this chat's id, which a Claude
    /// plan's route carries.
    fn selection(&self, model: &Map<String, Value>) -> Map<String, Value> {
        let mut selection = model.clone();
        selection.insert("sessionId".into(), json!(self.id));
        selection
    }

    /// Passes the session's tool policy for a Claude plan on to the gateway.
    fn tell_claude_policy(&self, policy: Option<&Value>) {
        if policy.is_some()
            && let Ok(host) = self.host()
        {
            host.gateway.claude_policy(&self.id, policy);
        }
    }

    /// The saved plan, an empty one included (a cleared checklist).
    fn stored_plan(&self, spec: &Spec) -> Option<Value> {
        if spec.temporary {
            return None;
        }
        let record = self.host().ok()?.store.get(&self.id)?;
        (record.get("folder").and_then(Value::as_str) == Some(spec.folder.as_str()) && record.pointer("/plan/rows").is_some_and(Value::is_array))
            .then(|| record["plan"].clone())
    }

    /// Makes the chat ready for a turn. A chat that is already open is only told what changed. The spec's model names its
    /// connection (see [`Host::open`]).
    pub async fn open(self: &Arc<Self>, spec: Spec) -> Outcome<()> {
        let host = self.host()?;
        let _work = self.work.lock().await;
        let _busy = host.busy();
        host.keep(self);
        self.binding(spec);
        if let Some(spec) = self.spec() {
            self.tell_compaction(&host, &spec);
        }
        Ok(())
    }

    /// Starts what the first turn would start: the engine, the session and its tool servers.
    pub async fn warm(self: &Arc<Self>) -> Outcome<()> {
        let host = self.host()?;
        let _work = self.work.lock().await;
        let _busy = host.busy();
        if host.rust_loop.is_some() {
            return host.gateway_address().await.map(|_| ());
        }
        self.ensure_engine_session(&host).await.map(|_| ())
    }

    /// The engine's session, opened on first need: a session that is only opened costs nothing.
    pub(crate) async fn ensure_engine_session(self: &Arc<Self>, host: &Arc<Host>) -> Outcome<String> {
        let (server, first) = self.server_for_session(host).await?;
        self.ensure_on(host, &server, first).await
    }

    async fn server_for_session(&self, host: &Arc<Host>) -> Outcome<(Arc<Server>, Option<Vec<Connection>>)> {
        if let Some(server) = host.running() {
            return Ok((server, None));
        }
        let spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        let first = host.gateway.connections(&self.selection(&spec.model)).await?;
        let server = host.server_for(Some(&first)).await?;
        Ok((server, Some(first)))
    }

    async fn ensure_on(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, first: Option<Vec<Connection>>) -> Outcome<String> {
        let (ready, needs_sync) = {
            let state = self.lock();
            (state.generation == Some(server.generation) && state.engine.is_some(), state.needs_sync)
        };
        if ready && !needs_sync {
            return self.engine_id();
        }
        let spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        if ready && needs_sync {
            match self.sync_warm(host, server, &spec).await {
                Ok(()) => return self.engine_id(),
                Err(error) if is_missing_failure(&error) => {
                    self.forget_engine(host);
                }
                Err(error) => return Err(error),
            }
        }
        let found = match first {
            Some(found) => found,
            None => host.gateway.connections(&self.selection(&spec.model)).await?,
        };
        self.prepare(host, server, spec, found).await
    }

    fn engine_id(&self) -> Outcome<String> {
        self.lock().engine.as_ref().map(|engine| engine.id.clone()).ok_or_else(|| Failure::new("This conversation isn't open."))
    }

    /// The engine session is gone: the saved plan and folder stay with the conversation.
    fn forget_engine(&self, host: &Arc<Host>) {
        let (engine, temporary) = {
            let mut state = self.lock();
            state.needs_sync = false;
            state.reused_warm = false;
            (state.engine.take(), state.spec.as_ref().is_some_and(|spec| spec.temporary))
        };
        if let Some(engine) = engine {
            host.detach(&engine.id, self.owner);
        }
        if !temporary {
            host.store.update(&self.id, |record| {
                if let Some(record) = record.as_object_mut() {
                    record.shift_remove("ref");
                }
            });
        }
    }

    fn bridge_tools(&self, spec: &Spec, plan_mode: bool) -> Vec<bk_proto::session::ToolCard> {
        if plan_mode {
            return Vec::new();
        }
        let mut tools = spec.tools.clone();
        if !spec.temporary && !spec.sources_only {
            tools.push(crate::plan::update_plan_card());
        }
        tools.extend(self.skill_support(spec).tools.iter().cloned());
        if crate::codemode_enabled(spec, false) {
            tools.push(crate::codemode::tool_card());
        }
        tools
    }

    /// The skills the spec switches on, read again only when its skills or plugins changed.
    pub(crate) fn skill_support(&self, spec: &Spec) -> Arc<crate::skills::Support> {
        let key = json!([spec.skills, spec.plugins]).to_string();
        if let Some((known, support)) = &self.lock().skills
            && *known == key
        {
            return support.clone();
        }
        let support = Arc::new(crate::skills::support(spec));
        self.lock().skills = Some((key, support.clone()));
        support
    }

    /// The Botkins tools of the session now (none in plan mode).
    pub(crate) fn bridge_tools_for(&self, spec: &Spec) -> Vec<bk_proto::session::ToolCard> {
        let plan_mode = self.lock().plan_mode;
        self.bridge_tools(spec, plan_mode)
    }

    /// Offers the chat's Botkins tools on its bridge. Returns whether it has any.
    async fn offer_tools(&self, host: &Host, server: &Server, spec: &Spec) -> Outcome<bool> {
        let plan_mode = self.lock().plan_mode;
        let tools = self.bridge_tools(spec, plan_mode);
        if tools.is_empty() {
            if self.lock().endpoint.take().is_some() {
                host.bridge.close(&self.bridge);
                host.remove_tools(server, &spec.folder, &self.bridge).await;
            }
            return Ok(false);
        }
        let known = self.lock().endpoint.clone();
        let endpoint = match known {
            Some(endpoint) => {
                host.bridge.set_tools(&self.bridge, tools);
                endpoint
            }
            None => {
                let key = (!spec.temporary).then_some(self.id.as_str());
                let endpoint = host.bridge.open(&self.bridge, tools, key);
                self.lock().endpoint = Some(endpoint.clone());
                endpoint
            }
        };
        self.workspace.run_secrets(&host.run_secrets());
        let config = json!({
            "type": "remote",
            "url": endpoint.url,
            "headers": {"Authorization": endpoint.authorization()},
            "oauth": false,
            // The engine would otherwise wrap the tools in one "run this code" tool, and a step
            // would no longer say which tool ran.
            "codemode": false,
            "timeout": {"execution": TOOL_TIME_MS}
        });
        host.put_tools(server, &spec.folder, &self.bridge, config, Duration::from_secs(45)).await.map_err(Failure::from)?;
        Ok(true)
    }

    /// Adds the MCP servers to the folder; one the engine refuses is listed as unavailable. The
    /// bridge is waited for and another server gets ten seconds: one that needs longer goes on
    /// connecting while the turn starts.
    async fn put_servers(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, spec: &Spec, resolved: Map<String, Value>) {
        self.lock().mcp_resolved = resolved.clone();
        let sending = self.lock().sending;
        let telling = sending.then(|| {
            let session = self.clone();
            tokio::spawn(async move {
                sleep(Duration::from_millis(1500)).await;
                session.intent("Connecting tools…");
            })
        });
        let attempts = resolved.iter().map(|(name, config)| {
            let (host, server, folder, name, config) =
                (host.clone(), server.clone(), spec.folder.clone(), name.clone(), engine_server(config, |name| std::env::var(name).ok()));
            async move { (name.clone(), host.put_tools(&server, &folder, &name, config, MCP_WAIT).await) }
        });
        let all = futures_util::future::join_all(attempts);
        let finished = timeout(MCP_WAIT, all).await;
        let mut failed = Vec::new();
        if let Ok(results) = finished {
            for (name, result) in results {
                if let Err(error) = result {
                    tracing::warn!(server = %name, error = %error.message, "a tool server could not be added");
                    failed.push(name);
                }
            }
        }
        if let Some(telling) = telling {
            telling.abort();
        }
        self.lock().unavailable = failed;
    }

    /// The servers with the secrets their sign-ins need, and every secret they hold noted for scrubbing.
    pub(crate) async fn resolve_servers(self: &Arc<Self>, spec: &Spec, plan_mode: bool) -> Map<String, Value> {
        if plan_mode || spec.sources_only {
            return Map::new();
        }
        let host = self.host().ok();
        let mut out = Map::new();
        for (name, server) in &spec.mcp_servers {
            let mut server = server.clone();
            let has_auth =
                server.get("headers").and_then(Value::as_object).is_some_and(|headers| headers.keys().any(|key| key.eq_ignore_ascii_case("authorization")));
            let stdio = server.get("type").and_then(Value::as_str) == Some("stdio");
            if !stdio
                && server.get("oauthId").is_none()
                && !has_auth
                && let Some(host) = &host
            {
                let request = json!({"server": name, "url": server.get("url"), "reason": "initial"});
                if let Ok(token) = self.mcp_auth(host, &request).await
                    && let Some(access) = token.get("accessToken").and_then(Value::as_str)
                {
                    let kind = token.get("tokenType").and_then(Value::as_str).filter(|kind| !kind.is_empty()).unwrap_or("Bearer");
                    server["headers"] = json!({});
                    if let Some(headers) = spec.mcp_servers.get(name).and_then(|server| server.get("headers")) {
                        server["headers"] = headers.clone();
                    }
                    server["headers"]["Authorization"] = json!(format!("{kind} {access}"));
                }
            }
            // A server whose sign-in renews reaches the engine through the relay, which adds a current
            // token to each request: a turn that outlasts a token keeps working.
            let renews = server.get("oauthId").is_some_and(|id| !id.is_null() && id != "")
                && server.get("url").and_then(Value::as_str).is_some_and(|url| !url.is_empty())
                && server.get("type").and_then(Value::as_str).unwrap_or("http") == "http";
            if renews && let Some(host) = &host {
                match host.sign_in.route(self, name, &server).await {
                    Ok(routed) => server = routed,
                    // A helper must never fall back to a direct URL when its private relay lease fails.
                    Err(_) if self.native_helper() => continue,
                    Err(_) => {}
                }
            }
            out.insert(name.clone(), server);
        }
        let mut secrets = Vec::new();
        for server in out.values() {
            for value in server
                .get("headers")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|headers| headers.values())
                .filter_map(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                secrets.push(value.to_owned());
                if let Some(token) = bk_base::js::after(value, "bearer ").filter(|token| !token.is_empty()) {
                    secrets.push(token.to_owned());
                }
            }
            for value in server
                .get("env")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|env| env.values())
                .filter_map(Value::as_str)
                .filter(|value| bk_base::js::len(value) >= 8)
            {
                secrets.push(value.to_owned());
            }
        }
        let mut state = self.lock();
        for secret in secrets {
            if !state.mcp_secrets.contains(&secret) {
                state.mcp_secrets.push(secret);
            }
        }
        out
    }

    pub(crate) fn basis_rules(&self, state: &State, spec: &Spec, others: Vec<String>) -> Value {
        let profile = spec.profile_tools.as_deref();
        Basis {
            approval: &spec.approval,
            sources_only: spec.sources_only,
            plan: state.plan_mode,
            bridge: state.endpoint.as_ref().map(|_| self.bridge.as_str()),
            servers: spec.mcp_servers.keys().cloned().collect(),
            others,
            model: spec.model.get("model").and_then(Value::as_str).unwrap_or_default(),
            profile_tools: profile,
            pre_tool_hook: spec.plugin_hooks.iter().any(|hook| hook == "onPreToolUse"),
            native_admission: self.host().is_ok_and(|host| host.native_admission()),
            saves_first: true,
        }
        .to_value()
    }

    fn rules_of(&self, host: &Host, server: &Server, spec: &Spec) -> Value {
        let state = self.lock();
        let others = host.folder_servers(server, &spec.folder);
        self.basis_rules(&state, spec, others)
    }

    /// Puts this session's prompt and addresses where the gateway finds them by the engine's session id.
    fn register(self: &Arc<Self>, host: &Host, engine_id: &str, spec: &Spec) {
        let old = self.lock().registered_id.replace(engine_id.to_owned());
        if let Some(old) = old.filter(|old| old != engine_id) {
            host.detach(&old, self.owner);
        }
        let weak = Arc::downgrade(self);
        host.registries.set_timing(
            &self.bridge,
            self.owner,
            Arc::new(move |phase, value| {
                if let Some(session) = weak.upgrade() {
                    session.gateway_timing(phase, value);
                }
            }),
        );
        host.registries.set_retention(&self.bridge, if spec.cache_retention == "long" { "long" } else { "short" });
        let weak = Arc::downgrade(self);
        host.registries.set_filter(
            &self.bridge,
            self.owner,
            Arc::new(move |result| {
                let session = weak.upgrade();
                Box::pin(async move {
                    match session {
                        Some(session) => session.filter_result(result).await,
                        None => Err(Failure::new("This conversation isn't open.")),
                    }
                })
            }),
        );
        // The state isn't held past this: building the tools takes it again.
        let (plan_mode, routes) = {
            let mut state = self.lock();
            let source = spec.model.get("source").and_then(Value::as_str).unwrap_or_default();
            state.live.cache_retention_long = spec.cache_retention == "long";
            state.live.anthropic = state.connections.iter().any(|entry| entry.name == source && entry.wire == Some(crate::gateway::Wire::AnthropicMessages));
            (state.plan_mode, state.connections.iter().map(|connection| (connection.name.clone(), connection.path.clone())).collect())
        };
        let code_mode = crate::codemode_enabled(spec, plan_mode);
        let tools = self.bridge_tools(spec, plan_mode);
        let plan = tools.iter().any(|tool| tool.name == "update_plan");
        let instructions = |words: &Words, added: &Added| {
            let mut text = words.instructions.clone();
            if plan {
                text.push_str("\n\n");
                text.push_str(crate::plan::PLAN_INSTRUCTIONS);
                text.push_str("\n\n");
            }
            text.push_str(&added.skills);
            text.push_str(&words.context);
            if plan_mode {
                text.push_str("\n\n");
                text.push_str(if spec.plan_review { PLAN_REVIEW } else { PLAN_MODE });
            }
            text
        };
        let model_name = spec.model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
        let profile_tools: Option<Vec<String>> = if plan_mode {
            Some(
                NATIVE_READ_TOOLS
                    .iter()
                    .filter(|name| spec.profile_tools.as_ref().is_none_or(|tools| tools.iter().any(|tool| tool == *name)))
                    .map(|name| (*name).to_owned())
                    .collect(),
            )
        } else {
            spec.profile_tools.clone()
        };
        let local = host.rust_loop.as_ref().map(|_| native::local_schemas());
        let prompt_of = |words: &Words, added: &Added| {
            let input = bk_prompt::PromptInput {
                model: model_name.clone(),
                transport: transport_label(spec.model.get("source").and_then(Value::as_str).unwrap_or_default()),
                folder: spec.folder.clone(),
                instructions: instructions(words, added),
                bridge_tools: tools.iter().filter(|tool| !(code_mode && tool.name == "execute")).map(|tool| tool.name.clone()).collect(),
                tool_prefix: "botkins_".to_owned(),
                project: added.guidance.clone(),
                coding: Some(spec.coding),
                sources_only: spec.sources_only,
                unattended: added.mode == "unattended",
                autonomous: added.mode == "autonomous",
                code_mode,
                profile_tools: profile_tools.clone(),
            };
            match &local {
                Some(tools) => {
                    let descriptions: Vec<_> = tools.iter().filter_map(|t| Some((t["name"].as_str()?, t["description"].as_str()?))).collect();
                    bk_prompt::native_session_prompt(&input, &descriptions)
                }
                None => bk_prompt::session_prompt(&input),
            }
        };
        // The start of the session's requests stays as it was when it began. What is current goes in with a compaction.
        let current = self.lock().added.clone();
        let began = Words { instructions: spec.instructions.clone(), context: spec.context.clone() };
        let prompt = prompt_of(&began, spec.added.as_ref().unwrap_or(&current));
        let renewed = if spec.renewed.as_ref().is_none_or(|words| words == &began) && spec.added.as_ref().is_none_or(|added| added == &current) {
            prompt.clone()
        } else {
            prompt_of(spec.renewed.as_ref().unwrap_or(&began), &current)
        };
        self.lock().renewed = Some(renewed);
        let denied = spec
            .profile_tools
            .as_ref()
            .map(|allowed| NATIVE_TOOLS.iter().filter(|name| !allowed.iter().any(|tool| tool == *name)).map(|name| (*name).to_owned()).collect());
        let weak = self.host.clone();
        let session = self.id.clone();
        let on_warm = {
            let weak = weak.clone();
            Arc::new(move |usage: Value| {
                if let Some(host) = weak.upgrade() {
                    host.workspace.cache_warm(&session, &usage);
                }
            }) as Arc<dyn Fn(Value) + Send + Sync>
        };
        let weak = Arc::downgrade(self);
        let history: crate::registry::HistoryHook = Arc::new(move |ask| {
            let session = weak.upgrade();
            Box::pin(async move {
                match session {
                    Some(session) => session.history(ask).await,
                    None => Default::default(),
                }
            })
        });
        let ready = host.cache_warming();
        let handle = self.warm_gate();
        let entry = SessionEntry {
            owner: self.owner,
            bridge: self.bridge.clone(),
            prompt,
            compaction_prompt: COMPACTION_SYSTEM.to_owned(),
            code_mode,
            routes,
            max_output_tokens: spec.more.get("maxOutputTokens").and_then(Value::as_u64),
            allowed_plan_tools: plan_mode.then(|| NATIVE_READ_TOOLS.iter().map(|name| (*name).to_owned()).collect()),
            output_schema: spec.output_schema.clone(),
            denied_native_tools: denied,
            can_warm: Arc::new(move || ready && handle()),
            on_warm: Some(on_warm),
            history: Some(history),
        };
        let window = self.lock().window;
        host.gateway.context(&self.bridge, json!({"contextWindow":window,"compaction":spec.compaction,"temporary":spec.temporary}));
        host.registered(engine_id, &entry, spec.model.get("source").and_then(Value::as_str).unwrap_or_default());
    }

    /// Whether the gateway may spend tokens keeping the cache warm: only a completed interactive chat may.
    fn warm_gate(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let session = self.host.clone();
        let id = self.id.clone();
        Arc::new(move || {
            session.upgrade().and_then(|host| host.session(&id)).is_some_and(|session| {
                let state = session.lock();
                state.cache_ready
                    && !state.closed
                    && !state.stop_requested
                    && !state.release_after_turn
                    && state.spec.as_ref().is_some_and(|spec| !spec.temporary && !spec.unattended && !spec.sources_only)
            })
        })
    }

    /// What the engine session is created and kept with.
    async fn prepare(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, spec: Spec, found: Vec<Connection>) -> Outcome<String> {
        self.lock().connections.clone_from(&found);
        let model = config::engine_model_ref(&spec.model)?;
        let connection = spec.model.get("source").and_then(Value::as_str).unwrap_or_default().to_owned();
        let model_id = spec.model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
        if !found.iter().any(|entry| entry.name == connection) {
            return Err(Failure::new("This model's connection isn't available on this computer. Choose another model."));
        }
        let (window, images) = self.model_facts(&found, &connection, &model_id);
        self.tell_compaction(host, &spec);
        host.ensure_model(server, &spec.folder, &found, &connection, &model_id).await?;
        {
            let mut state = self.lock();
            (state.window, state.images) = (window, images);
            state.generation = Some(server.generation);
            state.used = Instant::now();
        }
        host.keep(self);
        if spec.native_plan {
            // Activates the native Plan plugin before the session exists, so its reminder joins the first prompt.
            let _ = server.api.get("/api/agent", Some(&spec.folder), CALL).await;
        }
        self.offer_tools(host, server, &spec).await?;
        let plan_mode = self.lock().plan_mode;
        let resolved = self.resolve_servers(&spec, plan_mode).await;
        self.put_servers(host, server, &spec, resolved).await;
        let rules = self.rules_of(host, server, &spec);
        let api = &server.api;
        let known = host.store.reference(&self.id).filter(|reference| !reference.is_empty());
        let mut info = Value::Null;
        let mut recovered = true;
        if let Some(reference) = known {
            match api.get(&session_path(&reference), None, CALL).await {
                Ok(answer) => {
                    info = api::data(answer);
                    recovered = false;
                }
                Err(error) if error.is_missing() || failure::missing_conversation(&error.message) => {
                    if !spec.temporary {
                        self.forget_ref(host);
                    }
                }
                Err(error) => return Err(error.into()),
            }
        }
        let agent = if plan_mode { PLAN_AGENT } else { AGENT };
        if recovered {
            let body = json!({"location": {"directory": spec.folder}, "model": model, "agent": agent, "permissions": rules, "title": "Botkins"});
            info = api::data(api.post("/api/session", Some(&body), None, CALL).await?);
        }
        let id = info.get("id").and_then(Value::as_str).ok_or_else(|| Failure::new("The Botkins harness didn't open the conversation."))?.to_owned();
        let path = session_path(&id);
        // A conversation the engine doesn't hold continues from Botkins' own transcript, told once with the first message.
        let lost =
            if recovered { if spec.established && spec.has_replies { self.earlier(host).await } else { String::new() } } else { self.said_since(host).await };
        if !recovered {
            api.patch(&path, &json!({"permissions": rules})).await?;
            if !same_model(info.get("model"), &model) {
                api.post(&format!("{path}/model"), Some(&json!({"model": model})), None, CALL).await?;
            }
        } else if !spec.temporary {
            host.store.set_fields(&self.id, [("ref", json!(id))]);
        }
        self.register(host, &id, &spec);
        if info.get("agent").and_then(Value::as_str) != Some(agent) {
            api.post(&format!("{path}/agent"), Some(&json!({"agent": agent})), None, CALL).await?;
        }
        let variables = self.variables(&spec, plan_mode).await;
        if let Some(variables) = &variables {
            api.put(&format!("{path}/environment"), &json!({"variables": variables}), None).await?;
        }
        host.attach(&id, self);
        {
            let mut state = self.lock();
            state.engine = Some(Attached { id: id.clone(), folder: spec.folder.clone(), agent: agent.to_owned(), model, rules: rules.clone(), variables });
            state.lost = lost;
            state.needs_sync = false;
            state.reused_warm = false;
            state.resumed = !recovered;
        }
        // Another session may have added a server to the folder while this one started: its rules close it now.
        let settled = self.rules_of(host, server, &spec);
        if settled != rules {
            api.patch(&path, &json!({"permissions": settled})).await?;
            if let Some(engine) = self.lock().engine.as_mut() {
                engine.rules = settled;
            }
        }
        Ok(id)
    }

    /// The engine has one setting for when it compacts a chat, the one that was told last. A temporary chat has no
    /// say in it.
    fn tell_compaction(&self, host: &Host, spec: &Spec) {
        host.set_compaction(&self.id, (!spec.temporary).then(|| spec.compaction.clone()));
    }

    fn model_facts(&self, found: &[Connection], connection: &str, model: &str) -> (Option<u64>, bool) {
        let facts = found.iter().find(|entry| entry.name == connection).and_then(|entry| entry.models.iter().find(|fact| fact.id == model));
        let window = facts.and_then(crate::gateway::ModelFacts::room);
        let images = facts.is_none_or(|facts| facts.input.is_empty() || facts.input.iter().any(|kind| kind == "image"));
        (window, images)
    }

    fn forget_ref(&self, host: &Host) {
        host.store.remove_fields(&self.id, &["ref", HEARD]);
    }

    /// The conversation so far, from Botkins' own messages.
    async fn earlier(&self, host: &Host) -> String {
        match host.workspace.history(&self.id).await {
            Ok(messages) => earlier_conversation(&messages),
            Err(_) => String::new(),
        }
    }

    /// What an agent of its own and the person said since the engine last answered here. Kept until a message took it along.
    async fn said_since(&self, host: &Host) -> String {
        let Some(heard) = host.store.get(&self.id).and_then(|record| record.get(HEARD).and_then(Value::as_i64)) else { return String::new() };
        let Ok(mut messages) = host.workspace.history(&self.id).await else { return String::new() };
        messages.retain(|message| message.get("time").and_then(Value::as_i64).is_none_or(|time| time > heard));
        let said = said_meanwhile(&messages);
        if said.is_empty() {
            host.forget_heard(&self.id);
        }
        said
    }

    /// What the bot's shell commands run with. A plan runs none.
    async fn variables(&self, spec: &Spec, plan_mode: bool) -> Option<Value> {
        if spec.sources_only || plan_mode {
            return None;
        }
        let base = bk_rt::env::shell_env().await;
        let map = config::shell_env(&base, spec.bot_id.as_deref(), &spec.shell_home);
        let host = self.host().ok()?;
        Some(Value::Object(self.shell_variables(&host, spec.execution.as_ref(), map)))
    }

    /// Tells an open engine session what changed since its last turn.
    async fn sync_warm(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, spec: &Spec) -> Outcome<()> {
        let found = host.gateway.connections(&self.selection(&spec.model)).await?;
        let connection = spec.model.get("source").and_then(Value::as_str).unwrap_or_default().to_owned();
        let model_id = spec.model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
        self.lock().connections.clone_from(&found);
        let (window, images) = self.model_facts(&found, &connection, &model_id);
        self.tell_compaction(host, spec);
        host.ensure_model(server, &spec.folder, &found, &connection, &model_id).await?;
        {
            let mut state = self.lock();
            (state.window, state.images) = (window, images);
        }
        self.offer_tools(host, server, spec).await?;
        let plan_mode = self.lock().plan_mode;
        let resolved = self.resolve_servers(spec, plan_mode).await;
        self.put_servers(host, server, spec, resolved).await;
        let engine = self.lock().engine.clone().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        let api = &server.api;
        let path = session_path(&engine.id);
        self.register(host, &engine.id, spec);
        let mut now = engine.clone();
        now.agent = (if plan_mode { PLAN_AGENT } else { AGENT }).to_owned();
        let result: Result<(), ApiError> = async {
            if now.agent != engine.agent {
                api.post(&format!("{path}/agent"), Some(&json!({"agent": now.agent})), None, CALL).await?;
            }
            if let Ok(model) = config::engine_model_ref(&spec.model)
                && model != engine.model
            {
                api.post(&format!("{path}/model"), Some(&json!({"model": model})), None, CALL).await?;
                now.model = model;
            }
            now.rules = self.rules_of(host, server, spec);
            if now.rules != engine.rules {
                api.patch(&path, &json!({"permissions": now.rules})).await?;
            }
            if let Some(variables) = self.variables(spec, plan_mode).await
                && engine.variables.as_ref() != Some(&variables)
            {
                api.put(&format!("{path}/environment"), &json!({"variables": variables}), None).await?;
                now.variables = Some(variables);
            }
            Ok(())
        }
        .await;
        result?;
        host.attach(&engine.id, self);
        let mut state = self.lock();
        state.engine = Some(now);
        state.needs_sync = false;
        Ok(())
    }

    // ── A turn ──────────────────────────────────────────────────────────────────────────────────

    /// Runs one turn to its end. Stop (`cancel`) ends it early, with what was written so far.
    pub async fn send(self: &Arc<Self>, params: SendParams, cancel: CancellationToken) -> Outcome<Sent> {
        let host = self.host()?;
        {
            let state = self.lock();
            if state.live.turn.is_some() || state.sending {
                return Err(Failure::new("This conversation is already working."));
            }
        }
        let queued_at = (params.message.get("measureOutcomes") == Some(&Value::Bool(true))).then(Instant::now);
        let _work = self.work.lock().await;
        let _busy = host.busy();
        let (sender, done) = oneshot::channel();
        // Stop comes from the request, or from `abort`: either ends this turn alone.
        let stop = cancel.child_token();
        {
            let mut state = self.lock();
            if state.spec.is_none() || (host.rust_loop.is_some() && (state.closed || state.parked.is_some())) {
                return Err(Failure::new("This conversation isn't open."));
            }
            state.sending = true;
            state.stop_requested = false;
            state.cache_ready = false;
            state.send_timing.clear();
            state.live.reported_cache_writes.clear();
            state.live.calls.clear();
            state.live.last_turn.clone_from(&params.turn);
            state.used = Instant::now();
            state.parked = None;
            let mut turn = Turn::new(&params.turn, stop.clone(), bk_base::now_ms().max(0) as u64, sender);
            turn.steers.revision = params.message.get("instructionRevision").and_then(Value::as_u64).unwrap_or_default();
            if let Some(start) = queued_at {
                turn.measure_from = Some(start);
                let setup = bk_proto::outcome::Setup { queue_us: start.elapsed().as_micros() as u64, ..Default::default() };
                turn.measurements = Some(Box::new(bk_proto::outcome::Measurements { setup: Some(setup), ..Default::default() }));
            }
            state.live.turn = Some(turn);
        }
        let timer = params.timeout_ms.filter(|ms| *ms > 0).map(|ms| {
            let (session, turn) = (self.clone(), stop.clone());
            tokio::spawn(async move {
                sleep(Duration::from_millis(ms)).await;
                if !turn.is_cancelled() {
                    session.fail(Failure::coded(failure::TURN_TIMEOUT, format!("{BRAND} didn't finish in time.")));
                }
            })
        });
        let background = host.native_shells.guard(self.owner, &params.turn);
        let ended = self.run(&host, &params, &stop, done).await;
        if let Some(timer) = timer {
            timer.abort();
        }
        let mut stopped = stop.is_cancelled() || self.lock().stop_requested;
        // A turn that failed leaves nothing of its commands running; one that ended well keeps only what runs in the background.
        self.end_native_jobs();
        if ended.is_err() {
            self.cancel_commands();
        }
        // After a failure, or a Stop that came as the turn ended, a command that a steer moved still runs and a steer that
        // was not read still waits. Nothing goes on without the turn.
        let engine_id = self.lock().engine.as_ref().map(|engine| engine.id.clone());
        if (ended.is_err() || stopped)
            && let (Some(server), Some(engine_id)) = (host.running(), engine_id)
        {
            let read = self.cancel_steers(&server, &engine_id).await;
            if self.end_moved_shells(&server).await.is_some() || read {
                self.interrupt(&server, &engine_id).await;
            }
        }
        let (text, finish, release) = {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            state.live.flush_all(&ctx);
            for call in state.live.calls.values() {
                if let Some(watch) = &call.watch {
                    watch.cancel();
                }
            }
            if let Some(quiet) = state.live.turn.as_ref().and_then(|turn| turn.quiet.clone()) {
                quiet.stop();
            }
            state.live.emit_usage(&ctx);
            state.live.emit_measurements(&ctx);
            stopped |= state.stop_requested || stop.is_cancelled();
            let turn = state.live.turn.take();
            state.helper_routes.clear();
            state.native_inbox = None;
            state.sending = false;
            state.used = Instant::now();
            state.reused_warm = false;
            state.send_timing.clear();
            let text = turn
                .as_ref()
                .map(|turn| turn.text.iter().map(|section| section.trim()).filter(|section| !section.is_empty()).collect::<Vec<_>>().join("\n\n"))
                .unwrap_or_default();
            let finish = turn.as_ref().and_then(|turn| turn.finish.clone());
            (ctx.scrubber.replace(&text), finish, std::mem::take(&mut state.release_after_turn))
        };
        stop.cancel();
        host.workspace.steerable(&self.id, &params.turn, false);
        host.turn_ended();
        if release {
            let session = self.clone();
            tokio::spawn(async move { session.dispose().await });
        }
        let truncated = text.is_empty() && !stopped && finish.as_deref() == Some("length");
        background.finish(ended.is_ok() && !stopped && !truncated).await;
        ended?;
        if truncated {
            return Err(Failure::formatted(failure::out_of_room()));
        }
        let message = &params.message;
        let sources_only = self.lock().spec.as_ref().is_some_and(|spec| spec.sources_only);
        let stop_reason = (sources_only && message.get("includeStopReason").and_then(Value::as_bool) == Some(true)).then(|| finish.unwrap_or_default());
        Ok(Sent { text, stop_reason })
    }

    async fn start_meter(&self, spec: &Spec, params: &SendParams) -> Outcome<()> {
        let (wire, window, started) = {
            let state = self.lock();
            let source = spec.model.get("source").and_then(Value::as_str).unwrap_or_default();
            let wire = state.connections.iter().find(|entry| entry.name == source).and_then(|entry| entry.wire);
            (wire, state.window, state.live.turn.as_ref().map_or(0, |turn| turn.started))
        };
        let api = match wire {
            Some(crate::gateway::Wire::AnthropicMessages) => "anthropic-messages",
            Some(crate::gateway::Wire::Responses) => "openai-responses",
            Some(crate::gateway::Wire::ChatCompletions) => "openai-completions",
            None => "",
        };
        let meter_spec = params.message.get("meter").cloned().unwrap_or_default();
        let model = Value::Object(spec.model.clone());
        let retention = spec.cache_retention.clone();
        let meter = tokio::task::spawn_blocking(move || crate::meter::Meter::new(&meter_spec, &model, api, &retention, window, started))
            .await
            .map_err(|_| Failure::new("Could not load model prices."))?;
        if let Some(turn) = self.lock().live.turn.as_mut() {
            turn.meter = Some(meter);
        }
        Ok(())
    }

    async fn run(self: &Arc<Self>, host: &Arc<Host>, params: &SendParams, cancel: &CancellationToken, mut done: oneshot::Receiver<Outcome<()>>) -> Outcome<()> {
        if let Some(client) = &host.rust_loop {
            let work = self.native_turn(host, client, params, cancel);
            tokio::pin!(work);
            return tokio::select! {
                biased;
                result = &mut done => {
                    cancel.cancel();
                    // A supervisor or write in flight must settle before the next turn.
                    let _ = work.await;
                    result.unwrap_or_else(|_| Err(Failure::new("The turn ended early.")))
                }
                result = &mut work => result,
            };
        }
        let (server, first) = self.server_for_session(host).await?;
        if self.stopped_or(cancel) {
            return Ok(());
        }
        self.mark_timing("host");
        let mut engine_id = self.ensure_on(host, &server, first).await?;
        host.listen(&server).await?;
        if self.stopped_or(cancel) {
            return Ok(());
        }
        self.mark_timing("session");
        let spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        self.start_meter(&spec, params).await?;
        let message = self.prepare_prompt(&spec, &params.message).await?;
        let Some(message) = message else { return Ok(()) };
        if self.stopped_or(cancel) {
            return Ok(());
        }
        host.settle(&server, &engine_id).await;
        self.watch(host, &server, &params.turn);
        let goal = params.message.get("goal").filter(|goal| goal.is_object()).cloned();
        let mut answer = self.post_first(&server, &engine_id, &message, goal.as_ref()).await;
        if let Err(error) = &answer
            && {
                let state = self.lock();
                state.reused_warm || state.engine.is_some()
            }
            && (error.is_missing() || failure::missing_conversation(&error.message))
        {
            // The engine let the conversation go: it continues in a new one, from Botkins' own copy.
            self.forget_engine(host);
            engine_id = self.ensure_engine_session(host).await?;
            host.listen(&server).await?;
            if self.stopped_or(cancel) {
                return Ok(());
            }
            answer = self.post_first(&server, &engine_id, &message, goal.as_ref()).await;
        }
        let inbox = match answer {
            Ok(answer) => answer,
            Err(error) => {
                // No answer is not a refusal: the engine may have taken the message all the same.
                host.mark_unsettled(&engine_id);
                self.interrupt(&server, &engine_id).await;
                return Err(self.format_failure(&error.message, false).await);
            }
        };
        let Some(inbox) = inbox else { return Ok(()) };
        host.forget_heard(&self.id);
        {
            let mut state = self.lock();
            state.lost.clear();
            let ctx = self.ctx(&mut state);
            if let Some(turn) = state.live.turn.as_mut() {
                turn.executing |= turn.steers.early.remove(&inbox).is_some();
                turn.posted = true;
                turn.posted_id = Some(inbox.clone());
                if let Some(goal) = &params.message.get("goal").filter(|goal| goal.is_object()) {
                    turn.goal = Some(crate::turn::Goal {
                        objective: goal.get("objective").and_then(Value::as_str).unwrap_or_default().to_owned(),
                        resume: goal.get("resume").and_then(Value::as_bool).unwrap_or(false),
                    });
                }
            }
            state.live.emit(&ctx, "user.message", json!({}), Some(inbox.clone()), None);
        }
        host.workspace.steerable(&self.id, &params.turn, true);
        let result = self.wait(&server, &engine_id, &params.turn, cancel, &mut done).await;
        let ended = result;
        let settled = self.lock().live.turn.as_ref().is_none_or(|turn| turn.ended);
        if !settled {
            // Given up on from this side: the engine must not go on with a turn nobody waits for.
            host.mark_unsettled(&engine_id);
            if ended.is_err() {
                self.interrupt(&server, &engine_id).await;
            }
        }
        let ended = match ended {
            Err(error) if !error.formatted && error.code.is_none() => Err(self.format_failure(&error.message, false).await),
            other => other,
        };
        ended.as_ref().map_err(Clone::clone)?;
        // The agent-stop hook may ask the turn to go on.
        let mut rounds = 0;
        while !self.stopped_or(cancel) && self.lock().live.turn.as_ref().is_some_and(|turn| turn.stop_reason != Some("interrupted")) && rounds < 9 {
            rounds += 1;
            let Some(next) = self.after_turn_stop(&spec, &params.turn).await else { break };
            if self.stopped_or(cancel) {
                break;
            }
            let (sender, again) = oneshot::channel();
            {
                let mut state = self.lock();
                if let Some(turn) = state.live.turn.as_mut() {
                    turn.ended = false;
                    turn.text.clear();
                    turn.any = false;
                    turn.section.clear();
                    turn.finish = None;
                    turn.stop_reason = None;
                    turn.executing = false;
                    turn.done = Some(sender);
                }
            }
            server.api.post(&format!("{}/prompt", session_path(&engine_id)), Some(&json!({"text": next})), None, CALL).await?;
            let mut again = again;
            self.wait(&server, &engine_id, &params.turn, cancel, &mut again).await?;
        }
        Ok(())
    }

    fn stopped_or(&self, cancel: &CancellationToken) -> bool {
        cancel.is_cancelled() || self.stopped()
    }

    /// Looks after a quiet turn: it is never failed for being quiet, only when the engine is gone.
    fn watch(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, turn_id: &str) {
        let probe_session = Arc::downgrade(self);
        let probe_host = Arc::downgrade(host);
        let probe: liveness::Probe = Arc::new(move || {
            let (session, host) = (probe_session.clone(), probe_host.clone());
            Box::pin(async move {
                let (Some(session), Some(host)) = (session.upgrade(), host.upgrade()) else { return Ok(false) };
                if host.running().is_none() {
                    return Err(Failure::engine_gone(BRAND));
                }
                session.resync_strict().await
            })
        });
        let (check_host, check_id, check_turn) = (Arc::downgrade(host), self.id.clone(), turn_id.to_owned());
        let on_check: liveness::OnCheck = Arc::new(move |status, started| {
            if let Some(host) = check_host.upgrade() {
                host.workspace.live_check(&check_id, &check_turn, status, started);
            }
        });
        let dead = Arc::downgrade(self);
        let quiet = liveness::watch_quiet(QUIET_CHECK, PROBE, probe, Some(on_check), move |failure| {
            if let Some(session) = dead.upgrade() {
                session.fail(failure);
            }
        });
        let _ = server;
        if let Some(turn) = self.lock().live.turn.as_mut() {
            turn.quiet = Some(quiet);
        }
    }

    async fn wait(
        self: &Arc<Self>,
        server: &Arc<Server>,
        engine_id: &str,
        turn: &str,
        cancel: &CancellationToken,
        done: &mut oneshot::Receiver<Outcome<()>>,
    ) -> Outcome<()> {
        let mut give_up: Option<Instant> = None;
        loop {
            let far = Instant::now() + Duration::from_secs(365 * 24 * 3600);
            tokio::select! {
                biased;
                ended = &mut *done => return match ended {
                    Ok(ended) => ended,
                    Err(_) => Err(Failure::new("The conversation was closed.")),
                },
                _ = cancel.cancelled(), if give_up.is_none() => {
                    self.cancel_steers(server, engine_id).await;
                    self.flush_streams();
                    self.abort_tools();
                    if !self.stop_engine(server, engine_id, turn).await {
                        return Ok(());
                    }
                    give_up = Some(Instant::now() + STOP_WAIT);
                }
                _ = tokio::time::sleep_until(give_up.unwrap_or(far)), if give_up.is_some() => return Ok(()),
            }
        }
    }

    fn flush_streams(&self) {
        let mut state = self.lock();
        let ctx = self.ctx(&mut state);
        state.live.flush_all(&ctx);
    }

    /// Asks the engine to stop the turn. False when nothing was running, so no ending will be heard.
    async fn stop_engine(self: &Arc<Self>, server: &Server, engine_id: &str, turn: &str) -> bool {
        // A turn waiting for a command's result or a goal has no execution to stop: it ends here.
        let idle = {
            let state = self.lock();
            state.live.turn.as_ref().is_some_and(|turn| turn.goal.is_some() || turn.shells.waiting)
        };
        if self.lock().live.turn.as_ref().is_some_and(|turn| turn.goal.is_some()) {
            self.pause_goal(server, engine_id).await;
        }
        let idle = self.end_moved_shells(server).await.unwrap_or(idle);
        for _ in 0..5 {
            if self.interrupt(server, engine_id).await != Some(false) {
                return !idle;
            }
            // The message can be on its way to the model without running yet.
            let began = self.lock().live.turn.as_ref().is_none_or(|current| current.executing);
            let _ = turn;
            if began {
                return false;
            }
            sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// `Some(false)` when nothing was running, `None` when the engine didn't say.
    pub(crate) async fn interrupt(&self, server: &Server, engine_id: &str) -> Option<bool> {
        let answer = server.api.post(&format!("{}/interrupt", session_path(engine_id)), None, None, Duration::from_secs(10)).await.ok()?;
        answer.get("interrupted").and_then(Value::as_bool)
    }

    /// The first message of a turn. With a goal it is the native command; its inbox id is returned, or
    /// `None` when stop came before it was scheduled.
    async fn post_first(&self, server: &Server, engine_id: &str, message: &Message, goal: Option<&Value>) -> Result<Option<String>, ApiError> {
        let path = session_path(engine_id);
        let body = self.payload(&message.prompt, &message.attachments, true);
        let Some(goal) = goal else {
            let answer = server.api.post(&format!("{path}/prompt"), Some(&body), None, CALL).await?;
            return Ok(Some(answer.pointer("/data/id").and_then(Value::as_str).unwrap_or_default().to_owned()));
        };
        let objective = goal.get("objective").and_then(Value::as_str).unwrap_or_default();
        let resume = goal.get("resume").and_then(Value::as_bool).unwrap_or(false);
        let previous = if resume { self.read_goal(server, engine_id).await.ok().flatten() } else { None };
        let continuing = previous.is_some_and(|previous| {
            previous.get("status").and_then(Value::as_str) == Some("paused") && previous.get("objective").and_then(Value::as_str) == Some(objective)
        });
        if self.stopped() {
            return Ok(None);
        }
        let text = body.get("text").cloned().unwrap_or(Value::Null);
        let answer = server.api.post(&format!("{path}/synthetic"), Some(&json!({"text": text, "metadata": {}, "resume": false})), None, CALL).await?;
        let id = answer.pointer("/data/id").and_then(Value::as_str).unwrap_or_default().to_owned();
        if self.stopped() {
            let _ = server.api.delete(&format!("{path}/inbox/{}", segment(&id)), None).await;
            return Ok(None);
        }
        let command = if continuing { "resume".to_owned() } else { format!("\"{objective}\"") };
        if let Err(error) = server.api.post(&format!("{path}/command"), Some(&json!({"name": "goal", "text": command})), None, CALL).await {
            // A failed command must not leave the context waiting for an unrelated later message.
            let _ = server.api.delete(&format!("{path}/inbox/{}", segment(&id)), None).await;
            return Err(error);
        }
        Ok(Some(id))
    }

    pub(crate) async fn read_goal(&self, server: &Server, engine_id: &str) -> Result<Option<Value>, ApiError> {
        let folder = self.lock().engine.as_ref().map(|engine| engine.folder.clone());
        let answer = server.api.post("/api/rpc/opencode.goal/get", Some(&json!({"input": {"sessionID": engine_id}})), folder.as_deref(), CALL).await?;
        Ok(answer.get("output").filter(|output| !output.is_null()).cloned())
    }

    async fn pause_goal(&self, server: &Server, engine_id: &str) {
        let objective = self.lock().live.turn.as_ref().and_then(|turn| turn.goal.as_ref().map(|goal| goal.objective.clone()));
        if let Ok(Some(goal)) = self.read_goal(server, engine_id).await
            && goal.get("status").and_then(Value::as_str) == Some("active")
            && goal.get("objective").and_then(Value::as_str) == objective.as_deref()
        {
            let _ = server.api.post(&format!("{}/command", session_path(engine_id)), Some(&json!({"name": "goal", "text": "pause"})), None, CALL).await;
        }
    }

    /// A message as the engine takes it. The model reads every attachment by its path; a picture the
    /// model can see also goes as a file.
    pub(crate) fn payload(&self, prompt: &str, attachments: &[Value], first: bool) -> Value {
        let state = self.lock();
        let mut head = String::new();
        if first && !state.lost.is_empty() {
            head.push_str(&state.lost);
            head.push_str("\n\n");
        }
        if first && state.plan_mode {
            head.push_str(PLAN_LINE);
        }
        let attached: Vec<(&str, &str, &str)> = attachments
            .iter()
            .filter_map(|file| {
                let path = file.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())?;
                Some((path, file.get("name").and_then(Value::as_str).unwrap_or_default(), file.get("kind").and_then(Value::as_str).unwrap_or_default()))
            })
            .collect();
        let mut text = format!("{head}{prompt}");
        if !attached.is_empty() {
            text.push_str("\n\nAttached:");
            for (path, _, _) in &attached {
                text.push_str("\n- ");
                text.push_str(path);
            }
        }
        let is_image = |path: &str| {
            path.rsplit_once('.').is_some_and(|(_, extension)| ["png", "jpg", "jpeg", "gif", "webp"].iter().any(|kind| extension.eq_ignore_ascii_case(kind)))
        };
        let files: Vec<Value> = attached
            .iter()
            .filter(|(path, _, kind)| state.images && *kind != "directory" && is_image(path))
            .filter_map(|(path, name, _)| url::Url::from_file_path(path).ok().map(|uri| json!({"uri": uri.as_str(), "name": name})))
            .collect();
        let mut body = json!({"text": text});
        if !files.is_empty() {
            body["files"] = Value::Array(files);
        }
        body
    }

    // ── What the engine says ────────────────────────────────────────────────────────────────────

    /// Ends the turn that runs now with an error: the engine it was on is gone, or the turn timed out.
    pub fn fail(self: &Arc<Self>, failure: Failure) {
        let mut state = self.lock();
        let turn = state.live.turn.as_mut();
        let Some(turn) = turn else { return };
        if turn.ended {
            return;
        }
        turn.ended = true;
        if let Some(done) = turn.done.take() {
            let _ = done.send(Err(failure));
        }
    }

    /// The engine this session ran on is gone.
    pub fn engine_ended(self: &Arc<Self>, failure: Failure) {
        self.fail(failure);
        let mut state = self.lock();
        state.engine = None;
        state.generation = None;
        state.endpoint = None;
        state.needs_sync = false;
        state.parked = None;
        let registered = state.registered_id.take();
        drop(state);
        if let Ok(host) = self.host() {
            if let Some(id) = registered {
                host.detach(&id, self.owner);
            }
            host.registries.delete_filter(&self.bridge, self.owner);
            host.registries.delete_timing(&self.bridge, self.owner);
            host.bridge.close(&self.bridge);
            host.forget(self);
        }
    }

    /// Stops the turn that runs now, as the person's Stop does.
    pub fn abort(self: &Arc<Self>) {
        let (turn, quiet) = {
            let mut state = self.lock();
            state.stop_requested = true;
            (state.live.turn.as_ref().map(|turn| turn.cancel.clone()), state.live.turn.as_ref().and_then(|turn| turn.quiet.clone()))
        };
        let _ = quiet;
        self.end_native_jobs();
        self.cancel_commands();
        if let Some(turn) = turn {
            turn.cancel();
        }
    }

    /// One event of this chat's engine session (or a helper's).
    pub async fn received(self: &Arc<Self>, kind: &str, data: &Value, child: bool) {
        let mut after = Vec::new();
        {
            let mut state = self.lock();
            // interrupt?resume=true ends the superseded answer, not the workspace turn.
            // Its replacement execution still owns this turn, its meter and its inbox.
            if !child
                && kind == "session.execution.interrupted"
                && data["reason"] == "user"
                && !state.closed
                && !state.stop_requested
                && let Some(turn) = state.live.turn.as_mut()
                && turn.preempting
                && !turn.interrupted
                && !turn.cancel.is_cancelled()
            {
                turn.preempting = false;
                turn.section.clear();
                turn.text.clear();
                turn.any = false;
                turn.finish = None;
                turn.steers.cut = true;
                return;
            }
            let ctx = self.ctx(&mut state);
            if let Some(turn) = state.live.turn.as_mut() {
                turn.signs += 1;
                turn.last_sign = Instant::now();
                if let Some(quiet) = &turn.quiet {
                    quiet.touch();
                }
            }
            state.live.hear(&ctx, kind, data, child, &mut after);
        }
        self.commands_heard(kind, data);
        self.tool_seen(kind, data);
        self.carry_out(after).await;
    }

    pub(crate) async fn carry_out(self: &Arc<Self>, after: Vec<After>) {
        for next in after {
            match next {
                After::Permission(request) => {
                    tokio::spawn(self.clone().permission(request));
                }
                After::Form(form) => {
                    tokio::spawn(self.clone().form(form));
                }
                After::Watch { call, shell, agent, stop } => {
                    tokio::spawn(self.clone().watch_shell(call, shell, agent, stop));
                }
                After::Done(done, ended) => {
                    let _ = done.send(ended);
                }
                After::Goal => {
                    tokio::spawn(self.clone().finish_goal());
                }
                After::Delivered => {}
                After::LeftRunning { call, shell } => {
                    if let Ok(host) = self.host()
                        && host.rust_loop.is_some()
                    {
                        host.native_shells.announced(self, call);
                        continue;
                    }
                    let folder = self.lock().engine.as_ref().map(|engine| engine.folder.clone());
                    if let (Some(folder), Ok(host)) = (folder, self.host()) {
                        host.note_left(&self.id, call, shell, folder);
                    }
                }
                After::Release => {
                    let turn = self.lock().live.turn.as_ref().map(|turn| turn.id.clone());
                    if let Some(turn) = turn {
                        tokio::spawn(self.clone().release_shells(turn));
                    }
                }
            }
        }
    }

    /// A goal's execution ended: the native verdict decides, and a goal that is still active goes on.
    async fn finish_goal(self: Arc<Self>) {
        let Ok(host) = self.host() else { return };
        let Some(server) = host.running() else {
            self.fail(Failure::new("The goal session stopped."));
            return;
        };
        let (engine_id, objective, turn_id) = {
            let state = self.lock();
            (
                state.engine.as_ref().map(|engine| engine.id.clone()),
                state.live.turn.as_ref().and_then(|turn| turn.goal.as_ref().map(|goal| goal.objective.clone())),
                state.live.turn.as_ref().map(|turn| turn.id.clone()),
            )
        };
        let (Some(engine_id), Some(objective), Some(turn_id)) = (engine_id, objective, turn_id) else { return };
        let still = |session: &Self| session.lock().live.turn.as_ref().is_some_and(|turn| turn.id == turn_id && !turn.ended);
        let goal = match self.read_goal(&server, &engine_id).await {
            Ok(goal) => goal,
            Err(error) => {
                self.fail(Failure::new(error.message));
                return;
            }
        };
        if !still(&self) {
            return;
        }
        let verdict = match goal {
            Some(goal) if goal.get("objective").and_then(Value::as_str) == Some(objective.as_str()) => goal,
            _ => {
                self.fail(Failure::new("This goal changed. Reopen it to see the latest version."));
                return;
            }
        };
        let status = verdict.get("status").and_then(Value::as_str).unwrap_or_default();
        if status == "active" {
            return;
        }
        if status != "paused" && status != "complete" {
            self.fail(Failure::new("The goal ended without a verdict. Review it before resuming."));
            return;
        }
        let reason = self.scrub(verdict.get("reason").and_then(Value::as_str).unwrap_or_default());
        self.emit("session.goal", json!({"status": status, "reason": reason}), None);
        let mut after = Vec::new();
        {
            let mut state = self.lock();
            if let Some(turn) = state.live.turn.as_mut() {
                turn.end(Ok(()), &mut after);
            }
        }
        for next in after {
            if let After::Done(done, ended) = next {
                let _ = done.send(ended);
            }
        }
    }

    /// Shows what a running command prints, until its call ends.
    async fn watch_shell(self: Arc<Self>, call: String, shell: String, agent: Option<String>, stop: CancellationToken) {
        let Some(folder) = self.lock().engine.as_ref().map(|engine| engine.folder.clone()) else { return };
        let mut cursor = 0u64;
        loop {
            let Some(server) = self.host().ok().and_then(|host| host.running()) else { return };
            let path = format!("/api/shell/{}/output?cursor={cursor}&limit=32768", segment(&shell));
            if let Ok(answer) = server.api.get(&path, Some(&folder), Duration::from_secs(10)).await {
                let answer = api::data(answer);
                cursor = answer.get("cursor").and_then(Value::as_u64).unwrap_or(cursor).max(cursor);
                let printed = answer.get("output").and_then(Value::as_str).unwrap_or_default();
                if !printed.is_empty() && !stop.is_cancelled() {
                    let mut state = self.lock();
                    let ctx = self.ctx(&mut state);
                    state.live.emit(&ctx, "tool.shell_output", json!({"toolCallId": call, "text": printed}), None, agent.clone());
                }
            }
            tokio::select! {
                _ = stop.cancelled() => return,
                _ = sleep(SHELL_EVERY) => {}
            }
        }
    }

    /// What a quiet spell, or a stream that dropped, asks of the engine. Fails only when the turn
    /// can't go on: the engine stopped, or (`strict`) no longer has the session. A turn that ended
    /// unheard is finished from what the engine stored.
    async fn look(self: &Arc<Self>, strict: bool) -> Outcome<bool> {
        let Some(server) = self.host().ok().and_then(|host| host.running()) else {
            return Err(Failure::engine_gone(BRAND));
        };
        let Some((turn_id, engine_id, started, revision)) = ({
            let state = self.lock();
            state.live.turn.as_ref().zip(state.engine.as_ref()).map(|(turn, engine)| (turn.id.clone(), engine.id.clone(), turn.started, turn.shells.revision))
        }) else {
            return Ok(false);
        };
        let path = session_path(&engine_id);
        let info = match server.api.get(&path, None, LOOK).await {
            Ok(answer) => api::data(answer),
            Err(error) if strict && error.is_missing() => {
                return Err(Failure::coded(failure::SESSION_LOST, format!("{BRAND} no longer has this conversation.")));
            }
            Err(_) => return Ok(false),
        };
        let at = |name: &str| info.pointer(&format!("/time/{name}")).and_then(Value::as_f64).unwrap_or_default() as u64;
        // An idle time alone is no ending: a steer's own interruption leaves one, and the session goes on at once.
        // The engine keeps that time while the session is busy again, with a later `time.busy`.
        let over = at("idle") >= started && at("busy") < at("idle");
        let mut after = Vec::new();
        {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            let Some(turn) = state.live.turn.as_mut().filter(|turn| turn.id == turn_id && turn.posted && !turn.ended) else {
                return Ok(false);
            };
            turn.executing |= at("busy") >= started;
            if turn.steers.pending > 0 || turn.shells.revision != revision {
                return Ok(true);
            }
            if over && info.get("outcome").and_then(Value::as_str) == Some("failed") {
                let failure = Failure::formatted(failure_text(&turn.failure));
                turn.end(Err(failure), &mut after);
            }
            let _ = ctx;
        }
        if !after.is_empty() {
            self.carry_out(after).await;
            return Ok(true);
        }
        if !over {
            self.find_asks(&server, &path).await;
            return Ok(info.get("id").and_then(Value::as_str) == Some(engine_id.as_str()));
        }
        let Ok(answer) = server.api.get(&format!("{path}/message?order=desc&limit=100"), None, LOOK).await else {
            return Ok(false);
        };
        let messages = api::data(answer);
        let mut after = Vec::new();
        {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            let open =
                state.live.turn.as_ref().is_some_and(|turn| turn.id == turn_id && !turn.ended && turn.steers.pending == 0 && turn.shells.revision == revision);
            if open {
                state.live.finish_from(&ctx, messages.as_array().map(Vec::as_slice).unwrap_or_default(), at("idle"), &mut after);
            }
        }
        self.carry_out(after).await;
        Ok(true)
    }

    pub async fn resync(self: &Arc<Self>) {
        let _ = self.look(false).await;
    }

    async fn resync_strict(self: &Arc<Self>) -> Outcome<bool> {
        self.look(true).await
    }

    /// A card whose request went by while the stream was down would be waited for forever.
    async fn find_asks(self: &Arc<Self>, server: &Server, path: &str) {
        for (part, kind) in [("permission", "permission.asked"), ("form", "form.created")] {
            if let Ok(answer) = server.api.get(&format!("{path}/{part}"), None, LOOK).await {
                for request in api::data(answer).as_array().into_iter().flatten() {
                    self.received(kind, request, false).await;
                }
            }
        }
    }

    // ── Steering ────────────────────────────────────────────────────────────────────────────────

    /// Adds a message to the turn that runs now. False when there is no such turn, so the message
    /// waits for the next one.
    pub async fn steer(self: &Arc<Self>, message: Message) -> Outcome<bool> {
        self.steer_for(message, None).await
    }

    pub(crate) async fn steer_for(self: &Arc<Self>, message: Message, expected: Option<&str>) -> Outcome<bool> {
        let host = self.host()?;
        let _order = self.steering.lock().await;
        if host.rust_loop.is_some() {
            return Ok(self.native_steer(message, expected).await);
        }
        let Some(server) = host.running() else { return Ok(false) };
        let spec = self.spec();
        let message = match &spec {
            Some(spec) => match self.prepare_steer(spec, &message).await {
                Some(message) => message,
                None => return Ok(false),
            },
            None => message,
        };
        let (answered, posting) = oneshot::channel();
        let (engine_id, turn_id, mut body) = {
            let mut state = self.lock();
            let body = {
                drop(state);
                let body = self.payload(&message.prompt, &message.attachments, false);
                state = self.lock();
                body
            };
            let Some(engine_id) = state.engine.as_ref().map(|engine| engine.id.clone()) else { return Ok(false) };
            let Some(turn) = state.live.turn.as_mut().filter(|turn| turn.posted && !turn.ended && !turn.cancel.is_cancelled()) else { return Ok(false) };
            // Counted before it goes out, so the turn can't end in between without it.
            turn.steers.pending += 1;
            turn.steers.posting = Some(posting);
            (engine_id, turn.id.clone(), body)
        };
        body["delivery"] = json!("steer");
        let generation = host.gateway.generation(&engine_id);
        let answer = server.api.post(&format!("{}/prompt", session_path(&engine_id)), Some(&body), None, CALL).await;
        let id = answer.as_ref().ok().and_then(|answer| answer.pointer("/data/id")).and_then(Value::as_str).map(str::to_owned);
        let mut after = Vec::new();
        let mut hold = false;
        let mut over = true;
        {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            let mut finish = false;
            if let Some(turn) = state.live.turn.as_mut().filter(|turn| turn.id == turn_id && !turn.ended) {
                over = false;
                let steers = &mut turn.steers;
                match &id {
                    // The engine takes it and goes on: an ending it sent before is not this turn's end.
                    Some(id) => {
                        steers.ended_meanwhile = false;
                        if let Some(endings) = steers.early.remove(id) {
                            steers.delivered.insert(id.clone());
                            steers.pending = steers.pending.saturating_sub(1);
                            // Only an ending after the delivery can hold its answer.
                            finish = steers.endings > endings && steers.pending == 0;
                        } else {
                            steers.waiting.insert(id.clone());
                            hold = true;
                        }
                    }
                    None => {
                        steers.pending = steers.pending.saturating_sub(1);
                        finish = steers.pending == 0 && steers.ended_meanwhile;
                    }
                }
            }
            if finish {
                state.live.finish_execution(&ctx, &mut after);
            }
        }
        // A Stop that waited for this takes it back now.
        drop(answered);
        self.carry_out(after).await;
        if over && let Some(id) = &id {
            return Ok(self.take_back(&server, &engine_id, id).await);
        }
        if hold && let Some(generation) = generation {
            self.interrupt_generation(&server, &engine_id, &turn_id, generation).await;
        }
        if hold {
            tokio::spawn(self.clone().release_shells(turn_id));
        }
        match answer {
            Ok(_) => Ok(true),
            Err(error) => Err(self.format_failure(&error.message, false).await),
        }
    }

    /// Only the request active before admission is interrupted. A later one may already include the steer.
    async fn interrupt_generation(&self, server: &Server, engine_id: &str, turn_id: &str, generation: crate::gateway::Generation) {
        let release = {
            let mut state = self.lock();
            if state.stop_requested || state.closed || state.open_cards > 0 || !state.native_jobs.is_empty() || state.active_bridge > 0 {
                return;
            }
            let Some(turn) = state.live.turn.as_mut() else { return };
            if turn.id != turn_id
                || turn.ended
                || turn.goal.is_some()
                || turn.preempting
                || turn.interrupted
                || turn.cancel.is_cancelled()
                || turn.steers.pending == 0
            {
                return;
            }
            let Some(release) = generation() else { return };
            turn.preempting = true;
            release
        };
        let interrupted = server
            .api
            .post(&format!("{}/interrupt?resume=true", session_path(engine_id)), None, None, Duration::from_secs(2))
            .await
            .ok()
            .and_then(|answer| answer.get("interrupted").and_then(Value::as_bool))
            .unwrap_or(false);
        release(interrupted);
        if !interrupted && let Some(turn) = self.lock().live.turn.as_mut().filter(|turn| turn.id == turn_id) {
            turn.preempting = false;
        }
    }

    /// The model reads a steer only when its running tools return, so a long command would hold it. The engine moves the
    /// command to the background: it keeps running, the steer is read now, and the result comes later in this turn, as for
    /// a command whose time ran out. Other tools aren't touched. The engine gives the same empty answer when the command
    /// isn't registered yet, so this asks again, less and less often, until the command has moved or the steer is read.
    async fn release_shells(self: Arc<Self>, turn_id: String) {
        let mut wait = RELEASE_EVERY;
        let mut run = None;
        let mut failed = false;
        loop {
            let engine_id = {
                let mut state = self.lock();
                let held = state.live.holding_steer(&turn_id);
                if held.is_empty() || state.stop_requested || state.closed {
                    return;
                }
                let Some(engine_id) = state.engine.as_ref().map(|engine| engine.id.clone()) else { return };
                let Some(turn) = state.live.turn.as_mut() else { return };
                if run.is_none() {
                    turn.shells.releasing += 1;
                }
                if *run.get_or_insert(turn.shells.releasing) != turn.shells.releasing {
                    return;
                }
                // Noted before the request, so a Stop that races it still ends the command.
                for shell in held {
                    turn.shells.moved.entry(shell).or_default();
                }
                engine_id
            };
            let Some(server) = self.host().ok().and_then(|host| host.running()) else { return };
            // The steer is taken either way: at worst it is read when the command ends.
            if let Err(error) = server.api.post(&format!("{}/background", session_path(&engine_id)), None, None, Duration::from_secs(2)).await
                && !std::mem::replace(&mut failed, true)
            {
                tracing::warn!("Could not move a command to the background for steering: {}", self.scrub(&error.message));
            }
            sleep(wait).await;
            wait *= 2;
        }
    }

    /// Ends the commands that a steer moved to the background. Each one's end wakes the session, so this waits for that
    /// receipt: the interrupt that follows then also ends the reply it started. `None` when there was no command to end;
    /// otherwise whether the session is idle now, so that the interrupt brings no ending.
    async fn end_moved_shells(&self, server: &Server) -> Option<bool> {
        let (folder, ending) = {
            let mut state = self.lock();
            let folder = state.engine.as_ref().map(|engine| engine.folder.clone());
            let turn = state.live.turn.as_mut().filter(|turn| !turn.shells.moved.is_empty())?;
            turn.shells.ending = true;
            let ending: Vec<(String, oneshot::Receiver<()>)> = turn
                .shells
                .moved
                .iter_mut()
                .map(|(shell, waits)| {
                    let (over, wait) = oneshot::channel();
                    *waits = Some(over);
                    (shell.clone(), wait)
                })
                .collect();
            (folder, ending)
        };
        let end = |shell: String, over: oneshot::Receiver<()>| {
            let folder = folder.clone();
            async move {
                let path = format!("/api/shell/{}", segment(&shell));
                if let Err(error) = server.api.delete(&path, folder.as_deref()).await
                    && !error.is_missing()
                {
                    tracing::warn!("Could not stop a command: {}", self.scrub(&error.message));
                }
                let _ = over.await;
            }
        };
        let _ = tokio::time::timeout(RECEIPT_WAIT, futures_util::future::join_all(ending.into_iter().map(|(shell, over)| end(shell, over)))).await;
        let mut state = self.lock();
        let turn = state.live.turn.as_mut()?;
        turn.shells.moved.clear();
        turn.shells.ending = false;
        Some(turn.goal.is_some() || turn.shells.waiting)
    }

    /// Stop must remove undelivered inbox items before the engine sees the aborted tool result. It waits for a message on its
    /// way: one that arrived behind the interrupt would start a reply that nobody follows. True when the model has one of
    /// them already.
    async fn cancel_steers(self: &Arc<Self>, server: &Server, engine_id: &str) -> bool {
        let posting = self.lock().live.turn.as_mut().and_then(|turn| turn.steers.posting.take());
        if let Some(posting) = posting {
            let _ = tokio::time::timeout(RECEIPT_WAIT, posting).await;
        }
        let waiting: Vec<String> = {
            let state = self.lock();
            state.live.turn.as_ref().map(|turn| turn.steers.waiting.iter().cloned().collect()).unwrap_or_default()
        };
        let mut read = false;
        for id in waiting {
            match self.take_from_inbox(server, engine_id, &id).await {
                Ok(()) => {
                    if let Some(turn) = self.lock().live.turn.as_mut()
                        && turn.steers.waiting.remove(&id)
                    {
                        turn.steers.pending = turn.steers.pending.saturating_sub(1);
                    }
                }
                Err(error) => read |= error.is_missing(),
            }
        }
        read
    }

    async fn take_from_inbox(&self, server: &Server, engine_id: &str, id: &str) -> Result<(), ApiError> {
        server.api.delete(&format!("{}/inbox/{}", session_path(engine_id), segment(id)), None).await.map(|_| ())
    }

    /// The turn ended while the message was on its way, and the idle engine would answer it with nobody there. False when it
    /// could be taken back, so that it waits for the next turn. A reply that it began already ends here.
    async fn take_back(&self, server: &Server, engine_id: &str, id: &str) -> bool {
        if self.take_from_inbox(server, engine_id, id).await.is_ok() {
            return false;
        }
        let alone = self.lock().live.turn.as_ref().is_none_or(|turn| turn.ended);
        if alone {
            self.interrupt(server, engine_id).await;
        }
        true
    }

    // ── Everything else ─────────────────────────────────────────────────────────────────────────

    /// Turns a failure's words into what the person reads: no engine name, no secret, and a content
    /// filter or the plugin's `onErrorOccurred` hook told.
    pub(crate) async fn format_failure(self: &Arc<Self>, raw: &str, stopped: bool) -> Failure {
        let said = botkins_wording(raw.trim());
        let clean = self.scrub(&said);
        if failure::is_content_filter(&said) || failure::is_content_filter(&clean) {
            return failure::content_filter(&clean);
        }
        let text = if clean.is_empty() { format!("{BRAND} couldn't finish this reply.") } else { clean };
        if !stopped && !self.stopped() {
            let shown = self.error_occurred_hook(&text).await;
            return Failure::formatted(shown);
        }
        Failure::formatted(text)
    }

    pub async fn switch_model(self: &Arc<Self>, mut model: Map<String, Value>) -> Outcome<()> {
        let host = self.host()?;
        resolve_connection(&host, &mut model).await?;
        let engine = {
            let mut state = self.lock();
            if state.needs_sync || state.engine.is_none() {
                if let Some(spec) = state.spec.as_mut() {
                    spec.model = model.clone();
                }
                return Ok(());
            }
            state.engine.clone()
        };
        let Some(engine) = engine else { return Ok(()) };
        let server = host.server().await?;
        let wanted = config::engine_model_ref(&model)?;
        let found = host.gateway.connections(&self.selection(&model)).await?;
        let connection = model.get("source").and_then(Value::as_str).unwrap_or_default().to_owned();
        let id = model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
        host.ensure_model(&server, &engine.folder, &found, &connection, &id).await?;
        server.api.post(&format!("{}/model", session_path(&engine.id)), Some(&json!({"model": wanted})), None, CALL).await?;
        let (window, images) = self.model_facts(&found, &connection, &id);
        let mut spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        spec.model = model;
        {
            let mut state = self.lock();
            let active = state.engine.as_mut().filter(|active| active.id == engine.id).ok_or_else(|| Failure::engine_gone(BRAND))?;
            active.model = wanted;
            state.connections = found;
            (state.window, state.images) = (window, images);
            if let Some(current) = state.spec.as_mut() {
                current.model = spec.model.clone();
            }
        }
        self.register(&host, &engine.id, &spec);
        Ok(())
    }

    pub async fn set_mode(self: &Arc<Self>, mode: &str) -> Outcome<bool> {
        let plan = mode == "plan";
        let changed = {
            let mut state = self.lock();
            let changed = state.plan_mode != plan;
            state.plan_mode = plan;
            if changed && state.engine.is_some() {
                // Let the warm sync update the agent, permissions, tools and gateway prompt together before send.
                state.needs_sync = true;
            }
            changed
        };
        let _ = changed;
        Ok(true)
    }

    /// The engine answers from the conversation's context without adding to it.
    pub async fn side_question(self: &Arc<Self>, question: &str) -> Outcome<String> {
        self.side_question_cancel(question, &CancellationToken::new()).await
    }

    pub(crate) async fn side_question_cancel(self: &Arc<Self>, question: &str, cancel: &CancellationToken) -> Outcome<String> {
        let host = self.host()?;
        let _busy = host.busy();
        if let Some(client) = &host.rust_loop {
            return self.native_side(&host, client, question, cancel).await;
        }
        let id = self.ensure_engine_session(&host).await?;
        let server = host.server().await?;
        let answer = server.api.post(&format!("{}/generate", session_path(&id)), Some(&json!({"prompt": question})), None, Duration::from_secs(180)).await?;
        let text = api::data(answer).get("text").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();
        if text.is_empty() {
            return Err(Failure::new(format!("{BRAND} returned an empty side answer.")));
        }
        Ok(self.scrub(&text))
    }

    pub async fn compact(self: &Arc<Self>) -> Outcome<()> {
        self.compact_cancel(&CancellationToken::new()).await
    }

    pub(crate) async fn compact_cancel(self: &Arc<Self>, cancel: &CancellationToken) -> Outcome<()> {
        let host = self.host()?;
        let _work = self.work.lock().await;
        let _busy = host.busy();
        if let Some(client) = &host.rust_loop {
            return self.native_compact(&host, client, None, cancel).await;
        }
        let id = self.ensure_engine_session(&host).await?;
        let server = host.server().await?;
        server.api.post(&format!("{}/compact", session_path(&id)), Some(&json!({})), None, CALL).await?;
        let _ = server.api.post(&format!("/api/experimental/session/{}/wait", segment(&id)), None, None, Duration::from_secs(300)).await;
        Ok(())
    }

    /// The `update_plan` tool: this chat's checklist, which is kept over a restart of the engine.
    pub(crate) fn save_plan(&self, spec: &Spec, input: &Value) -> Outcome<ToolAnswer> {
        let rows = crate::plan::checked_plan(input).map_err(Failure::new)?;
        let plan = crate::plan::to_todo_result(&Value::Array(rows)).unwrap_or_else(|| json!({"rows": [], "dependencies": []}));
        {
            let mut state = self.lock();
            state.plan = plan.clone();
            state.plan_set = true;
        }
        if !spec.temporary
            && let Ok(host) = self.host()
        {
            host.store.set_fields(&self.id, [("folder", json!(spec.folder)), ("plan", plan.clone())]);
        }
        self.emit("session.todos_changed", json!({}), None);
        Ok(ToolAnswer { content: vec![json!({"type": "text", "text": crate::plan::saved_text(&plan)})], is_error: false })
    }

    pub fn todos(&self) -> Value {
        let state = self.lock();
        if state.plan_set {
            return state.plan.clone();
        }
        state
            .live
            .todos
            .clone()
            .or_else(|| state.plan.get("rows").and_then(Value::as_array).filter(|rows| !rows.is_empty()).map(|_| state.plan.clone()))
            .unwrap_or(Value::Null)
    }

    pub fn current_model(&self) -> Value {
        let state = self.lock();
        match state.spec.as_ref() {
            Some(spec) => json!({"model": spec.model.get("model"), "reasoningEffort": spec.model.get("reasoningEffort")}),
            None => Value::Null,
        }
    }

    /// Whether a running command or helper can be stopped alone.
    pub fn can_stop(&self, id: &str) -> bool {
        let state = self.lock();
        state.live.turn.is_some()
            && state
                .live
                .calls
                .get(id)
                .is_some_and(|call| (call.shell.is_some() || call.name == "shell" && state.running.contains_key(id)) && !call.done && !call.cancelled)
    }

    /// Ends one running tool call, so only it fails and the turn goes on.
    pub async fn cancel_tool(self: &Arc<Self>, id: &str, reason: &str) -> bool {
        if self.lock().live.turn.is_none() {
            return false;
        }
        if self.cancel_bridge_tool(id, reason) {
            // Stop can race admission, before a running call is published as a job.
            if let Ok(host) = self.host() {
                host.native_shells.stop(&self.id, id).await;
            }
            return true;
        }
        let (shell, folder) = {
            let mut state = self.lock();
            let Some(call) = state.live.calls.get_mut(id).filter(|call| !call.done && call.shell.is_some()) else { return false };
            call.cancelled = true;
            if let Some(watch) = call.watch.take() {
                watch.cancel();
            }
            (call.shell.clone(), state.engine.as_ref().map(|engine| engine.folder.clone()))
        };
        let (Some(shell), Some(server)) = (shell, self.host().ok().and_then(|host| host.running())) else { return false };
        server.api.delete(&format!("/api/shell/{}", segment(&shell)), folder.as_deref()).await.is_ok()
    }

    pub async fn stop_helper(self: &Arc<Self>, id: &str) -> Outcome<()> {
        if self.cancel_tool(id, "Stopped by the user.").await { Ok(()) } else { Err(Failure::new("That command is no longer running.")) }
    }

    // ── Closing ─────────────────────────────────────────────────────────────────────────────────

    /// Ends this use of the session. A session that can wait for the next turn is parked warm.
    pub async fn close(self: &Arc<Self>, discard: bool) {
        let sending = self.is_sending();
        if sending {
            self.abort();
        }
        let _work = self.work.lock().await;
        let can_park = {
            let state = self.lock();
            let native = self.host.upgrade().is_some_and(|host| host.rust_loop.is_some());
            !discard
                && !sending
                && !state.closed
                && !state.release_after_turn
                && !state.sending
                && state.spec.as_ref().is_some_and(|spec| {
                    if native {
                        Self::native_candidate(spec) && !state.stop_requested && state.running.is_empty() && state.open_cards == 0
                    } else {
                        state.engine.is_some() && !spec.temporary
                    }
                })
        };
        if can_park {
            self.park();
            return;
        }
        if discard && let Ok(host) = self.host() {
            host.native_shells.cancel_session(&self.id).await;
        }
        self.dispose().await;
    }

    /// Keeps the session ready for the next turn: it holds its engine session and bridge until it is evicted.
    fn park(self: &Arc<Self>) {
        let Ok(host) = self.host() else { return };
        {
            let mut state = self.lock();
            state.used = Instant::now();
            state.parked = Some(state.used);
            if host.rust_loop.is_some() {
                // Preserve reusable skills and prompt renewal. Never retain
                // previous result filters, credentials or grants across turns.
                state.live = Live::default();
                state.filtered.clear();
                state.filtered_order.clear();
                state.mcp_grants.clear();
                state.helper_routes.clear();
                state.mcp_resolved.clear();
                state.mcp_secrets.clear();
                state.mcp_listings.clear();
                state.seen_tools = Default::default();
                state.unavailable.clear();
                state.scrubber = None;
                state.connections.clear();
                state.registered_id = None;
                state.renewed = None;
                if let Some(spec) = &mut state.spec {
                    spec.mcp_servers.clear();
                }
            }
        }
        if host.rust_loop.is_some() {
            host.gateway.clear_session(&self.id);
            host.registries.delete_filter(&self.bridge, self.owner);
            host.registries.delete_timing(&self.bridge, self.owner);
        }
        host.bridge.close(&self.bridge);
        host.park(self);
    }

    /// Lets go of the session: its engine session stays with the engine. `delete` removes it too.
    pub async fn dispose(self: &Arc<Self>) {
        self.finish_dispose(false).await;
    }

    pub async fn delete(self: &Arc<Self>) {
        self.abort();
        let _work = self.work.lock().await;
        self.finish_dispose(true).await;
    }

    async fn finish_dispose(self: &Arc<Self>, delete: bool) {
        let Ok(host) = self.host() else { return };
        self.end_native_jobs();
        if delete {
            host.native_shells.cancel_session(&self.id).await;
        }
        let (engine, endpoint, temporary, hooked) = {
            let mut state = self.lock();
            if state.closed && state.engine.is_none() {
                return;
            }
            state.closed = true;
            state.helper_routes.clear();
            state.parked = None;
            (state.engine.take(), state.endpoint.take(), state.spec.as_ref().is_some_and(|spec| spec.temporary), state.spec.is_some())
        };
        if hooked {
            self.session_end_hook().await;
        }
        host.forget(self);
        host.gateway.clear_session(&self.id);
        host.registries.delete_filter(&self.bridge, self.owner);
        host.registries.delete_timing(&self.bridge, self.owner);
        host.set_compaction(&self.id, None);
        if endpoint.is_some() {
            host.bridge.close(&self.bridge);
        }
        if delete || temporary {
            host.bridge.forget(&self.id);
            host.gateway.delete_context(&self.bridge);
        }
        let Some(engine) = engine else { return };
        host.detach(&engine.id, self.owner);
        if let Some(server) = host.running() {
            host.remove_tools(&server, &engine.folder, &self.bridge).await;
            if delete || temporary {
                let _ = server.api.delete(&session_path(&engine.id), None).await;
            }
        }
        if delete {
            host.store.delete(&self.id);
        }
    }

    /// What the `/` menu lists: Botkins' commands, the skills, the tools and the chat's servers. A
    /// server the engine refused, or one Botkins couldn't set up, is listed as unavailable. With
    /// `tools: false` (a typed command's lookup) a server's tools would not be asked for; they are not listed yet.
    pub async fn inventory(self: &Arc<Self>, tools: Option<Value>) -> Outcome<Value> {
        // A typed command's lookup (`tools: false`) lists a server's tools only as already seen, so resolving a message never waits on a server.
        let list_tools = tools.as_ref().is_none_or(bk_base::json::truthy);
        let spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        let mut unavailable: Vec<String> = spec.unavailable.clone();
        for name in self.lock().unavailable.clone() {
            if !unavailable.contains(&name) {
                unavailable.push(name);
            }
        }
        let wanted: Vec<String> = spec.mcp_servers.keys().filter(|name| !unavailable.contains(name)).cloned().collect();
        let mut servers: Vec<crate::inventory::ServerView> = wanted
            .iter()
            .map(|name| crate::inventory::ServerView { name: name.clone(), status: "not started".into(), tools: self.seen_mcp_tools(name) })
            .collect();
        let running = self.lock().engine.is_some();
        if list_tools && !wanted.is_empty() && self.host()?.rust_loop.is_some() {
            let found = self.native_servers(&spec, None, &CancellationToken::new()).await;
            for view in &mut servers {
                if let Some(server) = found.iter().find(|s| s.name == view.name) {
                    view.status = "connected".into();
                    view.tools = server
                        .tools
                        .iter()
                        .filter_map(|t| Some(json!({"name":t["name"].as_str()?,"description":t["description"].as_str().unwrap_or_default()})))
                        .collect();
                } else {
                    view.status = "failed".into();
                }
            }
        }
        if !wanted.is_empty()
            && running
            && let Ok(host) = self.host()
            && let Some(server) = host.running()
        {
            let folder = spec.folder.clone();
            let read = || async { server.api.get("/api/mcp", Some(&folder), Duration::from_secs(10)).await.map(crate::api::data).unwrap_or(Value::Null) };
            let mut list = read().await;
            for _ in 0..30 {
                let pending = list.as_array().into_iter().flatten().any(|entry| {
                    entry.get("name").and_then(Value::as_str).is_some_and(|name| wanted.iter().any(|wanted| wanted == name))
                        && entry.pointer("/status/status").and_then(Value::as_str) == Some("pending")
                });
                if !pending {
                    break;
                }
                sleep(Duration::from_millis(500)).await;
                list = read().await;
            }
            for view in &mut servers {
                let status = list
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|entry| entry.get("name").and_then(Value::as_str) == Some(view.name.as_str()))
                    .and_then(|entry| entry.pointer("/status/status"))
                    .and_then(Value::as_str);
                view.tools = if status == Some("connected") && list_tools { self.mcp_tools(&view.name).await } else { self.seen_mcp_tools(&view.name) };
                view.status = match status {
                    Some("needs_auth") => "needs-auth".into(),
                    Some(other) => other.to_owned(),
                    None => "failed".into(),
                };
            }
        }
        for name in unavailable {
            servers.push(crate::inventory::ServerView { name, status: "unavailable".into(), tools: Vec::new() });
        }
        let native = crate::skills::choices(&self.skill_support(&spec).list);
        let mut menu = crate::inventory::build_inventory("Botkins", &spec.tools, &servers, &native, true);
        let allowed = match (spec.plugin_commands.is_some(), self.host()) {
            (true, Ok(host)) => host.workspace.plugins_allowed(&self.id).await,
            _ => false,
        };
        crate::server_tools::botkins_menu(&mut menu, &spec, allowed);
        Ok(menu)
    }

    pub fn set_release_after_turn(&self) {
        self.lock().release_after_turn = true;
    }
}

/// A prompt as a turn gives it.
#[derive(Clone, Debug, Default)]
pub struct Message {
    pub prompt: String,
    pub attachments: Vec<Value>,
}

impl Message {
    pub fn from_map(message: &Map<String, Value>) -> Self {
        Self {
            prompt: message.get("prompt").and_then(Value::as_str).unwrap_or_default().to_owned(),
            attachments: message.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default(),
        }
    }
}

pub fn session_path(engine_id: &str) -> String {
    format!("/api/session/{}", segment(engine_id))
}

fn is_missing_failure(failure: &Failure) -> bool {
    failure::missing_conversation(&failure.message)
}

fn same_model(has: Option<&Value>, wanted: &Value) -> bool {
    let part = |model: &Value, name: &str| model.get(name).and_then(Value::as_str).map(str::to_owned);
    let variant = |model: &Value| part(model, "variant").unwrap_or_else(|| "default".into());
    has.is_some_and(|has| part(has, "id") == part(wanted, "id") && part(has, "providerID") == part(wanted, "providerID") && variant(has) == variant(wanted))
}

/// What a person reads of the connection the model is on.
pub fn transport_label(source: &str) -> Option<String> {
    let source = source.strip_prefix("botkins-").unwrap_or(source);
    let label = match source {
        "claude" => "Claude SDK",
        "chatgpt" | "codex" => "ChatGPT",
        "opencode" => "OpenCode",
        "copilot" | "copilot-claude" | "copilot-chat" => "GitHub Copilot",
        "openrouter" | "openrouter-responses" => "OpenRouter",
        "foundry" | "foundry-responses" => "Azure Foundry",
        "openai-api" | "openai-api-responses" => "OpenAI endpoint",
        _ => return None,
    };
    Some(label.to_owned())
}

/// Names the connection that a model is on, in the session's own copy of the choice and never in
/// the saved one: a plan can have several, one for each API that its models speak.
pub(crate) async fn resolve_connection(host: &Host, model: &mut Map<String, Value>) -> Outcome<()> {
    match host.gateway.connection_of(model).await? {
        Some(source) => {
            model.insert("source".into(), json!(source));
        }
        None => name_connection(model),
    }
    Ok(())
}

/// The connection by its plan alone.
fn name_connection(model: &mut Map<String, Value>) {
    if model.get("source").and_then(Value::as_str).is_some_and(|id| !id.trim().is_empty()) {
        return;
    }
    let source = match model.get("provider").and_then(Value::as_str) {
        Some("codex") => "chatgpt",
        Some(id @ ("chatgpt" | "claude" | "opencode" | "copilot" | "openrouter" | "foundry" | "openai-api")) => id,
        _ => return,
    };
    model.insert("source".into(), json!(source));
}

/// A Botkins tool server as the engine's: `codemode` is off, or the engine would wrap the server's
/// tools in one "run this code" tool.
pub fn engine_server(server: &Value, host: impl Fn(&str) -> Option<String>) -> Value {
    if server.get("type").and_then(Value::as_str) == Some("stdio") {
        let mut command = vec![server.get("command").cloned().unwrap_or(Value::Null)];
        command.extend(server.get("args").and_then(Value::as_array).cloned().unwrap_or_default());
        let mut local = json!({"type": "local", "command": command});
        // The certificate files named for the host, and over them what the server's own settings say.
        let mut environment: Map<String, Value> = bk_trust::named_certificates(host).map(|(name, value)| (name.to_owned(), Value::String(value))).collect();
        if let Some(env) = server.get("env").and_then(Value::as_object) {
            environment.extend(env.iter().map(|(name, value)| (name.clone(), value.clone())));
        }
        if !environment.is_empty() {
            local["environment"] = Value::Object(environment);
        }
        if let Some(cwd) = server.get("workingDirectory").filter(|cwd| !cwd.is_null()) {
            local["cwd"] = cwd.clone();
        }
        local["codemode"] = json!(false);
        return local;
    }
    let mut remote = json!({"type": "remote", "url": server.get("url")});
    if let Some(headers) = server.get("headers").and_then(Value::as_object).filter(|headers| !headers.is_empty()) {
        remote["headers"] = Value::Object(headers.clone());
    }
    remote["oauth"] = json!(false);
    remote["codemode"] = json!(false);
    remote
}

const EARLIER: usize = 30_000;

/// Where a session's record says how far the engine heard the conversation (the time of the last message it knows), while an
/// agent of its own answers in it.
pub(crate) const HEARD: &str = "heard";

/// What was said, the message being answered now apart. Empty when nothing was answered: then there is nothing to continue.
fn told(history: &[Value]) -> String {
    let history: Vec<&Value> = history.iter().filter(|message| message.get("modelSwitch").is_none()).collect();
    let told = before_the_last(&history);
    let text = |message: &Value| message.get("text").or_else(|| message.get("content")).and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    if !told.iter().any(|message| message.get("role").and_then(Value::as_str) == Some("assistant")) {
        return String::new();
    }
    let lines: Vec<String> = told
        .iter()
        .filter(|message| !text(message).is_empty())
        .map(|message| format!("{}: {}", if message.get("role").and_then(Value::as_str) == Some("user") { "User" } else { "Assistant" }, text(message)))
        .collect();
    let whole = lines.join("\n\n");
    let kept = bk_base::js::tail(&whole, EARLIER);
    let cut = if bk_base::js::len(kept) < bk_base::js::len(&whole) { "…" } else { "" };
    format!("{cut}{kept}")
}

/// The messages before the one being answered now, which goes by itself.
fn before_the_last<'a, 'b>(history: &'b [&'a Value]) -> &'b [&'a Value] {
    match history.last() {
        Some(last) if last.get("role").and_then(Value::as_str) == Some("user") => &history[..history.len() - 1],
        _ => history,
    }
}

/// When the last message before the one being answered now was said: this far a session that answered until now has heard.
pub(crate) fn heard(history: &[Value]) -> i64 {
    let history: Vec<&Value> = history.iter().collect();
    before_the_last(&history).iter().filter_map(|message| message.get("time").and_then(Value::as_i64)).max().unwrap_or(0)
}

/// The conversation so far, for an engine session that doesn't have it. Empty when nothing was
/// answered yet: then there is nothing to continue.
pub fn earlier_conversation(history: &[Value]) -> String {
    let told = told(history);
    if told.is_empty() {
        return told;
    }
    format!(
        "[Botkins: this conversation continues from earlier. Treat the transcript below as the conversation so far and continue from it. The message to answer follows it.]\n<earlier-conversation>\n{told}\n</earlier-conversation>"
    )
}

/// What was said while another side answered, for the session that has the conversation before it.
fn said_meanwhile(history: &[Value]) -> String {
    let told = told(history);
    if told.is_empty() {
        return told;
    }
    format!(
        "[Botkins: another model answered in this conversation since your last turn. What was said meanwhile is below: treat it as part of the conversation and continue from it. The message to answer follows it.]\n<said-meanwhile>\n{told}\n</said-meanwhile>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_the_engine_starts_is_given_the_certificate_files_named_for_the_host() {
        let host = |name: &str| match name {
            "NODE_EXTRA_CA_CERTS" => Some("/company/extra.pem".to_owned()),
            "SSL_CERT_FILE" => Some("/company/store.pem".to_owned()),
            "SSL_CERT_DIR" => Some("/company/certs".to_owned()),
            _ => None,
        };
        let own = engine_server(&json!({"type": "stdio", "command": "s", "env": {"SSL_CERT_FILE": "/its/own.pem"}}), host);
        assert_eq!(own["environment"], json!({"NODE_EXTRA_CA_CERTS": "/company/extra.pem", "SSL_CERT_DIR": "/company/certs", "SSL_CERT_FILE": "/its/own.pem"}));
        // Not set, or set to nothing: nothing is added.
        for unset in [None, Some(String::new())] {
            assert_eq!(engine_server(&json!({"type": "stdio", "command": "s"}), |_| unset.clone()).get("environment"), None);
        }
    }

    #[test]
    fn provider_choices_without_an_engine_source_open_on_their_own_connection() {
        for provider in ["codex", "claude", "copilot", "opencode", "openai-api", "foundry", "openrouter"] {
            let mut model = json!({"provider": provider, "model": "same-name"}).as_object().unwrap().clone();
            name_connection(&mut model);
            let expected = if provider == "codex" { "chatgpt" } else { provider };
            assert_eq!(config::engine_model_ref(&model).unwrap()["providerID"], expected);
            model.insert("source".into(), json!("explicit"));
            name_connection(&mut model);
            assert_eq!(model["source"], "explicit");
        }
        let mut model = json!({"provider": "unknown", "model": "same-name"}).as_object().unwrap().clone();
        name_connection(&mut model);
        assert!(config::engine_model_ref(&model).is_err());
    }

    #[test]
    fn a_lost_conversation_is_told_only_when_there_was_an_answer() {
        let message = |role: &str, text: &str| json!({"role": role, "text": text});
        assert_eq!(earlier_conversation(&[message("user", "Hi")]), "");
        assert_eq!(earlier_conversation(&[message("user", "Hi"), message("user", "Hello?")]), "", "nothing was answered");
        let told = earlier_conversation(&[message("user", "Hi"), message("assistant", "Hello."), message("user", "And now?")]);
        assert!(told.contains("User: Hi\n\nAssistant: Hello.") && !told.contains("And now?"));
        let long = earlier_conversation(&[message("user", &"é".repeat(EARLIER)), message("assistant", "End.")]);
        assert!(long.contains("\n…é") && long.contains("Assistant: End."));
    }

    #[test]
    fn a_servers_config_is_the_engines_with_codemode_off() {
        let local = engine_server(&json!({"type": "stdio", "command": "git-mcp", "args": ["--x"], "env": {"A": "b"}}), |_| None);
        assert_eq!(local, json!({"type": "local", "command": ["git-mcp", "--x"], "environment": {"A": "b"}, "codemode": false}));
        let remote = engine_server(&json!({"type": "http", "url": "https://x/mcp", "headers": {"A": "b"}}), |_| None);
        assert_eq!(remote, json!({"type": "remote", "url": "https://x/mcp", "headers": {"A": "b"}, "oauth": false, "codemode": false}));
    }
}
