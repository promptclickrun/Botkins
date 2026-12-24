//! The guard on every request of a page: the browser asks before it sends one, and nothing goes to
//! a private network, an unsafe scheme, or (while a secure fill is submitting) another origin than
//! the one the person approved.
//!
//! Follows `installNavigationGuard` in `desktop/desktop/browser/policy.mjs`. It uses the DevTools
//! `Fetch` domain, so nothing else may enable or disable `Fetch` on a guarded page.

use std::{
    collections::HashMap,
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
    /// How long the watch lasts at most: 100 ms to 10 s, 2.5 s unless said. Up to 10 s more while something is on its way to another site.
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

/// What the page said it is sending, before the browser asks about it. Chromium tells of a request
/// when the page makes it, and asks to let it go later: on a slow computer, much later.
#[derive(Default)]
struct News {
    /// The page's own document goes to an approved address, or went on to another one.
    leaving: bool,
    /// What will be stopped when the browser asks, and the frame it is in: a navigation that was
    /// asked for (by its frame) and a request on its way (by its number).
    undecided: HashMap<String, String>,
}

/// What the rule for a submission says of a request.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Passes,
    /// Stopped, but it says nothing about the payment.
    Background,
    Refused,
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
    news: watch::Sender<News>,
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

    fn verdict(&self, request: &Value, resource_type: &str, frame: Option<&str>) -> Verdict {
        let secrets = self.secrets.lock().clone();
        let url = text_of(request.at("url"));
        let bearing = is_credential_bearing_request(request, resource_type, self.main_frame_id.as_deref(), frame) || carries_secret(&url, &secrets);
        let address = Value::String(url.clone());
        if !bearing
            || is_approved_submit_origin(&address, &self.expected_origin, self.allow_local_http)
            || self.processor_origins.iter().any(|origin| is_approved_submit_origin(&address, &Value::String(origin.clone()), false))
        {
            return Verdict::Passes;
        }
        // Still stop the request. A background lookup must not hide a later navigation.
        if self.card_fill_only
            && matches!(resource_type, "XHR" | "Fetch" | "Ping")
            && !carries_secret(&url, &secrets)
            && !carries_secret(request.text("postData").unwrap_or(""), &secrets)
        {
            return Verdict::Background;
        }
        Verdict::Refused
    }

    /// Takes one event of the page, on the thread that reads the browser's messages: whatever the
    /// browser answers after it is read with this already known.
    fn hear(&self, method: &str, params: &Value) {
        let frame = params.text("frameId");
        let is_main = frame.is_some() && frame == self.main_frame_id.as_deref();
        match method {
            // A later navigation of a frame takes the place of the one before.
            "Page.frameRequestedNavigation" if params.text("disposition").is_none_or(|place| place == "currentTab") => {
                let sent = if params.text("reason") == Some("formSubmissionPost") { "POST" } else { "GET" };
                let verdict = self.verdict(&json!({"url": params.at("url"), "method": sent}), "Document", frame);
                self.note(format!("frame {}", frame.unwrap_or("")), frame, verdict, is_main);
            }
            // The browser asks for the check of a cross-origin call itself, and never about it.
            "Network.requestWillBeSent" if params.text("type") != Some("Preflight") => {
                let kind = params.text("type").unwrap_or("");
                let verdict = self.verdict(params.at("request"), kind, frame);
                self.note(request_key(params.at("requestId")), frame, verdict, is_main && kind == "Document");
            }
            "Network.loadingFailed" | "Network.loadingFinished" => self.decided(params.at("requestId")),
            "Page.frameStoppedLoading" | "Page.frameDetached" => self.arrived(frame),
            "Page.frameNavigated" => self.arrived(params.at("frame").text("id")),
            _ => {}
        }
    }

    fn note(&self, key: String, frame: Option<&str>, verdict: Verdict, leaves: bool) {
        self.news.send_if_modified(|news| {
            let before = (news.leaving, news.undecided.len());
            if leaves {
                news.leaving = verdict != Verdict::Refused;
            }
            if verdict == Verdict::Refused {
                news.undecided.insert(key, frame.unwrap_or("").to_owned());
            } else {
                news.undecided.remove(&key);
            }
            before != (news.leaving, news.undecided.len())
        });
    }

    fn decided(&self, request: &Value) {
        self.news.send_if_modified(|news| news.undecided.remove(&request_key(request)).is_some());
    }

    /// The frame shows a document, stopped loading or went away: nothing of it is on its way.
    fn arrived(&self, frame: Option<&str>) {
        self.news.send_if_modified(|news| {
            let before = news.undecided.len();
            news.undecided.retain(|_, held| Some(held.as_str()) != frame);
            before != news.undecided.len()
        });
    }
}

fn request_key(id: &Value) -> String {
    format!("request {}", text_of(id))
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

    /// The page went on to another document: the watch is over, and nothing is on its way.
    fn navigated(&self) {
        let armed = self.active.lock().take();
        if let Some(armed) = armed {
            armed.disarm();
            armed.news.send_replace(News { leaving: true, undecided: HashMap::new() });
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

    /// Whether the watch ended by its own timer while the page was still there: what the page did
    /// since is not known.
    pub fn expired(&self) -> bool {
        !self.active() && !self.armed.news.borrow().leaving
    }

    /// Waits until it is known where the page goes: to an approved address, on to another
    /// document, or nowhere because it was stopped. Never ends for a page that stays.
    pub async fn leaves(&self) {
        let (mut blocked, mut news) = (self.armed.blocked.subscribe(), self.armed.news.subscribe());
        tokio::select! {
            _ = blocked.wait_for(Option::is_some) => {}
            _ = news.wait_for(|news| news.leaving) => {}
        }
    }

    /// Waits until the browser has decided about everything the page is known to have sent to an
    /// address that is not approved. Whoever waits sets the limit: when the watch has [expired],
    /// this may never come.
    ///
    /// [expired]: Self::expired
    pub async fn decided(&self) {
        let (mut blocked, mut news) = (self.armed.blocked.subscribe(), self.armed.news.subscribe());
        tokio::select! {
            _ = blocked.wait_for(Option::is_some) => {}
            _ = news.wait_for(|news| news.undecided.is_empty()) => {}
        }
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
        let shared_news = shared.clone();
        let hearing = (cdp.clone(), session.to_owned(), shared.clone(), options);
        let listening = cdp.on_event(Filter::Session(session.to_owned()), move |method, params, _| {
            if method != "Fetch.requestPaused" {
                let armed = shared_news.active.lock().clone();
                if let Some(armed) = armed {
                    armed.hear(method, params);
                }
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
            news: watch::Sender::new(News::default()),
            timer: Mutex::new(None),
        });
        let settle = options.settle_ms.filter(|ms| *ms != 0.0 && !ms.is_nan()).unwrap_or(2500.0).clamp(100.0, 10_000.0);
        let (watching, shared) = (armed.clone(), self.shared.clone());
        *armed.timer.lock() = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs_f64(settle / 1000.0)).await;
            // What is on its way to another site is still stopped when the browser comes to it, on a slow computer after that time.
            let mut news = watching.news.subscribe();
            let _ = tokio::time::timeout(Duration::from_secs(10), news.wait_for(|news| news.undecided.is_empty())).await;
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
        self.shared.navigated();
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
        let verdict = armed.verdict(request, &resource_type, params.text("frameId"));
        if verdict != Verdict::Passes {
            let reason = "Blocked cross-origin credential submission at browser boundary.";
            let method = if bk_base::json::truthy(request.at("method")) { js::string(request.at("method")).to_uppercase() } else { "GET".to_owned() };
            let info = json!({"url": url, "method": method, "resourceType": resource_type, "reason": reason});
            if verdict == Verdict::Background {
                armed.background_blocked.store(true, Ordering::SeqCst);
            } else if armed.blocked.borrow().is_none() {
                armed.blocked.send_replace(Some(info.clone()));
            }
            armed.decided(params.at("networkId"));
            if let Some(told) = &armed.on_submit_blocked {
                told(&info);
            }
            (options.on_blocked)(&url, reason);
            fail(cdp, session, request_id).await;
            return;
        }
        armed.decided(params.at("networkId"));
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
