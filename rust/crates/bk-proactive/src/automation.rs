//! Counters of what the browser and computer drivers did, and the plain model call of workflow steps.
//!
//! Follows `desktop/desktop/automation-metrics.mjs` (counters, form shapes) and `automation-model.mjs` (`automationReply`).
//! Only closed words and numbers reach a readout. A scope is a recent bot/chat pair; its name is a salted hash, so
//! nothing a person typed or a page showed is kept.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{Ask, BoxFuture, Workspace};
use hmac::{Hmac, KeyInit, Mac};
use parking_lot::Mutex;
use sha2::Sha256;
use tokio_util::sync::CancellationToken;

use crate::util;

const TOOLS: [&str; 24] = [
    "browser_open",
    "browser_navigate",
    "browser_tabs",
    "browser_close_tab",
    "browser_snapshot",
    "browser_screenshot",
    "browser_type",
    "browser_select",
    "browser_click",
    "browser_press",
    "browser_scroll",
    "browser_wait",
    "browser_batch",
    "browser_goal",
    "browser_verify",
    "computer_apps",
    "computer_observe",
    "computer_act",
    "computer_batch",
    "computer_sequence",
    "computer_goal",
    "computer_desktop",
    "computer_task",
    "node_computer_task",
];
const ACTIONS: [&str; 16] = [
    "click",
    "double_click",
    "right_click",
    "type_text",
    "set_value",
    "press_key",
    "hotkey",
    "scroll",
    "drag",
    "type",
    "select",
    "press",
    "wait",
    "navigate",
    "verify",
    "fill",
];
const REASONS: [&str; 12] =
    ["approval", "captcha", "authentication", "payment", "sensitive", "ambiguous", "stale", "dialog", "timeout", "verification_failed", "blocked", "manual"];
/// The form fields a template may name.
const FIELDS: [&str; 9] =
    ["given-name", "family-name", "address-line1", "address-line2", "address-level2", "address-level1", "postal-code", "country", "country-name"];
/// How many bot/chat pairs are kept.
const RECENT: usize = 128;

#[derive(Clone, Default)]
struct Tasks {
    checked: u64,
    met: u64,
    false_successes: u64,
    total_ms: u64,
}

#[derive(Clone, Default)]
struct Totals {
    calls: u64,
    operations: u64,
    failures: u64,
    verified: u64,
    proof_failures: u64,
    false_successes: u64,
    takeovers: u64,
    total_ms: u64,
    max_ms: u64,
    /// Calls, milliseconds and failures of each tool, in the order the tools first appeared.
    by_tool: Vec<(String, [u64; 3])>,
    by_action: Vec<(String, u64)>,
    takeover_reasons: Vec<(String, u64)>,
    tasks: Tasks,
}

fn count<'a, T>(rows: &'a mut Vec<(String, T)>, key: &str, make: impl FnOnce() -> T) -> &'a mut T {
    let at = match rows.iter().position(|(name, _)| name == key) {
        Some(at) => at,
        None => {
            rows.push((key.to_owned(), make()));
            rows.len() - 1
        }
    };
    &mut rows[at].1
}

impl Totals {
    fn add(&mut self, event: &Event) {
        self.calls += 1;
        self.operations += event.operations.len() as u64;
        self.total_ms += event.ms;
        self.max_ms = self.max_ms.max(event.ms);
        let row = count(&mut self.by_tool, &event.tool, || [0; 3]);
        row[0] += 1;
        row[1] += event.ms;
        if event.failure {
            row[2] += 1;
            self.failures += 1;
        }
        if event.verified {
            self.verified += 1;
        }
        if event.mismatch {
            self.proof_failures += 1;
        }
        if event.false_success {
            self.false_successes += 1;
        }
        if let Some(reason) = &event.reason {
            self.takeover(reason);
        }
        for action in &event.operations {
            *count(&mut self.by_action, action, || 0) += 1;
        }
    }

    fn takeover(&mut self, reason: &str) {
        let category = if REASONS.contains(&reason) { reason } else { "other" };
        self.takeovers += 1;
        *count(&mut self.takeover_reasons, category, || 0) += 1;
    }

    /// As the snapshot shows it, with the mean time of a call.
    fn view(&self) -> Value {
        let table = |rows: &[(String, u64)]| Value::Object(rows.iter().map(|(key, n)| (key.clone(), json!(n))).collect::<Map>());
        let by_tool = self.by_tool.iter().map(|(tool, [calls, ms, failures])| (tool.clone(), json!({"calls": calls, "totalMs": ms, "failures": failures})));
        json!({
            "calls": self.calls, "operations": self.operations, "failures": self.failures, "verified": self.verified,
            "proofFailures": self.proof_failures, "falseSuccesses": self.false_successes, "takeovers": self.takeovers,
            "totalMs": self.total_ms, "maxMs": self.max_ms,
            "byTool": Value::Object(by_tool.collect::<Map>()),
            "byAction": table(&self.by_action),
            "takeoverReasons": table(&self.takeover_reasons),
            "tasks": {"checked": self.tasks.checked, "met": self.tasks.met, "falseSuccesses": self.tasks.false_successes, "totalMs": self.tasks.total_ms},
            "meanMs": if self.calls > 0 { util::num(self.total_ms as f64 / self.calls as f64) } else { json!(0) },
        })
    }
}

/// What one driver call came to.
struct Event {
    tool: String,
    ms: u64,
    operations: Vec<String>,
    failure: bool,
    verified: bool,
    mismatch: bool,
    false_success: bool,
    /// The takeover category when the call asked the person to take over.
    reason: Option<String>,
}

/// What a result proves about itself: `Some(false)` when any check says it did not work, `Some(true)` when one says it did.
fn proof(result: &Value) -> Option<bool> {
    let checks = [
        result.at("verified"),
        result.at("verification").at("ok"),
        result.at("verification").at("matched"),
        result.at("goal").at("met"),
        result.at("goal").at("ok"),
        result.at("outcome").at("matched"),
        result.at("outcome").at("ok"),
        result.at("check").at("ok"),
        result.at("check").at("matched"),
    ];
    if checks.iter().any(|check| **check == Value::Bool(false)) {
        return Some(false);
    }
    checks.iter().any(|check| **check == Value::Bool(true)).then_some(true)
}

fn failed(result: &Value) -> bool {
    result.no("ok") || result.no("success") || result.yes("isError") || result.truthy("error")
}

fn measure(driver: &str, name: &str, args: &Value, result: &Value, threw: bool, ms: u64) -> Event {
    let tool = if TOOLS.contains(&name) && name.starts_with(&format!("{driver}_")) { name } else { "other" };
    let batch = tool.ends_with("_batch") || tool == "computer_sequence";
    let steps = if batch {
        match args.at("steps") {
            Value::Null => args.at("actions"),
            steps => steps,
        }
    } else {
        &Value::Null
    };
    let rows: &[Value] = if batch { result.list("results") } else { &[] };
    // Count attempted steps when the driver returns them, not the unexecuted tail.
    let attempted = if result.at("results").is_array() {
        Some(rows.len())
    } else if threw {
        Some(0)
    } else {
        steps.as_array().map(Vec::len)
    };
    let ops: Vec<&Value> =
        if batch { steps.as_array().map(|steps| steps.iter().take(attempted.unwrap_or(steps.len())).collect()).unwrap_or_default() } else { vec![args] };
    let mut checks = vec![proof(result)];
    checks.extend(rows.iter().flat_map(|row| [proof(row), proof(row.at("result"))]));
    let rejected = threw
        || failed(result)
        || (tool.ends_with("computer_task") && result.text("status") == Some("paused"))
        || rows.iter().any(|row| failed(row) || failed(row.at("result")));
    let mismatch = checks.contains(&Some(false));
    let claimed = ["ok", "success", "clicked", "typed", "selected"].iter().any(|key| result.yes(key));
    let reason = [result.at("takeoverReason"), result.at("takeover").at("reason"), result.at("handoff").at("reason")]
        .into_iter()
        .find(|reason| !reason.is_null())
        .cloned()
        .or_else(|| result.truthy("dialog").then(|| json!("dialog")));
    let takeover = reason.is_some() || ["takeover", "needsTakeover", "requiresTakeover"].iter().any(|key| result.yes(key));
    let operations = ops
        .iter()
        .flat_map(|op| {
            let action = if batch || tool == "computer_act" {
                op.at("action").clone()
            } else {
                // `tool.slice(driver.length + 1)` is never an action of the closed set for "other".
                json!(tool.get(driver.chars().map(char::len_utf16).sum::<usize>() + 1..).unwrap_or(""))
            };
            if action == "fill" && op.at("fields").is_array() {
                return op.list("fields").iter().map(|field| if field.at("text").is_null() { "select" } else { "type" }.to_owned()).collect();
            }
            vec![match action.as_str() {
                Some(action) if ACTIONS.contains(&action) => action.to_owned(),
                _ => "other".to_owned(),
            }]
        })
        .collect();
    Event {
        tool: tool.to_owned(),
        ms,
        operations,
        failure: rejected || mismatch,
        verified: !rejected && !mismatch && checks.contains(&Some(true)),
        mismatch,
        false_success: !threw && (result.yes("falseSuccess") || (claimed && (mismatch || rejected))),
        reason: takeover.then(|| match reason.as_ref().and_then(Value::as_str) {
            Some(reason) if REASONS.contains(&reason) => reason.to_owned(),
            _ => "other".to_owned(),
        }),
    }
}

fn is_field(name: &Value) -> bool {
    name.as_str().is_some_and(|name| FIELDS.contains(&name))
}

/// The one element of a form that a field of a template names, when it can be written to the way the template did.
/// Templates describe fields only. Never replay a selector, value, ref, key or click.
fn target<'a>(elements: &'a Value, field: &str, action: &str) -> Option<&'a Value> {
    if !FIELDS.contains(&field) {
        return None;
    }
    let mut matches = elements.as_array()?.iter().filter(|element| element.text("autocomplete") == Some(field));
    let (element, rest) = (matches.next()?, matches.next());
    if rest.is_some() {
        return None;
    }
    let busy = ["disabled", "readOnly", "secure", "isSecret", "hasValue", "value"].iter().any(|key| element.truthy(key));
    let reference = element.text("ref")?;
    let numbered = reference.strip_prefix('e').is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()));
    if busy || !numbered {
        return None;
    }
    let kind = element.at("inputType");
    let role = element.text("role");
    match action {
        "type" if role == Some("textbox") && kind == "text" => Some(element),
        "select" if role == Some("combobox") && (!bk_base::json::truthy(kind) || kind == "select-one") => Some(element),
        _ => None,
    }
}

/// A form shape that went well: the fields it filled and how.
struct Template {
    /// Told apart from older ones, as the JavaScript tells an object by its identity.
    id: u64,
    steps: Vec<(String, String)>,
}

/// What was last seen of the form of a page.
struct Seen {
    elements: Vec<Value>,
    site: String,
    tab: Option<Value>,
    browser: Option<Value>,
}

struct Scope {
    key: String,
    totals: Totals,
    fields: Option<Seen>,
    form_site: Option<String>,
    template: Option<Template>,
}

struct Inner {
    all: Totals,
    salt: [u8; 32],
    /// Oldest first.
    recent: Vec<Scope>,
    made: u64,
}

impl Inner {
    fn hash(&self, parts: &Value) -> String {
        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&self.salt).unwrap_or_else(|_| unreachable!("a key of any length"));
        mac.update(parts.to_string().as_bytes());
        mac.finalize().into_bytes().iter().fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
    }

    fn key(&self, context: &Value) -> Option<String> {
        let (bot, chat) = (context.filled("botId")?, context.filled("chatId")?);
        Some(self.hash(&json!([bot, chat])))
    }

    /// The scope of a context: made and made the newest one when `create`, else only found.
    fn scope(&mut self, context: &Value, create: bool) -> Option<&mut Scope> {
        let key = self.key(context)?;
        let at = self.recent.iter().position(|scope| scope.key == key);
        if !create {
            return at.map(|at| &mut self.recent[at]);
        }
        let scope = match at {
            Some(at) => self.recent.remove(at),
            None => Scope { key, totals: Totals::default(), fields: None, form_site: None, template: None },
        };
        self.recent.push(scope);
        if self.recent.len() > RECENT {
            self.recent.remove(0);
        }
        self.recent.last_mut()
    }
}

/// The counters of one host, in memory only.
pub struct AutomationMetrics {
    inner: Mutex<Inner>,
}

impl Default for AutomationMetrics {
    fn default() -> Self {
        Self::new()
    }
}

impl AutomationMetrics {
    pub fn new() -> Self {
        AutomationMetrics { inner: Mutex::new(Inner { all: Totals::default(), salt: bk_base::random_bytes::<32>(), recent: Vec::new(), made: 0 }) }
    }

    /// Runs a driver call and counts what came of it. The result or the error goes through as it is.
    pub async fn wrap<E>(
        &self,
        driver: &str,
        name: &str,
        args: &Value,
        run: impl Future<Output = std::result::Result<Value, E>>,
        context: &Value,
    ) -> std::result::Result<Value, E> {
        let start = Instant::now();
        let outcome = run.await;
        let ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.add(driver, name, args, outcome.as_ref().ok(), ms, context);
        outcome
    }

    /// Counts one driver call; `answer` is `None` when it failed.
    fn add(&self, driver: &str, name: &str, args: &Value, answer: Option<&Value>, ms: u64, context: &Value) {
        let event = measure(driver, name, args, answer.unwrap_or(&Value::Null), answer.is_none(), ms);
        let mut inner = self.inner.lock();
        inner.all.add(&event);
        if let Some(scope) = inner.scope(context, true) {
            scope.totals.add(&event);
        }
    }

    /// Everything counted (`None`), or what one bot/chat pair did; a pair never seen has nothing.
    pub fn snapshot(&self, context: Option<&Value>) -> Value {
        let mut inner = self.inner.lock();
        match context {
            None => inner.all.view(),
            Some(context) => inner.scope(context, false).map_or_else(|| Totals::default().view(), |scope| scope.totals.view()),
        }
    }

    /// Keeps only the least structure of the latest observation of a page: fields, never values. Fills in
    /// `formBindings` of the page when the same site had a form shape that went well before.
    pub async fn observe_form(&self, name: &str, input: &Value, result: &mut Value, context: &Value) {
        let previous = {
            let mut inner = self.inner.lock();
            let Some(scope) = inner.scope(context, true) else { return };
            scope.fields.take()
        };
        if name == "browser_batch"
            && let Some(previous) = &previous
            && previous.tab.as_ref() == result.get("tabId")
            && previous.browser.as_ref() == result.get("browser")
            && has_length(input.at("verify"))
            && result.yes("verified")
            && self.remember_form(input.at("steps"), &Value::Array(previous.elements.clone()), result, context)
            && let Some(scope) = self.inner.lock().scope(context, true)
        {
            scope.form_site = Some(previous.site.clone());
        }
        let page = if name == "browser_snapshot" { result.clone() } else { result.at("snapshot").clone() };
        if !bk_base::json::truthy(&page) || !page.at("elements").is_array() || page.truthy("dialog") || input.truthy("delta") || result.no("ok") {
            return;
        }
        let Some(url) = page.text("url").and_then(|url| url::Url::parse(url).ok()) else { return };
        if !matches!(url.scheme(), "http" | "https") {
            return;
        }
        let elements: Vec<Value> = page
            .list("elements")
            .iter()
            .filter(|element| is_field(element.at("autocomplete")))
            .take(RECENT)
            .map(|element| {
                let mut out = Map::new();
                for key in ["autocomplete", "ref", "role", "inputType"] {
                    if element.has(key) {
                        out.put(key, element.at(key).clone());
                    }
                }
                out.put("disabled", ["disabled", "readOnly", "secure", "isSecret", "hasValue", "value"].iter().any(|key| element.truthy(key)));
                Value::Object(out)
            })
            .collect();
        let has_elements = !elements.is_empty();
        let template_wanted = {
            let mut inner = self.inner.lock();
            let site = inner.hash(&json!([result.get("browser").cloned().unwrap_or(Value::Null), url.origin().ascii_serialization()]));
            let Some(scope) = inner.scope(context, true) else { return };
            scope.fields = Some(Seen { elements, site: site.clone(), tab: result.get("tabId").cloned(), browser: result.get("browser").cloned() });
            scope.form_site.as_deref() == Some(site.as_str())
        };
        if !template_wanted {
            return;
        }
        let bindings = self.resolve_form(|| async { page }, context).await;
        match bindings {
            Some(bindings) => {
                // On the page itself: the answer for a snapshot, else the snapshot inside the answer.
                let page = if name == "browser_snapshot" { Some(&mut *result) } else { result.get_mut("snapshot") };
                if let Some(page) = page.and_then(Value::as_object_mut) {
                    page.put("formBindings", bindings);
                }
            }
            None if has_elements => {
                if let Some(scope) = self.inner.lock().scope(context, true) {
                    scope.template = None;
                }
            }
            None => {}
        }
    }

    /// A pause the host asked for, with no driver answer of its own.
    pub fn record_takeover(&self, reason: &str, context: &Value) {
        let mut inner = self.inner.lock();
        inner.all.takeover(reason);
        if let Some(scope) = inner.scope(context, true) {
            scope.totals.takeover(reason);
        }
    }

    /// Independent proof, apart from the tool results, whether the whole task came out.
    pub fn record_goal(&self, met: bool, claimed: bool, elapsed_ms: f64, context: &Value) {
        if !elapsed_ms.is_finite() || elapsed_ms < 0.0 {
            return;
        }
        let spent = (elapsed_ms + 0.5).floor() as u64;
        let mut inner = self.inner.lock();
        let tick = |tasks: &mut Tasks| {
            tasks.checked += 1;
            tasks.total_ms += spent;
            if met {
                tasks.met += 1;
            } else if claimed {
                tasks.false_successes += 1;
            }
        };
        tick(&mut inner.all.tasks);
        if let Some(scope) = inner.scope(context, true) {
            tick(&mut scope.totals.tasks);
        }
    }

    /// Keeps the shape of a form that went well. Host only: a separate positive check of the whole batch is needed.
    pub fn remember_form(&self, steps: &Value, elements: &Value, result: &Value, context: &Value) -> bool {
        let mut inner = self.inner.lock();
        inner.made += 1;
        let id = inner.made;
        let Some(scope) = inner.scope(context, true) else { return false };
        scope.template = None;
        let Some(steps) = steps.as_array() else { return false };
        let Some(elements_list) = elements.as_array() else { return false };
        if steps.is_empty() || steps.len() > FIELDS.len() || !result.yes("ok") || failed(result) || proof(result) != Some(true) {
            return false;
        }
        if result.at("completedSteps").as_f64() != Some(steps.len() as f64)
            || ["dialog", "takeover", "takeoverReason", "falseSuccess"].iter().any(|key| result.truthy(key))
            || result
                .list("results")
                .iter()
                .any(|row| failed(row) || failed(row.at("result")) || proof(row) == Some(false) || proof(row.at("result")) == Some(false))
        {
            return false;
        }
        let mut template: Vec<(String, String)> = Vec::new();
        for step in steps {
            let action = step.text("action").filter(|action| matches!(*action, "type" | "select"));
            let (true, Some(action)) = (step.truthy("ref"), action) else { return false };
            let allowed: &[&str] = if action == "type" { &["action", "ref", "text", "clear"] } else { &["action", "ref", "value"] };
            if step.as_object().is_none_or(|step| step.keys().any(|key| !allowed.contains(&key.as_str()))) {
                return false;
            }
            let Some(field) = elements_list
                .iter()
                .find(|element| element.at("ref") == step.at("ref"))
                .and_then(|element| element.text("autocomplete"))
                .filter(|field| !field.is_empty())
            else {
                return false;
            };
            if target(elements, field, action).map(|element| element.at("ref")) != Some(step.at("ref")) || template.iter().any(|(name, _)| name == field) {
                return false;
            }
            template.push((field.to_owned(), action.to_owned()));
        }
        scope.template = Some(Template { id, steps: template });
        true
    }

    /// The bindings of a remembered shape to the fresh elements of a page: incomplete ones, never steps to run. The
    /// caller supplies the values and applies the same policy and checks as for a new form.
    pub async fn resolve_form<F: Future<Output = Value>>(&self, read: impl FnOnce() -> F, context: &Value) -> Option<Value> {
        let (id, steps) = {
            let mut inner = self.inner.lock();
            let template = inner.scope(context, false)?.template.as_ref()?;
            (template.id, template.steps.clone())
        };
        let snapshot = read().await;
        let same = self.inner.lock().scope(context, false).and_then(|scope| scope.template.as_ref()).map(|template| template.id) == Some(id);
        if snapshot.truthy("dialog") || !same {
            return None;
        }
        let mut bindings: Vec<Value> = Vec::new();
        for (field, action) in &steps {
            let element = target(snapshot.at("elements"), field, action)?;
            if bindings.iter().any(|binding| binding.at("ref") == element.at("ref")) {
                return None;
            }
            bindings.push(json!({"field": field, "action": action, "ref": element.at("ref")}));
        }
        Some(Value::Array(bindings))
    }

    /// The scopes kept, for a test.
    pub fn scopes(&self) -> usize {
        self.inner.lock().recent.len()
    }
}

impl bk_core::Automation for AutomationMetrics {
    fn called(&self, driver: &str, name: &str, args: &Value, answer: Option<&Value>, ms: u64, who: &Value) {
        self.add(driver, name, args, answer, ms, who);
    }

    fn observed(self: Arc<Self>, name: String, args: Value, mut answer: Value, who: Value) -> BoxFuture<Value> {
        Box::pin(async move {
            self.observe_form(&name, &args, &mut answer, &who).await;
            answer
        })
    }

    fn paused(&self, reason: &str) {
        self.record_takeover(reason, &Value::Null);
    }
}

/// Whether `value.length` is more than nothing (a list with items or a text).
fn has_length(value: &Value) -> bool {
    match value {
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => !text.is_empty(),
        _ => false,
    }
}

/// A model's answer with no tools and nobody watching, for a workflow's Model step or a routine's setup. The caller
/// holds the auxiliary slot.
pub async fn automation_reply(
    ws: &Arc<Workspace>,
    choice: &Value,
    prompt: &str,
    instructions: &str,
    timeout: Option<Duration>,
    cancel: &CancellationToken,
) -> Result<String> {
    if cancel.is_cancelled() {
        return Err(Error::new("This operation was aborted"));
    }
    let folder = ws.dir().join("files").join("workflows");
    std::fs::create_dir_all(&folder).map_err(|error| Error::new(error.to_string()))?;
    let mut session = Map::new();
    session.put("approval", "ask");
    session.put("sourcesOnly", true);
    session.put("unattended", true);
    session.put("temporary", true);
    session.put("coding", false);
    session.put("skills", json!({"directories": [], "disabled": []}));
    session.put("mcpServers", json!({}));
    session.put("plugins", json!([]));
    let ask = Ask {
        purpose: "wf-model",
        model: choice.clone(),
        instructions: instructions.to_owned(),
        context: String::new(),
        prompt: prompt.to_owned(),
        folder: Some(folder),
        timeout: Some(timeout.unwrap_or(Duration::from_millis(120_000))),
        cancel: cancel.clone(),
        session,
        ..Ask::default()
    };
    let reply = ws.engine().ask(ws, ask).await?;
    Ok(bk_base::js::trim(&reply.text).to_owned())
}
