//! The relay link: how a phone that is away from this computer's network reaches it.
//!
//! The computer keeps an active relay socket and, with v3, a standby. The phone opens one too, and the relay passes requests, follow parts
//! and final answers between them. Those are already sealed end to end, so the relay sees sizes and timing, never what a message says.
//!
//! [`RelayHost`] is the handle: it starts and stops the link and asks it things. The link itself ([`host::Core`]) runs as one task that
//! reads what happened on its sockets, keeps one timer for the soonest thing that is due, and does nothing else: an idle connection only
//! does what the protocol needs. Follows mobile/link-host/relay.mjs.

pub mod api;
pub mod host;
pub mod scheduler;
pub mod socket;
pub mod wire;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use bk_base::{Error, Json, Result, Value, js, json};
use bk_team::relay_key::RelayKey;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio::task::JoinHandle;
use tokio::time::Instant;

pub use api::{Call, Closed, Dial, Event, Follow, Hooks, Incoming, Message, Out, Reply, Reserved, Serve, Served, Wire};
pub use host::{Command, Config, Core, Remote, Slot};
pub use scheduler::{Pressure, Priority, SocketId, classify_outbound, compute_pressure};
pub use socket::Sockets;
pub use wire::{DEFAULT_RELAY_URL, MAX_MESSAGE, MAX_REQUEST_FRAME, Route, clean_relay_url, new_relay_key};

use api::Shared;
use wire::github;

/// What a link is made of, apart from what it serves and who it tells.
pub struct Options {
    /// The relay's address, as the person chose it.
    pub url: String,
    /// The relay key pair.
    pub key: RelayKey,
    /// The group the two seats of one runtime share.
    pub group: Option<String>,
    /// Whether to fall back to the first version of the protocol when a relay refuses the second.
    pub fallback_v2: bool,
    /// How sockets are opened.
    pub dial: Arc<dyn Dial>,
    /// A number from 0 to 1 for the retry's jitter.
    pub random: Arc<dyn Fn() -> f64 + Send + Sync>,
    /// The time a clock that starts now reads, in milliseconds since 1970; the system's when none is given.
    pub clock_base_ms: Option<i64>,
}

impl Options {
    /// The usual options for a relay and its key: real sockets, the second version of the protocol with the first as a fallback.
    pub fn new(url: impl Into<String>, key: RelayKey) -> Self {
        Self {
            url: url.into(),
            key,
            group: None,
            fallback_v2: true,
            dial: Arc::new(Sockets),
            random: Arc::new(|| u64::from_le_bytes(bk_base::random_bytes::<8>()) as f64 / (u64::MAX as f64 + 1.0)),
            clock_base_ms: None,
        }
    }
}

/// The link's clock: the system's time when it started, and tokio's clock since (so a test that pauses time moves it).
#[derive(Clone, Copy)]
struct Clock {
    base_ms: i64,
    start: Instant,
}

impl Clock {
    fn now(&self) -> i64 {
        self.base_ms + self.start.elapsed().as_millis() as i64
    }

    fn instant_of(&self, ms: i64) -> Instant {
        self.start + Duration::from_millis((ms - self.base_ms).max(0) as u64)
    }
}

/// The link, started and stopped from outside.
pub struct RelayHost {
    remote: Remote,
    shared: Arc<Shared>,
    task: std::sync::Mutex<Option<JoinHandle<()>>>,
}

impl RelayHost {
    /// A link that is not yet started. Needs a tokio runtime.
    pub fn new(options: Options, serve: Arc<dyn Serve>, hooks: Arc<dyn Hooks>) -> Self {
        let (commands, command_rx) = unbounded_channel();
        let (events, event_rx) = unbounded_channel();
        let shared = Arc::new(Shared::default());
        let config = Config {
            url: options.url,
            key: options.key,
            group: options.group,
            fallback_v2: options.fallback_v2,
            serve,
            hooks: hooks.clone(),
            dial: options.dial,
            random: options.random,
            github_allow_user_token_proof: false,
        };
        let clock = Clock { base_ms: options.clock_base_ms.unwrap_or_else(bk_base::now_ms), start: Instant::now() };
        let mut core = Core::new(config, events, commands.clone(), shared.clone());
        core.set_now(clock.base_ms);
        let task = tokio::spawn(run(core, clock, command_rx, event_rx));
        Self { remote: Remote { commands, hooks }, shared, task: std::sync::Mutex::new(Some(task)) }
    }

    fn command(&self, command: Command) {
        let _ = self.remote.commands.send(command);
    }

    /// Opens the seat, and keeps it open until [`RelayHost::stop`].
    pub fn start(&self) {
        self.command(Command::Start);
    }

    /// Closes the sockets and stops trying again.
    pub fn stop(&self) {
        self.command(Command::Stop);
    }

    /// Whether the link is up. A call that was made a moment ago may not be seen yet.
    pub fn connected(&self) -> bool {
        self.shared.up.load(Ordering::Relaxed)
    }

    /// Whether another computer keeps the seat and this one gave up.
    pub fn taken(&self) -> bool {
        self.shared.taken.load(Ordering::Relaxed)
    }

    /// How pressed the transport is, 0 to 1.
    pub fn pressure_level(&self) -> f64 {
        f64::from_bits(self.shared.pressure.load(Ordering::Relaxed))
    }

    /// The whole of the pressure.
    pub async fn pressure(&self) -> Option<Pressure> {
        self.remote.with(|core| core.pressure()).await
    }

    /// Runs something against the link and answers what it returned (the tests read the state this way).
    pub async fn with<R: Send + 'static>(&self, job: impl FnOnce(&mut Core) -> R + Send + 'static) -> Option<R> {
        self.remote.with(job).await
    }

    /// The computer woke: the sockets are asked whether they still work, and the next try to connect is made now.
    pub fn look_again(&self) {
        self.command(Command::Run(Box::new(Core::look_again)));
    }

    /// Sets the GitHub `owner/repo` list (up to 100) the link subscribes to.
    pub fn set_github_repos(&self, repos: Vec<Value>) {
        self.command(Command::Run(Box::new(move |core| core.set_github_repos(&repos))));
    }

    /// Seeds the known bound installations.
    pub fn set_github_installations(&self, installations: Vec<Value>) {
        self.command(Command::Run(Box::new(move |core| core.set_github_installations(installations))));
    }

    /// Allows (or not) a personal GitHub token proof for a room with no binding. Off by default.
    pub fn set_github_allow_user_token_proof(&self, allow: bool) {
        self.command(Command::Run(Box::new(move |core| core.set_github_allow_user_token_proof(allow))));
    }

    /// A signed address to install the GitHub App, good for ten minutes.
    pub async fn create_github_install_url(&self, app_slug: Option<String>) -> Result<Value> {
        self.remote.with(move |core| core.github_install_url(app_slug.as_deref())).await.unwrap_or_else(|| Err(Error::new("The relay link has stopped.")))
    }

    /// An installation token for one repository, from the relay (held until shortly before it expires), or nothing.
    pub async fn get_github_installation_token(&self, repo: &str, permissions: Option<Value>) -> Option<String> {
        let repo = repo.to_owned();
        let plan = self.remote.with(move |core| core.github_token_plan(&repo, permissions.as_ref())).await?;
        match plan {
            host::TokenPlan::None => None,
            host::TokenPlan::Cached(token) => Some(token),
            host::TokenPlan::Waiting { reply, cache_key, now, .. } => {
                let reply = reply.await.ok()?.ok()?;
                self.remote.with(move |core| core.github_token_done(cache_key, &reply, now)).await?
            }
        }
    }

    /// Forgets the held installation tokens of a repository (or of all).
    pub fn invalidate_github_tokens(&self, repo: Option<String>) {
        self.command(Command::Run(Box::new(move |core| core.invalidate_github_tokens(repo.as_deref()))));
    }

    /// Claims exclusive handling of a GitHub delivery across a team of rooms bound to the same installation.
    pub async fn claim_github_delivery(&self, delivery_id: &str) -> Value {
        let clean = js::trim(delivery_id).to_owned();
        let none = json!({"ok": false, "claimed": false});
        if clean.is_empty() {
            return none;
        }
        let waiting = self
            .remote
            .with(move |core| {
                core.github_note("github-claim", |room, id, time| github::claim(room, id, &clean, time), json!({"deliveryId": clean}), 8_000, None)
            })
            .await
            .flatten();
        let Some(waiting) = waiting else { return none };
        match waiting.await {
            Ok(Ok(reply)) => json!({"ok": reply.truthy("ok"), "claimed": reply.yes("claimed")}),
            _ => none,
        }
    }

    /// The room's bound GitHub App installations, from the relay.
    pub async fn list_github_installations(&self) -> Result<Value> {
        let waiting = self.remote.with(|core| core.github_note("github-installations-list", github::installations, json!({}), 15_000, None)).await;
        let Some(waiting) = waiting.flatten() else {
            return self
                .remote
                .with(|core| json!({"ok": false, "appSlug": core.github_slug(), "installations": core.github_info().at("installations")}))
                .await
                .ok_or_else(|| Error::new("The relay link has stopped."));
        };
        let reply = waiting.await.map_err(|_| Error::new("Relay stopped."))?.map_err(Error::new)?;
        self.remote.with(move |core| core.github_listed(&reply)).await.ok_or_else(|| Error::new("The relay link has stopped."))
    }

    /// Unbinds a GitHub App installation from this host's room on the relay.
    pub async fn unbind_github_installation(&self, installation_id: &Value) -> Result<Value> {
        let id = js::to_number(installation_id);
        if !(id.fract() == 0.0 && id > 0.0 && id <= 9_007_199_254_740_991.0) {
            return Err(Error::new("Invalid installation ID."));
        }
        let id = id as i64;
        let waiting = self
            .remote
            .with(move |core| {
                core.github_note("github-unbind", |room, request, time| github::unbind(room, request, id, time), json!({"installationId": id}), 15_000, None)
            })
            .await;
        let Some(waiting) = waiting.flatten() else { return Err(Error::new("Relay is not connected.")) };
        let reply = waiting.await.map_err(|_| Error::new("Relay stopped."))?.map_err(Error::new)?;
        if !reply.truthy("ok") {
            return Err(Error::new(reply.filled("error").unwrap_or("Could not unbind GitHub installation.")));
        }
        let installations = reply.at("installations").clone();
        self.remote.with(move |core| core.github_unbound(&reply)).await;
        Ok(json!({"ok": true, "installations": if installations.is_array() { installations } else { json!([]) }}))
    }
}

impl Drop for RelayHost {
    fn drop(&mut self) {
        if let Some(task) = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            task.abort();
        }
    }
}

async fn run(mut core: Core, clock: Clock, mut commands: UnboundedReceiver<Command>, mut events: UnboundedReceiver<(SocketId, Event)>) {
    loop {
        let due = core.next_due().map(|due| clock.instant_of(due));
        tokio::select! {
            biased;
            command = commands.recv() => {
                let Some(command) = command else { return };
                core.set_now(clock.now());
                core.command(command);
            }
            event = events.recv() => {
                let Some((socket, event)) = event else { return };
                core.set_now(clock.now());
                core.event(socket, event);
            }
            () = async { match due { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                core.set_now(clock.now());
                core.fire();
            }
        }
        core.refresh();
    }
}
