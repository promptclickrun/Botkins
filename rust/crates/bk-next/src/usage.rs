//! What a turn used, in Botkins' terms. Follows `usageData` of `providers/provider.mjs`,
//! `nativeUsage` of `providers/opencode/index.mjs` and `resolveContextBreakdown` of
//! `tool-schema-size.mjs`.

use serde_json::{Map, Value, json};

fn count(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_f64).filter(|number| number.is_finite() && *number > 0.0).map_or(0, |number| number as u64)
}

/// The data of an `assistant.usage` event or of one request in it. The engine's input is the
/// uncached input already, so nothing is taken out of it.
pub fn usage_data(input: u64, output: u64, cache_read: u64, cache_write: u64, cache_write_1h: u64, cache_write_5m: u64) -> Map<String, Value> {
    let mut data = Map::new();
    data.insert("inputTokens".into(), json!(input));
    data.insert("outputTokens".into(), json!(output));
    data.insert("cacheReadTokens".into(), json!(cache_read));
    data.insert("cacheWriteTokens".into(), json!(cache_write));
    if cache_write_1h > 0 {
        data.insert("cacheWrite1hTokens".into(), json!(cache_write_1h.min(cache_write)));
    }
    if cache_write_5m > 0 {
        data.insert("cacheWrite5mTokens".into(), json!(cache_write_5m.min(cache_write)));
    }
    data
}

/// What a step's `native` record says beyond the engine's token counts.
#[derive(Debug, Default, PartialEq)]
pub struct Native {
    pub cache_write_1h: u64,
    pub cache_write_5m: u64,
    /// The provider said how the cache writes split.
    pub has_cache_creation: bool,
    /// The model that really answered, when it is not the one asked.
    pub resolved_model: Option<String>,
}

pub fn native_usage(native: Option<&Value>, model: &str) -> Native {
    let mut said = Native::default();
    let Some(Value::Object(top)) = native else { return said };
    let mut records: Vec<&Value> = Vec::new();
    let own = native.unwrap_or(&Value::Null);
    records.push(own);
    records.extend(top.values().filter(|value| value.is_object()));
    let mut resolved: Option<String> = None;
    for record in records {
        let creation = record.get("cache_creation").or_else(|| record.pointer("/usage/cache_creation"));
        if let Some(creation) = creation.filter(|creation| creation.is_object()) {
            let hour = creation.get("ephemeral_1h_input_tokens");
            let five = creation.get("ephemeral_5m_input_tokens");
            if hour.and_then(Value::as_f64).is_some() || five.and_then(Value::as_f64).is_some() {
                said.has_cache_creation = true;
            }
            if said.cache_write_1h == 0 {
                said.cache_write_1h = count(hour);
            }
            if said.cache_write_5m == 0 {
                said.cache_write_5m = count(five);
            }
        }
        if resolved.is_none() {
            resolved = [record.get("responseModel"), record.get("modelId"), record.pointer("/response/model")]
                .into_iter()
                .flatten()
                .find_map(|value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned));
        }
    }
    let bare = model.rsplit('/').next().unwrap_or(model);
    said.resolved_model = resolved.filter(|name| name != model && name != bare);
    said
}

/// The four parts of the context window, which add up to what is in it.
pub fn context_breakdown(current: u64, raw: &Value) -> Map<String, Value> {
    let part = |name: &str| count(raw.get(name));
    let (mut system, mut tools, mut subagents) = (part("system"), part("tools"), part("subagents"));
    let overhead = system + tools + subagents;
    let conversation;
    if current == 0 {
        (system, tools, subagents, conversation) = (0, 0, 0, 0);
    } else if overhead > current {
        let scale = current as f64 / overhead as f64;
        let raw_parts = [system as f64 * scale, tools as f64 * scale, subagents as f64 * scale];
        let mut floored = raw_parts.map(|value| value.floor() as u64);
        let remainder = current - floored.iter().sum::<u64>();
        let mut order = [0usize, 1, 2];
        order.sort_by(|a, b| (raw_parts[*b] - floored[*b] as f64).partial_cmp(&(raw_parts[*a] - floored[*a] as f64)).unwrap_or(std::cmp::Ordering::Equal));
        for index in order.iter().take(remainder as usize) {
            floored[*index] += 1;
        }
        (system, tools, subagents) = (floored[0], floored[1], floored[2]);
        conversation = 0;
    } else {
        conversation = current - overhead;
    }
    let mut out = Map::new();
    out.insert("system".into(), json!(system));
    out.insert("tools".into(), json!(tools));
    out.insert("subagents".into(), json!(subagents));
    out.insert("conversation".into(), json!(conversation));
    if let Some(number) = raw.get("toolCount").and_then(Value::as_u64) {
        out.insert("toolCount".into(), json!(number));
    }
    if let Some(number) = raw.get("subagentCount").and_then(Value::as_u64).filter(|number| *number > 0) {
        out.insert("subagentCount".into(), json!(number));
    }
    if let Some(number) = raw.get("messagesLength").and_then(Value::as_u64) {
        out.insert("messagesLength".into(), json!(number));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_providers_record_says_the_split_and_the_model_that_answered() {
        let native =
            json!({"anthropic": {"cache_creation": {"ephemeral_1h_input_tokens": 90, "ephemeral_5m_input_tokens": 10}, "responseModel": "claude-x-20260101"}});
        let said = native_usage(Some(&native), "claude/claude-x");
        assert_eq!((said.cache_write_1h, said.cache_write_5m, said.has_cache_creation), (90, 10, true));
        assert_eq!(said.resolved_model.as_deref(), Some("claude-x-20260101"));
        assert_eq!(native_usage(Some(&json!({"x": {"modelId": "claude-x"}})), "claude/claude-x").resolved_model, None);
    }

    #[test]
    fn the_context_parts_add_up_to_what_is_in_it() {
        let parts = context_breakdown(100, &json!({"system": 30, "tools": 20, "subagents": 0}));
        assert_eq!(parts["conversation"], 50);
        let squeezed = context_breakdown(10, &json!({"system": 30, "tools": 20, "subagents": 10}));
        let total: u64 = ["system", "tools", "subagents", "conversation"].iter().map(|name| squeezed[*name].as_u64().unwrap_or(0)).sum();
        assert_eq!(total, 10);
    }

    #[test]
    fn a_usage_record_keeps_the_hour_part_within_the_writes() {
        let data = usage_data(1, 2, 3, 4, 9, 0);
        assert_eq!(data["cacheWrite1hTokens"], 4);
        assert!(!data.contains_key("cacheWrite5mTokens"));
    }
}
