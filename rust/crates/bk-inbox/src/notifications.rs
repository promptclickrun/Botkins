//! How an outside agent hears of new events: a stream of server-sent events, a webhook, or polling.
//! Follows `external-agents/notifications.mjs`. A stream and a webhook carry no secret the agent could
//! not read by polling; each event is read through the service again, under the principal's current
//! policy.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Json, Map, Value, json};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    api::{self, Calls, Scoped},
    contract,
    fault::{Done, Fault},
    reply::{Answer, Call, sse},
    service::{Host, Listening},
    webhook_delivery::WebhookDelivery,
};

/// Where a client subscribes.
pub const SUBSCRIBE: &str = "/v1/inbox/subscribe";
/// Where a client ends a webhook subscription.
pub const UNSUBSCRIBE: &str = "/v1/inbox/unsubscribe";
/// Where a client polls.
pub const POLL: &str = "/v1/inbox/read";
/// A principal may have this many streams open.
pub const MAX_STREAMS: usize = 32;

fn read_page(api: &Scoped, bot_id: &str, options: &Value) -> Done<Value> {
    let result = api.read(bot_id, options)?;
    if options.text("threadId").is_some_and(|thread| !thread.is_empty()) && result.at("cursor").is_null() {
        return Err(Fault::inbox("NOT_FOUND", "Inbox thread not found."));
    }
    Ok(result)
}

/// What a stream reads from: one bot's Inbox as the caller sees it, from the last cursor on.
struct Follow {
    api: Scoped,
    bot_id: String,
    thread_id: Option<String>,
    cursor: Mutex<Option<Value>>,
    principal_id: String,
    close: CancellationToken,
}

impl Follow {
    fn read(&self) -> Done<Value> {
        let mut options = Map::new();
        if let Some(thread) = &self.thread_id {
            options.insert("threadId".into(), json!(thread));
        }
        if let Some(cursor) = self.cursor.lock().clone() {
            options.insert("cursor".into(), cursor);
        }
        options.insert("limit".into(), json!(1));
        read_page(&self.api, &self.bot_id, &Value::Object(options))
    }
}

/// The streams, webhooks and polling of one listener.
pub struct Notifications {
    host: Host,
    hooks: Arc<WebhookDelivery>,
    streams: Arc<Mutex<HashMap<u64, Arc<Follow>>>>,
    seen: Mutex<HashSet<String>>,
    next_stream: AtomicU64,
    signal: CancellationToken,
    listener: Mutex<Option<Listening>>,
}

impl Notifications {
    pub fn new(host: Host, hooks: Arc<WebhookDelivery>, signal: CancellationToken) -> Self {
        Self {
            host,
            hooks,
            streams: Arc::new(Mutex::new(HashMap::new())),
            seen: Mutex::new(HashSet::new()),
            next_stream: AtomicU64::new(0),
            signal,
            listener: Mutex::new(None),
        }
    }

    /// Whether any webhook destination is set.
    pub fn has_webhooks(&self) -> bool {
        self.hooks.has_targets()
    }

    fn modes(&self) -> Vec<&'static str> {
        if self.hooks.has_targets() { vec!["stream", "webhook", "poll"] } else { vec!["stream", "poll"] }
    }

    /// What the discovery document says of notifications.
    pub fn discovery(&self) -> Value {
        let mut map = Map::new();
        map.insert("modes".into(), json!(self.modes()));
        map.insert("subscribe".into(), json!(SUBSCRIBE));
        map.insert("poll".into(), json!(POLL));
        if self.hooks.has_targets() {
            map.insert("unsubscribe".into(), json!(UNSUBSCRIBE));
        }
        Value::Object(map)
    }

    /// How many streams a principal has, and what is known of them.
    pub fn stream_status(&self, principal_id: &str) -> Value {
        let count = self.streams.lock().values().filter(|follow| follow.principal_id == principal_id).count();
        let observed = if count > 0 {
            "live"
        } else if self.seen.lock().contains(principal_id) {
            "disconnected"
        } else {
            "unverified"
        };
        json!({"streams": count, "observed": observed})
    }

    /// Starts the webhooks and checks the open streams again whenever access changes.
    pub fn start(self: &Arc<Self>) -> Done<()> {
        self.hooks.start()?;
        let streams = self.streams.clone();
        let listener = self.host.on_access_change(move |_| {
            let open: Vec<Arc<Follow>> = streams.lock().values().cloned().collect();
            for follow in open {
                if let Err(error) = follow.read() {
                    api::failure(&error);
                    follow.close.cancel();
                }
            }
        });
        *self.listener.lock() = Some(listener);
        let (this, signal) = (self.clone(), self.signal.clone());
        tokio::spawn(async move {
            signal.cancelled().await;
            this.listener.lock().take();
            for follow in this.streams.lock().values() {
                follow.close.cancel();
            }
        });
        Ok(())
    }

    /// `POST /v1/inbox/subscribe`.
    pub fn subscribe(self: &Arc<Self>, call: Call) -> Done<Answer> {
        let api = &call.api;
        let request = contract::subscription(&call.body)?;
        let modes = self.modes();
        let mode =
            request.modes.iter().find(|name| modes.contains(&name.as_str()) && (name.as_str() != "webhook" || self.hooks.has_target(api.principal_id())));
        let Some(mode) = mode else { return Err(Fault::inbox("INVALID_INPUT", "No supported notification mode.")) };
        match mode.as_str() {
            "poll" => {
                let mut page = Map::new();
                page.insert("mode".into(), json!("poll"));
                if let Value::Object(read) = read_page(api, &request.bot_id, &request.options)? {
                    page.extend(read);
                }
                Ok(Answer::json(Value::Object(page)))
            }
            "webhook" => {
                let id = self.hooks.subscribe(api, &request.bot_id, &request.options)?;
                Ok(Answer::json(json!({"mode": "webhook", "subscriptionId": id})))
            }
            _ => {
                let answer = self.stream(&call, &request.bot_id, request.options.text("threadId"), request.options.text("cursor"))?;
                self.seen.lock().insert(api.principal_id().to_owned());
                Ok(answer)
            }
        }
    }

    /// `POST /v1/inbox/unsubscribe` (only when there are destinations).
    pub fn unsubscribe(&self, call: &Call) -> Done<Answer> {
        let id = contract::unsubscription(&call.body)?;
        self.hooks.unsubscribe(&call.api, &id)?;
        Ok(Answer::json(json!({"ok": true})))
    }

    fn stream(self: &Arc<Self>, call: &Call, bot_id: &str, thread_id: Option<&str>, cursor: Option<&str>) -> Done<Answer> {
        let api = call.api.clone();
        let follow = Arc::new(Follow {
            api: api.clone(),
            bot_id: bot_id.to_owned(),
            thread_id: thread_id.map(str::to_owned),
            cursor: Mutex::new(cursor.map(|cursor| json!(cursor))),
            principal_id: api.principal_id().to_owned(),
            close: self.signal.child_token(),
        });
        let first = follow.read()?;
        if self.streams.lock().values().filter(|item| item.principal_id == follow.principal_id).count() >= MAX_STREAMS {
            return Err(Fault::inbox("INVALID_STATE", "Too many open streams."));
        }
        let wake = Arc::new(Notify::new());
        let listening = api.subscribe(bot_id, {
            let wake = wake.clone();
            move || wake.notify_one()
        })?;
        let id = self.next_stream.fetch_add(1, Ordering::SeqCst);
        self.streams.lock().insert(id, follow.clone());
        let (sender, body) = sse();
        let write = {
            let (sender, follow, wake) = (sender.clone(), follow.clone(), wake.clone());
            move |next: &Value| {
                if next.list("events").is_empty() {
                    return;
                }
                let cursor = next.at("cursor").clone();
                let frame = format!("id: {}\nevent: inbox\ndata: {}\n\n", cursor.as_str().map_or_else(|| cursor.to_string(), str::to_owned), next);
                *follow.cursor.lock() = Some(cursor);
                sender.write(frame);
                if !sender.is_full() && next.yes("hasMore") {
                    wake.notify_one();
                }
            }
        };
        write(&first);
        let streams = self.streams.clone();
        tokio::spawn(async move {
            let _listening = listening;
            loop {
                tokio::select! {
                    () = wake.notified() => {}
                    () = follow.close.cancelled() => break,
                    () = sender.closed() => break,
                }
                if sender.is_full() {
                    tokio::select! {
                        () = sender.drained() => wake.notify_one(),
                        () = follow.close.cancelled() => break,
                    }
                    continue;
                }
                match follow.read() {
                    Ok(next) => write(&next),
                    Err(error) => {
                        api::failure(&error);
                        break;
                    }
                }
            }
            streams.lock().remove(&id);
        });
        Ok(Answer::Stream(body))
    }
}
