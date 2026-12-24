//! The guard on every request of a page: the browser asks before it sends one, and nothing goes to
//! a private network, an unsafe scheme, or (while a secure fill is submitting) another origin than
//! the one the person approved.
//!
//! Follows `installNavigationGuard` in `desktop/desktop/browser/policy.mjs`. It uses the DevTools
//! `Fetch` domain, so nothing else may enable or disable `Fetch` on a guarded page.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Value, js, json};
use parking_lot::Mutex;
use tokio::{sync::watch, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use crate::{
    cdp::{CdpClient, Filter, SendOptions, Subscription},
    policy::{Resolver, assert_safe_navigation_url_str, carries_secret, is_approved_submit_origin, is_credential_bearing_request},
};

/// Told when a request was stopped: its address and why.
pub type OnBlocked = Arc<dyn Fn(&str, &str) + Send + Sync>;
/// Told, with `{url, method, resourceType, reason}`, when a submission was stopped.
pub type OnSubmitBlocked = Arc<dyn Fn(&Value) + Send + Sync>;

/// How a page is guarded.
#[derive(Clone)]
pub struct GuardOptions {
    pub resolver: Arc<dyn Resolver>,
    /// Lets requests go to private addresses (a test's own server, never a bot's choice).
    pub allow_private: bool,
    pub on_blocked: OnBlocked,
}

impl GuardOptions {
    pub fn new(resolver: Arc<dyn Resolver>) -> Self {
        Self { resolver, allow_private: false, on_blocked: Arc::new(|_, _| {}) }
    }
}

/// How a secure fill's submission is watched.
#[derive(Default)]
pub struct ArmOptions {
    /// The origin the person approved. Required.
    pub expected_origin: Value,
    pub allow_local_http: bool,
    /// How long the watch lasts at most: 100 ms to 10 s, 2.5 s unless said.
    pub settle_ms: Option<f64>,
    pub main_frame_id: Option<String>,
    /// What must not leave: the secrets the fill wrote.
    pub secrets: Vec<String>,
    pub on_submit_blocked: Option<OnSubmitBlocked>,
    /// A card fill: a background request that carries nothing secret is stopped but doesn't count as a block.
    pub card_fill_only: bool,
    /// Exact https origins of a card processor that may be sent to as well as the approved one.
    pub processor_origins: Vec<String>,
}

struct Armed {
    id: u64,
    expected_origin: Value,
    allow_local_http: bool,
    secrets: Mutex<Vec<String>>,
    main_frame_id: Option<String>,
    on_submit_blocked: Option<OnSubmitBlocked>,
    card_fill_only: bool,
    processor_origins: Vec<String>,
    background_blocked: AtomicBool,
    active: AtomicBool,
    blocked: watch::Sender<Option<Value>>,
    timer: Mutex<Option<JoinHandle<()>>>,
}

impl Armed {
    fn disarm(&self) {
        if let Some(timer) = self.timer.lock().take() {
            timer.abort();
        }
        self.active.store(false, Ordering::SeqCst);
        self.secrets.lock().clear();
    }
}

struct Shared {
    active: Mutex<Option<Arc<Armed>>>,
    seq: AtomicU64,
}

impl Shared {
    fn disarm_current(&self) {
        let armed = self.active.lock().take();
        if let Some(armed) = armed {
            armed.disarm();
        }
    }

    fn disarm(&self, armed: &Arc<Armed>) {
        armed.disarm();
        let mut current = self.active.lock();
        if current.as_ref().is_some_and(|held| Arc::ptr_eq(held, armed)) {
            *current = None;
        }
    }
}

/// A guard on one page session. It goes when this is dropped.
pub struct NavigationGuard {
    cdp: CdpClient,
    session: String,
    shared: Arc<Shared>,
    listening: Option<Subscription>,
}

/// The watch of one submission.
#[derive(Clone)]
pub struct SubmitGuard {
    armed: Arc<Armed>,
    shared: Arc<Shared>,
}

impl SubmitGuard {
    pub fn id(&self) -> u64 {
        self.armed.id
    }

    /// Whether the watch is still on.
    pub fn active(&self) -> bool {
        self.armed.active.load(Ordering::SeqCst)
    }

    /// The submission that was stopped, if one was: `{url, method, resourceType, reason}`.
    pub fn blocked(&self) -> Option<Value> {
        self.armed.blocked.borrow().clone()
    }

    /// Whether a background request was stopped (a card fill that only carried nothing secret).
    pub fn background_request_blocked(&self) -> bool {
        self.armed.background_blocked.load(Ordering::SeqCst)
    }

    pub fn disarm(&self) {
        self.shared.disarm(&self.armed);
    }

    /// The page went on to another document: the watch is over.
    pub fn notify_navigation_complete(&self) {
        self.disarm();
    }

    /// Waits for a stopped submission, at least 10 ms and (unless said) 250 ms, and gives what was
    /// stopped by then. Stopping the wait gives that too.
    pub async fn wait_for_block(&self, ms: Option<f64>, cancel: Option<&CancellationToken>) -> Option<Value> {
        if let Some(blocked) = self.blocked() {
            return Some(blocked);
        }
        let wait = ms.filter(|ms| *ms != 0.0 && !ms.is_nan()).unwrap_or(250.0).max(10.0);
        let mut changes = self.armed.blocked.subscribe();
        let stopped = async {
            match cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = changes.wait_for(Option::is_some) => {}
            () = tokio::time::sleep(Duration::from_secs_f64(wait / 1000.0)) => {}
            () = stopped => {}
        }
        self.blocked()
    }
}

fn text_of(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::string(value) } else { String::new() }
}

impl NavigationGuard {
    /// Starts guarding a page session: every request is held until it passes the policy.
    pub async fn install(cdp: &CdpClient, session: &str, options: GuardOptions) -> Result<Self, Error> {
        cdp.send("Fetch.enable", json!({"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}), SendOptions::session(session)).await?;
        let shared = Arc::new(Shared { active: Mutex::new(None), seq: AtomicU64::new(0) });
        let hearing = (cdp.clone(), session.to_owned(), shared.clone(), options);
        let listening = cdp.on_event(Filter::Session(session.to_owned()), move |method, params, _| {
            if method != "Fetch.requestPaused" {
                return;
            }
            let (cdp, session, shared, options) = hearing.clone();
            let params = params.clone();
            tokio::spawn(async move { decide(&cdp, &session, &shared, &options, &params).await });
        });
        Ok(Self { cdp: cdp.clone(), session: session.to_owned(), shared, listening: Some(listening) })
    }

    /// Starts watching a submission. Gives an error if there is no origin to compare with.
    pub fn arm_submit_guard(&self, options: ArmOptions) -> Result<SubmitGuard, Error> {
        if !bk_base::json::truthy(&options.expected_origin) {
            return Err(Error::new("armSubmitGuard requires expectedOrigin."));
        }
        self.shared.disarm_current();
        let id = self.shared.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let (blocked, _) = watch::channel(None);
        let armed = Arc::new(Armed {
            id,
            expected_origin: options.expected_origin,
            allow_local_http: options.allow_local_http,
            secrets: Mutex::new(options.secrets),
            main_frame_id: options.main_frame_id.filter(|frame| !frame.is_empty()),
            on_submit_blocked: options.on_submit_blocked,
            card_fill_only: options.card_fill_only,
            processor_origins: options.processor_origins,
            background_blocked: AtomicBool::new(false),
            active: AtomicBool::new(true),
            blocked,
            timer: Mutex::new(None),
        });
        let settle = options.settle_ms.filter(|ms| *ms != 0.0 && !ms.is_nan()).unwrap_or(2500.0).clamp(100.0, 10_000.0);
        let (watching, shared) = (armed.clone(), self.shared.clone());
        *armed.timer.lock() = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs_f64(settle / 1000.0)).await;
            shared.disarm(&watching);
        }));
        *self.shared.active.lock() = Some(armed.clone());
        Ok(SubmitGuard { armed, shared: self.shared.clone() })
    }

    /// Ends the watch with that id (or the current one when none is given).
    pub fn disarm_submit_guard(&self, id: Option<u64>) {
        let current = self.shared.active.lock().clone();
        if let Some(current) = current
            && id.is_none_or(|id| id == current.id)
        {
            self.shared.disarm(&current);
        }
    }

    pub fn notify_navigation_complete(&self) {
        self.shared.disarm_current();
    }

    pub fn is_submit_guard_armed(&self) -> bool {
        self.shared.active.lock().as_ref().is_some_and(|armed| armed.active.load(Ordering::SeqCst))
    }
}

impl Drop for NavigationGuard {
    fn drop(&mut self) {
        self.shared.disarm_current();
        self.listening.take();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (cdp, session) = (self.cdp.clone(), self.session.clone());
            runtime.spawn(async move {
                let _ = cdp.send("Fetch.disable", json!({}), SendOptions::session(&session).millis(2000)).await;
            });
        }
    }
}

async fn fail(cdp: &CdpClient, session: &str, request_id: &Value) {
    let _ = cdp.send("Fetch.failRequest", json!({"requestId": request_id, "errorReason": "BlockedByClient"}), SendOptions::session(session)).await;
}

async fn decide(cdp: &CdpClient, session: &str, shared: &Shared, options: &GuardOptions, params: &Value) {
    let request_id = params.at("requestId");
    let request = params.at("request");
    let url = text_of(request.at("url"));
    let resource_type = text_of(params.at("resourceType"));
    let armed = shared.active.lock().clone();

    // Layer 2 (transient): the origin a secure fill may submit to, while the fill is submitting.
    if let Some(armed) = armed.filter(|armed| armed.active.load(Ordering::SeqCst)) {
        let frame = params.text("frameId");
        let secrets = armed.secrets.lock().clone();
        if (is_credential_bearing_request(request, &resource_type, armed.main_frame_id.as_deref(), frame) || carries_secret(&url, &secrets))
            && !is_approved_submit_origin(&Value::String(url.clone()), &armed.expected_origin, armed.allow_local_http)
            && !armed.processor_origins.iter().any(|origin| is_approved_submit_origin(&Value::String(url.clone()), &Value::String(origin.clone()), false))
        {
            let reason = "Blocked cross-origin credential submission at browser boundary.";
            let method = if bk_base::json::truthy(request.at("method")) { js::string(request.at("method")).to_uppercase() } else { "GET".to_owned() };
            let info = json!({"url": url, "method": method, "resourceType": resource_type, "reason": reason});
            // Still stop the request. A background lookup must not hide a later navigation.
            let post = request.text("postData").unwrap_or("");
            if armed.card_fill_only
                && matches!(resource_type.as_str(), "XHR" | "Fetch" | "Ping")
                && !carries_secret(&url, &secrets)
                && !carries_secret(post, &secrets)
            {
                armed.background_blocked.store(true, Ordering::SeqCst);
            } else if armed.blocked.borrow().is_none() {
                armed.blocked.send_replace(Some(info.clone()));
            }
            if let Some(told) = &armed.on_submit_blocked {
                told(&info);
            }
            (options.on_blocked)(&url, reason);
            fail(cdp, session, request_id).await;
            return;
        }
    }

    // Layer 1 (always): the scheme and address policy.
    let is_document = resource_type == "Document";
    let passes = (!is_document && (url.starts_with("data:") || url.starts_with("blob:"))) || (is_document && url == "about:blank");
    let verdict = async {
        if !passes {
            assert_safe_navigation_url_str(&url, options.resolver.as_ref(), options.allow_private).await?;
        }
        cdp.send("Fetch.continueRequest", json!({"requestId": request_id}), SendOptions::session(session)).await?;
        Ok::<(), Error>(())
    }
    .await;
    if let Err(error) = verdict {
        let message = if error.message().is_empty() { "Blocked by navigation policy" } else { error.message() };
        (options.on_blocked)(&url, message);
        fail(cdp, session, request_id).await;
    }
}
