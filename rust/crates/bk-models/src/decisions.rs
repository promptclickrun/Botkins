//! Decision models ("decision-routing-v1"), after `decisions.mjs`: zero-shot classifiers that read a `state` and
//! answer typed questions with probabilities in one request. They write no text, so a routing choice costs a few
//! hundred prompt tokens instead of a frontier turn.
//!
//! Off by default. Every failure fails open: routing goes to the Coordinator, and a wake is sent. The key travels
//! only in the request's headers, and never reaches an error text, a log or the window.
//!
//! Three wire formats, chosen by the provider of the chosen model: `openrouter` (`/api/alpha/decisions`), `foundry`
//! (`<origin>/providers/microsoft/v1/systemone`) and `openai-api` (`<baseUrl>/decisions`). All send
//! `{ model, state, questions }` and read `{ answers: { <key>: { type, choice?, probabilities?, ... } }, usage }`.

use std::{future::Future, io::Write, path::Path, time::Duration};

use bk_base::{Error, Json, Map, Result, Value, js, json::number, json::truthy, time};
use indexmap::IndexMap;
use url::Url;

use crate::util::{finite, js_object};

/// The id of this kind of decision.
pub const DECISION_ROUTING: &str = "decision-routing-v1";
/// Where a decision model can come from.
pub const DECISION_PROVIDERS: [&str; 3] = ["openrouter", "foundry", "openai-api"];
/// The longest a decision may take before Botkins gives up on it and does what it would have done without one.
pub const DECISION_TIMEOUT_MS: u64 = 4000;
/// Confidence presets: Conservative is the default.
pub const SENSITIVITY: [(&str, f64); 2] = [("conservative", 0.85), ("balanced", 0.75)];
/// The preset used when none is chosen.
pub const DEFAULT_SENSITIVITY: &str = "conservative";
/// The least the chosen specialist must lead the next option by.
pub const MIN_MARGIN: f64 = 0.2;
/// A wake is skipped only when the model is at least this sure that it needs nothing.
pub const WAKE_SKIP: f64 = 0.85;

const COORDINATOR_OPTION: &str = "coordinator";
const MAX_BOTS: usize = 24;
const MAX_RECENT: usize = 6;
const MAX_LINE: usize = 600;
const MAX_MESSAGE: usize = 4000;
const MAX_BRIEF: usize = 1200;
const MAX_ROLE: usize = 240;
const MAX_GATE_QUESTION: usize = 500;
const MAX_GATE_PROMPT: usize = 2000;
const MAX_GATE_INPUTS: usize = 2000;

/// The confidence a preset stands for.
pub fn sensitivity_threshold(name: &str) -> Option<f64> {
    SENSITIVITY.iter().find(|(each, _)| *each == name).map(|(_, value)| *value)
}

/// A text of one line, cut to `max` units; anything that is not a text is empty.
fn clip(value: &Value, max: usize) -> String {
    js::ellipsis(&value.as_str().map(js::one_line).unwrap_or_default(), max)
}

/// `Object.hasOwn(SENSITIVITY, value)`: the value is read as a property name.
fn is_preset(value: &Value) -> bool {
    sensitivity_threshold(&js::string(value)).is_some()
}

/// `String(value)` of a field that may not be there at all.
fn word(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

/// OpenRouter's model list entry is a decision model: it outputs `decisions`.
pub fn is_decision_model(item: &Value) -> bool {
    item.at("architecture").at("output_modalities").as_array().is_some_and(|list| list.iter().any(|each| each.as_str() == Some("decisions")))
}

/// A decision-model choice as saved, `{ provider, model }`, or none. Refuses with a sentence when it can't be one.
pub fn decision_model_field(value: &Value) -> Result<Option<Value>> {
    if value.is_null() {
        return Ok(None);
    }
    if !value.is_object() {
        return Err(Error::new("Choose a decision model, or none."));
    }
    let provider = value.at("provider");
    if !provider.as_str().is_some_and(|name| DECISION_PROVIDERS.contains(&name)) {
        return Err(Error::new("A decision model comes from OpenRouter, Azure Foundry or an OpenAI endpoint."));
    }
    let model = value.at("model");
    // `/^[\w.:/@+~-]{1,128}$/` with ASCII `\w`.
    let fits = model
        .as_str()
        .is_some_and(|name| (1..=128).contains(&name.chars().count()) && name.chars().all(|c| c.is_ascii_alphanumeric() || "_.:/@+~-".contains(c)));
    if !fits {
        return Err(Error::new("Name the decision model as its provider does, like microsoft/microsoft-decision-1.1."));
    }
    let mut out = Map::new();
    out.insert("provider".into(), provider.clone());
    out.insert("model".into(), model.clone());
    Ok(Some(Value::Object(out)))
}

/// A project's routing setting as saved, checked: `{ model?: { provider, model } | "off", sensitivity?, gateWakes? }`.
/// A missing `model` inherits the global Decision model; "off" turns routing off for the project.
pub fn routing_field(value: &Value) -> Result<Option<Value>> {
    if value.is_null() {
        return Ok(None);
    }
    if !value.is_object() {
        return Err(Error::new("Choose how this project routes messages."));
    }
    let mut out = Map::new();
    let model = value.at("model");
    if model.as_str() == Some("off") {
        out.insert("model".into(), "off".into());
    } else if !model.is_null() {
        out.insert("model".into(), decision_model_field(model)?.unwrap_or(Value::Null));
    }
    let sensitivity = value.at("sensitivity");
    if !sensitivity.is_null() {
        if !is_preset(sensitivity) {
            return Err(Error::new("Choose conservative or balanced."));
        }
        out.insert("sensitivity".into(), sensitivity.clone());
    }
    let gate = value.at("gateWakes");
    if !gate.is_null() {
        let Some(on) = gate.as_bool() else { return Err(Error::new("Turn result-card wake gating on or off.")) };
        if on {
            out.insert("gateWakes".into(), true.into());
        }
    }
    Ok((!out.is_empty()).then_some(Value::Object(out)))
}

/// What a project routes with.
#[derive(Clone, Debug, PartialEq)]
pub struct Routing {
    pub model: Value,
    pub sensitivity: Value,
    pub threshold: f64,
    pub gate_wakes: bool,
}

impl Routing {
    /// As the JavaScript gives it: `{ model, sensitivity, threshold, gateWakes }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("model".into(), self.model.clone());
        out.insert("sensitivity".into(), self.sensitivity.clone());
        out.insert("threshold".into(), number(self.threshold));
        out.insert("gateWakes".into(), self.gate_wakes.into());
        Value::Object(out)
    }
}

/// What a project routes with, or none when routing is off.
pub fn routing_of(project: &Value, settings: &Value) -> Option<Routing> {
    let own = project.at("coordinator").at("routing");
    if own.at("model").as_str() == Some("off") {
        return None;
    }
    let model = if own.at("model").is_null() { settings.at("decisionModel") } else { own.at("model") };
    if !truthy(model.at("model")) || !model.at("provider").as_str().is_some_and(|name| DECISION_PROVIDERS.contains(&name)) {
        return None;
    }
    let sensitivity = [own.at("sensitivity"), settings.at("decisionSensitivity")]
        .into_iter()
        .find(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| DEFAULT_SENSITIVITY.into());
    let threshold = sensitivity_threshold(&js::string(&sensitivity)).unwrap_or(0.85);
    Some(Routing { model: model.clone(), sensitivity, threshold, gate_wakes: own.at("gateWakes").as_bool() == Some(true) })
}

/// Strict IPv4 literal check for 127.0.0.0/8 (excludes hostnames like `127.foo.local`).
fn is_loopback_ipv4(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4
        && parts[0] == "127"
        && parts.iter().all(|part| (1..=3).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()) && part.parse::<u32>().is_ok_and(|n| n <= 255))
}

/// Whether a host is this computer alone (loopback HTTP is fine for local gateways; any other host must use HTTPS).
fn is_loopback_host(hostname: &str) -> bool {
    let lowered = hostname.to_lowercase();
    let host = lowered.strip_prefix('[').unwrap_or(&lowered);
    let host = host.strip_suffix(']').unwrap_or(host);
    host == "localhost" || host == "::1" || is_loopback_ipv4(host)
}

/// Where a decision request goes, and with what headers.
#[derive(Clone, Debug, PartialEq)]
pub struct Endpoint {
    pub url: String,
    /// The connection's headers (the key is in them).
    pub headers: Option<Value>,
    /// The texts that must never appear in an error: the key and what is made of it.
    pub secrets: Option<Value>,
}

impl Endpoint {
    /// As the JavaScript gives it: `{ url, headers, secrets }`, leaving out what the connection did not have.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("url".into(), self.url.clone().into());
        for (key, value) in [("headers", &self.headers), ("secrets", &self.secrets)] {
            if let Some(value) = value {
                out.insert(key.into(), value.clone());
            }
        }
        Value::Object(out)
    }
}

/// `new URLSearchParams(query)` as a string: an object's fields, a text, or a list of pairs.
fn search_params(query: &Value) -> String {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    match query {
        Value::Object(fields) => {
            for (key, value) in fields {
                out.append_pair(key, &js::string(value));
            }
        }
        Value::Array(pairs) => {
            for pair in pairs {
                let pair = pair.as_array().map(Vec::as_slice).unwrap_or_default();
                out.append_pair(&pair.first().map(js::string).unwrap_or_default(), &pair.get(1).map(js::string).unwrap_or_default());
            }
        }
        other => {
            let text = js::string(other);
            for (key, value) in url::form_urlencoded::parse(text.strip_prefix('?').unwrap_or(&text).as_bytes()) {
                out.append_pair(&key, &value);
            }
        }
    }
    out.finish()
}

/// The address and headers a decision request goes to, from a keyed provider's connection. None when it has none,
/// the provider isn't one that decides, or the address is not HTTPS off-loopback. A Foundry address that is no
/// address at all is refused as `new URL` refuses it.
pub fn decision_endpoint(provider_id: &str, connection: &Value) -> Result<Option<Endpoint>> {
    let base = connection.at("baseUrl");
    if !truthy(base) {
        return Ok(None);
    }
    let url = match provider_id {
        "openrouter" => "https://openrouter.ai/api/alpha/decisions".to_owned(),
        "foundry" => {
            let origin = Url::parse(&js::string(base)).map_err(|_| Error::new("Invalid URL"))?.origin().ascii_serialization();
            let query = if truthy(connection.at("query")) { format!("?{}", search_params(connection.at("query"))) } else { String::new() };
            format!("{origin}/providers/microsoft/v1/systemone{query}")
        }
        "openai-api" => format!("{}/decisions", js::string(base).trim_end_matches('/')),
        _ => return Ok(None),
    };
    let Ok(parsed) = Url::parse(&url) else { return Ok(None) };
    let loopback_http = parsed.scheme() == "http" && parsed.host_str().is_some_and(is_loopback_host);
    if parsed.scheme() != "https" && !loopback_http {
        return Ok(None);
    }
    let kept = |key: &str| connection.get(key).cloned();
    Ok(Some(Endpoint { url, headers: kept("headers"), secrets: kept("secrets") }))
}

/// Keeps the secrets out of a text that may be shown or logged.
fn scrub(text: &str, secrets: &[String]) -> String {
    secrets.iter().filter(|secret| js::len(secret) >= 4).fold(text.to_owned(), |out, secret| out.replace(secret.as_str(), "[hidden]"))
}

fn malformed(key: &str) -> Error {
    Error::coded("DECISION_MALFORMED", format!("The decision model answered “{key}” in an unexpected shape."))
}

/// A decision answer, checked.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    /// A yes/no question: how likely "yes" is.
    Noul { p: f64 },
    /// A choice among options.
    Choice {
        choice: String,
        /// Each option's probability, in the order of the question's criteria.
        probabilities: Vec<(String, f64)>,
        confidence: f64,
        margin: f64,
    },
}

impl Answer {
    /// The chosen option's probability, or none for a yes/no answer.
    pub fn top(&self) -> Option<f64> {
        match self {
            Self::Choice { choice, probabilities, .. } => probabilities.iter().find(|(option, _)| option == choice).map(|(_, p)| *p),
            Self::Noul { .. } => None,
        }
    }

    /// As the JavaScript gives it.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        match self {
            Self::Noul { p } => {
                out.insert("type".into(), "noul".into());
                out.insert("p".into(), number(*p));
            }
            Self::Choice { choice, probabilities, confidence, margin } => {
                out.insert("type".into(), "choice".into());
                out.insert("choice".into(), choice.clone().into());
                out.insert("probabilities".into(), Value::Object(js_object(probabilities.iter().map(|(option, p)| (option.clone(), number(*p))))));
                out.insert("confidence".into(), number(*confidence));
                out.insert("margin".into(), number(*margin));
            }
        }
        Value::Object(out)
    }
}

/// A probability: a number from 0 to 1.
fn unit(value: &Value) -> Option<f64> {
    finite(value).filter(|n| (0.0..=1.0).contains(n))
}

/// A decision answer checked: the right type and probabilities between 0 and 1, or a "malformed" error.
fn check_answer(key: &str, question: &Value, answer: Option<&Value>) -> Result<Answer> {
    let Some(answer) = answer.filter(|answer| answer.is_object() || answer.is_array()) else { return Err(malformed(key)) };
    match question.at("type").as_str() {
        Some("noul" | "boolean") => {
            let p = [answer.at("noul"), answer.at("boolean"), answer.at("probability")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
            unit(p).map(|p| Answer::Noul { p }).ok_or_else(|| malformed(key))
        }
        Some("choice") => {
            let criteria = question.at("criteria");
            let options: Vec<String> = js_object(crate::util::entries(criteria).into_iter().map(|(option, _)| (option, Value::Null))).keys().cloned().collect();
            let given = answer.at("probabilities");
            let probabilities: Vec<(String, f64)> = options.iter().map(|option| (option.clone(), unit(given.at(option)).unwrap_or(0.0))).collect();
            // A stable sort: options with the same probability keep the question's order.
            let mut ranked: Vec<&(String, f64)> = probabilities.iter().collect();
            ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
            let named = answer.at("choice").as_str().filter(|name| options.iter().any(|option| option == name));
            let choice = named.map(str::to_owned).or_else(|| ranked.first().map(|(option, _)| option.clone()));
            let Some(choice) = choice.filter(|choice| !choice.is_empty()) else { return Err(malformed(key)) };
            if ranked.first().is_none_or(|(_, p)| *p == 0.0) {
                return Err(malformed(key));
            }
            let top = probabilities.iter().find(|(option, _)| *option == choice).map_or(0.0, |(_, p)| *p);
            let second = ranked.iter().find(|(option, _)| *option != choice).map_or(0.0, |(_, p)| *p);
            Ok(Answer::Choice { confidence: unit(answer.at("confidence")).unwrap_or(top), margin: (top - second).max(0.0), choice, probabilities })
        }
        _ => Err(malformed(key)),
    }
}

/// What the network gave back.
#[derive(Clone, Debug)]
pub struct DecisionReply {
    pub status: u16,
    /// The body as JSON, or none when it was not.
    pub body: Option<Value>,
}

/// Why nothing came back.
#[derive(Clone, Debug)]
pub enum FetchFailure {
    /// It took longer than the time given.
    Timeout,
    /// The connection failed: the system's code for it, or its message.
    Network(String),
}

/// The network of a decision. The caller gives it, and it must not follow a redirect.
pub trait DecisionFetch {
    /// POSTs `body` to `url` with `headers`, giving up after `timeout`.
    fn post(&self, url: &str, headers: &Map, body: &str, timeout: Duration) -> impl Future<Output = std::result::Result<DecisionReply, FetchFailure>> + Send;
}

/// What the model reported using.
#[derive(Clone, Debug, PartialEq)]
pub struct Usage {
    pub input: f64,
    pub output: f64,
    pub cost: Option<f64>,
}

impl Usage {
    /// As the JavaScript gives it: `{ input, output, cost? }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("input".into(), number(self.input));
        out.insert("output".into(), number(self.output));
        if let Some(cost) = self.cost {
            out.insert("cost".into(), number(cost));
        }
        Value::Object(out)
    }
}

/// The answers of a decision model.
#[derive(Clone, Debug)]
pub struct Decided {
    /// By question, in the order asked.
    pub answers: IndexMap<String, Answer>,
    pub usage: Usage,
    pub latency_ms: i64,
    /// The model the caller asked, never what the upstream said of itself.
    pub model: String,
}

impl Decided {
    /// As the JavaScript gives it: `{ answers, usage, latencyMs, model }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("answers".into(), Value::Object(self.answers.iter().map(|(key, answer)| (key.clone(), answer.to_json())).collect()));
        out.insert("usage".into(), self.usage.to_json());
        out.insert("latencyMs".into(), self.latency_ms.into());
        out.insert("model".into(), self.model.clone().into());
        Value::Object(out)
    }
}

/// What a decision is asked.
pub struct Ask<'a> {
    pub endpoint: &'a Endpoint,
    pub model: &'a str,
    pub state: &'a Value,
    /// `{ <key>: { type: "choice", instructions, criteria: { option: description } } | { type: "noul", instructions } }`.
    pub questions: &'a Value,
    pub timeout: Duration,
}

/// Asks a decision model typed questions about `state`, in one request. Fails on any failure, with the key scrubbed:
/// the codes are DECISION_UNAVAILABLE, DECISION_TIMEOUT, DECISION_NETWORK, DECISION_AUTH, DECISION_HTTP and
/// DECISION_MALFORMED. `now` reads the clock in ms (the latency is the difference of two reads).
pub async fn decide<F: DecisionFetch>(fetcher: &F, ask: Ask<'_>, now: &(impl Fn() -> i64 + ?Sized)) -> Result<Decided> {
    let Ask { endpoint, model, state, questions, timeout } = ask;
    if endpoint.url.is_empty() {
        return Err(Error::coded("DECISION_UNAVAILABLE", "The decision model's provider isn't set up."));
    }
    let secrets: Vec<String> = endpoint
        .secrets
        .as_ref()
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(|each| each.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    // Botkins speaks "noul" on the wire; "boolean" is accepted as its other name.
    let mut wire = Map::new();
    for (key, question) in crate::util::entries(questions) {
        let mut rest = question.as_object().cloned().unwrap_or_default();
        rest.shift_remove("optional");
        match question.at("type") {
            Value::String(kind) if kind == "boolean" => {
                rest.insert("type".into(), "noul".into());
            }
            other if question.has("type") => {
                rest.insert("type".into(), other.clone());
            }
            _ => {}
        }
        wire.insert(key, Value::Object(rest));
    }
    let wire = js_object(wire);
    let started = now();
    let mut headers = Map::new();
    headers.insert("content-type".into(), "application/json".into());
    headers.insert("accept".into(), "application/json".into());
    if let Some(Value::Object(extra)) = &endpoint.headers {
        for (key, value) in extra {
            headers.insert(key.clone(), value.clone());
        }
    }
    let mut body = Map::new();
    body.insert("model".into(), model.into());
    body.insert("state".into(), state.clone());
    body.insert("questions".into(), Value::Object(wire.clone()));
    let reply = match fetcher.post(&endpoint.url, &headers, &js::stringify(&Value::Object(body)), timeout).await {
        Ok(reply) => reply,
        Err(FetchFailure::Timeout) => return Err(Error::coded("DECISION_TIMEOUT", format!("The decision model took longer than {} ms.", timeout.as_millis()))),
        Err(FetchFailure::Network(reason)) => {
            return Err(Error::coded("DECISION_NETWORK", format!("Couldn't reach the decision model: {}", scrub(&reason, &secrets))));
        }
    };
    let body = reply.body.filter(|body| !body.is_null());
    if !(200..300).contains(&reply.status) {
        let said = body.as_ref().map(|body| body.at("error").at("message")).filter(|message| !message.is_null()).map(js::string).unwrap_or_default();
        let detail = clip(&Value::String(scrub(&said, &secrets)), 200);
        let code = if reply.status == 401 || reply.status == 403 { "DECISION_AUTH" } else { "DECISION_HTTP" };
        let ending = if detail.is_empty() { ".".to_owned() } else { format!(": {detail}") };
        return Err(Error::coded(code, format!("The decision model answered {}{ending}", reply.status)));
    }
    let no_answers = || Error::coded("DECISION_MALFORMED", "The decision model's answer had no answers.");
    let body = body.filter(|body| body.is_object() || body.is_array()).ok_or_else(no_answers)?;
    let given = body.at("answers");
    if !truthy(given) || !(given.is_object() || given.is_array()) {
        return Err(no_answers());
    }
    let mut answers = IndexMap::new();
    for (key, question) in &wire {
        let found = given.get(key.as_str());
        if found.is_none() && truthy(questions.at(key).at("optional")) {
            continue;
        }
        answers.insert(key.clone(), check_answer(key, question, found)?);
    }
    let reported = body.at("usage");
    let count = |key: &str| finite(reported.at(key));
    let usage = Usage {
        input: count("input_tokens").or_else(|| count("prompt_tokens")).unwrap_or(0.0),
        // A decision model writes no text: what it reports as output is its answer tokens, never billed as generation.
        output: count("output_tokens").unwrap_or(0.0),
        cost: count("cost"),
    };
    Ok(Decided { answers, usage, latency_ms: js::round((now() - started) as f64).max(0.0) as i64, model: model.to_owned() })
}

/// The bounded state a routing decision reads: the project, its bots, the last few messages and the new one.
pub struct RoutingScene<'a> {
    pub project: &'a Value,
    pub bots: &'a [Value],
    pub coordinator: Option<&'a Value>,
    pub recent: &'a [Value],
    pub message: &'a Value,
}

fn project_state(project: &Value) -> Value {
    let mut out = Map::new();
    out.insert("name".into(), clip(project.at("name"), 120).into());
    let brief = project.at("brief").at("text");
    if truthy(brief) {
        out.insert("brief".into(), clip(brief, MAX_BRIEF).into());
    }
    Value::Object(out)
}

/// `b.role || b.description || ""`, clipped for a role line.
fn role_of(bot: &Value) -> String {
    let said = [bot.at("role"), bot.at("description")].into_iter().find(|value| truthy(value)).unwrap_or(&Value::Null);
    clip(said, MAX_ROLE)
}

/// What a field holds, left out when it is not there.
fn copy(out: &mut Map, key: &str, from: &Value) {
    if let Some(value) = from.get(key) {
        out.insert(key.to_owned(), value.clone());
    }
}

/// The bounded state a routing decision reads.
pub fn routing_state(scene: &RoutingScene) -> Value {
    let mut agents = Vec::new();
    if let Some(coordinator) = scene.coordinator.filter(|each| truthy(each)) {
        let mut out = Map::new();
        out.insert("id".into(), COORDINATOR_OPTION.into());
        copy(&mut out, "name", coordinator);
        out.insert("role".into(), "Project Coordinator: plans, splits and dispatches multi-step work, and answers general or unclear messages.".into());
        agents.push(Value::Object(out));
    }
    for bot in scene.bots.iter().take(MAX_BOTS) {
        let mut out = Map::new();
        copy(&mut out, "id", bot);
        copy(&mut out, "name", bot);
        out.insert("role".into(), role_of(bot).into());
        agents.push(Value::Object(out));
    }
    let from = scene.recent.len().saturating_sub(MAX_RECENT);
    let recent = scene.recent[from..]
        .iter()
        .map(|each| {
            let mut out = Map::new();
            out.insert("from".into(), clip(each.at("from"), 60).into());
            out.insert("text".into(), clip(each.at("text"), MAX_LINE).into());
            Value::Object(out)
        })
        .collect();
    let mut out = Map::new();
    out.insert("project".into(), project_state(scene.project));
    out.insert("agents".into(), Value::Array(agents));
    out.insert("recent".into(), Value::Array(recent));
    out.insert("message".into(), clip(scene.message, MAX_MESSAGE).into());
    Value::Object(out)
}

fn question(kind: &str, instructions: String) -> Map {
    let mut out = Map::new();
    out.insert("type".into(), kind.into());
    out.insert("instructions".into(), instructions.into());
    out
}

/// The two routing questions, asked together: which agent, and whether the Coordinator must plan it.
pub fn routing_questions(bots: &[Value], coordinator: Option<&Value>) -> Value {
    let mut criteria: Vec<(String, Value)> = Vec::new();
    let mut put = |key: String, text: String| match criteria.iter_mut().find(|(each, _)| *each == key) {
        Some(slot) => slot.1 = text.into(),
        None => criteria.push((key, text.into())),
    };
    if let Some(coordinator) = coordinator.filter(|each| truthy(each)) {
        put(
            COORDINATOR_OPTION.to_owned(),
            format!(
                "{}, the Project Coordinator: multi-step or cross-cutting work, planning, splitting work between bots, status questions, and anything unclear.",
                word(coordinator.get("name"))
            ),
        );
    }
    for bot in bots.iter().take(MAX_BOTS) {
        let role = role_of(bot);
        put(word(bot.get("id")), format!("{}: {}", word(bot.get("name")), if role.is_empty() { "a bot in this project." } else { &role }));
    }
    let mut agent = question("choice", "Which agent in `agents` should handle `message`, given the project and the recent conversation?".into());
    agent.insert("criteria".into(), Value::Object(js_object(criteria)));
    let planning = question(
        "noul",
        "Does `message` need the Project Coordinator to plan, split or coordinate work across several bots or steps, rather than one specialist answering or doing it directly?".into(),
    );
    let mut out = Map::new();
    out.insert("agent".into(), Value::Object(agent));
    out.insert("needs_planning".into(), Value::Object(planning));
    Value::Object(out)
}

/// The routing verdict from a decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub bot_id: String,
    pub specialist: bool,
    pub reason: &'static str,
}

impl Verdict {
    /// As the JavaScript gives it: `{ botId, specialist, reason }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("botId".into(), self.bot_id.clone().into());
        out.insert("specialist".into(), self.specialist.into());
        out.insert("reason".into(), self.reason.into());
        Value::Object(out)
    }
}

/// The routing verdict from a decision. A specialist is chosen only when it is not the Coordinator, clears
/// `threshold` and [`MIN_MARGIN`], and planning is unlikely (below 0.5). A yes/no answer under "agent" counts as no
/// answer at all.
pub fn routing_verdict(answers: &IndexMap<String, Answer>, coordinator_id: &str, threshold: f64) -> Verdict {
    let planning = match answers.get("needs_planning") {
        Some(Answer::Noul { p }) => *p,
        _ => 1.0,
    };
    let to_coordinator = |reason| Verdict { bot_id: coordinator_id.to_owned(), specialist: false, reason };
    let Some(agent @ Answer::Choice { choice, margin, .. }) = answers.get("agent") else { return to_coordinator("coordinator") };
    if choice == COORDINATOR_OPTION {
        return to_coordinator("coordinator");
    }
    if agent.top().unwrap_or(0.0) < threshold {
        return to_coordinator("low-confidence");
    }
    if *margin < MIN_MARGIN {
        return to_coordinator("close-call");
    }
    if planning >= 0.5 {
        return to_coordinator("needs-planning");
    }
    Verdict { bot_id: choice.clone(), specialist: true, reason: "confident" }
}

/// The bounded state a wake decision reads: the project and the result cards the Coordinator has not seen.
pub fn wake_state(project: &Value, cards: &[Value]) -> Value {
    let from = cards.len().saturating_sub(8);
    let cards = cards[from..]
        .iter()
        .map(|card| {
            let mut out = Map::new();
            copy(&mut out, "kind", card);
            copy(&mut out, "state", card);
            out.insert("title".into(), clip(card.at("title"), 160).into());
            if truthy(card.at("stage")) {
                out.insert("stage".into(), card.at("stage").clone());
            }
            if truthy(card.at("needsYou")) {
                out.insert("needsYou".into(), true.into());
            }
            out.insert("summary".into(), clip(card.at("summary"), MAX_LINE).into());
            Value::Object(out)
        })
        .collect();
    let mut out = Map::new();
    out.insert("project".into(), project_state(project));
    out.insert("cards".into(), Value::Array(cards));
    Value::Object(out)
}

/// The question that decides whether a result card wakes the Coordinator.
pub fn wake_questions() -> Value {
    let mut out = Map::new();
    out.insert(
        "needs_coordinator".into(),
        Value::Object(question(
            "noul",
            "Do the result `cards` need the Project Coordinator to act now: a failure or blocker to handle, work to review, accept or send back, follow-up work to start, a decision or a question for the person, or a milestone worth reporting? Answer no only when the cards are routine progress that needs nothing."
                .into(),
        )),
    );
    Value::Object(out)
}

/// Appends one decision call to `<dir>/decisions-YYYY-MM-DD.jsonl` (UTC day): provider, model, kind (route, wake or
/// test), prompt tokens, 0 output tokens, cost and latency. Never the state, the questions or a key. Best effort:
/// a full disk must not fail a turn. `now` is the time of the call in ms.
pub fn write_decision_log(dir: Option<&Path>, entry: &Value, now: i64) {
    let Some(dir) = dir.filter(|dir| !dir.as_os_str().is_empty()) else { return };
    let mut line = Map::new();
    line.insert("at".into(), now.into());
    copy(&mut line, "provider", entry);
    copy(&mut line, "model", entry);
    copy(&mut line, "kind", entry);
    line.insert("input".into(), if entry.at("input").is_null() { 0.into() } else { entry.at("input").clone() });
    line.insert("output".into(), 0.into());
    if let Some(cost) = finite(entry.at("cost")) {
        line.insert("cost".into(), number(cost));
    }
    copy(&mut line, "latencyMs", entry);
    if truthy(entry.at("projectId")) {
        line.insert("projectId".into(), entry.at("projectId").clone());
    }
    let day = time::iso(now);
    let file = dir.join(format!("decisions-{}.jsonl", js::head(&day, 10)));
    let text = format!("{}\n", js::stringify(&Value::Object(line)));
    // Nothing here may fail a turn: a folder or file that can't be made is a call that isn't logged.
    let _ = (|| -> std::io::Result<()> {
        let mut folder = std::fs::DirBuilder::new();
        folder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
        folder.create(dir)?;
        let mut options = std::fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(file)?.write_all(text.as_bytes())
    })();
}

/// The routing trace kept on the person's message: who answers, by which decision model, how sure, and why.
pub fn routed_trace(routing: &Value) -> Option<Value> {
    if !truthy(routing) {
        return None;
    }
    let mut out = Map::new();
    copy(&mut out, "botId", routing);
    copy(&mut out, "model", routing);
    if let Some(confidence) = finite(routing.at("confidence")) {
        out.insert("confidence".into(), number(confidence));
    }
    out.insert("specialist".into(), (routing.at("specialist").as_bool() == Some(true)).into());
    copy(&mut out, "reason", routing);
    if let Some(latency) = finite(routing.at("latencyMs")) {
        out.insert("latencyMs".into(), number(latency));
    }
    Some(Value::Object(out))
}

/// The rounded percent a routing trace shows.
pub fn percent(p: f64) -> f64 {
    js::round(p.clamp(0.0, 1.0) * 100.0)
}

/// A step's gate as saved: `{ question? }`, or none. Refuses with a sentence when it can't be one.
pub fn gate_field(value: &Value) -> Result<Option<Value>> {
    if value.is_null() || value.as_bool() == Some(false) {
        return Ok(None);
    }
    if value.as_bool() == Some(true) {
        return Ok(Some(Value::Object(Map::new())));
    }
    if !value.is_object() {
        return Err(Error::new("Turn the decision gate on or off."));
    }
    if value.at("enabled").as_bool() == Some(false) {
        return Ok(None);
    }
    let mut out = Map::new();
    let question = value.at("question");
    if !question.is_null() && question.as_str() != Some("") {
        let Some(text) = question.as_str().filter(|text| js::len(text) <= MAX_GATE_QUESTION) else {
            return Err(Error::new("Write the gate's question in up to 500 characters."));
        };
        out.insert("question".into(), js::trim(text).into());
    }
    Ok(Some(Value::Object(out)))
}

/// The bounded state a step gate reads: the workflow, the step and its prompt, and the run's inputs as text.
pub fn gate_state(workflow: &Value, step: &Value, prompt: &Value, inputs: &Value) -> Value {
    let text = match inputs {
        Value::String(text) => text.clone(),
        Value::Null => "{}".to_owned(),
        other => js::stringify(other),
    };
    let mut task = Map::new();
    task.insert("name".into(), clip(step, 120).into());
    task.insert("task".into(), clip(prompt, MAX_GATE_PROMPT).into());
    let mut out = Map::new();
    out.insert("workflow".into(), clip(workflow, 120).into());
    out.insert("step".into(), Value::Object(task));
    out.insert("inputs".into(), clip(&Value::String(text), MAX_GATE_INPUTS).into());
    Value::Object(out)
}

/// The gate's one question: does the step need to run. The step's own `question` narrows it.
pub fn gate_questions(question_text: &Value) -> Value {
    let lead = if truthy(question_text) { format!("{} ", clip(question_text, MAX_GATE_QUESTION)) } else { String::new() };
    let mut out = Map::new();
    out.insert(
        "needs_step".into(),
        Value::Object(question(
            "noul",
            format!("{lead}Does the workflow `step` need an AI agent to act on these `inputs` now? Answer no only when the inputs clearly need nothing from this step (nothing new, nothing relevant, or a duplicate)."),
        )),
    );
    Value::Object(out)
}
