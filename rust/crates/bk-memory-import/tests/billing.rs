//! Who paid for upkeep and memory import (`test/upkeep-billing.test.mjs`), through the real turn engine on a scripted
//! harness: the provider that served each run decides, every run that sent its prompt reaches Usage once, and closing
//! Botkins saves it with the tokens it had used.

mod common;
#[path = "../../bk-engine/tests/common/mod.rs"]
mod engine;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Value, json, now_ms};
use bk_core::{Router, Workspace};
use bk_memory_import::{Importer, Options};
use bk_models::{
    pricing::{Pricer, RateTable, set_pricer},
    usage::{ReportOptions, run_cost, usage_report},
};
use bk_proto::{
    RpcError,
    session::{call, tell},
};
use bk_state::{Bot, Chat, State};
use bk_upkeep::{
    passes::{Cadence, Ctx, Fut, Pass},
    runner::{ModelAsk, RunOptions, Upkeep},
};
use engine::{Host, Play, Scripted, says};
use parking_lot::Mutex;
use tokio::{sync::Semaphore, task::JoinHandle};
use tokio_util::sync::CancellationToken;

const MODELS: [(&str, &str); 4] = [("copilot", "gemini-4-neon"), ("codex", "gpt-6-luna"), ("claude", "claude-opus-5-5"), ("openrouter", "vendor/model-1")];

fn model(provider: &str) -> Value {
    let id = MODELS.iter().find(|(name, _)| *name == provider).map_or("", |(_, id)| id);
    json!({"provider": provider, "model": id})
}

/// What a request of the script used.
fn used(more: Value) -> Vec<(&'static str, Value)> {
    let mut data = json!({"inputTokens": 1000, "outputTokens": 100});
    for (key, value) in more.as_object().cloned().unwrap_or_default() {
        data.put(&key, value);
    }
    vec![("assistant.usage", data)]
}

/// A workspace whose turn engine runs on the script, with its upkeep and memory import. Every model costs
/// $1 and $2 per million tokens.
struct World {
    dir: tempfile::TempDir,
    host: Host,
    upkeep: Arc<Upkeep>,
    importer: Arc<Importer>,
}

fn world(script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> World {
    let prices: Map = MODELS.iter().map(|(_, id)| ((*id).to_owned(), json!({"input": 1, "output": 2}))).collect();
    set_pricer(Arc::new(Pricer::new(RateTable::shipped().clone(), &Value::Object(prices), None)));
    let dir = tempfile::tempdir().expect("a folder");
    let host = engine::open(dir.path(), &Scripted::new(script));
    {
        let mut state = host.ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
    }
    let upkeep = common::upkeep(&host.ws);
    let memory = bk_memory::install(&host.ws, &mut bk_core::Registry::default());
    let importer = Importer::new(&host.ws, memory, upkeep.clone(), Options::default());
    World { dir, host, upkeep, importer }
}

/// A pass that asks once, on the model it names.
struct Asks(Value);

impl Pass for Asks {
    fn id(&self) -> &str {
        "fixture"
    }
    fn scopes(&self) -> &[&'static str] {
        &["owner"]
    }
    fn cadence(&self) -> Cadence {
        Cadence::Daily
    }
    fn model(&self) -> Option<Value> {
        Some(self.0.clone())
    }
    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async move {
            ctx.ask_model(ModelAsk { prompt: "Fixture".into(), ..ModelAsk::default() }).await?;
            Ok(None)
        })
    }
}

impl World {
    fn ws(&self) -> &Arc<Workspace> {
        &self.host.ws
    }

    fn passes(&self, model: Value) -> impl std::future::Future<Output = bk_base::Result<Value>> + use<> {
        let upkeep = self.upkeep.clone();
        upkeep.unregister_pass("fixture");
        upkeep.register_pass(Arc::new(Asks(model))).expect("registered");
        async move { upkeep.run_pass("fixture", RunOptions { force: true, ..RunOptions::default() }).await }
    }

    /// The runs, the oldest first.
    fn runs(&self) -> Vec<Value> {
        runs_of(&self.ws().read())
    }

    /// The last run a pass with this model left.
    async fn asked(&self, model: Value) -> Value {
        self.passes(model).await.expect("the pass ran");
        self.runs().pop().expect("a run")
    }

    fn import(&self, cancel: &CancellationToken) -> JoinHandle<bk_base::Result<String>> {
        let (importer, ws, cancel) = (self.importer.clone(), self.ws().clone(), cancel.clone());
        tokio::spawn(async move { importer.ask_extraction(&ws, "pip", "Fixture".into(), &cancel).await })
    }

    fn settings(&self, key: &str, value: Value) {
        self.ws().write().settings_mut().put(key, value);
    }

    /// Waits until this many prompts went to the model and their events were told.
    async fn asking(&self, prompts: usize) {
        self.host.until("the model is asked", |host| host.harness.prompts().len() >= prompts).await;
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    }

    fn spent(&self, bot: Option<&str>) -> f64 {
        self.upkeep.daily_spend_usd(&self.ws().read(), bot, now_ms())
    }
}

fn runs_of(state: &State) -> Vec<Value> {
    state.runs().iter().rev().map(|run| serde_json::to_value(run).expect("a run")).collect()
}

fn typed(run: &Value) -> bk_state::Run {
    serde_json::from_value(run.clone()).expect("a run")
}

fn billing(run: &Value) -> &str {
    run.at("usage").text("billing").unwrap_or_default()
}

fn api_cost(run: &Value) -> f64 {
    run.at("usage").number("apiCost").unwrap_or_default()
}

fn totals(state: &State) -> Value {
    let options = json!({"days": 1});
    usage_report(state, &ReportOptions::from_json(&options, now_ms())).expect("a report").at("totals").clone()
}

#[tokio::test]
async fn each_upkeep_run_is_billed_as_the_provider_that_served_it() {
    let world = world(|_, _| says("{}").after(used(json!({}))));
    for (provider, kind) in [("codex", "plan"), ("claude", "plan"), ("openrouter", "api")] {
        let run = world.asked(model(provider)).await;
        let mut served = model(provider);
        served.put("harness", "botkins");
        assert_eq!(run.at("model"), &served);
        assert_eq!(billing(&run), kind, "{provider}");
        assert!(api_cost(&run) > 0.0, "the API price stays visible");
        assert_eq!(run_cost(&typed(&run)), (kind == "api").then(|| api_cost(&run)), "{provider}: only a key is charged");
    }
    let totals = totals(&world.ws().read());
    assert_eq!(totals.at("billing").at("plan").whole("turns"), Some(2), "{totals}");
    assert_eq!(totals.at("billing").at("api").whole("turns"), Some(1), "{totals}");
    assert!(totals.at("billing").at("unknown").is_null(), "{totals}");
}

#[tokio::test]
async fn upkeep_on_github_copilot_is_billed_in_credits_also_when_a_bare_id_chose_it() {
    let world = world(|_, _| says("{}").after(used(json!({"aiCredits": 2, "cost": 0.02}))));
    for choice in [model("copilot"), json!({"model": "gemini-4-neon"}), json!("gemini-4-neon")] {
        let run = world.asked(choice).await;
        assert_eq!(run.at("model").text("provider"), Some("copilot"), "{run}");
        assert_eq!(billing(&run), "credits");
        assert_eq!(run.at("usage").number("aiCredits"), Some(2.0));
        assert_eq!(run_cost(&typed(&run)), Some(0.02));
    }
}

/// A router that stands for whatever it is told to.
#[derive(Default)]
struct Picks(Mutex<Value>);

impl Router for Picks {
    fn resolve(&self, _state: &State, _choice: &Value, _chat: Option<&Chat>) -> Option<Value> {
        Some(self.0.lock().clone())
    }
}

#[tokio::test]
async fn upkeep_the_router_sends_to_another_provider_is_billed_as_that_provider() {
    let world = world(|_, _| says("{}").after(used(json!({}))));
    let picks = Arc::new(Picks::default());
    world.ws().put_router(picks.clone());
    let router = json!({"provider": "botkins-router", "model": "router", "reasoningEffort": "balanced"});
    *picks.0.lock() = model("openrouter");
    let first = world.asked(router.clone()).await;
    assert_eq!((first.at("model").text("provider"), billing(&first)), (Some("openrouter"), "api"));
    *picks.0.lock() = model("codex");
    let second = world.asked(router).await;
    let mut served = model("codex");
    served.put("harness", "botkins");
    assert_eq!(second.at("model"), &served);
    assert_eq!(billing(&second), "plan");
    assert_eq!(run_cost(&typed(&second)), None);
}

fn imports(state: &State) -> Vec<Value> {
    runs_of(state).into_iter().filter(|run| run.text("upkeep") == Some("memory-import")).collect()
}

#[tokio::test]
async fn a_memory_imports_run_reaches_usage_billed_as_its_provider_and_survives_a_restart() {
    let credits = Arc::new(Mutex::new(json!({})));
    let told = credits.clone();
    let world = world(move |_, _| says("[]").after(used(told.lock().clone())));
    let served = [("codex", "plan"), ("claude", "plan"), ("openrouter", "api"), ("copilot", "credits")];
    for (provider, kind) in served {
        if provider == "copilot" {
            *credits.lock() = json!({"aiCredits": 2, "cost": 0.02});
        }
        world.settings("upkeepModel", model(provider));
        world.import(&CancellationToken::new()).await.expect("joined").expect("an answer");
        let run = imports(&world.ws().read()).pop().expect("a run");
        assert_eq!(run.text("status"), Some("Done"));
        assert!(run.text("id").is_some_and(|id| id.starts_with("import-") && id.len() == 43), "{run}");
        assert_eq!((run.text("title"), run.text("trigger")), (Some("Memory import extraction"), Some("upkeep")));
        assert_eq!(run.at("model").text("provider"), Some(provider));
        assert_eq!(billing(&run), kind, "{provider}");
        assert_eq!((run.at("usage").whole("input"), run.at("usage").whole("output")), (Some(1000), Some(100)));
        assert_eq!(api_cost(&run), 0.0012, "the API price stays visible");
        let charged = match kind {
            "api" => Some(0.0012),
            "credits" => Some(0.02),
            _ => None,
        };
        assert_eq!(run_cost(&typed(&run)), charged, "{provider}");
    }
    assert!((world.spent(Some("pip")) - 0.0048).abs() < 1e-9, "each run is counted once in the bot's day: {}", world.spent(Some("pip")));
    let World { dir, host, .. } = world;
    host.ws.store().stop().await.expect("saved");
    drop(host);
    let reopened = engine::open(dir.path(), &Scripted::new(|_, _| says("")));
    let state = reopened.ws.read();
    assert_eq!(imports(&state).len(), served.len(), "one run per import");
    let totals = totals(&state);
    assert_eq!((totals.whole("turns"), totals.whole("input"), totals.whole("output")), (Some(4), Some(4000), Some(400)), "{totals}");
    for (kind, turns) in [("plan", 2), ("api", 1), ("credits", 1)] {
        assert_eq!(totals.at("billing").at(kind).whole("turns"), Some(turns), "{totals}");
    }
}

#[tokio::test]
async fn an_import_that_fails_or_is_cancelled_after_using_tokens_is_recorded_once() {
    let world = world(|_, _| {
        let failure = RpcError::new("Fixture failure quoting the prompt");
        Play { error: Some(failure), ..says("").after(used(json!({}))) }
    });
    world.settings("upkeepModel", model("openrouter"));
    let failed = world.import(&CancellationToken::new()).await.expect("joined").expect_err("it fails");
    assert!(failed.message().contains("Fixture failure"), "{}", failed.message());
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    world.host.harness.plays(move |_, _| says("[]").after(used(json!({}))).when(&held));
    let cancel = CancellationToken::new();
    let stopped = world.import(&cancel);
    world.asking(2).await;
    cancel.cancel();
    stopped.await.expect("joined").expect_err("cancelled");
    let runs = imports(&world.ws().read());
    assert_eq!(runs.len(), 2);
    assert_eq!([runs[0].text("status"), runs[1].text("status")], [Some("Failed"), Some("Stopped")]);
    assert_eq!([runs[0].text("reason"), runs[1].text("reason")], [Some("provider_failed"), Some("cancelled")]);
    assert!(!runs[0].to_string().contains("quoting"), "a provider's words can hold the import, so they are not kept");
    for run in &runs {
        assert_eq!(run_cost(&typed(run)), Some(0.0012));
    }
    assert_eq!(totals(&world.ws().read()).whole("turns"), Some(2));
}

#[tokio::test]
async fn an_import_cancelled_before_its_prompt_is_sent_records_nothing() {
    let world = world(|_, _| says("[]"));
    world.settings("upkeepModel", model("codex"));
    let cancel = CancellationToken::new();
    cancel.cancel();
    let refused = world.import(&cancel).await.expect("joined").expect_err("cancelled");
    assert_eq!(refused.message(), "Import cancelled.");
    assert!(world.runs().is_empty());
    assert!(world.host.harness.called(call::SEND).is_empty());
}

#[tokio::test]
async fn an_import_cut_off_by_closing_botkins_is_saved_with_the_tokens_it_had_used() {
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let world = world(move |_, _| says("[]").after(used(json!({}))).when(&held));
    world.settings("upkeepModel", model("openrouter"));
    let parsing = world.import(&CancellationToken::new());
    world.asking(1).await;
    world.upkeep.close();
    gate.add_permits(1);
    parsing.await.expect("joined").expect("the late reply arrives");
    let runs = imports(&world.ws().read());
    assert_eq!(runs.len(), 1, "the late reply does not record it again");
    assert_eq!(runs[0].text("status"), Some("Stopped"));
    assert_eq!(api_cost(&runs[0]), 0.0012);
}

/// A pass whose model has used tokens and is still answering, and what lets it answer.
async fn pass_in_flight(fails: bool) -> (World, JoinHandle<bk_base::Result<Value>>, Arc<Semaphore>) {
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let world = world(move |_, _| {
        let error = fails.then(|| RpcError::new("Fixture failure"));
        Play { error, ..says("{}").after(used(json!({}))).when(&held) }
    });
    let pass = tokio::spawn(world.passes(model("openrouter")));
    world.asking(1).await;
    (world, pass, gate)
}

#[tokio::test]
async fn an_upkeep_pass_cut_off_by_closing_botkins_is_saved_once() {
    for fails in [false, true] {
        let (world, pass, gate) = pass_in_flight(fails).await;
        world.upkeep.close();
        gate.add_permits(1);
        pass.await.expect("joined").expect("an outcome");
        let runs = world.runs();
        assert_eq!(runs.len(), 1, "a late end does not record it again (fails: {fails})");
        let run = &runs[0];
        assert_eq!((run.text("status"), run.text("ending"), run.text("reason")), (Some("Stopped"), Some("stopped"), Some("cancelled")));
        assert_eq!((run.at("usage").whole("input"), run.at("usage").whole("output"), billing(run)), (Some(1000), Some(100), "api"));
        assert_eq!(api_cost(run), 0.0012);
        assert!((world.spent(None) - 0.0012).abs() < 1e-9, "its spend is counted once: {}", world.spent(None));
    }
}

#[tokio::test]
async fn tokens_reported_while_botkins_is_still_closing_are_kept_on_the_one_run() {
    let (world, pass, gate) = pass_in_flight(false).await;
    world.upkeep.close();
    assert_eq!(world.runs().len(), 1, "already saved, in case the wait is cut short");
    let session = world.host.harness.called(call::OPEN)[0].at("spec").text("sessionId").unwrap_or_default().to_owned();
    let late = json!({"sessionId": session, "type": "assistant.usage", "data": {"inputTokens": 500, "outputTokens": 50}});
    world.host.engine.heard(world.ws(), tell::EVENT, late).await;
    gate.add_permits(1);
    pass.await.expect("joined").expect("an outcome");
    let runs = world.runs();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].text("status"), Some("Stopped"));
    assert_eq!((runs[0].at("usage").whole("input"), runs[0].at("usage").whole("output")), (Some(1500), Some(150)));
    assert_eq!(api_cost(&runs[0]), 0.0018);
    assert!((world.spent(None) - 0.0018).abs() < 1e-9, "{}", world.spent(None));
}

/// A router that closes upkeep while the pass's model is being found.
struct Closes(Arc<Upkeep>);

impl Router for Closes {
    fn resolve(&self, _state: &State, _choice: &Value, _chat: Option<&Chat>) -> Option<Value> {
        // The workspace is held for reading here, so upkeep has nothing to save and takes no write.
        self.0.close();
        Some(model("openrouter"))
    }
}

#[tokio::test]
async fn an_upkeep_pass_closed_before_its_prompt_is_sent_gains_no_usage() {
    let world = world(|_, _| says("{}").after(used(json!({}))));
    world.ws().put_router(Arc::new(Closes(world.upkeep.clone())));
    let router = json!({"provider": "botkins-router", "model": "router"});
    world.passes(router).await.expect("an outcome");
    assert!(world.host.harness.called(call::SEND).is_empty());
    for run in world.runs() {
        assert_eq!((run.at("usage").whole("input"), run.at("usage").whole("output")), (Some(0), Some(0)), "{run}");
    }
    assert_eq!(world.spent(None), 0.0);
}

#[tokio::test]
async fn a_run_that_cant_be_saved_does_not_keep_botkins_from_closing() {
    let (world, pass, gate) = pass_in_flight(false).await;
    // A folder where the spend is written: it can't be.
    let state = world.dir.path().join("upkeep").join("state.json");
    let _ = std::fs::remove_file(&state);
    std::fs::create_dir_all(state.join("full")).expect("a folder");
    world.upkeep.close();
    gate.add_permits(1);
    pass.await.expect("joined").expect("an outcome");
}
