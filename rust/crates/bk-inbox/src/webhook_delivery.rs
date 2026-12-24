//! Delivers a notice to the destination the host operator chose for a principal: one POST that names
//! the subscription and the event (never the event itself), retried on a back-off, and given up on
//! after three failures. Follows `external-agents/webhooks.mjs`. Only the operator picks a
//! destination (`BOTKINS_EXTERNAL_WEBHOOKS`); nothing a client writes is ever fetched.

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::now_ms;
use parking_lot::Mutex;
use reqwest::Client;
use sha2::{Digest, Sha256};
use tokio::{runtime::Handle, sync::Notify};
use tokio_util::sync::CancellationToken;
use url::{Host as UrlHost, Url};

use crate::{
    api::{self, Scoped},
    contract::INBOX_VERSION,
    fault::Done,
    identity::AGENT_ID,
    service::{Host, Listening, Notice},
    util::hex,
    webhooks::{Next, Subscription},
};

/// How long to wait after the first, second and third failure.
const BACKOFF: [i64; 3] = [1000, 5000, 30000];
/// How long a POST may take.
const POST_TIMEOUT: Duration = Duration::from_secs(5);

/// A destination the operator chose.
#[derive(Clone, Debug)]
pub struct Target {
    pub url: Url,
    /// A digest of the URL: a subscription keeps it, and is dropped when the operator changes the destination.
    pub fingerprint: String,
}

impl Target {
    pub fn new(url: Url) -> Self {
        let fingerprint = hex(&Sha256::digest(url.as_str().as_bytes()));
        Self { url, fingerprint }
    }
}

fn local_name(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    [".local", ".localhost", ".internal", ".lan"].iter().any(|suffix| host.ends_with(suffix))
}

fn target(id: &str, value: &str) -> Option<Target> {
    let url = Url::parse(value).ok()?;
    let UrlHost::Domain(name) = url.host()? else { return None };
    let ok = AGENT_ID.is_match(id)
        && url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none_or(str::is_empty)
        && url.query().is_none_or(str::is_empty)
        && url.fragment().is_none_or(str::is_empty)
        && name.contains('.')
        && !local_name(name);
    ok.then(|| Target::new(url))
}

/// The destinations named in `BOTKINS_EXTERNAL_WEBHOOKS` (a JSON object of principal id to https URL).
/// A mistake anywhere turns every webhook off.
pub fn destinations(raw: Option<&str>) -> HashMap<String, Target> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else { return HashMap::new() };
    let parsed = serde_json::from_str::<bk_base::Value>(raw).ok().and_then(|value| {
        let entries = value.as_object()?;
        entries.iter().map(|(id, value)| Some((id.clone(), target(id, value.as_str()?)?))).collect::<Option<HashMap<_, _>>>()
    });
    parsed.unwrap_or_else(|| {
        tracing::error!("Invalid BOTKINS_EXTERNAL_WEBHOOKS. External Inbox webhooks are off.");
        HashMap::new()
    })
}

struct Job {
    principal_id: String,
    bot_id: String,
    wake: Arc<Notify>,
    cancel: CancellationToken,
    /// The event the job is on, so a cancelled request can be recognised.
    pending: Arc<Mutex<Option<Next>>>,
}

struct Inner {
    host: Host,
    targets: HashMap<String, Target>,
    client: Client,
    runtime: Handle,
    active: Mutex<HashMap<String, Job>>,
    signal: CancellationToken,
}

/// Webhook delivery of one listener.
pub struct WebhookDelivery {
    inner: Arc<Inner>,
    listeners: Mutex<Vec<Listening>>,
}

fn body_of(subscription_id: &str, event_id: &str) -> String {
    serde_json::json!({"version": INBOX_VERSION, "subscriptionId": subscription_id, "eventId": event_id}).to_string()
}

async fn post(client: &Client, url: &Url, subscription_id: &str, event_id: &str) -> bool {
    let request = client.post(url.clone()).header("content-type", "application/json").header("webhook-id", event_id).body(body_of(subscription_id, event_id));
    match request.send().await {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

impl Inner {
    fn stop(&self, id: &str) {
        if let Some(job) = self.active.lock().remove(id) {
            job.cancel.cancel();
        }
    }

    fn watch(self: &Arc<Self>, row: &Subscription) -> Done<()> {
        let target = self.targets.get(&row.principal_id).filter(|target| target.fingerprint == row.target);
        let Some(target) = target else { return self.host.webhooks().remove(&row.subscription_id) };
        let mut active = self.active.lock();
        if active.contains_key(&row.subscription_id) {
            return Ok(());
        }
        let job = Job {
            principal_id: row.principal_id.clone(),
            bot_id: row.bot_id.clone(),
            wake: Arc::new(Notify::new()),
            cancel: self.signal.child_token(),
            pending: Arc::new(Mutex::new(None)),
        };
        job.wake.notify_one();
        let (wake, cancel, pending) = (job.wake.clone(), job.cancel.clone(), job.pending.clone());
        active.insert(row.subscription_id.clone(), job);
        drop(active);
        let (this, id, url) = (self.clone(), row.subscription_id.clone(), target.url.clone());
        self.runtime.spawn(async move {
            loop {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = wake.notified() => {}
                }
                if let Err(error) = this.deliver(&id, &url, &wake, &cancel, &pending).await {
                    api::failure(&error);
                    this.stop(&id);
                    return;
                }
            }
        });
        Ok(())
    }

    /// One step: send the next event, or wait to try again.
    async fn deliver(&self, id: &str, url: &Url, wake: &Arc<Notify>, cancel: &CancellationToken, pending: &Mutex<Option<Next>>) -> Done<()> {
        let store = self.host.webhooks();
        let Some(row) = store.get(id)? else {
            self.stop(id);
            return Ok(());
        };
        let next = store.next(&row)?;
        *pending.lock() = next.clone();
        let Some(next) = next else { return Ok(()) };
        let retry = row.pending_id.as_deref() == Some(next.event_id.as_str());
        let attempts = if retry { row.attempts } else { 0 };
        if attempts > BACKOFF.len() as i64 {
            tracing::warn!("External Inbox webhook stopped after repeated failures. Resume by polling.");
            store.remove(id)?;
            self.stop(id);
            return Ok(());
        }
        let delay = if retry {
            usize::try_from(attempts - 1).ok().and_then(|slot| BACKOFF.get(slot)).map(|wait| (row.retry_at - now_ms()).min(*wait))
        } else {
            Some(0)
        };
        if let Some(delay) = delay.filter(|delay| *delay > 0) {
            tokio::select! {
                () = cancel.cancelled() => {}
                () = tokio::time::sleep(Duration::from_millis(delay as u64)) => wake.notify_one(),
            }
            return Ok(());
        }
        // Count a lost response even if the process exits during the POST.
        let record = || {
            store.attempt(id, &next.event_id, attempts + 1, now_ms() + usize::try_from(attempts).ok().and_then(|slot| BACKOFF.get(slot)).copied().unwrap_or(0))
        };
        record()?;
        let accepted = tokio::select! {
            () = cancel.cancelled() => return Ok(()),
            sent = tokio::time::timeout(POST_TIMEOUT, post(&self.client, url, id, &next.event_id)) => sent.unwrap_or(false),
        };
        if cancel.is_cancelled() {
            return Ok(());
        }
        if accepted {
            store.checkpoint(id, next.seq)?;
        } else {
            record()?;
        }
        // A commit may have arrived while the POST was in flight, even on the last page.
        wake.notify_one();
        Ok(())
    }

    fn invalidate(self: &Arc<Self>, id: &str) {
        self.stop(id);
        match self.host.webhooks().get(id) {
            Ok(Some(row)) => {
                if let Err(error) = self.watch(&row) {
                    api::failure(&error);
                }
            }
            Ok(None) => {}
            Err(error) => {
                api::failure(&error);
            }
        }
    }

    fn on_notice(self: &Arc<Self>, notice: &Notice) {
        let jobs: Vec<(String, Arc<Notify>, Option<String>)> = self
            .active
            .lock()
            .iter()
            .filter(|(_, job)| job.principal_id == notice.principal_id && job.bot_id == notice.bot_id)
            .map(|(id, job)| (id.clone(), job.wake.clone(), job.pending.lock().as_ref().map(|next| next.request_id.clone())))
            .collect();
        for (id, wake, request) in jobs {
            if notice.cancelled_request_id.is_some() && notice.cancelled_request_id == request {
                self.invalidate(&id);
            } else {
                wake.notify_one();
            }
        }
    }

    fn on_access(self: &Arc<Self>, removed: Option<&str>) {
        let jobs: Vec<(String, Option<String>)> =
            self.active.lock().iter().map(|(id, job)| (id.clone(), job.pending.lock().as_ref().map(|next| next.conversation_id.clone()))).collect();
        for (id, conversation) in jobs {
            match self.host.webhooks().get(&id) {
                Ok(None) => self.stop(&id),
                Ok(Some(_)) if removed.is_some() && removed == conversation.as_deref() => self.invalidate(&id),
                Ok(Some(_)) => {}
                Err(error) => {
                    api::failure(&error);
                }
            }
        }
    }
}

impl WebhookDelivery {
    /// Delivery to `targets`. Must be made inside the runtime that runs the jobs.
    pub fn new(host: Host, targets: HashMap<String, Target>, client: Client, signal: CancellationToken) -> Self {
        let inner = Arc::new(Inner { host, targets, client, runtime: Handle::current(), active: Mutex::new(HashMap::new()), signal });
        Self { inner, listeners: Mutex::new(Vec::new()) }
    }

    /// Whether any destination is set.
    pub fn has_targets(&self) -> bool {
        !self.inner.targets.is_empty()
    }

    /// Whether this principal has a destination.
    pub fn has_target(&self, principal_id: &str) -> bool {
        self.inner.targets.contains_key(principal_id)
    }

    /// Takes up the subscriptions kept and follows the Inbox until the signal is cancelled.
    pub fn start(&self) -> Done<()> {
        for row in self.inner.host.webhooks().all()? {
            self.inner.watch(&row)?;
        }
        if self.inner.targets.is_empty() {
            return Ok(());
        }
        let (notices, access) = (self.inner.clone(), self.inner.clone());
        let mut listeners = self.listeners.lock();
        listeners.push(self.inner.host.subscribe(move |notice| notices.on_notice(notice)));
        listeners.push(self.inner.host.on_access_change(move |removed| access.on_access(removed)));
        let signal = self.inner.signal.clone();
        let stopping = self.inner.clone();
        self.inner.runtime.spawn(async move {
            signal.cancelled().await;
            let ids: Vec<String> = stopping.active.lock().keys().cloned().collect();
            for id in ids {
                stopping.stop(&id);
            }
        });
        Ok(())
    }

    /// A subscription for the caller's destination, and its id.
    pub fn subscribe(&self, api: &Scoped, bot_id: &str, options: &bk_base::Value) -> Done<String> {
        let target = self.inner.targets.get(api.principal_id()).map(|target| target.fingerprint.clone()).unwrap_or_default();
        let id = api.subscribe_webhook(bot_id, options, &target)?;
        if let Some(row) = self.inner.host.webhooks().get(&id)? {
            self.inner.watch(&row)?;
        }
        Ok(id)
    }

    /// Ends a subscription of the caller.
    pub fn unsubscribe(&self, api: &Scoped, id: &str) -> Done<()> {
        api.unsubscribe_webhook(id)?;
        self.inner.stop(id);
        Ok(())
    }
}
