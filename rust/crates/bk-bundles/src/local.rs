//! This computer's workspace as a move sees it: [`Home`] is what stays between calls, [`Local`] is one operation's hold on the
//! workspace, which the `Source` and the `Destination` both stand on.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Result};
use bk_cards::frames::Frames;
use bk_core::Workspace;
use bk_node::host::NodeHost;
use bk_prefs::feature::PrefsFeature;
use bk_teamwork::peers::Peer;
use parking_lot::Mutex;

use crate::hooks::Hooks;

/// What stays between calls. The workspace is held weakly: its registry holds this crate's calls, and they hold this.
pub(crate) struct Home {
    ws: Weak<Workspace>,
    dir: PathBuf,
    hooks: Arc<dyn Hooks>,
    prefs: Arc<PrefsFeature>,
    node: OnceLock<Weak<NodeHost>>,
    /// The latest computer that sent each server id, so the receiving side can check it is still the owner's.
    peers: Mutex<HashMap<String, Peer>>,
}

impl Home {
    pub(crate) fn new(ws: &Arc<Workspace>, hooks: Arc<dyn Hooks>, prefs: Arc<PrefsFeature>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), dir: ws.dir().to_path_buf(), hooks, prefs, node: OnceLock::new(), peers: Mutex::new(HashMap::new()) })
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// Takes hold of the workspace for one operation, unless it has stopped.
    pub(crate) fn open(self: &Arc<Self>) -> Result<Local> {
        let ws = self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing."))?;
        Ok(Local { ws, hooks: self.hooks.clone(), prefs: self.prefs.clone(), home: self.clone() })
    }

    pub(crate) fn bind(&self, node: &Arc<NodeHost>) {
        let _ = self.node.set(Arc::downgrade(node));
    }

    pub(crate) fn node(&self) -> Result<Arc<NodeHost>> {
        self.node.get().and_then(Weak::upgrade).ok_or_else(|| Error::new("The node host is not ready yet."))
    }

    pub(crate) fn remember_peer(&self, peer: &Peer) {
        self.peers.lock().insert(peer.server_id.clone(), peer.clone());
    }

    pub(crate) fn peer(&self, server_id: &str) -> Option<Peer> {
        self.peers.lock().get(server_id).cloned()
    }
}

/// One operation's hold on this computer's workspace, with what a move needs around it. Not to be kept.
pub struct Local {
    pub(crate) ws: Arc<Workspace>,
    pub(crate) hooks: Arc<dyn Hooks>,
    /// The bots' lifecycle, which this crate asks to delete a bot that moved.
    pub(crate) prefs: Arc<PrefsFeature>,
    home: Arc<Home>,
}

impl Local {
    /// The node host of this workspace.
    pub(crate) fn node(&self) -> Result<Arc<NodeHost>> {
        self.home.node()
    }

    /// The frames of this workspace; made again from the folder when no feature put them in.
    pub(crate) fn frames(&self) -> Arc<Frames> {
        self.ws.get::<Frames>().unwrap_or_else(|| Arc::new(Frames::new(self.ws.dir())))
    }
}
