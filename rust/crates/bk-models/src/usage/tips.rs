//! "Where to save" (`usage.mjs` `savingTips`): tips from rules, never from a model. Each names its numbers, in a
//! steady order.
//!
//!   cache      two bots on the same model whose cache hit rates differ by 15 points or more
//!   fast       fast mode's share of a model's turns and of their API price
//!   long       requests that went over a long-context price tier; and tool definitions that were all loaded up
//!              front and took 20,000 tokens or more of each request, in three turns or more, unless the newest
//!              turn loads its tools on demand (the person has switched since). The second is `perHost`: each
//!              computer has its own setting, so a report of several computers names whose it is.
//!   unpriced   turns of models with no known price

use bk_base::{Map, Value, js};

use super::total::{Row, median};
use crate::util::locale_compare;

const HEAVY_TOOLS_TOKENS: f64 = 20_000.0;
const HEAVY_TOOLS_TURNS: usize = 3;

/// What one turn's tool definitions weighed and how they were loaded.
#[derive(Clone, Debug)]
pub struct ToolSchema {
    pub tools: Option<f64>,
    pub tokens: f64,
    pub loading: Option<String>,
    pub time: i64,
}

fn k_tokens(n: f64) -> String {
    if n >= 1000.0 { format!("{}k", js::number(js::round(n / 1000.0))) } else { js::number(n) }
}

/// `Math.round(rate * 100) + "%"`.
pub fn pct(rate: f64) -> String {
    format!("{}%", js::number(js::round(rate * 100.0)))
}

/// A price as the Usage page writes it: three decimals under 10 cents, two under $100, then whole dollars.
pub fn usd_text(v: f64) -> String {
    if v < 0.1 {
        format!("${}", js::fixed(v, 3))
    } else if v < 100.0 {
        format!("${}", js::fixed(v, 2))
    } else {
        format!("${}", js::grouped(js::round(v)))
    }
}

fn tip(kind: &str, fields: Vec<(&str, Value)>) -> Value {
    let mut out = Map::new();
    out.insert("kind".into(), kind.into());
    for (key, value) in fields {
        out.insert(key.into(), value);
    }
    Value::Object(out)
}

fn plural(n: f64, one: &str, many: &str) -> String {
    format!("{}{}", js::number(n), if n == 1.0 { one } else { many })
}

/// The tips for a report's rows: by bot and model, by model, its totals, and the tool definitions of its turns.
pub fn saving_tips(by_bot_model: &[&Row], by_model: &[&Row], totals: &Row, tool_schemas: &[ToolSchema]) -> Vec<Value> {
    let mut tips = Vec::new();
    let mut models: Vec<(&str, Vec<&Row>)> = Vec::new();
    for row in by_bot_model {
        if row.total.cache_hit_rate.is_none() || row.total.turns < 3.0 || row.total.api_priced == 0.0 {
            continue;
        }
        let model = row.head_text("model");
        match models.iter_mut().find(|(name, _)| *name == model) {
            Some((_, rows)) => rows.push(row),
            None => models.push((model, vec![row])),
        }
    }
    models.sort_by(|a, b| locale_compare(a.0, b.0));
    for (model, rows) in &models {
        if rows.len() < 2 {
            continue;
        }
        let rate = |row: &Row| row.total.cache_hit_rate.unwrap_or(0.0);
        let mut sorted = rows.clone();
        sorted.sort_by(|a, b| {
            let by_rate = rate(b) - rate(a);
            if by_rate != 0.0 && !by_rate.is_nan() { by_rate.total_cmp(&0.0) } else { locale_compare(a.head_text("name"), b.head_text("name")) }
        });
        let (best, worst) = (sorted[0], sorted[sorted.len() - 1]);
        if rate(best) - rate(worst) < 0.15 {
            continue;
        }
        let per_turn = |row: &Row| row.total.api_cost / row.total.api_priced;
        let more = if per_turn(best) > 0.0 { per_turn(worst) / per_turn(best) - 1.0 } else { 0.0 };
        let text = format!(
            "{}'s turns on {} cost {} per turn than {}'s ({} against {}). Its cache hit rate is {}, against {} for {}. Changing its folder, tools or instructions between turns resets the cache.",
            worst.head_text("name"),
            model,
            if more > 0.0 { format!("{} more", pct(more)) } else { "about the same".to_owned() },
            best.head_text("name"),
            usd_text(per_turn(worst)),
            usd_text(per_turn(best)),
            pct(rate(worst)),
            pct(rate(best)),
            best.head_text("name"),
        );
        let bot = worst.head.iter().find(|(key, _)| *key == "botId").map_or(Value::Null, |(_, value)| value.clone());
        tips.push(tip("cache", vec![("model", (*model).into()), ("botId", bot), ("text", text.into())]));
    }
    for row in by_model {
        let t = &row.total;
        if t.fast_turns == 0.0 || t.turns == 0.0 {
            continue;
        }
        let price_share = if t.api_cost > 0.0 { t.fast_api_cost / t.api_cost } else { 0.0 };
        let text = format!(
            "Fast mode made up {} of {} turns ({} of {}) and {} of their API price ({}).",
            pct(t.fast_turns / t.turns),
            row.head_text("model"),
            js::number(t.fast_turns),
            js::number(t.turns),
            pct(price_share),
            usd_text(t.fast_api_cost),
        );
        tips.push(tip("fast", vec![("model", row.head_text("model").into()), ("text", text.into())]));
    }
    let long = totals.total.long_context;
    if long > 0.0 {
        let text = format!(
            "{}{} over a long-context price tier, at {} API price. Compacting a long chat sooner keeps its prompts under the tier.",
            js::number(long),
            if long == 1.0 { " request went" } else { " requests went" },
            usd_text(totals.total.long_context_cost),
        );
        tips.push(tip("long", vec![("text", text.into())]));
    }
    let heavy: Vec<&ToolSchema> =
        tool_schemas.iter().filter(|schema| schema.loading.as_deref() == Some("always") && schema.tokens >= HEAVY_TOOLS_TOKENS).collect();
    let latest = tool_schemas.iter().fold(None::<&ToolSchema>, |newest, schema| match newest {
        Some(newest) if schema.time <= newest.time => Some(newest),
        _ => Some(schema),
    });
    if heavy.len() >= HEAVY_TOOLS_TURNS && latest.is_some_and(|latest| latest.loading.as_deref() == Some("always")) {
        let counts: Vec<f64> = heavy.iter().filter_map(|schema| schema.tools).collect();
        let tools = median(&counts).filter(|tools| *tools != 0.0);
        let tokens: Vec<f64> = heavy.iter().map(|schema| schema.tokens).collect();
        let text = format!(
            "Tool definitions took about {} tokens of each request in {} turns ({}all loaded up front). With Tool loading on Deferred (Settings › Tools and context), extra tools load only when a bot searches for them.",
            k_tokens(median(&tokens).unwrap_or(0.0)),
            heavy.len(),
            tools.map_or(String::new(), |tools| format!("{} tools, ", js::number(tools))),
        );
        tips.push(tip("long", vec![("perHost", true.into()), ("text", text.into())]));
    }
    let unpriced: Vec<&&Row> = by_model.iter().filter(|row| row.total.unpriced > 0.0).collect();
    if !unpriced.is_empty() {
        let turns: f64 = unpriced.iter().map(|row| row.total.unpriced).sum();
        let names: Vec<&str> = unpriced.iter().take(5).map(|row| row.head_text("model")).collect();
        let text = format!(
            "{} of {} ({}) have no known price, so their API price is not counted. Set a price for each under Usage › Prices.",
            plural(turns, " turn", " turns"),
            plural(unpriced.len() as f64, " model", " models"),
            names.join(", "),
        );
        tips.push(tip("unpriced", vec![("text", text.into())]));
    }
    tips
}
