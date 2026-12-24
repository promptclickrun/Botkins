//! The model line of computer use and of help with a phone's screen (`desktop/computer-inference.mjs`):
//! one request, never a chat session, a tool loop or a failover. A key provider is asked from here; a
//! subscription's model is asked through the chat process's gateway, which has the sign-in.
//! Also which models computer use offers, and the Decision model that checks its steps.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms, uuid};
use bk_computer::{
    neighbours::{Decisions, Gateway, ProviderRow, Providers, Streamed, Target, Usage, UsageRecord},
    signal::Signal,
};
use bk_core::{BoxFuture, Turn, Workspace};
use bk_engine::{Harness, TurnEngine};
use bk_gateway::keyed::{KEYED_IDS, is_local_address};
use bk_models::{
    decisions::{Answer, DecisionFetch, decision_model_field},
    pricing::{Billing, BillingFacts, ProviderBilling, billing_of, set_provider_billing},
};
use bk_plans::Plans;
use bk_proto::session::call;
use bk_state::Run;
use bk_talk::canvas::record_canvas;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::decisions::ModelDecisions;

const CONNECT_WAIT: Duration = Duration::from_secs(10);
/// Pieces of an answer waiting to be read.
const PIECES: usize = 16;

pub struct ComputerModels {
    ws: Weak<Workspace>,
    plans: Weak<Plans>,
    engine: Weak<TurnEngine>,
    http: Option<reqwest::Client>,
    /// The chat process, whose gateway has the plans' sign-ins.
    harness: Arc<dyn Harness>,
}

impl ComputerModels {
    pub fn new(ws: &Arc<Workspace>, plans: &Arc<Plans>, engine: &Arc<TurnEngine>, harness: Arc<dyn Harness>) -> Arc<Self> {
        // A redirect could take the key elsewhere.
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(CONNECT_WAIT).build().ok();
        Arc::new(Self { ws: Arc::downgrade(ws), plans: Arc::downgrade(plans), engine: Arc::downgrade(engine), http, harness })
    }

    fn plans(&self) -> Option<Arc<Plans>> {
        if self.ws.upgrade()?.is_closing() {
            return None;
        }
        self.plans.upgrade()
    }
}

/// Whether a plan's account is billed by use (an API key, a cloud account) rather than a plan.
fn metered(id: &str) -> bool {
    billing_of(BillingFacts { provider: Some(id), ..Default::default() }) != Billing::Plan
}

impl Providers for ComputerModels {
    fn enabled(&self) -> Vec<ProviderRow> {
        let Some(plans) = self.plans() else { return Vec::new() };
        let enabled = plans.providers().enabled();
        enabled
            .iter()
            .map(|provider| {
                let id = provider.id().to_owned();
                // Only a key provider has live models of its own, and it is connected when it is set up.
                let connected = plans.keyed_connection(&id).is_some();
                let computer_models = if connected { plans.computer_models(&id) } else { Vec::new() };
                let metered = matches!(id.as_str(), "codex" | "claude").then(|| metered(&id));
                ProviderRow { id, metered, connected, computer_models }
            })
            .collect()
    }

    fn computer_models(&self, id: &str) -> Vec<Value> {
        self.plans().map(|plans| plans.computer_models(id)).unwrap_or_default()
    }

    /// Where a live model of a key provider is spoken to, with its key in the headers.
    fn connection(&self, id: &str) -> Option<Value> {
        let connection = self.plans()?.keyed_connection(id)?;
        local_billing(id, &connection.base_url);
        let headers: Map = connection.headers.iter().map(|(name, value)| (name.clone(), value.as_str().into())).collect();
        Some(json!({"baseUrl": connection.base_url, "headers": headers}))
    }

    fn is_enabled(&self, id: &str) -> bool {
        self.plans().is_some_and(|plans| {
            let providers = plans.providers();
            providers.require(id).is_ok_and(|provider| providers.is_enabled(provider.as_ref()))
        })
    }

    fn status(&self, id: &str) -> BoxFuture<Option<Value>> {
        let provider = self.plans().and_then(|plans| plans.providers().require(id).ok().cloned());
        Box::pin(async move { provider?.status().await.ok() })
    }

    fn catalog(&self) -> BoxFuture<Result<Vec<Value>>> {
        let plans = self.plans();
        Box::pin(async move {
            match plans {
                Some(plans) => plans.models(false, None).await,
                None => Ok(Vec::new()),
            }
        })
    }

    fn held(&self, choice: &Value) -> bool {
        self.engine.upgrade().is_some_and(|engine| engine.held(choice).is_some())
    }

    fn epoch(&self, _id: &str) -> u64 {
        self.plans().map_or(0, |plans| plans.revision())
    }

    fn default_provider(&self) -> Option<String> {
        Some(self.plans()?.providers().list().first()?.id().to_owned())
    }
}

fn unavailable() -> Error {
    Error::new("unavailable")
}

/// A server on this computer or the private network is a local model: what it does costs nothing.
pub(crate) fn local_billing(id: &str, base_url: &str) {
    if !matches!(id, "openrouter" | "foundry") {
        set_provider_billing(id, ProviderBilling { local: is_local_address(base_url), ..Default::default() });
    }
}

/// Gives a plan's reply up in the chat process, however its reading ended.
struct GivenUp(Arc<dyn Harness>, String);

impl Drop for GivenUp {
    fn drop(&mut self) {
        let (harness, id) = (self.0.clone(), std::mem::take(&mut self.1));
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = harness.call(call::INFERENCE_CLOSE, json!({"id": id}), CancellationToken::new()).await;
            });
        }
    }
}

fn ended_early() -> Error {
    Error::new("The model's answer ended early.")
}

impl ComputerModels {
    /// One request to a subscription's model, sent once by the chat process. Only the status, the
    /// content type and the bytes of the reply come back.
    fn ask_plan(&self, plan: String, api: &str, body: Value, signal: Signal) -> BoxFuture<Result<Streamed>> {
        let harness = self.harness.clone();
        let id = uuid();
        let params = json!({"id": id, "plan": plan, "api": api, "body": body});
        Box::pin(async move {
            let given_up = GivenUp(harness.clone(), id.clone());
            let opened = harness.call(call::INFERENCE_OPEN, params, CancellationToken::new()).await.map_err(|error| Error::new(error.message))?;
            let status = opened.at("status").as_u64().and_then(|status| u16::try_from(status).ok()).ok_or_else(unavailable)?;
            let content_type = opened.text("contentType").map(str::to_owned);
            let (pieces, body) = mpsc::channel(PIECES);
            if (200..300).contains(&status) {
                tokio::spawn(async move {
                    let _given_up = given_up;
                    loop {
                        let read = harness.call(call::INFERENCE_READ, json!({"id": id}), CancellationToken::new());
                        let next = tokio::select! {
                            () = pieces.closed() => return,
                            _ = signal.stopped() => return,
                            next = read => next,
                        };
                        let piece = match next {
                            Ok(Value::Null) => return,
                            Ok(read) => STANDARD.decode(read.text("data").unwrap_or_default()).map_err(|_| ended_early()),
                            Err(_) => Err(ended_early()),
                        };
                        let over = piece.is_err();
                        if pieces.send(piece).await.is_err() || over {
                            return;
                        }
                    }
                });
            }
            Ok(Streamed { status, content_type, body })
        })
    }
}

/// What a request that got no answer at all reads as: the gateway's own 502.
fn unreached() -> Streamed {
    Streamed { status: 502, content_type: None, body: mpsc::channel(1).1 }
}

impl Gateway for ComputerModels {
    fn api(&self, choice: &Value, entry: &Value, status: &Value) -> BoxFuture<Result<String>> {
        let id = choice.text("provider").unwrap_or_default();
        let model = choice.text("model").unwrap_or_default();
        let api = match id {
            // A ChatGPT sign-in with an API key is no plan: that is what the OpenAI provider is for.
            "codex" if !metered(id) && !status.text("plan").is_some_and(|plan| plan.to_lowercase().contains("api key")) => Some("responses"),
            "claude" => Some("messages"),
            "opencode" if model.contains('/') => Some("completions"),
            // The relay reaches GitHub's own models, and "auto" names none. GitHub says which API a model takes.
            "copilot" if model != "auto" && matches!(choice.filled("source"), None | Some("copilot")) => {
                let (harness, params) = (self.harness.clone(), json!({"model": model}));
                return Box::pin(async move {
                    let answer = harness.call(call::INFERENCE_API, params, CancellationToken::new()).await.map_err(|_| unavailable())?;
                    answer.text("api").map(str::to_owned).ok_or_else(unavailable)
                });
            }
            _ if KEYED_IDS.contains(&id) => Some(entry.text("api").unwrap_or("completions")).filter(|api| matches!(*api, "completions" | "responses")),
            _ => None,
        };
        let api = api.map(str::to_owned);
        Box::pin(async move { api.ok_or_else(unavailable) })
    }

    fn send(&self, target: &Target, body: Value, signal: Signal) -> BoxFuture<Result<Streamed>> {
        if let Some(Err(off)) = self.ws.upgrade().map(|ws| ws.require_ai_sharing()) {
            return Box::pin(async move { Err(off) });
        }
        let id = target.choice.text("provider").unwrap_or_default().to_owned();
        if !KEYED_IDS.contains(&id.as_str()) {
            return self.ask_plan(id, &target.api, body, signal);
        }
        let path = if target.api == "responses" { "responses" } else { "chat/completions" };
        let connection = self.plans().and_then(|plans| plans.keyed_connection(&id));
        if let Some(connection) = &connection {
            local_billing(&id, &connection.base_url);
        }
        let http = self.http.clone();
        Box::pin(async move {
            // The provider lost its key or its switch since the model was found.
            let Some(connection) = connection else { return Ok(Streamed { status: 503, ..unreached() }) };
            let Ok(mut url) = reqwest::Url::parse(&format!("{}/{path}", connection.base_url)) else { return Ok(unreached()) };
            for (name, value) in &connection.query {
                let kept: Vec<(String, String)> = url.query_pairs().filter(|(key, _)| key != name.as_str()).map(|(k, v)| (k.into(), v.into())).collect();
                url.query_pairs_mut().clear().extend_pairs(kept).append_pair(name, value);
            }
            let body = match (id.as_str(), url.origin().ascii_serialization().as_str()) {
                ("openai-api", "https://api.openai.com") => bk_gateway::chatgpt::open_ai_request(&body).unwrap_or(body),
                _ => body,
            };
            let mut request = http.ok_or_else(unavailable)?.post(url).header("content-type", "application/json").header("accept", "text/event-stream");
            for (name, value) in &connection.headers {
                request = request.header(name.as_str(), value.as_str());
            }
            // Dropping this future, as a stop does, closes the connection.
            let Ok(mut response) = request.body(bk_base::js::stringify(&body)).send().await else { return Ok(unreached()) };
            // A redirect is refused rather than followed.
            if response.status().is_redirection() {
                return Ok(unreached());
            }
            let status = response.status().as_u16();
            let content_type = response.headers().get("content-type").and_then(|value| value.to_str().ok()).map(str::to_owned);
            let (pieces, body) = mpsc::channel(PIECES);
            // An error's body is never read: it can quote the request.
            if response.status().is_success() {
                tokio::spawn(async move {
                    loop {
                        let next = tokio::select! {
                            () = pieces.closed() => return,
                            next = response.chunk() => next,
                        };
                        let piece = match next {
                            Ok(Some(piece)) => Ok(piece.to_vec()),
                            Ok(None) => return,
                            Err(_) => Err(Error::new("The model's answer ended early.")),
                        };
                        let over = piece.is_err();
                        if pieces.send(piece).await.is_err() || over {
                            return;
                        }
                    }
                });
            }
            Ok(Streamed { status, content_type, body })
        })
    }
}

/// The provider's counts as a turn keeps them (`usageData` in providers/provider.mjs).
fn usage_data(api: &str, model: &Value, resolved: &Value, usage: &Value, duration: i64) -> Value {
    let first = |ways: &[&[&str]]| {
        ways.iter()
            .map(|way| way.iter().fold(usage, |value, key| value.at(key)))
            .find(|value| !value.is_null())
            .and_then(Value::as_f64)
            .filter(|count| count.is_finite() && *count > 0.0)
            .unwrap_or(0.0) as u64
    };
    let input = first(&[&["input_tokens"], &["prompt_tokens"]]);
    let output = first(&[&["output_tokens"], &["completion_tokens"]]);
    let read = first(&[
        &["cache_read_input_tokens"],
        &["input_tokens_details", "cached_tokens"],
        &["input_token_details", "cached_tokens"],
        &["prompt_tokens_details", "cached_tokens"],
    ]);
    let write = first(&[&["cache_creation_input_tokens"], &["prompt_tokens_details", "cache_write_tokens"]]);
    let long = first(&[&["cache_creation", "ephemeral_1h_input_tokens"]]);
    let mut data = Map::new();
    let uncached = if api == "messages" { input } else { input.saturating_sub(read + write) };
    data.put("inputTokens", uncached);
    data.put("outputTokens", output);
    data.put("cacheReadTokens", read);
    data.put("cacheWriteTokens", write);
    if long > 0 {
        data.put("cacheWrite1hTokens", long.min(write));
    }
    data.put("model", model.clone());
    if !resolved.is_null() {
        data.put("resolvedModel", resolved.clone());
    }
    if usage.at("cost").as_f64().is_some_and(|cost| cost.is_finite() && cost >= 0.0) {
        data.put("cost", usage.at("cost").clone());
    }
    data.put("duration", duration);
    Value::Object(data)
}

impl Usage for ComputerModels {
    /// What a request cost goes in the turn that asked, or else in a run of its own.
    fn record(&self, ws: &Arc<Workspace>, parent: Option<&Arc<Turn>>, record: UsageRecord) {
        let UsageRecord { target, usage, bot_id, chat_id, time, status, as_reply } = record;
        let provider = target.choice.text("provider").unwrap_or_default();
        let finished = now_ms();
        let mut data = usage_data(&target.api, target.choice.at("model"), target.entry.at("resolvedModel"), &usage, finished - time);
        let mut state = ws.write();
        if let Some(turn) = parent {
            let Some(run) = state.run_mut(&turn.run_id) else { return };
            if !as_reply && run.model.as_ref().and_then(|model| model.text("provider")) != Some(provider) {
                data.put("workerProvider", provider);
            }
            record_canvas(run, None, None, "assistant.usage", &data, (!as_reply).then_some("computer-use"));
            return;
        }
        let mut run = Run {
            id: uuid(),
            chat_id,
            bot_id: Some(bot_id),
            time,
            finished: Some(finished),
            status: status.unwrap_or_default().to_owned(),
            title: Some("Computer use".into()),
            model: target.choice.as_object().cloned(),
            ..Run::default()
        };
        run.extra.insert("trigger".into(), "computer-use".into());
        record_canvas(&mut run, None, None, "assistant.usage", &data, None);
        state.add_run(run);
    }
}

/// The Decision model that checks each step of computer use (`checkDecisionModel`, `decisionEndpoint`
/// and `judgeComputerStep`).
impl<F: DecisionFetch + Send + Sync + 'static> Decisions for ModelDecisions<F> {
    fn endpoint(&self, selection: &Value) -> bool {
        self.has_endpoint(selection.text("provider").unwrap_or_default())
    }

    fn check(&self, choice: &Value) -> Result<Value> {
        let choice = decision_model_field(choice)?.ok_or_else(|| Error::new("Choose a Decision model in Settings first."))?;
        let provider = choice.text("provider").unwrap_or_default();
        if !self.set_up(provider) {
            return Err(Error::new(format!("Switch on and set up {provider} in Settings › Model providers first.")));
        }
        Ok(choice)
    }

    fn probability(&self, selection: &Value, bot_id: &str, state: Value, question: Value, signal: Signal) -> BoxFuture<Result<f64>> {
        let asked = self.asking(selection, state, question, bot_id);
        Box::pin(async move {
            match signal.race(asked).await?.answers.values().next() {
                Some(Answer::Noul { p }) => Ok(*p),
                _ => Err(Error::new("The decision model's answer had no probability.")),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use bk_proto::RpcError;

    use super::*;

    /// The chat process as the workspace sees it: a reply in two pieces, and what it was asked.
    #[derive(Default)]
    struct Chat {
        asked: Mutex<Vec<(&'static str, Value)>>,
    }

    impl Chat {
        fn asked(&self, method: &str) -> Vec<Value> {
            self.asked.lock().unwrap().iter().filter(|(asked, _)| *asked == method).map(|(_, params)| params.clone()).collect()
        }
    }

    impl Harness for Chat {
        fn call(&self, method: &'static str, params: Value, _: CancellationToken) -> BoxFuture<std::result::Result<Value, RpcError>> {
            let reads = self.asked(call::INFERENCE_READ).len();
            self.asked.lock().unwrap().push((method, params));
            let answer = match method {
                call::INFERENCE_API => json!({"api": "messages"}),
                call::INFERENCE_OPEN => json!({"status": 200, "contentType": "text/event-stream"}),
                call::INFERENCE_READ if reads < 2 => json!({"data": STANDARD.encode(["one ", "two"][reads])}),
                _ => Value::Null,
            };
            Box::pin(async move { Ok(answer) })
        }
    }

    #[tokio::test]
    async fn a_plan_is_asked_through_the_chat_process_by_the_rules_of_each() {
        let chat = Arc::new(Chat::default());
        let models = ComputerModels { ws: Weak::new(), plans: Weak::new(), engine: Weak::new(), http: None, harness: chat.clone() };
        let api = async |provider: &str, model: &str, plan: &str| {
            models.api(&json!({"provider": provider, "model": model}), &json!({}), &json!({"plan": plan})).await.ok()
        };
        assert_eq!(api("codex", "gpt-5.5", "ChatGPT Plus").await.as_deref(), Some("responses"));
        assert_eq!(api("codex", "gpt-5.5", "OpenAI API key").await, None);
        assert_eq!(api("claude", "opus", "").await.as_deref(), Some("messages"));
        assert_eq!(api("opencode", "openai/gpt-5.5", "").await.as_deref(), Some("completions"));
        assert_eq!(api("opencode", "gpt-5.5", "").await, None);
        // GitHub says which API a Copilot model takes; "auto" names no model.
        assert_eq!(api("copilot", "auto", "").await, None);
        assert_eq!(api("copilot", "claude-opus", "").await.as_deref(), Some("messages"));
        assert_eq!(chat.asked(call::INFERENCE_API), [json!({"model": "claude-opus"})]);
        assert_eq!(api("elsewhere", "model", "").await, None);

        let target = Target { choice: json!({"provider": "claude", "model": "opus"}), entry: json!({}), api: "messages".into() };
        let mut reply = models.send(&target, json!({"model": "opus"}), Signal::never()).await.unwrap();
        assert_eq!((reply.status, reply.content_type.as_deref()), (200, Some("text/event-stream")));
        let mut bytes = Vec::new();
        while let Some(piece) = reply.body.recv().await {
            bytes.extend(piece.unwrap());
        }
        assert_eq!(bytes, b"one two");
        let opened = chat.asked(call::INFERENCE_OPEN);
        let id = opened[0]["id"].clone();
        assert_eq!(opened, [json!({"id": id, "plan": "claude", "api": "messages", "body": {"model": "opus"}})]);
        // The reply is given up in the chat process once it has been read.
        tokio::time::timeout(Duration::from_secs(5), async {
            while chat.asked(call::INFERENCE_CLOSE).is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("closed");
        assert_eq!(chat.asked(call::INFERENCE_CLOSE), [json!({"id": id})]);
    }
}
