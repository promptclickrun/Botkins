//! Teammates and jobs on the owner's other computers.
//!
//! Follows remote-teamwork.mjs. The source waits for the other computer's reply. A lost response
//! repeats the same request id, so a reconnect never runs the work twice. The only conversation
//! context sent is the teammate's message.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Asking, Responder, Turn, Workspace, rules};
use bk_state::{Bot, Chat, State};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    Hub,
    children::turn_live,
    peers::{PeerHost, Peers, is_offline},
};

/// How many computers a request may pass through.
pub const MAX_DISPATCH_HOPS: i64 = 2;
/// How long a status call waits on the other computer for a change (dispatch-wait.mjs).
pub const STATUS_WAIT_MS: u64 = 2500;
const NO_TURN: &str = "This turn is no longer active.";

/// The asker and the chat its tools were made for.
#[derive(Clone)]
pub struct Scene {
    pub bot: Bot,
    pub chat: Chat,
    /// The run belongs to a panel.
    pub panel: bool,
}

/// A node job has its own grants and never starts a teammate turn.
pub fn can_forward_ask(chat: &Chat) -> bool {
    !chat.extra.truthy("hostDispatch") || chat.extra.number("dispatchHops").is_some_and(|hops| hops < MAX_DISPATCH_HOPS as f64)
}

/// `normalizeHostId`: the id, when one was given as text.
pub fn normalize_host_id(host: &Value) -> Option<String> {
    let trimmed = js::trim(host.as_str()?);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// The error a tool says when a call comes outside its turn.
fn not_active() -> Error {
    Error::new(NO_TURN)
}

/// The sender checks also apply to a response delivered after the caller
/// finished. Only remote_teamwork_allowed can authorize a live forward.
pub(crate) fn remote_sender_allowed(ws: &Workspace, state: &State, peers: &dyn Peers, chat: &Chat, bot: &str, sender: &bk_core::Sender) -> bool {
    if !peers.available() {
        return false;
    }
    let Some(source) = state.bot(bot) else { return false };
    if chat.bot_id != source.id
        || state.settings().flag("teamwork") == Some(false)
        || source.extra.flag("teamwork") == Some(false)
        || source.hidden == Some(true)
        || source.created_by.as_deref().is_some_and(|by| !by.is_empty() && by != "owner")
        || rules::is_group(chat)
        || chat.extra.truthy("group")
        || chat.extra.truthy("helper")
    {
        return false;
    }
    // A restricted project's grants name local bots. An identically named bot elsewhere has no
    // project grant. Remote teammates never receive a project folder or transcript.
    if rules::project_of(state, chat).is_some() && !rules::all_access(state) {
        return false;
    }
    let people = ws.people(state);
    people.turn(chat, sender).people.iter().all(|person| person == "owner") && people.chat(&chat.id).invited.is_empty()
}

/// Whether the bot may ask another computer from this chat, now.
pub fn remote_teamwork_allowed(ws: &Arc<Workspace>, state: &State, peers: &dyn Peers, scene: &Scene, turn: &Arc<Turn>) -> bool {
    let chat = &scene.chat;
    if scene.panel || !remote_sender_allowed(ws, state, peers, chat, &scene.bot.id, &turn.sender) {
        return false;
    }
    // Only the verified live view may ask another host or request a node job. The stored
    // transcript cannot act as a dispatcher, even while another request is running.
    if chat.extra.truthy("hostDispatch") {
        let Some(parent) = ws.active.get(&chat.id) else { return false };
        let hops = chat.extra.number("dispatchHops");
        let (stopped, ended) = {
            let held = parent.state();
            (held.stopped, held.ended)
        };
        let live_view = parent.view().is_some_and(|view| view.id == chat.id && view.extra.truthy("hostDispatch"));
        if !live_view
            || parent.run_id != turn.run_id
            || stopped
            || ended
            || !hops.is_some_and(|hops| hops.fract() == 0.0 && (1.0..=MAX_DISPATCH_HOPS as f64).contains(&hops))
        {
            return false;
        }
    }
    true
}

/// The roster of the other computers, or of one.
pub async fn peer_roster(peers: &dyn Peers, host: Option<&str>) -> Result<Value> {
    let hosts = peers.hosts(host.is_some()).await?;
    let Some(target) = host else {
        return Ok(json!({"hosts": hosts.iter().map(host_view).collect::<Vec<_>>()}));
    };
    let found = hosts.iter().find(|item| item.server_id == target).ok_or_else(|| Error::new("Choose a computer from list_host_teammates."))?;
    let bots = peers.call(&found.server_id, "list", json!({}), found.pin.as_deref()).await?;
    if !bots.is_array() {
        return Err(Error::new("That computer could not list its teammates."));
    }
    Ok(json!({"host": {"serverId": found.server_id, "name": found.name}, "bots": bots, "pin": found.pin}))
}

fn host_view(host: &PeerHost) -> Value {
    let mut view = Map::new();
    view.insert("serverId".into(), host.server_id.as_str().into());
    view.insert("name".into(), host.name.as_str().into());
    if let Some(pin) = &host.pin {
        view.insert("pin".into(), pin.as_str().into());
    }
    Value::Object(view)
}

fn capability_list(capabilities: &Value, key: &str) -> Value {
    if capabilities.at(key).is_array() { capabilities.at(key).clone() } else { json!([]) }
}

/// Discovers versioned capabilities on one or all same-owner hosts. A sleeping or unreachable host
/// is reported as unavailable rather than failing discovery.
pub async fn peer_capabilities(peers: &dyn Peers, host: Option<&str>, exclude: Option<&str>) -> Result<Value> {
    peer_capabilities_for(peers, host, exclude, None).await
}

pub(crate) async fn peer_capabilities_for(peers: &dyn Peers, host: Option<&str>, exclude: Option<&str>, bot: Option<&str>) -> Result<Value> {
    let request = bot.map_or_else(|| json!({}), |id| json!({"sourceBotId":id}));
    let hosts: Vec<PeerHost> = peers.hosts(true).await?.into_iter().filter(|item| Some(item.server_id.as_str()) != exclude).collect();
    if let Some(target) = host {
        let found = hosts.iter().find(|item| item.server_id == target).ok_or_else(|| Error::new("Choose a computer from list_node_hosts."))?;
        return match peers.call(&found.server_id, "capabilities", request.clone(), found.pin.as_deref()).await {
            Ok(capabilities) => {
                let name = capabilities.filled("name").unwrap_or(&found.name).to_owned();
                Ok(json!({
                    "host": {"serverId": found.server_id, "name": name},
                    "online": capabilities.at("online") != &Value::Bool(false),
                    "unavailable": false,
                    "capabilities": capabilities,
                    "pin": found.pin,
                }))
            }
            Err(error) if is_offline(&error) => Ok(
                json!({"host": {"serverId": found.server_id, "name": found.name}, "online": false, "unavailable": true, "capabilities": null, "pin": found.pin}),
            ),
            Err(error) => Err(error),
        };
    }
    let mut nodes = Vec::new();
    for found in &hosts {
        nodes.push(match peers.call(&found.server_id, "capabilities", request.clone(), found.pin.as_deref()).await {
            Ok(capabilities) => {
                let mut node = Map::new();
                node.insert("serverId".into(), found.server_id.as_str().into());
                node.insert("name".into(), capabilities.filled("name").unwrap_or(&found.name).into());
                node.insert("role".into(), capabilities.filled("role").unwrap_or("standard").into());
                node.insert("online".into(), (capabilities.at("online") != &Value::Bool(false)).into());
                node.insert("paused".into(), capabilities.truthy("paused").into());
                node.insert("wholeComputer".into(), capabilities.truthy("wholeComputer").into());
                if capabilities.truthy("execPolicy") {
                    node.insert("execPolicy".into(), capabilities.at("execPolicy").clone());
                }
                node.insert("unavailable".into(), false.into());
                node.insert("version".into(), if capabilities.truthy("version") { capabilities.at("version").clone() } else { 1.into() });
                let receipt = capabilities.at("migrationReceiptVersion");
                node.insert("migrationReceiptVersion".into(), if receipt.as_i64().is_some() { receipt.clone() } else { 1.into() });
                for key in ["capabilities", "bots", "operations", "projects"] {
                    node.insert(key.into(), capability_list(&capabilities, key));
                }
                Value::Object(node)
            }
            Err(error) if is_offline(&error) => json!({
                "serverId": found.server_id, "name": found.name, "role": "unknown", "online": false, "paused": false, "unavailable": true,
                "capabilities": [], "bots": [], "operations": [], "projects": [],
            }),
            Err(error) => json!({
                "serverId": found.server_id, "name": found.name, "role": "standard", "online": false, "paused": false, "unavailable": true,
                "error": if error.message().is_empty() { "Unavailable" } else { error.message() },
                "capabilities": [], "bots": [], "operations": [], "projects": [],
            }),
        });
    }
    Ok(json!({"hosts": nodes}))
}

// ── requests that outlive the connection ────────────────────────────────────────────────────────

const KEY: &str = "outgoingDispatches";

/// Journals the destination identity and request id before submitting. If a recovered source turn
/// no longer owns its wait, the request is cancelled on the next connection, even if the chat was
/// deleted.
pub struct Outgoing {
    peers: Arc<dyn Peers>,
    live: Mutex<HashSet<String>>,
    cancelling: Mutex<HashMap<String, Arc<Notify>>>,
    /// The order in which the journal's records were last tried.
    rotation: Mutex<Vec<String>>,
}

impl Outgoing {
    pub fn new(peers: Arc<dyn Peers>) -> Self {
        Self { peers, live: Mutex::new(HashSet::new()), cancelling: Mutex::new(HashMap::new()), rotation: Mutex::new(Vec::new()) }
    }

    /// Takes out of the journal what isn't a record of a request.
    pub fn migrate(state: &mut State) {
        let key = state.key_mut(KEY);
        if let Some(items) = key.as_array_mut() {
            items.retain(|record| record.text("id").is_some() && record.text("hostId").is_some() && record.text("pin").is_some());
        } else {
            *key = json!([]);
        }
    }

    pub fn start(&self, ws: &Workspace, id: &str, host: &str, pin: Option<&str>, cancel_op: &str) {
        self.live.lock().insert(id.to_owned());
        let mut record = Map::new();
        record.insert("id".into(), id.into());
        record.insert("hostId".into(), host.into());
        record.insert("pin".into(), pin.unwrap_or_default().into());
        if cancel_op != "cancel" {
            record.insert("cancelOp".into(), cancel_op.into());
        }
        let mut state = ws.write();
        let list = state.key_mut(KEY).list_mut_here();
        list.retain(|held| held.text("id") != Some(id));
        list.push(Value::Object(record));
    }

    pub fn finish(&self, ws: &Workspace, id: &str) {
        self.live.lock().remove(id);
        let known = ws.read().key(KEY).as_array().is_some_and(|list| list.iter().any(|held| held.text("id") == Some(id)));
        if known {
            ws.write().key_mut(KEY).list_mut_here().retain(|held| held.text("id") != Some(id));
        }
    }

    pub fn pending(&self, ws: &Workspace) -> Vec<Value> {
        ws.read().key(KEY).as_array().cloned().unwrap_or_default()
    }

    /// Asks the other computer to cancel. A computer that is offline, signed out or re-paired may
    /// come back: the durable id stays.
    pub async fn cancel(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) {
        self.live.lock().remove(id);
        let waiting = self.cancelling.lock().get(id).cloned();
        if let Some(done) = waiting {
            done.notified().await;
            return;
        }
        let record = self.pending(ws).into_iter().find(|held| held.text("id") == Some(id));
        let Some(record) = record.filter(|_| self.peers.available()) else { return };
        let done = Arc::new(Notify::new());
        self.cancelling.lock().insert(id.to_owned(), done.clone());
        let op = if record.text("cancelOp") == Some("job.cancel") { "job.cancel" } else { "cancel" };
        let outcome = self.peers.call(record.text("hostId").unwrap_or_default(), op, json!({"id": id}), record.text("pin")).await;
        if let Ok(reply) = outcome
            && matches!(reply.text("status"), Some("cancelled" | "answered" | "completed" | "failed" | "denied"))
        {
            self.finish(ws, id);
        }
        self.cancelling.lock().remove(id);
        done.notify_waiters();
    }

    /// Retries what the journal still holds, four at a time, the ones tried longest ago first, so an
    /// offline computer cannot starve the others.
    pub async fn reconcile(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let records = self.pending(ws);
        if records.is_empty() || !self.peers.available() || !self.cancelling.lock().is_empty() {
            return;
        }
        let retry: Vec<String> = {
            let mut order = self.rotation.lock();
            order.retain(|id| records.iter().any(|record| record.text("id") == Some(id)));
            for record in &records {
                let id = record.text("id").unwrap_or_default().to_owned();
                if !order.contains(&id) {
                    order.push(id);
                }
            }
            let live = self.live.lock().clone();
            let retry: Vec<String> = order.iter().filter(|id| !live.contains(*id)).take(4).cloned().collect();
            order.retain(|id| !retry.contains(id));
            order.extend(retry.iter().cloned());
            retry
        };
        let mut waits = Vec::new();
        for id in retry {
            let (me, ws) = (self.clone(), ws.clone());
            waits.push(async move { me.cancel(&ws, &id).await });
        }
        join_all(waits).await;
    }
}

/// Runs all the futures at once and waits for every one.
async fn join_all(futures: Vec<impl Future<Output = ()> + Send>) {
    let mut pinned: Vec<std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>>> = futures.into_iter().map(|future| Box::pin(future) as _).collect();
    std::future::poll_fn(|context| {
        pinned.retain_mut(|future| future.as_mut().poll(context).is_pending());
        if pinned.is_empty() { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
    })
    .await;
}

/// A list the value is, made when it isn't one.
trait ListHere {
    fn list_mut_here(&mut self) -> &mut Vec<Value>;
}

impl ListHere for Value {
    fn list_mut_here(&mut self) -> &mut Vec<Value> {
        if !self.is_array() {
            *self = json!([]);
        }
        match self {
            Value::Array(items) => items,
            _ => unreachable!("made an array above"),
        }
    }
}

// ── what a run's entry shows ────────────────────────────────────────────────────────────────────

impl Hub {
    /// Changes one entry of the run's `teamwork`, by id.
    pub fn with_ask<T>(&self, ws: &Workspace, owner: &Turn, id: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        let mut state = ws.write();
        owner.change_run(&mut state, |run| run.extra.list_mut("teamwork").iter_mut().find(|entry| entry.text("id") == Some(id)).map(change)).flatten()
    }

    /// `requireRemoteTurn`: refuses unless this turn may still send work to another computer.
    pub fn require_remote_turn(&self, ws: &Arc<Workspace>, scene: &Scene, task: &Arc<Turn>, teammate: bool, host: Option<&str>) -> Result<()> {
        let (stopped, ended) = {
            let held = task.state();
            (held.stopped, held.ended)
        };
        if stopped || ended || task.cancel.is_cancelled() || ws.is_closing() || !turn_live(ws, &self.children, &scene.chat.id, task) {
            return Err(not_active());
        }
        if teammate && !can_forward_ask(&scene.chat) {
            return Err(Error::new("This request reached the cross-host limit. Ask a local teammate instead."));
        }
        let allowed = {
            let state = ws.read();
            remote_teamwork_allowed(ws, &state, &*self.ports.peers, scene, task)
        };
        if !allowed {
            return Err(Error::new("Cross-host Teamwork is available in a private owner chat with Teamwork and access enabled."));
        }
        if scene.chat.extra.truthy("hostDispatch") && host.is_some() && host == scene.chat.extra.text("sourceHostId") {
            return Err(Error::new("A request cannot go back to the computer that sent it."));
        }
        Ok(())
    }

    /// Sends a teammate's message to a bot on another computer and waits for its reply.
    #[allow(clippy::too_many_arguments)]
    pub async fn remote_reply(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        scene: &Scene,
        owner: &Arc<Turn>,
        task: &Arc<Turn>,
        entry: &Value,
        message: &str,
        pin: Option<&str>,
    ) -> Result<String> {
        let id = entry.text("id").unwrap_or_default().to_owned();
        let host = entry.at("remote").text("hostId").unwrap_or_default().to_owned();
        let check = || self.require_remote_turn(ws, scene, task, true, Some(&host));
        check()?;
        let hops = if scene.chat.extra.truthy("hostDispatch") { scene.chat.extra.number("dispatchHops").unwrap_or(0.0) + 1.0 } else { 1.0 };
        let submit = json!({"id": id, "sourceBotId": scene.bot.id, "sourceBotName": scene.bot.name, "targetBotId": entry.at("botId"), "message": message,
            "createdAt": entry.at("started"), "hops": bk_base::json::number(hops)});
        let receipt = json!({"id": id, "waitMs": STATUS_WAIT_MS});
        let outgoing = self.outgoing.clone();
        outgoing.start(ws, &id, &host, pin, "cancel");
        // Stopping the child ends its token: the other computer is asked to cancel as it ends.
        let abort = CancellationToken::new();
        let watcher = {
            let (abort, task_cancel, hub, ws, id) = (abort.clone(), task.cancel.clone(), self.clone(), ws.clone(), id.clone());
            tokio::spawn(async move {
                task_cancel.cancelled().await;
                abort.cancel();
                hub.outgoing.clone().cancel(&ws, &id).await;
            })
        };
        let mut operation = "submit";
        let mut finished = false;
        let mut delay = Duration::ZERO;
        let outcome: Result<String> = async {
            loop {
                check()?;
                if !delay.is_zero() {
                    tokio::select! { () = tokio::time::sleep(delay) => {}, () = abort.cancelled() => return Err(Error::new("This operation was aborted")) }
                }
                if abort.is_cancelled() {
                    return Err(Error::new("This operation was aborted"));
                }
                check()?;
                let started = Instant::now();
                let called = self.ports.peers.call(&host, operation, if operation == "submit" { submit.clone() } else { receipt.clone() }, pin);
                let result = tokio::select! { out = called => out, () = abort.cancelled() => return Err(Error::new("This operation was aborted")) };
                let result = match result {
                    Ok(result) => result,
                    Err(error) if is_offline(&error) => {
                        // The remote may already have accepted a submit whose reply was lost.
                        delay = Duration::from_millis((delay.as_millis() as u64 * 2).clamp(1500, 15000));
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                check()?;
                match result.text("status") {
                    Some(status @ ("pending" | "working")) => {
                        let shown = if status == "pending" { "waiting" } else { "working" };
                        self.with_ask(ws, owner, &id, |held| {
                            if held.text("status") != Some(shown) {
                                held.put("status", shown);
                            }
                        });
                        delay = if operation == "submit" { Duration::ZERO } else { Duration::from_millis(500).saturating_sub(started.elapsed()) };
                        operation = "status";
                        continue;
                    }
                    Some("answered") if result.text("reply").is_some_and(|reply| !js::trim(reply).is_empty()) => {
                        finished = true;
                        return Ok(js::head(result.text("reply").unwrap_or_default(), 32000).to_owned());
                    }
                    Some(status @ ("denied" | "cancelled" | "failed")) => {
                        finished = true;
                        return Err(match status {
                            "denied" => Error::new("The owner declined this request."),
                            "cancelled" => Error::new("The request was cancelled on the other computer."),
                            _ => Error::new(result.filled("error").unwrap_or("The remote teammate could not finish.")),
                        });
                    }
                    _ => return Err(Error::new("The other computer returned an invalid Teamwork response.")),
                }
            }
        }
        .await;
        watcher.abort();
        if finished {
            outgoing.finish(ws, &id);
        } else {
            self.outgoing.clone().cancel(ws, &id).await;
        }
        outcome
    }

    /// Runs a bounded operation on another same-owner node host. Retries reuse the same request id
    /// so a reconnect never executes the job twice.
    #[allow(clippy::too_many_arguments)]
    pub async fn remote_job(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        scene: &Scene,
        owner: &Arc<Turn>,
        task: &Arc<Turn>,
        entry: &Value,
        payload: Value,
        pin: Option<&str>,
        signal: &CancellationToken,
        retry_offline: bool,
    ) -> Result<Value> {
        if signal.is_cancelled() {
            return Err(Error::new("This operation was aborted"));
        }
        let id = entry.text("id").unwrap_or_default().to_owned();
        let host = entry.at("remote").text("hostId").unwrap_or_default().to_owned();
        let hostname = entry.at("remote").text("hostName").unwrap_or_default().to_owned();
        let check = || self.require_remote_turn(ws, scene, task, false, Some(&host));
        check()?;
        let mut submit = Map::new();
        submit.insert("id".into(), id.as_str().into());
        submit.insert("sourceBotId".into(), scene.bot.id.as_str().into());
        submit.insert("sourceBotName".into(), scene.bot.name.as_str().into());
        submit.insert("operation".into(), payload.at("operation").clone());
        submit.insert(
            "resourceId".into(),
            if payload.has("resourceId") && !payload.at("resourceId").is_null() { payload.at("resourceId").clone() } else { "".into() },
        );
        submit.insert("path".into(), if payload.has("path") && !payload.at("path").is_null() { payload.at("path").clone() } else { "".into() });
        if payload.has("params") {
            submit.insert("params".into(), payload.at("params").clone());
        }
        submit.insert("createdAt".into(), entry.at("started").clone());
        // The node hands its approval back here, so the owner answers it in this chat (and on their
        // phone) instead of on the node. An older node ignores this and asks on its own screen.
        submit.insert("relayApproval".into(), true.into());
        let submit = Value::Object(submit);
        let relay = Arc::new(Relay::default());
        let outgoing = self.outgoing.clone();
        outgoing.start(ws, &id, &host, pin, "job.cancel");
        let watcher = {
            let (signal, hub, ws, id) = (signal.clone(), self.clone(), ws.clone(), id.clone());
            tokio::spawn(async move {
                signal.cancelled().await;
                hub.outgoing.clone().cancel(&ws, &id).await;
            })
        };
        let mut operation = "job.submit";
        let mut finished = false;
        let mut delay = Duration::ZERO;
        let outcome: Result<Value> = async {
            loop {
                check()?;
                if signal.is_cancelled() {
                    return Err(Error::new("This operation was aborted"));
                }
                if !delay.is_zero() {
                    // A relayed answer wakes the source immediately, even on older nodes.
                    tokio::select! { () = tokio::time::sleep(delay) => {}, () = relay.wake.notified() => {}, () = signal.cancelled() => return Err(Error::new("This operation was aborted")) }
                }
                if signal.is_cancelled() {
                    return Err(Error::new("This operation was aborted"));
                }
                check()?;
                // The owner answered the node's approval here: send it back (a dismissal ends the job).
                let answer = relay.answer.lock().clone();
                if let Some(answer) = &answer {
                    if answer.text("action") == Some("cancel") {
                        return Err(Error::new("The approval was dismissed."));
                    }
                    operation = "job.answer";
                }
                let started = Instant::now();
                let body = match operation {
                    "job.submit" => submit.clone(),
                    "job.answer" => json!({"id": id, "askId": answer.as_ref().map(|answer| answer.at("askId").clone()), "action": answer.as_ref().map(|answer| answer.at("action").clone())}),
                    _ => json!({"id": id, "sourceBotId":scene.bot.id, "waitMs": STATUS_WAIT_MS}),
                };
                let called = self.ports.peers.call(&host, operation, body, pin);
                let result = tokio::select! { out = called => out, () = signal.cancelled() => return Err(Error::new("This operation was aborted")) };
                let result = match result {
                    Ok(result) => {
                        if operation == "job.answer" {
                            *relay.answer.lock() = None;
                        }
                        result
                    }
                    Err(error) if is_offline(&error) && retry_offline => {
                        delay = Duration::from_millis((delay.as_millis() as u64 * 2).clamp(1500, 15000));
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                check()?;
                if result.text("status") == Some("pending")
                    && let Some(ask) = result.at("ask").as_object().filter(|ask| ask.text("id").is_some_and(|ask_id| *relay.asked.lock() != ask_id)) {
                        self.relay_ask(ws, scene, task, &hostname, &relay, ask.clone(), signal);
                    }
                if matches!(result.text("status"), Some("pending" | "working")) {
                    let shown = if result.text("status") == Some("pending") { "waiting" } else { "working" };
                    let output = result.at("output");
                    self.with_ask(ws, owner, &id, |held| {
                        let changed = output.truthy_value() && (held.at("output").at("stdout") != output.at("stdout") || held.at("output").at("stderr") != output.at("stderr"));
                        if output.truthy_value() {
                            held.put("output", output.clone());
                        }
                        if held.text("status") != Some(shown) || changed {
                            held.put("status", shown);
                        }
                    });
                    // Subscribe immediately after submit/answer. Old peers ignore waitMs; keep the
                    // previous poll cadence for repeated nonterminal responses.
                    let poll = Duration::from_millis(1000);
                    let fallback = if result.text("status") == Some("working") { poll.min(Duration::from_millis(500)) } else { poll };
                    delay = if relay.answer.lock().is_some() {
                        Duration::ZERO
                    } else if result.truthy("ask") || operation == "job.status" {
                        fallback.saturating_sub(started.elapsed())
                    } else {
                        Duration::ZERO
                    };
                    operation = "job.status";
                    continue;
                }
                if result.text("status") == Some("completed") && result.at("result").is_object() {
                    finished = true;
                    return Ok(result.at("result").clone());
                }
                if let Some(status @ ("denied" | "cancelled" | "failed")) = result.text("status") {
                    finished = true;
                    return Err(match status {
                        "denied" => Error::new("The owner declined this request."),
                        "cancelled" => Error::new("The request was cancelled on the node host."),
                        _ => Error::new(result.filled("error").unwrap_or("The node host could not finish this request.")),
                    });
                }
                return Err(Error::new("The node host returned an invalid response."));
            }
        }
        .await;
        watcher.abort();
        let last = std::mem::take(&mut *relay.asked.lock());
        if !last.is_empty() {
            withdraw(ws, &last);
        }
        if finished {
            outgoing.finish(ws, &id);
        } else {
            self.outgoing.clone().cancel(ws, &id).await;
        }
        outcome
    }

    /// Shows the node's approval in this chat, and keeps the owner's answer for the next call.
    #[allow(clippy::too_many_arguments)]
    fn relay_ask(&self, ws: &Arc<Workspace>, scene: &Scene, task: &Arc<Turn>, host_name: &str, relay: &Arc<Relay>, view: Map, signal: &CancellationToken) {
        let ask_id = view.text("id").unwrap_or_default().to_owned();
        let before = std::mem::replace(&mut *relay.asked.lock(), ask_id.clone());
        // A new ask (the node restarted) replaces the old card; its withdrawal is no answer.
        if !before.is_empty() {
            withdraw(ws, &before);
        }
        // Owner-only private chats with Approvals set to "all" auto-approve relayed node asks
        // without popping up a card (shared chats with other members still prompt, and so does a
        // channel chat unless the person's own message started the turn).
        let auto = {
            let state = ws.read();
            let chat = &scene.chat;
            if chat.created_by.as_deref().is_some_and(|by| !by.is_empty()) {
                false
            } else {
                let people = ws.people(&state);
                let roster = people.chat(&chat.id);
                // A channel chat has "all" only in a turn of the person's own message.
                rules::approval(&state, chat, &task.sender, |chat| ws.channels().tool_profile(chat)) == "all"
                    && roster.invited.is_empty()
                    && people.turn(chat, &task.sender).people.iter().all(|person| person == "owner")
            }
        };
        if auto {
            *relay.answer.lock() = Some(json!({"askId": ask_id, "action": "approve"}));
            return;
        }
        let mut card = Map::new();
        card.insert("kind".into(), "permission".into());
        card.insert("dispatch".into(), true.into());
        card.insert("nodeAsk".into(), ask_id.as_str().into());
        card.insert("title".into(), view.at("title").clone());
        if view.truthy("preview") {
            card.insert("preview".into(), view.at("preview").clone());
        }
        card.insert("detail".into(), view.at("detail").clone());
        card.insert("label".into(), view.at("label").clone());
        card.insert("sourceBotName".into(), scene.bot.name.as_str().into());
        card.insert("targetHostName".into(), view.filled("targetHostName").unwrap_or(host_name).into());
        card.insert("operation".into(), view.at("operation").clone());
        card.insert("resourceName".into(), view.at("resourceName").clone());
        let asking = Asking {
            chat: scene.chat.id.clone(),
            bot: scene.bot.id.clone(),
            turn: Some(task.clone()),
            view: card,
            cancel: signal.clone(),
            ..Asking::default()
        };
        let (ws, relay, asks) = (ws.clone(), relay.clone(), ws.asks.clone());
        tokio::spawn(async move {
            let answered = asks.always_ask(&ws, asking, "the other computer asks, and `auto` above is the rule for that").await;
            if *relay.asked.lock() == ask_id {
                *relay.answer.lock() = Some(json!({"askId": ask_id, "action": answered.at("action").clone()}));
                relay.wake.notify_waiters();
            }
        });
    }
}

/// What the owner decided about the node's approval, and when it did.
#[derive(Default)]
struct Relay {
    asked: Mutex<String>,
    answer: Mutex<Option<Value>>,
    wake: Notify,
}

trait Present {
    fn truthy_value(&self) -> bool;
}

impl Present for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}

fn withdraw(ws: &Arc<Workspace>, ask: &str) {
    for view in ws.asks.views() {
        if view.text("nodeAsk") == Some(ask)
            && let Some(id) = view.text("id")
        {
            let _ = ws.asks.respond(ws, id, json!({"action": "cancel"}), &Responder::host());
        }
    }
}

/// Fetches live status from another same-owner node host (read-only).
pub async fn remote_node_status(peers: &dyn Peers, host: &str) -> Result<Value> {
    if !peers.available() {
        return Err(Error::new("Cross-host controls require sign-in and host linking."));
    }
    let hosts = peers.hosts(true).await?;
    let found = hosts.iter().find(|item| item.server_id == host).ok_or_else(|| Error::new("Unknown or unreachable same-owner host."))?;
    let status = peers.call(&found.server_id, "control.status", json!({}), found.pin.as_deref()).await?;
    Ok(json!({"hostId": found.server_id, "hostName": found.name, "nodeHost": status}))
}

/// Runs an owner-only remote node management control on another same-owner host (pause, resume,
/// share, unshare, revoke, rename, disconnect) using the node's trusted-device approval and grant
/// model. Retries reuse the same request id.
pub async fn remote_node_control(
    peers: &dyn Peers,
    host: &str,
    action: &str,
    params: &Value,
    poll: Duration,
    timeout: Duration,
    signal: &CancellationToken,
) -> Result<Value> {
    if !peers.available() {
        return Err(Error::new("Cross-host controls require sign-in and host linking."));
    }
    let hosts = peers.hosts(true).await?;
    let found = hosts.iter().find(|item| item.server_id == host).ok_or_else(|| Error::new("Unknown or unreachable same-owner host."))?;
    let request_id = params.filled("requestId").map(str::to_owned).unwrap_or_else(bk_base::uuid);
    let mut submit = Map::new();
    submit.insert("id".into(), request_id.as_str().into());
    submit.insert("action".into(), action.into());
    for key in ["projectId", "grantId", "name"] {
        if params.truthy(key) {
            submit.insert(key.into(), params.at(key).clone());
        }
    }
    submit.insert("createdAt".into(), now_ms().into());
    let submit = Value::Object(submit);
    let receipt = json!({"id": request_id});
    let mut operation = "control.submit";
    let mut delay = Duration::ZERO;
    let deadline = Instant::now() + timeout;
    loop {
        if signal.is_cancelled() {
            let _ = peers.call(&found.server_id, "control.cancel", receipt.clone(), found.pin.as_deref()).await;
            return Err(Error::new("Remote node control was cancelled."));
        }
        if Instant::now() > deadline {
            let _ = peers.call(&found.server_id, "control.cancel", receipt.clone(), found.pin.as_deref()).await;
            return Err(Error::new("Timed out waiting for approval on the node host."));
        }
        if !delay.is_zero() {
            tokio::select! { () = tokio::time::sleep(delay) => {}, () = signal.cancelled() => continue }
        }
        let body = if operation == "control.submit" { submit.clone() } else { receipt.clone() };
        let result = match peers.call(&found.server_id, operation, body, found.pin.as_deref()).await {
            Ok(result) => result,
            Err(error) if is_offline(&error) => {
                delay = Duration::from_millis((delay.as_millis() as u64 * 2).clamp(poll.as_millis() as u64, 10_000));
                continue;
            }
            Err(error) => return Err(error),
        };
        match result.text("status") {
            Some("pending" | "working") => {
                operation = "control.poll";
                delay = poll;
            }
            Some("completed") if result.at("result").is_object() => {
                let mut done = Map::new();
                done.insert("hostId".into(), found.server_id.as_str().into());
                done.insert("hostName".into(), found.name.as_str().into());
                done.extend(result.at("result").as_object().cloned().unwrap_or_default());
                return Ok(Value::Object(done));
            }
            Some("denied") => return Err(Error::new("The owner declined this remote node control request.")),
            Some("cancelled") => return Err(Error::new("The remote node control request was cancelled.")),
            Some("failed") => return Err(Error::new(result.filled("error").unwrap_or("The node host could not complete this control request."))),
            _ => return Err(Error::new("The node host returned an invalid remote control response.")),
        }
    }
}
