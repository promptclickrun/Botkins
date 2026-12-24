//! The node host as the computer that is looked at: what a live view of the screen asks of it.
//! Follows the `computerView` slot of node-host.mjs.

use std::sync::{Arc, Weak};

use bk_computer::{
    Screen,
    computer::ComputerUse,
    neighbours::Injector,
    node_display::{NodeHost as Looked, NodeView},
};

use crate::host::NodeHost;

/// A view of the node for `bk_computer`, which holds it only as long as the view lives.
pub struct LiveHost {
    host: Weak<NodeHost>,
    computer: Arc<ComputerUse>,
}

impl LiveHost {
    pub fn new(host: &Arc<NodeHost>, computer: Arc<ComputerUse>) -> Self {
        Self { host: Arc::downgrade(host), computer }
    }
}

impl Looked for LiveHost {
    fn computer(&self) -> Arc<ComputerUse> {
        self.computer.clone()
    }

    fn enabled(&self) -> bool {
        self.host.upgrade().is_some_and(|host| host.enabled())
    }

    fn paused(&self) -> bool {
        self.host.upgrade().is_none_or(|host| host.paused())
    }

    fn screen(&self) -> Option<Arc<dyn Screen>> {
        self.host.upgrade().and_then(|host| host.adapters.screen.clone())
    }

    fn injector(&self) -> Option<Arc<dyn Injector>> {
        self.host.upgrade().and_then(|host| host.adapters.injector.clone())
    }

    fn current(&self) -> Option<Arc<NodeView>> {
        self.host.upgrade().and_then(|host| host.view.lock().clone())
    }

    fn set_current(&self, view: Option<Arc<NodeView>>) {
        if let Some(host) = self.host.upgrade() {
            if view.is_none() {
                *host.view_row.lock() = None;
            }
            *host.view.lock() = view;
        }
    }
}
