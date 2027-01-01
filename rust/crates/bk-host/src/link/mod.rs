//! The Link in the workspace: who is paired, what each device is sent, and what it may do.
//!
//! Its parts are crates of their own: the people and their devices (`bk-linkhost`), what a device is
//! sent (`bk-linksync`), its sessions and what it says (`bk-gate`), notifications and the relay
//! (`bk-relay`), and the small things around them (`bk-linkextras`). The sockets are in another
//! process (`bk-edge`), which has no key. Here the parts are made and find each other.
//!
//! Follows the constructor of `LinkHost` in desktop/desktop/link/server.mjs and its wiring in
//! desktop/desktop/runtime.mjs.

mod access;
mod calls;
mod devices;
mod github;
mod guests;
mod meta;
mod neighbors;
mod node;
mod profile;
mod push;
mod screen;
mod side;
mod spaces;
mod voice;

use std::sync::{
    Arc, OnceLock, Weak,
    atomic::{AtomicU64, Ordering},
};

use bk_base::{Error, Json, Result, Value, js};
use bk_browser::feature::Browser;
use bk_cards::frames::Frames;
use bk_care::feedback::Feedback;
use bk_channels::ChannelManager;
use bk_computer::feature::ComputerFeature;
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_credentials::{credentials::Credentials, keystore::KeyStore, recipients::RecipientGrants};
use bk_engine::{Pairing, TurnEngine};
use bk_fleet::RemoteHosts;
use bk_gate::{
    edge::EdgeProcess,
    gate::{self, Gate},
    relay::Relay,
};
use bk_github::feature::GithubFeature;
use bk_linkextras::Extras;
use bk_linkhost::{LinkEvent, LinkHost, LinkStore, People, devices::LinkSeams, secrets};
use bk_linksync::{
    dispatch::{Dispatch, session_of_call},
    inbox::Inbox,
    side::{Small, SmallPart},
    sync::LinkSync,
};
use bk_node::host::NodeHost;
use bk_proactive::agent::Agent;
use bk_profile::peers::PeerLink;
use bk_proto::edge::Peering;
use bk_relay::net::{Http, Net};
use bk_routines::routines::Routines;
use bk_screen::{Capture, Granted, ScreenCalls};
use bk_secure::Secure;
use bk_team::notify_targets::Routing;
use bk_teamwork::Hub;
use bk_window::{FleetSetup, Signal};
use bk_workflows::Workflows;
use parking_lot::Mutex;

pub use devices::Hearing;
pub use profile::Profile;
pub use screen::LetsGo;
pub use voice::ByProviders;

use devices::{Deaf, kept};
use push::{Notices, Pushes};

use crate::assemble::LinkSetting;

/// Hears of a device or a name.
type Hears = Box<dyn Fn(&str) + Send + Sync>;

/// The parts by which the others find them. A part is there from the moment it is made.
#[derive(Default)]
pub struct Around {
    ws: Weak<Workspace>,
    engine: Weak<TurnEngine>,
    link: OnceLock<Weak<LinkHost>>,
    extras: OnceLock<Weak<Extras>>,
    notices: OnceLock<Weak<Notices>>,
    sync: OnceLock<Weak<LinkSync>>,
    gate: OnceLock<Weak<Gate>>,
    peers: OnceLock<Weak<PeerLink>>,
    proactive: Weak<Agent>,
    routines: Weak<Routines>,
    voice: OnceLock<Arc<dyn Hearing>>,
    screen: OnceLock<Weak<ScreenCalls>>,
    /// What the system allowed of the screen when it was asked last.
    granted: Mutex<Option<Granted>>,
    browser: OnceLock<Weak<Browser>>,
    /// Tells the views of a paired browser apart.
    views: AtomicU64,
    /// Asked before a phone uses the computer: a bot that uses it lets go.
    on_takeover: Mutex<Vec<LetsGo>>,
    /// The relay is this server's own.
    own_relay: bool,
    /// Called with a device that is forgotten.
    answers: calls::Answers,
    pictures: OnceLock<Arc<dyn Capture>>,
    /// Draws the Botkins a gadget shows, when the design kit is there.
    faces: OnceLock<Arc<bk_images::avatar::kit::Botkin>>,
    on_forget: Mutex<Vec<Hears>>,
    /// Called with the new name when the owner names this computer from a device.
    on_renamed: Mutex<Vec<Hears>>,
}

fn there<T>(slot: &OnceLock<Weak<T>>) -> Option<Arc<T>> {
    slot.get()?.upgrade()
}

impl Around {
    fn ws(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    fn engine(&self) -> Option<Arc<TurnEngine>> {
        self.engine.upgrade()
    }

    fn link(&self) -> Option<Arc<LinkHost>> {
        there(&self.link)
    }

    fn extras(&self) -> Option<Arc<Extras>> {
        there(&self.extras)
    }

    fn extras_now(&self) -> Result<Arc<Extras>> {
        self.extras().ok_or_else(|| Error::new("Phone access is still opening. Try again."))
    }

    fn notices(&self) -> Option<Arc<Notices>> {
        there(&self.notices)
    }

    fn push(&self) -> Option<Arc<Pushes>> {
        self.notices().map(|notices| notices.push.clone())
    }

    fn sync(&self) -> Option<Arc<LinkSync>> {
        there(&self.sync)
    }

    fn gate(&self) -> Option<Arc<Gate>> {
        there(&self.gate)
    }

    fn screen(&self) -> Option<Arc<ScreenCalls>> {
        there(&self.screen)
    }

    fn proactive(&self) -> Option<Arc<Agent>> {
        self.proactive.upgrade()
    }

    fn hearing(&self) -> Arc<dyn Hearing> {
        self.voice.get().cloned().unwrap_or_else(|| Arc::new(Deaf))
    }

    /// Who a finished routine run notifies.
    fn routing(&self, chat: &Value, run: &Value) -> Option<Routing> {
        let (ws, routines) = (self.ws()?, self.routines.upgrade()?);
        let state = ws.read();
        routines.resolve_targets(&ws, &state, state.chat(chat.text("id")?)?, state.run(run.text("id")?)?)
    }

    /// A device's step towards a direct connection of its own, for the session it calls in.
    async fn towards_a_peer(&self, method: &str, call: &Call) -> Result<Value> {
        let device = call.caller.device.as_ref().filter(|device| !matches!(device.kind.as_str(), "gadget" | "browser"));
        let (Some(device), Some(session), Some(gate), Some(link)) = (device, session_of_call(), self.gate(), self.link()) else {
            return Err(Error::new("Peer connections aren't available for this device."));
        };
        gate.edge.step(Peering { session, device: device.id.clone(), relay: link.relay_settings(), method: method.to_owned(), args: call.args.0.clone() }).await
    }

    /// The "voice" part: which providers are used for what, never a key.
    fn voice_settings(&self) -> Value {
        self.voice.get().map_or(Value::Null, |voice| voice.settings())
    }

    /// Whether speech can be made and understood by models on this computer.
    fn has_local_voice(&self) -> bool {
        self.voice.get().is_some_and(|voice| voice.has_local_models())
    }

    fn owns_voice_line(&self, device: &str, member: Option<&str>, args: &[Value]) -> bool {
        self.voice.get().is_some_and(|voice| voice.owns_line(device, member, args))
    }

    /// What a browser extension follows: this computer, and what is asked of it. Without the feature
    /// it is asked nothing.
    fn browser_view(&self, device: &str, meta: &Value) -> Small {
        let Some(browser) = there(&self.browser) else { return Small::default() };
        let view = browser.paired().view(device, meta, &mut || self.views.fetch_add(1, Ordering::Relaxed) + 1);
        let part = |name: &'static str| {
            let (text, version) = view.part(name)?;
            // What is asked of a browser can hold a secret: only its version is kept.
            Some(SmallPart { name, value: serde_json::from_str(text).unwrap_or_default(), secret: (name == "asks").then(|| version.to_string()) })
        };
        Small { parts: ["meta", "asks"].into_iter().filter_map(part).collect(), texts: Vec::new() }
    }
}

/// How the Link is set up.
pub struct Setup {
    pub version: String,
    pub keys: Option<Arc<dyn KeyStore>>,
    /// A root that was named by hand: nothing of it meets anybody else, unless it is asked to.
    pub trial: bool,
    pub link: LinkSetting,
}

/// What of the workspace the Link uses.
pub struct Uses<'a> {
    pub ws: &'a Arc<Workspace>,
    pub engine: &'a Arc<TurnEngine>,
    pub secure: &'a Arc<Secure>,
    pub recipients: Arc<std::sync::Mutex<RecipientGrants>>,
    pub frames: Arc<Frames>,
    pub proactive: &'a Arc<Agent>,
    pub routines: &'a Arc<Routines>,
    pub workflows: &'a Arc<Workflows>,
    pub channels: &'a Arc<ChannelManager>,
}

/// The Link as it runs.
pub struct Linked {
    pub host: Arc<LinkHost>,
    pub extras: Arc<Extras>,
    pub credentials: Arc<Credentials>,
    pub notices: Arc<Notices>,
    pub sync: Arc<LinkSync>,
    pub gate: Arc<Gate>,
    pub relay: Arc<Relay>,
    pub screen: Arc<ScreenCalls>,
    /// The person's other computers, as this one reaches them.
    pub fleet: Arc<RemoteHosts>,
    /// Told when what a window shows of them changed.
    pub fleet_moved: Arc<Signal>,
    pub profile: Arc<Profile>,
    around: Arc<Around>,
    on_phones: Mutex<Vec<Box<dyn Fn() + Send + Sync>>>,
}

fn on(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| value == "1")
}

/// Puts the Link in the workspace. `slot` is where the saved credentials are looked for by who was
/// made before it.
pub fn install(uses: Uses<'_>, registry: &mut Registry, slot: &OnceLock<Arc<Credentials>>, setup: Setup) -> Result<Arc<Linked>> {
    let Uses { ws, engine, secure, recipients, frames, proactive, routines, workflows, channels } = uses;
    let Setup { version, keys, trial, link: LinkSetting { port, bind, own_relay, relay: named_relay, addresses, announce } } = setup;
    let dir = ws.dir().join("link");
    let store = LinkStore::open(&dir, keys.clone());
    let host = LinkHost::new(ws, store);
    if trial && !own_relay && named_relay.is_none() {
        host.stay_off_the_relay();
    }
    let around = Arc::new(Around {
        ws: Arc::downgrade(ws),
        engine: Arc::downgrade(engine),
        proactive: Arc::downgrade(proactive),
        routines: Arc::downgrade(routines),
        own_relay,
        ..Around::default()
    });
    let _ = around.link.set(Arc::downgrade(&host));
    let mut net: Arc<dyn Net> = Arc::new(Http::new());
    if trial && !on("BOTKINS_PUSH") {
        net = Arc::new(push::Trial(net));
    }

    // ── the saved credentials ──
    let (changed, holds) = (Arc::downgrade(&host), Arc::downgrade(ws));
    let on_change = Arc::new(move || {
        // The harness hears of it by this mark: what is saved is hidden from then on.
        if let Some(ws) = holds.upgrade() {
            ws.mark("credentials");
        }
        if let Some(host) = changed.upgrade() {
            host.changed();
        }
    });
    // A trial finds the password managers' tools only in the folders BOTKINS_TOOL_PATH names, so it never starts the person's own.
    let tools = trial.then(|| bk_credentials::saved::trial_tool_dirs(&std::env::var("BOTKINS_TOOL_PATH").unwrap_or_default()));
    let credentials = secrets::open_credentials(&dir, keys.clone(), tools, Arc::new(bk_integration::proton::ProtonFetch::new()?), on_change);
    let _ = slot.set(credentials.clone());
    ws.services.put(credentials.clone());

    // ── people, devices, and what goes with them ──
    let extras = bk_linkextras::install_full(
        ws,
        registry,
        bk_linkextras::Hosts {
            link: Arc::new(devices::Views(around.clone())),
            devices: Arc::new(devices::Phones(around.clone())),
            gadgets: Arc::new(devices::Desks(around.clone())),
        },
    );
    let _ = around.extras.set(Arc::downgrade(&extras));
    let notices = bk_relay::feature::install(
        registry,
        bk_relay::feature::Parts {
            push: push::Phones::push(&around),
            net: net.clone(),
            desk: Arc::new(push::OwnDesk(around.clone())),
            seams: Arc::new(LinkSeams(host.clone())),
            spaces: Some(host.space_events()),
        },
    );
    let _ = around.notices.set(Arc::downgrade(&notices));
    let people = People {
        managed: false,
        neighbors: Arc::new(neighbors::Rest(around.clone())),
        net,
        secrets: secrets::Secrets { saved: secure.saved.clone(), recipients: Some(recipients), inputs: Some(secure.inputs.clone()), proton: true },
    };
    bk_linkhost::install_people(&host, registry, people);

    // ── what a device is sent, and what it says ──
    let browse = bk_projects::browse::Folders::for_run(trial, ws.dir(), bk_rt::env::home_dir().unwrap_or_default(), bk_credentials::tools::this_platform());
    let shown = side::Shown::new(&around, &host, credentials.clone(), frames, browse);
    // New on every start, so that a device never takes a version of before for one of now.
    let epoch = bk_link::crypto::b64u(&bk_base::random_bytes::<6>());
    // It goes through all messages. Nobody is answered yet, so this thread may wait for the one that does it.
    let inbox = std::thread::scope(|threads| threads.spawn(|| Inbox::load(ws.store())).join()).map_err(|_| Error::system("the cards could not be read"))??;
    let sync = LinkSync::new(ws.clone(), engine.clone(), shown.clone(), epoch, inbox);
    let _ = around.sync.set(Arc::downgrade(&sync));
    let dispatch = Dispatch::new(ws.clone(), engine.clone(), sync.clone(), shown);
    let announce = announce.unwrap_or(!trial || on("BOTKINS_NEARBY"));
    let gate =
        Gate::new(host.clone(), sync.clone(), dispatch, gate::Options { version, port, bind, addresses, announce, own_relay, ..gate::Options::default() });
    let _ = around.gate.set(Arc::downgrade(&gate));
    let relay = Relay::new(&gate);
    gate.set_relay(relay.clone());
    host.set_edge(gate.clone());
    ws.services.put::<dyn Pairing>(Arc::new(calls::FromAChat(Arc::downgrade(&host))));
    if let Some(url) = &named_relay {
        host.set_relay(Some(true), Some(&url.as_str().into()))?;
    }

    for method in ["link.peer.config", "link.peer.offer", "link.peer.candidate", "link.peer.close"] {
        let around = around.clone();
        registry.call(method, move |call| {
            let around = around.clone();
            async move { around.towards_a_peer(method, &call).await }
        });
    }

    calls::register(&around, registry);
    gate.set_webhooks(Arc::new(calls::FromOutside { ws: Arc::downgrade(ws), workflows: Arc::downgrade(workflows), channels: Arc::downgrade(channels) }));

    let screen = screen::open(&around, &host, registry);
    let _ = around.screen.set(Arc::downgrade(&screen));
    let (of_session, of_tab) = (screen.clone(), around.clone());
    gate.on_session_over(move |session, device| {
        of_session.session_ended(session);
        if let Some(extras) = of_tab.extras() {
            extras.device.end_desktop(session, device);
        }
        // The view of a bot's browser is a device's, for as long as it has a session.
        if let (Some(browser), Some(link)) = (there(&of_tab.browser), of_tab.link())
            && !link.is_live(device)
        {
            browser.close_device(device);
        }
    });

    let fleet_moved = Arc::new(Signal::default());
    let (tells, hears) = (around.clone(), around.clone());
    let fleet = bk_window::open(FleetSetup {
        file: ws.dir().join("remote-hosts.json"),
        persist_profile_keys: keys.is_some() && !trial,
        keys: keys.clone(),
        device: bk_fleet::Device { name: host.store.name(), platform: Some(bk_core::platform().into()) },
        signal: fleet_moved.clone(),
        on_event: Arc::new(move |event| {
            if let Some(notices) = tells.notices() {
                notices.notifier.consider(event);
            }
        }),
        local_stt: Arc::new(move || hears.hearing().hears_here()),
    })?;

    // A trial keeps no sign-in: its file would have the key beside it.
    let profile = profile::open(ws, registry, &host, &fleet, keys.filter(|_| !trial))?;
    let _ = around.peers.set(Arc::downgrade(&profile.peers));
    gate.set_teamwork(profile.peers.clone());

    let linked = Arc::new(Linked {
        host: host.clone(),
        extras,
        credentials,
        notices,
        sync,
        gate,
        relay,
        screen,
        fleet,
        fleet_moved,
        profile,
        around,
        on_phones: Mutex::default(),
    });
    let (weak, workflows) = (Arc::downgrade(&linked), Arc::downgrade(workflows));
    host.on_event(Arc::new(move |event| {
        if let Some(linked) = weak.upgrade() {
            linked.heard(event, &workflows);
        }
    }));
    ws.add_feature(linked.clone());
    Ok(linked)
}

impl Linked {
    /// The process at the network's edge, as the workspace has it.
    pub fn edge(&self) -> &Arc<EdgeProcess> {
        &self.gate.edge
    }

    /// The Link, as the node host asks of it.
    pub fn node_link(&self) -> Arc<dyn bk_node::ports::Link> {
        Arc::new(node::NodeLink(self.host.clone()))
    }

    /// The tools that run on a phone.
    pub fn device_link(&self) -> Arc<dyn bk_mac::device::DeviceLink> {
        Arc::new(devices::OnPhones(self.extras.device.clone()))
    }

    /// Told whenever something of the devices, the listener or the relay is shown differently.
    pub fn on_phones(&self, hear: impl Fn() + Send + Sync + 'static) {
        self.on_phones.lock().push(Box::new(hear));
    }

    /// Told of each device that is forgotten.
    pub fn on_forget(&self, hear: impl Fn(&str) + Send + Sync + 'static) {
        self.around.on_forget.lock().push(Box::new(hear));
    }

    /// Told when the owner gave this computer another name from a device of theirs.
    pub fn on_renamed(&self, hear: impl Fn(&str) + Send + Sync + 'static) {
        self.around.on_renamed.lock().push(Box::new(hear));
    }

    /// The owner's other computers, as this one talks to them.
    pub fn peers(&self) -> Arc<PeerLink> {
        self.profile.peers.clone()
    }

    /// What answers the owner's other computers.
    pub fn answer_peers(&self, node: &Arc<NodeHost>, channels: &Arc<ChannelManager>, hub: &Arc<Hub>) {
        self.profile.set_node(node);
        self.profile.answers.set_channels(channels.clone());
        self.profile.answers.set_hub(hub.clone());
        let named = Arc::downgrade(node);
        self.on_renamed(move |name| {
            if let Some(node) = named.upgrade() {
                let _ = node.rename(&name.into());
            }
        });
    }

    /// The view of a bot's browser, for the window of this computer.
    pub fn browser_tab(&self) -> Option<Arc<bk_browser::screen_tab::ScreenTab>> {
        Some(there(&self.around.browser)?.screen_tab().clone())
    }

    /// The desktop app takes the pictures of the screen.
    pub fn set_pictures(&self, pictures: Arc<dyn Capture>) {
        let _ = self.around.pictures.set(pictures);
    }

    /// The renderer of the Botkins that gadgets show.
    pub fn set_faces(&self, faces: Arc<bk_images::avatar::kit::Botkin>) {
        let _ = self.around.faces.set(faces);
    }

    /// The model of computer use also looks at the picture that a phone shows of its own screen.
    pub fn set_computer(&self, computer: &Arc<ComputerFeature>) {
        self.around.answers.set_computer(computer);
    }

    /// Lets the guests of channels in, through the relay.
    pub fn set_guests(&self, ws: &Arc<Workspace>, guests: &Arc<bk_guests::Guests>) {
        self.gate.set_guests(Arc::new(guests::Door { ws: Arc::downgrade(ws), guests: guests.clone() }));
    }

    /// Who sends a report of a device on.
    pub fn set_feedback(&self, feedback: Arc<Feedback>) {
        self.around.answers.set_feedback(feedback);
    }

    /// Signs what this computer reports.
    pub fn signed(&self) -> Arc<dyn bk_care::feedback::Relay> {
        Arc::new(calls::Signed(self.host.clone()))
    }

    /// Joins GitHub with the relay, by which it reaches this computer.
    pub fn join_github(&self, github: &Arc<GithubFeature>) {
        github::join(&self.around, &self.relay, github);
    }

    /// Asked before a phone clicks or types on the computer.
    pub fn on_takeover(&self, lets_go: impl Fn() -> BoxFuture<()> + Send + Sync + 'static) {
        self.around.on_takeover.lock().push(Box::new(lets_go));
    }

    /// The paired browsers, for the tools that work in one.
    pub fn browsers(&self) -> Arc<dyn bk_browser::extension::Directory> {
        Arc::new(screen::Browsers(self.around.clone()))
    }

    /// The screen, for the view of a bot's browser on a phone.
    pub fn tab_screen(&self) -> Arc<dyn bk_browser::screen_tab::Screen> {
        Arc::new(screen::ForBrowser(self.screen.clone()))
    }

    /// What the owner's own window does with spaces.
    pub fn window_spaces(&self) -> impl bk_integration::spaces::LinkSide + use<> {
        spaces::WindowSpaces(Arc::downgrade(&self.host))
    }

    /// The bots' browser, once it is there.
    pub fn set_browser(&self, browser: &Arc<Browser>) {
        let _ = self.around.browser.set(Arc::downgrade(browser));
        let browser = Arc::downgrade(browser);
        self.on_forget(move |device| {
            if let Some(browser) = browser.upgrade() {
                browser.close_device(device);
                browser.paired().forget(device);
            }
        });
    }

    /// The computer woke: the phones' ways to it, and its own to the other computers, are looked at.
    pub fn woke(&self) {
        self.gate.woke();
        self.fleet.wake();
    }

    /// Speech, for the gadgets.
    pub fn set_hearing(&self, hearing: Arc<dyn Hearing>) {
        let _ = self.around.voice.set(hearing);
    }

    fn heard(&self, event: &LinkEvent, workflows: &Weak<Workflows>) {
        match event {
            LinkEvent::TeamAccess { before, after } => {
                let (Some(ws), Some(engine), Some(workflows)) = (self.around.ws(), self.around.engine(), workflows.upgrade()) else { return };
                let counts = access::narrow(&ws, &engine, &workflows, Some(before), after);
                self.host.audit_work(counts);
            }
            LinkEvent::Status | LinkEvent::Paired(_) => {
                self.extras.device.prune_desktops();
                for hear in self.on_phones.lock().iter() {
                    hear();
                }
            }
            LinkEvent::Renamed(name) => {
                for hear in self.around.on_renamed.lock().iter() {
                    hear(name);
                }
            }
            // The push service and the notifier hear of a request from the Link itself.
            LinkEvent::JoinRequest(_) | LinkEvent::RelaySetting(_) => {}
        }
    }
}

impl Feature for Linked {
    fn start(&self, ws: &Arc<Workspace>) {
        self.notices.start(ws);
        self.profile.started(ws.host.headless());
        // The other computer that was in use when the host ended is again.
        if let Err(error) = self.fleet.resume() {
            tracing::warn!("the computer that was in use last can't be: {error}");
        }
        tokio::spawn(self.sync.clone().run());
        let (host, gate, closing) = (self.host.clone(), self.gate.clone(), ws.closing().clone());
        tokio::spawn(async move {
            // Until the person names this computer, it goes by the system's own name for it, not by one
            // of the network's. The first phone that comes already hears that one.
            if host.store.read(|data| data.locked.is_none() && data.name.is_empty()) {
                let named = tokio::task::spawn_blocking(move || {
                    let name = bk_fleet::nearby::computer_name_here();
                    if !js::trim(&name).is_empty() {
                        kept("this computer's name", host.suggest_name(&name).map(|()| true));
                    }
                });
                let _ = named.await;
            }
            gate.keep(closing).await;
        });
    }

    fn stop(&self, ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.notices.stop(ws);
        self.fleet.stop_all();
        self.host.stop_spaces();
        self.host.stop_invite_timers();
        self.relay.stop();
        Box::pin(async {})
    }
}
