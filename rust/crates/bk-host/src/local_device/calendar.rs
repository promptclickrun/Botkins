//! A single, write-only Mac action on the authenticated device request path.
//! No event history, phone source levels, persistent grants or background polling.
use std::{
    collections::HashSet,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Result, Value, json, uuid};
use bk_fleet::{
    host_call::{BoundHost, DeviceContext},
    remote_dialogs::Bound,
    remote_live::LiveBound,
};
use bk_mac::calendar;
use tokio_util::sync::CancellationToken;

use super::{CHANGED, LocalDevice, ai_allowed};

pub(super) const SCOPE: &str = "calendarCreate";
const SOURCES: &str = "link.device.sources";
const ANSWER: &str = "link.device.answer";

pub(super) struct Calendar {
    id: String,
    bound: Arc<BoundHost>,
    cancel: CancellationToken,
    seen: HashSet<String>,
}

impl Drop for Calendar {
    fn drop(&mut self) {
        self.cancel.cancel();
        // The server also drops grants when this session ends. A delayed clear
        // only applies to the old id, even after an immediate resume.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (bound, id) = (self.bound.clone(), self.id.clone());
            runtime.spawn(async move {
                let _ = bound.call(SOURCES, vec![json!({"desktopCalendar":{"id":id,"bots":[]}})]).await;
            });
        }
    }
}

impl Calendar {
    pub(super) async fn offer(bound: Arc<BoundHost>, bots: &[&str]) -> Result<Self> {
        let grant = Self { id: uuid(), bound, cancel: CancellationToken::new(), seen: HashSet::new() };
        let reply = grant.bound.call(SOURCES, vec![json!({"desktopCalendar":{"id":grant.id,"bots":bots}})]).await?;
        if reply.text("desktopGrant") != Some(&grant.id) {
            return Err(Error::new(CHANGED));
        }
        Ok(grant)
    }

    pub(super) fn id(&self) -> &str {
        &self.id
    }

    pub(super) fn receive(&mut self, device: &Arc<LocalDevice>, context: DeviceContext) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        self.seen.retain(|id| context.requests.iter().any(|row| row.text("id") == Some(id)));
        for ask in context.requests {
            let (Some(id), Some(bot)) = (ask.filled("id"), ask.filled("botId")) else { continue };
            let Some(name) = context.bots.get(bot) else { continue };
            if !self.seen.insert(id.into()) {
                continue;
            }
            let request = Pending {
                device: Arc::downgrade(device),
                bound: self.bound.clone(),
                grant: self.id.clone(),
                ask,
                name: name.clone(),
                cancel: self.cancel.clone(),
            };
            runtime.spawn(request.run());
        }
    }
}

struct Pending {
    device: Weak<LocalDevice>,
    bound: Arc<BoundHost>,
    grant: String,
    ask: Value,
    name: String,
    cancel: CancellationToken,
}

impl Pending {
    fn current(&self) -> Option<Arc<bk_core::Workspace>> {
        let device = self.device.upgrade()?;
        let ws = device.node.workspace().ok()?;
        if self.cancel.is_cancelled() || ws.is_closing() || !ai_allowed(&ws) || calendar::status() != "granted" {
            return None;
        }
        let state = device.state.lock();
        let choice = state.choice.as_ref()?;
        let live = self.bound.device_context(Some(&self.grant))?;
        let bot = self.ask.text("botId")?;
        (!choice.paused
            && choice.matches(&live)
            && choice.has(bot, SCOPE)
            && state.calendar.as_ref()?.id == self.grant
            && live.requests.contains(&self.ask)
            && live.bots.get(bot) == Some(&self.name))
        .then_some(ws)
    }

    async fn approve(&self) -> Option<Value> {
        let args = self.ask.at("args");
        calendar::validate(args).ok()?;
        let ws = self.current()?;
        let options = json!({
            "type":"question", "message":"Add this event to your default calendar?",
            "detail":format!("Bot: {}\nHost: {}\nTitle: {}\nStart: {}\nEnd: {}",
                self.name, self.bound.name(), args.at("title"), args.text("start")?, args.text("end")?),
            "buttons":["Deny","Add event"], "defaultId":0, "cancelId":0,
        });
        if !matches!(ws.host.ask(options).await, Ok(1)) {
            return None;
        }
        self.current()?;
        // After the local prompt, check the private turn, agent, session and exact
        // approved event one last time on both sides. A review can be used only once.
        let review = self.bound.call(ANSWER, vec![self.ask.at("id").clone(), json!({"review":self.grant})]).await.ok()?;
        if !review.yes("approved") || review.at("args") != args || review.at("botId") != self.ask.at("botId") {
            return None;
        }
        self.current()?;
        calendar::create(args).await.ok()
    }

    async fn run(self) {
        let saved = tokio::select! {
            biased;
            () = self.cancel.cancelled() => return,
            result = self.approve() => result,
        };
        let answer = json!({"desktopGrant":self.grant,"ok":saved.is_some(),"result":saved});
        let _ = self.bound.call(ANSWER, vec![self.ask.at("id").clone(), answer]).await;
    }
}
