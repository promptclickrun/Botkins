//! The decision models of a project's chat ("decision-routing-v1", desktop/decisions.mjs and the
//! decision part of desktop/coordinator.mjs): which bot answers a message sent to nobody in
//! particular, and whether the result cards that came in need the Coordinator's full model.
//!
//! The wire format, the checks of an answer, the verdict and the usage ledger are `bk_models`';
//! the network is [`ModelHttp`]'s. This only joins them to what the host knows: which keyed
//! providers are switched on, and the workspace the calls are kept in.
//!
//! Every failure is an error the caller turns into what it does without a decision model: routing
//! goes to the Coordinator, and a wake is sent. Nothing here holds the state across an `await`,
//! keeps a queue, or copies a chat: a call is asked from small values the caller already cut.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, json::number, now_ms};
use bk_core::{BoxFuture, Workspace};
use bk_models::{
    decision_savings::{Avoided, AvoidedAsk, CallOptions, avoided_turn, decision_call, mark_avoided, store_decision_call},
    decisions::{
        self, Answer, Ask, DECISION_PROVIDERS, DECISION_TIMEOUT_MS, DEFAULT_SENSITIVITY, Decided, DecisionFetch, RoutingScene, decision_endpoint,
        routing_questions, routing_state, routing_verdict, sensitivity_threshold, wake_questions, wake_state, write_decision_log,
    },
    pricing::pricer,
};
use bk_projects::others::{Decisions, RouteRequest, Verdict, WakeAnswer};
use bk_state::{Run, State};
#[cfg(feature = "workspace")]
use bk_workflows::collab::GateVerdict;

use crate::model_http::ModelHttp;

/// A keyed provider's `connection()` (`{ baseUrl, headers, secrets, query? }`) by provider id, only
/// when the provider is switched on and set up: the enabled check is the host's. The key stays in
/// the vault until this is called, and is only sent in the request's header.
pub type Connection = Arc<dyn Fn(&str) -> Option<Value> + Send + Sync>;
/// What a Botkins Router choice is in fact (`router.resolve`), for the model the saving is priced at.
pub type RouterModel = Arc<dyn Fn(&State, &Value) -> Option<Value> + Send + Sync>;
/// Keeps one decision call (`{ provider, model, input, output, cost?, latencyMs, projectId?, kind, botId? }`)
/// and gives its id: the workspace's `recordDecisionUsage`.
pub type Recorder = Arc<dyn Fn(&Value) -> Option<String> + Send + Sync>;

/// The provider of a Botkins Router choice, which is no model until it is resolved.
const ROUTER_PROVIDER: &str = "botkins-router";
/// What `avoided_turn` reads of the past: the newest runs of the same kind, from the last 30 days.
const SAMPLE: usize = 40;
const LOOKBACK_MS: i64 = 30 * 86_400_000;

/// The decision-model routing, joined to the host. Install it as `Others::decisions`.
pub struct ModelDecisions<F = ModelHttp> {
    inner: Arc<Inner<F>>,
}

struct Inner<F> {
    ws: Weak<Workspace>,
    fetch: F,
    connection: Connection,
    router: Option<RouterModel>,
    recorder: Option<Recorder>,
    timeout: Duration,
}

impl<F: DecisionFetch + Send + Sync + 'static> ModelDecisions<F> {
    /// `ws` is the workspace the calls and their savings are kept in (`Arc::downgrade(&ws)`: the
    /// workspace owns this through its features, so nothing here may own it). `fetch` is the
    /// network (a [`ModelHttp`], kept once and cloned). `connection` is the host's lookup of an
    /// enabled keyed provider's connection.
    pub fn new(ws: Weak<Workspace>, fetch: F, connection: impl Fn(&str) -> Option<Value> + Send + Sync + 'static) -> Self {
        let timeout = Duration::from_millis(DECISION_TIMEOUT_MS);
        Self { inner: Arc::new(Inner { ws, fetch, connection: Arc::new(connection), router: None, recorder: None, timeout }) }
    }

    /// How a Botkins Router choice is resolved to the model that turn would run on. Without this
    /// a coordinator on the router is priced as a model nobody named.
    pub fn with_router_model(mut self, resolve: impl Fn(&State, &Value) -> Option<Value> + Send + Sync + 'static) -> Self {
        self.inner_mut().router = Some(Arc::new(resolve));
        self
    }

    /// Keeps a call somewhere other than the workspace's own `decisionCalls` and decision log.
    pub fn with_recorder(mut self, record: impl Fn(&Value) -> Option<String> + Send + Sync + 'static) -> Self {
        self.inner_mut().recorder = Some(Arc::new(record));
        self
    }

    fn inner_mut(&mut self) -> &mut Inner<F> {
        Arc::get_mut(&mut self.inner).expect("built by `new` and not shared yet")
    }

    /// Whether the provider of a decision model is on and set up.
    pub(crate) fn set_up(&self, provider: &str) -> bool {
        (self.inner.connection)(provider).is_some()
    }

    /// Whether that provider has an endpoint a live computer task may use.
    pub(crate) fn has_endpoint(&self, provider: &str) -> bool {
        DECISION_PROVIDERS.contains(&provider)
            && self.inner.connection_of(provider).is_some_and(|connection| decision_endpoint(provider, &connection).ok().flatten().is_some())
    }

    /// Asks about something that is no routing (a step of computer use) and keeps the call as usage.
    pub(crate) fn asking(&self, choice: &Value, state: Value, questions: Value, bot_id: &str) -> BoxFuture<Result<Decided>> {
        let chosen = Chosen::of(&bk_base::json!({"model": choice}));
        let about = About { kind: "computer", bot_id: bot_id.to_owned(), ..About::default() };
        let inner = self.inner.clone();
        Box::pin(async move { Ok(inner.ask(&chosen?, &state, &questions, &about).await?.0) })
    }
}

fn unavailable() -> Error {
    Error::coded("DECISION_UNAVAILABLE", "The decision model's provider isn't set up.")
}

/// The model a routing names, read once so the future that asks owns it.
struct Chosen {
    provider: String,
    model: String,
    threshold: f64,
}

impl Chosen {
    fn of(routing: &Value) -> Result<Self> {
        let model = routing.at("model");
        let provider = model.filled("provider").filter(|provider| DECISION_PROVIDERS.contains(provider)).ok_or_else(unavailable)?;
        let name = model.filled("model").ok_or_else(unavailable)?;
        // A routing without its threshold is held to the strictest preset.
        let threshold = routing.number("threshold").or_else(|| sensitivity_threshold(DEFAULT_SENSITIVITY)).unwrap_or(0.85);
        Ok(Self { provider: provider.to_owned(), model: name.to_owned(), threshold })
    }
}

/// What a call was for, as its usage is kept.
#[derive(Default)]
struct About {
    kind: &'static str,
    project_id: String,
    bot_id: String,
    workflow_id: String,
    node_id: String,
}

impl<F: DecisionFetch + Send + Sync + 'static> Inner<F> {
    /// How the provider is reached, unless this computer's person said that AI providers get nothing.
    fn connection_of(&self, provider: &str) -> Option<Value> {
        if self.ws.upgrade().is_some_and(|ws| ws.require_ai_sharing().is_err()) { None } else { (self.connection)(provider) }
    }

    /// Asks the decision model and keeps the call as usage. Fails when the provider is not switched
    /// on, has no safe address, or on any failure of the call itself, with the key scrubbed.
    async fn ask(&self, chosen: &Chosen, state: &Value, questions: &Value, about: &About) -> Result<(Decided, Option<String>)> {
        let endpoint = {
            let connection = self.connection_of(&chosen.provider).ok_or_else(unavailable)?;
            decision_endpoint(&chosen.provider, &connection)?.ok_or_else(unavailable)?
        };
        let ask = Ask { endpoint: &endpoint, model: &chosen.model, state, questions, timeout: self.timeout };
        let decided = decisions::decide(&self.fetch, ask, &now_ms).await?;
        let call = self.record(chosen, &decided, about);
        Ok((decided, call))
    }

    /// The call's usage: prompt tokens, no output, its API price. Never fails a decision.
    fn record(&self, chosen: &Chosen, decided: &Decided, about: &About) -> Option<String> {
        let mut entry = Map::new();
        entry.insert("provider".into(), chosen.provider.as_str().into());
        entry.insert("model".into(), chosen.model.as_str().into());
        entry.insert("input".into(), number(decided.usage.input));
        entry.insert("output".into(), number(decided.usage.output));
        if let Some(cost) = decided.usage.cost {
            entry.insert("cost".into(), number(cost));
        }
        entry.insert("latencyMs".into(), decided.latency_ms.into());
        if !about.project_id.is_empty() {
            entry.insert("projectId".into(), about.project_id.as_str().into());
        }
        entry.insert("kind".into(), about.kind.into());
        for (key, value) in [("botId", &about.bot_id), ("workflowId", &about.workflow_id), ("nodeId", &about.node_id)] {
            if !value.is_empty() {
                entry.insert(key.into(), value.as_str().into());
            }
        }
        let entry = Value::Object(entry);
        match &self.recorder {
            Some(record) => record(&entry),
            None => keep(&*self.ws.upgrade()?, &entry),
        }
    }

    /// What the turn a skipped call stood for would have cost, from the call as it was kept.
    fn estimate(&self, state: &State, call_id: &str) -> Option<Avoided> {
        let call = state.key("decisionCalls").as_array()?.iter().find(|call| call.text("id") == Some(call_id))?;
        if call.truthy("avoided") {
            return None;
        }
        let wake = match call.text("kind")? {
            "wake" => true,
            "route" => false,
            _ => return None,
        };
        let (coordinator, project) = (call.filled("botId")?, call.filled("projectId")?);
        let chat = state.chats().iter().find(|chat| chat.extra.truthy("projectChat") && chat.project_id.as_deref() == Some(project))?;
        let same_kind = |run: &Run| {
            run.chat_id == chat.id
                && run.extra.at("agent").filled("botId").unwrap_or(&chat.bot_id) == coordinator
                && run.extra.truthy("coordinatorWake") == wake
                && !run.extra.truthy("childOf")
        };
        Some(self.turn_of(state, coordinator, &same_kind))
    }

    /// A turn of `bot` like the ones `same_kind` picks: from those, else from the bot's model.
    fn turn_of(&self, state: &State, bot: &str, same_kind: &dyn Fn(&Run) -> bool) -> Avoided {
        let now = now_ms();
        let chosen = state.bot(bot).and_then(|bot| bot.model.clone()).map(Value::Object).filter(|model| !model.is_null());
        let chosen = chosen.unwrap_or_else(|| state.settings().at("model").clone());
        let model =
            if chosen.text("provider") == Some(ROUTER_PROVIDER) { self.router.as_ref().and_then(|resolve| resolve(state, &chosen)) } else { Some(chosen) };
        let ask = AvoidedAsk {
            matches: &|_| true,
            model: model.as_ref().and_then(|model| model.text("model")),
            provider: model.as_ref().and_then(|model| model.text("provider")),
            now,
        };
        avoided_turn(&newest_last(state, now, same_kind), &ask, &pricer())
    }
}

/// The few runs `avoided_turn` reads, newest last as it takes them. The state keeps runs newest first and
/// the turn only needs the newest of a kind, so this copies what a run is estimated from, never the history.
fn newest_last(state: &State, now: i64, same_kind: &dyn Fn(&Run) -> bool) -> Vec<Run> {
    let since = now - LOOKBACK_MS;
    let mut runs: Vec<Run> = state
        .runs()
        .iter()
        .filter(|run| run.usage.is_some() && run.status != "Working" && run.time >= since && same_kind(run))
        .take(SAMPLE)
        .map(|run| Run { id: run.id.clone(), time: run.time, status: run.status.clone(), model: run.model.clone(), usage: run.usage.clone(), ..Run::default() })
        .collect();
    runs.reverse();
    runs
}

/// Keeps a call in the workspace: a line of the decision log, then a record of `state.decisionCalls`.
/// The log is written before the state is held.
fn keep(ws: &Workspace, entry: &Value) -> Option<String> {
    let now = now_ms();
    if entry.truthy("model") {
        write_decision_log(Some(&ws.dir().join("spans")), entry, now);
    }
    let call = decision_call(entry, &CallOptions { avoided: None, saving: None, now, price: &pricer() });
    let stored = store_decision_call(&mut ws.write(), call, now);
    stored.text("id").map(str::to_owned)
}

/// An avoided turn a caller worked out itself: `{ tokens, apiCost?, basis?, samples?, model?, provider? }`.
fn given(value: &Value) -> Option<Avoided> {
    let basis = match value.text("basis") {
        Some("observed") => "observed",
        Some("router") => "router",
        _ => "baseline",
    };
    Some(Avoided {
        tokens: value.number("tokens")?,
        api_cost: value.number("apiCost"),
        basis,
        samples: value.whole("samples").and_then(|samples| usize::try_from(samples).ok()).unwrap_or(0),
        model: value.text("model").map(str::to_owned),
        provider: value.text("provider").map(str::to_owned),
    })
}

fn failed(what: &str) -> Error {
    Error::coded("DECISION_FAILED", format!("The decision model's answer had no {what}."))
}

impl<F: DecisionFetch + Send + Sync + 'static> Decisions for ModelDecisions<F> {
    fn routing_field(&self, value: &Value) -> Result<Option<Value>> {
        decisions::routing_field(value)
    }

    fn routing_of(&self, project: &Value, settings: &Value) -> Option<Value> {
        decisions::routing_of(project, settings).map(|routing| routing.to_json())
    }

    fn route(&self, routing: &Value, request: &RouteRequest) -> BoxFuture<Result<Verdict>> {
        let chosen = Chosen::of(routing);
        let coordinator = request.coordinator.filled("id").unwrap_or(&request.bot_id).to_owned();
        let known = request.coordinator.truthy("id") || request.coordinator.truthy("name");
        let message = Value::from(request.message.as_str());
        let scene = RoutingScene {
            project: &request.project,
            bots: &request.bots,
            coordinator: known.then_some(&request.coordinator),
            recent: &request.recent,
            message: &message,
        };
        let (state, questions) = (routing_state(&scene), routing_questions(&request.bots, known.then_some(&request.coordinator)));
        let about = About { kind: request.kind, project_id: request.project_id.clone(), bot_id: request.bot_id.clone(), ..About::default() };
        let me = self.inner.clone();
        Box::pin(async move {
            let chosen = chosen?;
            let (decided, call_id) = me.ask(&chosen, &state, &questions, &about).await?;
            let verdict = routing_verdict(&decided.answers, &coordinator, chosen.threshold);
            let Some(Answer::Choice { probabilities, .. }) = decided.answers.get("agent") else { return Err(failed("agent")) };
            let Some(Answer::Noul { p: planning }) = decided.answers.get("needs_planning") else { return Err(failed("planning")) };
            Ok(Verdict {
                bot_id: verdict.bot_id,
                specialist: verdict.specialist,
                reason: verdict.reason.to_owned(),
                probabilities: probabilities.clone(),
                planning: *planning,
                latency_ms: decided.latency_ms as f64,
                input_tokens: decided.usage.input,
                cost: decided.usage.cost,
                call_id,
            })
        })
    }

    fn wake_needs(&self, routing: &Value, project: &Value, cards: &[Value], bot: &str) -> BoxFuture<Result<WakeAnswer>> {
        let chosen = Chosen::of(routing);
        let (state, questions) = (wake_state(project, cards), wake_questions());
        let about = About { kind: "wake", project_id: project.text("id").unwrap_or_default().to_owned(), bot_id: bot.to_owned(), ..About::default() };
        let me = self.inner.clone();
        Box::pin(async move {
            let chosen = chosen?;
            let (decided, call_id) = me.ask(&chosen, &state, &questions, &about).await?;
            let Some(Answer::Noul { p }) = decided.answers.get("needs_coordinator") else { return Err(failed("answer")) };
            Ok(WakeAnswer { needs_coordinator: *p, latency_ms: decided.latency_ms as f64, call_id })
        })
    }

    /// The turn a skipped call stood for is the caller's `avoided`, or else this call's own kind
    /// (a routing call: the Coordinator's triage turns; a wake: its wake turns) estimated from the
    /// project chat's recent Coordinator turns.
    fn mark_avoided(&self, call_id: &str, avoided: Option<Value>) {
        if call_id.is_empty() {
            return;
        }
        let Some(ws) = self.inner.ws.upgrade() else { return };
        let mut state = ws.write();
        let avoided = match avoided {
            Some(avoided) => given(&avoided),
            None => self.inner.estimate(&state, call_id),
        };
        if let Some(avoided) = avoided {
            mark_avoided(&mut state, call_id, &avoided);
        }
    }
}

/// A workflow's agent step asks the same model whether it has to run at all.
#[cfg(feature = "workspace")]
impl<F: DecisionFetch + Send + Sync + 'static> bk_workflows::collab::Decisions for ModelDecisions<F> {
    fn can_ask(&self) -> bool {
        true
    }

    fn ask(&self, _ws: &Arc<Workspace>, model: &Value, state: Value, questions: Value, about: Value) -> BoxFuture<Result<GateVerdict>> {
        let chosen = Chosen::of(&bk_base::json!({"model": model}));
        let text = |key: &str| about.text(key).unwrap_or_default().to_owned();
        let about = About { kind: "workflow", bot_id: text("botId"), workflow_id: text("workflowId"), node_id: text("nodeId"), ..About::default() };
        let me = self.inner.clone();
        Box::pin(async move {
            let (decided, call_id) = me.ask(&chosen?, &state, &questions, &about).await?;
            let Some(Answer::Noul { p }) = decided.answers.get("needs_step") else { return Err(failed("answer")) };
            Ok(GateVerdict { needs: *p, latency_ms: decided.latency_ms.into(), call_id })
        })
    }

    /// The step's own recent turns say what the one it skips would have taken.
    fn avoided_turn(&self, ws: &Arc<Workspace>, bot_id: &str, workflow_id: &str, node_id: &str) -> Option<Value> {
        let state = ws.read();
        let chats = state.chats();
        let same_step = |run: &Run| {
            run.extra.text("workflowNodeId") == Some(node_id)
                && chats.iter().any(|chat| chat.id == run.chat_id && chat.workflow_id.as_deref() == Some(workflow_id))
        };
        let turn = self.inner.turn_of(&state, bot_id, &same_step);
        Some(bk_base::json!({
            "tokens": turn.tokens, "apiCost": turn.api_cost, "basis": turn.basis, "samples": turn.samples,
            "model": turn.model, "provider": turn.provider,
        }))
    }

    fn mark_avoided(&self, _ws: &Arc<Workspace>, call_id: &str, avoided: Value) {
        Decisions::mark_avoided(self, call_id, Some(avoided));
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        net::SocketAddr,
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use axum::{Json as Reply, Router, extract::State as Shared, http::HeaderMap, routing::post};
    use bk_base::json;
    use bk_core::{Headless, Opening};
    use bk_models::decisions::{DecisionReply, FetchFailure};
    use bk_state::{Bot, Chat};
    use tokio_util::sync::CancellationToken;

    use super::*;

    type Seen = Vec<(String, Map, Value)>;

    #[derive(Default)]
    struct Script {
        replies: Mutex<VecDeque<std::result::Result<DecisionReply, FetchFailure>>>,
        seen: Mutex<Seen>,
    }

    struct Scripted(Arc<Script>);

    impl DecisionFetch for Scripted {
        fn post(
            &self,
            url: &str,
            headers: &Map,
            body: &str,
            _timeout: Duration,
        ) -> impl Future<Output = std::result::Result<DecisionReply, FetchFailure>> + Send {
            self.0.seen.lock().unwrap().push((url.to_owned(), headers.clone(), serde_json::from_str(body).unwrap()));
            let reply = self.0.replies.lock().unwrap().pop_front().expect("a scripted reply");
            async move { reply }
        }
    }

    const KEY: &str = "sk-test-secret-key";

    fn connection(base: &'static str) -> impl Fn(&str) -> Option<Value> + Send + Sync + 'static {
        move |provider| {
            (provider == "openai-api").then(|| json!({ "baseUrl": base, "headers": { "authorization": format!("Bearer {KEY}") }, "secrets": [KEY] }))
        }
    }

    fn reply(body: Value) -> std::result::Result<DecisionReply, FetchFailure> {
        Ok(DecisionReply { status: 200, body: Some(body) })
    }

    fn routed(agent: &str, probabilities: Value, planning: f64) -> std::result::Result<DecisionReply, FetchFailure> {
        reply(json!({
            "answers": { "agent": { "choice": agent, "probabilities": probabilities }, "needs_planning": { "noul": planning } },
            "usage": { "input_tokens": 120, "cost": 0.0001 },
        }))
    }

    fn open(dir: &std::path::Path) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap()
    }

    fn decider(
        ws: &Arc<Workspace>,
        script: Vec<std::result::Result<DecisionReply, FetchFailure>>,
        base: &'static str,
    ) -> (ModelDecisions<Scripted>, Arc<Script>) {
        let script_of = Arc::new(Script { replies: Mutex::new(script.into()), seen: Mutex::default() });
        (ModelDecisions::new(Arc::downgrade(ws), Scripted(script_of.clone()), connection(base)), script_of)
    }

    fn routing() -> Value {
        json!({ "model": { "provider": "openai-api", "model": "decider-1" }, "sensitivity": "conservative", "threshold": 0.85, "gateWakes": true })
    }

    fn request() -> RouteRequest {
        RouteRequest {
            project: json!({ "id": "p1", "name": "Launch", "brief": { "text": "Ship it." } }),
            coordinator: json!({ "id": "coord", "name": "Glory", "role": "Coordinator" }),
            bots: vec![json!({ "id": "bot-a", "name": "Ada", "role": "Reviews code" }), json!({ "id": "bot-b", "name": "Ben" })],
            recent: vec![json!({ "from": "Person", "text": "Hi" })],
            message: "please review the diff".into(),
            kind: "route",
            project_id: "p1".into(),
            bot_id: "coord".into(),
        }
    }

    fn calls(ws: &Workspace) -> Vec<Value> {
        ws.read().key("decisionCalls").as_array().cloned().unwrap_or_default()
    }

    fn seed_project_chat(ws: &Workspace) {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "coord".into(), name: "Glory".into(), ..Bot::default() });
        let mut extra = Map::new();
        extra.insert("projectChat".into(), true.into());
        state.push_chat(Chat { id: "chat1".into(), bot_id: "coord".into(), project_id: Some("p1".into()), extra, ..Chat::default() });
        let mut run = |id: &str, wake: bool, input: u64, output: u64| {
            let mut extra = Map::new();
            if wake {
                extra.insert("coordinatorWake".into(), 1.into());
            }
            let usage = json!({ "input": input, "output": output, "apiCost": 0.01 }).as_object().cloned();
            state.add_run(Run { id: id.into(), chat_id: "chat1".into(), time: now_ms(), status: "Done".into(), usage, extra, ..Run::default() });
        };
        run("triage", false, 1000, 100);
        run("wake", true, 200, 20);
    }

    #[tokio::test]
    async fn a_confident_specialist_is_asked_with_the_key_in_the_header_only_and_its_saving_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        seed_project_chat(&ws);
        let (decisions, script) =
            decider(&ws, vec![routed("bot-a", json!({ "coordinator": 0.04, "bot-a": 0.93, "bot-b": 0.03 }), 0.1)], "https://models.example/v1/");
        let verdict = decisions.route(&routing(), &request()).await.unwrap();
        assert_eq!((verdict.bot_id.as_str(), verdict.specialist, verdict.reason.as_str()), ("bot-a", true, "confident"));
        assert_eq!(verdict.probabilities.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["coordinator", "bot-a", "bot-b"]);
        assert_eq!((verdict.planning, verdict.input_tokens, verdict.cost), (0.1, 120.0, Some(0.0001)));
        {
            let seen = script.seen.lock().unwrap();
            let (url, headers, body) = &seen[0];
            assert_eq!(url, "https://models.example/v1/decisions");
            assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
            assert_eq!(body["model"], "decider-1");
            assert!(!body.to_string().contains(KEY));
            assert_eq!(body["state"]["agents"].as_array().unwrap().len(), 3);
            assert_eq!(body["questions"]["needs_planning"]["type"], "noul");
        }
        let call_id = verdict.call_id.expect("the call is kept");
        let kept = calls(&ws);
        assert_eq!(
            (kept[0].text("id"), kept[0].text("kind"), kept[0].text("botId"), kept[0].text("projectId")),
            (Some(call_id.as_str()), Some("route"), Some("coord"), Some("p1"))
        );
        assert!(!kept[0].truthy("avoided"));
        let log = std::fs::read_dir(dir.path().join("data/spans")).unwrap().next().unwrap().unwrap().path();
        assert!(!std::fs::read_to_string(log).unwrap().contains(KEY));

        // The routed message skipped the Coordinator's triage turn, not its wake turn.
        decisions.mark_avoided(&call_id, None);
        let kept = calls(&ws);
        assert_eq!(
            (kept[0].at("avoided").text("basis"), kept[0].at("avoided").number("tokens"), kept[0].at("avoided").number("samples")),
            (Some("observed"), Some(1100.0), Some(1.0))
        );
        assert_eq!(kept[0].number("savedTokens"), Some(980.0));
        decisions.mark_avoided(&call_id, Some(json!({ "tokens": 5 })));
        assert_eq!(calls(&ws)[0].at("avoided").number("tokens"), Some(1100.0), "a call keeps the first saving");
    }

    #[tokio::test]
    async fn a_skipped_wake_is_priced_from_the_wake_turns_and_only_by_what_was_kept() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        seed_project_chat(&ws);
        let (decisions, script) = decider(
            &ws,
            vec![reply(json!({ "answers": { "needs_coordinator": { "noul": 0.04 } }, "usage": { "prompt_tokens": 50 } }))],
            "https://models.example/v1",
        );
        let cards = vec![json!({ "kind": "task", "state": "done", "title": "Built", "summary": "ok" })];
        let answer = decisions.wake_needs(&routing(), &json!({ "id": "p1", "name": "Launch" }), &cards, "coord").await.unwrap();
        assert_eq!(answer.needs_coordinator, 0.04);
        assert_eq!(script.seen.lock().unwrap()[0].2["state"]["cards"][0]["title"], "Built");
        let call_id = answer.call_id.unwrap();
        assert_eq!(calls(&ws)[0].text("kind"), Some("wake"));
        decisions.mark_avoided(&call_id, None);
        assert_eq!(calls(&ws)[0].at("avoided").number("tokens"), Some(220.0));
        decisions.mark_avoided("dc_gone", None);
        assert_eq!(calls(&ws).len(), 1);
    }

    #[tokio::test]
    async fn without_a_provider_that_is_on_nothing_is_sent_and_nothing_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        let cases = [
            // Switched off, or without a key: the host has no connection.
            (routing(), "https://models.example/v1"),
            // A decision model of a provider that is not one.
            (json!({ "model": { "provider": "anthropic", "model": "x" } }), "https://models.example/v1"),
            (json!({ "model": { "provider": "openai-api" } }), "https://models.example/v1"),
            // Plain HTTP to another computer.
            (routing(), "http://models.example/v1"),
        ];
        for (index, (routing, base)) in cases.into_iter().enumerate() {
            let script = vec![routed("bot-a", json!({ "bot-a": 1 }), 0.0)];
            let (decisions, seen) = decider(&ws, script, base);
            let decisions = if index == 0 { ModelDecisions::new(Arc::downgrade(&ws), Scripted(seen.clone()), |_: &str| None) } else { decisions };
            let error = decisions.route(&routing, &request()).await.unwrap_err();
            assert_eq!(error.code(), Some("DECISION_UNAVAILABLE"), "case {index}");
            let error = decisions.wake_needs(&routing, &json!({ "id": "p1" }), &[], "coord").await.unwrap_err();
            assert_eq!(error.code(), Some("DECISION_UNAVAILABLE"), "case {index}");
            assert!(seen.seen.lock().unwrap().is_empty(), "case {index}");
        }
        assert!(calls(&ws).is_empty());
    }

    #[tokio::test]
    async fn a_failed_call_is_an_error_without_the_key_and_is_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        let script = vec![
            Ok(DecisionReply { status: 401, body: Some(json!({ "error": { "message": format!("bad key {KEY}") } })) }),
            Err(FetchFailure::Timeout),
            Err(FetchFailure::Network(format!("refused for {KEY}"))),
            reply(json!({ "answers": { "agent": { "probabilities": { "bot-a": 7 } }, "needs_planning": { "noul": 0.1 } } })),
            Ok(DecisionReply { status: 200, body: None }),
        ];
        let (decisions, _) = decider(&ws, script, "https://models.example/v1");
        let mut codes = Vec::new();
        for _ in 0..5 {
            let error = decisions.route(&routing(), &request()).await.unwrap_err();
            assert!(!error.to_string().contains(KEY));
            codes.push(error.code().unwrap_or_default().to_owned());
        }
        assert_eq!(codes, ["DECISION_AUTH", "DECISION_TIMEOUT", "DECISION_NETWORK", "DECISION_MALFORMED", "DECISION_MALFORMED"]);
        assert!(calls(&ws).is_empty());
    }

    #[tokio::test]
    async fn a_threshold_a_planning_need_or_a_tie_keeps_the_coordinator() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        let script = vec![
            routed("bot-a", json!({ "coordinator": 0.2, "bot-a": 0.7, "bot-b": 0.1 }), 0.1),
            routed("bot-a", json!({ "coordinator": 0.0, "bot-a": 0.9, "bot-b": 0.1 }), 0.9),
        ];
        let (decisions, _) = decider(&ws, script, "https://models.example/v1");
        let first = decisions.route(&routing(), &request()).await.unwrap();
        assert_eq!((first.bot_id.as_str(), first.specialist, first.reason.as_str()), ("coord", false, "low-confidence"));
        let second = decisions.route(&routing(), &request()).await.unwrap();
        assert_eq!((second.bot_id.as_str(), second.reason.as_str()), ("coord", "needs-planning"));
    }

    #[test]
    fn a_routing_is_checked_and_read_as_the_script_does() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        let (decisions, _) = decider(&ws, Vec::new(), "https://models.example/v1");
        assert!(decisions.routing_field(&json!({ "model": { "provider": "nobody", "model": "x" } })).is_err());
        assert_eq!(decisions.routing_field(&json!({ "gateWakes": true })).unwrap(), Some(json!({ "gateWakes": true })));
        let settings = json!({ "decisionModel": { "provider": "openai-api", "model": "decider-1" }, "decisionSensitivity": "balanced" });
        let found = decisions.routing_of(&json!({}), &settings).unwrap();
        assert_eq!((found.number("threshold"), found.yes("gateWakes")), (Some(0.75), false));
        assert!(decisions.routing_of(&json!({ "coordinator": { "routing": { "model": "off" } } }), &settings).is_none());
        assert!(decisions.routing_of(&json!({}), &json!({})).is_none());
    }

    #[derive(Default)]
    struct Server {
        asked: AtomicUsize,
        key: Mutex<String>,
    }

    async fn serve(Shared(server): Shared<Arc<Server>>, headers: HeaderMap, Reply(body): Reply<Value>) -> Reply<Value> {
        server.asked.fetch_add(1, Ordering::SeqCst);
        *server.key.lock().unwrap() = headers["authorization"].to_str().unwrap().to_owned();
        assert_eq!(body["model"], "decider-1");
        Reply(json!({ "answers": { "needs_coordinator": { "noul": 0.9 } }, "usage": { "input_tokens": 30 } }))
    }

    #[tokio::test]
    async fn a_decision_goes_over_a_loopback_connection_and_a_redirect_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let ws = open(dir.path());
        let server = Arc::new(Server::default());
        let app = Router::new()
            .route("/v1/decisions", post(serve))
            .route("/redirected/decisions", post(|| async { (axum::http::StatusCode::TEMPORARY_REDIRECT, [("location", "/v1/decisions")]) }))
            .with_state(server.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address: SocketAddr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = ModelHttp::new().unwrap();
        let on = move |base: &'static str| {
            let base = format!("http://{address}{base}");
            move |provider: &str| (provider == "openai-api").then(|| json!({ "baseUrl": base, "headers": { "authorization": "Bearer loop" } }))
        };
        let decisions = ModelDecisions::new(Arc::downgrade(&ws), http.clone(), on("/v1"));
        let answer = decisions.wake_needs(&routing(), &json!({ "id": "p1" }), &[], "coord").await.unwrap();
        assert_eq!(answer.needs_coordinator, 0.9);
        assert_eq!((server.asked.load(Ordering::SeqCst), server.key.lock().unwrap().as_str()), (1, "Bearer loop"));
        let decisions = ModelDecisions::new(Arc::downgrade(&ws), http, on("/redirected"));
        assert!(decisions.wake_needs(&routing(), &json!({ "id": "p1" }), &[], "coord").await.is_err());
        assert_eq!(server.asked.load(Ordering::SeqCst), 1);
    }
}
