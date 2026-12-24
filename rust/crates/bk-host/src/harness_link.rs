//! The workspace's side of the harness process.
//!
//! The harness connects to the hub, and may end and start again at any time. A call waits a while
//! for one to be there; what a turn had under way when the connection broke fails, and the turn
//! decides what to do about it. What every session needs (settings, keys, the texts that must never
//! come out) is told as soon as a harness connects, before its first call, and again when it
//! changes.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Json, Map, Value, json};
use bk_care::disk::DiskHealth;
use bk_core::{BoxFuture, Following, Notices, Workspace};
use bk_engine::{Answering, Harness, TurnEngine};
use bk_integration::harness::BillingUpdate;
use bk_ipc::{Handler, Incoming, Peer, RpcError, reply};
use bk_plans::{Plans, provider::Provider, providers::copilot::Copilot};
use bk_proto::session::{Settings, ask, call, tell};
use bk_secure::scrub::Scrubbing;
use parking_lot::Mutex;
use serde_json::value::RawValue;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// How long a call waits for a harness that is starting.
const PATIENCE: Duration = Duration::from_secs(60);

/// How long the first calls wait until the harness says that it has what it was told.
const TOLD: Duration = Duration::from_secs(2);

/// What lists the models of the plans for the workspace: given the options of `models`
/// (`refresh`, `computerUse`, `provider`).
pub type Catalog = Arc<dyn Fn(Value) -> BoxFuture<Result<Value, RpcError>> + Send + Sync>;

/// The harness, whichever process it is now.
pub struct HarnessLink {
    /// With the number of its connection.
    peer: watch::Sender<Option<(u64, Peer)>>,
    /// The catalog of the workspace's own plans, which `models` answers with.
    catalog: OnceLock<Catalog>,
    /// The keys the harness made for its run, which the workspace hides too.
    secrets: Mutex<Vec<String>>,
}

impl HarnessLink {
    /// The keys of the harness's run, as it last told them.
    pub fn run_secrets(&self) -> Vec<String> {
        self.secrets.lock().clone()
    }
}

impl Default for HarnessLink {
    fn default() -> Self {
        Self { peer: watch::channel(None).0, catalog: OnceLock::new(), secrets: Mutex::default() }
    }
}

fn open(held: &Option<(u64, Peer)>) -> Option<&Peer> {
    held.as_ref().map(|(_, peer)| peer).filter(|peer| !peer.is_closed())
}

impl HarnessLink {
    pub fn is_connected(&self) -> bool {
        open(&self.peer.borrow()).is_some()
    }

    /// The models are listed here, by the plans as the workspace knows them, as `models` of the
    /// JavaScript host does. The harness is still asked, so that it knows what it was listed.
    pub fn set_catalog(&self, catalog: Catalog) {
        let _ = self.catalog.set(catalog);
    }

    /// A harness is ready for calls. One that was replaced meanwhile doesn't come back.
    fn take(&self, number: u64, peer: Peer) {
        self.peer.send_if_modified(|held| {
            let newest = held.as_ref().is_none_or(|(held, _)| *held < number);
            if newest {
                *held = Some((number, peer));
            }
            newest
        });
    }

    fn let_go(&self, number: u64) {
        self.peer.send_if_modified(|held| {
            let own = held.as_ref().is_some_and(|(held, _)| *held == number);
            if own {
                *held = None;
            }
            own
        });
    }
}

impl Harness for HarnessLink {
    fn call(&self, method: &'static str, params: Value, cancel: CancellationToken) -> BoxFuture<Result<Value, RpcError>> {
        let now = open(&self.peer.borrow()).cloned();
        let mut later = self.peer.subscribe();
        if method == call::MODELS
            && let Some(catalog) = self.catalog.get().cloned()
        {
            if let Some(peer) = now {
                let (params, cancel) = (params.clone(), cancel.clone());
                tokio::spawn(async move {
                    let _ = peer.request_cancellable::<_, Value>(method, &params, &cancel).await;
                });
            }
            return catalog(params);
        }
        Box::pin(async move {
            let peer = match now {
                Some(peer) => peer,
                None => {
                    let there = later.wait_for(|held| open(held).is_some());
                    let there = tokio::select! {
                        there = tokio::time::timeout(PATIENCE, there) => there,
                        () = cancel.cancelled() => return Err(RpcError::cancelled()),
                    };
                    match there {
                        Ok(Ok(held)) => open(&held).cloned().ok_or_else(RpcError::disconnected)?,
                        _ => return Err(RpcError::disconnected()),
                    }
                }
            };
            peer.request_cancellable(method, &params, &cancel).await
        })
    }
}

/// Everything a harness that connects is served with.
pub struct Serves {
    pub ws: Weak<Workspace>,
    pub plans: Arc<Plans>,
    pub scrubbing: Arc<Scrubbing>,
    pub link: Arc<HarnessLink>,
}

impl Serves {
    /// Takes a harness that said hello, for as long as it stays connected.
    pub async fn serve(self, peer: Peer, number: u64) {
        let Some(ws) = self.ws.upgrade() else { return };
        let notices = ws.notices.clone();
        let mut following = notices.follow();
        let mut keys = self.plans.changes();
        drop(ws);
        let mut sent = Sent::default();
        // It is told before its first call. That is a moment; should it ever take longer, the bots don't wait for it.
        let mut knows = matches!(tokio::time::timeout(TOLD, self.tell_what_changed(&peer, &mut sent)).await, Ok(Ok(())));
        if !knows && !peer.is_closed() {
            tracing::warn!("the harness has not said yet that it knows what to hide: it is told again while it works");
        }
        self.link.take(number, peer.clone());
        tracing::info!("the harness is here");
        while !peer.is_closed() {
            if !knows && self.tell_what_changed(&peer, &mut sent).await.is_err() {
                break;
            }
            knows = tokio::select! {
                () = peer.closed() => break,
                changed = relevant(&notices, &mut following) => if changed { false } else { break },
                Ok(()) = keys.changed() => false,
            };
        }
        self.link.let_go(number);
        notices.unfollow(&following);
    }

    /// Tells the harness the settings, the keys and the secrets that differ from what it has, and
    /// which plans were signed in or out since. The harness says of each that it has it.
    async fn tell_what_changed(&self, peer: &Peer, sent: &mut Sent) -> Result<(), RpcError> {
        let Some(ws) = self.ws.upgrade() else { return Ok(()) };
        let settings = settings(&ws);
        // The texts are read again only when a store of them changed.
        let secrets = self.scrubbing.active_secrets().iter().map(|secret| secret.expose().to_owned()).collect::<Vec<_>>();
        let keys = self.plans.keys();
        let changed = self.plans.times_changed();
        drop(ws);
        // First, so that nothing that comes out of a session could still hold one.
        if sent.secrets.as_ref() != Some(&secrets) {
            told(peer, call::SECRETS, &json!({"texts": secrets})).await?;
            sent.secrets = Some(secrets);
        }
        if sent.settings.as_ref() != Some(&settings) {
            told(peer, call::SETTINGS, &settings).await?;
            sent.settings = Some(settings);
        }
        if sent.keys.as_ref() != Some(&keys) {
            told(peer, call::KEYS, &json!({"keys": keys})).await?;
            sent.keys = Some(keys);
        }
        // A harness that is new here holds nothing of their models yet.
        if let Some(before) = &sent.changed {
            let again: Vec<&String> = changed.iter().filter(|(id, times)| before.get(*id) != Some(*times)).map(|(id, _)| id).collect();
            if !again.is_empty() {
                peer.event(call::PLANS_CHANGED, &json!({"providers": again})).await?;
            }
        }
        sent.changed = Some(changed);
        Ok(())
    }
}

/// Tells the harness something, and waits until it says that it has it.
async fn told(peer: &Peer, method: &'static str, params: &impl serde::Serialize) -> Result<(), RpcError> {
    peer.request::<_, Value>(method, params).await.map(drop)
}

/// What a harness was told last.
#[derive(Default)]
struct Sent {
    settings: Option<Settings>,
    secrets: Option<Vec<String>>,
    keys: Option<Map>,
    changed: Option<BTreeMap<String, u64>>,
}

/// Waits for a change of what every session needs. False when the workspace closes.
async fn relevant(notices: &Notices, following: &mut Following) -> bool {
    const WHAT: [&str; 5] = ["settings", "credentials", "vault", "otpHandles", "providers"];
    while following.changed().await {
        let marks = notices.take(following);
        if WHAT.iter().any(|name| marks.has(name)) {
            return true;
        }
    }
    false
}

/// The settings that apply to every session.
fn settings(ws: &Workspace) -> Settings {
    let state = ws.read();
    let settings = state.settings();
    let on = |wanted: bool| {
        let named = settings.at("providers").as_object().into_iter().flatten().filter(|(_, provider)| provider.at("enabled").as_bool() == Some(wanted));
        named.map(|(id, _)| id.clone()).collect()
    };
    Settings { disabled: on(false), enabled: on(true), cache_warming: settings.yes("cacheWarming"), plans: Map::new() }
}

/// What the harness asks and tells. Made for each connection, before the harness says hello.
pub struct FromHarness {
    ws: Weak<Workspace>,
    engine: Weak<TurnEngine>,
    disk: Arc<DiskHealth>,
    link: Arc<HarnessLink>,
    /// The host's one Copilot runtime is this process's: the harness asks for what it lends and lists.
    copilot: Copilot,
    calls: Mutex<Calls>,
}

/// The tool call each request that is being answered is, by the request's number.
#[derive(Default)]
struct Calls {
    over: bool,
    held: HashMap<u64, Answering>,
}

impl FromHarness {
    pub fn new(ws: Weak<Workspace>, engine: Weak<TurnEngine>, disk: Arc<DiskHealth>, link: Arc<HarnessLink>, copilot: Copilot) -> Self {
        Self { ws, engine, disk, link, copilot, calls: Mutex::default() }
    }
}

/// What the harness asks of the Copilot runtime. What is lent goes back over the private link and nowhere else.
async fn copilot_asked(copilot: Copilot, method: String, params: Value) -> Result<Box<RawValue>, RpcError> {
    let refused = |error: bk_base::Error| RpcError { message: error.message().to_owned(), code: error.code().map(str::to_owned), data: None };
    if method == ask::COPILOT_LEND {
        let lent = copilot.lend(params.filled("model")).await.map_err(refused)?;
        return reply(&json!({ "url": lent.url, "headers": lent.headers }));
    }
    if params.truthy("refresh") {
        let _ = copilot.refresh_models().await;
    }
    reply(&copilot.models().await.map_err(refused)?)
}

impl Handler for FromHarness {
    fn request(&self, asked: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let (Some(ws), Some(engine)) = (self.ws.upgrade(), self.engine.upgrade()) else { return Box::pin(async { Err(RpcError::disconnected()) }) };
        let params: Result<Value, RpcError> = asked.parse();
        if asked.method == ask::COPILOT_LEND || asked.method == ask::COPILOT_MODELS {
            let copilot = self.copilot.clone();
            return Box::pin(async move { copilot_asked(copilot, asked.method, params?).await });
        }
        if asked.method == ask::TOOL
            && let Ok(params) = &params
            && let Some(id) = params.text("callId")
        {
            let mut calls = self.calls.lock();
            if !calls.over {
                calls.held.insert(asked.id, engine.answering(id));
            }
        }
        Box::pin(async move { reply(&engine.asked(&ws, &asked.method, params?, cancel).await?) })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let (Some(ws), Some(engine)) = (self.ws.upgrade(), self.engine.upgrade()) else { return Box::pin(async {}) };
        let (disk, link) = (self.disk.clone(), self.link.clone());
        Box::pin(async move {
            let Ok(params) = event.parse::<Value>() else {
                tracing::warn!(method = event.method, "the harness said something that can't be read");
                return;
            };
            if event.method == tell::BILLING {
                // It comes before the usage it is about, which is priced by it.
                match serde_json::from_value::<BillingUpdate>(params) {
                    Ok(update) => update.apply(),
                    Err(error) => tracing::warn!("a billing notice can't be read: {error}"),
                }
                return;
            }
            if event.method == tell::SECRETS {
                *link.secrets.lock() = params.list("values").iter().filter_map(Value::as_str).map(str::to_owned).collect();
                return;
            }
            if event.method == tell::DISK {
                disk.note(params.text("folder").unwrap_or_default(), params.text("code").unwrap_or_default(), params.text("from").unwrap_or_default());
                return;
            }
            // Prices are looked up when something is used, and not before.
            if event.method == tell::CACHE_WARM || (event.method == tell::EVENT && params.text("type") == Some("assistant.usage")) {
                bk_integration::prices::demand(&ws);
            }
            engine.heard(&ws, &event.method, params).await;
        })
    }

    fn replied(&self, id: u64) {
        let answering = self.calls.lock().held.remove(&id);
        if let Some(answering) = answering {
            answering.sent();
        }
    }

    fn closed(&self) {
        // Nobody gets these answers: what waited for one stays where it is.
        let held = {
            let mut calls = self.calls.lock();
            calls.over = true;
            std::mem::take(&mut calls.held)
        };
        drop(held);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer() -> Peer {
        let (one, other) = tokio::io::duplex(64);
        let (reader, writer) = tokio::io::split(one);
        std::mem::forget(other);
        Peer::connect(reader, writer, bk_ipc::Mute, bk_ipc::Options::default())
    }

    #[tokio::test]
    async fn a_harness_that_was_replaced_never_comes_back() {
        let link = HarnessLink::default();
        let (old, new) = (peer(), peer());
        link.take(2, new.clone());
        // It was still being told the settings when the next one said hello.
        old.close();
        link.take(1, old);
        assert!(link.is_connected());
        link.let_go(1);
        assert!(link.is_connected());
        link.let_go(2);
        assert!(!link.is_connected());
        new.close();
    }
}
