//! Desktop-only consent. Link knows that this pairing enrolled. The actual switch, bot,
//! grants and pending jobs live here only until the window's host or the pairing changes.

use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Result, Value, json, refuse};
use bk_core::{Args, Call, Event, Registry, Workspace, ai_sharing};
use bk_fleet::{host_call::BoundHost, remote_dialogs::Bound};
use bk_mac::mac::MacTools;
use bk_node::{host::NodeHost, sharing::Consent};
use bk_teamwork::peers::{Peers, pin_for};
use parking_lot::Mutex;

use crate::link::Linked;

const ENROLL: &str = "link.device.enrollment";
const CHANGED: &str = "This connection changed. Check this computer again.";
type Step = (&'static str, &'static str);
const PROFILE: Step = ("profile", "Sign in to the same owner profile on both computers.");
const HOST_PROFILE: Step = ("profile", "The host couldn’t verify this computer. Check both networks and confirm the computers use the same owner profile.");
const RETRY: Step = ("retry", "The profile service couldn’t verify the connection. Check your network and try again.");

#[derive(Clone, Default)]
struct Choice {
    host: String,
    selection: u64,
    bot: String,
    scopes: Vec<String>,
}

#[derive(Default)]
struct State {
    revision: u64,
    choice: Option<Choice>,
}

pub(crate) struct LocalDevice {
    links: Weak<Linked>,
    node: Arc<NodeHost>,
    mac: Arc<MacTools>,
    state: Mutex<State>,
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, links: &Arc<Linked>, node: &Arc<NodeHost>, mac: &Arc<MacTools>) {
    let device = Arc::new(LocalDevice { links: Arc::downgrade(links), node: node.clone(), mac: mac.clone(), state: Mutex::default() });
    ws.services.put(device.clone());
    let weak = Arc::downgrade(&device);
    let _unsub = links.fleet.on_change(Arc::new(move || {
        if let Some(device) = weak.upgrade() {
            device.refresh();
        }
    }));
    let weak = Arc::downgrade(&device);
    links.on_phones(move || {
        if let Some(device) = weak.upgrade() {
            device.schedule_refresh();
        }
    });
    let weak = Arc::downgrade(&device);
    ws.events.on(move |ws, event| {
        if let Event::Told { name: "settings", .. } = event
            && !ai_allowed(ws)
            && let Some(device) = weak.upgrade()
        {
            device.stop();
        }
    });
    registry.call("localDevice", move |call: Call| {
        let device = device.clone();
        async move {
            if !call.caller.is_local() || !call.caller.is_owner() || call.ws.host.headless() {
                refuse!("Use this computer’s main window.");
            }
            device.run(&call).await
        }
    });
}

fn ai_allowed(ws: &Workspace) -> bool {
    ws.read().settings().text(ai_sharing::SETTING) == Some("allow")
}

fn accepts(status: &Value) -> bool {
    status.yes("allowed") && status.yes("enrolled") && status.no("member")
}

fn selected(links: &Linked, host: &str, selection: u64) -> Result<Value> {
    let fleet = &links.fleet;
    fleet.in_use()?.filter(|row| row.text("id") == Some(host) && !fleet.is_unified() && fleet.selection() == selection).ok_or_else(|| Error::new(CHANGED))
}

impl LocalDevice {
    fn indicator(&self, choice: Option<&Choice>) -> bool {
        self.node
            .workspace()
            .is_ok_and(|ws| ws.host.window_send("local-device-sharing", choice.map_or(Value::Null, |c| json!({"hostId":c.host, "selection":c.selection}))))
    }

    fn end(&self, state: &mut State, pause: bool) {
        state.revision += 1;
        self.node.stop_sharing();
        if !pause {
            state.choice = None;
        }
        self.indicator(None);
    }

    pub(crate) fn stop(&self) {
        self.end(&mut self.state.lock(), false);
    }

    pub(crate) fn schedule_refresh(self: Arc<Self>) {
        // Profile and listener notifications can run while their own locks are held.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                self.refresh();
            });
        } else {
            self.stop();
        }
    }

    fn refresh(&self) {
        let mut state = self.state.lock();
        let Some(choice) = &state.choice else { return };
        let selected = self.links.upgrade().is_some_and(|links| links.fleet.selection() == choice.selection);
        if !selected || (self.node.has_session() && !self.node.sharing()) {
            self.end(&mut state, selected);
        }
    }

    fn available(&self) -> Vec<&'static str> {
        let mut scopes = Vec::new();
        let adapters = self.node.adapters();
        if adapters.screen.is_some() {
            scopes.push("screen");
            if adapters.injector.is_some() {
                scopes.push("input");
            }
        }
        if self.node.workspace().is_ok_and(|ws| ws.host.can_notify()) {
            scopes.push("notify");
        }
        if self.mac.available()
            && self.mac.find_imsg().is_some()
            && adapters.messages.as_ref().is_some_and(|m| m.available())
            && self.node.with(|data| data.mode != "deny")
        {
            scopes.push("imessage");
        }
        scopes
    }

    async fn ready(&self, screen: bool, input: bool, messages: bool) -> Result<()> {
        let ws = self.node.workspace()?;
        if !ai_allowed(&ws) {
            refuse!("{}", ai_sharing::AI_OFF_ERROR);
        }
        if self.mac.available() {
            if screen || input {
                let permissions = ws.host.screen_permissions().await?;
                if !permissions.yes("screenRecording") || (input && !permissions.yes("accessibility")) {
                    refuse!("Check Screen Recording and Accessibility on this Mac.");
                }
            }
            if messages && self.node.with(|data| data.mode == "deny") {
                refuse!("Node exec policy denies iMessage channel operations.");
            }
            if messages && (self.mac.find_imsg().is_none() || !self.mac.full_disk()) {
                refuse!("Check the imsg helper and Full Disk Access on this Mac.");
            }
        }
        if screen || input {
            let computer = self.node.adapters().live.as_ref().ok_or_else(|| Error::new("Screen sharing is unavailable."))?;
            bk_computer::tasks::check_computer_privacy(&ws, &computer.neighbours)?;
            computer.gate().check()?;
        }
        Ok(())
    }

    fn pause_if_current(&self, revision: u64) {
        let mut state = self.state.lock();
        if state.revision == revision && self.node.has_session() {
            self.end(&mut state, true);
        }
    }

    fn next_step(&self, links: &Linked) -> Result<Option<Step>> {
        Ok(if self.node.enabled() {
            Some(("node", "This computer already runs as a node. Manage its permissions in Node host."))
        } else if !ai_allowed(self.node.workspace()?.as_ref()) {
            Some(("aiSharing", "Review what your AI providers can receive before sharing tools."))
        } else if links.profile.manager.profile_id().is_none() {
            Some(PROFILE)
        } else if links.profile.manager.local_disconnected() {
            Some(("profile", "This computer is disconnected. Choose Connect to profile in your profile settings."))
        } else if links.host.store.read(|data| data.locked.is_some()) {
            Some(("locked", "Open the installed Botkins app to manage Phone access on this computer."))
        } else if !links.host.enabled() {
            Some(("phone", "Phone access lets your host connect back to this computer. No phone is required."))
        } else if !links.host.edge().status().listening {
            Some(("retry", "Phone access is on, but this computer isn’t listening. Check the local network and try again."))
        } else if !links.peers().available() {
            Some(("profile", "This computer hasn’t connected to the owner profile yet. Check your profile or try again."))
        } else {
            None
        })
    }

    // Verify the forward pin here and ask the host to check the return path. A working
    // desktop Link session alone says nothing about the host's ability to reach this Mac.
    async fn route(links: &Linked, bound: &BoundHost, host: &str) -> std::result::Result<(String, String), Step> {
        let remote = links.fleet.profile_descriptor(host).map_err(|_| HOST_PROFILE)?;
        let key = remote.filled("serverKey").ok_or(HOST_PROFILE)?;
        let profile = links.profile.manager.profile_id().ok_or(PROFILE)?;
        let (pin, reverse) = links.host.store.read(|data| {
            let local = (data.server_id.as_str(), data.public_key.as_str());
            (pin_for(&profile, local, (host, key)), pin_for(&profile, (host, key), local))
        });
        let peers = links.peers().hosts(true).await.map_err(|e| if bk_teamwork::peers::is_offline(&e) { RETRY } else { HOST_PROFILE })?;
        if !peers.iter().any(|peer| peer.server_id == host && peer.pin.as_deref() == Some(&pin)) {
            return Err(HOST_PROFILE);
        }
        let result = bound
            .call(ENROLL, vec![json!("route"), json!(reverse)])
            .await
            .map_err(|_| ("retry", "The host didn’t answer the connection check. Reconnect or update Botkins on the host."))?;
        match result.text("route") {
            Some("ready") => Ok((profile, pin)),
            Some("profile") => Err(HOST_PROFILE),
            Some("unreachable") => {
                let edge = links.host.edge().status();
                Err(if !links.host.store.read(|data| data.relay.enabled) {
                    ("relay", "Your host can’t reach this computer directly. Use the encrypted relay if they’re on different networks.")
                } else if edge.relay_problem.as_deref() == Some("taken") {
                    ("retry", "Another computer is using this relay connection. Review Use away from home in this computer’s Phone settings.")
                } else if !edge.relay_connected {
                    ("retry", "The host can’t reach this computer and its relay is offline. Check your network and try again.")
                } else {
                    ("retry", "The host couldn’t reach this computer, even with the relay connected. Check both connections and try again.")
                })
            }
            _ => Err(RETRY),
        }
    }

    async fn consent(
        self: &Arc<Self>,
        links: &Arc<Linked>,
        bound: Arc<BoundHost>,
        choice: &Choice,
        revision: u64,
        verified: (String, String),
    ) -> Result<Consent> {
        if self.node.enabled() {
            refuse!("This computer already runs as a node. Manage its permissions in Node host.");
        }
        let available = self.available();
        if choice.scopes.is_empty() || choice.scopes.iter().any(|s| !available.contains(&s.as_str())) || !bound.sharing_with(&choice.bot) {
            refuse!("Choose an available bot and tools on this computer.");
        }
        let has = |scope: &str| choice.scopes.iter().any(|s| s == scope);
        self.ready(has("screen"), has("input"), has("imessage")).await?;
        let (profile, pin) = verified;
        let (paired, bot, live) = (bound.clone(), choice.bot.clone(), Arc::downgrade(links));
        let connected = Arc::new(move || {
            paired.sharing_with(&bot)
                && live.upgrade().is_some_and(|links| links.peers().available() && links.profile.manager.profile_id().as_deref() == Some(&profile))
        });
        let local = Arc::downgrade(self);
        let check = Arc::new(move |operation: String| -> bk_core::BoxFuture<Result<()>> {
            let (local, bound) = (local.clone(), bound.clone());
            Box::pin(async move {
                let device = local.upgrade().ok_or_else(|| Error::new(CHANGED))?;
                let checked = async {
                    let status = bound.call(ENROLL, vec![json!("status")]).await?;
                    if !accepts(&status) || !bound.still() {
                        refuse!("{CHANGED}");
                    }
                    device.ready(operation.starts_with("screen."), operation == "screen.input", operation.starts_with("channel.imessage.")).await
                }
                .await;
                if checked.is_err() {
                    device.pause_if_current(revision);
                }
                checked
            })
        });
        Ok(Consent { pin, bot: choice.bot.clone(), scopes: choice.scopes.clone(), connected, check })
    }

    async fn run(self: &Arc<Self>, call: &Call) -> Result<Value> {
        let request = call.args.at(0);
        let links = self.links.upgrade().ok_or_else(|| Error::new(CHANGED))?;
        let op = request.text("op").unwrap_or_default();
        let host = request.filled("hostId").ok_or_else(|| Error::new(CHANGED))?;
        let selection = request.at("selection").as_u64().ok_or_else(|| Error::new(CHANGED))?;
        let current = selected(&links, host, selection)?;
        let online = current.text("state") == Some("online");
        let configure = matches!(op, "enablePhone" | "enableRelay");
        let scopes = request.texts("scopes");
        if op == "share" && request.at("scopes").as_array().is_none_or(|items| items.len() != scopes.len() || items.len() > 4) {
            refuse!("Choose the tools to share.");
        }
        let (revision, previous, narrowing) = {
            let mut state = self.state.lock();
            if links.fleet.selection() != selection {
                refuse!("{CHANGED}");
            }
            let previous = state.choice.clone().filter(|c| c.host == host && c.selection == selection);
            if (configure || matches!(op, "share" | "resume")) && request.at("revision").as_u64() != Some(state.revision) {
                refuse!("{CHANGED}");
            }
            if op == "share" && previous.as_ref().is_some_and(|old| request.text("botId") != Some(&old.bot)) {
                refuse!("Stop sharing with the current bot before choosing another.");
            }
            let narrowing = op == "share" && previous.is_some() && !self.node.sharing();
            if narrowing
                && let Some(old) = &previous
                && scopes.iter().any(|s| !old.scopes.iter().any(|held| held == s))
            {
                refuse!("Resume sharing before adding another tool.");
            }
            match op {
                "enroll" if previous.is_some() => refuse!("Already enrolled."),
                "resume" if self.node.sharing() => refuse!("Already sharing."),
                "pause" | "disconnect" | "share" => self.end(&mut state, op == "pause"),
                "enablePhone" | "enableRelay" if !request.yes("confirmed") || self.node.sharing() => refuse!("Confirm the local connection change first."),
                "enablePhone" | "enableRelay" | "resume" | "enroll" => state.revision += 1,
                "status" => {}
                _ => refuse!("Unknown device action."),
            }
            (state.revision, previous, narrowing)
        };
        let bound = links.fleet.bind()?;
        if bound.host_id() != host || links.fleet.selection() != selection {
            refuse!("{CHANGED}");
        }
        let registration = if online {
            let action = match op {
                "enroll" | "disconnect" => op,
                _ => "status",
            };
            bound.call(ENROLL, vec![json!(action)]).await.inspect_err(|_| self.pause_if_current(revision))?
        } else {
            json!({"allowed":false, "enrolled":previous.is_some(), "member":current.yes("member")})
        };
        let owner = accepts(&registration) && !current.yes("member");
        if configure {
            // Only after a local confirmation. Reuse the local setting and its normal
            // profile hooks. Never route the switch to the selected host or start pairing.
            let method = if op == "enablePhone" { "setPhoneLink" } else { "setPhoneRelay" };
            let step = self.next_step(&links)?.map(|(id, _)| id);
            let applicable = if op == "enablePhone" { step == Some("phone") } else { step.is_none() && !links.host.store.read(|data| data.relay.enabled) };
            if !owner || !applicable || !bound.still() || links.fleet.selection() != selection || self.state.lock().revision != revision {
                refuse!("{CHANGED}");
            }
            call.ws
                .call(Call {
                    ws: call.ws.clone(),
                    method: method.into(),
                    args: Args(vec![json!(true)]),
                    caller: call.caller.clone(),
                    cancel: call.cancel.clone(),
                })
                .await?;
        }
        let proposed = match op {
            "share" if !scopes.is_empty() => Some(Choice {
                host: host.into(),
                selection,
                bot: request.filled("botId").unwrap_or_default().into(),
                scopes: scopes.into_iter().map(String::from).collect(),
            }),
            "resume" => Some(previous.clone().ok_or_else(|| Error::new("Choose the tools to share again."))?),
            _ => None,
        };
        let readiness = if op == "status"
            && online
            && self.node.has_session()
            && let Some(active) = &previous
        {
            let has = |scope: &str| active.scopes.iter().any(|s| s == scope);
            self.ready(has("screen"), has("input"), has("imessage")).await.err()
        } else {
            None
        };
        let starting = proposed.is_some() && !narrowing;
        if starting && !owner {
            refuse!("Tool sharing requires an enrolled computer on the same owner profile.");
        }
        let mut step = if owner { self.next_step(&links)? } else { None };
        // Check on setup, explicit refresh and grant. Background banner updates stay cheap.
        let verify = starting || configure || op == "enroll" || (op == "status" && request.yes("checkRoute"));
        let mut verified = None;
        if owner && verify && step.is_none() {
            match tokio::time::timeout(std::time::Duration::from_secs(12), Self::route(&links, &bound, host)).await {
                Ok(Ok(pair)) => verified = Some(pair),
                Ok(Err(problem)) => step = Some(problem),
                Err(_) => step = Some(("retry", "The connection check timed out. Check your network and try again.")),
            }
        }
        let route_ready = verified.is_some();
        let consent = if let Some(choice) = &proposed
            && starting
        {
            let pair = verified.ok_or_else(|| Error::new(step.unwrap_or(RETRY).1))?;
            Some(self.consent(&links, bound.clone(), choice, revision, pair).await?)
        } else {
            None
        };
        let mut state = self.state.lock();
        if revision != state.revision || !bound.still() || links.fleet.selection() != selection {
            refuse!("{CHANGED}");
        }
        if !accepts(&registration) && state.choice.is_some() && (online || self.node.has_session()) {
            self.end(&mut state, !online);
        } else if self.node.has_session() && (readiness.is_some() || step.is_some() || !self.node.sharing()) {
            self.end(&mut state, true);
        } else if narrowing && (accepts(&registration) || !online) {
            state.choice = proposed.clone();
        }
        if let Some(consent) = consent {
            self.node.start_sharing(consent)?;
            state.choice = proposed;
            if !self.indicator(state.choice.as_ref()) {
                self.end(&mut state, false);
                refuse!("Reopen the desktop app to share this computer.");
            }
        }
        let active = self.node.sharing();
        let reason = if let Some(error) = &readiness {
            Some(error.message())
        } else if !online {
            Some("Reconnect to update this device’s enrollment.")
        } else {
            step.map(|(_, reason)| reason)
        };
        Ok(json!({
            "revision": state.revision, "allowed":registration.yes("allowed"), "enrolled":registration.yes("enrolled"), "member":registration.yes("member"),
            "available":self.available(), "sharing":active, "paused":state.choice.is_some() && !active,
            "botId":state.choice.as_ref().map(|c| &c.bot),
            "scopes":state.choice.as_ref().map(|c| c.scopes.as_slice()).unwrap_or_default(),
            "reason":reason, "nextStep":step.map(|(id, _)| id), "routeReady":route_ready,
        }))
    }
}
