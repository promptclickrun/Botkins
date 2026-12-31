//! The channel manager: the connections people set up, their credentials in the vault, what each
//! adapter is doing, and what the owner may do with them (add, change, remove, pause, pair, test).
//!
//! Follows desktop/desktop/channels/index.mjs (`ChannelManager`). The rest of the manager is in
//! `inbound.rs` (what arrives and what goes back), `remote.rs` (agents on other computers), and
//! `notify.rs` (channels as notification destinations).
//!
//! The connections are kept in the state under the key `channels`, one JSON record each, as the
//! JavaScript host keeps them. Three things the engine asks while it holds the state (the tool
//! profile of a chat, a permission, scrubbing a reply) are answered from small caches this manager
//! keeps in step with every change, so none of them has to ask the state again.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, time};
use bk_core::{BoxFuture, Channels, Feature, Listening, Workspace};
use bk_state::{Chat, State};
use futures_util::future::Shared;
use parking_lot::{Mutex, RwLock};
use tokio::{sync::oneshot, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use crate::{
    adapter::{Adapter, Factory, NodeBridge, Secrets, StartContext, Status, is_auth_error},
    adapters,
    audit::{ChannelAudit, Record},
    later::Later,
    remote_bridge::RemoteTurns,
    security::{channel_system_instructions, evaluate_channel_permission, scrub_secrets},
    types::{CHANNEL_KINDS, clean_text, clean_value, default_policy, normalize_policy, policy_of, public_connection, secret_specs, transports},
    webhook,
};

/// What the owner is told when a connection reaches its daily cap of turns.
#[derive(Clone, Debug)]
pub struct CapHit {
    pub title: String,
    pub body: String,
    pub connection_id: String,
    pub kind: String,
    /// The bot the connection is bound to, for a host that posts the alert to that bot's board.
    pub bot_id: String,
}

/// Tells the owner something the manager can't show itself.
pub trait OwnerAlerts: Send + Sync {
    fn daily_cap_hit(&self, ws: &Arc<Workspace>, hit: &CapHit);
}

/// Starts the workflows that wait for a message on a channel.
pub trait WorkflowTrigger: Send + Sync {
    /// `{ channel, connection, conversation, sender, text, isDirect, mentionsBot }`.
    fn on_channel_message(&self, event: &Value);
}

/// What the manager needs from the rest of the host. Each is optional: what isn't there is refused
/// or skipped where the JavaScript manager does the same without it.
#[derive(Default)]
pub struct Ports {
    /// Agents on the owner's other computers (iMessage conversations answered there).
    pub remote: Option<Arc<dyn RemoteTurns>>,
    /// A Mac node that runs `imsg` for a connection.
    pub node: Option<Arc<dyn NodeBridge>>,
    pub workflows: Option<Arc<dyn WorkflowTrigger>>,
    pub alerts: Option<Arc<dyn OwnerAlerts>>,
    /// The adapters by kind of channel. Left empty, the four built-in ones.
    pub adapters: Vec<(String, Factory)>,
}

/// A running adapter.
#[derive(Clone)]
pub(crate) struct Running {
    pub adapter: Arc<dyn Adapter>,
    pub cancel: CancellationToken,
    /// Which start made it: a later start has a higher number.
    pub generation: u64,
}

/// Which chat a connection's reply is for, as the last message said.
#[derive(Clone, Debug, Default)]
pub(crate) struct Reply {
    pub conversation_id: String,
    pub thread_id: Option<String>,
    pub sender_id: String,
}

pub(crate) struct Typing {
    pub task: JoinHandle<()>,
    pub connection_id: String,
    pub cancel: CancellationToken,
    pub owner: Option<String>,
    pub generation: u64,
}

/// An incoming remote channel turn, kept for the peer that asks after it.
#[derive(Clone, Debug, Default)]
pub(crate) struct RemoteRow {
    pub id: String,
    pub fingerprint: Option<String>,
    pub framed_text: String,
    pub chat_id: String,
    pub status: String,
    pub reply: String,
    /// Whether the asking computer sends interim lines as they happen.
    pub interim_messages: bool,
    /// The interim lines so far, oldest first. Only kept when the asking computer sends them.
    pub lines: Vec<String>,
    pub silent: bool,
    pub error: String,
    pub turn_id: String,
    pub updated_at: i64,
    /// Set while the asking computer may still need the answer handed to it: it takes it that way, and hasn't said
    /// that it has it.
    pub asker: Option<Asker>,
}

/// The computer that asked for a turn and takes the answer with `channel.later` when it stops asking (`later.rs`).
#[derive(Clone, Debug)]
pub(crate) struct Asker {
    pub host: String,
    /// When it last asked.
    pub heard: tokio::time::Instant,
    /// How many interim lines, and whether the reply, are kept to be handed over.
    pub lines: usize,
    pub reply: bool,
}

#[derive(Default)]
pub(crate) struct Remote {
    /// By host hash and turn id, oldest first.
    pub rows: indexmap::IndexMap<String, RemoteRow>,
    /// The turns waiting in each chat, oldest first, by their key in `rows`.
    pub queue: HashMap<String, Vec<String>>,
    /// Outgoing turns that are waiting for an answer, by connection: a number, what gives the turn up, and the ID of
    /// its message.
    pub outbound: HashMap<String, Vec<(u64, CancellationToken, String)>>,
    /// The IDs of the messages whose first answer from another computer isn't out yet.
    pub sending: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct Rates {
    pub sender: HashMap<String, Vec<i64>>,
    pub connection: HashMap<String, Vec<i64>>,
}

#[derive(Default)]
struct Cache {
    /// The tool profile of each connection.
    profiles: HashMap<String, &'static str>,
    /// The person's own accounts of each connection that has some.
    owners: HashMap<String, String>,
    /// The vault ids of every credential of every connection.
    refs: Vec<String>,
}

/// The owner of the channel connections.
pub struct ChannelManager {
    pub(crate) me: Weak<ChannelManager>,
    pub(crate) ws: Weak<Workspace>,
    pub(crate) ports: Ports,
    pub(crate) factories: RwLock<HashMap<String, Factory>>,
    pub(crate) audit: ChannelAudit,
    pub(crate) sandbox: PathBuf,
    cache: RwLock<Cache>,
    pub(crate) running: Mutex<HashMap<String, Running>>,
    statuses: Mutex<HashMap<String, Value>>,
    pub(crate) rates: Mutex<Rates>,
    /// When a connection's last refused webhook post was logged.
    refused: Mutex<HashMap<String, i64>>,
    pub(crate) typing: Mutex<HashMap<String, Typing>>,
    pub(crate) pending: Mutex<HashMap<String, Reply>>,
    pub(crate) remote: Mutex<Remote>,
    /// The replies that wait for another computer to take them.
    pub(crate) later: Later,
    /// The end of the queue of sends of each chat, with the number of its owner.
    pub(crate) chains: Mutex<HashMap<String, Chain>>,
    /// Interim messages that went out already: chat, run and place in the chat.
    pub(crate) sent_interims: Mutex<HashSet<(String, String, usize)>>,
    pub(crate) counter: AtomicU64,
    listening: Mutex<Option<Listening>>,
}

/// The end of a chat's queue of sends: its owner's number, and when it is over.
pub(crate) type Chain = (u64, Shared<oneshot::Receiver<()>>);

/// `ch_` and twelve characters of a new id.
fn new_id() -> String {
    format!("ch_{}", js::head(&bk_base::uuid().replace('-', ""), 12))
}

/// The local day as "2026-12-21".
pub(crate) fn today_key(at: i64) -> String {
    let local = time::in_zone(at, None);
    format!("{:04}-{:02}-{:02}", local.year(), local.month(), local.day())
}

/// The records of the state under `channels`, as a list that is there.
fn records(state: &mut State) -> &mut Vec<Value> {
    let key = state.key_mut("channels");
    if !key.is_array() {
        *key = Value::Array(Vec::new());
    }
    key.as_array_mut().expect("made a list just above")
}

/// The vault id a reference names: `vault:<id>`.
fn vault_id(reference: &str) -> &str {
    reference.strip_prefix("vault:").unwrap_or(reference)
}

fn capitalized(kind: &str) -> String {
    let mut chars = kind.chars();
    chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

impl ChannelManager {
    /// A manager for this workspace. Nothing runs until the host starts it.
    pub fn new(ws: &Arc<Workspace>, mut ports: Ports) -> Arc<Self> {
        let mut factories: HashMap<String, Factory> = adapters::built_in().into_iter().map(|(kind, factory)| (kind.to_owned(), factory)).collect();
        factories.extend(std::mem::take(&mut ports.adapters));
        let dir = ws.dir().to_path_buf();
        Arc::new_cyclic(|me: &Weak<Self>| {
            let secrets = me.clone();
            Self {
                me: me.clone(),
                ws: Arc::downgrade(ws),
                ports,
                factories: RwLock::new(factories),
                audit: ChannelAudit::new(Some(&dir), Arc::new(move || secrets.upgrade().map(|manager| manager.all_secret_values()).unwrap_or_default())),
                sandbox: dir.join("channel-attachments"),
                cache: RwLock::default(),
                running: Mutex::default(),
                statuses: Mutex::default(),
                rates: Mutex::default(),
                refused: Mutex::default(),
                typing: Mutex::default(),
                pending: Mutex::default(),
                remote: Mutex::default(),
                later: Later::default(),
                chains: Mutex::default(),
                sent_interims: Mutex::default(),
                counter: AtomicU64::new(1),
                listening: Mutex::new(None),
            }
        })
    }

    /// Puts an adapter in for a kind of channel.
    pub fn register_adapter(&self, kind: &str, factory: Factory) {
        self.factories.write().insert(kind.to_owned(), factory);
    }

    pub(crate) fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    pub(crate) fn me(&self) -> Option<Arc<ChannelManager>> {
        self.me.upgrade()
    }

    /// Fills the caches from the state's connections. Called with the state in hand, after each change.
    pub(crate) fn refresh(&self, state: &State) {
        let mut cache = Cache::default();
        for conn in state.key("channels").as_array().map(Vec::as_slice).unwrap_or_default() {
            let profile = if conn.at("policy").text("toolProfile") == Some("standard") { "standard" } else { "restricted" };
            cache.profiles.insert(js::string(conn.at("id")), profile);
            let own: Vec<&str> = conn.at("policy").list("ownerAccounts").iter().filter_map(|entry| entry.text("account")).collect();
            if !own.is_empty() {
                cache.owners.insert(js::string(conn.at("id")), own.join("\n"));
            }
            for reference in conn.object("vaultRefs").into_iter().flatten().map(|(_, reference)| reference).filter(|reference| json::truthy(reference)) {
                cache.refs.push(js::string(reference));
            }
        }
        *self.cache.write() = cache;
    }

    /// Every credential value of every connection, for scrubbing what leaves.
    pub(crate) fn all_secret_values(&self) -> Vec<String> {
        let Some(ws) = self.ws.upgrade() else { return Vec::new() };
        let refs = self.cache.read().refs.clone();
        refs.iter().filter_map(|reference| ws.vault().get(vault_id(reference))).filter(|value| js::len(value) >= 4).collect()
    }

    /// The credentials of one connection, from the vault, for the moment they are needed.
    pub(crate) fn resolve_secrets(&self, ws: &Workspace, conn: &Value) -> Secrets {
        let mut values = HashMap::new();
        for (key, reference) in conn.object("vaultRefs").into_iter().flatten() {
            if json::truthy(reference)
                && let Some(value) = ws.vault().get(vault_id(&js::string(reference)))
            {
                values.insert(key.clone(), value);
            }
        }
        Secrets::new(values)
    }

    pub(crate) fn scrub_text(&self, text: &str) -> String {
        scrub_secrets(text, &self.all_secret_values())
    }

    /// A copy of every connection record.
    pub(crate) fn connections(&self, state: &State) -> Vec<Value> {
        state.key("channels").as_array().cloned().unwrap_or_default()
    }

    /// A connection by id.
    pub(crate) fn by_id(&self, state: &State, id: &str) -> Option<Value> {
        state.key("channels").as_array().and_then(|list| list.iter().find(|conn| conn.text("id") == Some(id))).cloned()
    }

    /// A connection by id or by label, ignoring case.
    pub(crate) fn find(&self, state: &State, reference: &Value) -> Option<Value> {
        let clean = clean_text(&if reference.is_null() { String::new() } else { js::string(reference) }, 160);
        if clean.is_empty() {
            return None;
        }
        let list = state.key("channels").as_array().map(Vec::as_slice).unwrap_or_default();
        list.iter()
            .find(|conn| conn.text("id") == Some(clean.as_str()))
            .or_else(|| list.iter().find(|conn| conn.text("label").is_some_and(|label| label.to_lowercase() == clean.to_lowercase())))
            .cloned()
    }

    fn must_find(&self, ws: &Workspace, reference: &Value) -> Result<Value> {
        self.find(&ws.read(), reference).ok_or_else(|| Error::new(format!("Unknown channel \"{}\".", js::string(reference))))
    }

    /// Changes one connection's record. The caches follow. Nothing when there is no such connection.
    pub(crate) fn change<T>(&self, ws: &Workspace, id: &str, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        let mut state = ws.write();
        let found = records(&mut state).iter_mut().find(|conn| conn.text("id") == Some(id)).map(change);
        self.refresh(&state);
        found
    }

    // ── what the apps see ───────────────────────────────────────────────────────────────────────

    pub(crate) fn status_of(&self, id: &str) -> Option<Value> {
        self.statuses.lock().get(id).cloned()
    }

    /// Keeps what an adapter reports. The detail is scrubbed of credentials; one that isn't given is emptied.
    pub(crate) fn set_status(&self, id: &str, state: Option<&str>, detail: Option<&str>, last_event_at: Option<i64>) {
        let detail = self.scrub_text(detail.unwrap_or_default());
        {
            let mut statuses = self.statuses.lock();
            let status = statuses.entry(id.to_owned()).or_insert_with(|| json!({}));
            if let Some(state) = state {
                status.put("state", state);
            }
            if let Some(at) = last_event_at {
                status.put("lastEventAt", at);
            }
            status.put("detail", detail);
        }
        if let Some(ws) = self.ws.upgrade() {
            ws.mark("channels");
        }
    }

    /// The connections as the window, the command line and the phone may see them.
    pub fn list_in(&self, state: &State) -> Value {
        Value::Array(self.connections(state).iter().map(|conn| public_connection(conn, self.status_of(conn.text("id").unwrap_or_default()).as_ref())).collect())
    }

    /// The connections bound to a local bot (for the bot page's "Published to" badge).
    pub fn for_bot(&self, state: &State, bot: &str) -> Vec<Value> {
        self.list_in(state)
            .as_array()
            .into_iter()
            .flatten()
            .filter(|conn| !json::truthy(conn.at("botHostId")) && conn.text("botId") == Some(bot))
            .cloned()
            .collect()
    }

    /// The paired computers and the bots on each, for choosing an agent to answer iMessage.
    pub async fn remote_bots(&self) -> Vec<Value> {
        match &self.ports.remote {
            Some(remote) => remote.list_remote_bots().await,
            None => Vec::new(),
        }
    }

    // ── a chat of a channel ─────────────────────────────────────────────────────────────────────

    /// The connection record a chat belongs to (not for a chat that runs for another computer).
    fn connection_of_chat(&self, state: &State, chat: &Chat) -> Option<Value> {
        let channel = chat.extra.at("channel");
        if !json::truthy(channel.at("connectionId")) || json::truthy(channel.at("remoteHostId")) {
            return None;
        }
        self.by_id(state, &js::string(channel.at("connectionId")))
    }

    /// The tool profile of a chat, as the caches know it. A chat whose connection is gone is restricted.
    pub fn profile_of(&self, chat: &Chat) -> &'static str {
        let channel = chat.extra.at("channel");
        if json::truthy(channel.at("remoteHostId")) {
            return if channel.text("toolProfile") == Some("standard") { "standard" } else { "restricted" };
        }
        self.cache.read().profiles.get(&js::string(channel.at("connectionId"))).copied().unwrap_or("restricted")
    }

    /// The person's own accounts that the channel text of a chat names, or that it marks their messages.
    fn owner_mark_of(&self, chat: &Chat) -> Option<String> {
        let channel = chat.extra.at("channel");
        if json::truthy(channel.at("remoteHostId")) {
            return channel.yes("ownerSeen").then(|| "seen".to_owned());
        }
        self.cache.read().owners.get(&js::string(channel.at("connectionId"))).cloned()
    }

    /// What this Mac's imsg can show, for a bot on an iMessage channel of this computer.
    fn imessage_note(&self, conn: &Value) -> &'static str {
        if conn.text("kind") != Some("imessage") {
            return "";
        }
        let advanced = self.running.lock().get(conn.text("id").unwrap_or_default()).is_some_and(|live| live.adapter.capabilities().tier == Some("advanced"));
        if advanced {
            "\n- This Mac's iMessage runs through the IMCore bridge: the person sees a typing bubble while you work and a read receipt when you pick up their message."
        } else {
            "\n- This Mac's iMessage is Basic (no IMCore bridge): plain text replies only, with no typing bubble or read receipt."
        }
    }

    /// The system instructions for a channel chat. Nothing for a chat that isn't one.
    pub fn system_instructions(&self, state: &State, chat: &Chat) -> String {
        let channel = chat.extra.at("channel");
        if !json::truthy(channel) {
            return String::new();
        }
        if let Some(conn) = self.connection_of_chat(state, chat) {
            return channel_system_instructions(&conn) + &interim_note(&conn) + self.imessage_note(&conn);
        }
        if json::truthy(channel.at("remoteHostId")) {
            let first = |key: &str, fallback: &str| if json::truthy(channel.at(key)) { js::string(channel.at(key)) } else { fallback.to_owned() };
            let conn = json!({
                "id": channel.at("connectionId"),
                "kind": first("kind", "imessage"),
                "label": first("label", "iMessage"),
                "policy": {"toolProfile": self.profile_of(chat), "interimMessages": channel.yes("interimMessages")},
                "marksOwner": channel.yes("ownerSeen"),
            });
            return channel_system_instructions(&conn) + &interim_note(&conn);
        }
        String::new()
    }

    // ── a connection's own settings ─────────────────────────────────────────────────────────────

    /// Which local bot and remote agent a connection is bound to, and checks that they are there.
    async fn resolve_binding(&self, ws: &Workspace, kind: &str, bot: &Value, host: &Value, names: (&Value, &Value), allow_empty: bool) -> Result<Binding> {
        let clean_bot = clean_text(&crate::types::text_or_empty(bot), 120);
        let mut clean_host = clean_text(&crate::types::text_or_empty(host), 160);
        let own = self.ports.remote.as_ref().map(|remote| remote.self_host_id()).unwrap_or_default();
        if !clean_host.is_empty() && !own.is_empty() && clean_host == own {
            clean_host.clear();
        }
        if !clean_host.is_empty() {
            if kind != "imessage" {
                return Err(Error::new("Remote host agents are only supported on iMessage channels."));
            }
            if clean_bot.is_empty() {
                return Err(Error::new("Pick an agent on the remote computer."));
            }
            let mut binding =
                Binding { bot_id: clean_bot.clone(), host_id: clean_host.clone(), bot_name: clean_value(names.0, 120), host_name: clean_value(names.1, 120) };
            if let Some(remote) = &self.ports.remote {
                let check = remote.check_bot(&clean_host, &clean_bot).await;
                if !check.yes("ok") {
                    return Err(Error::new(if json::truthy(check.at("detail")) {
                        js::string(check.at("detail"))
                    } else {
                        format!("Could not find agent \"{clean_bot}\" on remote computer \"{clean_host}\".")
                    }));
                }
                let pick = |key: &str, fallback: &str| {
                    if json::truthy(check.at(key)) { clean_string_of(check.at(key), 120) } else { fallback.to_owned() }
                };
                binding.bot_id = if json::truthy(check.at("botId")) { clean_string_of(check.at("botId"), 120) } else { clean_bot.clone() };
                binding.bot_name = pick("botName", &if binding.bot_name.is_empty() { binding.bot_id.clone() } else { binding.bot_name.clone() });
                binding.host_name = pick("hostName", &if binding.host_name.is_empty() { clean_host.clone() } else { binding.host_name.clone() });
            }
            if binding.bot_name.is_empty() {
                binding.bot_name = binding.bot_id.clone();
            }
            if binding.host_name.is_empty() {
                binding.host_name = clean_host;
            }
            return Ok(binding);
        }
        if clean_bot.is_empty() {
            if allow_empty {
                return Ok(Binding::default());
            }
            return Err(Error::new(format!("Unknown bot \"{}\".", crate::types::text_or_empty(bot))));
        }
        let state = ws.read();
        let found = state
            .bots()
            .iter()
            .find(|candidate| candidate.id == clean_bot)
            .or_else(|| state.bots().iter().find(|candidate| candidate.name.to_lowercase() == clean_bot.to_lowercase()));
        match found {
            Some(bot) => Ok(Binding { bot_id: bot.id.clone(), ..Binding::default() }),
            None => Err(Error::new(format!("Unknown bot \"{}\".", crate::types::text_or_empty(bot)))),
        }
    }

    /// Adds a connection. Its credentials go to the vault; the record keeps only references.
    pub async fn add(&self, ws: &Arc<Workspace>, input: &Value) -> Result<Value> {
        let kind = clean_text(&crate::types::text_or_empty(input.at("kind")), 32).to_lowercase();
        if !CHANNEL_KINDS.contains(&kind.as_str()) {
            return Err(Error::new(format!("Unsupported channel kind \"{kind}\". Choose one of: {}.", CHANNEL_KINDS.join(", "))));
        }
        let given = clean_text(&crate::types::text_or_empty(input.at("transport")), 32);
        let mut transport = if given.is_empty() { crate::types::default_transport(&kind).to_owned() } else { given };
        if kind == "imessage" && json::truthy(input.at("nodeHostId")) && !json::truthy(input.at("transport")) {
            transport = "imsg_node".to_owned();
        }
        if !transports(&kind).contains(&transport.as_str()) {
            return Err(Error::new(format!("Unsupported transport \"{transport}\" for {kind}.")));
        }
        let label = Some(clean_value(input.at("label"), 80)).filter(|label| !label.is_empty()).unwrap_or_else(|| format!("{} channel", capitalized(&kind)));
        let binding = self.resolve_binding(ws, &kind, input.at("botId"), input.at("botHostId"), (input.at("botName"), input.at("botHostName")), true).await?;
        let node = if kind == "imessage" && transport == "imsg_node" { clean_value(input.at("nodeHostId"), 160) } else { String::new() };
        if kind == "imessage" && transport == "imsg_node" && node.is_empty() {
            return Err(Error::new("iMessage via node requires a node host ID."));
        }

        let id = new_id();
        let mut stored: Vec<String> = Vec::new();
        let mut refs = Map::new();
        let provided = input.at("secrets");
        for spec in secret_specs(&kind) {
            let raw = provided.text(spec.key).map(|text| js::trim(text).to_owned()).unwrap_or_default();
            if spec.required && raw.is_empty() {
                self.forget(ws, &stored);
                return Err(Error::new(format!("Missing required credential \"{}\" ({}) for {kind}.", spec.key, spec.label)));
            }
            if !raw.is_empty() {
                match self.keep_secret(ws, &raw, &label, spec.key, &id) {
                    Ok(reference) => {
                        stored.push(reference.clone());
                        refs.put(spec.key, reference);
                    }
                    Err(error) => {
                        self.forget(ws, &stored);
                        return Err(error);
                    }
                }
            }
        }

        let now = now_ms();
        let first_bot = ws.read().bots().first().map(|bot| bot.id.clone()).unwrap_or_default();
        let mut conn = Map::new();
        conn.put("id", id.clone());
        conn.put("kind", kind.clone());
        conn.put("label", label);
        conn.put("transport", transport);
        conn.put("vaultRefs", Value::Object(refs));
        conn.put("enabled", input.at("enabled") != &Value::Bool(false));
        conn.put("paused", json::truthy(input.at("paused")));
        conn.put("botId", if binding.bot_id.is_empty() { first_bot } else { binding.bot_id.clone() });
        if !binding.host_id.is_empty() {
            conn.put("botHostId", binding.host_id.clone());
            if !binding.bot_name.is_empty() {
                conn.put("botName", binding.bot_name.clone());
            }
            if !binding.host_name.is_empty() {
                conn.put("botHostName", binding.host_name.clone());
            }
        }
        if !node.is_empty() {
            conn.put("nodeHostId", node);
        }
        if json::truthy(input.at("webhookRouteId")) {
            conn.put("webhookRouteId", clean_value(input.at("webhookRouteId"), 80));
        }
        conn.put("policy", normalize_policy(input.at("policy"), &default_policy()));
        conn.put("pendingPairings", json!([]));
        conn.put("dailyUsage", json!({"date": today_key(now), "turns": 0, "capNotified": false}));
        conn.put("createdAt", now);
        conn.put("updatedAt", now);
        let conn = Value::Object(conn);
        {
            let mut state = ws.write();
            records(&mut state).push(conn.clone());
            self.refresh(&state);
        }
        if conn.yes("enabled") && !conn.yes("paused") && input.at("autoStart") != &Value::Bool(false) {
            let _ = self.start_connection(ws, &id).await;
        } else {
            self.set_status(&id, Some(if conn.yes("enabled") { "paused" } else { "disabled" }), Some(""), None);
        }
        let now = self.by_id(&ws.read(), &id).unwrap_or(conn);
        Ok(public_connection(&now, self.status_of(&id).as_ref()))
    }

    /// Keeps one credential in the vault and gives the reference to put in the record.
    fn keep_secret(&self, ws: &Workspace, secret: &str, label: &str, key: &str, owner: &str) -> Result<String> {
        let id = bk_base::uuid();
        let mut about = Map::new();
        about.put("kind", "channel");
        about.put("label", format!("{label} ({key})"));
        about.put("owner", owner);
        ws.vault().put(&id, secret, about)?;
        Ok(format!("vault:{id}"))
    }

    fn forget(&self, ws: &Workspace, references: &[String]) {
        for reference in references {
            ws.vault().remove(vault_id(reference));
        }
    }

    /// Changes a connection: its label, bot, node, policy, credentials or whether it is on.
    pub async fn update(&self, ws: &Arc<Workspace>, reference: &Value, patch: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        let kind = js::string(conn.at("kind"));
        let label_now = js::string(conn.at("label"));
        let rebind = if patch.has("botId") || patch.has("botHostId") {
            let target_bot = if patch.has("botId") { patch.at("botId").clone() } else { conn.at("botId").clone() };
            let target_host = if patch.has("botHostId") { patch.at("botHostId").clone() } else { Value::String(String::new()) };
            let empty = clean_text(&crate::types::text_or_empty(&target_host), 160).is_empty();
            Some(self.resolve_binding(ws, &kind, &target_bot, &target_host, (patch.at("botName"), patch.at("botHostName")), empty).await?)
        } else {
            None
        };

        // New credentials go in first, so a refusal leaves the old ones as they were.
        let mut fresh: Vec<(&'static str, String)> = Vec::new();
        let given = patch.at("secrets");
        let has_secrets = json::truthy(given) && (given.is_object() || given.is_array());
        let label_after = if patch.has("label") { Some(clean_value(patch.at("label"), 80)).filter(|label| !label.is_empty()) } else { None };
        if has_secrets {
            let label = label_after.clone().unwrap_or_else(|| label_now.clone());
            for spec in secret_specs(&kind) {
                if let Some(text) = given.text(spec.key).map(js::trim).filter(|text| !text.is_empty()) {
                    match self.keep_secret(ws, text, &label, spec.key, &id) {
                        Ok(reference) => fresh.push((spec.key, reference)),
                        Err(error) => {
                            self.forget(ws, &fresh.iter().map(|(_, reference)| reference.clone()).collect::<Vec<_>>());
                            return Err(error);
                        }
                    }
                }
            }
        }

        let now = now_ms();
        let mut old: Vec<String> = Vec::new();
        self.change(ws, &id, |conn| {
            if let Some(label) = &label_after {
                conn.put("label", label.clone());
            }
            if let Some(binding) = &rebind {
                conn.put("botId", binding.bot_id.clone());
                apply_host(conn, binding);
            }
            if patch.has("nodeHostId") && conn.text("kind") == Some("imessage") {
                let node = clean_value(patch.at("nodeHostId"), 160);
                if node.is_empty() {
                    conn.drop_field("nodeHostId");
                    conn.put("transport", "imsg_local");
                } else {
                    conn.put("nodeHostId", node);
                    conn.put("transport", "imsg_node");
                }
            }
            if patch.at("policy").is_object() {
                let current = policy_of(conn.at("policy"));
                conn.put("policy", normalize_policy(patch.at("policy"), &current));
            }
            for (key, reference) in &fresh {
                if let Some(previous) = conn.at("vaultRefs").text(key).filter(|previous| !previous.is_empty()) {
                    old.push(previous.to_owned());
                }
                conn.object_mut("vaultRefs").put(key, reference.clone());
            }
            if let Some(on) = patch.flag("enabled") {
                conn.put("enabled", on);
            }
            conn.put("updatedAt", now);
        });
        self.forget(ws, &old);

        if has_secrets || patch.has("enabled") || patch.has("nodeHostId") {
            self.stop_connection(&id).await;
            let current = self.by_id(&ws.read(), &id).unwrap_or(conn);
            if current.yes("enabled") && !current.yes("paused") {
                let _ = self.start_connection(ws, &id).await;
            } else {
                self.set_status(&id, Some(if current.yes("enabled") { "paused" } else { "disabled" }), Some(""), None);
            }
        }
        let current = self.by_id(&ws.read(), &id).ok_or_else(|| Error::new(format!("Unknown channel \"{}\".", js::string(reference))))?;
        Ok(public_connection(&current, self.status_of(&id).as_ref()))
    }

    /// Removes a connection, stops its adapter and deletes its credentials from the vault.
    pub async fn remove(&self, ws: &Arc<Workspace>, reference: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        self.stop_connection(&id).await;
        for (_, reference) in conn.object("vaultRefs").into_iter().flatten() {
            if json::truthy(reference) {
                ws.vault().remove(vault_id(&js::string(reference)));
            }
        }
        self.statuses.lock().remove(&id);
        self.refused.lock().remove(&id);
        {
            let mut state = ws.write();
            records(&mut state).retain(|candidate| candidate.text("id") != Some(id.as_str()));
            self.forget_asked(&mut state, &id);
            self.refresh(&state);
        }
        {
            let mut rates = self.rates.lock();
            rates.connection.remove(&id);
            rates.sender.retain(|key, _| !key.starts_with(&format!("{id}:")));
        }
        ws.mark("channels");
        Ok(json!({"removed": true, "id": id}))
    }

    /// Binds a connection to another bot (a local one, or one on another computer for iMessage).
    pub async fn bind(&self, ws: &Arc<Workspace>, reference: &Value, bot: &Value, options: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        let empty = json!({});
        let (host, bot_name, host_name) = match options {
            Value::String(host) => (Value::String(host.clone()), Value::Null, Value::Null),
            Value::Object(_) => (options.at("botHostId").clone(), options.at("botName").clone(), options.at("botHostName").clone()),
            _ => (empty.at("botHostId").clone(), Value::Null, Value::Null),
        };
        let binding = self.resolve_binding(ws, &js::string(conn.at("kind")), bot, &host, (&bot_name, &host_name), false).await?;
        let now = now_ms();
        self.change(ws, &id, |conn| {
            conn.put("botId", binding.bot_id.clone());
            apply_host(conn, &binding);
            conn.put("updatedAt", now);
        });
        let current = self.by_id(&ws.read(), &id).unwrap_or(conn);
        Ok(public_connection(&current, self.status_of(&id).as_ref()))
    }

    /// Changes the policy of a connection: what the patch names replaces what was there.
    pub fn set_policy(&self, ws: &Arc<Workspace>, reference: &Value, patch: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        let current = policy_of(conn.at("policy"));
        let mut merged = current.as_object().cloned().unwrap_or_default();
        if let Some(patch) = patch.as_object() {
            merged.extend(patch.clone());
        }
        for key in ["groups", "limits"] {
            if let Some(over) = patch.at(key).as_object().filter(|_| json::truthy(patch.at(key))) {
                let mut joined = current.at(key).as_object().cloned().unwrap_or_default();
                joined.extend(over.clone());
                merged.insert(key.to_owned(), Value::Object(joined));
            } else {
                merged.insert(key.to_owned(), current.at(key).clone());
            }
        }
        let policy = normalize_policy(&Value::Object(merged), &current);
        let now = now_ms();
        self.change(ws, &id, |conn| {
            conn.put("policy", policy);
            conn.put("updatedAt", now);
        });
        let current = self.by_id(&ws.read(), &id).unwrap_or(conn);
        Ok(public_connection(&current, self.status_of(&id).as_ref()))
    }

    /// Pauses a connection: nothing comes in or goes out.
    pub async fn pause(&self, ws: &Arc<Workspace>, reference: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        let now = now_ms();
        self.change(ws, &id, |conn| {
            conn.put("paused", true);
            conn.put("updatedAt", now);
        });
        self.stop_connection(&id).await;
        self.set_status(&id, Some("paused"), Some("Paused by owner"), None);
        let current = self.by_id(&ws.read(), &id).unwrap_or(conn);
        Ok(public_connection(&current, self.status_of(&id).as_ref()))
    }

    /// Starts a paused connection again.
    pub async fn resume(&self, ws: &Arc<Workspace>, reference: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let id = js::string(conn.at("id"));
        let now = now_ms();
        self.change(ws, &id, |conn| {
            conn.put("paused", false);
            conn.put("enabled", true);
            conn.put("updatedAt", now);
        });
        let _ = self.start_connection(ws, &id).await;
        let current = self.by_id(&ws.read(), &id).unwrap_or(conn);
        Ok(public_connection(&current, self.status_of(&id).as_ref()))
    }

    // ── pairing ─────────────────────────────────────────────────────────────────────────────────

    /// The pairing requests that wait, on every connection or one.
    pub fn pair_list(&self, ws: &Arc<Workspace>, reference: &Value) -> Vec<Value> {
        let now = now_ms();
        let mut state = ws.write();
        let ids: Vec<String> = if json::truthy(reference) {
            self.find(&state, reference).map(|conn| js::string(conn.at("id"))).into_iter().collect()
        } else {
            self.connections(&state).iter().map(|conn| js::string(conn.at("id"))).collect()
        };
        let mut out = Vec::new();
        for conn in records(&mut state).iter_mut().filter(|conn| ids.iter().any(|id| conn.text("id") == Some(id.as_str()))) {
            let live: Vec<Value> = conn
                .list("pendingPairings")
                .iter()
                .filter(|pairing| !json::truthy(pairing.at("expiresAt")) || js::to_number(pairing.at("expiresAt")) > now as f64)
                .cloned()
                .collect();
            for pairing in &live {
                let mut row = Map::new();
                row.put("connectionId", conn.at("id").clone());
                row.put("connectionLabel", conn.at("label").clone());
                row.put("kind", conn.at("kind").clone());
                row.put("code", pairing.at("code").clone());
                row.put("senderId", pairing.at("senderId").clone());
                row.put("display", if json::truthy(pairing.at("display")) { pairing.at("display").clone() } else { pairing.at("senderId").clone() });
                for key in ["conversationId", "createdAt", "expiresAt"] {
                    if let Some(value) = pairing.get(key) {
                        row.put(key, value.clone());
                    }
                }
                out.push(Value::Object(row));
            }
            conn.put("pendingPairings", Value::Array(live));
        }
        out
    }

    /// Approves a one-time code: that sender is allowed from now on.
    pub async fn pair_approve(&self, ws: &Arc<Workspace>, code: &Value, reference: &Value) -> Result<Value> {
        let clean = clean_text(&crate::types::text_or_empty(code), 32).to_uppercase();
        if clean.is_empty() {
            return Err(Error::new("Pairing code is required."));
        }
        let now = now_ms();
        let found = {
            let mut state = ws.write();
            let ids: Vec<String> = if json::truthy(reference) {
                self.find(&state, reference).map(|conn| js::string(conn.at("id"))).into_iter().collect()
            } else {
                self.connections(&state).iter().map(|conn| js::string(conn.at("id"))).collect()
            };
            let mut found = None;
            for conn in records(&mut state).iter_mut().filter(|conn| ids.iter().any(|id| conn.text("id") == Some(id.as_str()))) {
                let mut pending: Vec<Value> = conn
                    .list("pendingPairings")
                    .iter()
                    .filter(|pairing| !json::truthy(pairing.at("expiresAt")) || js::to_number(pairing.at("expiresAt")) > now as f64)
                    .cloned()
                    .collect();
                let Some(at) = pending.iter().position(|pairing| js::string(pairing.at("code")).to_uppercase() == clean) else {
                    conn.put("pendingPairings", Value::Array(pending));
                    continue;
                };
                let approved = pending.remove(at);
                conn.put("pendingPairings", Value::Array(pending));
                let mut policy = policy_of(conn.at("policy"));
                let sender = approved.at("senderId").clone();
                if !policy.list("allowlist").iter().any(|entry| entry.at("senderId") == &sender) {
                    let mut entry = Map::new();
                    entry.put("senderId", sender.clone());
                    entry.put("display", if json::truthy(approved.at("display")) { approved.at("display").clone() } else { sender.clone() });
                    entry.put("addedAt", now);
                    entry.put("source", "pairing");
                    if json::truthy(approved.at("conversationId")) {
                        entry.put("conversationId", approved.at("conversationId").clone());
                    }
                    policy.list_mut("allowlist").push(Value::Object(entry));
                }
                conn.put("policy", policy);
                conn.put("updatedAt", now);
                found = Some((conn.clone(), approved));
                break;
            }
            self.refresh(&state);
            found
        };
        let Some((conn, approved)) = found else { return Err(Error::new(format!("No pending pairing request matches code \"{clean}\"."))) };
        let (id, kind) = (js::string(conn.at("id")), js::string(conn.at("kind")));
        let (sender, conversation) = (js::string(approved.at("senderId")), crate::types::text_or_empty(approved.at("conversationId")));
        self.audit.record(Record {
            connection_id: &id,
            kind: &kind,
            sender_id: &sender,
            conversation_id: &conversation,
            decision: "pairing_approved",
            ..Record::default()
        });
        // The sender is told that the pairing worked (best effort).
        let live = self.live(&id);
        if let (Some(adapter), true) = (live, json::truthy(approved.at("conversationId"))) {
            let _ = adapter
                .send(&crate::adapter::Outgoing {
                    conversation_id: conversation,
                    thread_id: None,
                    text: "You're paired! Send a message whenever you're ready.".into(),
                })
                .await;
        }
        Ok(json!({
            "approved": true,
            "connectionId": id,
            "senderId": approved.at("senderId"),
            "display": if json::truthy(approved.at("display")) { approved.at("display").clone() } else { approved.at("senderId").clone() },
        }))
    }

    /// Turns a pairing request down.
    pub fn pair_deny(&self, ws: &Arc<Workspace>, code: &Value, reference: &Value) -> Result<Value> {
        let clean = clean_text(&crate::types::text_or_empty(code), 32).to_uppercase();
        if clean.is_empty() {
            return Err(Error::new("Pairing code is required."));
        }
        let now = now_ms();
        let found = {
            let mut state = ws.write();
            let ids: Vec<String> = if json::truthy(reference) {
                self.find(&state, reference).map(|conn| js::string(conn.at("id"))).into_iter().collect()
            } else {
                self.connections(&state).iter().map(|conn| js::string(conn.at("id"))).collect()
            };
            let mut found = None;
            for conn in records(&mut state).iter_mut().filter(|conn| ids.iter().any(|id| conn.text("id") == Some(id.as_str()))) {
                let list = conn.list_mut("pendingPairings");
                if let Some(at) = list.iter().position(|pairing| js::string(pairing.at("code")).to_uppercase() == clean) {
                    let denied = list.remove(at);
                    conn.put("updatedAt", now);
                    found = Some((js::string(conn.at("id")), js::string(conn.at("kind")), denied));
                    break;
                }
            }
            found
        };
        let Some((id, kind, denied)) = found else { return Err(Error::new(format!("No pending pairing request matches code \"{clean}\"."))) };
        self.audit.record(Record {
            connection_id: &id,
            kind: &kind,
            sender_id: &js::string(denied.at("senderId")),
            conversation_id: &crate::types::text_or_empty(denied.at("conversationId")),
            decision: "pairing_denied",
            ..Record::default()
        });
        Ok(json!({"denied": true, "connectionId": id, "senderId": denied.at("senderId")}))
    }

    // ── testing and logs ────────────────────────────────────────────────────────────────────────

    /// Tests a connection's credentials and reach without sending anything to anyone.
    pub async fn test(&self, ws: &Arc<Workspace>, reference: &Value) -> Result<Value> {
        let conn = self.must_find(ws, reference)?;
        let kind = js::string(conn.at("kind"));
        let Some(factory) = self.factories.read().get(&kind).cloned() else {
            return Ok(json!({"ok": false, "state": "disconnected", "detail": format!("No adapter registered for {kind}.")}));
        };
        let secrets = self.resolve_secrets(ws, &conn);
        let adapter = factory(&conn, self.ports.node.clone());
        let said = |text: &str| self.scrub_text(text);
        match adapter.test(&conn, &secrets, self.ports.node.as_ref()).await {
            Ok(result) => {
                let mut ok = result.ok;
                let mut state = result.state.filter(|state| !state.is_empty()).unwrap_or_else(|| if ok { "connected" } else { "auth_error" }.to_owned());
                let mut detail = said(&result.detail);
                if ok
                    && json::truthy(conn.at("botHostId"))
                    && let Some(remote) = &self.ports.remote
                {
                    let check = remote.check_bot(&js::string(conn.at("botHostId")), &js::string(conn.at("botId"))).await;
                    if check.yes("ok") {
                        let label = |key: &str, own: &str| {
                            if json::truthy(check.at(key)) {
                                js::string(check.at(key))
                            } else if json::truthy(conn.at(own)) {
                                js::string(conn.at(own))
                            } else {
                                String::new()
                            }
                        };
                        let target = format!(
                            "{} on {}",
                            Some(label("botName", "botName")).filter(|name| !name.is_empty()).unwrap_or_else(|| js::string(conn.at("botId"))),
                            Some(label("hostName", "botHostName")).filter(|name| !name.is_empty()).unwrap_or_else(|| js::string(conn.at("botHostId")))
                        );
                        detail = if detail.is_empty() { format!("Agent ready: {target}") } else { format!("{detail} · Agent: {target}") };
                    } else {
                        ok = false;
                        state = "disconnected".to_owned();
                        detail = said(&if json::truthy(check.at("detail")) {
                            js::string(check.at("detail"))
                        } else {
                            "Assigned remote agent is unreachable.".to_owned()
                        });
                    }
                }
                Ok(json!({"ok": ok, "state": state, "detail": detail}))
            }
            Err(error) => Ok(
                json!({"ok": false, "state": "auth_error", "detail": said(if error.message().is_empty() { "Connection test failed." } else { error.message() })}),
            ),
        }
    }

    /// The audit log: what was decided, never what was said.
    pub fn logs(&self, ws: &Arc<Workspace>, reference: &Value, options: &Value) -> Result<Value> {
        let conn = if json::truthy(reference) { Some(self.must_find(ws, reference)?) } else { None };
        let limit = if options.has("limit") { options.at("limit").clone() } else { json!(100) };
        Ok(Value::Array(self.audit.list(conn.as_ref().and_then(|conn| conn.text("id")), &limit)))
    }

    // ── starting and stopping ───────────────────────────────────────────────────────────────────

    /// The adapter that is running for a connection.
    pub(crate) fn live(&self, id: &str) -> Option<Arc<dyn Adapter>> {
        self.running.lock().get(id).map(|live| live.adapter.clone())
    }

    /// Starts every connection that is on and not paused.
    pub async fn start_all(&self, ws: &Arc<Workspace>) {
        let conns = self.connections(&ws.read());
        for conn in conns {
            let id = js::string(conn.at("id"));
            if conn.yes("enabled") && !conn.yes("paused") {
                let _ = self.start_connection(ws, &id).await;
            } else {
                self.set_status(&id, Some(if conn.yes("enabled") { "paused" } else { "disabled" }), Some(""), None);
            }
        }
    }

    /// Stops what is running, its timers and its waiting turns.
    pub async fn stop_all(&self, ws: &Arc<Workspace>) {
        if let Some(listening) = self.listening.lock().take() {
            ws.events.off(listening);
        }
        // What this computer asked others for is not cancelled: they go on, and hand the replies over when it is back.
        self.remote.lock().outbound.clear();
        let stop: Vec<String> = {
            let mut remote = self.remote.lock();
            let keys: Vec<String> = remote
                .rows
                .iter_mut()
                .filter(|(_, row)| matches!(row.status.as_str(), "pending" | "working"))
                .map(|(_, row)| {
                    row.status = "cancelled".to_owned();
                    row.chat_id.clone()
                })
                .collect();
            remote.queue.clear();
            keys
        };
        for chat in stop {
            let _ = ws.engine().stop(ws, &chat, Map::new()).await;
        }
        let ids: Vec<String> = self.running.lock().keys().cloned().collect();
        for id in ids {
            self.stop_connection(&id).await;
        }
    }

    /// Starts one connection's adapter, after stopping the one that ran.
    pub async fn start_connection(&self, ws: &Arc<Workspace>, id: &str) -> Result<()> {
        let Some(conn) = self.by_id(&ws.read(), id) else { return Ok(()) };
        self.stop_connection(id).await;
        if !conn.yes("enabled") {
            self.set_status(id, Some("disabled"), Some(""), None);
            return Ok(());
        }
        if conn.yes("paused") {
            self.set_status(id, Some("paused"), Some(""), None);
            return Ok(());
        }
        let kind = js::string(conn.at("kind"));
        let Some(factory) = self.factories.read().get(&kind).cloned() else {
            self.set_status(id, Some("disconnected"), Some(&format!("No adapter registered for {kind}.")), None);
            return Ok(());
        };
        let cancel = CancellationToken::new();
        let adapter = factory(&conn, self.ports.node.clone());
        // Each start has a number of its own. What an older start reports late (a status, a message,
        // an error) is dropped, and it never takes a newer adapter out of the list.
        let generation = self.next_number();
        let replaced = self.running.lock().insert(id.to_owned(), Running { adapter: adapter.clone(), cancel: cancel.clone(), generation });
        if let Some(older) = replaced {
            older.cancel.cancel();
            older.adapter.stop().await;
        }
        let (on_status, on_message) = (self.me.clone(), self.me.clone());
        let (status_id, message_id) = (id.to_owned(), id.to_owned());
        let ctx = StartContext {
            connection: conn.clone(),
            secrets: self.resolve_secrets(ws, &conn),
            cancel: cancel.clone(),
            on_status: Arc::new(move |status: Status| {
                if let Some(manager) = on_status.upgrade().filter(|manager| manager.is_current(&status_id, generation)) {
                    if matches!(status.state.as_str(), "reconnecting" | "disconnected" | "auth_error" | "waiting_permission") {
                        for typing in manager.typing.lock().values().filter(|typing| typing.connection_id == status_id) {
                            typing.cancel.cancel();
                        }
                    }
                    manager.set_status(&status_id, Some(&status.state), Some(&status.detail), None);
                }
            }),
            on_message: Arc::new(move |event| {
                let (manager, id) = (on_message.upgrade().filter(|manager| manager.is_current(&message_id, generation)), message_id.clone());
                Box::pin(async move {
                    if let Some(manager) = manager
                        && let Err(error) = manager.handle_inbound(&id, event).await
                    {
                        tracing::warn!(connection = %id, "an inbound message could not be handled: {}", error.message());
                    }
                }) as BoxFuture<()>
            }),
            node: self.ports.node.clone(),
        };
        match adapter.start(ctx).await {
            Ok(()) => {
                // Stopped, paused or restarted while it started: this one has no place any more.
                if !self.is_current(id, generation) {
                    cancel.cancel();
                    adapter.stop().await;
                }
                Ok(())
            }
            Err(error) => {
                let was_current = self.take_if_current(id, generation);
                cancel.cancel();
                adapter.stop().await;
                if was_current {
                    let message = error.message().to_lowercase();
                    let auth =
                        is_auth_error(&error) || ["auth", "token", "unauthorized", "401", "403", "disallowed intent"].iter().any(|word| message.contains(word));
                    let detail = self.scrub_text(if error.message().is_empty() { "Failed to start channel." } else { error.message() });
                    self.set_status(id, Some(if auth { "auth_error" } else { "disconnected" }), Some(&detail), None);
                }
                Err(error)
            }
        }
    }

    /// Whether this start is still the one that is live for the connection.
    pub(crate) fn is_current(&self, id: &str, generation: u64) -> bool {
        self.running.lock().get(id).is_some_and(|live| live.generation == generation)
    }

    /// Takes a start out of the list, but only when it is still the newest one.
    fn take_if_current(&self, id: &str, generation: u64) -> bool {
        let mut running = self.running.lock();
        if running.get(id).is_some_and(|live| live.generation == generation) {
            running.remove(id);
            return true;
        }
        false
    }

    /// Stops one connection's adapter.
    pub async fn stop_connection(&self, id: &str) {
        let given_up = self.remote.lock().outbound.remove(id);
        for (_, cancel, turn) in given_up.into_iter().flatten() {
            cancel.cancel();
            self.give_up_asked(&turn);
        }
        let Some(live) = self.running.lock().remove(id) else { return };
        live.cancel.cancel();
        let stops: Vec<_> =
            self.typing.lock().extract_if(|_, typing| typing.connection_id == id && typing.cancel.is_cancelled()).map(|(_, typing)| typing.task).collect();
        for stop in stops {
            let _ = stop.await;
        }
        live.adapter.stop().await;
    }

    // ── webhooks ────────────────────────────────────────────────────────────────────────────────

    /// A request on `webhooks/<routeId>`. `{ handled: false }` when no connection that is on has that route.
    ///
    /// Every connection's route id is compared in the same time whether or not it matches. A connection
    /// with a webhook credential takes a post only from the service that has it (`webhook`).
    pub async fn handle_webhook(&self, ws: &Arc<Workspace>, route: &str, request: &Value) -> Result<Value> {
        let conns = self.connections(&ws.read());
        let mut found: Option<Value> = None;
        for conn in conns {
            let same = same_bytes(conn.text("webhookRouteId").unwrap_or_default().as_bytes(), route.as_bytes());
            if same && !route.is_empty() && conn.yes("enabled") && !conn.yes("paused") && found.is_none() {
                found = Some(conn);
            }
        }
        let Some(conn) = found else { return Ok(json!({"handled": false})) };
        let id = js::string(conn.at("id"));
        let kind = conn.text("kind").unwrap_or_default();
        let hook = crate::adapter::WebhookRequest {
            method: js::string(request.at("method")),
            headers: request.at("headers").clone(),
            raw_body: request.text("rawBody").unwrap_or_default().to_owned(),
        };
        // Whose post it is, before anything of it is read or answered.
        let checked = match webhook::secret_key(kind).filter(|key| conn.at("vaultRefs").truthy(key)) {
            Some(key) => {
                if !webhook::sent_by_service(kind, &self.resolve_secrets(ws, &conn).get(key), &hook, now_ms()) {
                    self.log_refused(&id, kind);
                    return Ok(json!({"handled": true, "status": 401, "body": {"error": "unauthorized"}}));
                }
                true
            }
            None => false,
        };
        let adapter = match self.live(&id) {
            Some(adapter) => adapter,
            None => {
                let Some(factory) = self.factories.read().get(kind).cloned() else { return Ok(json!({"handled": false})) };
                factory(&conn, self.ports.node.clone())
            }
        };
        let Some(outcome) = adapter.handle_webhook(&hook).await else { return Ok(json!({"handled": false})) };
        for event in outcome.events {
            let _ = if checked { self.handle_inbound(&id, event).await } else { self.handle_posted(&id, event).await };
        }
        Ok(json!({"handled": true, "status": outcome.status, "body": outcome.body}))
    }

    /// One line a minute for a connection, however many posts are refused.
    fn log_refused(&self, id: &str, kind: &str) {
        let now = now_ms();
        {
            let mut refused = self.refused.lock();
            if refused.get(id).is_some_and(|at| (0..60_000).contains(&(now - at))) {
                return;
            }
            refused.insert(id.to_owned(), now);
        }
        self.audit.record(Record { connection_id: id, kind, decision: "denied", reason: "bad_signature", ..Record::default() });
    }

    /// The count of the next chain or typing id.
    pub(crate) fn next_number(&self) -> u64 {
        self.counter.fetch_add(1, Ordering::Relaxed)
    }

    /// Starts listening for finished turns. The host calls it once, when it starts.
    pub(crate) fn listen(&self, listening: Listening) {
        *self.listening.lock() = Some(listening);
    }
}

/// Which local bot and which remote agent a connection is bound to.
#[derive(Default)]
struct Binding {
    bot_id: String,
    host_id: String,
    bot_name: String,
    host_name: String,
}

/// Sets or clears the remote host fields of a connection.
fn apply_host(conn: &mut Value, binding: &Binding) {
    if binding.host_id.is_empty() {
        for key in ["botHostId", "botName", "botHostName"] {
            conn.drop_field(key);
        }
        return;
    }
    conn.put("botHostId", binding.host_id.clone());
    for (key, value) in [("botName", &binding.bot_name), ("botHostName", &binding.host_name)] {
        if value.is_empty() {
            conn.drop_field(key);
        } else {
            conn.put(key, value.clone());
        }
    }
}

/// Whether the lines a bot writes before a tool call reach the person, which it can't see itself.
fn interim_note(conn: &Value) -> String {
    if crate::types::interim_sends_live(conn) {
        let message = if conn.text("kind") == Some("imessage") { "iMessage" } else { "message" };
        format!(
            "\n- Each line you write before a tool call is sent to the person as its own {message} right away. Keep those short, and don't repeat them in your final reply."
        )
    } else {
        "\n- Only your final reply is sent to the person; lines before tool calls stay in Botkins. Put everything they need in it.".to_owned()
    }
}

fn clean_string_of(value: &Value, max: usize) -> String {
    crate::types::clean_string(value, max)
}

/// Whether two byte strings are equal, in the same time whatever they hold.
pub(crate) fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    let mut difference = a.len() ^ b.len();
    for at in 0..a.len().max(b.len()) {
        difference |= usize::from(a.get(at).copied().unwrap_or(0) ^ b.get(at).copied().unwrap_or(1));
    }
    difference == 0
}

impl Feature for ChannelManager {
    fn migrate(&self, state: &mut State) {
        self.refresh(state);
        // Before any computer can ask after them.
        self.restore_owed(state);
    }

    fn start(&self, ws: &Arc<Workspace>) {
        self.refresh(&ws.read());
        let Some(manager) = self.me() else { return };
        let listener = manager.clone();
        let listening = ws.events.on(move |ws, event| {
            if let bk_core::Event::Turn { chat, run } = event
                && let Ok(runtime) = tokio::runtime::Handle::try_current()
            {
                let (manager, ws, chat, run) = (listener.clone(), ws.clone(), chat.clone(), run.clone());
                runtime.spawn(async move {
                    manager.handle_turn_finished(&ws, &chat, &run).await;
                    manager.notify_routine_finished(&ws, &chat, &run).await;
                });
            }
        });
        self.listen(listening);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(manager.clone().hand_over(Arc::downgrade(ws), ws.closing().clone()));
            let ws = ws.clone();
            runtime.spawn(async move { manager.start_all(&ws).await });
        }
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        self.forget_late_replies(state, chats);
        for chat in chats {
            self.stop_typing(chat, None);
            self.pending.lock().remove(chat);
            self.remote.lock().queue.remove(chat);
            self.chains.lock().remove(chat);
        }
        self.sent_interims.lock().retain(|(chat, _, _)| !chats.contains(chat));
    }

    fn secrets(&self) -> Vec<String> {
        self.all_secret_values()
    }

    fn stop(&self, ws: &Arc<Workspace>) -> BoxFuture<()> {
        let (manager, ws) = (self.me(), ws.clone());
        Box::pin(async move {
            if let Some(manager) = manager {
                manager.stop_all(&ws).await;
            }
        })
    }
}

impl Channels for ChannelManager {
    fn tool_profile(&self, chat: &Chat) -> &'static str {
        self.profile_of(chat)
    }

    fn owner_mark(&self, chat: &Chat) -> Option<String> {
        self.owner_mark_of(chat)
    }

    fn permission(&self, chat: &Chat, request: &Value) -> Option<Value> {
        if !json::truthy(chat.extra.at("channel")) {
            return None;
        }
        evaluate_channel_permission(request, self.profile_of(chat))
    }

    fn scrub(&self, text: &str) -> String {
        self.scrub_text(text)
    }

    fn interim(&self, ws: &Arc<Workspace>, turn: &Arc<bk_core::Turn>) {
        self.handle_interim(ws, turn);
    }
}
