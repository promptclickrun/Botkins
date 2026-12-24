//! The way through the relay: what a device sends there comes to the same gate.

use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::Value;
use bk_core::BoxFuture;
use bk_linksync::sync::Via;
use bk_relay::{
    feature::{RelayManager, RelaySettings},
    relay::{Call, Follow, Hooks, Options, RelayHost, Reply, Route, Serve, Served},
};
use bk_team::relay_key::RelayKey;
use parking_lot::Mutex;

use crate::{
    edge::Dialer,
    gate::{Gate, Incoming, Pieces},
};

/// The relay as the status shows it.
pub trait RelayStatus: Send + Sync {
    /// Connects, goes elsewhere or lets go, as the settings say now.
    fn apply(&self);
    fn is_connected(&self) -> bool;
    /// "taken" when another computer keeps the room.
    fn problem(&self) -> Option<String>;
    /// Looks at once whether it still works: the computer was asleep.
    fn look_again(&self) {}
    /// How congested it is, from 0 to 1.
    fn pressure(&self) -> f64;
}

/// Pieces of a follow go to the relay link itself.
struct Away(Follow);

impl Pieces for Away {
    fn is_ready(&self) -> bool {
        self.0.ready()
    }

    fn ready(&self) -> BoxFuture<()> {
        // The link says nothing when there is room again.
        const LOOK: Duration = Duration::from_millis(50);
        let follow = self.0.clone();
        Box::pin(async move {
            while !follow.ready() {
                tokio::time::sleep(LOOK).await;
            }
        })
    }

    fn closed(&self) -> BoxFuture<()> {
        let closed = self.0.closed.clone();
        Box::pin(async move { closed.cancelled().await })
    }

    fn pressure(&self) -> f64 {
        self.0.pressure()
    }

    fn send(&self, piece: Vec<u8>) {
        if let Err(error) = self.0.send(piece) {
            tracing::debug!("a piece of news didn't go through the relay: {}", error.message());
        }
    }
}

struct Through(Weak<Gate>);

impl Serve for Through {
    fn serve(&self, call: Call) -> Served {
        let gate = self.0.upgrade();
        Box::pin(async move {
            let gate = gate.ok_or("The host is closing.")?;
            let route = match call.route {
                Route::Hello => "hello",
                Route::Pair => "pair",
                Route::Session => "session",
                Route::Rpc => "rpc",
                Route::Join => "join",
                Route::Profile => "profile",
            };
            let served = gate
                .serve(Incoming {
                    route: route.into(),
                    session: call.session,
                    body: call.body.into(),
                    from: call.from,
                    via: Via::Relay,
                    gone: call.gone,
                    pieces: Some(Arc::new(Away(call.push))),
                })
                .await;
            Ok(Reply { status: served.status, body: served.body, priority: served.priority.map(str::to_owned) })
        })
    }
}

/// What the relay link tells, and who else hears it: GitHub's deliveries come this way too.
struct Hears {
    gate: Weak<Gate>,
    others: Arc<OnceLock<Arc<dyn Hooks>>>,
}

impl Hears {
    fn status(&self) {
        if let Some(gate) = self.gate.upgrade() {
            gate.link.status_changed();
        }
    }
}

impl Hooks for Hears {
    fn changed(&self, connected: bool) {
        self.status();
        if let Some(others) = self.others.get() {
            others.changed(connected);
        }
    }

    fn gone(&self, conn: &str) {
        if let Some(others) = self.others.get() {
            others.gone(conn);
        }
    }

    fn taken(&self) {
        self.status();
        if let Some(others) = self.others.get() {
            others.taken();
        }
    }

    fn github_delivery(&self, frame: &Value) {
        if let Some(others) = self.others.get() {
            others.github_delivery(frame);
        }
    }

    fn github_installations(&self, info: &Value) {
        if let Some(others) = self.others.get() {
            others.github_installations(info);
        }
    }

    fn log(&self, line: &str) {
        tracing::info!("{line}");
    }

    fn has_github_proof(&self) -> bool {
        self.others.get().is_some_and(|others| others.has_github_proof())
    }

    fn github_proof(&self, repos: Vec<String>) -> Option<std::pin::Pin<Box<dyn Future<Output = Option<Value>> + Send>>> {
        self.others.get()?.github_proof(repos)
    }
}

/// The relay as the settings of the Link have it.
struct Settings {
    gate: Weak<Gate>,
    group: String,
    others: Arc<OnceLock<Arc<dyn Hooks>>>,
}

impl RelaySettings for Settings {
    fn enabled(&self) -> bool {
        self.gate.upgrade().is_some_and(|gate| gate.link.relay_settings().is_some())
    }

    fn url(&self) -> String {
        self.gate.upgrade().map(|gate| gate.link.relay_url()).unwrap_or_default()
    }

    fn key(&self) -> RelayKey {
        match self.gate.upgrade() {
            Some(gate) => gate.link.store.relay_key(),
            None => bk_relay::relay::new_relay_key(),
        }
    }

    fn group(&self) -> String {
        self.group.clone()
    }

    fn serve(&self) -> Arc<dyn Serve> {
        Arc::new(Through(self.gate.clone()))
    }

    fn hooks(&self) -> Arc<dyn Hooks> {
        Arc::new(Hears { gate: self.gate.clone(), others: self.others.clone() })
    }
}

/// Keeps the relay link of a gate.
pub struct Relay {
    manager: RelayManager<Settings>,
    others: Arc<OnceLock<Arc<dyn Hooks>>>,
    /// Told of each link that is made: another address or key makes a new one.
    fresh: Mutex<Vec<Fresh>>,
    last: Mutex<Weak<RelayHost>>,
}

type Fresh = Box<dyn Fn(&RelayHost) + Send + Sync>;

impl Relay {
    pub fn new(gate: &Arc<Gate>) -> Arc<Self> {
        let others = Arc::new(OnceLock::new());
        let settings = Settings { gate: Arc::downgrade(gate), group: bk_base::uuid(), others: others.clone() };
        let edge = gate.edge.clone();
        let manager = RelayManager::new(Arc::new(settings), move |url, key| Options { dial: Arc::new(Dialer(edge.clone())), ..Options::new(url, key) });
        Arc::new(Self { manager, others, fresh: Mutex::default(), last: Mutex::default() })
    }

    /// Who else hears what comes through the relay.
    pub fn set_hooks(&self, hooks: Arc<dyn Hooks>) {
        let _ = self.others.set(hooks);
    }

    /// Told of each new link with the relay.
    pub fn on_new(&self, hear: impl Fn(&RelayHost) + Send + Sync + 'static) {
        self.fresh.lock().push(Box::new(hear));
    }

    /// The link itself, when it is on.
    pub fn host(&self) -> Option<Arc<RelayHost>> {
        self.manager.host()
    }

    pub fn stop(&self) {
        self.manager.stop();
    }
}

impl RelayStatus for Relay {
    fn apply(&self) {
        self.manager.apply();
        let Some(host) = self.manager.host() else { return };
        let before = std::mem::replace(&mut *self.last.lock(), Arc::downgrade(&host));
        if !before.upgrade().is_some_and(|before| Arc::ptr_eq(&before, &host)) {
            self.fresh.lock().iter().for_each(|hear| hear(&host));
        }
    }

    fn is_connected(&self) -> bool {
        self.manager.host().is_some_and(|host| host.connected())
    }

    fn problem(&self) -> Option<String> {
        self.manager.host().filter(|host| host.taken()).map(|_| "taken".into())
    }

    fn look_again(&self) {
        if let Some(host) = self.manager.host() {
            host.look_again();
        }
    }

    fn pressure(&self) -> f64 {
        self.manager.host().map_or(0.0, |host| host.pressure_level())
    }
}
