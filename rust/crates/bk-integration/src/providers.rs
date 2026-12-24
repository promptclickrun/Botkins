//! Read one live provider for a workspace request. Never keep a connection or a key after use.
use std::{
    path::PathBuf,
    sync::{Arc, Weak},
};

use bk_base::{Json, JsonMut, Map, Result, Value, json, refuse};
use bk_core::Workspace;
use bk_gateway::keyed::{KEYED_IDS, KeyedConnection};
use bk_plans::Plans;
use bk_team::isolation::Connection;

use crate::isolation::Isolated;

#[derive(Clone)]
pub struct Keyed {
    ws: Weak<Workspace>,
    plans: Weak<Plans>,
}

impl Keyed {
    pub fn new(ws: &Arc<Workspace>, plans: &Arc<Plans>) -> Self {
        Self { ws: Arc::downgrade(ws), plans: Arc::downgrade(plans) }
    }

    fn plans(&self) -> Option<Arc<Plans>> {
        if self.ws.upgrade()?.is_closing() {
            return None;
        }
        self.plans.upgrade()
    }

    fn enabled(&self, id: &str) -> bool {
        KEYED_IDS.contains(&id)
            && self.plans().is_some_and(|plans| {
                let providers = plans.providers();
                providers.require(id).is_ok_and(|provider| providers.is_enabled(provider.as_ref()))
            })
    }

    /// Called outside the workspace state guard. The provider switch reads that state.
    pub fn decision(&self, id: &str) -> Option<Value> {
        self.decision_in(id, None)
    }

    pub(crate) fn decision_in(&self, id: &str, settings: Option<&Value>) -> Option<Value> {
        let KeyedConnection { base_url, query, headers, secrets } = self.plans()?.keyed_connection_in(id, settings)?;
        // What this call costs is read from where it goes: a server here or on the private network is local.
        crate::computer_models::local_billing(id, &base_url);
        let fields = |pairs: Vec<(String, String)>| Value::Object(pairs.into_iter().map(|(k, v)| (k, Value::String(v))).collect());
        let mut out = Map::new();
        out.insert("baseUrl".into(), Value::String(base_url));
        out.insert("headers".into(), fields(headers));
        out.insert("secrets".into(), Value::Array(secrets.into_iter().map(Value::String).collect()));
        if !query.is_empty() {
            out.insert("query".into(), fields(query));
        }
        Some(Value::Object(out))
    }

    pub fn decisions(&self) -> impl Fn(&str) -> Option<Value> + Send + Sync + 'static {
        let source = self.clone();
        move |id| source.decision(id)
    }

    fn isolated_connection(&self, id: &str) -> Option<Connection> {
        let KeyedConnection { base_url, query, headers, .. } = self.plans()?.keyed_connection(id)?;
        Some(Connection { base_url, query, headers })
    }

    pub fn isolation(&self, program: impl Into<PathBuf>) -> Result<Isolated> {
        let (switches, source) = (self.clone(), self.clone());
        Isolated::new(program, move |id| switches.enabled(id), move |id| source.isolated_connection(id))
    }
}

impl bk_engine::Switches for Keyed {
    fn switched_off(&self, provider: &str) -> Option<String> {
        let plans = self.plans()?;
        let providers = plans.providers();
        let owner = providers.get(provider);
        (!providers.is_enabled(owner.as_ref())).then(|| owner.name().to_owned())
    }

    fn unknown(&self, provider: &str) -> bool {
        self.plans().is_some_and(|plans| plans.providers().require(provider).is_err())
    }
}

/// Model selection and failover consult the same holds and health counters as normal turns.
pub struct Routing {
    keyed: Keyed,
    engine: Weak<bk_engine::TurnEngine>,
}

impl Routing {
    pub fn new(keyed: Keyed, engine: &Arc<bk_engine::TurnEngine>) -> Self {
        Self { keyed, engine: Arc::downgrade(engine) }
    }
}

fn choice(provider: &str, model: &str) -> Value {
    json!({"provider":provider, "model":model})
}

impl bk_router::pick::Seams for Routing {
    fn provider(&self, id: &str) -> Option<Value> {
        let plans = self.keyed.plans()?;
        let provider = plans.providers().require(id).ok()?;
        Some(json!({"id":provider.id(), "name":provider.name()}))
    }

    fn default_provider(&self) -> Option<String> {
        Some(self.keyed.plans()?.providers().list().first()?.id().to_owned())
    }

    fn is_enabled(&self, provider: &Value, settings: Option<&Value>) -> bool {
        let (Some(plans), Some(id)) = (self.keyed.plans(), provider.text("id")) else { return false };
        let providers = plans.providers();
        match settings {
            Some(settings) => providers.is_enabled_in(settings, id),
            None => providers.require(id).is_ok_and(|p| providers.is_enabled(p.as_ref())),
        }
    }

    fn decision_connection(&self, id: &str, settings: Option<&Value>) -> Option<Value> {
        self.keyed.decision_in(id, settings)
    }

    fn held(&self, provider: &str, model: &str) -> Option<Value> {
        self.engine.upgrade()?.held(&choice(provider, model))
    }

    fn record(&self, provider: &str, model: &str, ok: bool) {
        if let Some(engine) = self.engine.upgrade() {
            engine.note_health(&choice(provider, model), ok);
        }
    }

    fn unhealthy(&self, provider: &str, model: &str) -> bool {
        self.engine.upgrade().is_some_and(|engine| engine.is_unhealthy(&choice(provider, model)))
    }

    fn failure_rate(&self, provider: &str, model: &str) -> f64 {
        self.engine.upgrade().map_or(0.0, |engine| engine.failure_rate(&choice(provider, model)))
    }
}

/// A replacement of a provider's CLI must wait for the chats using it. A router can
/// move its next step to a different plan, so a routed turn holds every provider.
impl bk_plans::Uses for Routing {
    fn busy(&self, ws: &Arc<Workspace>, provider: &str) -> bool {
        let state = ws.read();
        let matches = |id: &str| id == provider || id == "botkins-router" || id.starts_with("botkins-router/");
        ws.active.all().iter().any(|turn| {
            let Some(run) = state.run(&turn.run_id).filter(|run| run.is_working()) else { return false };
            if run.extra.text("provider").is_some_and(matches) {
                return true;
            }
            let model = run.model.as_ref().or_else(|| state.chat(&turn.chat_id)?.model.as_ref()).or_else(|| state.settings().at("model").as_object());
            model
                .is_some_and(|model| model.text("provider").map_or_else(|| self.keyed.plans().is_some_and(|p| p.providers().get("").id() == provider), matches))
        })
    }
}

impl Keyed {
    /// Whether a decision model's provider is on and set up (`checkDecisionModel` in workspace.mjs).
    pub fn decision_ready(&self, id: &str) -> bool {
        self.enabled(id) && self.decision(id).is_some()
    }
}

/// `setModel` as the JavaScript host answers it where the engine's own is not enough: the Decision model
/// (a classifier of a keyed provider, never a chat model) and a computer-use or avatar model asked for
/// with no value at all. Everything else is the engine's.
pub fn set_model(registry: &mut bk_core::Registry, engine: &Arc<bk_engine::TurnEngine>, keyed: Keyed, computer: Weak<bk_computer::feature::ComputerFeature>) {
    let engine = engine.clone();
    registry.call("setModel", move |call| {
        let (engine, keyed, computer) = (engine.clone(), keyed.clone(), computer.clone());
        async move {
            let scope = call.args.text(0).unwrap_or_default().to_owned();
            if scope == "decision" {
                if call.args.0.len() > 3 {
                    refuse!("Unknown fast mode or scope");
                }
                let value = call.args.at(2);
                let choice = bk_models::decisions::decision_model_field(value)?;
                if let Some(choice) = &choice
                    && !keyed.decision_ready(choice.text("provider").unwrap_or_default())
                {
                    refuse!("Switch on and set up {} in Settings › Model providers first.", choice.text("provider").unwrap_or_default());
                }
                let (before, live) = {
                    let state = call.ws.read();
                    (state.settings().at("decisionModel").clone(), state.settings().yes("realtimeComputerUse"))
                };
                {
                    let mut state = call.ws.write();
                    let settings = state.settings_mut();
                    match &choice {
                        Some(choice) => settings.put("decisionModel", choice.clone()),
                        None => {
                            settings.drop_field("decisionModel");
                            if live {
                                settings.put("realtimeComputerUse", false);
                            }
                        }
                    }
                }
                let after = choice.unwrap_or(Value::Null);
                let moved = before.text("provider") != after.text("provider") || before.text("model") != after.text("model") || (live && after.is_null());
                if moved && let Some(computer) = computer.upgrade() {
                    computer.computer().cancel_sessions();
                }
                return Ok(Value::Null);
            }
            for (name, what) in
                [("computerUse", "a computer-use model or clear it with null."), ("avatar", "an avatar model or clear it with null for Automatic.")]
            {
                if scope == name && call.args.0.len() < 3 {
                    refuse!("Choose {what}");
                }
            }
            let chosen = || call.ws.read().settings().at("computerUseModel").clone();
            let before = (scope == "computerUse").then(chosen);
            engine.set_model(&call.ws, &scope, call.args.at(1), call.args.at(2), call.args.0.get(3)).await?;
            // Another computer-use model ends the task, and what it saw.
            if let Some(before) = before
                && ["provider", "model", "source", "reasoningEffort"].iter().any(|key| before.text(key) != chosen().text(key))
                && let Some(computer) = computer.upgrade()
            {
                computer.settings_changed();
            }
            Ok(Value::Null)
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    use bk_core::{Headless, Opening, Registry, Vault};
    use bk_models::decisions::decision_endpoint;
    use bk_plans::signin::key_vault_id;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Synthetic(Mutex<Option<String>>);
    impl Vault for Synthetic {
        fn is_locked(&self) -> bool {
            false
        }
        fn get(&self, id: &str) -> Option<String> {
            (id == key_vault_id("foundry")).then(|| self.0.lock().unwrap().clone()).flatten()
        }
    }

    #[tokio::test]
    async fn changes_to_one_plan_reach_both_consumers_without_reopening_the_workspace() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: Default::default(),
        })?;
        let vault = Arc::new(Synthetic::default());
        ws.put_vault(vault.clone());
        let mut config = bk_plans::Config::new(dir.path().into(), "test");
        config.machine.home = dir.path().to_string_lossy().into_owned();
        config.machine.env.clear();
        config.only = KEYED_IDS.map(String::from).to_vec();
        config.update_auto_check = false;
        let mut registry = Registry::default();
        let plans = bk_plans::install_with(&ws, &mut registry, config)?;
        ws.set_registry(registry);
        let keyed = Keyed::new(&ws, &plans);
        let decide = keyed.decisions();
        assert!(decide("unknown").is_none());
        assert!(decide("foundry").is_none());
        let configure = |id: &str, raw: Value| plans.providers().require(id)?.configure(&raw).expect("a key provider");
        configure("foundry", json!({"endpoint":"https://a.openai.azure.com","apiVersion":"2025-01-01","models":[{"id":"test"}]}))?;
        let switch = |id: &str, on: bool| {
            ws.write().settings_mut()["providers"][id] = json!({"enabled":on});
        };
        switch("foundry", true);
        assert!(decide("foundry").is_none());
        *vault.0.lock().unwrap() = Some("synthetic-one".into());
        let endpoint = decision_endpoint("foundry", &decide("foundry").unwrap())?.unwrap();
        assert_eq!(endpoint.url, "https://a.openai.azure.com/providers/microsoft/v1/systemone?api-version=2025-01-01");
        assert_eq!(endpoint.headers, Some(json!({"api-key":"synthetic-one"})));
        {
            use bk_router::pick::Seams;
            let routing = Routing { keyed: keyed.clone(), engine: Weak::new() };
            let state = ws.read();
            let provider = routing.provider("foundry").unwrap();
            assert!(routing.is_enabled(&provider, Some(state.settings())));
            assert_eq!(routing.decision_connection("foundry", Some(state.settings())).unwrap()["headers"]["api-key"], "synthetic-one");
        }
        assert_eq!(endpoint.secrets, Some(json!(["synthetic-one"])));
        *vault.0.lock().unwrap() = Some("synthetic-two".into());
        configure("foundry", json!({"endpoint":"https://b.openai.azure.com","models":[{"id":"test"}]}))?;
        let conn = keyed.isolated_connection("foundry").unwrap();
        assert_eq!(conn.base_url, "https://b.openai.azure.com/openai/v1");
        assert!(conn.query.is_empty());
        assert_eq!(conn.headers, [("api-key".into(), "synthetic-two".into())]);
        assert_eq!(decide("foundry").unwrap()["headers"]["api-key"], "synthetic-two");
        switch("foundry", false);
        assert!(!keyed.enabled("foundry"));
        assert!(keyed.isolated_connection("foundry").is_none() && decide("foundry").is_none());
        switch("foundry", true);
        *vault.0.lock().unwrap() = None;
        assert!(keyed.isolated_connection("foundry").is_none());
        configure("openai-api", json!({"baseUrl":"http://127.0.0.1:8080/v1","api":"completions"}))?;
        switch("openai-api", true);
        assert_eq!(decide("openai-api").unwrap()["headers"], json!({}));
        ws.closing().cancel();
        assert!(decide("openai-api").is_none());
        Ok(())
    }
}
