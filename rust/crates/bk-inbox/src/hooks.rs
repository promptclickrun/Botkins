//! What the other crates take from the Inbox, and what it takes from them: [`bk_core::Inbox`] for the
//! engine, [`bk_teamwork::port::Outside`] for teammates that are outside agents, and
//! [`bk_tasks::links::ExternalWork`] for the Task Board, Pipelines and Workflows. Follows the way
//! `workspace.mjs`, `teamwork.mjs` and `external-work.mjs` reach `ws.inbox`.

use std::{
    fs::Metadata,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms, uuid};
use bk_core::{BoxFuture, Feature, Inbox, Turn, Workspace};
use bk_state::{Message, Run, State};
use bk_tasks::links::ExternalWork;
use bk_teamwork::port::{Outside, Principal};

use crate::{
    blobs::InboxBlobs,
    contract::Origin,
    delivery::{Delivery, READ_AHEAD, new_chat},
    fault::Fault,
    service::{InboxRef, InboxService},
    work::{
        self, Agents, MAX_EXTERNAL_ATTACHMENT_BYTES, MAX_EXTERNAL_ATTACHMENTS, Resource, cancelled_event, check_access, check_task_cycle, clean_file_name,
        is_refusal, media_type, resolve_relay,
    },
};

impl Delivery {
    /// The reference of the request a turn works on, with the provenance its helpers carry.
    fn reference_of(state: &State, turn: &Turn) -> Option<(InboxRef, Option<String>)> {
        let reference = turn.run(state, |run| InboxRef::from_value(run.extra.at("inbox"))).flatten()?;
        let provenance = turn.state().more.get("inboxProvenance").and_then(Value::as_str).map(str::to_owned);
        Some((reference, provenance))
    }
}

impl Inbox for Delivery {
    fn validate(&self, state: &State, turn: &Turn) -> Result<()> {
        let Some((reference, provenance)) = Self::reference_of(state, turn) else { return Ok(()) };
        self.lend(state, || Delivery::validate(self, &reference, provenance.as_deref()))?;
        Ok(())
    }

    fn answer_decision(&self, _ws: &Arc<Workspace>, request: &Value, answer: &Value) -> Result<()> {
        let reference = InboxRef::from_value(request).ok_or_else(|| Error::new("This decision is no longer available."))?;
        Ok(Delivery::answer_decision(self, &reference, answer)?)
    }

    fn recover(&self, _ws: &Arc<Workspace>) {
        if self.enabled() {
            self.recheck_access(None);
        }
    }

    // The JavaScript host shows nothing of the Inbox in the cards of a chat: a question waits in the
    // asks of the person.
    fn waiting_in(&self, _state: &State, _chat: &bk_state::Chat) -> Vec<Value> {
        Vec::new()
    }

    fn resume_message(&self, state: &State, run: &Run, chat: &bk_state::Chat) -> Option<Message> {
        Delivery::resume_message(self, state, run, chat)
    }

    fn request(&self, state: &State, turn: &Turn, wakes: bool) -> Result<String> {
        Delivery::request(self, state, turn, wakes)
    }
}

impl Outside for Delivery {
    fn enabled(&self) -> bool {
        Delivery::enabled(self)
    }

    fn principals(&self) -> Vec<Principal> {
        if !self.enabled() {
            return Vec::new();
        }
        let Ok(principals) = self.agents() else { return Vec::new() };
        principals
            .list_principals()
            .unwrap_or_default()
            .iter()
            .map(|record| Principal { id: js::string(record.at("id")), name: js::string(record.at("profile").at("name")) })
            .collect()
    }

    fn can_request(&self, state: &State, principal: &str, bot: &str, chat: &str) -> bool {
        self.lend(state, || self.service().and_then(|service| service.host.can_request(principal, bot, Some(chat)))).unwrap_or(false)
    }

    fn send(&self, state: &State, principal: &str, bot: &str, origin: Value, text: &str, idempotency_key: &str) -> Result<Value> {
        let origin = Origin {
            chat_id: origin.text("chatId").unwrap_or_default().to_owned(),
            turn_id: origin.text("turnId").unwrap_or_default().to_owned(),
            unattended: origin.truthy("unattended"),
        };
        let input = json!({"version": 1, "type": "request", "text": text, "idempotencyKey": idempotency_key});
        Ok(self.lend(state, || self.service()?.host.send(principal, bot, Some(&origin), &input))?)
    }

    fn delegate(&self, state: &State, turn: &Arc<Turn>, bot: &str) -> Result<Value> {
        let (reference, provenance) = Self::reference_of(state, turn).ok_or_else(|| Error::new("This request can't delegate."))?;
        let next = self.lend(state, || Delivery::delegate(self, &reference, provenance.as_deref(), bot))?;
        Ok(Value::String(next))
    }
}

/// A file that was read before the state was taken: its hash, and a copy to keep it by.
pub(crate) struct Ready {
    modified: SystemTime,
    size: i64,
    sha256: String,
    copy: PathBuf,
}

impl Ready {
    /// Whether the file is still the one that was read.
    fn is(&self, now: &Metadata) -> bool {
        now.len() as i64 == self.size && now.modified().is_ok_and(|modified| modified == self.modified)
    }
}

impl Drop for Ready {
    fn drop(&mut self) {
        if let Some(folder) = self.copy.parent() {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// Keeps files ready for as long as a start takes.
struct ReadAhead {
    delivery: Arc<Delivery>,
    held: Vec<(PathBuf, Arc<Ready>)>,
}

impl Drop for ReadAhead {
    fn drop(&mut self) {
        let mut ready = self.delivery.ready.lock();
        for (path, held) in &self.held {
            // Another start may have read the file again since.
            if ready.get(path).is_some_and(|now| Arc::ptr_eq(now, held)) {
                ready.remove(path);
            }
        }
    }
}

/// Keeps what a board watches for as long as it listens.
struct Watching {
    _principals: crate::principals::Subscription,
    _inbox: crate::service::Listening,
}

impl Delivery {
    fn acknowledge(&self, service: &InboxService, reference: &InboxRef) {
        if let Err(error) = service.host.mark_resumed(reference)
            && !is_refusal(&error)
        {
            tracing::error!("Inbox acknowledge failed: {error}");
        }
    }

    /// What came back for a request: `{ pending, events, revoked }`.
    fn collected(&self, dispatch: &Value) -> Value {
        let nothing = json!({"pending": [], "events": [], "revoked": null});
        let (Some(request), true) = (dispatch.filled("requestId"), Delivery::enabled(self)) else { return nothing };
        let (principal, bot) = (dispatch.text("principalId").unwrap_or_default(), dispatch.text("botId").unwrap_or_default());
        let Ok(service) = self.service() else { return nothing };
        let revoked = |error: &Fault| json!({"pending": [], "events": [], "revoked": error.message()});
        let mut pending = Vec::new();
        for item in service.host.pending().unwrap_or_default() {
            if item.reference.request_id != request || item.reference.principal_id != principal || item.reference.bot_id != bot {
                continue;
            }
            match service.host.validate(&item.reference) {
                Ok(_) => pending.push(item),
                Err(error) if is_refusal(&error) => return revoked(&error),
                Err(error) => {
                    tracing::error!("Inbox collect failed: {error}");
                    return nothing;
                }
            }
        }
        if !pending.is_empty() {
            let events: Vec<Value> = pending.iter().map(|item| item.event.clone()).collect();
            return json!({"pending": pending.iter().map(|item| item.to_value()).collect::<Vec<_>>(), "events": events, "revoked": null});
        }
        // Events that were marked resumed already, or progress that is no wake.
        let (chat, turn) = (dispatch.text("chatId").unwrap_or_default(), dispatch.text("turnId").unwrap_or_default());
        match service.host.update(principal, bot, request, chat, turn) {
            Ok(latest) => json!({"pending": [], "events": latest.into_iter().collect::<Vec<_>>(), "revoked": null}),
            Err(error) if error.inbox_code() == Some("FORBIDDEN") => revoked(&error),
            Err(error) if error.inbox_code() == Some("NOT_FOUND") => {
                // A cancelled request has no origin any more: wait() says whether it was cancelled.
                match service.host.wait(principal, bot, request) {
                    Ok(wait) if wait.text("state") == Some("cancelled") => {
                        json!({"pending": [], "events": [cancelled_event("cancel", request, bot, now_ms())], "revoked": null})
                    }
                    Err(wait) if wait.inbox_code() == Some("FORBIDDEN") => revoked(&wait),
                    _ => json!({"pending": [], "events": [cancelled_event("gone", request, bot, now_ms())], "revoked": null}),
                }
            }
            Err(error) => {
                tracing::error!("Inbox collect failed: {error}");
                nothing
            }
        }
    }

    /// Reads a file for [`Delivery::uploaded`] and keeps a copy of it, whose hash is known then.
    fn read_ahead(&self, path: &Path) -> Option<Ready> {
        let ws = self.ws.upgrade()?;
        let info = std::fs::metadata(path).ok().filter(|info| info.is_file() && info.len() <= MAX_EXTERNAL_ATTACHMENT_BYTES)?;
        let bytes = std::fs::read(path).ok()?;
        let copies = InboxBlobs::new(ws.dir().join(READ_AHEAD).join(uuid()));
        let (sha256, size) = copies.put(&bytes).ok()?;
        Some(Ready { modified: info.modified().ok()?, size, copy: copies.path(&sha256).ok()?, sha256 })
    }

    /// The files the agent may read, as it is given them.
    fn uploaded(&self, principal: &str, bot: &str, files: &[Value]) -> Vec<Value> {
        let (Ok(principals), Ok(service)) = (self.agents(), self.service()) else { return Vec::new() };
        let Ok(policy) = principals.effective_policy(principal) else { return Vec::new() };
        let mut uploaded = Vec::new();
        for file in files {
            if uploaded.len() >= MAX_EXTERNAL_ATTACHMENTS {
                break;
            }
            let Some(path) = file.filled("path") else { continue };
            // A missing or denied file is left out, and no local path is ever shown.
            let Ok(meta) = std::fs::metadata(path) else { continue };
            if !meta.is_file() || meta.len() > MAX_EXTERNAL_ATTACHMENT_BYTES {
                continue;
            }
            let ahead = self.ready.lock().get(Path::new(path)).filter(|ready| ready.is(&meta)).cloned();
            let Some(ready) = ahead.or_else(|| self.read_ahead(Path::new(path)).map(Arc::new)) else { continue };
            if !crate::policy::decide(&policy, principal, "attachment.read", &json!({"id": ready.sha256})).ok {
                continue;
            }
            let given = file.text("name").map(js::trim).filter(|name| !name.is_empty());
            let base =
                given.map(str::to_owned).or_else(|| std::path::Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned())).unwrap_or_default();
            let Some(name) = clean_file_name(&base) else { continue };
            if service.host.place(principal, bot, &ready.sha256, ready.size, &ready.copy).is_err() {
                continue;
            }
            uploaded.push(json!({"name": name, "mediaType": media_type(&name), "sha256": ready.sha256, "sizeBytes": ready.size}));
        }
        uploaded
    }
}

impl ExternalWork for Delivery {
    fn enabled(&self) -> bool {
        Delivery::enabled(self)
    }

    fn watch(&self, changed: Arc<dyn Fn(bool) + Send + Sync>) -> Option<Box<dyn Send + Sync>> {
        if !Delivery::enabled(self) {
            return None;
        }
        let (principals, service) = (Delivery::principals(self).ok()?, self.service().ok()?);
        let access = changed.clone();
        Some(Box::new(Watching { _principals: principals.on_change(move || access(true)), _inbox: service.host.subscribe(move |_| changed(false)) }))
    }

    fn name_of(&self, principal: &str) -> Option<String> {
        if !Delivery::enabled(self) {
            return None;
        }
        let principals = self.agents().ok()?;
        Agents { principals: &principals }.name(principal).ok().flatten()
    }

    fn attribution_of(&self, principal: &str) -> Option<Value> {
        if !Delivery::enabled(self) {
            return None;
        }
        let principals = self.agents().ok()?;
        Agents { principals: &principals }.attribution(principal).ok().flatten()
    }

    fn find_principal(&self, reference: &Value, allow_name: bool) -> Result<Value> {
        if !Delivery::enabled(self) {
            return Ok(Value::Null);
        }
        let principals = self.agents()?;
        let found = Agents { principals: &principals }.find(reference, allow_name).map_err(Error::new)?;
        Ok(found.unwrap_or(Value::Null))
    }

    fn check_access(&self, state: &State, principal: &str, bot: &str, project: Option<&str>, task: &str) -> Result<Value> {
        let principals = self.agents().map_err(|_| Error::new("External agents are not configured on this computer."))?;
        let resource = Resource { kind: "task", id: task, actions: &["read", "write"] };
        check_access(&principals, state, principal, bot, project, Some(&resource)).into_value().map_err(Error::new)
    }

    fn resolve_relay(&self, state: &State, principal: &str, preferred: &[String], project: Option<&str>, task: &str) -> Result<Value> {
        let principals = self.agents().map_err(|_| Error::new("External agents are not configured on this computer."))?;
        let resource = Resource { kind: "task", id: task, actions: &["read", "write"] };
        resolve_relay(&principals, state, principal, preferred, project, Some(&resource)).into_value().map_err(Error::new)
    }

    fn ensure_chat(&self, state: &mut State, existing: Option<&str>, bot: &str, title: &str, project: Option<&str>) -> String {
        let reusable = existing.filter(|id| state.chat(id).is_some_and(|chat| chat.bot_id == bot && chat.bot_ids.is_none() && chat.archived != Some(true)));
        let id = match reusable {
            Some(id) => id.to_owned(),
            None => match new_chat(state, bot, title) {
                Ok(id) => id,
                Err(_) => return String::new(),
            },
        };
        if let Some(chat) = state.chat_mut(&id) {
            if let Some(project) = project
                && chat.project_id.is_none()
            {
                chat.project_id = Some(project.to_owned());
            }
            chat.unread = Some(false);
        }
        id
    }

    fn append_message(&self, state: &mut State, chat: &str, role: &str, text: &str, from: Option<&Value>, meta: Value) {
        if text.is_empty() {
            return;
        }
        let Some(found) = state.chat_mut(chat) else { return };
        let now = now_ms();
        let mut message = Message { role: role.to_owned(), text: Some(text.to_owned()), time: Some(now), ..Message::default() };
        message.extra.insert("id".into(), uuid().into());
        if let Some(from) = from.filter(|from| from.is_object()) {
            message.extra.insert("from".into(), from.clone());
        }
        for (key, value) in meta.as_object().into_iter().flatten() {
            match key.as_str() {
                "role" | "text" | "time" => {}
                _ => {
                    message.extra.insert(key.clone(), value.clone());
                }
            }
        }
        found.messages.push(message);
        found.time = now;
    }

    fn scrub(&self, text: &str) -> String {
        self.ws.upgrade().map_or_else(|| text.to_owned(), |ws| ws.scrub(text))
    }

    fn check_cycle(&self, task: &Value, principal: &str, role: &str) -> Result<()> {
        check_task_cycle(task, principal, role).map_err(Error::new)
    }

    fn check_read_tool(&self, state: &State, _chat: &str, run: &Value, action: &str, resource: &str, project: Option<&str>) -> bool {
        if !run.truthy("inbox") {
            return true;
        }
        if !Delivery::enabled(self) {
            return false;
        }
        let Some(reference) = InboxRef::from_value(run.at("inbox")) else { return false };
        let asked = |action: &str, id: &str| match self.allows(&reference, None, action, id) {
            Ok(allowed) => allowed,
            Err(error) => {
                if !is_refusal(&error) {
                    tracing::error!("Inbox read check failed: {error}");
                }
                false
            }
        };
        self.lend(state, || asked(action, resource) && project.is_none_or(|project| asked("project.read", project)))
    }

    fn send(&self, state: &State, principal: &str, bot: &str, chat: &str, turn: &str, text: &str, key: &str, attachments: &[Value]) -> Result<Value> {
        let origin = Origin { chat_id: chat.to_owned(), turn_id: turn.to_owned(), unattended: true };
        let mut input = json!({"version": 1, "type": "request", "text": text, "idempotencyKey": key});
        if !attachments.is_empty() {
            input.put("attachments", Value::Array(attachments.to_vec()));
        }
        Ok(self.lend(state, || self.service()?.host.send(principal, bot, Some(&origin), &input))?)
    }

    fn cancel(&self, dispatch: &Value) -> bool {
        let (Some(request), Some(principal), Some(bot), Some(chat)) =
            (dispatch.filled("requestId"), dispatch.filled("principalId"), dispatch.filled("botId"), dispatch.filled("chatId"))
        else {
            return false;
        };
        if !Delivery::enabled(self) {
            return false;
        }
        let input = json!({"version": 1, "type": "cancel", "requestId": request, "idempotencyKey": format!("cancel:{request}")});
        match self.service().and_then(|service| service.host.cancel(principal, bot, chat, &input)) {
            Ok(_) => true,
            Err(error) => {
                if !is_refusal(&error) {
                    tracing::error!("Inbox cancel failed: {error}");
                }
                false
            }
        }
    }

    fn collect(&self, state: &State, dispatch: &Value) -> Value {
        self.lend(state, || self.collected(dispatch))
    }

    fn ack_pending(&self, state: &State, pending: &[Value]) {
        if pending.is_empty() || !Delivery::enabled(self) {
            return;
        }
        self.lend(state, || {
            let Ok(service) = self.service() else { return };
            for item in pending {
                let Some(reference) = InboxRef::from_value(item.at("ref")) else { continue };
                self.acknowledge(&service, &reference);
            }
        });
    }

    fn ack_settled(&self, state: &State, request_ids: &[String]) {
        if request_ids.is_empty() || !Delivery::enabled(self) {
            return;
        }
        self.lend(state, || {
            let Ok(service) = self.service() else { return };
            for item in service.host.pending().unwrap_or_default() {
                if request_ids.contains(&item.reference.request_id) {
                    self.acknowledge(&service, &item.reference);
                }
            }
        });
    }

    fn ready_attachments(&self, files: &[Value]) -> Option<Box<dyn Send + Sync>> {
        let paths = files.iter().take(MAX_EXTERNAL_ATTACHMENTS).filter_map(|file| file.filled("path")).map(PathBuf::from);
        let mut held = Vec::new();
        for path in paths {
            let Some(ready) = self.read_ahead(&path).map(Arc::new) else { continue };
            self.ready.lock().insert(path.clone(), ready.clone());
            held.push((path, ready));
        }
        Some(Box::new(ReadAhead { delivery: self.me()?, held }))
    }

    fn upload_attachments(&self, state: &State, principal: &str, bot: &str, files: &[Value]) -> Vec<Value> {
        if files.is_empty() || !Delivery::enabled(self) {
            return Vec::new();
        }
        self.lend(state, || self.uploaded(principal, bot, files))
    }

    fn parse_verdict(&self, reply: &str, bot_name: &str) -> Value {
        work::parse_verdict(&Value::String(reply.to_owned()), bot_name)
    }

    fn strip_mention(&self, text: &str, bot_name: &str) -> String {
        work::strip_mention(&Value::String(text.to_owned()), bot_name)
    }

    fn format_prompt(&self, name: &str, body: &str) -> String {
        work::format_prompt(name, body)
    }

    fn is_terminal(&self, state: &str) -> bool {
        work::is_terminal(state)
    }
}

impl Feature for Delivery {
    fn start(&self, _ws: &Arc<Workspace>) {
        if self.enabled() {
            self.recheck_access(None);
        }
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        // The state is held: the Inbox forgets these chats a moment later.
        if let Some(me) = self.me() {
            let chats = chats.to_vec();
            self.run_later(move || me.remove_chats(&chats));
        }
    }

    fn access_changed(&self, _ws: &Arc<Workspace>) {
        if let Some(me) = self.me() {
            self.run_later(move || me.recheck_access(None));
        }
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.close();
        Box::pin(async {})
    }
}
