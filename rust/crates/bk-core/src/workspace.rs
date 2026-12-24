//! The workspace: the state and everything the features share.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use bk_base::{Error, Result, Value};
use bk_state::{Reading, Scrub, State, Store, Writing};
use parking_lot::RwLock;
use tokio_util::sync::CancellationToken;

use crate::{
    asks::Asks,
    caller::{Args, Call},
    channel::GuestLink,
    events::{Event, Events},
    features::Features,
    host::Host,
    notices::Notices,
    registry::{BoxFuture, Registry},
    services::Services,
    turns::Active,
    work::Work,
};

pub struct Workspace {
    store: Arc<Store>,
    dir: PathBuf,
    version: String,
    pub host: Arc<dyn Host>,
    pub events: Events,
    pub notices: Arc<Notices>,
    pub services: Services,
    pub active: Active,
    /// What the bots wait for the person to answer.
    pub asks: Arc<Asks>,
    /// How much runs at once.
    pub work: Arc<Work>,
    pub(crate) features: Features,
    team: RwLock<Arc<Value>>,
    guest_links: RwLock<Arc<[GuestLink]>>,
    registry: OnceLock<Registry>,
    around: RwLock<Vec<Arc<dyn AroundCalls>>>,
    scrub: Option<Scrub>,
    closing: CancellationToken,
}

/// What a workspace is opened with.
pub struct Opening {
    /// The data folder.
    pub dir: PathBuf,
    /// The app's version, as the phone and the window are told.
    pub version: String,
    pub host: Arc<dyn Host>,
    /// Takes secrets out of what a tool was given or answered, before it is kept.
    pub scrub: Option<Scrub>,
    pub closing: CancellationToken,
}

/// What a feature does around the calls that others answer.
pub trait AroundCalls: Send + Sync {
    /// Whether it does anything around this one.
    fn wants(&self, method: &str) -> bool;
    /// The call is about to be made, and waits for this.
    fn before(&self, _call: &Call) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// The call was answered.
    fn after(&self, _method: &str, _args: &Args, _answer: &Result<Value>) {}
}

impl Workspace {
    pub fn open(opening: Opening) -> Result<Arc<Self>> {
        let Opening { dir, version, host, scrub, closing } = opening;
        let notices = Arc::new(Notices::default());
        let tell = notices.clone();
        let store = Store::open(&dir, bk_state::Options { scrub: scrub.clone(), changed: Some(Arc::new(move |changes| tell.state(changes))) })?;
        // The questions that outlived their turn wait again. What is kept of them is rewritten from these.
        let asks: Arc<Asks> = Arc::default();
        asks.restore(&store.read());
        Ok(Arc::new(Self {
            store,
            dir,
            version,
            host,
            events: Events::default(),
            notices,
            services: Services::default(),
            active: Active::default(),
            asks,
            work: Arc::default(),
            features: Features::default(),
            team: RwLock::new(Arc::new(bk_team::roles::default_team())),
            guest_links: RwLock::new(Arc::from([])),
            registry: OnceLock::new(),
            around: RwLock::default(),
            scrub,
            closing,
        }))
    }

    /// The state, to read. Never keep it across an `await`, and never ask for it again while you
    /// have it: pass it on.
    #[track_caller]
    pub fn read(&self) -> Reading<'_> {
        self.store.read()
    }

    /// The state as it is now, to look through while everyone else goes on ([`Store::snapshot`]): for who reads files or a
    /// history, or goes through everything. What it finds can be out of date when it acts on it, as after any [`Self::read`].
    #[track_caller]
    pub fn snapshot(&self) -> Arc<State> {
        self.store.snapshot()
    }

    /// The state, to change. It is saved, and shown, when this is dropped.
    #[track_caller]
    pub fn write(&self) -> Writing<'_> {
        self.store.write()
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// A text without the secrets that Botkins knows.
    pub fn scrub(&self, text: &str) -> String {
        self.scrub.as_ref().and_then(|scrub| scrub(text)).unwrap_or_else(|| text.to_owned())
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    /// The team: its people, roles, invites and what each member shares.
    pub fn team(&self) -> Arc<Value> {
        self.team.read().clone()
    }

    /// The guest links that are on: who outside reads which channel.
    pub fn guest_links(&self) -> Arc<[GuestLink]> {
        self.guest_links.read().clone()
    }

    /// Whoever keeps the guest links says that they changed. Who reads a chat changes with it at once.
    pub fn set_guest_links(&self, links: Vec<GuestLink>) {
        *self.guest_links.write() = links.into();
    }

    /// Whoever keeps the team says that it changed.
    pub fn set_team(&self, team: Value) {
        *self.team.write() = Arc::new(team);
        self.mark("team");
    }

    /// Ends when the host stops.
    pub fn closing(&self) -> &CancellationToken {
        &self.closing
    }

    pub fn is_closing(&self) -> bool {
        self.closing.is_cancelled()
    }

    /// Refuses when the host is on its way down.
    pub fn open_for_work(&self) -> Result<()> {
        if self.is_closing() { Err(Error::new("Botkins is closing")) } else { Ok(()) }
    }

    /// Tells the listeners. Never while the state is held.
    pub fn tell(self: &Arc<Self>, event: Event) {
        self.events.tell(self, &event);
    }

    /// Says that something the apps show has changed, when it isn't in the state.
    pub fn mark(&self, name: &str) {
        self.notices.mark(name);
    }

    /// Fixes what the features offer. Once, when the host starts.
    pub fn set_registry(&self, registry: Registry) {
        if self.registry.set(registry).is_err() {
            tracing::error!("the registry was already set");
        }
    }

    pub fn registry(&self) -> &Registry {
        static EMPTY: std::sync::LazyLock<Registry> = std::sync::LazyLock::new(Registry::default);
        self.registry.get().unwrap_or(&EMPTY)
    }

    /// Puts in who does something around the calls that other features answer.
    pub fn around_calls(&self, around: Arc<dyn AroundCalls>) {
        self.around.write().push(around);
    }

    /// Makes a call to a feature.
    pub async fn call(self: &Arc<Self>, call: Call) -> Result<Value> {
        let around: Vec<Arc<dyn AroundCalls>> = self.around.read().iter().filter(|around| around.wants(&call.method)).cloned().collect();
        let made = (!around.is_empty()).then(|| (call.method.clone(), call.args.clone()));
        for around in &around {
            around.before(&call).await;
        }
        let before = self.store.changes();
        let answer = match self.registry().dispatch(call) {
            Some(answer) => answer.await,
            None => Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")),
        };
        if self.store.changes() != before {
            self.store.settle().await;
        }
        if let Some((method, args)) = made {
            around.iter().for_each(|around| around.after(&method, &args, &answer));
        }
        answer
    }

    /// The feature of this type, when it is there.
    pub fn get<T: ?Sized + Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        self.services.get::<T>()
    }

    /// The feature of this type, for a call that can't do without it.
    pub fn need<T: ?Sized + Send + Sync + 'static>(&self) -> Result<Arc<T>> {
        self.get::<T>().ok_or_else(|| Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
}

#[cfg(test)]
mod tests {
    use bk_base::json;
    use bk_state::Chat;

    use super::*;
    use crate::{Args, Caller, host::Headless};

    fn workspace(dir: &Path) -> Arc<Workspace> {
        let opening = Opening { dir: dir.into(), version: "1.2.3".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        Workspace::open(opening).unwrap()
    }

    #[tokio::test]
    async fn a_change_reaches_everyone_who_follows() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let (mut one, two) = (ws.notices.follow(), ws.notices.follow());
        ws.write().add_chat(Chat { id: "a".into(), ..Chat::default() });
        ws.mark("live");
        assert!(one.changed().await);
        let marks = ws.notices.take(&one);
        assert!(marks.has("chats") && marks.has("live") && !marks.has("runs"));
        assert!(marks.state.chats.contains("a"));
        assert!(ws.notices.take(&one).is_empty(), "taken once");
        assert!(ws.notices.take(&two).has("chats"), "each has its own");
    }

    #[tokio::test]
    async fn a_call_finds_the_feature_that_answers_it() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let mut registry = Registry::default();
        registry.answer("double", |call| Ok(json!(call.args.whole(0).unwrap_or(0) * 2)));
        registry.call("later", |call| async move {
            tokio::task::yield_now().await;
            Ok(json!(call.caller.person))
        });
        ws.set_registry(registry);
        let call = |method: &str, args: Vec<Value>| Call {
            ws: ws.clone(),
            method: method.into(),
            args: Args(args),
            caller: Caller::local(),
            cancel: CancellationToken::new(),
        };
        assert_eq!(ws.call(call("double", vec![json!(4)])).await, Ok(json!(8)));
        assert_eq!(ws.call(call("later", vec![])).await, Ok(json!("owner")));
        assert_eq!(ws.call(call("nothing", vec![])).await.unwrap_err().message(), "That's not supported on this Botkins host yet.");
    }
}
