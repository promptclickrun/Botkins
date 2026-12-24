//! Carrying out what the person approved (`desktop/desktop/secure-input.mjs`: `performSecureUse`,
//! `envExec`, `gitRead`, `#extensionFiller` and `#nativeFiller`, with `secure-env-exec.mjs` and
//! `secure-git-read.mjs`).
//!
//! A value is a [`Secret`] from the moment it is read until it has been used, and is cleared when it
//! is dropped. A command gets it in its environment only, never in its arguments, with its output
//! discarded by the system. A request that is answered with a redirect is an error, so a value never
//! goes to an address nobody approved.

// A failure carries what the card then shows. None of these is on a hot path, so it is not boxed.
#![allow(clippy::result_large_err)]

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_core::BoxFuture;
use bk_credentials::{credentials::scrub_text, secret::Secret};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    app_fill::{AppFillDriver, AppFillPermission, run_app_fill},
    browser::{Browser, BrowserCall, FillField, FillRequest, HostedCard, Resolved},
    outcome::SecureFailure,
    plan::{ExecSpec, HttpsHeader, validate_env_exec, validate_https_header},
    trusted::{Options as TrustOptions, resolve_trusted_executable},
};

/// The values of one operation, by key, in the order they were asked for.
pub type Values = Vec<(String, Secret)>;

/// Child environment a command starts with besides the secret.
const SAFE_CHILD_ENV_KEYS: [&str; 17] = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "SYSTEMROOT",
];
/// How long an operation may take when nothing says otherwise.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_ADVERTISEMENT: &str = "application/x-git-upload-pack-advertisement";

/// When an operation is over: it is stopped, or its time is up.
#[derive(Clone)]
pub struct Signal {
    pub cancel: CancellationToken,
    deadline: Instant,
}

impl Signal {
    pub fn new(cancel: CancellationToken, timeout: Duration) -> Self {
        Self { cancel, deadline: Instant::now() + timeout }
    }

    /// Thirty seconds, stopped by nothing else.
    pub fn default_timeout() -> Self {
        Self::new(CancellationToken::new(), DEFAULT_TIMEOUT)
    }

    pub fn is_stopped(&self) -> bool {
        self.cancel.is_cancelled()
    }

    pub fn is_late(&self) -> bool {
        Instant::now() >= self.deadline
    }

    /// Completes when the operation is over.
    pub async fn over(&self) {
        tokio::select! {
            () = self.cancel.cancelled() => {}
            () = tokio::time::sleep_until(self.deadline) => {}
        }
    }

    /// What an operation that was ended says.
    pub fn failure(&self) -> SecureFailure {
        if self.is_stopped() { SecureFailure::aborted() } else { SecureFailure::new("The operation was aborted due to timeout") }
    }

    /// Runs `work` until it ends or the operation is over.
    pub async fn guard<T>(&self, work: impl std::future::Future<Output = Result<T, SecureFailure>>) -> Result<T, SecureFailure> {
        tokio::select! {
            biased;
            () = self.over() => Err(self.failure()),
            done = work => done,
        }
    }
}

/// One field of a plan: where a value goes on a page and what it is a part of.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlanField {
    pub key: String,
    pub name: Option<String>,
    pub id: Option<String>,
    pub selector: Option<String>,
    pub reference: Option<String>,
    pub kind: Option<String>,
    pub source: Option<String>,
    pub auto_map: bool,
}

impl PlanField {
    fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("key", self.key.as_str());
        for (key, value) in [("name", &self.name), ("id", &self.id), ("selector", &self.selector), ("ref", &self.reference)] {
            out.set(key, value.as_deref());
        }
        if self.auto_map {
            out.put("autoMap", true);
        }
        out.set("source", self.source.as_deref());
        out.set("kind", self.kind.as_deref());
        Value::Object(out)
    }

    /// The field a described plan holds (`describe` of the secure inputs).
    pub fn from_described(field: &Value) -> Self {
        let text = |key: &str| field.text(key).map(str::to_owned);
        Self {
            key: field.text("key").unwrap_or_default().to_owned(),
            name: text("name"),
            id: text("id"),
            selector: text("selector"),
            reference: text("ref"),
            kind: text("kind"),
            source: text("source"),
            auto_map: field.yes("autoMap"),
        }
    }
}

/// An approved operation: where the values go and how. It holds no value.
#[derive(Clone, Debug, Default)]
pub struct UsePlan {
    pub operation: String,
    pub credential_kind: Option<String>,
    pub hosted_plan: Option<Value>,
    /// The key of each part of a hosted card (`number`, `expiry`, `cvv`).
    pub hosted_keys: Option<Vec<(String, String)>>,
    pub url: Option<String>,
    pub origin: Option<String>,
    pub destination: Option<String>,
    pub app: Option<String>,
    pub fields: Vec<PlanField>,
    pub auto_map: bool,
    pub native: Option<Map>,
    /// A submit that is wanted: `true` or `{ ref?, selector?, buttonText?, pressEnter? }`.
    pub submit: Option<Value>,
    pub http: Option<HttpsHeader>,
    pub exec: Option<ExecSpec>,
    pub extension: Option<Resolved>,
    pub destinations: Option<Vec<String>>,
    pub allow_local_http: bool,
    pub chat_id: Option<String>,
    pub bot_id: Option<String>,
    /// A routine's check reads the whole answer, or fails.
    pub routine_input: bool,
    pub title: Option<String>,
    pub preset: Option<String>,
}

impl UsePlan {
    /// The plan `describe` made of a request for private input.
    pub fn from_described(plan: &Value) -> Self {
        let submit = plan.has("submit").then(|| plan.at("submit")).filter(|submit| json::truthy(submit) || submit.is_object());
        Self {
            operation: plan.text("operation").unwrap_or_default().to_owned(),
            url: plan.text("url").map(str::to_owned),
            origin: plan.text("origin").map(str::to_owned),
            fields: plan.list("fields").iter().map(PlanField::from_described).collect(),
            submit: submit.cloned(),
            http: plan.at("http").is_object().then(|| validate_https_header(plan.at("http")).ok()).flatten(),
            allow_local_http: plan.yes("allowLocalHttp"),
            title: plan.text("title").map(str::to_owned),
            preset: plan.text("preset").map(str::to_owned),
            ..Self::default()
        }
    }

    /// The plan as the host's own window is told of it, when it fills a page there. No value is in it.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("operation", self.operation.as_str());
        out.set("url", self.url.as_deref());
        out.set("origin", self.origin.as_deref());
        out.set("destination", self.destination.as_deref());
        out.put("fields", self.fields.iter().map(PlanField::to_value).collect::<Vec<_>>());
        out.put("autoMap", self.auto_map);
        out.set("submit", self.submit.clone());
        if self.allow_local_http {
            out.put("allowLocalHttp", true);
        }
        out.set("chatId", self.chat_id.as_deref());
        out.set("botId", self.bot_id.as_deref());
        Value::Object(out)
    }
}

/// What HTTPS gives back.
pub struct HttpAnswer {
    pub status: u16,
    pub content_type: Option<String>,
    /// The start of the body, up to the limit asked for plus one byte.
    pub body: Vec<u8>,
}

impl HttpAnswer {
    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// One request that holds a secret.
pub struct HttpCall {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, Secret)>,
    pub body: Option<Secret>,
    /// Set for a form: the content type of its body.
    pub content_type: Option<&'static str>,
    /// How much of the answer is wanted: it reads one byte more, so a larger one can be told.
    pub max_body: usize,
}

/// The only way a value goes out over the network. An answer that redirects is an error. Tests put a
/// local listener behind it.
pub trait Fetch: Send + Sync {
    fn send(&self, call: HttpCall, signal: Signal) -> BoxFuture<Result<HttpAnswer, SecureFailure>>;
}

/// [`Fetch`] over the system's TLS.
#[derive(Default)]
pub struct Web;

impl Fetch for Web {
    fn send(&self, call: HttpCall, signal: Signal) -> BoxFuture<Result<HttpAnswer, SecureFailure>> {
        Box::pin(async move {
            let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|_| SecureFailure::new("fetch failed"))?;
            let method = reqwest::Method::from_bytes(call.method.as_bytes()).map_err(|_| SecureFailure::new("fetch failed"))?;
            let mut request = client.request(method, &call.url);
            for (name, value) in &call.headers {
                request = request.header(name.as_str(), value.expose());
            }
            if let Some(kind) = call.content_type {
                request = request.header("content-type", kind);
            }
            if let Some(body) = &call.body {
                request = request.body(body.expose().as_bytes().to_vec());
            }
            let mut response = signal.guard(async { request.send().await.map_err(|_| SecureFailure::new("fetch failed")) }).await?;
            if response.status().is_redirection() {
                return Err(SecureFailure::new("fetch failed"));
            }
            let status = response.status().as_u16();
            let content_type = response.headers().get("content-type").and_then(|value| value.to_str().ok()).map(str::to_owned);
            let mut body = Vec::new();
            while body.len() <= call.max_body {
                match signal.guard(async { response.chunk().await.map_err(|_| SecureFailure::new("fetch failed")) }).await {
                    Ok(Some(chunk)) => body.extend_from_slice(&chunk),
                    Ok(None) | Err(_) if status < 300 || !body.is_empty() => break,
                    Ok(None) => break,
                    Err(error) => return Err(error),
                }
            }
            body.truncate(call.max_body + 1);
            Ok(HttpAnswer { status, content_type, body })
        })
    }
}

/// Fills the field of a native app's window. The computer-use crate answers it.
pub trait NativeFill: Send + Sync {
    fn set_value(&self, target: Map, value: Secret, bot_id: &str, bot_name: &str, signal: Signal) -> BoxFuture<Result<Value, SecureFailure>>;
}

/// Fills a page in the host's own window (the desktop chat's side pane). A host without one refuses.
pub trait PageFill: Send + Sync {
    fn fill(&self, plan: Value, values: Value) -> BoxFuture<Result<Value, SecureFailure>>;
}

/// Fills a tab of a connected browser, with the values only for that tab and its origin.
#[derive(Clone)]
pub struct TabFiller {
    pub browser: Arc<dyn Browser>,
    pub call: BrowserCall,
}

/// Reads a variable of the environment.
pub type Env = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// What the carrying-out is given besides the plan and the values.
#[derive(Clone)]
pub struct Adapters {
    pub signal: Signal,
    pub tab: Option<TabFiller>,
    pub native: Option<(Arc<dyn NativeFill>, String)>,
    pub page: Option<Arc<dyn PageFill>>,
    pub app_driver: Option<Arc<dyn AppFillDriver>>,
    pub app_permission: Option<Arc<dyn AppFillPermission>>,
    pub fetch: Option<Arc<dyn Fetch>>,
    pub trusted_exec_dirs: Option<Vec<String>>,
    pub settings: Value,
    /// Reads a variable of the environment.
    pub env: Env,
    /// The computer's system ("darwin", "linux", "win32").
    pub platform: &'static str,
}

impl Adapters {
    pub fn new(signal: Signal) -> Self {
        Self {
            signal,
            tab: None,
            native: None,
            page: None,
            app_driver: None,
            app_permission: None,
            fetch: None,
            trusted_exec_dirs: None,
            settings: Value::Null,
            env: Arc::new(|name| std::env::var(name).ok()),
            platform: bk_core::platform(),
        }
    }
}

/// How operations are carried out. The tests of the secure inputs put their own in place.
pub trait Perform: Send + Sync {
    fn perform<'a>(&'a self, plan: &'a UsePlan, values: &'a Values, adapters: &'a Adapters) -> BoxFuture<Result<Option<Value>, SecureFailure>>;
}

/// The real thing: [`perform_secure_use`].
#[derive(Default)]
pub struct Real;

impl Perform for Real {
    fn perform<'a>(&'a self, plan: &'a UsePlan, values: &'a Values, adapters: &'a Adapters) -> BoxFuture<Result<Option<Value>, SecureFailure>> {
        let (plan, adapters) = (plan.clone(), adapters.clone());
        let values: Values = values.clone();
        Box::pin(async move { perform_secure_use(&plan, &values, &adapters).await })
    }
}

fn the_token(values: &Values) -> Option<&Secret> {
    values.first().map(|(_, value)| value)
}

/// The values that are text with something in it, to hide from what comes back.
fn exposed(values: &Values) -> Vec<&str> {
    values.iter().map(|(_, value)| value.expose()).filter(|value| !value.is_empty()).collect()
}

/// Carries out an approved operation with the values, and says what it did without any value.
pub async fn perform_secure_use(plan: &UsePlan, values: &Values, adapters: &Adapters) -> Result<Option<Value>, SecureFailure> {
    let signal = &adapters.signal;
    match plan.operation.as_str() {
        "native_fill" => {
            let Some((native, bot_name)) = &adapters.native else { return Err(SecureFailure::new("Native computer use is not enabled on this computer.")) };
            let target = plan.native.clone().unwrap_or_default();
            let value = the_token(values).cloned().unwrap_or_default();
            native.set_value(target, value, plan.bot_id.as_deref().unwrap_or_default(), bot_name, signal.clone()).await.map(Some)
        }
        "extension_fill" => match (&plan.extension, &adapters.tab) {
            (Some(_), Some(tab)) => fill_tab(tab, plan, values, signal).await.map(Some),
            _ => Err(SecureFailure::new("No connected browser extension tab is available for this fill.")),
        },
        "page_fill" | "page_fill_submit" => {
            if plan.extension.is_some() {
                return match &adapters.tab {
                    Some(tab) => fill_tab(tab, plan, values, signal).await.map(Some),
                    None => Err(SecureFailure::new("The approved browser extension is no longer available.")),
                };
            }
            let Some(page) = &adapters.page else {
                return Err(SecureFailure::new("Open the target page in a connected browser extension tab or the desktop chat's side pane first."));
            };
            let mut page_plan = plan.clone();
            if plan.operation == "page_fill_submit" && page_plan.submit.is_none() {
                page_plan.submit = Some(json!({}));
            }
            let mut wire = Map::new();
            for (key, value) in values {
                wire.put(key, value.expose());
            }
            let answer = page.fill(page_plan.to_value(), Value::Object(wire)).await;
            answer.map(Some)
        }
        "env_exec" => env_exec(plan, values, signal, adapters.trusted_exec_dirs.as_deref()).await.map(Some),
        "app_fill" => {
            let app = plan.app.clone().or_else(|| plan.destination.clone()).map_or(Value::Null, Value::from);
            let env = adapters.env.clone();
            run_app_fill(&app, values, &*env, &adapters.settings, adapters.platform, adapters.app_permission.as_deref(), adapters.app_driver.as_deref())
                .await
                .map(Some)
                .map_err(SecureFailure::from)
        }
        "https_header" => https_header(plan, values, adapters).await.map(Some),
        _ => {
            let token = the_token(values);
            let bearer_ok = |token: &Secret| !token.is_empty() && token.expose().bytes().all(|byte| (0x21..=0x7e).contains(&byte));
            if plan.operation != "https_form" && !token.is_some_and(bearer_ok) {
                return Err(SecureFailure::new("Invalid bearer token."));
            }
            if plan.operation == "git_read" {
                let url = plan.url.as_deref().unwrap_or_default();
                return git_read(url, token.cloned().unwrap_or_default(), adapters).await.map(|()| None);
            }
            if !matches!(plan.operation.as_str(), "https_form" | "bearer_get") {
                return Err(SecureFailure::new("Unknown secure operation."));
            }
            let fetch = adapters.fetch.clone().unwrap_or_else(|| Arc::new(Web));
            let url = plan.url.clone().unwrap_or_default();
            let call = if plan.operation == "https_form" {
                let mut form = url::form_urlencoded::Serializer::new(String::new());
                for (key, value) in values {
                    form.append_pair(key, value.expose());
                }
                HttpCall {
                    method: "POST".into(),
                    url,
                    headers: Vec::new(),
                    body: Some(Secret::new(form.finish())),
                    content_type: Some("application/x-www-form-urlencoded;charset=UTF-8"),
                    max_body: 0,
                }
            } else {
                let header = Secret::new(format!("Bearer {}", token.map(Secret::expose).unwrap_or_default()));
                HttpCall { method: "GET".into(), url, headers: vec![("Authorization".into(), header)], body: None, content_type: None, max_body: 0 }
            };
            let answer = fetch.send(call, signal.clone()).await?;
            if answer.is_ok() { Ok(None) } else { Err(SecureFailure::new("The destination declined the request.")) }
        }
    }
}

/// A request with the value in one header, as the plan chose.
async fn https_header(plan: &UsePlan, values: &Values, adapters: &Adapters) -> Result<Value, SecureFailure> {
    let http = match &plan.http {
        Some(http) => validate_https_header(&http.to_value())?,
        None => validate_https_header(&Value::Null)?,
    };
    let token = the_token(values).filter(|token| !token.is_empty() && !token.expose().contains(['\r', '\n', '\0']));
    let Some(token) = token else { return Err(SecureFailure::new("Invalid header secret value.")) };
    let mut headers: Vec<(String, Secret)> = http.extra_headers.iter().map(|(key, value)| (key.clone(), Secret::new(value.as_str()))).collect();
    headers.retain(|(key, _)| !key.eq_ignore_ascii_case(&http.header));
    headers.push((http.header.clone(), Secret::new(format!("{}{}", http.prefix, token.expose()))));
    let fetch = adapters.fetch.clone().unwrap_or_else(|| Arc::new(Web));
    let routine = plan.routine_input;
    let call = HttpCall {
        method: http.method.clone(),
        url: plan.url.clone().unwrap_or_default(),
        headers,
        body: http.body.as_deref().map(Secret::new),
        content_type: None,
        max_body: if routine { 1024 * 1024 } else { 64 * 1024 },
    };
    let answer = fetch.send(call, adapters.signal.clone()).await?;
    let secrets = exposed(values);
    if routine {
        // A check must see the whole response or none of it. A truncated value can look like a change.
        if !answer.is_ok() {
            return Err(SecureFailure::new("The routine's API request failed."));
        }
        if answer.body.len() > 1024 * 1024 {
            return Err(SecureFailure::new("The routine's API response is too large."));
        }
        let body = String::from_utf8_lossy(&answer.body).into_owned();
        if body.contains(token.expose()) || scrub_text(&body, &secrets) != body {
            return Err(SecureFailure::new("The API echoed the credential."));
        }
        return Ok(json!({"status": answer.status, "ok": true, "body": body}));
    }
    let raw = String::from_utf8_lossy(&answer.body).into_owned();
    let safe = scrub_text(js::head(&raw, 16_000), &secrets);
    if !answer.is_ok() {
        let mut failure = SecureFailure::new(format!("The destination declined the request (HTTP {}).", answer.status));
        failure.status = Some(answer.status);
        failure.body = Some(safe);
        return Err(failure);
    }
    Ok(json!({"status": answer.status, "ok": true, "body": safe}))
}

/// Checks read access to a Git repository over HTTPS with the token, and says only whether it worked.
pub async fn git_read(url: &str, token: Secret, adapters: &Adapters) -> Result<(), SecureFailure> {
    let failed = || SecureFailure::new("Repository access failed.");
    if adapters.signal.is_stopped() {
        return Err(adapters.signal.failure());
    }
    let mut endpoint = Url::parse(url).map_err(|_| failed())?;
    let path = endpoint.path().strip_suffix('/').unwrap_or(endpoint.path()).to_owned();
    endpoint.set_path(&format!("{path}/info/refs"));
    endpoint.query_pairs_mut().clear().append_pair("service", "git-upload-pack");
    let fetch = adapters.fetch.clone().unwrap_or_else(|| Arc::new(Web));
    let call = HttpCall {
        method: "GET".into(),
        url: endpoint.to_string(),
        headers: vec![("Authorization".into(), Secret::new(format!("Bearer {}", token.expose())))],
        body: None,
        content_type: None,
        max_body: 0,
    };
    let answer = fetch.send(call, Signal::new(adapters.signal.cancel.clone(), DEFAULT_TIMEOUT)).await.map_err(|_| failed())?;
    let advertised = answer.content_type.as_deref().and_then(|kind| kind.split(';').next()) == Some(GIT_ADVERTISEMENT);
    if answer.is_ok() && advertised && !adapters.signal.is_stopped() { Ok(()) } else { Err(failed()) }
}

/// Fills the tab that was pinned, with each value only where the plan says.
pub async fn fill_tab(tab: &TabFiller, plan: &UsePlan, values: &Values, signal: &Signal) -> Result<Value, SecureFailure> {
    let Some(target) = &plan.extension else { return Err(SecureFailure::new("The approved browser extension is no longer available.")) };
    if !tab.browser.can_fill() {
        return Err(SecureFailure::new("The browser bridge is not ready."));
    }
    let native = target.is_native() || target.device_id == "native";
    let lookup = |key: &str| values.iter().find(|(name, _)| name == key).map(|(_, value)| value);
    if let Some(hosted) = &plan.hosted_plan {
        fn keyed<'a>(keys: Option<&'a [(String, String)]>, kind: &'a str) -> &'a str {
            keys.and_then(|keys| keys.iter().find(|(name, _)| name == kind)).map_or(kind, |(_, key)| key.as_str())
        }
        let keys = plan.hosted_keys.as_deref();
        let keyed = |kind: &'static str| keyed(keys, kind);
        let part = |kind: &'static str| lookup(keyed(kind)).cloned();
        let expiry = part("expiry").and_then(|expiry| {
            let text = expiry.expose().to_owned();
            let (month, year) = text.split_once('/')?;
            let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
            (month.len() == 2 && digits(month) && matches!(year.len(), 2 | 4) && digits(year)).then(|| (month.to_owned(), year.to_owned()))
        });
        let (cvc, number) = (part("cvv"), part("number"));
        let usable = native && !tab.call.member && !tab.call.unattended && plan.submit.is_none();
        let (Some((month, year)), Some(cvc), Some(number), true) =
            (expiry, cvc.filter(|cvc| !cvc.is_empty()), number.filter(|number| !number.is_empty()), usable)
        else {
            return Err(SecureFailure::new("Invalid hosted card fill."));
        };
        let exp_year = year.parse::<u32>().unwrap_or(0) + if year.len() == 2 { 2000 } else { 0 };
        let card = HostedCard { number, cvc, exp_month: month.parse().unwrap_or(0), exp_year };
        let mut review = hosted.clone();
        review.put("submit", false);
        let result = signal.guard(tab.browser.payment_card_fill("native", review, card, &tab.call, signal.cancel.clone())).await?;
        if !json::truthy(result.at("filled"))
            || !result.no("submitted")
            || json::truthy(result.at("submitRefused"))
            || !json::truthy(result.at("secretTabProtected"))
        {
            return Err(SecureFailure::new("Hosted card fill was not confirmed."));
        }
        let names: Vec<Value> = ["number", "expiry", "cvv"].iter().map(|kind| Value::from(keyed(kind))).collect();
        return Ok(json!({"filled": names, "missing": []}));
    }
    let fields: Vec<FillField> = plan
        .fields
        .iter()
        .filter_map(|field| {
            let value = lookup(&field.key)?.clone();
            let named = field
                .name
                .clone()
                .filter(|name| !name.is_empty())
                .or_else(|| field.id.clone().filter(|id| !id.is_empty()))
                .unwrap_or_else(|| field.key.clone());
            Some(if native {
                FillField {
                    key: field.key.clone(),
                    name: field.name.clone().filter(|name| !name.is_empty()),
                    id: field.id.clone().filter(|id| !id.is_empty()),
                    selector: field.selector.clone().filter(|selector| !selector.is_empty()),
                    reference: field.reference.clone().filter(|reference| !reference.is_empty()),
                    kind: field.kind.clone().unwrap_or_default(),
                    source: field.source.clone(),
                    auto_map: field.auto_map,
                    value,
                }
            } else {
                FillField {
                    key: named,
                    name: None,
                    id: None,
                    selector: None,
                    reference: None,
                    kind: field.kind.clone().unwrap_or_default(),
                    source: field.source.clone(),
                    auto_map: field.auto_map,
                    value,
                }
            })
        })
        .collect();
    let submit = match (&plan.submit, native) {
        (Some(submit), _) if native || json::truthy(submit) || submit.is_object() => {
            if native {
                submit.clone()
            } else {
                Value::Bool(true)
            }
        }
        _ => Value::Bool(false),
    };
    let request = FillRequest {
        tab_id: target.tab_id.clone(),
        origin: target.origin.clone(),
        destinations: plan.destinations.clone(),
        doc_token: if native { target.doc_token.clone() } else { None },
        auto_map: plan.auto_map,
        fields,
        submit,
        allow_local_http: plan.allow_local_http,
    };
    signal.guard(tab.browser.secure_fill(&target.device_id, request, &tab.call, signal.cancel.clone())).await
}

/// Runs the approved program with the secret in its environment only. The program's output goes
/// nowhere. What comes back is whether it worked.
pub async fn env_exec(plan: &UsePlan, values: &Values, signal: &Signal, trusted_dirs: Option<&[String]>) -> Result<Value, SecureFailure> {
    if signal.is_stopped() {
        return Err(signal.failure());
    }
    let Some(exec) = &plan.exec else {
        return Err(SecureFailure::new("Provide a single absolute path to a trusted executable without spaces or shell operators."));
    };
    // The approved program, looked up again: a program that was replaced since is not run.
    let again = validate_env_exec(&exec.to_value(), trusted_dirs)?;
    let secrets: Vec<(&String, &Secret)> = values.iter().filter(|(_, value)| !value.is_empty()).map(|(key, value)| (key, value)).collect();
    if secrets.is_empty() {
        return Err(SecureFailure::new("No secret value provided for env_exec."));
    }
    for arg in &again.args {
        if secrets.iter().any(|(_, secret)| secret.len() >= 4 && arg.contains(secret.expose())) {
            return Err(SecureFailure::new("Secret values cannot be passed in command arguments."));
        }
    }
    let mut env: Vec<(String, String)> = SAFE_CHILD_ENV_KEYS.iter().filter_map(|key| std::env::var(key).ok().map(|value| ((*key).to_owned(), value))).collect();
    let mut keys: Vec<String> = Vec::new();
    if secrets.len() == 1 && !again.env_var.is_empty() {
        keys.push(again.env_var.clone());
        env.push((again.env_var.clone(), secrets[0].1.expose().to_owned()));
    } else {
        for (key, value) in &secrets {
            let target = if matches!(key.as_str(), "value" | "secret" | "token") { again.env_var.clone() } else { (*key).clone() };
            validate_env_exec(&json!({"command": again.resolved_path, "args": [], "envVar": target}), trusted_dirs)?;
            keys.push(target.clone());
            env.push((target, value.expose().to_owned()));
        }
    }
    let ran = run_verified(&again, env, signal, trusted_dirs).await;
    let summary = |ok: bool, code: i64, timed_out: bool| json!({"ok": ok, "exitCode": code, "timedOut": timed_out, "outputSuppressed": true, "exeSha256": again.exe_sha256});
    if signal.is_stopped() {
        return Err(SecureFailure::new("Command cancelled."));
    }
    match ran {
        Ran::Exited(0) => Ok(summary(true, 0, false)),
        Ran::Exited(code) => Err(failed_run(summary(false, code, false), format!("Command exited with code {code}."))),
        Ran::Signalled(name) => Err(failed_run(summary(false, 1, false), format!("Command terminated by signal {name}."))),
        Ran::TimedOut => Err(failed_run(summary(false, 1, true), "Command timed out.".to_owned())),
        Ran::NotStarted => Err(failed_run(summary(false, 1, false), "Command could not be started.".to_owned())),
        Ran::Replaced(message) => Err(failed_run(summary(false, 1, false), message)),
    }
}

fn failed_run(summary: Value, message: String) -> SecureFailure {
    let mut failure = SecureFailure::new(message);
    failure.exec = Some(summary);
    failure
}

enum Ran {
    Exited(i64),
    Signalled(String),
    TimedOut,
    NotStarted,
    Replaced(String),
}

/// Checks the program's identity once more right before starting it, and starts it with nothing but
/// the given environment and no output. It is stopped when the operation ends or its time is up.
async fn run_verified(exec: &ExecSpec, env: Vec<(String, String)>, signal: &Signal, trusted_dirs: Option<&[String]>) -> Ran {
    let checked = {
        let mut options = TrustOptions::host();
        options.trusted_dirs = trusted_dirs;
        resolve_trusted_executable(&exec.resolved_path, &options)
    };
    match checked {
        Ok(verified) if verified.resolved_path == exec.resolved_path && verified.exe_sha256.eq_ignore_ascii_case(&exec.exe_sha256) => {}
        Ok(_) => return Ran::Replaced("Executable identity changed before execution; re-approval required.".to_owned()),
        Err(error) => {
            return Ran::Replaced(if error.message().is_empty() {
                "Executable verification failed before execution.".to_owned()
            } else {
                error.message().to_owned()
            });
        }
    }
    let mut command = tokio::process::Command::new(&exec.resolved_path);
    command
        .args(&exec.args)
        .env_clear()
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(cwd) = &exec.cwd {
        command.current_dir(cwd);
    }
    bk_base::os::complete_environment(command.as_std_mut());
    let Ok(mut child) = command.spawn() else { return Ran::NotStarted };
    // The secret was handed to the system: the builder that held a copy goes now.
    drop(command);
    let limit = Duration::from_millis(exec.timeout_ms.clamp(1000, 120_000));
    let (mut timed_out, mut stopped) = (false, false);
    let outcome = tokio::select! {
        done = child.wait() => done,
        () = tokio::time::sleep(limit) => { timed_out = true; stop_child(&mut child).await },
        () = signal.over() => { stopped = true; stop_child(&mut child).await },
    };
    match outcome {
        Ok(_) if timed_out => Ran::TimedOut,
        // Windows names no signal in an exit status: Node names the one it ended the program with.
        Ok(_) if cfg!(windows) && stopped => Ran::Signalled("SIGTERM".to_owned()),
        Ok(status) => match status.code() {
            Some(code) => Ran::Exited(i64::from(code)),
            None => Ran::Signalled(signal_name(&status)),
        },
        Err(_) => Ran::NotStarted,
    }
}

/// Asks the program to end, and after 150 ms makes it.
async fn stop_child(child: &mut tokio::process::Child) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        // SAFETY: `pid` is the id of a child this process started and has not yet collected, so the signal can only reach it.
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    // Windows has no request to end: Node's `child.kill` ends the program at once.
    #[cfg(windows)]
    let _ = child.start_kill();
    tokio::select! {
        done = child.wait() => done,
        () = tokio::time::sleep(Duration::from_millis(150)) => {
            let _ = child.start_kill();
            child.wait().await
        }
    }
}

#[cfg(unix)]
fn signal_name(status: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match status.signal() {
        Some(libc::SIGTERM) => "SIGTERM".to_owned(),
        Some(libc::SIGKILL) => "SIGKILL".to_owned(),
        Some(libc::SIGINT) => "SIGINT".to_owned(),
        Some(libc::SIGHUP) => "SIGHUP".to_owned(),
        Some(libc::SIGSEGV) => "SIGSEGV".to_owned(),
        Some(libc::SIGABRT) => "SIGABRT".to_owned(),
        Some(libc::SIGPIPE) => "SIGPIPE".to_owned(),
        Some(other) => format!("SIG{other}"),
        None => "SIGTERM".to_owned(),
    }
}

#[cfg(not(unix))]
fn signal_name(_: &std::process::ExitStatus) -> String {
    "SIGTERM".to_owned()
}
