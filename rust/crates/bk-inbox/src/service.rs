//! The Inbox service: the API an outside agent reaches a bot's Inbox by, and the API the host uses to
//! take what waits there. Follows `external-inbox/service.mjs`. Everything is checked again each time
//! against the principal's current policy, so a change or revocation applies to the very next call.
//!
//! The JavaScript runs on one thread, so a call there is never cut in two by another. A gate that the
//! same thread can enter again gives the calls here the same property ([`Inner::alone`]).

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::SystemTime,
};

use bk_base::{Json, Value, js, json, uuid};
use parking_lot::{Mutex, ReentrantMutex};

use crate::{
    bindings::{self, Binding, Round},
    blobs::InboxBlobs,
    contract::{self, Command, Context, Origin, Side},
    fault::{Done, Fault},
    policy::{Decision, decide},
    principals::{self, Caller, Clock, Principals},
    routes,
    store::InboxStore,
    util::sha256_hex,
    webhooks::{Subscription, Webhooks},
};

pub const INBOX_DB: &str = "external-inbox.db";

/// Turns a refusal into the error it is told as.
pub fn check(decision: Decision) -> Done<Decision> {
    if decision.ok { Ok(decision) } else { Err(Fault::inbox("FORBIDDEN", decision.reason)) }
}

fn missing() -> Fault {
    Fault::inbox("NOT_FOUND", "Inbox item not found.")
}

/// Whether a message starts by naming `name` (`@name`), as a person starts a message to someone.
pub fn mentioned(text: &str, name: &str) -> bool {
    let target = format!("@{}", name.to_lowercase());
    let input = js::trim_start(text).to_lowercase();
    match input.strip_prefix(&target) {
        None => false,
        Some(rest) => rest.chars().next().is_none_or(|next| js::is_space(next) || ",:;.!?".contains(next)),
    }
}

/// The name of a bot, when there is one by this id.
pub type BotName = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// What a chat allows (`grant(action, id)` asks the principal's policy about one more thing).
pub type Grant<'a> = &'a dyn Fn(&str, &str) -> Done<Decision>;
/// Whether a chat is still open to a principal's work: `(chatId, botId, grant)`.
pub type ChatAccess = Arc<dyn Fn(&str, &str, Grant<'_>) -> Done<Decision> + Send + Sync>;
/// Runs one call of the service with everything in hand that `bot_name` and `chat_access` ask for.
pub type Around = Arc<dyn Fn(&mut dyn FnMut()) + Send + Sync>;

/// Everything the service needs from its host.
pub struct ServiceOptions {
    pub data_dir: PathBuf,
    pub principals: Arc<Principals>,
    pub bot_name: BotName,
    pub chat_access: Option<ChatAccess>,
    /// Some callers have the host's state and then come here. A call that came here first and then
    /// asked for the state would wait for them while they wait for it, so what the host asks of its
    /// state is taken before the gate. Nothing for a host without such a lock.
    pub around: Option<Around>,
    pub now: Clock,
}

/// Something happened in an Inbox.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub principal_id: String,
    pub bot_id: String,
    /// The event it made; none when a conversation was removed.
    pub event_id: Option<String>,
    pub cancelled_request_id: Option<String>,
}

type NoticeListener = Arc<dyn Fn(&Notice) + Send + Sync>;
type AccessListener = Arc<dyn Fn(Option<&str>) + Send + Sync>;

/// Names an Inbox event for the host: who, which bot, which request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InboxRef {
    pub principal_id: String,
    pub bot_id: String,
    pub event_id: String,
    pub request_id: String,
    pub conversation_id: String,
    pub thread_id: String,
    pub request_message_id: String,
}

impl InboxRef {
    /// A reference from its JSON. One that lacks a field names nothing.
    pub fn from_value(value: &Value) -> Option<Self> {
        let field = |key: &str| value.text(key).map(str::to_owned);
        Some(Self {
            principal_id: field("principalId")?,
            bot_id: field("botId")?,
            event_id: field("eventId")?,
            request_id: field("requestId")?,
            conversation_id: field("conversationId")?,
            thread_id: field("threadId")?,
            request_message_id: field("requestMessageId")?,
        })
    }

    pub fn to_value(&self) -> Value {
        json!({
            "principalId": self.principal_id, "botId": self.bot_id, "eventId": self.event_id, "requestId": self.request_id,
            "conversationId": self.conversation_id, "threadId": self.thread_id, "requestMessageId": self.request_message_id,
        })
    }
}

/// An attachment read back.
#[derive(Clone, Debug)]
pub struct Attachment {
    pub name: String,
    pub media_type: String,
    pub bytes: Vec<u8>,
}

/// An attachment that was found and may be read, for when nothing is held any more.
struct Filed {
    name: String,
    media_type: String,
    sha256: String,
    blobs: InboxBlobs,
}

impl Filed {
    fn read(self) -> Done<Attachment> {
        Ok(Attachment { bytes: self.blobs.read(&self.sha256)?, name: self.name, media_type: self.media_type })
    }
}

/// What goes with a command.
#[derive(Default)]
struct Given<'a> {
    provenance: Option<&'a str>,
    binding: Option<&'a Binding>,
    outcome: Option<&'a str>,
    /// The attachments whose bytes are here and match ([`Inner::intact`]).
    intact: HashSet<String>,
}

/// What `validate` found out about a reference.
#[derive(Clone, Debug)]
pub struct Validated {
    pub event: Value,
    pub provenance: Option<String>,
    pub lease_id: Option<String>,
    pub local_only: bool,
    pub status: Value,
    pub can_reply: bool,
}

/// Work that waits for the host.
#[derive(Clone, Debug)]
pub struct Work {
    pub origin: Value,
    pub lease_id: Option<String>,
    pub lease_expires_at: Option<i64>,
    pub state: String,
    pub event: Value,
    pub reference: InboxRef,
    pub chat_id: Option<String>,
}

impl Work {
    /// `{ origin, leaseId, leaseExpiresAt, state, event, ref, chatId }`.
    pub fn to_value(&self) -> Value {
        json!({
            "origin": self.origin, "leaseId": self.lease_id, "leaseExpiresAt": self.lease_expires_at, "state": self.state,
            "event": self.event, "ref": self.reference.to_value(), "chatId": self.chat_id,
        })
    }
}

struct Inner {
    data_dir: PathBuf,
    principals: Arc<Principals>,
    bot_name: BotName,
    chat_access: Option<ChatAccess>,
    around: Option<Around>,
    store: Arc<InboxStore>,
    webhooks: Webhooks,
    gate: ReentrantMutex<()>,
    /// Attachments whose bytes were seen to match their hash, with the size and time their file had.
    sound: Mutex<HashMap<PathBuf, (u64, SystemTime)>>,
    listeners: Mutex<Vec<(u64, NoticeListener)>>,
    access_listeners: Mutex<Vec<(u64, AccessListener)>>,
    next_listener: std::sync::atomic::AtomicU64,
    subscriptions: Mutex<Vec<principals::Subscription>>,
}

/// The Inbox service of one data folder.
pub struct InboxService {
    pub external: External,
    pub host: Host,
    inner: Arc<Inner>,
}

/// The API outside agents use.
#[derive(Clone)]
pub struct External {
    inner: Arc<Inner>,
}

/// The API the host uses.
#[derive(Clone)]
pub struct Host {
    inner: Arc<Inner>,
}

/// Keeps a listener until it is dropped.
pub struct Listening {
    inner: Weak<Inner>,
    id: u64,
    access: bool,
}

impl Drop for Listening {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            if self.access {
                inner.access_listeners.lock().retain(|(id, _)| *id != self.id);
            } else {
                inner.listeners.lock().retain(|(id, _)| *id != self.id);
            }
        }
    }
}

/// How many attachments are remembered as sound.
const MAX_SOUND: usize = 1024;

/// Where an attachment is, with its size and when it was written.
fn stamp_of(blobs: &InboxBlobs, sha256: &str) -> Option<(PathBuf, (u64, SystemTime))> {
    let path = blobs.path(sha256).ok()?;
    let info = std::fs::metadata(&path).ok().filter(std::fs::Metadata::is_file)?;
    Some((path, (info.len(), info.modified().ok()?)))
}

fn thread_context(ctx: &Context) -> Value {
    json!({"botId": ctx.bot_id, "threadPrincipalId": ctx.principal_id})
}

impl Inner {
    /// Runs `work` with no other call in between: the host's state first, then the gate, in this order everywhere.
    /// While it runs nobody can change the workspace, so it does nothing that takes long: the bytes of an attachment
    /// are hashed, written and read before or after it.
    fn alone<T>(&self, work: impl FnOnce() -> T) -> T {
        let (mut work, mut done) = (Some(work), None);
        let mut run = || {
            let _gate = self.gate.lock();
            done = work.take().map(|work| work());
        };
        match &self.around {
            Some(around) => around(&mut run),
            None => run(),
        }
        done.expect("the work was run")
    }

    fn context(principal_id: &str, bot_id: &str) -> Done<Context> {
        Context::new(principal_id, bot_id, Side::Bot, None)
    }

    fn blobs(&self, ctx: &Context, actor: &str) -> InboxBlobs {
        InboxBlobs::new(self.data_dir.join("external-inbox-files").join(sha256_hex(&ctx.scope)).join(actor))
    }

    fn external_context(&self, user: &Caller, bot_id: &str, write: bool) -> Done<Context> {
        let thread = json!({"botId": bot_id, "threadPrincipalId": user.principal_id()});
        check(self.principals.authorize(user, if write { "thread.write" } else { "thread.read" }, &thread)?)?;
        if !write {
            check(self.principals.may_receive(user.principal_id(), bot_id)?)?;
        }
        if (self.bot_name)(bot_id).is_none() {
            return Err(missing());
        }
        Context::new(user.principal_id(), bot_id, Side::External, None)
    }

    fn host_context(&self, principal_id: &str, bot_id: &str) -> Done<Context> {
        check(self.principals.may_receive(principal_id, bot_id)?)?;
        if (self.bot_name)(bot_id).is_none() {
            return Err(missing());
        }
        Self::context(principal_id, bot_id)
    }

    fn outbound_access(&self, principal_id: &str, bot_id: &str, needs_reply: bool, chat_id: Option<&str>) -> Done<Decision> {
        if (self.bot_name)(bot_id).is_none() {
            return Ok(Decision::refused("unavailable", "This bot is no longer available."));
        }
        let receive = self.principals.may_receive(principal_id, bot_id)?;
        if !receive.ok {
            return Ok(receive);
        }
        let policy = self.principals.effective_policy(principal_id)?;
        if let (Some(chat_id), Some(chat_access)) = (chat_id.filter(|id| !id.is_empty()), &self.chat_access) {
            let grant = |action: &str, id: &str| -> Done<Decision> { Ok(decide(&policy, principal_id, action, &json!({"id": id}))) };
            let access = chat_access(chat_id, bot_id, &grant)?;
            if !access.ok {
                return Ok(access);
            }
        }
        let view = decide(&policy, principal_id, "bot.view", &json!({"botId": bot_id}));
        Ok(if view.ok && needs_reply { decide(&policy, principal_id, "bot.send", &json!({"botId": bot_id})) } else { view })
    }

    fn resource(&self, ctx: &Context, action: &str, id: &str) -> Done<()> {
        let policy = self.principals.effective_policy(&ctx.principal_id)?;
        check(decide(&policy, &ctx.principal_id, action, &json!({"id": id})))?;
        Ok(())
    }

    fn can_deliver(&self, provenance: &str, event_type: &str, conversation_id: &str, bot_id: &str) -> Done<Decision> {
        let send = self.principals.recheck(provenance, "bot.send", &json!({"botId": bot_id}))?;
        if !send.ok {
            return Ok(send);
        }
        let origin_chat = self.store.with_db(|db| routes::origin_chat(db, conversation_id))?;
        if let Some(id) = origin_chat {
            let principal = self.principals.read_provenance(provenance).ok_or_else(|| Fault::Internal("Provenance can't be read.".into()))?;
            let access = self.outbound_access(&principal.principal_id, bot_id, true, Some(&id))?;
            if !access.ok || event_type != "request" {
                return Ok(access);
            }
            return self.principals.recheck(provenance, "chat.write", &json!({"id": id}));
        }
        let bound = self.store.with_db(|db| routes::chat_of(db, conversation_id))?;
        let (Some(bound), Some(chat_access)) = (bound, &self.chat_access) else { return Ok(send) };
        let grant = |action: &str, target: &str| self.principals.recheck(provenance, action, &json!({"id": target}));
        chat_access(&bound, bot_id, &grant)
    }

    /// Keeps attachment bytes. `enter` checks the caller's access and gives their context. It is asked before the bytes are
    /// written and again after: access that was taken away meanwhile gets a refusal. Bytes are kept under their hash, and
    /// only an event that names them gives them to anyone, so those of a refused upload are nobody's.
    fn upload(&self, enter: impl Fn() -> Done<Context>, bytes: &[u8]) -> Done<(String, i64)> {
        let ctx = self.alone(&enter)?;
        let sha256 = sha256_hex(bytes);
        let action = if ctx.actor == Side::External { "attachment.write" } else { "attachment.read" };
        self.resource(&ctx, action, &sha256)?;
        let blobs = self.blobs(&ctx, ctx.actor.as_str());
        let kept = blobs.keep(sha256, bytes)?;
        self.found_sound(&blobs, &kept.0);
        self.resource(&self.alone(&enter)?, action, &kept.0)?;
        Ok(kept)
    }

    /// The attachments of a command whose bytes are here and match. A command that can't be read has none: it is refused later.
    fn intact(&self, principal_id: &str, bot_id: &str, actor: Side, input: &Value) -> HashSet<String> {
        let (Ok(ctx), Ok(cmd)) = (Context::new(principal_id, bot_id, actor, None), contract::command(input)) else { return HashSet::new() };
        let blobs = self.blobs(&ctx, actor.as_str());
        let names = cmd.attachments().iter().filter_map(|file| file.text("sha256"));
        names.filter(|sha256| self.is_sound(&blobs, sha256)).map(str::to_owned).collect()
    }

    /// Whether the bytes are here and match. A file is read once, and again when it changed.
    fn is_sound(&self, blobs: &InboxBlobs, sha256: &str) -> bool {
        let Some((path, stamp)) = stamp_of(blobs, sha256) else { return false };
        if self.sound.lock().get(&path) == Some(&stamp) {
            return true;
        }
        let sound = blobs.read(sha256).is_ok();
        if sound {
            self.found_sound(blobs, sha256);
        }
        sound
    }

    fn found_sound(&self, blobs: &InboxBlobs, sha256: &str) {
        let Some((path, stamp)) = stamp_of(blobs, sha256) else { return };
        let mut sound = self.sound.lock();
        if sound.len() >= MAX_SOUND {
            sound.clear();
        }
        sound.insert(path, stamp);
    }

    fn attachment(&self, ctx: &Context, event_id: &str, attachment_id: &str, request_id: Option<&str>) -> Done<Filed> {
        let row = self.store.with_db(|db| routes::event(db, &ctx.scope, event_id))?;
        let Some(row) = row.filter(|row| request_id.is_none_or(|id| row.event.text("requestId") == Some(id))) else { return Err(missing()) };
        let event = &row.event;
        let file = event.at("message").list("attachments").iter().find(|file| file.text("attachmentId") == Some(attachment_id)).ok_or_else(missing)?;
        if let Some(provenance) = &row.provenance {
            check(self.principals.recheck(provenance, "bot.send", &thread_context(ctx))?)?;
        }
        let sender = event.at("sender").text("kind").unwrap_or_default();
        let action = if ctx.actor == Side::Bot && sender == "external" { "attachment.write" } else { "attachment.read" };
        self.resource(ctx, action, file.text("sha256").unwrap_or_default())?;
        self.resource(ctx, action, file.text("attachmentId").unwrap_or_default())?;
        let field = |key: &str| file.text(key).unwrap_or_default().to_owned();
        Ok(Filed { name: field("name"), media_type: field("mediaType"), sha256: field("sha256"), blobs: self.blobs(ctx, sender) })
    }

    fn mutate(&self, ctx: &Context, cmd: &Command, given: Given<'_>) -> Done<Value> {
        let Given { provenance, binding, outcome, intact } = given;
        self.alone(|| {
            let text = cmd.text().unwrap_or_default();
            if cmd.choices().is_some() {
                if ctx.actor != Side::External || binding.is_some() || js::len(text) > 500 || !cmd.attachments().is_empty() {
                    return Err(Fault::inbox("INVALID_INPUT", "Send a short decision with no attachments."));
                }
                check(self.outbound_access(&ctx.principal_id, &ctx.bot_id, true, None)?)?;
            }
            if !text.is_empty() {
                let name = if ctx.actor == Side::External {
                    (self.bot_name)(&ctx.bot_id)
                } else {
                    self.principals.message_from(&ctx.principal_id, None)?.and_then(|from| from.text("name").map(str::to_owned))
                };
                let name = name.filter(|name| !name.is_empty()).ok_or_else(missing)?;
                if !mentioned(text, &name) {
                    return Err(Fault::inbox("INVALID_INPUT", format!("Start the message with @{name}.")));
                }
            }
            for file in cmd.attachments() {
                let sha = file.text("sha256").unwrap_or_default();
                self.resource(ctx, if ctx.actor == Side::External { "attachment.write" } else { "attachment.read" }, sha)?;
                let blobs = self.blobs(ctx, ctx.actor.as_str());
                if !blobs.has(sha, file.whole("sizeBytes").unwrap_or(-1))? {
                    return Err(Fault::inbox("INVALID_INPUT", "Upload each attachment before sending it."));
                }
                if !intact.contains(sha) {
                    return Err(missing());
                }
            }
            let mut appended = false;
            let result = self.store.mutate(
                ctx,
                &cmd.value,
                Some(&mut |receipt| {
                    if let Some(binding) = binding {
                        self.store.with_db(|db| bindings::bind(db, &ctx.scope, receipt, binding))?;
                    }
                    if let Some(outcome) = outcome {
                        self.store.with_db(|db| {
                            bindings::answer(db, receipt.text("requestId").unwrap_or_default(), outcome, receipt.text("eventId").unwrap_or_default())
                        })?;
                    }
                    if let Some(provenance) = provenance {
                        let conversation = receipt.text("conversationId").unwrap_or_default();
                        check(self.can_deliver(provenance, cmd.kind(), conversation, &ctx.bot_id)?)?;
                        self.store.with_db(|db| routes::record(db, receipt.text("eventId").unwrap_or_default(), provenance))?;
                        // Later grants must not turn a one-way submission into a request for a reply.
                        if cmd.kind() == "request" && !self.outbound_access(&ctx.principal_id, &ctx.bot_id, false, None)?.ok {
                            self.store.with_db(|db| routes::keep_local(db, receipt.text("requestId").unwrap_or_default()))?;
                        }
                    }
                    if let Some(origin) = &ctx.origin {
                        self.store.with_db(|db| routes::bind(db, receipt.text("conversationId").unwrap_or_default(), &origin.chat_id))?;
                    }
                    appended = true;
                    Ok(())
                }),
            )?;
            if appended {
                self.notify(ctx, result.text("eventId"), (cmd.kind() == "cancel").then(|| cmd.request_id()));
            }
            Ok(result)
        })
    }

    fn notify(&self, ctx: &Context, event_id: Option<&str>, cancelled_request_id: Option<&str>) {
        let notice = Notice {
            principal_id: ctx.principal_id.clone(),
            bot_id: ctx.bot_id.clone(),
            event_id: event_id.map(str::to_owned),
            cancelled_request_id: cancelled_request_id.map(str::to_owned),
        };
        let listeners: Vec<NoticeListener> = self.listeners.lock().iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(&notice))).is_err() {
                tracing::error!("Inbox notification failed");
            }
        }
    }

    fn access_changed(&self, removed_conversation_id: Option<&str>) {
        self.alone(|| {
            if let Err(error) = self.webhooks.recheck() {
                tracing::error!(code = error.inbox_code().unwrap_or("INTERNAL"), "Inbox webhook recheck failed");
            }
            let listeners: Vec<AccessListener> = self.access_listeners.lock().iter().map(|(_, listener)| listener.clone()).collect();
            for listener in listeners {
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(removed_conversation_id))).is_err() {
                    tracing::error!("Inbox access change failed");
                }
            }
        })
    }

    fn validate(&self, reference: &InboxRef) -> Done<Validated> {
        if (self.bot_name)(&reference.bot_id).is_none() {
            return Err(missing());
        }
        let ctx = Self::context(&reference.principal_id, &reference.bot_id)?;
        let row = self.store.with_db(|db| routes::event(db, &ctx.scope, &reference.event_id))?;
        let row = row
            .filter(|row| {
                row.provenance.is_some()
                    && row.event.text("requestId") == Some(reference.request_id.as_str())
                    && row.event.text("threadId") == Some(reference.thread_id.as_str())
                    && row.event.text("conversationId") == Some(reference.conversation_id.as_str())
            })
            .ok_or_else(missing)?;
        let provenance = row.provenance.clone().unwrap_or_default();
        check(self.can_deliver(&provenance, row.event.text("type").unwrap_or_default(), &reference.conversation_id, &reference.bot_id)?)?;
        let status = self.store.wait(&ctx, &reference.request_id)?;
        if status.text("state") == Some("cancelled") {
            return Err(Fault::inbox("INVALID_STATE", "The request was cancelled."));
        }
        let can_reply = status.text("requestedBy") == Some("external")
            && !row.local_only
            && self.outbound_access(&reference.principal_id, &reference.bot_id, false, None)?.ok;
        Ok(Validated { event: row.event, provenance: row.provenance, lease_id: row.lease_id, local_only: row.local_only, status, can_reply })
    }

    fn eligible(&self, item: &routes::Pending) -> Done<bool> {
        let event = &item.event;
        let sender = event.at("sender").text("id").unwrap_or_default();
        let conversation = event.text("conversationId").unwrap_or_default();
        if (self.bot_name)(&item.bot_id).is_some()
            && self.can_deliver(&item.provenance, event.text("type").unwrap_or_default(), conversation, &item.bot_id)?.ok
            && (event.at("message").get("choices").is_none_or(|choices| !bk_base::json::truthy(choices))
                || self.outbound_access(sender, &item.bot_id, true, None)?.ok)
        {
            return Ok(true);
        }
        // A filter alone would revive this work if the owner restored access.
        let ctx = Self::context(sender, &item.bot_id)?;
        if bk_base::json::truthy(&item.origin) {
            self.store.discard_resume(&ctx, event.text("eventId").unwrap_or_default())?;
        } else if let Some(event_id) = self.store.retire_inbound(&ctx, event.text("requestId").unwrap_or_default())? {
            self.notify(&ctx, Some(&event_id), None);
        }
        Ok(false)
    }

    fn recheck_waits(&self, only_scope: Option<&str>) -> Done<bool> {
        let mut changed = false;
        // An unanswered request has no reply event to recheck. Cancel it as the original bot.
        for wait in self.store.with_db(routes::open_waits)? {
            if only_scope.is_some_and(|scope| scope != wait.scope) {
                continue;
            }
            let (principal_id, bot_id) = contract::parse_scope(&wait.scope);
            if self.outbound_access(&principal_id, &bot_id, true, wait.chat_id.as_deref())?.ok {
                continue;
            }
            let cancel = contract::command(&json!({"version": 1, "type": "cancel", "requestId": wait.request_id, "idempotencyKey": uuid()}))?;
            let ctx = Self::context(&principal_id, &bot_id)?;
            match self.mutate(&ctx, &cancel, Given::default()) {
                Ok(_) => changed = true,
                // A concurrent terminal event or deletion may already have settled this request.
                Err(error) if error.is_inbox(&["INVALID_STATE", "NOT_FOUND"]) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(changed)
    }

    fn recheck_pending(&self) -> Done<bool> {
        self.alone(|| {
            let mut changed = self.recheck_waits(None)?;
            for item in self.store.with_db(routes::pending)? {
                if !self.eligible(&item)? {
                    changed = true;
                }
            }
            Ok(changed)
        })
    }
}

impl External {
    fn inner(&self) -> &Inner {
        &self.inner
    }

    /// Subscribes a webhook target to a thread or to the whole Inbox.
    pub fn subscribe_webhook(&self, user: &Caller, bot_id: &str, options: &Value, target: &str) -> Done<String> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            let provenance = inner.principals.provenance_for(user, None)?;
            inner.webhooks.add(&ctx, options, &provenance, target)
        })
    }

    /// Removes a subscription of this principal.
    pub fn unsubscribe_webhook(&self, user: &Caller, subscription_id: &str) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            let row = inner.webhooks.get(subscription_id)?.filter(|row| row.principal_id == user.principal_id()).ok_or_else(missing)?;
            inner.external_context(user, &row.bot_id, false)?;
            inner.webhooks.remove(subscription_id)
        })
    }

    /// A remote task the bot asked of this agent was rejected or canceled by the agent.
    pub fn end_remote(&self, user: &Caller, bot_id: &str, request_id: &str, lease_id: &str, outcome: &str) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, true)?;
            inner.external_context(user, bot_id, false)?;
            inner.recheck_waits(Some(&ctx.scope))?;
            let provenance = inner.principals.provenance_for(user, Some(bot_id))?;
            let event_id = inner.store.end_remote(&ctx, request_id, lease_id, outcome, |id| inner.store.with_db(|db| routes::record(db, id, &provenance)))?;
            inner.notify(&ctx, Some(&event_id), (outcome == "canceled").then_some(request_id));
            Ok(())
        })
    }

    /// The rounds of an A2A task.
    pub fn rounds(&self, user: &Caller, bot_id: &str, task_id: &str) -> Done<Vec<Round>> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            inner.store.with_db(|db| bindings::rounds(db, &ctx.scope, task_id))
        })
    }

    /// Makes a request from an A2A message, and tells the task it belongs to.
    pub fn a2a_request(&self, user: &Caller, bot_id: &str, input: &Value, binding: &Binding) -> Done<String> {
        let inner = self.inner();
        let intact = inner.intact(user.principal_id(), bot_id, Side::External, input);
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, true)?;
            let reading = inner.external_context(user, bot_id, false)?;
            let cmd = contract::command(input)?;
            if cmd.kind() != "request" {
                return Err(Fault::inbox("INVALID_INPUT", "Expected a request."));
            }
            let prior = inner.store.with_db(|db| bindings::message(db, &reading.scope, &binding.message_id))?;
            if let Some((task_id, request_id)) = prior {
                let prior_task = (request_id != task_id).then_some(task_id);
                if prior_task != binding.task_id {
                    return Err(Fault::inbox("IDEMPOTENCY_CONFLICT", "Message belongs to another task."));
                }
            }
            let provenance = inner.principals.provenance_for(user, Some(bot_id))?;
            let receipt = inner.mutate(&ctx, &cmd, Given { provenance: Some(&provenance), binding: Some(binding), intact, ..Given::default() })?;
            inner.store.with_db(|db| bindings::lookup(db, receipt.text("requestId").unwrap_or_default()))?.ok_or_else(missing)
        })
    }

    /// Cancels a task that waits for input.
    pub fn cancel_input(&self, user: &Caller, bot_id: &str, request_id: &str) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, true)?;
            inner.external_context(user, bot_id, false)?;
            inner.store.with_db(|db| bindings::cancel(db, &ctx.scope, request_id))
        })
    }

    /// Takes one command from an agent.
    pub fn mutate(&self, user: &Caller, bot_id: &str, input: &Value) -> Done<Value> {
        let inner = self.inner();
        let intact = inner.intact(user.principal_id(), bot_id, Side::External, input);
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, true)?;
            let cmd = contract::command(input)?;
            if cmd.kind() != "request" && cmd.kind() != "cancel" {
                check(inner.principals.may_receive(&ctx.principal_id, bot_id)?)?;
            }
            let provenance = inner.principals.provenance_for(user, Some(bot_id))?;
            match inner.mutate(&ctx, &cmd, Given { provenance: Some(&provenance), intact, ..Given::default() }) {
                Err(error) if cmd.kind() != "request" && error.is_inbox(&["FORBIDDEN"]) => {
                    inner.recheck_waits(Some(&ctx.scope))?;
                    Err(error)
                }
                other => other,
            }
        })
    }

    pub fn get(&self, user: &Caller, bot_id: &str, request_id: &str) -> Done<Value> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            inner.store.get(&ctx, request_id)
        })
    }

    pub fn read(&self, user: &Caller, bot_id: &str, options: &Value) -> Done<Value> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            inner.store.read(&ctx, options)
        })
    }

    /// The requests the bot made of this agent that wait for it.
    pub fn available(&self, user: &Caller, bot_id: &str, options: &Value) -> Done<Vec<Value>> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            inner.recheck_waits(Some(&ctx.scope))?;
            inner.store.available(&ctx, options)
        })
    }

    /// Keeps attachment bytes until a message names them.
    pub fn upload(&self, user: &Caller, bot_id: &str, bytes: &[u8]) -> Done<(String, i64)> {
        let inner = self.inner();
        inner.upload(|| inner.external_context(user, bot_id, true), bytes)
    }

    /// An attachment of an event the agent may read.
    pub fn attachment(&self, user: &Caller, bot_id: &str, event_id: &str, attachment_id: &str) -> Done<Attachment> {
        let inner = self.inner();
        let filed = inner.alone(|| {
            let ctx = inner.external_context(user, bot_id, false)?;
            inner.attachment(&ctx, event_id, attachment_id, None)
        })?;
        filed.read()
    }
}

impl Host {
    fn inner(&self) -> &Inner {
        &self.inner
    }

    /// The webhook subscriptions, for the delivery that pushes to them.
    pub fn webhooks(&self) -> &Webhooks {
        &self.inner.webhooks
    }

    /// The store, for the parts that read the same events.
    pub fn store(&self) -> &Arc<InboxStore> {
        &self.inner.store
    }

    pub fn recheck_pending(&self) -> Done<bool> {
        self.inner().recheck_pending()
    }

    pub fn recheck(&self) -> Done<()> {
        self.inner().recheck_pending()?;
        self.inner().access_changed(None);
        Ok(())
    }

    /// Whether a bot may now ask this principal, from this chat.
    pub fn can_request(&self, principal_id: &str, bot_id: &str, chat_id: Option<&str>) -> Done<bool> {
        let inner = self.inner();
        Ok((inner.bot_name)(bot_id).is_some() && inner.outbound_access(principal_id, bot_id, true, chat_id)?.ok)
    }

    /// A bot asks an outside agent something, from a chat turn.
    pub fn send(&self, principal_id: &str, bot_id: &str, origin: Option<&Origin>, input: &Value) -> Done<Value> {
        let inner = self.inner();
        let intact = inner.intact(principal_id, bot_id, Side::Bot, input);
        inner.alone(|| {
            check(inner.outbound_access(principal_id, bot_id, true, origin.map(|origin| origin.chat_id.as_str()))?)?;
            if (inner.bot_name)(bot_id).is_none() {
                return Err(missing());
            }
            let cmd = contract::command(input)?;
            let (true, Some(origin)) = (cmd.kind() == "request", origin) else { return Err(Fault::inbox("INVALID_INPUT", "Send a request from a chat turn.")) };
            let ctx = Context::new(principal_id, bot_id, Side::Bot, Some(origin.clone()))?;
            inner.mutate(&ctx, &cmd, Given { intact, ..Given::default() })
        })
    }

    /// A bot cancels a request it made from a chat.
    pub fn cancel(&self, principal_id: &str, bot_id: &str, chat_id: &str, input: &Value) -> Done<Value> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.host_context(principal_id, bot_id)?;
            let cmd = contract::command(input)?;
            if cmd.kind() != "cancel" {
                return Err(missing());
            }
            let status = inner.store.get(&ctx, cmd.request_id())?;
            let chat = inner.store.with_db(|db| routes::chat_of(db, status.text("conversationId").unwrap_or_default()))?;
            if chat.as_deref() != Some(chat_id) {
                return Err(missing());
            }
            inner.mutate(&ctx, &cmd, Given::default())
        })
    }

    /// Whether a request is part of an A2A task.
    pub fn is_a2a(&self, reference: &InboxRef) -> Done<bool> {
        Ok(self.inner().store.with_db(|db| bindings::lookup(db, &reference.request_id))?.is_some())
    }

    /// The host answers a request an outside agent made (claim, renew, acknowledge, reply, complete, fail).
    pub fn respond(&self, reference: &InboxRef, input: &Value, outcome: Option<&str>) -> Done<Value> {
        let inner = self.inner();
        let intact = inner.intact(&reference.principal_id, &reference.bot_id, Side::Bot, input);
        inner.alone(|| {
            let validated = inner.validate(reference)?;
            let cmd = contract::command(input)?;
            if validated.status.text("requestedBy") != Some("external") || cmd.request_id() != reference.request_id {
                return Err(missing());
            }
            if (cmd.text().is_some_and(|text| !text.is_empty()) || !cmd.attachments().is_empty()) && !validated.can_reply {
                return Err(Fault::inbox("FORBIDDEN", "This request cannot receive a reply."));
            }
            let ctx = Inner::context(&reference.principal_id, &reference.bot_id)?;
            inner.mutate(&ctx, &cmd, Given { outcome, intact, ..Given::default() })
        })
    }

    /// Where a request the bot made stands, with the turn that asked.
    pub fn wait(&self, principal_id: &str, bot_id: &str, request_id: &str) -> Done<Value> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.host_context(principal_id, bot_id)?;
            inner.store.wait(&ctx, request_id)
        })
    }

    /// The newest word on a request a bot made, for the turn that asked.
    pub fn update(&self, principal_id: &str, bot_id: &str, request_id: &str, chat_id: &str, turn_id: &str) -> Done<Option<Value>> {
        let inner = self.inner();
        inner.alone(|| {
            check(inner.outbound_access(principal_id, bot_id, true, Some(chat_id))?)?;
            let ctx = Inner::context(principal_id, bot_id)?;
            let status = inner.store.wait(&ctx, request_id)?;
            let stored = status.at("origin");
            if stored.text("chatId") != Some(chat_id) || stored.text("turnId") != Some(turn_id) {
                return Err(missing());
            }
            inner.store.with_db(|db| routes::latest_update(db, &ctx.scope, request_id))
        })
    }

    pub fn waiting_turns(&self) -> Done<Vec<String>> {
        self.inner().store.with_db(routes::waiting_turns)
    }

    /// The newest events of these bots' Inboxes with this principal.
    pub fn activity(&self, principal_id: &str, bot_ids: &[String]) -> Done<Vec<Value>> {
        let inner = self.inner();
        let scopes = bot_ids.iter().map(|id| Inner::context(principal_id, id).map(|ctx| ctx.scope)).collect::<Done<Vec<_>>>()?;
        inner.store.with_db(|db| routes::activity(db, &scopes))
    }

    /// The requests bots made that nobody has settled.
    pub fn open_requests(&self) -> Done<Vec<Value>> {
        let waits = self.inner().store.with_db(routes::open_waits)?;
        Ok(waits
            .into_iter()
            .map(|wait| {
                let (principal_id, bot_id) = contract::parse_scope(&wait.scope);
                json!({"requestId": wait.request_id, "state": wait.state, "chatId": wait.chat_id, "principalId": principal_id, "botId": bot_id})
            })
            .collect())
    }

    pub fn upload(&self, principal_id: &str, bot_id: &str, bytes: &[u8]) -> Done<(String, i64)> {
        let inner = self.inner();
        inner.upload(|| inner.host_context(principal_id, bot_id), bytes)
    }

    /// As [`Host::upload`], of a file on this disk whose hash and size are known. Nothing is read, so who has the state may ask it.
    pub fn place(&self, principal_id: &str, bot_id: &str, sha256: &str, size_bytes: i64, file: &Path) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            let ctx = inner.host_context(principal_id, bot_id)?;
            inner.resource(&ctx, "attachment.read", sha256)?;
            let blobs = inner.blobs(&ctx, ctx.actor.as_str());
            blobs.adopt(sha256, size_bytes, file)?;
            inner.found_sound(&blobs, sha256);
            Ok(())
        })
    }

    pub fn attachment(&self, reference: &InboxRef, attachment_id: &str) -> Done<Attachment> {
        let inner = self.inner();
        let filed = inner.alone(|| {
            inner.validate(reference)?;
            let ctx = Inner::context(&reference.principal_id, &reference.bot_id)?;
            inner.attachment(&ctx, &reference.event_id, attachment_id, Some(&reference.request_id))
        })?;
        filed.read()
    }

    pub fn validate(&self, reference: &InboxRef) -> Done<Validated> {
        let inner = self.inner();
        inner.alone(|| inner.validate(reference))
    }

    /// The work that waits for the host, with what can no longer be delivered retired.
    pub fn pending(&self) -> Done<Vec<Work>> {
        let inner = self.inner();
        inner.alone(|| {
            let mut work = Vec::new();
            for item in inner.store.with_db(routes::pending)? {
                if !inner.eligible(&item)? {
                    continue;
                }
                let event = &item.event;
                let reference = InboxRef {
                    principal_id: event.at("sender").text("id").unwrap_or_default().to_owned(),
                    bot_id: item.bot_id.clone(),
                    event_id: event.text("eventId").unwrap_or_default().to_owned(),
                    request_id: event.text("requestId").unwrap_or_default().to_owned(),
                    conversation_id: event.text("conversationId").unwrap_or_default().to_owned(),
                    thread_id: event.text("threadId").unwrap_or_default().to_owned(),
                    request_message_id: event.text("requestMessageId").unwrap_or_default().to_owned(),
                };
                let chat_id = inner.store.with_db(|db| routes::chat_of(db, &reference.conversation_id))?;
                work.push(Work {
                    origin: item.origin,
                    lease_id: item.lease_id,
                    lease_expires_at: item.lease_expires_at,
                    state: item.state,
                    event: item.event,
                    reference,
                    chat_id,
                });
            }
            Ok(work)
        })
    }

    /// Notes that a turn was woken for this event.
    pub fn mark_resumed(&self, reference: &InboxRef) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            inner.validate(reference)?;
            let ctx = Inner::context(&reference.principal_id, &reference.bot_id)?;
            inner.store.mark_resumed(&ctx, &reference.event_id)
        })
    }

    /// Sends the conversation to a chat.
    pub fn bind(&self, reference: &InboxRef, chat_id: &str) -> Done<()> {
        self.inner().store.with_db(|db| routes::bind(db, &reference.conversation_id, chat_id))
    }

    /// Forgets the conversations of chats that were deleted.
    pub fn remove_chats(&self, chat_ids: &[String]) -> Done<()> {
        let inner = self.inner();
        inner.alone(|| {
            for id in chat_ids {
                for (conversation_id, scope) in inner.store.with_db(|db| routes::conversations(db, id))? {
                    let (principal_id, bot_id) = contract::parse_scope(&scope);
                    let ctx = Inner::context(&principal_id, &bot_id)?;
                    inner.store.remove_conversation(&ctx, &conversation_id)?;
                    inner.access_changed(Some(&conversation_id));
                    inner.notify(&ctx, None, None);
                }
            }
            Ok(())
        })
    }

    /// Calls `listener` for what happens in an Inbox, until the result is dropped.
    pub fn subscribe(&self, listener: impl Fn(&Notice) + Send + Sync + 'static) -> Listening {
        let inner = self.inner();
        let id = inner.next_listener.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        inner.listeners.lock().push((id, Arc::new(listener)));
        Listening { inner: Arc::downgrade(&self.inner), id, access: false }
    }

    /// Calls `listener` when access changed (with the conversation that was removed, if one was).
    pub fn on_access_change(&self, listener: impl Fn(Option<&str>) + Send + Sync + 'static) -> Listening {
        let inner = self.inner();
        let id = inner.next_listener.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        inner.access_listeners.lock().push((id, Arc::new(listener)));
        Listening { inner: Arc::downgrade(&self.inner), id, access: true }
    }
}

impl InboxService {
    /// Opens the Inbox database in the data folder and starts following changes of access.
    pub fn open(options: ServiceOptions) -> Done<Self> {
        let ServiceOptions { data_dir, principals, bot_name, chat_access, around, now } = options;
        let store = Arc::new(InboxStore::open(&data_dir.join(INBOX_DB), now)?);
        store.with_db(|db| {
            routes::init(db)?;
            bindings::init(db)
        })?;
        let webhook_principals = principals.clone();
        let webhook_bots = bot_name.clone();
        let webhooks = Webhooks::open(
            store.clone(),
            Box::new(move |row: &Subscription| {
                check(webhook_principals.may_receive(&row.principal_id, &row.bot_id)?)?;
                if webhook_bots(&row.bot_id).is_none() {
                    return Err(missing());
                }
                let ctx = Inner::context(&row.principal_id, &row.bot_id)?;
                check(webhook_principals.recheck(&row.provenance, "thread.read", &thread_context(&ctx))?)?;
                Ok(ctx)
            }),
        )?;
        let inner = Arc::new(Inner {
            data_dir,
            principals,
            bot_name,
            chat_access,
            around,
            store,
            webhooks,
            gate: ReentrantMutex::new(()),
            sound: Mutex::new(HashMap::new()),
            listeners: Mutex::new(Vec::new()),
            access_listeners: Mutex::new(Vec::new()),
            next_listener: std::sync::atomic::AtomicU64::new(1),
            subscriptions: Mutex::new(Vec::new()),
        });
        let started = inner.alone(|| -> Done<()> {
            inner.webhooks.recheck()?;
            inner.recheck_pending()?;
            Ok(())
        });
        if let Err(error) = started {
            inner.store.close();
            return Err(error);
        }
        let pending = Arc::downgrade(&inner);
        let changed = Arc::downgrade(&inner);
        let subscriptions = vec![
            inner.principals.on_change(move || {
                if let Some(inner) = pending.upgrade()
                    && let Err(error) = inner.recheck_pending()
                {
                    tracing::error!(code = error.inbox_code().unwrap_or("INTERNAL"), "Inbox recheck failed");
                }
            }),
            inner.principals.on_change(move || {
                if let Some(inner) = changed.upgrade() {
                    inner.access_changed(None);
                }
            }),
        ];
        *inner.subscriptions.lock() = subscriptions;
        Ok(Self { external: External { inner: inner.clone() }, host: Host { inner: inner.clone() }, inner })
    }

    /// Stops following changes and closes the database.
    pub fn close(&self) {
        self.inner.subscriptions.lock().clear();
        self.inner.listeners.lock().clear();
        self.inner.access_listeners.lock().clear();
        self.inner.store.close();
    }
}
