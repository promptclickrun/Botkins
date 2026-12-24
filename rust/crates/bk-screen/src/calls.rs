//! The `link.screen.*` calls (`link/server.mjs`): the answers a paired phone gets about the screen, and the three calls with which a
//! headless host's phone sets the level (`grant.begin`, `grant.confirm`, `revoke`; `ScreenGrants` has the rules for those).

use std::sync::Arc;

use bk_base::{Json, Result, Value};
use bk_linkextras::{GrantSession, Route, ScreenGrants};
use tokio_util::sync::CancellationToken;

use crate::{Screen, failure};

/// The calls this crate answers.
pub const METHODS: [&str; 11] = [
    "link.screen.info",
    "link.screen.tab",
    "link.screen.video.open",
    "link.screen.video.read",
    "link.screen.video.close",
    "link.screen.frame",
    "link.screen.input",
    "link.screen.stop",
    "link.screen.grant.begin",
    "link.screen.grant.confirm",
    "link.screen.revoke",
];

/// How a call came, as the pressure reading names it.
fn via_name(via: Route) -> &'static str {
    match via {
        Route::Http => "http",
        Route::Peer => "peer",
        Route::Relay => "relay",
    }
}

/// The screen's calls: the screen, and the grants that set its level from a phone.
pub struct ScreenCalls {
    screen: Screen,
    grants: Arc<ScreenGrants>,
}

impl ScreenCalls {
    pub fn new(screen: Screen, grants: Arc<ScreenGrants>) -> Self {
        Self { screen, grants }
    }

    /// The screen these calls are about.
    pub fn screen(&self) -> &Screen {
        &self.screen
    }

    /// Whether `method` is one of these calls.
    pub fn handles(method: &str) -> bool {
        METHODS.contains(&method)
    }

    /// The level changed, by anyone (`applyScreen`): open grant tickets end, and the screen follows the mode.
    pub fn mode_changed(&self) {
        self.grants.clear();
        self.screen.mode_changed();
    }

    /// A session ended: its grant ticket ends with it.
    pub fn session_ended(&self, session_id: &str) {
        self.grants.drop_session(session_id);
    }

    /// A device was removed: it sees and does nothing more, and its ticket is gone.
    pub fn device_removed(&self, device_id: &str) {
        self.grants.forget(device_id);
        self.screen.forget(device_id);
    }

    /// Answers one call of a paired device's session. `args` are the call's arguments. `via` is how it arrived; `gone` is cancelled when its
    /// connection ends.
    pub async fn call(&self, method: &str, session: &GrantSession, args: &[Value], gone: Option<&CancellationToken>, via: Route) -> Result<Value> {
        let arg = |at: usize| args.get(at).unwrap_or(&Value::Null);
        let device = session.device_id.as_str();
        match method {
            "link.screen.info" => Ok(self.screen.info(arg(0).yes("pointer")).await),
            "link.screen.tab" => match self.screen.inner.host.tab() {
                Some(tab) => tab.call(&session.id, device, arg(0).as_str().unwrap_or_default(), arg(1), gone).await,
                None => Err(failure("Update Botkins on this computer to show the browser.")),
            },
            "link.screen.video.open" => self.screen.open_video(device, arg(0), arg(1)).await,
            "link.screen.video.read" => self.screen.read_video(device, arg(0), arg(1)).await.map(Value::from),
            "link.screen.video.close" => {
                self.screen.close_video(device, arg(0));
                Ok(Value::Null)
            }
            "link.screen.frame" => self.screen.frame(device, arg(0), gone, via_name(via)).await,
            "link.screen.input" => {
                self.screen.input(device, arg(0), arg(1)).await?;
                Ok(Value::Null)
            }
            "link.screen.stop" => {
                self.screen.stop(device);
                Ok(Value::Null)
            }
            "link.screen.grant.begin" => self.grants.begin(session, via, arg(0)),
            "link.screen.grant.confirm" => self.grants.confirm(session, via, arg(0), arg(1)),
            "link.screen.revoke" => self.grants.revoke(session, via),
            other => Err(bk_base::Error::new(format!("Unknown Link method: {other}"))),
        }
    }
}
