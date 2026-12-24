//! Keeps the price table fresh (`pricing/refresh.mjs`): once a day LiteLLM's price file is fetched
//! (with its ETag, so an unchanged file isn't sent again), slimmed like the shipped snapshot and
//! saved in the data folder. On any failure nothing changes: the last saved copy, else the shipped
//! snapshot, stays in use.

use std::{
    fs,
    future::Future,
    path::PathBuf,
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Json, Map, Value, js};
use regex::Regex;

use super::{
    atomic::write_atomic,
    pricer::{Pricer, Source, set_pricer},
    table::RateTable,
};

pub const LITELLM_URL: &str = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const DAY: i64 = 86_400_000;
/// How long a fetch may take before it gives up.
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// A token price field the engine reads: base, `_above_1hr`, `_above_<n>k_tokens`, `_priority`, `_ultrafast`.
static KEEP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)(_above_1hr)?(_above_[0-9]+k_tokens)?(_priority|_ultrafast)?$")
        .expect("a fixed pattern")
});

/// LiteLLM's document cut to chat models and the price fields the engine reads.
pub fn slim_prices(document: &Value) -> Value {
    let mut out = Map::new();
    for (name, entry) in crate::util::entries(document) {
        let Value::Object(entry) = entry else { continue };
        if name == "sample_spec" {
            continue;
        }
        if let Some(target) = entry.get("alias_of").and_then(Value::as_str) {
            let mut alias = Map::new();
            alias.insert("alias_of".into(), target.into());
            out.insert(name, Value::Object(alias));
            continue;
        }
        if !matches!(entry.text("mode"), Some("chat" | "responses")) {
            continue;
        }
        let mut slim = Map::new();
        for (key, value) in entry {
            if KEEP.is_match(key) && value.as_f64().is_some_and(f64::is_finite) {
                slim.insert(key.clone(), value.clone());
            }
        }
        if !slim.contains_key("input_cost_per_token") || !slim.contains_key("output_cost_per_token") {
            continue;
        }
        if let Some(fast) = entry.get("provider_specific_entry").and_then(|each| each.number("fast")).filter(|fast| *fast > 0.0) {
            slim.insert("fast".into(), bk_base::json::number(fast));
        }
        out.insert(name, Value::Object(slim));
    }
    Value::Object(out)
}

/// What the price file's server answered.
#[derive(Clone, Debug)]
pub struct PriceAnswer {
    pub status: u16,
    pub etag: Option<String>,
    /// The body as JSON, or why it isn't.
    pub body: Result<Value, String>,
}

/// A fetch of the price file. The caller gives the network.
pub trait PriceFetch {
    /// Gets `url`, with `If-None-Match: <etag>` when there is one, giving up after `timeout`.
    /// An error is the sentence that goes to the log.
    fn fetch(&self, url: &str, if_none_match: Option<&str>, timeout: Duration) -> impl Future<Output = Result<PriceAnswer, String>> + Send;
}

/// The prices kept in the data folder (`<dir>/pricing/`): `prices.json` (slim) and `meta.json`
/// (`{ etag, fetchedAt }`).
#[derive(Clone)]
pub struct PriceRefresh {
    dir: PathBuf,
    table: Option<Arc<RateTable>>,
    meta: Map,
    overrides: Value,
}

impl PriceRefresh {
    /// Opens what is saved in `dir`. Nothing saved, or a copy that can't be read, leaves the shipped prices.
    pub fn open(dir: &std::path::Path) -> Self {
        let dir = dir.join("pricing");
        let mut me = Self { dir, table: None, meta: Map::new(), overrides: Value::Null };
        let read = |name: &str| fs::read_to_string(me.dir.join(name)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let Some(meta) = read("meta.json") else { return me };
        me.meta = meta.as_object().cloned().unwrap_or_default();
        if let Some(prices) = read("prices.json") {
            let table = RateTable::parse(&prices);
            me.table = (!table.is_empty()).then(|| Arc::new(table));
        }
        me
    }

    /// Where the prices in use came from.
    pub fn source(&self) -> Source {
        if self.table.is_some() { Source { kind: "litellm", fetched_at: self.meta.whole("fetchedAt") } } else { Source::shipped() }
    }

    /// A pricer of the freshest table, with the person's overrides (`settings.pricing.overrides`).
    pub fn pricer(&self, overrides: &Value) -> Pricer {
        Pricer::new(self.table.clone().unwrap_or_else(|| RateTable::shipped().clone()), overrides, Some(self.source()))
    }

    /// Puts the freshest table in use for everybody.
    pub fn apply(&mut self, overrides: &Value) {
        self.overrides = overrides.clone();
        set_pricer(Arc::new(self.pricer(overrides)));
    }

    /// Fetches the price file when the saved one is a day old. Gives whether the table changed.
    /// `log` hears why a refresh didn't work.
    pub async fn refresh(&mut self, fetcher: &impl PriceFetch, now: i64, force: bool, log: &(dyn Fn(&str) + Sync)) -> bool {
        if self.refresh_saved(fetcher, now, force, log).await {
            self.apply(&self.overrides.clone());
            true
        } else {
            false
        }
    }

    /// Refreshes a private copy. A workspace can apply the latest overrides when it
    /// publishes the result, even if those overrides changed during the request.
    pub async fn refresh_saved(&mut self, fetcher: &impl PriceFetch, now: i64, force: bool, log: &(dyn Fn(&str) + Sync)) -> bool {
        if !force && self.meta.whole("fetchedAt").is_some_and(|at| at != 0 && now - at < DAY) {
            return false;
        }
        match self.fetch_and_keep(fetcher, now).await {
            Ok(changed) => changed,
            Err(why) => {
                log(&format!("pricing: couldn't refresh prices ({why}); keeping the ones in use"));
                false
            }
        }
    }

    async fn fetch_and_keep(&mut self, fetcher: &impl PriceFetch, now: i64) -> Result<bool, String> {
        let etag = self.meta.text("etag").filter(|etag| !etag.is_empty() && self.table.is_some());
        let answer = fetcher.fetch(LITELLM_URL, etag, FETCH_TIMEOUT).await?;
        if answer.status == 304 {
            let mut meta = self.meta.clone();
            meta.insert("fetchedAt".into(), now.into());
            self.save(None, meta).map_err(|error| error.to_string())?;
            return Ok(false);
        }
        if !(200..300).contains(&answer.status) {
            return Err(format!("HTTP {}", answer.status));
        }
        let slim = slim_prices(&answer.body?);
        let table = RateTable::parse(&slim);
        // A file that lost most of its models is a broken download, not new prices.
        if (table.len() as f64) < RateTable::shipped().len() as f64 / 2.0 {
            return Err(format!("only {} models", table.len()));
        }
        let mut meta = Map::new();
        if let Some(etag) = answer.etag {
            meta.insert("etag".into(), etag.into());
        }
        meta.insert("fetchedAt".into(), now.into());
        self.save(Some(&slim), meta).map_err(|error| error.to_string())?;
        self.table = Some(Arc::new(table));
        Ok(true)
    }

    fn save(&mut self, slim: Option<&Value>, meta: Map) -> std::io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        if let Some(slim) = slim {
            write_atomic(&self.dir.join("prices.json"), js::stringify(slim).as_bytes())?;
        }
        write_atomic(&self.dir.join("meta.json"), js::stringify(&Value::Object(meta.clone())).as_bytes())?;
        self.meta = meta;
        Ok(())
    }
}
