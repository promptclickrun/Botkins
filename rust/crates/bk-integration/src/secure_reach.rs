//! Where the secure inputs put a value the person gave (`secure-input.mjs`: `#browserBridge`,
//! `#extensionFiller`, `#nativeFiller`, `fillPage`): a tab of a paired or the built-in browser, a
//! password field of an app on this computer, or the page a desktop chat shows. The host fills it;
//! the bot never gets the value.
//!
//! The browser and computer use are made after the secure inputs, so they are named later.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, refuse};
use bk_browser::{
    feature::Browser as BrowserFeature,
    router::{Access, Context},
    secure::{FillOptions, SecureError},
};
use bk_computer::{Abort, computer::Who, feature::ComputerFeature};
use bk_core::{BoxFuture, Workspace};
use bk_credentials::secret::Secret;
use bk_secure::{
    browser::{Browser, BrowserCall, FillRequest, HostedCard},
    outcome::SecureFailure,
    perform::{NativeFill, PageFill, Signal},
    seams::Computer,
};
use tokio_util::sync::CancellationToken;

const NO_BRIDGE: &str = "The browser bridge is not ready.";

pub struct Reach {
    ws: Weak<Workspace>,
    browser: OnceLock<Weak<BrowserFeature>>,
    computer: OnceLock<Weak<ComputerFeature>>,
}

impl Reach {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), browser: OnceLock::new(), computer: OnceLock::new() })
    }

    pub fn connect_browser(&self, browser: &Arc<BrowserFeature>) {
        let _ = self.browser.set(Arc::downgrade(browser));
    }

    pub fn connect_computer(&self, computer: &Arc<ComputerFeature>) {
        let _ = self.computer.set(Arc::downgrade(computer));
    }

    fn browser(&self) -> Option<Arc<BrowserFeature>> {
        self.browser.get().and_then(Weak::upgrade)
    }

    fn computer(&self) -> Option<Arc<ComputerFeature>> {
        self.computer.get().and_then(Weak::upgrade)
    }
}

fn context(call: &BrowserCall, cancel: Option<CancellationToken>) -> Context {
    let named = |id: &str| Some(id.to_owned()).filter(|id| !id.is_empty());
    Context { cancel, bot_id: named(&call.bot_id), chat_id: named(&call.chat_id), unattended: call.unattended, member: call.member, purchase: None }
}

fn failure(error: SecureError) -> SecureFailure {
    SecureFailure { message: error.message, code: error.secure_code, field_keys: error.field_keys.unwrap_or_default(), ..SecureFailure::default() }
}

/// The fill as the browser takes it. The values are in it, so it goes to the browser and nowhere else.
fn payload(native: bool, request: FillRequest) -> Value {
    let FillRequest { tab_id, origin, destinations, doc_token, auto_map, fields, submit, allow_local_http } = request;
    let fields: Vec<Value> = fields
        .into_iter()
        .map(|field| {
            let mut out = Map::new();
            out.put("key", field.key);
            for (name, part) in [("name", field.name), ("id", field.id), ("selector", field.selector), ("ref", field.reference)] {
                if let Some(part) = part {
                    out.put(name, part);
                }
            }
            out.put("kind", field.kind);
            if let Some(source) = field.source.filter(|source| !source.is_empty()) {
                out.put("source", source);
            }
            if field.auto_map {
                out.put("autoMap", true);
            }
            out.put("value", field.value.expose());
            Value::Object(out)
        })
        .collect();
    let mut out = Map::new();
    out.put("tabId", tab_id);
    out.put("origin", origin);
    if let Some(destinations) = destinations {
        out.put("destinations", destinations);
    }
    if native && let Some(token) = doc_token.filter(|token| !token.is_empty()) {
        out.put("docToken", token);
    }
    if auto_map {
        out.put("autoMap", true);
    }
    out.put("fields", fields);
    out.put("submit", submit);
    if allow_local_http {
        out.put("allowLocalHttp", true);
    }
    Value::Object(out)
}

impl Browser for Reach {
    fn list(&self, call: &BrowserCall) -> BoxFuture<Vec<Value>> {
        let devices = self.browser().map(|browser| browser.router().devices(call.unattended, call.member)).unwrap_or_default();
        Box::pin(async move { devices })
    }

    fn tabs(&self, device: &str, call: &BrowserCall) -> BoxFuture<Result<Value>> {
        let (browser, device, context) = (self.browser(), device.to_owned(), context(call, None));
        Box::pin(async move {
            let Some(browser) = browser else { refuse!("{NO_BRIDGE}") };
            browser.router().call("browser_tabs", &json!({"browser": device}), &context).await
        })
    }

    fn bind_tab(&self, device: &str, tab: i64, origin: &str, allow_local_http: bool, call: &BrowserCall) -> BoxFuture<Result<Option<String>>> {
        let (browser, device, origin) = (self.browser(), device.to_owned(), origin.to_owned());
        let access = Access { member: call.member, unattended: call.unattended };
        Box::pin(async move {
            let Some(browser) = browser else { return Ok(None) };
            let fill = FillOptions { script: bk_checkout::scripts::SECURE_FILL, cancel: None };
            let bound = browser.router().bind_tab(&Value::from(device), &Value::from(tab), &Value::from(origin), allow_local_http, access, fill).await?;
            Ok(bound.as_ref().and_then(|bound| bound.text("docToken")).map(str::to_owned))
        })
    }

    fn can_fill(&self) -> bool {
        self.browser().is_some()
    }

    fn secure_fill(&self, device: &str, request: FillRequest, call: &BrowserCall, cancel: CancellationToken) -> BoxFuture<Result<Value, SecureFailure>> {
        let (browser, device) = (self.browser(), device.to_owned());
        let access = Access { member: call.member, unattended: call.unattended };
        let context = Context { bot_id: None, chat_id: None, ..context(call, Some(cancel.clone())) };
        let payload = payload(device == "native", request);
        Box::pin(async move {
            let Some(browser) = browser else { return Err(SecureFailure::new(NO_BRIDGE)) };
            let fill = FillOptions { script: bk_checkout::scripts::SECURE_FILL, cancel: Some(&cancel) };
            browser.router().secure_fill(&Value::from(device), &payload, access, &context, fill).await.map_err(failure)
        })
    }

    fn payment_inspect(&self, device: &str, request: Value, call: &BrowserCall) -> BoxFuture<Result<Value>> {
        let (browser, device, context) = (self.browser(), device.to_owned(), context(call, None));
        Box::pin(async move {
            let Some(browser) = browser else { refuse!("{NO_BRIDGE}") };
            browser.router().payment_inspect(&Value::from(device), &request, &context).await.map_err(Error::from)
        })
    }

    fn payment_card_fill(
        &self,
        device: &str,
        plan: Value,
        card: HostedCard,
        call: &BrowserCall,
        cancel: CancellationToken,
    ) -> BoxFuture<Result<Value, SecureFailure>> {
        let (browser, device, context) = (self.browser(), device.to_owned(), context(call, Some(cancel)));
        let mut payload = plan;
        payload.put("submit", false);
        payload.put("card", json!({"number": card.number.expose(), "cvc": card.cvc.expose(), "expMonth": card.exp_month, "expYear": card.exp_year}));
        Box::pin(async move {
            let Some(browser) = browser else { return Err(SecureFailure::new(NO_BRIDGE)) };
            browser.router().payment_card_fill(&Value::from(device), &payload, &context).await.map_err(failure)
        })
    }
}

impl Computer for Reach {
    fn resolve_secure_target(&self, target: Option<&Map>) -> BoxFuture<Result<Map>> {
        let computer = self.computer();
        let target = target.map_or(Value::Null, |target| Value::Object(target.clone()));
        Box::pin(async move {
            let Some(computer) = computer else { refuse!("Native secure fill is unavailable on this computer.") };
            match computer.computer().resolve_secure_target(&target).await? {
                Value::Object(found) => Ok(found),
                _ => refuse!("Invalid native secure field target."),
            }
        })
    }

    fn enabled(&self) -> bool {
        self.computer().is_some_and(|computer| computer.computer().enabled())
    }
}

impl NativeFill for Reach {
    fn set_value(&self, target: Map, value: Secret, bot_id: &str, bot_name: &str, signal: Signal) -> BoxFuture<Result<Value, SecureFailure>> {
        let computer = self.computer();
        let who = Who { bot_id: Some(bot_id.to_owned()), bot_name: Some(bot_name.to_owned()) };
        Box::pin(async move {
            let Some(computer) = computer else { return Err(SecureFailure::new("Native secure fill is unavailable on this computer.")) };
            let target = Value::Object(target);
            let fallback = !target.no("allowForegroundFallback");
            let abort = Abort::new();
            let stop = abort.signal();
            let work = computer.computer().secure_set_value(&target, value.expose(), fallback, &who, Some(&stop));
            tokio::pin!(work);
            let done = tokio::select! {
                done = &mut work => done,
                () = signal.cancel.cancelled() => {
                    abort.stop();
                    work.await
                }
            };
            done.map_err(|error| {
                let mut failure = SecureFailure::new(error.message());
                failure.code = error.code().map(str::to_owned);
                failure
            })
        })
    }
}

impl PageFill for Reach {
    fn fill(&self, plan: Value, values: Value) -> BoxFuture<Result<Value, SecureFailure>> {
        let ws = self.ws.upgrade();
        Box::pin(async move {
            let Some(ws) = ws else { return Err(SecureFailure::new("Botkins is closing")) };
            ws.host.fill_secure_page(plan, values).await.map_err(|error| SecureFailure::new(error.message()))
        })
    }
}
