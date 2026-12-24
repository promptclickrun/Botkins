//! What a batch of browser steps may hold, and how it runs: the checks on a step and a page
//! condition, the wait that repeats a read until it holds, and the sequence with its final checks.
//!
//! Follows `desktop/desktop/browser/execution.mjs`. The same rules serve the native engine and the
//! phone's extension, so every sentence here is what both tell a bot.

use std::{future::Future, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Value, js, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use url::Url;

const TARGET: [&str; 2] = ["ref", "selector"];
const CONDITION: [&str; 11] = ["ref", "selector", "text", "urlContains", "state", "textEquals", "value", "checked", "selectedLabel", "timeoutMs", "stableMs"];
const NUMERIC: [&str; 7] = ["x", "y", "index", "amount", "timeoutMs", "stableMs", "ms"];
const BOOLEANS: [&str; 4] = ["doubleClick", "clear", "submit", "checked"];
const FILL_FIELD: [&str; 6] = ["ref", "selector", "text", "value", "label", "index"];
/// Most steps in a batch, and most actions (a fill counts each field).
pub const MAX_STEPS: usize = 15;
const BATCH_MS: u64 = 45_000;
const READY_MAX_MS: f64 = 25_000.0;
const READY_DEFAULT_MS: f64 = 10_000.0;
const POLL_MS: u64 = 60;

/// An error of a step, with whether the batch may go on after it (a miss before anything was done).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepError {
    pub message: String,
    pub skippable: bool,
}

impl StepError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), skippable: false }
    }

    /// A miss before anything was done: a batch that doesn't stop on errors may go on.
    pub fn skippable(message: impl Into<String>) -> Self {
        Self { message: message.into(), skippable: true }
    }

    /// The error of a step that was stopped.
    pub fn stopped() -> Self {
        Self::new("Stopped.")
    }
}

impl From<Error> for StepError {
    fn from(error: Error) -> Self {
        Self::new(error.message())
    }
}

impl From<crate::cdp::CdpError> for StepError {
    fn from(error: crate::cdp::CdpError) -> Self {
        Self::new(error.message)
    }
}

impl From<StepError> for Error {
    fn from(error: StepError) -> Self {
        Error::new(error.message)
    }
}

fn actions(action: &str) -> Option<Vec<&'static str>> {
    let with_target = |extra: &[&'static str]| {
        let mut all = TARGET.to_vec();
        all.extend_from_slice(extra);
        Some(all)
    };
    match action {
        "click" => with_target(&["text", "x", "y", "doubleClick", "timeoutMs"]),
        "type" => with_target(&["text", "clear", "submit", "timeoutMs"]),
        "select" => with_target(&["value", "label", "index", "timeoutMs"]),
        "fill" => Some(vec!["fields"]),
        "press" => Some(vec!["key"]),
        "scroll" => Some(vec!["selector", "direction", "amount"]),
        "navigate" => Some(vec!["url"]),
        "wait" => {
            let mut all = CONDITION.to_vec();
            all.push("ms");
            Some(all)
        }
        "verify" => Some(CONDITION.to_vec()),
        _ => None,
    }
}

/// Whether a value is a number that is not negative (JSON has no infinity).
fn is_plain_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.is_finite() && number >= 0.0)
}

fn trimmed_empty(value: &Value) -> bool {
    js::trim(value.as_str().unwrap_or("")).is_empty()
}

fn present(value: &Value) -> bool {
    !value.is_null()
}

/// Checks the fields of a wait or a check. Gives whether there is something to wait for (a
/// selector, ref, text or address part); with `required`, nothing to wait for is an error.
pub fn validate_condition(condition: &Value, required: bool) -> Result<bool, Error> {
    for key in CONDITION {
        let value = condition.at(key);
        if value.is_null() {
            continue;
        }
        let wrong = if NUMERIC.contains(&key) {
            !is_plain_number(value)
        } else if key == "checked" {
            !value.is_boolean()
        } else {
            !value.is_string()
        };
        if wrong {
            return Err(Error::new(format!("Invalid wait condition: {key}.")));
        }
        if ["selector", "ref", "text", "urlContains"].contains(&key) && trimmed_empty(value) {
            return Err(Error::new(format!("Empty wait condition: {key}.")));
        }
    }
    if present(condition.at("state")) && !["visible", "actionable", "hidden"].contains(&condition.text("state").unwrap_or("")) {
        return Err(Error::new("Invalid target state."));
    }
    let has_ref = json::truthy(condition.at("ref"));
    let has_selector = json::truthy(condition.at("selector"));
    if has_ref && has_selector {
        return Err(Error::new("Specify only one target."));
    }
    let compare = ["value", "checked", "selectedLabel", "textEquals"].iter().any(|key| present(condition.at(key)));
    let state = condition.truthy("state");
    if (compare || state) && !(has_ref || has_selector) {
        return Err(Error::new("A target check needs a ref or selector."));
    }
    if compare && condition.text("state") == Some("hidden") {
        return Err(Error::new("Cannot check a hidden value."));
    }
    let has_condition = has_selector || has_ref || condition.truthy("text") || condition.truthy("urlContains");
    if !has_condition && required {
        return Err(Error::new("Verification requires a condition."));
    }
    Ok(has_condition)
}

fn validate_step(step: &Value, n: usize) -> Result<Value, Error> {
    let Some(object) = step.as_object() else { return Err(Error::new(format!("Batch step {n} must be an object."))) };
    let action_value = object.get("action").cloned().unwrap_or(Value::Null);
    let action = action_value.as_str().unwrap_or("");
    let Some(allowed) = actions(action).filter(|_| action_value.is_string()) else {
        return Err(Error::new(format!("Batch step {n} has a disallowed action.")));
    };
    let invalid = || Error::new(format!("Invalid arguments for batch step {n} ({action})."));
    let mut args: Map = object.iter().filter(|(key, _)| key.as_str() != "action").map(|(key, value)| (key.clone(), value.clone())).collect();
    for (key, value) in &args {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid());
        }
        if key == "fields" {
            continue;
        }
        let wrong = if NUMERIC.contains(&key.as_str()) {
            !is_plain_number(value)
        } else if BOOLEANS.contains(&key.as_str()) {
            !value.is_boolean()
        } else {
            value.as_str().is_none_or(|text| js::len(text) > 50_000)
        };
        if wrong {
            return Err(invalid());
        }
    }
    if (args.truthy("ref") && args.truthy("selector")) || TARGET.iter().any(|key| present(args.at(key)) && trimmed_empty(args.at(key))) {
        return Err(invalid());
    }
    let nonblank = |key: &str| args.text(key).is_some_and(|text| !js::trim(text).is_empty());
    let targeted = nonblank("ref") || nonblank("selector");
    if action == "wait" || action == "verify" {
        validate_condition(&Value::Object(args.clone()), action == "verify")?;
    }
    if action == "navigate" {
        let url = args.text("url").unwrap_or("");
        let scheme = url.get(..8).unwrap_or(url).to_ascii_lowercase();
        if !(scheme.starts_with("http://") || scheme.starts_with("https://")) || Url::parse(url).is_err() {
            return Err(invalid());
        }
    }
    if action == "press" && !nonblank("key") {
        return Err(invalid());
    }
    if action == "click" && !(targeted || nonblank("text") || (present(args.at("x")) && present(args.at("y")))) {
        return Err(invalid());
    }
    if action == "type" && !args.at("text").is_string() {
        return Err(invalid());
    }
    if action == "select" {
        let chosen = ["index", "value", "label"].iter().filter(|key| present(args.at(key))).count();
        let whole = args.at("index").is_null() || args.at("index").as_f64().is_some_and(|number| number.fract() == 0.0);
        if !targeted || chosen != 1 || !whole {
            return Err(invalid());
        }
    }
    if action == "scroll" && present(args.at("direction")) && !["up", "down", "top", "bottom"].contains(&args.text("direction").unwrap_or("")) {
        return Err(invalid());
    }
    if action == "fill" {
        let fields = args.at("fields").as_array().filter(|fields| !fields.is_empty() && fields.len() <= MAX_STEPS).ok_or_else(invalid)?.clone();
        let mut checked = Vec::with_capacity(fields.len());
        for field in &fields {
            let Some(entries) = field.as_object() else { return Err(invalid()) };
            if !(entries.truthy("ref") || entries.truthy("selector")) || entries.keys().any(|key| !FILL_FIELD.contains(&key.as_str())) {
                return Err(invalid());
            }
            let mut as_step = entries.clone();
            as_step.insert("action".into(), Value::String(if present(entries.at("text")) { "type" } else { "select" }.into()));
            validate_step(&Value::Object(as_step), n)?;
            checked.push(field.clone());
        }
        args.insert("fields".into(), Value::Array(checked));
    }
    let mut result = Map::new();
    result.insert("action".into(), action_value);
    result.extend(args);
    Ok(Value::Object(result))
}

/// Checks the steps of `browser_batch` and gives them as they will run.
pub fn validate_batch_steps(steps: &Value) -> Result<Vec<Value>, Error> {
    let Some(list) = steps.as_array().filter(|list| !list.is_empty()) else { return Err(Error::new("browser_batch requires a non-empty `steps` array.")) };
    if list.len() > MAX_STEPS {
        return Err(Error::new("browser_batch allows at most 15 steps per call."));
    }
    let result = list.iter().enumerate().map(|(index, step)| validate_step(step, index + 1)).collect::<Result<Vec<_>, _>>()?;
    let actions: usize = result.iter().map(|step| step.list("fields").len().max(1)).sum();
    if actions > MAX_STEPS {
        return Err(Error::new("At most 15 actions including fill fields."));
    }
    Ok(result)
}

/// A batch whose steps and final checks passed.
#[derive(Clone, Debug)]
pub struct Batch {
    /// The call's arguments, `steps` and `verify` replaced by what was checked.
    pub args: Value,
    pub steps: Vec<Value>,
    pub verify: Vec<Value>,
}

/// Checks the arguments of `browser_batch`.
pub fn prepare_batch(args: &Value) -> Result<Batch, Error> {
    let steps = validate_batch_steps(args.at("steps"))?;
    let verify_value = if args.at("verify").is_null() { Value::Array(Vec::new()) } else { args.at("verify").clone() };
    let Some(list) = verify_value.as_array().filter(|list| list.len() <= MAX_STEPS) else { return Err(Error::new("Provide up to 15 final checks.")) };
    let mut verify = Vec::with_capacity(list.len());
    for (index, check) in list.iter().enumerate() {
        let Some(entries) = check.as_object().filter(|entries| !entries.contains_key("action")) else { return Err(Error::new("Invalid final check.")) };
        let mut as_step = entries.clone();
        as_step.insert("action".into(), Value::String("verify".into()));
        let mut checked = validate_step(&Value::Object(as_step), index + 1)?;
        checked.drop_field("action");
        verify.push(checked);
    }
    let mut full = args.as_object().cloned().unwrap_or_default();
    full.insert("steps".into(), Value::Array(steps.clone()));
    full.insert("verify".into(), Value::Array(verify.clone()));
    Ok(Batch { args: Value::Object(full), steps, verify })
}

/// Fails with "Stopped." when the call was stopped.
pub fn stopped(cancel: Option<&CancellationToken>) -> Result<(), StepError> {
    if cancel.is_some_and(CancellationToken::is_cancelled) { Err(StepError::stopped()) } else { Ok(()) }
}

/// Waits, and gives up with "Stopped." if the call is stopped meanwhile.
pub async fn pause(duration: Duration, cancel: Option<&CancellationToken>) -> Result<(), StepError> {
    stopped(cancel)?;
    match cancel {
        Some(cancel) => {
            tokio::select! {
                () = tokio::time::sleep(duration) => Ok(()),
                () = cancel.cancelled() => Err(StepError::stopped()),
            }
        }
        None => {
            tokio::time::sleep(duration).await;
            Ok(())
        }
    }
}

/// What one look at the page gave.
#[derive(Clone, Debug, PartialEq)]
pub enum Probe<T> {
    /// It holds.
    Ready(T),
    /// Not yet; look again. Only a read, or a miss before anything was done, may be looked at again.
    Retry { error: Option<String>, skippable: bool },
    /// Not yet, and nothing to say about why.
    Pending,
}

/// How long [`until_ready`] waits.
#[derive(Clone, Copy, Debug, Default)]
pub struct Patience {
    /// Nothing means ten seconds. At most 25.
    pub timeout_ms: Option<f64>,
    /// How long it must hold without a break.
    pub stable_ms: f64,
}

/// Looks at the page again and again until the probe holds, for as long as it is asked to (and it
/// holds for the stable time), and says why it didn't, if the probe said.
pub async fn until_ready<T, F, Fut>(mut probe: F, patience: Patience, cancel: Option<&CancellationToken>) -> Result<T, StepError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<Probe<T>, StepError>>,
{
    let limit = READY_MAX_MS.min(patience.timeout_ms.unwrap_or(READY_DEFAULT_MS).max(0.0));
    let end = Instant::now() + Duration::from_secs_f64(limit / 1000.0);
    let stable = Duration::from_secs_f64(patience.stable_ms.max(0.0) / 1000.0);
    let mut since: Option<Instant> = None;
    let mut reason: Option<String> = None;
    let mut skippable = false;
    loop {
        stopped(cancel)?;
        let result = probe().await?;
        stopped(cancel)?;
        match result {
            Probe::Retry { error, skippable: skip } => {
                reason = error;
                skippable = skip;
                since = None;
            }
            Probe::Ready(value) => {
                let started = *since.get_or_insert_with(Instant::now);
                if started.elapsed() >= stable {
                    return Ok(value);
                }
            }
            Probe::Pending => since = None,
        }
        if Instant::now() >= end {
            let message = reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| "Timed out waiting for the page condition.".to_owned());
            return Err(StepError { message, skippable });
        }
        pause(Duration::from_millis(POLL_MS).min(end.saturating_duration_since(Instant::now())), cancel).await?;
    }
}

/// What a batch needs of the engine or the extension that runs it.
#[async_trait]
pub trait Steps: Send + Sync {
    /// Does one action (`"wait"` for a check). `probe` is for a read that must not wait or act.
    async fn perform(&self, action: &str, args: Value, probe: bool) -> Result<Value, StepError>;
    /// Fails when the tab is no longer the one the batch began on, or may no longer be driven.
    async fn guard(&self, navigated: bool) -> Result<(), StepError>;
    /// Reads the page for the last answer.
    async fn snapshot(&self) -> Result<Value, StepError>;
}

/// Runs a batch: its steps in order, then its final checks, within 45 seconds. A step that fails
/// ends the batch, but for a miss before anything was done in a batch that may go on after errors.
/// The answer says which steps did what.
pub async fn run_sequence(args: &Value, tab_id: &Value, steps: &dyn Steps, cancel: Option<&CancellationToken>) -> Result<Value, StepError> {
    let batch = prepare_batch(args)?;
    let mut results: Vec<Value> = Vec::new();
    let deadline = Instant::now() + Duration::from_millis(BATCH_MS);
    let completed = |results: &[Value]| results.iter().filter(|entry| entry.yes("ok")).count();
    let failure = |results: &[Value], error: &str, failed: usize| -> Value {
        json!({"ok": false, "tabId": tab_id, "error": error, "completedSteps": completed(results), "failedStep": failed, "results": results})
    };
    let check = |navigated: bool| async move {
        stopped(cancel)?;
        if Instant::now() > deadline {
            return Err(StepError::new("Batch time limit reached."));
        }
        steps.guard(navigated).await?;
        stopped(cancel)
    };
    let execute = |step: Value| {
        let check = &check;
        async move { execute_step(step, tab_id, steps, check).await }
    };
    for (index, step) in batch.steps.iter().enumerate() {
        let action = step.text("action").unwrap_or("").to_owned();
        let entry = |ok: bool| {
            let mut entry = Map::new();
            entry.insert("step".into(), json!(index + 1));
            entry.insert("action".into(), json!(action));
            entry.insert("ok".into(), json!(ok));
            entry
        };
        match execute(step.clone()).await {
            Ok(result) => {
                let mut done = entry(true);
                done.insert("result".into(), result);
                results.push(Value::Object(done));
            }
            Err(error) => {
                stopped(cancel)?;
                let message = if error.message.is_empty() { "Action failed.".to_owned() } else { error.message.clone() };
                let mut failed = entry(false);
                failed.insert("error".into(), json!(message));
                results.push(Value::Object(failed));
                // Only a known miss before anything was done may be skipped. A failed check always ends the batch.
                if !batch.args.no("stopOnError") || !error.skippable || ["wait", "verify", "fill"].contains(&action.as_str()) {
                    return Ok(failure(&results, &message, index + 1));
                }
            }
        }
    }
    let finish = async {
        if !batch.verify.is_empty() {
            // Look at the whole set again: a check that matched once may not match with the others.
            let limit = batch.verify.iter().map(|check| check.number("timeoutMs").unwrap_or(READY_DEFAULT_MS)).fold(f64::INFINITY, f64::min);
            let stable = batch.verify.iter().map(|check| check.number("stableMs").unwrap_or(0.0)).fold(120.0, f64::max);
            until_ready(
                || async {
                    check(false).await?;
                    for item in &batch.verify {
                        let mut again = item.as_object().cloned().unwrap_or_default();
                        again.insert("timeoutMs".into(), json!(0));
                        again.insert("stableMs".into(), json!(0));
                        let answer = steps.perform("wait", Value::Object(again), true).await?;
                        if !answer.truthy("matched") || answer.at("tabId") != tab_id || answer.truthy("dialog") || answer.no("ok") {
                            return Ok(Probe::Pending);
                        }
                    }
                    Ok(Probe::Ready(()))
                },
                Patience { timeout_ms: Some(limit), stable_ms: stable },
                cancel,
            )
            .await?;
        }
        check(false).await?;
        let wants_snapshot = batch.args.yes("snapshot");
        let last = if wants_snapshot { Some(steps.snapshot().await?) } else { None };
        if wants_snapshot && last.as_ref().is_none_or(|last| !json::truthy(last) || last.at("tabId") != tab_id || last.truthy("dialog")) {
            return Err(StepError::new("Could not confirm the final snapshot."));
        }
        check(false).await?;
        let mut answer = Map::new();
        answer.insert("ok".into(), json!(results.iter().all(|entry| entry.yes("ok"))));
        answer.insert("tabId".into(), tab_id.clone());
        answer.insert("completedSteps".into(), json!(completed(&results)));
        answer.insert("results".into(), json!(results));
        if !batch.verify.is_empty() {
            answer.insert("verified".into(), json!(true));
        }
        if let Some(last) = last {
            answer.insert("snapshot".into(), last);
        }
        Ok::<Value, StepError>(Value::Object(answer))
    };
    match finish.await {
        Ok(answer) => Ok(answer),
        Err(error) => {
            stopped(cancel)?;
            let mut answer = failure(&results, &error.message, batch.steps.len() + 1);
            answer.put("verified", false);
            Ok(answer)
        }
    }
}

async fn execute_step<C, CF>(step: Value, tab_id: &Value, steps: &dyn Steps, check: &C) -> Result<Value, StepError>
where
    C: Fn(bool) -> CF + Sync,
    CF: Future<Output = Result<(), StepError>> + Send,
{
    let mut rest = step.as_object().cloned().unwrap_or_default();
    let action = rest.remove("action").and_then(|action| action.as_str().map(str::to_owned)).unwrap_or_default();
    check(false).await?;
    if action == "fill" {
        let mut filled = 0;
        let fields = rest.list("fields").to_vec();
        for field in fields {
            let mut one = Map::new();
            let typed = present(field.at("text"));
            one.insert("action".into(), json!(if typed { "type" } else { "select" }));
            one.extend(field.as_object().cloned().unwrap_or_default());
            if typed {
                one.insert("clear".into(), json!(true));
            }
            Box::pin(execute_step(Value::Object(one), tab_id, steps, check)).await?;
            filled += 1;
        }
        return Ok(json!({"filled": filled}));
    }
    let (name, args) = if action == "verify" {
        let stable = rest.number("stableMs").unwrap_or(0.0).max(120.0);
        rest.insert("stableMs".into(), json::number(stable));
        ("wait", Value::Object(rest.clone()))
    } else {
        (action.as_str(), Value::Object(rest.clone()))
    };
    let out = steps.perform(name, args, false).await?;
    let failed = !json::truthy(&out)
        || out.no("ok")
        || out.at("tabId") != tab_id
        || out.no("matched")
        || out.truthy("dialog")
        || (out.truthy("navigated") && action != "navigate")
        || out.no("clicked")
        || out.no("selected")
        || out.no("typed");
    if failed {
        return Err(StepError::new("Action failed or page changed. Inspect the tab before continuing."));
    }
    if (action == "wait" || action == "verify") && validate_condition(&Value::Object(rest), false)? && !out.truthy("matched") {
        return Err(StepError::new("Page condition did not match."));
    }
    check(action == "navigate").await?;
    Ok(out)
}
