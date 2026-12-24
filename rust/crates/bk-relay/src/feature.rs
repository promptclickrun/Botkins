//! How the link, push and notifications join the host: the calls they answer, the events they listen to and the relay they keep running.
//!
//! [`install`] registers `testNotification`, `link.push.*`, `link.host.setRelay`, `link.host.resetRelay` and `link.spaceEvent`, and listens
//! for what the notifier and the push service need to hear. [`RelayManager`] keeps the relay link matching the settings. Follows
//! desktop/desktop/runtime.mjs (`testNotification`, the notifier) and mobile/link-host/server.mjs (`link.*`, `applyRelay`).

use std::sync::{Arc, Mutex, PoisonError};

use bk_base::{Error, Result, Value, json};
use bk_core::{Call, Event, Registry, Workspace};
use bk_state::{Chat, Run};
use bk_team::relay_key::RelayKey;

use crate::net::Net;
use crate::notify::{Desk, Notifier};
use crate::push::service::PushService;
use crate::push::{Push, PushHost};
use crate::relay::{Hooks, Options, RelayHost, Serve, clean_relay_url};
use crate::space::AlertsDriver;

/// What only the rest of the host can answer.
pub trait Seams: Send + Sync + 'static {
    /// Refuses unless the device is an owner's own phone or computer (the pairing proves it).
    fn assert_trusted_owner_device(&self, device_id: &str) -> Result<()>;
    /// Turns the relay on or off: saves it, applies it, and tells the others who need to know.
    fn set_relay(&self, enabled: bool) -> Result<()>;
    /// Makes a new relay key, and so a new room.
    fn reset_relay(&self) -> Result<()>;
    /// This computer's phone access as the device sees it (`hostView`).
    fn host_view(&self, device_id: &str) -> Result<Value>;
}

/// Where the alerts of shared spaces are told of a change.
pub trait SpaceEvents: Send + Sync {
    /// Tells of a note or a change; answers how many alerts went.
    fn space_event(&self, event: &Value) -> usize;
}

impl<H: bk_team::space_alerts::AlertsHost + Send + 'static> SpaceEvents for AlertsDriver<H> {
    fn space_event(&self, event: &Value) -> usize {
        AlertsDriver::space_event(self, event)
    }
}

/// What the link is made of.
pub struct Parts<H: PushHost + 'static, D: Desk, S: Seams> {
    /// The push state, over the host's store.
    pub push: Push<H>,
    /// How requests reach the push route.
    pub net: Arc<dyn Net>,
    /// The notifier's view of the app.
    pub desk: Arc<D>,
    /// What the rest of the host answers.
    pub seams: Arc<S>,
    /// Who hears of a change in a shared space; none when spaces are not there.
    pub spaces: Option<Arc<dyn SpaceEvents>>,
}

/// The pieces the wirer keeps: the push service and the notifier.
pub struct Link<H: PushHost + 'static, D: Desk + 'static> {
    /// Sends what the phones are told.
    pub push: Arc<PushService<H>>,
    /// Shows what the computer tells its owner.
    pub notifier: Arc<Notifier<D>>,
    listening: Mutex<Vec<bk_core::Listening>>,
    follower: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl<H: PushHost + 'static, D: Desk + 'static> Link<H, D> {
    /// Someone asks to join the team: owners' phones are told, and so is the computer.
    pub fn join_request(&self, request: &Value) {
        self.push.with(|push| push.team_join(request));
        self.notifier.join_request(request.clone());
    }

    /// A new version of the app is out: the phones that were not told yet are. Answers how many.
    pub fn update_available(&self, version: &Value) -> usize {
        self.push.update_available(version)
    }

    /// Starts to listen, once everything is registered. What was there before is told to nobody.
    pub fn start(&self, ws: &Arc<Workspace>) {
        self.push.begin();
        self.listening.lock().unwrap_or_else(PoisonError::into_inner).push(ws.events.on({
            let (notifier, service) = (self.notifier.clone(), self.push.clone());
            move |ws, event| heard(ws, event, &notifier, &service)
        }));
        // The app's state changed: the phones look a moment later, so a burst of changes is one look.
        let (service, ws) = (self.push.clone(), ws.clone());
        let follower = tokio::spawn(async move {
            let mut following = ws.notices.follow();
            while following.changed().await {
                let marks = ws.notices.take(&following);
                // While a reply is written only its text grows, which no card shows: a card says at
                // most that there is one.
                let text_alone = marks.state.is_empty() && marks.names.iter().all(|name| name == "live");
                service.with(|push| push.within(if text_alone { 2000 } else { 250 }));
            }
        });
        *self.follower.lock().unwrap_or_else(PoisonError::into_inner) = Some(follower);
    }

    /// Stops listening and stops the timers. What was already on its way still goes.
    pub fn stop(&self, ws: &Workspace) {
        for listening in self.listening.lock().unwrap_or_else(PoisonError::into_inner).drain(..) {
            ws.events.off(listening);
        }
        self.unfollow();
        self.push.dispose();
    }

    fn unfollow(&self) {
        if let Some(follower) = self.follower.lock().unwrap_or_else(PoisonError::into_inner).take() {
            follower.abort();
        }
    }
}

impl<H: PushHost + 'static, D: Desk + 'static> Drop for Link<H, D> {
    fn drop(&mut self) {
        self.unfollow();
    }
}

fn device(call: &Call) -> Result<String> {
    call.caller.device.as_ref().map(|device| device.id.clone()).ok_or_else(|| Error::new("This call comes from a paired device."))
}

/// What the notifier and the push service hear of.
fn heard<H: PushHost + 'static, D: Desk + 'static>(ws: &Arc<Workspace>, event: &Event, notifier: &Notifier<D>, service: &PushService<H>) {
    match event {
        Event::Turn { chat, run } => {
            let (chat, run) = {
                let state = ws.read();
                (state.chat(chat).map(chat_value), state.run(run).map(run_value))
            };
            if let (Some(chat), Some(run)) = (chat, run) {
                notifier.turn(chat, run);
            }
        }
        Event::Request { view } => notifier.request((**view).clone()),
        Event::Mention { about } => notifier.mention(about.clone()),
        Event::Told { name: "reminder", about } => notifier.reminder(about.clone()),
        Event::Told { name: name @ ("workflow.approval" | "workflow.notify"), about } => notifier.workflow(name, about),
        Event::Told { name: "goal.letter", about } => {
            notifier.goal_letter(about);
            service.with(|push| push.goal_letter(about));
        }
        _ => {}
    }
}

/// The chat as the notifier reads it: its fields and the messages at its end.
fn chat_value(chat: &Chat) -> Value {
    let mut value = serde_json::to_value(chat).unwrap_or(Value::Null);
    let messages: Vec<Value> =
        chat.messages.iter().rev().take(60).filter_map(|message| serde_json::to_value(message).ok()).collect::<Vec<_>>().into_iter().rev().collect();
    value["messages"] = Value::Array(messages);
    value
}

fn run_value(run: &Run) -> Value {
    serde_json::to_value(run).unwrap_or(Value::Null)
}

/// Puts the link in the host. It [starts](Link::start) with the host.
pub fn install<H, D, S>(registry: &mut Registry, parts: Parts<H, D, S>) -> Arc<Link<H, D>>
where
    H: PushHost + 'static,
    D: Desk + 'static,
    S: Seams,
{
    let Parts { push, net, desk, seams, spaces } = parts;
    let service = PushService::new(push, net);
    let notifier = Arc::new(Notifier::new(desk));

    registry.answer("testNotification", {
        let notifier = notifier.clone();
        move |_| notifier.test().map(|()| Value::Null)
    });

    registry.answer("link.push.register", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.register(&id, call.args.at(0), call.args.at(1)))?;
            Ok(Value::Null)
        }
    });
    registry.answer("link.push.prefs", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.set_prefs(&id, call.args.at(0)))?;
            Ok(Value::Null)
        }
    });
    registry.answer("link.push.unregister", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.unregister(&id));
            Ok(Value::Null)
        }
    });
    registry.answer("link.push.presence", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.set_presence(&id, call.args.at(0), call.args.at(1)));
            Ok(Value::Null)
        }
    });
    registry.answer("link.push.activity", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.set_activity(&id, call.args.at(0), call.args.at(1)))?;
            Ok(Value::Null)
        }
    });
    registry.call("link.push.test", {
        let service = service.clone();
        move |call| {
            let service = service.clone();
            async move {
                let id = device(&call)?;
                service.test(&id).await?;
                Ok(Value::Null)
            }
        }
    });
    registry.answer("link.push.sealTest", {
        let service = service.clone();
        move |call| {
            let id = device(call)?;
            service.with(|push| push.seal_test(&id))
        }
    });

    registry.answer("link.host.setRelay", {
        let seams = seams.clone();
        move |call| {
            let id = device(call)?;
            let Some(enabled) = call.args.at(0).as_bool() else { return Err(Error::new("Choose on or off.")) };
            seams.assert_trusted_owner_device(&id)?;
            seams.set_relay(enabled)?;
            seams.host_view(&id)
        }
    });
    registry.answer("link.host.resetRelay", {
        let seams = seams.clone();
        move |call| {
            let id = device(call)?;
            seams.assert_trusted_owner_device(&id)?;
            seams.reset_relay()?;
            seams.host_view(&id)
        }
    });
    if let Some(spaces) = spaces {
        registry.answer("link.spaceEvent", move |call| Ok(json!(spaces.space_event(call.args.at(0)))));
    }

    Arc::new(Link { push: service, notifier, listening: Mutex::default(), follower: Mutex::default() })
}

/// What the relay link is told by the store of the host's settings.
pub trait RelaySettings: Send + Sync + 'static {
    /// Whether phone access is on and the relay is switched on.
    fn enabled(&self) -> bool;
    /// The relay's address as saved.
    fn url(&self) -> String;
    /// The relay key pair in use.
    fn key(&self) -> RelayKey;
    /// The group the two seats of this runtime share.
    fn group(&self) -> String;
    /// Answers a request that came through the relay.
    fn serve(&self) -> Arc<dyn Serve>;
    /// What the link tells its owner.
    fn hooks(&self) -> Arc<dyn Hooks>;
}

struct Running {
    host: Arc<RelayHost>,
    url: String,
    public_key: String,
}

/// Keeps one relay link, started, restarted or stopped to match the settings.
pub struct RelayManager<S: RelaySettings> {
    settings: Arc<S>,
    options: Box<dyn Fn(String, RelayKey) -> Options + Send + Sync>,
    running: Mutex<Option<Running>>,
}

impl<S: RelaySettings> RelayManager<S> {
    /// A manager. `options` makes the link's options for an address and a key; use [`Options::new`] unless a test gives fake sockets.
    pub fn new(settings: Arc<S>, options: impl Fn(String, RelayKey) -> Options + Send + Sync + 'static) -> Self {
        Self { settings, options: Box::new(options), running: Mutex::new(None) }
    }

    /// The relay as it applies now: its address, or nothing when it is off or its address is bad.
    pub fn applying(&self) -> Option<String> {
        if !self.settings.enabled() {
            return None;
        }
        clean_relay_url(&self.settings.url()).ok()
    }

    /// The address to show: the one in use, or the saved one as it stands.
    pub fn url(&self) -> String {
        let saved = self.settings.url();
        clean_relay_url(&saved).unwrap_or(saved)
    }

    /// Starts, restarts or stops the link so it matches the settings. A link that gave up the seat (taken) is replaced, so turning things
    /// off and on, or changing a setting, tries again.
    pub fn apply(&self) {
        let wanted = self.applying();
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        let key = self.settings.key();
        if let Some(link) = running.as_ref()
            && (wanted.as_deref() != Some(link.url.as_str()) || link.public_key != key.public_key || link.host.taken())
        {
            link.host.stop();
            *running = None;
        }
        let Some(url) = wanted else { return };
        if running.is_some() {
            return;
        }
        let mut options = (self.options)(url.clone(), key.clone());
        options.group = Some(self.settings.group());
        let host = Arc::new(RelayHost::new(options, self.settings.serve(), self.settings.hooks()));
        host.start();
        *running = Some(Running { host, url, public_key: key.public_key });
    }

    /// Stops the link.
    pub fn stop(&self) {
        if let Some(link) = self.running.lock().unwrap_or_else(PoisonError::into_inner).take() {
            link.host.stop();
        }
    }

    /// The link in use, if any.
    pub fn host(&self) -> Option<Arc<RelayHost>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|link| link.host.clone())
    }

    /// `{ enabled, connected, url, problem? }`, as the status shows it.
    pub fn status(&self) -> Value {
        let host = self.host();
        let mut out = json!({"enabled": self.applying().is_some(), "connected": host.as_ref().is_some_and(|host| host.connected()), "url": self.url()});
        if host.as_ref().is_some_and(|host| host.taken()) {
            out["problem"] = json!("taken");
        }
        out
    }
}
