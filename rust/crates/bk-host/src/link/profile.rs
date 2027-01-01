//! The person's Botkins profile on this computer, and the talk with their other computers.
//!
//! Follows the wiring of `ProfileManager` and `installTeamworkPeers` in desktop/desktop/main.mjs and
//! desktop/desktop/terminal/serve.mjs.

use std::sync::{Arc, OnceLock};

use bk_base::{Error, Result, Value};
use bk_core::{Args, AroundCalls, BoxFuture, Call, Registry, Workspace};
use bk_credentials::keystore::KeyStore;
use bk_fleet::RemoteHosts;
use bk_linkclient::{keys::PairDevice, profile::ProfileApi, socket::RelaySettings};
use bk_linkhost::LinkHost;
use bk_node::host::NodeHost;
use bk_profile::{
    Hooks, Options, PersonHomes, ProfileManager, Wiring,
    calls::in_use,
    peer_http::peer_transport,
    peers::{PeerLink, RealAnswers},
};
use bk_window::fleet::RemoteProfile;

/// The profile, and what hangs on it.
pub struct Profile {
    pub manager: Arc<ProfileManager>,
    pub peers: Arc<PeerLink>,
    pub answers: Arc<RealAnswers>,
    hooks: Arc<Hooks>,
    node: Arc<OnceLock<Arc<NodeHost>>>,
}

/// Puts the profile in the host. `keys` wrap its file: without them only the person's choices are
/// kept, and never a sign-in.
pub fn open(
    ws: &Arc<Workspace>,
    registry: &mut Registry,
    link: &Arc<LinkHost>,
    fleet: &Arc<RemoteHosts>,
    keys: Option<Arc<dyn KeyStore>>,
) -> Result<Arc<Profile>> {
    let origin = bk_linkhost::profile::origin();
    let api = Arc::new(ProfileApi::new(&origin).map_err(|error| Error::system(error.message))?);
    let node: Arc<OnceLock<Arc<NodeHost>>> = Arc::default();
    let is_node = {
        let node = node.clone();
        Arc::new(move || node.get().is_some_and(|node| node.enabled()))
    };
    let (used, asked, shown) = (Arc::downgrade(ws), is_node.clone(), Arc::downgrade(ws));
    let manager = ProfileManager::open(Options {
        file: Some(ws.dir().join("profile.json")),
        protect: keys,
        api: api.clone(),
        local: Some(Arc::new(link.clone())),
        remote: Some(Arc::new(RemoteProfile(fleet.clone()))),
        workspace: Box::new(move || used.upgrade().is_some_and(|ws| in_use(&ws, &*asked))),
        device: PairDevice {
            name: link.store.name(),
            platform: bk_core::platform().to_owned(),
            kind: Some(if ws.host.headless() { "terminal" } else { "desktop" }.to_owned()),
            presence_key: None,
            person: None,
        },
        changed: Box::new(move || {
            if let Some(ws) = shown.upgrade() {
                ws.mark("profile");
                if let Some(device) = ws.services.get::<crate::local_device::LocalDevice>() {
                    device.schedule_refresh();
                }
            }
        }),
        log: Box::new(|line| tracing::info!("{line}")),
    })?;
    let paired = {
        let fleet = Arc::downgrade(fleet);
        Arc::new(move || fleet.upgrade().map_or(0, |fleet| fleet.list().len()))
    };
    let hooks = bk_profile::install(ws, registry, Wiring { profile: manager.clone(), link: link.clone(), node_enabled: is_node, paired });
    let answers = RealAnswers::new(ws);
    let fetch = peer_transport(RelaySettings::default()).map_err(|error| Error::system(error.to_string()))?;
    let peers = PeerLink::new(link.clone(), manager.clone(), api, fetch, answers.clone())?;
    ws.put_homes(Arc::new(PersonHomes));
    let profile = Arc::new(Profile { manager, peers, answers, hooks, node });
    ws.around_calls(profile.clone());
    Ok(profile)
}

impl Profile {
    /// The node host, once it is there: this computer answers another one of the owner's with it.
    pub fn set_node(&self, node: &Arc<NodeHost>) {
        let _ = self.node.set(node.clone());
        self.answers.set_node(node.clone());
    }

    /// Everything runs: this computer is made known, and what waits to be bound is.
    pub fn started(&self, headless: bool) {
        self.hooks.started(!headless);
    }

    /// The headless host saved its settings: whether phone access was on before, and is now.
    pub fn config_saved(&self, before: bool, now: bool) {
        if let Err(error) = self.hooks.config_saved(before, now) {
            tracing::warn!("the profile could not follow the new settings: {error}");
        }
    }
}

impl AroundCalls for Profile {
    fn wants(&self, method: &str) -> bool {
        matches!(
            method,
            "addBot"
                | "nodeSetup"
                | "nodeConvertRun"
                | "nodeConvertUndo"
                | "nodeDisconnect"
                | "setPhoneLink"
                | "pairRemoteHost"
                | "checkTeamJoin"
                | "renameRemoteHost"
        )
    }

    fn before(&self, call: &Call) -> BoxFuture<()> {
        self.hooks.before_call(&call.method)
    }

    fn after(&self, method: &str, args: &Args, answer: &Result<Value>) {
        if let Ok(answer) = answer
            && let Err(error) = self.hooks.after_call(method, &args.0, answer)
        {
            tracing::warn!("the profile could not follow {method}: {error}");
        }
    }
}
