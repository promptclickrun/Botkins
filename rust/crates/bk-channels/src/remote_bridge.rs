//! Reaching the owner's other computers for channels: an agent on another computer that answers an
//! iMessage conversation, and a Mac node that runs `imsg` for a connection.
//!
//! Follows desktop/desktop/channels/remote-bridge.mjs (`createRemoteTurnBridge`) and, from
//! desktop/desktop/channels/adapters/imessage.mjs, `createNodeChannelBridge`. Both ride on the
//! encrypted same-owner peer link, which the host hands in as [`Peers`] (the shape of
//! `bk_teamwork::Peers`, so the host adapts one to the other in a few lines).

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json, json::number, now_ms};
use parking_lot::Mutex;
use tokio::{sync::mpsc::UnboundedSender, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{adapter::NodeBridge, adapters::imessage::tier_label};

/// The code of an error for a computer that can't be reached now.
pub const OFFLINE_CODE: &str = "TEAMWORK_OFFLINE";
/// The code of an error for a turn that was cancelled or whose waiting was given up.
pub const ABORTED_CODE: &str = "ABORTED";

fn offline(error: &Error) -> bool {
    error.code() == Some(OFFLINE_CODE)
}

fn aborted() -> Error {
    Error::coded(ABORTED_CODE, "Remote channel turn was cancelled.")
}

/// Whether an error is a turn that was cancelled.
pub fn is_aborted(error: &Error) -> bool {
    error.code() == Some(ABORTED_CODE)
}

/// One of the owner's computers.
#[derive(Clone, Debug, PartialEq)]
pub struct PeerHost {
    pub server_id: String,
    pub name: String,
    pub pin: Option<String>,
}

/// The owner's other computers and the link to them.
#[async_trait]
pub trait Peers: Send + Sync {
    /// Whether this computer is linked to an owner profile now.
    fn available(&self) -> bool;
    fn self_id(&self) -> String;
    async fn hosts(&self, with_pin: bool) -> Result<Vec<PeerHost>>;
    /// One operation on one computer. A computer that can't be reached ends with code `TEAMWORK_OFFLINE`.
    async fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Result<Value>;
}

/// How an agent on another computer answered.
#[derive(Clone, Debug, Default)]
pub struct TurnAnswer {
    pub status: String,
    pub reply: String,
    pub silent: bool,
    pub turn_id: String,
    /// The other computer would have handed this answer over had it not been asked for, and waits to hear that it
    /// is here ([`RemoteTurns::received`]).
    pub hands_over: bool,
}

/// What the manager needs to give a conversation to an agent on another computer.
#[async_trait]
pub trait RemoteTurns: Send + Sync {
    fn self_host_id(&self) -> String;
    /// `[{ hostId, hostName, online, bots: [{ id, name, role? }] }]`.
    async fn list_remote_bots(&self) -> Vec<Value>;
    /// `{ ok, detail }`, or `{ ok: true, hostId, hostName, botId, botName }`.
    async fn check_bot(&self, host: &str, bot: &str) -> Value;
    /// Gives the message to the agent and waits for its reply. Each interim line the other computer
    /// tells of goes to `lines` once, in order, as soon as it is known. A `payload` with an `id` is
    /// asked for by it.
    async fn run_turn(&self, host: &str, payload: Value, lines: UnboundedSender<String>, cancel: &CancellationToken) -> Result<TurnAnswer>;
    /// Tells the computer that ran a turn that its answer is here.
    async fn received(&self, _host: &str, _turn: &str) -> Result<()> {
        Ok(())
    }
    /// How long a computer with a channel may go without asking after a turn before the answer is handed to it.
    fn quiet_after(&self) -> Duration {
        Duration::from_secs(60)
    }
    /// Hands a computer with a channel a reply that it doesn't ask for: one that a bot here had after its first one,
    /// or the first one when it stopped asking (`channel.later`). Gives its answer.
    async fn later(&self, _host: &str, _payload: Value) -> Result<Value> {
        Err(Error::new("Remote host teamwork transport is unavailable on this computer."))
    }
    /// How long until a reply that wasn't taken is tried again, after this many tries.
    fn later_pause(&self, _tries: u32) -> Duration {
        Duration::from_secs(60)
    }
}

fn bot_row(bot: &Value) -> Option<Value> {
    let id = js::trim(bot.text("id")?);
    if id.is_empty() {
        return None;
    }
    let name = bot.text("name").map(js::trim).filter(|name| !name.is_empty()).unwrap_or(id);
    let mut row = json!({"id": id, "name": name});
    if let Some(role) = bot.text("role").map(js::trim).filter(|role| !role.is_empty()) {
        row["role"] = json!(role);
    }
    Some(row)
}

/// What one computer says of its bots.
async fn bots_of(peers: &dyn Peers, host: &PeerHost) -> Value {
    let rows = |list: &[Value]| list.iter().filter_map(bot_row).collect::<Vec<_>>();
    match peers.call(&host.server_id, "channel.bots", json!({}), host.pin.as_deref()).await {
        Ok(res) => {
            let name = res
                .text("hostName")
                .map(js::trim)
                .filter(|name| !name.is_empty())
                .map_or_else(|| if host.name.is_empty() { host.server_id.clone() } else { host.name.clone() }, str::to_owned);
            json!({"hostId": host.server_id, "hostName": name, "online": true, "bots": rows(res.at("bots").as_array().map(Vec::as_slice).unwrap_or_default())})
        }
        Err(error) => {
            // A computer that has not upgraded to `channel.bots` yet still lists its bots.
            let said = error.message().to_lowercase();
            if ["unknown", "unsupported", "denied", "operation"].iter().any(|word| said.contains(word))
                && let Ok(list) = peers.call(&host.server_id, "list", json!({}), host.pin.as_deref()).await
            {
                return json!({"hostId": host.server_id, "hostName": label(host), "online": true, "bots": rows(list.as_array().map(Vec::as_slice).unwrap_or_default())});
            }
            json!({"hostId": host.server_id, "hostName": label(host), "online": false, "bots": []})
        }
    }
}

fn label(host: &PeerHost) -> String {
    if host.name.is_empty() { host.server_id.clone() } else { host.name.clone() }
}

/// How long the bridge waits and polls.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    /// The pause between two questions about a turn in its first seconds, and after them.
    pub poll_ms: u64,
    pub max_poll_ms: u64,
    /// The longest pause, for a turn that takes long.
    pub slow_poll_ms: u64,
    pub retry_base_ms: u64,
    pub max_retry_ms: u64,
    /// How long it goes on trying a computer it can't reach. A turn that works is never given up for its length.
    pub offline_ms: u64,
    /// The longest pause between two tries to hand over a later reply.
    pub later_max_ms: u64,
    /// How long a turn isn't asked about before its answer is handed over. Longer than `slow_poll_ms`.
    pub quiet_ms: u64,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            poll_ms: 1000,
            max_poll_ms: 2500,
            slow_poll_ms: 15_000,
            retry_base_ms: 1500,
            max_retry_ms: 15_000,
            offline_ms: 10 * 60_000,
            later_max_ms: 5 * 60_000,
            quiet_ms: 60_000,
        }
    }
}

impl Timing {
    /// With another poll pause: the longest pause is three times it, at most 2.5 s.
    pub fn polling(poll_ms: u64) -> Self {
        let default = Self::default();
        Self {
            poll_ms,
            max_poll_ms: if poll_ms == default.poll_ms { default.max_poll_ms } else { poll_ms.max(default.max_poll_ms.min(poll_ms * 3)) },
            ..default
        }
    }

    /// The pause before a turn is asked about again: the longer it has worked, the longer.
    fn poll_after(&self, working: Duration) -> u64 {
        if working <= Duration::from_secs(5) {
            return self.poll_ms;
        }
        u64::try_from(working.as_millis() / 40).unwrap_or(u64::MAX).min(self.slow_poll_ms).max(self.max_poll_ms)
    }
}

/// The remote-turn bridge over the peer link.
pub struct PeerRemoteTurns {
    peers: Arc<dyn Peers>,
    timing: Timing,
}

impl PeerRemoteTurns {
    pub fn new(peers: Arc<dyn Peers>, timing: Timing) -> Self {
        Self { peers, timing }
    }

    async fn linked(&self, host_id: &str) -> Result<PeerHost> {
        if !self.peers.available() {
            return Err(Error::new("Remote host teamwork transport is unavailable on this computer."));
        }
        let host = self.peers.hosts(true).await?.into_iter().find(|host| host.server_id == host_id);
        host.ok_or_else(|| Error::new(format!("Remote computer \"{host_id}\" is not linked to this account.")))
    }
}

#[async_trait]
impl RemoteTurns for PeerRemoteTurns {
    fn self_host_id(&self) -> String {
        self.peers.self_id()
    }

    async fn list_remote_bots(&self) -> Vec<Value> {
        if !self.peers.available() {
            return Vec::new();
        }
        let Ok(hosts) = self.peers.hosts(true).await else { return Vec::new() };
        futures_util::future::join_all(hosts.iter().map(|host| bots_of(&*self.peers, host))).await
    }

    async fn check_bot(&self, host_id: &str, bot_id: &str) -> Value {
        if !self.peers.available() {
            return json!({"ok": false, "detail": "Sign in to a Botkins profile on both computers to use a remote agent."});
        }
        let hosts = match self.peers.hosts(true).await {
            Ok(hosts) => hosts,
            Err(error) => return json!({"ok": false, "detail": if error.message().is_empty() { "Could not reach paired computers." } else { error.message() }}),
        };
        let Some(host) = hosts.iter().find(|host| host.server_id == host_id) else {
            return json!({"ok": false, "detail": format!("Remote computer \"{host_id}\" is not linked to this account.")});
        };
        let info = bots_of(&*self.peers, host).await;
        let host_name = js::string(info.at("hostName"));
        if !info.yes("online") {
            return json!({"ok": false, "detail": format!("Remote computer \"{host_name}\" is offline or unreachable.")});
        }
        let wanted = bot_id.to_lowercase();
        let Some(bot) =
            info.list("bots").iter().find(|bot| bot.text("id") == Some(bot_id) || bot.text("name").is_some_and(|name| name.to_lowercase() == wanted))
        else {
            return json!({"ok": false, "detail": format!("Agent \"{bot_id}\" was not found on {host_name}.")});
        };
        json!({"ok": true, "hostId": info.at("hostId"), "hostName": host_name, "botId": bot.at("id"), "botName": bot.at("name")})
    }

    async fn run_turn(&self, host_id: &str, payload: Value, lines: UnboundedSender<String>, cancel: &CancellationToken) -> Result<TurnAnswer> {
        let peers = &*self.peers;
        if !peers.available() {
            return Err(Error::new("Remote host teamwork transport is unavailable on this computer."));
        }
        let timing = self.timing;
        let id = payload.text("id").map_or_else(bk_base::uuid, str::to_owned);
        let started = Instant::now();
        let mut host: Option<PeerHost> = None;
        let mut submitted = false;
        let mut retry = 0u64;
        // Since when the other computer can't be reached.
        let mut away: Option<Instant> = None;

        // Waits, and gives the turn up when told to.
        macro_rules! pause {
            ($ms:expr) => {{
                tokio::select! {
                    () = cancel.cancelled() => {
                        cancel_best_effort(peers, host.as_ref(), submitted, &id).await;
                        return Err(aborted());
                    }
                    () = tokio::time::sleep(Duration::from_millis($ms)) => {}
                }
            }};
        }
        // Tries a computer that can't be reached again, less and less often. After too long it stops asking and
        // cancels nothing: a turn that got there goes on, and its answer is handed over.
        macro_rules! try_again {
            () => {{
                if away.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(timing.offline_ms) {
                    let name = host.as_ref().map(|host| host.name.as_str()).filter(|name| !name.is_empty()).unwrap_or(host_id);
                    return Err(Error::new(format!("Stopped waiting for the remote agent on {name}: that computer couldn't be reached.")));
                }
                retry = timing.max_retry_ms.min(timing.retry_base_ms.max(retry * 2));
                pause!(retry);
            }};
        }

        while host.is_none() {
            match peers.hosts(true).await {
                Ok(hosts) => {
                    host = hosts.into_iter().find(|candidate| candidate.server_id == host_id);
                    if host.is_none() {
                        return Err(Error::new(format!("Remote computer \"{host_id}\" is not linked to this account.")));
                    }
                    retry = 0;
                    away = None;
                }
                Err(error) if offline(&error) => try_again!(),
                Err(error) => return Err(error),
            }
        }
        let known = host.clone().unwrap_or_else(|| PeerHost { server_id: host_id.to_owned(), name: String::new(), pin: None });
        let name = if known.name.is_empty() { host_id.to_owned() } else { known.name.clone() };

        let mut operation = "channel.submit";
        let mut told = 0;
        let state = loop {
            let sent = if operation == "channel.submit" {
                submitted = true;
                let mut body = json!({"id": id});
                if let (Some(body), Some(extra)) = (body.as_object_mut(), payload.as_object()) {
                    body.extend(extra.clone());
                }
                peers.call(&known.server_id, "channel.submit", body, known.pin.as_deref()).await
            } else {
                peers.call(&known.server_id, "channel.status", json!({"id": id, "told": told}), known.pin.as_deref()).await
            };
            let state = match sent {
                Ok(answer) => {
                    retry = 0;
                    away = None;
                    answer
                }
                Err(error) if offline(&error) => {
                    // Retrying `channel.submit` with the same id is idempotent on the receiver.
                    try_again!();
                    continue;
                }
                Err(error) => return Err(error),
            };
            // Given up while the answer was on its way: none of it is taken.
            if cancel.is_cancelled() {
                cancel_best_effort(peers, host.as_ref(), submitted, &id).await;
                return Err(aborted());
            }
            // Every answer has all the lines so far. A computer on an older version gives none. Nothing more of a turn that
            // was stopped goes out.
            let so_far = if state.text("status") == Some("cancelled") { Vec::new() } else { state.texts("lines") };
            for line in so_far.iter().skip(told) {
                let _ = lines.send((*line).to_owned());
            }
            told = told.max(so_far.len());
            if matches!(state.text("status"), Some("pending" | "working")) {
                operation = "channel.status";
                pause!(timing.poll_after(started.elapsed()));
                continue;
            }
            break state;
        };

        match state.text("status") {
            Some("failed") => Err(Error::new(if json::truthy(state.at("error")) {
                js::string(state.at("error"))
            } else {
                format!("Remote agent on {name} failed to reply.")
            })),
            Some("cancelled") => Err(aborted()),
            status => Ok(TurnAnswer {
                status: status.unwrap_or("done").to_owned(),
                reply: state.text("reply").unwrap_or_default().to_owned(),
                silent: state.truthy("silent"),
                turn_id: state.text("turnId").map_or_else(|| id.clone(), str::to_owned),
                hands_over: state.truthy("handOver"),
            }),
        }
    }

    async fn received(&self, host_id: &str, turn: &str) -> Result<()> {
        let host = self.linked(host_id).await?;
        self.peers.call(&host.server_id, "channel.status", json!({"id": turn, "got": true}), host.pin.as_deref()).await.map(drop)
    }

    fn quiet_after(&self) -> Duration {
        Duration::from_millis(self.timing.quiet_ms)
    }

    async fn later(&self, host_id: &str, payload: Value) -> Result<Value> {
        let host = self.linked(host_id).await?;
        self.peers.call(&host.server_id, "channel.later", payload, host.pin.as_deref()).await
    }

    fn later_pause(&self, tries: u32) -> Duration {
        let doubled = self.timing.retry_base_ms.saturating_mul(1 << tries.saturating_sub(1).min(20));
        Duration::from_millis(doubled.min(self.timing.later_max_ms))
    }
}

async fn cancel_best_effort(peers: &dyn Peers, host: Option<&PeerHost>, submitted: bool, id: &str) {
    if let (Some(host), true) = (host, submitted) {
        let _ = peers.call(&host.server_id, "channel.cancel", json!({"id": id}), host.pin.as_deref()).await;
    }
}

/// Finds a bot of this computer by its id: its id and name, for a job that a node runs for it.
pub type BotNames = Arc<dyn Fn(&str) -> Option<(String, String)> + Send + Sync>;

/// A Mac node that runs `imsg` for a connection, over the peer link.
pub struct PeerNodeBridge {
    peers: Arc<dyn Peers>,
    bots: BotNames,
    poll_ms: u64,
    retry_base_ms: u64,
    max_retry_ms: u64,
    timeout_ms: u64,
    /// The watches that haven't come back, as `(connection, job)`. One that was given up may still be on its way.
    unanswered: Mutex<Vec<(String, String)>>,
}

impl PeerNodeBridge {
    pub fn new(peers: Arc<dyn Peers>, bots: BotNames) -> Self {
        Self { peers, bots, poll_ms: 500, retry_base_ms: 1000, max_retry_ms: 5000, timeout_ms: 30_000, unanswered: Mutex::default() }
    }

    async fn resolve(&self, node: &str, deadline: i64) -> Result<PeerHost> {
        if !self.peers.available() {
            return Err(Error::new("Teamwork peers transport is unavailable on this host."));
        }
        let mut retry = 0u64;
        loop {
            let found = match self.peers.hosts(true).await {
                Ok(hosts) => hosts
                    .into_iter()
                    .find(|host| host.server_id == node)
                    .ok_or_else(|| Error::new(format!("Mac node host \"{node}\" is not linked to this account."))),
                Err(error) => Err(error),
            };
            match found {
                Ok(host) => return Ok(host),
                Err(error) if offline(&error) && now_ms() < deadline => {
                    retry = self.max_retry_ms.min(self.retry_base_ms.max(retry * 2));
                    tokio::time::sleep(Duration::from_millis(retry.min((deadline - now_ms()).max(0) as u64))).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Runs `job` on the node, after taking back the ones in `given_up`.
    async fn run_job(&self, node: &str, operation: &str, bot: &str, job: &str, mut given_up: Vec<String>, params: Value) -> Result<Value> {
        let deadline = now_ms() + self.timeout_ms as i64;
        let host = self.resolve(node, deadline).await?;
        let known = if bot.is_empty() { None } else { (self.bots)(bot) };
        let submit = json!({
            "id": job,
            "sourceBotId": known.as_ref().map(|(id, _)| id.clone()).filter(|id| !id.is_empty()).unwrap_or_else(|| if bot.is_empty() { "channel-imessage".to_owned() } else { bot.to_owned() }),
            "sourceBotName": known.as_ref().map(|(_, name)| name.clone()).filter(|name| !name.is_empty()).unwrap_or_else(|| "Channel".to_owned()),
            "operation": operation,
            "resourceId": "@imessage",
            "path": "",
            "params": params,
            "createdAt": now_ms(),
        });
        let name = if host.name.is_empty() { host.server_id.clone() } else { host.name.clone() };
        let (mut step, mut retry) = ("job.submit", 0u64);
        let result = loop {
            if now_ms() > deadline {
                let _ = self.peers.call(&host.server_id, "job.cancel", json!({"id": job}), host.pin.as_deref()).await;
                return Err(Error::new(format!("Timed out waiting for {operation} on node {name}.")));
            }
            // What was given up goes first: the node then refuses it, also when it gets there after this.
            let (call, payload) = match given_up.last() {
                Some(earlier) => ("job.cancel", json!({"id": earlier})),
                None if step == "job.submit" => (step, submit.clone()),
                None => (step, json!({"id": job})),
            };
            match self.peers.call(&host.server_id, call, payload, host.pin.as_deref()).await {
                Ok(_) if call == "job.cancel" => {
                    retry = 0;
                    given_up.pop();
                }
                Ok(answer) => {
                    retry = 0;
                    if matches!(answer.text("status"), Some("pending" | "working")) {
                        step = "job.status";
                        tokio::time::sleep(Duration::from_millis(self.poll_ms)).await;
                        continue;
                    }
                    break answer;
                }
                Err(error) if offline(&error) => {
                    retry = self.max_retry_ms.min(self.retry_base_ms.max(retry * 2));
                    let remaining = deadline - now_ms();
                    if remaining <= 0 {
                        let _ = self.peers.call(&host.server_id, "job.cancel", json!({"id": job}), host.pin.as_deref()).await;
                        return Err(Error::new(format!("Timed out waiting for {operation} on node {name}.")));
                    }
                    tokio::time::sleep(Duration::from_millis(retry.min(remaining as u64))).await;
                }
                Err(error) => return Err(error),
            }
        };
        if result.text("status") != Some("completed") {
            return Err(Error::new(if json::truthy(result.at("error")) {
                js::string(result.at("error"))
            } else {
                format!("Node {name} did not complete {operation}.")
            }));
        }
        let mut out = json!({"nodeName": name});
        if let (Some(out), Some(found)) = (out.as_object_mut(), result.at("result").as_object()) {
            out.extend(found.clone());
        }
        Ok(out)
    }
}

#[async_trait]
impl NodeBridge for PeerNodeBridge {
    async fn watch(&self, node: &str, connection: &str, bot: &str, action: &str, cursor: f64) -> Result<Value> {
        let job = bk_base::uuid();
        // A watch is listed before anything is awaited, so that it can be taken back wherever it is when it is given up.
        let given_up = if action == "stop" {
            self.unanswered.lock().extract_if(.., |(held, _)| held == connection).map(|(_, job)| job).collect()
        } else {
            self.unanswered.lock().push((connection.to_owned(), job.clone()));
            Vec::new()
        };
        let params = json!({"action": action, "connectionId": connection, "cursor": number(cursor)});
        let answer = self.run_job(node, "channel.imessage.watch", bot, &job, given_up, params).await;
        // It came to an end. One that is dropped on the way never gets here, and stays listed for the stop.
        self.unanswered.lock().retain(|(_, held)| *held != job);
        answer
    }

    async fn send(&self, node: &str, connection: &str, bot: &str, chat: &str, text: &str) -> Result<Value> {
        let params = json!({"connectionId": connection, "chatId": chat, "text": text});
        self.run_job(node, "channel.imessage.send", bot, &bk_base::uuid(), Vec::new(), params).await
    }

    async fn presence(&self, node: &str, connection: &str, bot: &str, chat: &str, action: &str) -> Result<Value> {
        let params = json!({"connectionId": connection, "chatId": chat, "action": action});
        self.run_job(node, "channel.imessage.presence", bot, &bk_base::uuid(), Vec::new(), params).await
    }

    async fn check_node(&self, node: &str) -> Result<Value> {
        if !self.peers.available() {
            return Ok(json!({"ok": false, "state": "disconnected", "detail": "Teamwork peers transport is unavailable."}));
        }
        let target = js::trim(node);
        let hosts = self.peers.hosts(true).await?;
        let host = hosts.into_iter().find(|host| host.server_id == target).ok_or_else(|| Error::new("Choose a computer from list_node_hosts."))?;
        let (name, online, capabilities) = match self.peers.call(&host.server_id, "capabilities", json!({}), host.pin.as_deref()).await {
            Ok(capabilities) => {
                let name = if json::truthy(capabilities.at("name")) { js::string(capabilities.at("name")) } else { host.name.clone() };
                (name, capabilities.at("online") != &Value::Bool(false), Some(capabilities))
            }
            Err(error) if offline(&error) => (host.name.clone(), false, None),
            Err(error) => return Err(error),
        };
        let Some(capabilities) = capabilities.filter(|_| online) else {
            return Ok(json!({"ok": false, "state": "reconnecting", "detail": format!("Node {name} is offline or paused.")}));
        };
        let has =
            |id: &str| capabilities.at("operations").as_array().is_some_and(|operations| operations.iter().any(|operation| operation.text("id") == Some(id)));
        if !has("channel.imessage.watch") || !has("channel.imessage.send") {
            return Ok(
                json!({"ok": false, "state": "auth_error", "detail": format!("Node {name} does not advertise iMessage channel operations (check macOS & exec policy).")}),
            );
        }
        let imsg = capabilities.at("imessage");
        let tier = if json::truthy(imsg.at("tier")) { format!(" ({})", tier_label(imsg)) } else { String::new() };
        Ok(json!({"ok": true, "state": "connected", "detail": format!("Node {name} ready for iMessage{tier}.")}))
    }
}
