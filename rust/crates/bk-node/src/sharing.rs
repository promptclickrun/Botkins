//! A desktop can lend existing node tools to one computer and selected bots for this run.
//! Use a separate job table so neither results nor grants spill into ordinary node mode.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, json, refuse};
use bk_core::BoxFuture;
use bk_teamwork::peers::{Peer, pin_for};

use crate::host::{Data, NodeHost};

/// A fixed capabilities request with a boolean reply. No tools or inventory are needed.
pub fn route_probe() -> Value {
    json!({"desktopRoute":true})
}

/// Bound by the local window to a live owner pairing, never supplied by a peer.
pub struct Consent {
    pub pin: String,
    pub bot: String,
    pub scopes: Vec<String>,
    pub connected: Arc<dyn Fn() -> bool + Send + Sync>,
    pub check: Arc<dyn Fn(String) -> BoxFuture<Result<()>> + Send + Sync>,
}

fn scope(operation: &str) -> Option<&'static str> {
    match operation {
        "screen.info" | "screen.capture" => Some("screen"),
        "screen.input" => Some("input"),
        "node.notify" => Some("notify"),
        "channel.imessage.watch" | "channel.imessage.send" => Some("imessage"),
        _ => None,
    }
}

impl Consent {
    fn permits(&self, op: &str) -> bool {
        scope(op).is_some_and(|required| self.scopes.iter().any(|s| s == required))
    }

    fn matches(&self, peer: &Peer) -> bool {
        self.pin == pin_for(&peer.profile_id, (&peer.target_id, &peer.target_key), (&peer.server_id, &peer.server_key))
    }

    fn capabilities(&self) -> Value {
        let operations = crate::jobs::JOB_OPERATIONS
            .iter()
            .filter(|op| self.permits(op))
            .map(|op| json!({"id": op, "version": 1, "readOnly": matches!(*op, "screen.info" | "screen.capture" | "channel.imessage.watch")}))
            .collect::<Vec<_>>();
        json!({"version": crate::host::CAPABILITIES_VERSION, "role": "node", "online": true, "paused": false,
               "remoteControl": false, "wholeComputer": false, "operations": operations, "projects": [], "bots": []})
    }
}

impl NodeHost {
    pub fn start_sharing(&self, consent: Consent) -> Result<()> {
        let mut held = self.shared.lock();
        if self.enabled()
            || (consent.permits("channel.imessage.watch") && self.with(|data| data.mode == "deny"))
            || self.closing()
            || !(consent.connected)()
            || consent.bot.is_empty()
            || consent.pin.is_empty()
            || consent.scopes.is_empty()
            || consent.scopes.iter().any(|s| !matches!(s.as_str(), "screen" | "input" | "notify" | "imessage"))
            || (consent.permits("screen.input") && !consent.permits("screen.capture"))
        {
            refuse!("Check this computer’s sharing choices and connection.");
        }
        let data = Data { enabled: true, mode: "ask".into(), ..Data::default() };
        if held.values().any(|node| node.consent.as_ref().is_none_or(|old| old.pin != consent.pin)) {
            refuse!("Stop sharing with the previous host first.");
        }
        // Each bot has its own approvals, jobs, cancellation tokens and iMessage watches.
        let bot = consent.bot.clone();
        let fresh = Self::from_data(&self.workspace()?, self.peers.clone(), self.adapters.clone(), data, Some(consent));
        let previous = held.insert(bot, fresh);
        drop(held);
        if let Some(old) = previous {
            old.close();
        }
        Ok(())
    }

    pub fn stop_bot(&self, bot: &str) {
        let old = self.shared.lock().remove(bot);
        if let Some(old) = old {
            old.close();
        }
    }

    pub fn stop_sharing(&self) {
        let sessions = std::mem::take(&mut *self.shared.lock());
        for session in sessions.values() {
            session.close();
        }
    }

    pub fn has_session(&self) -> bool {
        !self.shared.lock().is_empty()
    }

    pub fn sharing(&self) -> bool {
        let sessions = self.shared.lock();
        !sessions.is_empty() && sessions.values().all(|session| session.available().is_ok())
    }

    /// A job on the selected remote workspace has no local chat card. Keep the normal
    /// approval description and ask in the native window, with Deny as the default.
    pub(crate) async fn ask_here(&self, task: &crate::host::Task, row: &Value, view: &Map) -> Result<String> {
        let mut detail = view.text("detail").unwrap_or_default().to_owned();
        let params = row.at("params");
        let mut allow = "Allow once";
        match row.text("operation") {
            Some("screen.input") => {
                let events = params.at("events").to_string();
                if events.len() > 2000 {
                    refuse!("Split this input into smaller steps to review on this computer.");
                }
                detail.push_str(&format!("\n{events}"));
            }
            Some("channel.imessage.send") => detail.push_str(&format!("\n{}", params.text("text").unwrap_or_default())),
            Some("channel.imessage.watch") => {
                detail.push_str(&format!(
                    "\n{}\nShare incoming messages with this channel until you pause, disconnect or quit.",
                    view.text("preview").unwrap_or_default()
                ));
                allow = "Allow this connection";
            }
            _ => {}
        }
        let ask = self.workspace()?.host.ask(json!({
            "type": "question", "message": view.at("title"), "detail": detail,
            "buttons": ["Deny", allow], "defaultId": 0, "cancelId": 0,
        }));
        let approved = tokio::select! {
            biased;
            () = task.controller.cancelled() => false,
            answer = ask => matches!(answer, Ok(1)),
        };
        Ok(if approved { "approve" } else { "deny" }.into())
    }

    /// Check again after the ordinary approval, before dispatch to a native adapter.
    pub(crate) async fn check_consent(&self, operation: &str) -> Result<()> {
        if let Some(consent) = &self.consent {
            if !consent.permits(operation) {
                refuse!("This operation isn’t shared.");
            }
            (consent.check)(operation.to_owned()).await?;
            self.available()?;
        }
        Ok(())
    }

    pub(crate) async fn scoped_answer(self: &Arc<Self>, peer: Peer, method: &str, payload: Value) -> Result<Value> {
        let consent = self.consent.as_ref().ok_or_else(|| Error::new("Sharing ended."))?;
        self.available()?;
        if !consent.matches(&peer) {
            refuse!("This computer isn’t shared with that host.");
        }
        match method {
            "capabilities" if payload == route_probe() => return Ok(Value::Bool(true)),
            "capabilities" => return Ok(consent.capabilities()),
            "job.submit" if payload.text("sourceBotId") == Some(&consent.bot) && consent.permits(payload.text("operation").unwrap_or_default()) => {}
            "job.status" | "job.cancel" => {}
            _ => refuse!("This request isn’t shared with that bot."),
        }
        let answer = self.receive(peer, method, payload).await?;
        self.available()?;
        Ok(answer)
    }
}
