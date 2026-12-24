//! What the checkout tests stand on: the built-in browser on a real headless Chrome (a temporary profile), checkout pages from a local
//! listener, and the card and token that are made up for the test. Skipped on a computer without Chrome.

#![allow(dead_code)]

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Value, json};
use bk_browser::{
    cdp::{Filter, SendOptions, Subscription},
    engine::{EngineOptions, FixedSettings, NativeBrowserEngine},
    router::Context,
};
use bk_checkout::payments::{Action, NativePayments};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

pub const FIELDS: &str = r#"<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">"#;
pub const TOTAL: &str = r#"<h1 data-testid="merchant-name">Fixture Store</h1>
  <div data-line-item data-one-time="true" data-sku="mug-blue">
    <span class="item-name">Mug</span> <span class="item-variant">Blue</span>
    <span class="item-quantity">2</span> at <span class="unit-price">$6.17</span>
  </div>
  <div class="delivery-summary">Standard delivery to Fixture Lane</div>
  <div class="shipping-total">Shipping: Free</div>
  <span id="total" data-testid="order-total" data-currency="USD">Order total: $12.34</span>"#;
pub const PAY: &str = r#"<button type="button" onclick="window.clicks++">Pay</button>"#;

/// A page the listener serves: `(content type, body)`.
pub type Page = (&'static str, String);

/// Serves pages from a closure on a port of 127.0.0.1. Gives the origin.
pub async fn serve(pages: impl Fn(&str) -> Option<Page> + Send + Sync + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let pages = Arc::new(pages);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let pages = pages.clone();
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 8192];
                let count = stream.read(&mut buffer).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buffer[..count]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let (kind, body) = pages(&path).unwrap_or(("text/plain", "not found".to_owned()));
                let _ = stream
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

pub const WORKER: &str = r#"self.addEventListener("activate", event => event.waitUntil(clients.claim()))"#;

/// The page every fixture is made of: counters of inputs and clicks, and the checkout around the html.
pub fn document(html: &str, plain: bool) -> String {
    let body =
        if plain { format!("<body><div id=\"app-shell\">{html}</div></body>") } else { format!("<main data-checkout-id=\"fixture-checkout\">{html}</main>") };
    format!(
        "<!doctype html><title>Fixture</title><script>window.clicks = window.inputs = 0; document.addEventListener('input', () => window.inputs++);</script>{body}"
    )
}

/// A checkout page and the browser that shows it.
/// One Chrome at a time: a computer under load makes the page's own timers late, and a test must not depend on that.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A browser and a listener that have opened nothing yet.
pub struct Bare {
    pub engine: Arc<NativeBrowserEngine>,
    pub payments: Arc<NativePayments>,
    pub origin: String,
    _dir: tempfile::TempDir,
    _turn: tokio::sync::MutexGuard<'static, ()>,
}

impl Bare {
    /// None when this computer has no Chrome.
    pub async fn new(pages: impl Fn(&str) -> Option<Page> + Send + Sync + 'static, fixture_origin: Option<String>) -> Option<Self> {
        let turn = ONE_AT_A_TIME.lock().await;
        let dir = tempfile::tempdir().expect("a folder");
        let engine = engine(dir.path()).await;
        if engine.executable().is_none() {
            eprintln!("skipped: no Chrome on this computer");
            return None;
        }
        let origin = serve(pages).await;
        let payments = NativePayments::new(&engine, fixture_origin);
        engine.set_payments(payments.clone());
        Some(Self { engine, payments, origin, _dir: dir, _turn: turn })
    }
}

pub struct Fixture {
    pub engine: Arc<NativeBrowserEngine>,
    pub payments: Arc<NativePayments>,
    pub origin: String,
    pub tab_id: u64,
    _bare: Bare,
}

pub async fn engine(dir: &std::path::Path) -> Arc<NativeBrowserEngine> {
    NativeBrowserEngine::new(EngineOptions {
        data_dir: Some(dir.to_path_buf()),
        settings: Arc::new(FixedSettings { display_mode: Some(json!("headless")), persist: false, ..FixedSettings::default() }),
        allow_private: true,
        idle_ms: Some(120_000),
        ..EngineOptions::default()
    })
}

impl Fixture {
    /// Opens `html` as the checkout page at `/checkout`. None when this computer has no Chrome.
    pub async fn new(html: &str) -> Option<Self> {
        Self::with(html, false, "/checkout", None).await
    }

    /// The same, with the page `plain` (no checkout marker), at `path`, with a processor served on a second port (`fixture_origin`).
    pub async fn with(html: &str, plain: bool, path: &str, fixture_origin: Option<String>) -> Option<Self> {
        let page = document(html, plain);
        Self::serving(
            move |path| match path.split('?').next().unwrap_or("/") {
                "/worker.js" => Some(("application/javascript", WORKER.to_owned())),
                "/fields" => Some(("text/html", document(FIELDS, true))),
                _ => Some(("text/html", page.clone())),
            },
            path,
            fixture_origin,
        )
        .await
    }

    /// A browser on pages of the test's own making, opened at `path`.
    pub async fn serving(pages: impl Fn(&str) -> Option<Page> + Send + Sync + 'static, path: &str, fixture_origin: Option<String>) -> Option<Self> {
        let bare = Bare::new(pages, fixture_origin).await?;
        let (engine, payments, origin) = (bare.engine.clone(), bare.payments.clone(), bare.origin.clone());
        let opened = engine.call("browser_open", &json!({"url": format!("{origin}{path}")}), Some("chat-1"), None).await.expect("the page opens");
        let tab_id = opened.at("id").as_u64().expect("a tab");
        Some(Self { engine, payments, origin, tab_id, _bare: bare })
    }

    /// The terms every call of the fixture starts from.
    pub fn args(&self) -> Value {
        json!({"tabId": self.tab_id, "origin": self.origin, "credentialType": "card", "currency": "usd", "expectedAmount": 1234})
    }

    pub async fn open(&self, url: &str) -> u64 {
        let opened = self.engine.call("browser_open", &json!({"url": url}), Some("chat-1"), None).await.expect("the page opens");
        opened.at("id").as_u64().expect("a tab")
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, Error> {
        self.engine.call(name, &args, Some("chat-1"), None).await
    }

    pub async fn inspect(&self, args: &Value) -> Result<Value, Error> {
        self.payments.run(Action::Inspect, args, &Context::default()).await
    }

    pub async fn review(&self, extra: Value) -> Value {
        let mut args = self.args();
        merge(&mut args, &json!({"phase": "review"}));
        merge(&mut args, &extra);
        self.inspect(&args).await.expect("the review answers")
    }

    pub async fn card(&self, args: &Value) -> Result<Value, Error> {
        self.payments.run(Action::Card, args, &Context::default()).await
    }

    pub async fn token(&self, args: &Value) -> Result<Value, Error> {
        self.payments.run(Action::LinkPayToken, args, &Context::default()).await
    }

    /// The page's own answer to an expression, for what a test needs to look at (counters and booleans, never a value that was written).
    pub async fn observe(&self, expression: &str) -> Value {
        self.observe_in(self.tab_id, expression).await
    }

    pub async fn observe_in(&self, tab_id: u64, expression: &str) -> Value {
        let tab = self.engine.tab(tab_id).expect("the tab is open");
        let cdp = self.engine.cdp().expect("a browser");
        let answer = cdp
            .send(
                "Runtime.evaluate",
                json!({"expression": expression, "returnByValue": true, "awaitPromise": true}),
                SendOptions::session(&tab.session_id).millis(10_000),
            )
            .await
            .expect("the page answers");
        assert!(answer.at("exceptionDetails").is_null(), "the page threw: {answer}");
        answer.at("result").at("value").clone()
    }

    /// A review's order, as the next call of the person's approval carries it.
    pub fn reviewed(&self, args: &Value, inspected: &Value) -> Value {
        assert_eq!(inspected.at("supported"), &Value::Bool(true), "{inspected}");
        let mut out = args.clone();
        out["expectedOrder"] = inspected.at("checkout").clone();
        out
    }

    pub async fn close(&self) {
        self.engine.close().await;
    }
}

/// Puts the fields of `extra` into `target`.
pub fn merge(target: &mut Value, extra: &Value) {
    if let (Some(target), Some(extra)) = (target.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
}

/// With `extra` added.
pub fn with(args: &Value, extra: Value) -> Value {
    let mut out = args.clone();
    merge(&mut out, &extra);
    out
}

/// A card made up for the test.
pub fn made_up_card() -> Value {
    json!({"number": "0000000000000000", "expMonth": 3, "expYear": 2032, "cvc": "000"})
}

/// An error that tells the person something: it has a code, and its words are not the code.
pub fn refused(error: &Error) -> bool {
    error.code().is_some_and(|code| !error.message().contains(code) && error.message().len() > 15)
}

pub async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Holds the page's navigation to `/away` for `delay` before the browser asks the guard about it. A second DevTools session that watches the same
/// requests is asked first, and the guard hears of a request only when that one has let it go. Gives how many it held.
pub async fn hold_leaving(engine: &NativeBrowserEngine, tab_id: u64, delay: Duration) -> (Subscription, Arc<AtomicUsize>) {
    let cdp = engine.cdp().expect("a browser");
    let target = engine.tab(tab_id).expect("the tab").target_id.clone();
    let attached = cdp.send("Target.attachToTarget", json!({"targetId": target, "flatten": true}), SendOptions::default()).await.expect("a second session");
    let session = attached.text("sessionId").expect("its id").to_owned();
    let held = Arc::new(AtomicUsize::new(0));
    let (client, answering, count) = (cdp.clone(), session.clone(), held.clone());
    let listening = cdp.on_event(Filter::Session(session.clone()), move |method, params, _| {
        if method != "Fetch.requestPaused" {
            return;
        }
        let (client, session, request) = (client.clone(), answering.clone(), params.at("requestId").clone());
        let wait = if params.at("request").text("url").is_some_and(|url| url.ends_with("/away")) {
            count.fetch_add(1, Ordering::SeqCst);
            delay
        } else {
            Duration::ZERO
        };
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let _ = client.send("Fetch.continueRequest", json!({"requestId": request}), SendOptions::session(&session)).await;
        });
    });
    cdp.send("Fetch.enable", json!({"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}), SendOptions::session(&session)).await.expect("it watches");
    (listening, held)
}

/// The host's own answers about a turn, which a test can change.
pub struct Host {
    pub owner: std::sync::atomic::AtomicBool,
    pub stopped: std::sync::atomic::AtomicBool,
    pub can_show: std::sync::atomic::AtomicBool,
    pub side_pane: std::sync::atomic::AtomicBool,
}

impl Host {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            owner: std::sync::atomic::AtomicBool::new(true),
            stopped: std::sync::atomic::AtomicBool::new(false),
            can_show: std::sync::atomic::AtomicBool::new(true),
            side_pane: std::sync::atomic::AtomicBool::new(true),
        })
    }

    pub fn set(flag: &std::sync::atomic::AtomicBool, value: bool) {
        flag.store(value, std::sync::atomic::Ordering::SeqCst);
    }

    fn get(flag: &std::sync::atomic::AtomicBool) -> bool {
        flag.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl bk_payments::agent_env::Env for Host {
    fn check_turn(&self, _turn: &bk_payments::agent_env::Turn) -> Result<(), bk_payments::agent_env::Fail> {
        Ok(())
    }
    fn owner_turn(&self, _turn: &bk_payments::agent_env::Turn) -> bool {
        Self::get(&self.owner)
    }
    fn turn_stopped(&self, _turn: &bk_payments::agent_env::Turn) -> bool {
        Self::get(&self.stopped)
    }
    fn can_show_browser(&self) -> bool {
        Self::get(&self.can_show)
    }
    fn active_fork(&self, _chat_id: &str) -> Option<String> {
        None
    }
}

impl bk_checkout::handoff::Policy for Host {
    fn side_pane_allowed(&self, _turn: &bk_payments::agent_env::Turn) -> bool {
        Self::get(&self.side_pane)
    }
}

/// A turn as the machine hands it over.
pub fn turn(chat: &str) -> bk_payments::agent_env::Turn {
    bk_payments::agent_env::Turn {
        chat_id: chat.to_owned(),
        bot_id: "bot-1".into(),
        bot_name: "Glory".into(),
        fork_id: String::new(),
        run_id: "run-1".into(),
        task: 1,
    }
}
