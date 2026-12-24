//! The Link, as the node host's calls use it (`nodeSetup`, `nodeRename` and the status they answer).
//!
//! Follows `nodeSetup` and its neighbours in desktop/desktop/runtime.mjs.

use std::sync::Arc;

use bk_base::{Json, Result, Value};
use bk_core::BoxFuture;
use bk_linkhost::LinkHost;
use bk_node::ports::Link;

/// This computer's phone access for the node host.
pub struct NodeLink(pub Arc<LinkHost>);

impl Link for NodeLink {
    fn listening(&self) -> bool {
        self.0.edge().status().listening
    }

    fn available(&self) -> bool {
        self.0.store.read(|data| data.locked.is_none())
    }

    fn name(&self) -> String {
        self.0.store.read(|data| data.name.clone())
    }

    fn set_name(&self, name: &str) {
        if let Err(error) = self.0.set_name(&Value::from(name)) {
            tracing::warn!("link: {}", error.message());
        }
    }

    fn enabled(&self) -> bool {
        self.0.status().yes("enabled")
    }

    fn enable(&self) -> BoxFuture<Result<()>> {
        let host = self.0.clone();
        Box::pin(async move { host.set_enabled(true).await })
    }

    // The Link's own status change tells the others on the network.
    fn announce(&self) {}

    fn computer_name(&self) -> String {
        bk_fleet::nearby::computer_name_here()
    }
}
