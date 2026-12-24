//! Gives [`Push`] its timers and its sends: one task sleeps until the soonest thing that is due, and each batch the watcher leaves is
//! posted to the relay's push route, signed with the relay key.
//!
//! Follows `send` and `post` in mobile/link-host/push.mjs. Nothing runs while nothing is due.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bk_base::{Error, Json, Result, Value, js};
use bk_core::aside;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use super::{DEFAULT_RELAY_URL, Item, Push, PushHost, SEND_TIMEOUT_MS, Update};
use crate::net::{Call, Net};

const BATCH: usize = 8;

struct Inner<H: PushHost> {
    push: Mutex<Push<H>>,
    net: Arc<dyn Net>,
    changed: Notify,
}

/// A [`Push`] that runs: it looks when the app's state changed, ends cards on time, and sends what it has to say.
pub struct PushService<H: PushHost + 'static> {
    inner: Arc<Inner<H>>,
    driver: Mutex<Option<JoinHandle<()>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl<H: PushHost + 'static> PushService<H> {
    /// The service, at rest until it [begins](Self::begin).
    pub fn new(push: Push<H>, net: Arc<dyn Net>) -> Arc<Self> {
        Arc::new(Self { inner: Arc::new(Inner { push: Mutex::new(push), net, changed: Notify::new() }), driver: Mutex::new(None) })
    }

    /// Looks once, so nothing that is already there is announced, and from then on tells what is new.
    pub fn begin(&self) {
        self.with(Push::start);
        *lock(&self.driver) = Some(tokio::spawn(drive(self.inner.clone())));
    }

    /// The service, begun at once.
    pub fn start(push: Push<H>, net: Arc<dyn Net>) -> Arc<Self> {
        let service = Self::new(push, net);
        service.begin();
        service
    }

    /// Changes what [`Push`] remembers, and sends what that leaves to be sent.
    pub fn with<R>(&self, change: impl FnOnce(&mut Push<H>) -> R) -> R {
        // A look at what is new goes through the open chats, and whoever comes meanwhile waits for it.
        let (result, batches) = aside(|| {
            let mut push = lock(&self.inner.push);
            let result = change(&mut push);
            (result, push.take_batches())
        });
        spend(&self.inner, batches);
        self.inner.changed.notify_one();
        result
    }

    /// Stops the timers. What was already on its way still goes.
    pub fn dispose(&self) {
        lock(&self.inner.push).dispose();
        if let Some(driver) = lock(&self.driver).take() {
            driver.abort();
        }
    }

    /// Sends one notification to a phone and answers why not, in words a person can read, when the relay did not take it.
    pub async fn test(&self, device_id: &str) -> Result<()> {
        let item = lock(&self.inner.push).test_item(device_id)?;
        let results = send(&self.inner, vec![item], true).await?;
        Push::<H>::test_verdict(&results)
    }

    /// Tells the owner's phones a newer Botkins is out. How many alerts it sent now (the relay may still refuse one; that phone is told at a
    /// later call).
    pub fn update_available(&self, version: &Value) -> usize {
        let updates = lock(&self.inner.push).update_available(version);
        let told = updates.len();
        for update in updates {
            let inner = self.inner.clone();
            tokio::spawn(async move { tell_version(inner, update).await });
        }
        told
    }

    /// Sends items straight away (for the tests and for callers that build their own).
    pub async fn send(&self, items: Vec<Item>, loud: bool) -> Result<Vec<Value>> {
        send(&self.inner, items, loud).await
    }
}

impl<H: PushHost + 'static> Drop for PushService<H> {
    fn drop(&mut self) {
        if let Some(driver) = lock(&self.driver).take() {
            driver.abort();
        }
    }
}

async fn tell_version<H: PushHost + 'static>(inner: Arc<Inner<H>>, update: Update) {
    let status = match send(&inner, vec![update.item.clone()], false).await {
        Ok(results) => results.first().and_then(|result| result.get("status")).and_then(Value::as_i64),
        Err(error) => {
            lock(&inner.push).say(&format!("push: {error}"));
            None
        }
    };
    lock(&inner.push).update_sent(&update, status);
}

/// Sleeps until something is due, does it, and sends what it left. Sleeps for ever when nothing is due.
async fn drive<H: PushHost + 'static>(inner: Arc<Inner<H>>) {
    loop {
        let (due, now) = {
            let push = lock(&inner.push);
            (push.due(), push.host().now())
        };
        match due {
            None => inner.changed.notified().await,
            Some(at) if at > now => {
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_millis((at - now) as u64)) => {}
                    () = inner.changed.notified() => continue,
                }
            }
            Some(_) => {}
        }
        let batches = aside(|| {
            let mut push = lock(&inner.push);
            push.tick();
            push.take_batches()
        });
        spend(&inner, batches);
        // A tick that changed nothing that is due would loop hot: yield so a change can come in.
        tokio::task::yield_now().await;
    }
}

fn spend<H: PushHost + 'static>(inner: &Arc<Inner<H>>, batches: Vec<Vec<Item>>) {
    for batch in batches {
        let inner = inner.clone();
        tokio::spawn(async move {
            if let Err(error) = send(&inner, batch, false).await {
                lock(&inner.push).say(&format!("push: {error}"));
            }
        });
    }
}

/// Sends items through the relay, eight at a time. With `loud`, the first thing that went wrong is the answer; otherwise it is logged.
async fn send<H: PushHost + 'static>(inner: &Arc<Inner<H>>, items: Vec<Item>, loud: bool) -> Result<Vec<Value>> {
    let mut all: Vec<Value> = Vec::new();
    for chunk in items.chunks(BATCH) {
        let batch: Vec<Item> = chunk.iter().filter(|item| item.kind() != "alert" || bk_base::json::truthy(item.body.at("payload").at("b"))).cloned().collect();
        if batch.is_empty() {
            continue;
        }
        match post(inner, &batch).await {
            Ok(results) => {
                lock(&inner.push).settle(&batch, &results);
                all.extend(results);
            }
            Err(error) if loud => return Err(error),
            Err(error) => lock(&inner.push).say(&format!("push: {error}")),
        }
    }
    Ok(all)
}

/// One signed post of a batch to the relay's push route, and what the relay answered for each item.
async fn post<H: PushHost + 'static>(inner: &Arc<Inner<H>>, batch: &[Item]) -> Result<Vec<Value>> {
    let (body, url) = {
        let push = lock(&inner.push);
        let key = push.host().relay_key();
        let time = push.host().now().div_euclid(1000);
        // Each batch is checked immediately before it is signed. Consent can change during an earlier post.
        let relay = push.host().relay_url();
        let base = relay.trim_end_matches('/').to_owned();
        let Ok(address) = url::Url::parse(&base) else { return Err(Error::new("The notification service address isn't valid.")) };
        let home = url::Url::parse(DEFAULT_RELAY_URL).ok().and_then(|home| home.host_str().map(str::to_owned));
        let named = address.host_str().map(|host| host.trim_end_matches('.').to_owned());
        let generic = named.is_some() && named == home && !push.host().relay_enabled();
        let bodies: Vec<Value> = batch.iter().map(|item| if generic { push.generic_item(item).body } else { item.body.clone() }).collect();
        let sends = js::stringify(&Value::Array(bodies));
        let sig = key.sign(&format!("botkins-push-v1:{time}:{sends}")).ok_or_else(|| Error::new("The notification service refused that (0)."))?;
        let body = js::stringify(&serde_json::json!({"v": 1, "key": key.public_key, "time": time, "sig": sig, "sends": sends}));
        (body, format!("{base}/v1/push"))
    };
    let call = Call {
        method: "POST",
        url,
        headers: vec![("content-type".into(), "application/json".into())],
        body: Some(body.into_bytes()),
        timeout_ms: SEND_TIMEOUT_MS,
    };
    let Ok(answer) = inner.net.send(call).await else { return Err(Error::new("The notification service can't be reached.")) };
    match answer.status {
        503 => return Err(Error::new("The notification service isn't set up yet.")),
        429 => return Err(Error::new("Too many notifications just now. Try again in a minute.")),
        status if !(200..300).contains(&status) => return Err(Error::new(format!("The notification service refused that ({status})."))),
        _ => {}
    }
    let results = serde_json::from_slice::<Value>(&answer.body).ok().and_then(|answer| answer.get("results").and_then(Value::as_array).cloned());
    Ok(results.unwrap_or_default())
}
