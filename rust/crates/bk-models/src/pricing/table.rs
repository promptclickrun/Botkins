//! Rates and the table of them (`pricing/index.mjs`: `readTokenRates` to `parseRateTable`).
//!
//! The rate logic follows T3 Code's usage pricing (MIT) and prices come from LiteLLM's price file
//! (MIT), shipped slim in `desktop/desktop/pricing/prices.json`.

use std::sync::{Arc, LazyLock, OnceLock};

use bk_base::{Json, Value};
use indexmap::IndexMap;
use regex::Regex;

use crate::util::{entries, finite, normal};

pub(crate) const PER_MILLION: f64 = 1_000_000.0;

/// What a million-fold smaller unit of each kind of token costs, in USD.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TokenRates {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    /// Cache writes kept for an hour.
    pub cache_write_1h: f64,
}

impl TokenRates {
    fn scaled(&self, multiple: f64) -> Self {
        Self {
            input: self.input * multiple,
            output: self.output * multiple,
            cache_read: self.cache_read * multiple,
            cache_write: self.cache_write * multiple,
            cache_write_1h: self.cache_write_1h * multiple,
        }
    }
}

/// The speed a request ran at, when it wasn't the standard one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Speed {
    Fast,
    Ultrafast,
}

impl Speed {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Ultrafast => "ultrafast",
        }
    }
}

/// The rates of one model or one context tier: standard, and at each faster speed when listed.
#[derive(Clone, Debug, PartialEq)]
pub struct Speeds {
    pub standard: TokenRates,
    pub fast: Option<TokenRates>,
    pub ultrafast: Option<TokenRates>,
}

impl Speeds {
    pub(crate) fn at(&self, speed: Speed) -> Option<&TokenRates> {
        match speed {
            Speed::Fast => self.fast.as_ref(),
            Speed::Ultrafast => self.ultrafast.as_ref(),
        }
    }
}

/// A request whose prompt is longer than `threshold` tokens bills every token at this tier.
#[derive(Clone, Debug, PartialEq)]
pub struct Tier {
    pub threshold: f64,
    pub speeds: Speeds,
}

/// One model's rates.
#[derive(Clone, Debug, PartialEq)]
pub struct Rate {
    pub speeds: Speeds,
    /// The highest threshold first.
    pub tiers: Vec<Tier>,
}

/// Missing cache rates fall back by the base rates' ratio to input, else to input itself; a missing
/// 1-hour write rate falls back to the 5-minute one.
fn read_token_rates(entry: &Value, suffix: &str, standard: Option<&TokenRates>, output_fallback: Option<f64>) -> Option<TokenRates> {
    let input = finite(entry.at(&format!("input_cost_per_token{suffix}")))?;
    let output = finite(entry.at(&format!("output_cost_per_token{suffix}"))).or(output_fallback)?;
    let cache_rate = |name: &str, base: fn(&TokenRates) -> f64, fallback: f64| {
        finite(entry.at(&format!("{name}{suffix}"))).unwrap_or_else(|| match standard {
            Some(standard) if standard.input > 0.0 => (base(standard) / standard.input) * input,
            _ => fallback,
        })
    };
    let cache_write = cache_rate("cache_creation_input_token_cost", |rates| rates.cache_write, input);
    // LiteLLM puts `_above_1hr` before the tier and speed suffixes.
    Some(TokenRates {
        input,
        output,
        cache_read: cache_rate("cache_read_input_token_cost", |rates| rates.cache_read, input),
        cache_write,
        cache_write_1h: cache_rate("cache_creation_input_token_cost_above_1hr", |rates| rates.cache_write_1h, cache_write),
    })
}

fn fast_multiplier(entry: &Value) -> Option<f64> {
    let own = entry.at("fast");
    let held = if own.is_null() { entry.at("provider_specific_entry").at("fast") } else { own };
    finite(held).filter(|fast| *fast > 0.0)
}

fn read_speed_rates(entry: &Value, standard: TokenRates, suffix: &str) -> Speeds {
    let fast = match fast_multiplier(entry) {
        Some(multiple) => Some(standard.scaled(multiple)),
        None => read_token_rates(entry, &format!("{suffix}_priority"), Some(&standard), None),
    };
    let ultrafast = read_token_rates(entry, &format!("{suffix}_ultrafast"), Some(&standard), None);
    Speeds { standard, fast, ultrafast }
}

static TIER_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^input_cost_per_token_above_([0-9]{1,7})k_tokens(?:_priority|_ultrafast)?$").expect("a fixed pattern"));

/// A tier's missing fields fall back to the base rates, so a priority-only tier still prices standard requests at base.
fn read_context_tiers(entry: &Value, base: &TokenRates) -> Vec<Tier> {
    let mut thresholds: Vec<&str> = Vec::new();
    if let Value::Object(fields) = entry {
        for key in fields.keys() {
            if let Some(found) = TIER_KEY.captures(key).and_then(|captures| captures.get(1))
                && !thresholds.contains(&found.as_str())
            {
                thresholds.push(found.as_str());
            }
        }
    }
    let mut tiers: Vec<Tier> = thresholds
        .into_iter()
        .map(|threshold| {
            let suffix = format!("_above_{threshold}k_tokens");
            let standard = read_token_rates(entry, &suffix, Some(base), Some(base.output)).unwrap_or(*base);
            Tier { threshold: threshold.parse::<f64>().unwrap_or(0.0) * 1000.0, speeds: read_speed_rates(entry, standard, &suffix) }
        })
        .collect();
    tiers.sort_by(|a, b| b.threshold.total_cmp(&a.threshold));
    tiers
}

/// One model's rates from a LiteLLM entry, or nothing when it lacks an input or output price.
pub fn rate_of(entry: &Value) -> Option<Rate> {
    if !matches!(entry, Value::Object(_) | Value::Array(_)) {
        return None;
    }
    let standard = read_token_rates(entry, "", None, None)?;
    Some(Rate { speeds: read_speed_rates(entry, standard, ""), tiers: read_context_tiers(entry, &standard) })
}

/// LiteLLM prefixes for the model makers' own APIs: their price wins for a bare name.
const FIRST_PARTY: [&str; 7] = ["anthropic", "deepseek", "gemini", "meta", "mistral", "openai", "xai"];

fn bare(key: &str) -> &str {
    key.rsplit('/').next().unwrap_or(key)
}

/// Only Bedrock's base id gives a bare name; its regional ids carry markups.
fn bedrock_base(key: &str) -> &str {
    key.strip_prefix("anthropic.").unwrap_or(key)
}

/// Two resellers' rates agree only when their base, speeds and tiers all do; else the bare name stays unpriced.
fn same_rate(a: &Rate, b: &Rate) -> bool {
    a.speeds == b.speeds
        && a.tiers.len() == b.tiers.len()
        && a.tiers.iter().zip(&b.tiers).all(|(x, y)| x.threshold == y.threshold && x.speeds.standard == y.speeds.standard)
}

/// The rates of every model: lowercase name to rate.
#[derive(Clone, Debug, Default)]
pub struct RateTable {
    rates: IndexMap<String, Arc<Rate>>,
    /// Which id each alias stands for ("claude-opus-latest" to "claude-opus-5-5").
    aliases: IndexMap<String, String>,
}

impl RateTable {
    /// How many names the table prices.
    pub fn len(&self) -> usize {
        self.rates.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rates.is_empty()
    }

    pub fn has(&self, name: &str) -> bool {
        self.rates.contains_key(name)
    }

    pub fn get(&self, name: &str) -> Option<&Arc<Rate>> {
        self.rates.get(name)
    }

    /// The id an alias stands for, as the document said.
    pub fn alias(&self, alias: &str) -> Option<&str> {
        self.aliases.get(alias).map(String::as_str)
    }

    /// Every alias and the id it stands for, in the order the document gave them.
    pub fn aliases(&self) -> impl Iterator<Item = (&str, &str)> {
        self.aliases.iter().map(|(alias, target)| (alias.as_str(), target.as_str()))
    }

    /// Every name and its rate, in the order they were added.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &Rate)> {
        self.rates.iter().map(|(name, rate)| (name.as_str(), rate.as_ref()))
    }

    /// The rate table of a LiteLLM document (full or slim). An entry with `alias_of` takes its
    /// target's rate. A bare model name (no provider prefix) is added for a prefixed entry when the
    /// bare name isn't listed, the first party's price winning.
    pub fn parse(document: &Value) -> Self {
        let mut table = Self::default();
        if !matches!(document, Value::Object(_) | Value::Array(_)) {
            return table;
        }
        let mut aliases: Vec<(String, String)> = Vec::new();
        for (name, entry) in entries(document) {
            if !matches!(entry, Value::Object(_) | Value::Array(_)) {
                continue;
            }
            let key = normal(&name);
            if key.is_empty() || key == "sample_spec" {
                continue;
            }
            if let Some(target) = entry.text("alias_of") {
                aliases.push((key, normal(target)));
                continue;
            }
            if let Some(rate) = rate_of(entry) {
                table.rates.insert(key, Arc::new(rate));
            }
        }
        for (alias, target) in &aliases {
            if let Some(rate) = table.rates.get(target).cloned()
                && !table.rates.contains_key(alias)
            {
                table.rates.insert(alias.clone(), rate);
            }
        }
        table.aliases = aliases.into_iter().collect();
        struct Held {
            rate: Option<Arc<Rate>>,
            first_party: bool,
        }
        let mut candidates: IndexMap<&str, Held> = IndexMap::new();
        for (key, rate) in &table.rates {
            let slash = key.find('/');
            let alias = if slash.is_none() { bedrock_base(key) } else { bare(key) };
            if alias.is_empty() || alias == key || table.rates.contains_key(alias) {
                continue;
            }
            let first_party = slash.is_some_and(|at| FIRST_PARTY.contains(&&key[..at]));
            let verdict = match candidates.get(alias) {
                None => Some(Some(rate.clone())),
                Some(held) if first_party && !held.first_party => Some(Some(rate.clone())),
                Some(held) if first_party == held.first_party && held.rate.as_ref().is_some_and(|held| !same_rate(held, rate)) => Some(None),
                Some(_) => None,
            };
            if let Some(rate) = verdict {
                candidates.insert(alias, Held { rate, first_party });
            }
        }
        let added: Vec<(String, Arc<Rate>)> = candidates.into_iter().filter_map(|(alias, held)| held.rate.map(|rate| (alias.to_owned(), rate))).collect();
        for (alias, rate) in added {
            table.rates.insert(alias, rate);
        }
        table
    }

    /// The rate table shipped with the app (`prices.json`).
    pub fn shipped() -> &'static Arc<RateTable> {
        static SHIPPED: OnceLock<Arc<RateTable>> = OnceLock::new();
        SHIPPED.get_or_init(|| {
            let document = serde_json::from_str::<Value>(include_str!("../../../../../desktop/desktop/pricing/prices.json")).unwrap_or(Value::Null);
            Arc::new(Self::parse(&document))
        })
    }
}

/// Names that don't say which model: a bare family name changes with each generation.
pub(crate) const AMBIGUOUS: [&str; 9] = ["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable", "default", "auto", "best"];
