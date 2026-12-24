//! OpenRouter, Azure Foundry and an OpenAI endpoint: model providers that answer on a key.
//! Follows `desktop/desktop/providers/keyed/index.mjs`.
//!
//! None of them has a program of its own. A chat on one of their models runs in a harness, which
//! sends its requests to the local gateway, and the gateway adds the real key from the vault and
//! forwards them. So the key never reaches a harness, a log or the page: this file reads it from
//! the vault only to say whether there is one and to ask a server for its model list. What is not
//! secret (an endpoint, the models a person deployed) is kept in `<data>/keyed/<id>.json`, checked
//! by the gateway's `keyed::normalise_config`.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use bk_core::BoxFuture;
use bk_gateway::{
    HttpClient,
    keyed::{KEYED, KeyedModel, KeyedModels, KeyedSpec, OPENROUTER_BASE, needs},
};
use bk_models::model_details;
use parking_lot::Mutex;
use regex::Regex;

use crate::{
    around::Around,
    net::get_json,
    provider::{Provider, ready},
    signin::key_vault_id,
};

const LIST_WAIT: Duration = Duration::from_secs(7);
/// OpenRouter's list is large and changes slowly.
const OPENROUTER_FRESH: i64 = 10 * 60_000;
const MAX_LISTED: usize = 500;
/// What OpenRouter takes as `reasoning.effort`.
const EFFORTS: [&str; 3] = ["low", "medium", "high"];

fn decision_id() -> Regex {
    Regex::new(r"(?i)decision|systemone|system-one|(^|[/_-])jev([._-]|$)").expect("a fixed pattern")
}

/// An entry whose only output is decisions.
fn decision_only(item: &Value) -> bool {
    let out =
        if item.at("architecture").at("output_modalities").is_null() { item.at("output_modalities") } else { item.at("architecture").at("output_modalities") };
    out.as_array().is_some_and(|out| !out.is_empty() && out.iter().all(|modality| modality.as_str() == Some("decisions")))
}

/// A list with the time it was read.
type Remembered = Arc<Mutex<Option<(i64, Vec<Value>)>>>;

/// A key provider.
pub struct Keyed {
    spec: &'static KeyedSpec,
    source: Arc<KeyedModels>,
    around: Arc<dyn Around>,
    http: Arc<dyn HttpClient>,
    listed: Remembered,
    decisions: Remembered,
}

impl Keyed {
    /// The provider with this id, or none when it isn't one of the three.
    pub fn new(id: &str, source: Arc<KeyedModels>, around: Arc<dyn Around>, http: Arc<dyn HttpClient>) -> Option<Self> {
        let spec = KEYED.iter().find(|spec| spec.id == id)?;
        Some(Self { spec, source, around, http, listed: Arc::new(Mutex::new(None)), decisions: Arc::new(Mutex::new(None)) })
    }

    fn key(&self) -> Option<String> {
        self.around.vault_get(&key_vault_id(self.spec.id)).filter(|key| !key.is_empty())
    }

    fn has_key(&self) -> bool {
        self.around.vault_get(&key_vault_id(self.spec.id)).is_some()
    }

    /// The settings kept, as the gateway's `normalise_config` makes them.
    pub fn config(&self) -> Value {
        self.source.settings.config(self.spec.id)
    }

    /// The status, by what is kept: asks nothing.
    fn snapshot(&self) -> Value {
        let config = self.config();
        let has_key = self.has_key();
        let missing = needs(self.spec.id, &config, has_key);
        let mut out = Map::new();
        out.put("installed", true);
        out.put("connected", missing.is_none());
        out.put("signIn", "key");
        out.put("signOut", has_key);
        if has_key {
            out.put("plan", "API key");
        }
        if let Some(missing) = missing {
            out.put("message", missing);
        }
        let mut keyed = Map::new();
        keyed.put("fields", self.spec.fields.iter().map(|field| Value::from(*field)).collect::<Vec<_>>());
        if self.spec.id != "openrouter" {
            keyed.put("realtime", true);
        }
        keyed.put("hasKey", has_key);
        keyed.put("keyOptional", self.spec.key_optional);
        keyed.put("config", config);
        keyed.put("needs", missing.map_or(Value::Null, Value::from));
        if let Some(url) = self.spec.key_url {
            keyed.put("keyUrl", url);
        }
        out.put("keyed", Value::Object(keyed));
        Value::Object(out)
    }

    fn picker_entry(&self, model: &KeyedModel) -> Value {
        let mut raw = Map::new();
        raw.put("tools", true);
        if let Some(vision) = model.vision {
            raw.put("vision", vision);
        }
        if let Some(window) = model.context_window {
            raw.put("contextWindow", window);
        }
        if let Some(most) = model.max_output {
            raw.put("maxOutput", most);
        }
        let mut out = Map::new();
        out.put("id", model.id.as_str());
        out.put("name", model.name.as_str());
        out.put("provider", self.spec.id);
        out.put("api", model.api.as_str());
        out.put("efforts", model.efforts.iter().map(|effort| Value::from(effort.as_str())).collect::<Vec<_>>());
        out.extend(model_details(&Value::Object(raw)));
        out.put("available", true);
        Value::Object(out)
    }

    /// OpenRouter's public list, keeping the models that can call tools (a bot's work is tool calls).
    async fn openrouter_models(&self) -> Result<Vec<Value>> {
        let held = self.listed.lock().clone();
        if let Some((at, models)) = &held
            && now_ms() - at < OPENROUTER_FRESH
        {
            return Ok(models.clone());
        }
        let body = match get_json(self.http.as_ref(), &format!("{OPENROUTER_BASE}/models"), Vec::new(), "OpenRouter", LIST_WAIT).await {
            Ok(body) => body,
            // An earlier list is better than none.
            Err(error) => return held.map(|(_, models)| models).ok_or(error),
        };
        let models: Vec<Value> = body
            .list("data")
            .iter()
            .filter(|model| {
                model.filled("id").is_some()
                    && model.at("supported_parameters").as_array().is_some_and(|params| params.iter().any(|param| param.as_str() == Some("tools")))
                    && !decision_only(model)
            })
            .map(|model| {
                let id = model.text("id").unwrap_or_default();
                let reasoning = model.list("supported_parameters").iter().any(|param| param.as_str() == Some("reasoning"));
                let input = model.at("architecture").at("input_modalities");
                let mut raw = Map::new();
                raw.put("description", model.at("description").clone());
                if let Some(input) = input.as_array() {
                    raw.put("vision", input.iter().any(|each| each.as_str() == Some("image")));
                }
                raw.put("tools", true);
                raw.put("contextWindow", model.at("context_length").clone());
                raw.put("maxOutput", model.at("top_provider").at("max_completion_tokens").clone());
                if let Some((vendor, _)) = id.split_once('/') {
                    raw.put("vendor", vendor);
                }
                let mut out = Map::new();
                out.put("id", id);
                out.put("name", model.text("name").map(js::trim).filter(|name| !name.is_empty()).unwrap_or(id));
                out.put("provider", self.spec.id);
                out.put("api", "completions");
                out.put("efforts", if reasoning { EFFORTS.iter().map(|effort| Value::from(*effort)).collect::<Vec<_>>() } else { Vec::new() });
                out.extend(model_details(&Value::Object(raw)));
                out.put("available", true);
                Value::Object(out)
            })
            .collect();
        *self.listed.lock() = Some((now_ms(), models.clone()));
        Ok(models)
    }

    /// The decision models ("decision-routing-v1") this provider offers: `[{ id, name, price? }]`.
    /// OpenRouter lists them by `output_modalities=decisions`; they can't call tools, so its chat
    /// list never has them. Foundry and an OpenAI endpoint have no such filter: their configured
    /// models whose id names a decision or System One model are offered.
    pub async fn decision_models(&self) -> Result<Vec<Value>> {
        if self.spec.id == "openrouter" {
            let held = self.decisions.lock().clone();
            if let Some((at, models)) = &held
                && now_ms() - at < OPENROUTER_FRESH
            {
                return Ok(models.clone());
            }
            let body = match get_json(self.http.as_ref(), &format!("{OPENROUTER_BASE}/models?output_modalities=decisions"), Vec::new(), "OpenRouter", LIST_WAIT)
                .await
            {
                Ok(body) => body,
                Err(error) => return held.map(|(_, models)| models).ok_or(error),
            };
            let mut models: Vec<Value> = body
                .list("data")
                .iter()
                .filter(|model| {
                    model.filled("id").is_some()
                        && model
                            .at("architecture")
                            .at("output_modalities")
                            .as_array()
                            .is_some_and(|out| out.iter().any(|each| each.as_str() == Some("decisions")))
                })
                .take(MAX_LISTED)
                .map(|model| {
                    let id = model.text("id").unwrap_or_default();
                    let mut out = Map::new();
                    out.put("id", id);
                    out.put("name", model.text("name").map(js::trim).filter(|name| !name.is_empty()).unwrap_or(id));
                    let price = js::to_number(model.at("pricing").at("prompt"));
                    if price.is_finite() {
                        out.put("price", bk_base::json::number(price * 1e6));
                    }
                    Value::Object(out)
                })
                .collect();
            models.sort_by_key(|model| model.text("name").unwrap_or("").to_lowercase());
            *self.decisions.lock() = Some((now_ms(), models.clone()));
            return Ok(models);
        }
        let named = decision_id();
        Ok(self
            .config()
            .list("models")
            .iter()
            .filter(|model| {
                model.text("api") == Some("decisions") || named.is_match(model.text("id").unwrap_or("")) || named.is_match(model.text("name").unwrap_or(""))
            })
            .map(|model| json!({ "id": model.at("id"), "name": if model.at("name").is_null() { model.at("id") } else { model.at("name") } }))
            .collect())
    }

    fn forget(&self) {
        *self.listed.lock() = None;
        *self.decisions.lock() = None;
        self.source.refresh();
    }
}

impl Provider for Keyed {
    fn id(&self) -> &str {
        self.spec.id
    }

    fn name(&self) -> String {
        self.config().filled("name").unwrap_or(self.spec.name).to_owned()
    }

    fn description(&self) -> String {
        self.spec.description.to_owned()
    }

    /// Off until the person adds a key (or settings) for it.
    fn default_enabled(&self) -> bool {
        false
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        ready(Ok(self.snapshot()))
    }

    /// While switched off the provider still shows its settings, so they can be filled in before it is turned on.
    fn dormant(&self) -> Option<Value> {
        let mut status = self.snapshot();
        status.drop_field("connected");
        Some(status)
    }

    fn sign_out(&self) -> BoxFuture<Result<()>> {
        // The key itself is removed by the sign-in code; the settings stay.
        *self.listed.lock() = None;
        ready(Ok(()))
    }

    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        self.forget();
        ready(Ok(()))
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let me = self.spec.id;
        let source = self.source.clone();
        let http = self.http.clone();
        let key = self.key();
        let this = Keyed {
            spec: self.spec,
            source: self.source.clone(),
            around: self.around.clone(),
            http: self.http.clone(),
            listed: self.listed.clone(),
            decisions: self.decisions.clone(),
        };
        Box::pin(async move {
            if me == "openrouter" {
                return this.openrouter_models().await;
            }
            let models = source.models(me, http.as_ref(), key.as_deref()).await?;
            Ok(models.iter().map(|model| this.picker_entry(model)).collect())
        })
    }

    fn configure(&self, config: &Value) -> Option<Result<Value>> {
        let result = self.source.settings.configure(self.spec.id, config).map_err(|error| Error::new(error.message().to_owned()));
        if result.is_ok() {
            self.forget();
        }
        Some(result)
    }
}
