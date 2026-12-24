//! Per-request rows of a run's usage (`pricing/index.mjs`: `recordedModel`, `requestRow`, `addRequest`).

use bk_base::{
    Json, Map, Value,
    json::{JsonMut, number, truthy},
};

use super::{
    pricer::{Parts, Pricer, Request, speed_of_value},
    table::{RateTable, Speed},
};
use crate::{
    model_ids::{is_family_alias, resolve_alias},
    util::{finite, round9, text_of},
};

/// Most requests a run keeps one row each for; later ones fold into the last row.
pub const MAX_REQUESTS: usize = 500;

/// The faster of two speeds.
pub fn faster_speed(a: Option<Speed>, b: Option<Speed>) -> Option<Speed> {
    let order = |speed: Option<Speed>| match speed {
        Some(Speed::Fast) => 1,
        Some(Speed::Ultrafast) => 2,
        None => 0,
    };
    if order(b) > order(a) { b } else { a }
}

fn speed_named(value: &Value) -> Option<Speed> {
    match value.as_str() {
        Some("fast") => Some(Speed::Fast),
        Some("ultrafast") => Some(Speed::Ultrafast),
        _ => None,
    }
}

/// The model a usage event is recorded under: the model that really answered (`resolvedModel`), else
/// the concrete id a family alias ("opus", "claude/opus") stands for, else the id as reported. Never
/// a bare alias when anything says which model it was.
pub fn recorded_model(data: &Value, table: Option<&RateTable>) -> String {
    let resolved = data.at("resolvedModel");
    if truthy(resolved) && !is_family_alias(&text_of(resolved)) {
        return text_of(resolved);
    }
    let said = data.at("model");
    let model = if truthy(said) {
        text_of(said)
    } else if truthy(resolved) {
        text_of(resolved)
    } else {
        String::new()
    };
    if is_family_alias(&model) { resolve_alias(&model, table).filter(|id| !id.is_empty()).unwrap_or(model) } else { model }
}

/// A compact request row from an assistant.usage event's data.
#[derive(Clone, Debug, PartialEq)]
pub struct RequestRow {
    pub model: String,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub cache_write_1h: Option<f64>,
    pub speed: Option<Speed>,
    /// The API price, or nothing when unpriced.
    pub cost: Option<f64>,
    /// The split, the cache's saving and a long-context tier, for the run's totals only
    /// ([`add_request`]): never kept on the row, so the rows stay compact.
    pub parts: Option<Parts>,
}

impl RequestRow {
    /// The row as it is kept in a run's `usage.requests`.
    pub fn to_json(&self) -> Value {
        let mut row = Map::new();
        row.insert("model".into(), self.model.clone().into());
        row.insert("input".into(), number(self.input));
        row.insert("output".into(), number(self.output));
        row.insert("cacheRead".into(), number(self.cache_read));
        row.insert("cacheWrite".into(), number(self.cache_write));
        if let Some(hour) = self.cache_write_1h {
            row.insert("cacheWrite1h".into(), number(hour));
        }
        if let Some(speed) = self.speed {
            row.insert("speed".into(), speed.as_str().into());
        }
        row.insert("cost".into(), self.cost.map_or(Value::Null, number));
        Value::Object(row)
    }
}

/// `data[key] || 0`.
fn count(data: &Value, key: &str) -> f64 {
    data.number(key).unwrap_or(0.0)
}

/// A compact request row from an assistant.usage event's data (`inputTokens`, `outputTokens`,
/// `cacheReadTokens`, `cacheWriteTokens`, `cacheWrite1hTokens`, `model`, `resolvedModel`, `speed`).
/// A token count that isn't a number counts as none.
pub fn request_row(data: &Value, price: &Pricer) -> RequestRow {
    let model = recorded_model(data, Some(&price.table));
    let one_hour = count(data, "cacheWrite1hTokens");
    let mut row = RequestRow {
        model: model.clone(),
        input: count(data, "inputTokens"),
        output: count(data, "outputTokens"),
        cache_read: count(data, "cacheReadTokens"),
        cache_write: count(data, "cacheWriteTokens"),
        cache_write_1h: (one_hour > 0.0).then(|| one_hour.min(count(data, "cacheWriteTokens"))),
        speed: speed_of_value(data.at("speed")),
        cost: None,
        parts: None,
    };
    let said = data.at("model");
    let request = Request {
        model: if truthy(said) { text_of(said) } else { model },
        resolved_model: (!data.at("resolvedModel").is_null()).then(|| text_of(data.at("resolvedModel"))),
        input: row.input,
        output: row.output,
        cache_read: row.cache_read,
        cache_write: row.cache_write,
        cache_write_1h: row.cache_write_1h.unwrap_or(0.0),
        speed: row.speed,
    };
    row.parts = price.parts(&request);
    row.cost = row.parts.map(|parts| parts.total);
    row
}

/// `usage[key] || 0` as a number.
fn held(usage: &Map, key: &str) -> f64 {
    finite(usage.at(key)).unwrap_or(0.0)
}

/// Adds one request to a run's usage: its row (capped at [`MAX_REQUESTS`], the rest folded into the
/// last row), the summed `apiCost`, `priced` (false once any request had no price) and `speed` (the
/// fastest used). Rows of a turn reported whole (one event for many requests) are priced as one
/// request, which is only exact when each request stayed under the model's context tiers.
pub fn add_request(usage: &mut Map, row: &RequestRow) {
    let rows = usage.list_mut("requests");
    if rows.len() < MAX_REQUESTS {
        rows.push(row.to_json());
    } else if let Some(Value::Object(last)) = rows.last_mut() {
        let added = [
            ("input", row.input),
            ("output", row.output),
            ("cacheRead", row.cache_read),
            ("cacheWrite", row.cache_write),
            ("cacheWrite1h", row.cache_write_1h.unwrap_or(0.0)),
        ];
        for (key, value) in added {
            if value != 0.0 {
                last.insert(key.into(), number(finite(last.at(key)).unwrap_or(0.0) + value));
            }
        }
        let cost = match (finite(last.at("cost")), row.cost) {
            (Some(was), Some(now)) => number(round9(was + now)),
            _ => Value::Null,
        };
        last.insert("cost".into(), cost);
        if let Some(speed) = row.speed {
            let faster = faster_speed(speed_named(last.at("speed")), Some(speed));
            last.insert("speed".into(), faster.map_or(Value::Null, |speed| speed.as_str().into()));
        }
    }
    match row.cost {
        None => usage.put("priced", false),
        Some(cost) => {
            usage.put("apiCost", number(round9(held(usage, "apiCost") + cost)));
            if usage.at("priced").is_null() {
                usage.put("priced", true);
            }
        }
    }
    if let Some(speed) = row.speed {
        let faster = faster_speed(speed_named(usage.at("speed")), Some(speed));
        usage.put("speed", faster.map_or(Value::Null, |speed| speed.as_str().into()));
    }
    // Where the API price went (input, cache reads, cache writes, output), what the cache saved, and
    // the requests a long-context tier billed: kept on the run so the phone, which never gets the
    // rows, shows the same numbers.
    if let Some(parts) = row.parts {
        if usage.at("apiParts").is_null() {
            let mut split = Map::new();
            for key in ["input", "cacheRead", "cacheWrite", "output"] {
                split.insert(key.into(), 0.into());
            }
            usage.put("apiParts", Value::Object(split));
        }
        let split = usage.object_mut("apiParts");
        for (key, add) in [("input", parts.input), ("cacheRead", parts.cache_read), ("cacheWrite", parts.cache_write), ("output", parts.output)] {
            split.insert(key.into(), number(round9(finite(split.at(key)).unwrap_or(0.0) + add)));
        }
        usage.put("cacheSaved", number(round9(held(usage, "cacheSaved") + parts.saved)));
        if parts.tier.is_some() {
            usage.put("longContext", number(held(usage, "longContext") + 1.0));
            usage.put("longContextCost", number(round9(held(usage, "longContextCost") + parts.total)));
        }
    }
    usage.put("requestCount", number(held(usage, "requestCount") + 1.0));
}
