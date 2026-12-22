//! The Usage report (`usage.mjs` `usageReport`): totals, a by-day series (oldest first, every day present), and
//! by-model, by-bot and by-harness rows (largest first), with the context and cache of each chat.

use std::collections::{HashMap, HashSet};

use bk_base::{Json, Map, Value, js, json::number, refuse};
use bk_state::{Chat, Run, State};
use indexmap::IndexMap;

use super::{
    days::{DAY, Range, custom_range, day_key, day_keys, group_key, hour_of, range_buckets, runs_between, usage_runs},
    filters::{Filters, bot_id_of, matches},
    run::{harness_label, harness_of, model_of, provider_of_run, run_context_breakdown, source_label, source_of, tool_schema_tokens},
    tips::{ToolSchema, saving_tips},
    total::{Row, median, sorted},
};
use crate::{
    decision_savings::decision_summary,
    util::{count, locale_compare},
};

/// The ranges a report can cover: today, or the last 7, 30 or 90 days.
pub const USAGE_RANGES: [i64; 4] = [1, 7, 30, 90];
/// How a report's series is grouped.
pub const USAGE_GROUPS: [&str; 3] = ["day", "week", "month"];

/// What the prompt cache of the chats says (`CacheWindows.usageSummary`).
pub trait CacheSummary {
    fn usage_summary(&self, ask: &CacheAsk) -> CacheUsage;
}

/// What a report asks the prompt-cache tracker.
#[derive(Clone, Debug)]
pub struct CacheAsk {
    pub from_ms: i64,
    pub to_ms: i64,
    /// Only these chats, when the report is narrowed to a chat or a bot.
    pub chat_ids: Option<HashSet<String>>,
    pub harness: Option<String>,
    pub chat_titles: HashMap<String, String>,
    pub now: i64,
}

/// One chat's cache.
#[derive(Clone, Debug)]
pub struct ChatCache {
    pub cache: Value,
    pub cold_misses: f64,
    pub ttl_mismatch: bool,
    pub ttl_mismatch_count: f64,
    pub requests: f64,
    pub breaks: f64,
}

/// The cache of every chat in a range.
#[derive(Clone, Debug, Default)]
pub struct CacheUsage {
    pub cold_misses: f64,
    pub ttl_mismatch_sessions: f64,
    pub ttl_mismatches: Vec<Value>,
    pub by_chat: Vec<(String, ChatCache)>,
}

/// What a report is asked for.
pub struct ReportOptions<'a> {
    pub days: i64,
    pub now: i64,
    pub time_zone: Option<&'a str>,
    pub filters: Filters<'a>,
    /// "day", "week" or "month".
    pub group: &'a str,
    /// A custom range ({ from, to }) takes the place of the days; the chart is then by hour or by day.
    pub range: Option<&'a Value>,
    pub cache: Option<&'a dyn CacheSummary>,
}

impl<'a> ReportOptions<'a> {
    /// The options of a request as the window sends them: `{ days?, timeZone?, harness?, botId?, chatId?, billing?, group?, range?, now? }`.
    /// A `days` that is not a whole number is one no report covers, and `now` is `default_now` when the request has none.
    pub fn from_json(args: &'a Value, default_now: i64) -> Self {
        let days = match args.at("days") {
            Value::Null => 30,
            value => bk_base::json::whole(value).filter(|_| value.is_number()).unwrap_or(-1),
        };
        Self {
            days,
            now: args.whole("now").unwrap_or(default_now),
            time_zone: args.text("timeZone"),
            filters: Filters::from_json(args),
            group: if args.at("group").is_null() { "day" } else { args.text("group").unwrap_or("") },
            range: Some(args.at("range")).filter(|range| !range.is_null()),
            cache: None,
        }
    }

    /// The last 30 days, by day, of everything.
    pub fn at(now: i64) -> Self {
        Self { days: 30, now, time_zone: None, filters: Filters::default(), group: "day", range: None, cache: None }
    }
}

#[derive(Default)]
struct Context {
    turns: f64,
    context_turns: f64,
    peak: f64,
    system: f64,
    tools: f64,
    subagents: f64,
    conversation: f64,
    ttft: Vec<f64>,
    ttft_sum: f64,
}

struct ChatContext {
    chat_id: String,
    title: String,
    bot_id: String,
    bot_name: String,
    measured: Context,
}

fn blank_context() -> Context {
    Context::default()
}

fn text_of_chat(chat: Option<&Chat>, otherwise: &str) -> String {
    chat.and_then(|chat| chat.title.as_deref()).filter(|title| !title.is_empty()).unwrap_or(otherwise).to_owned()
}

fn desc(a: f64, b: f64) -> std::cmp::Ordering {
    // `b - a || ...`: a difference that is zero, or not a number, falls to the next key.
    let by = b - a;
    if by == 0.0 || by.is_nan() { std::cmp::Ordering::Equal } else { by.total_cmp(&0.0) }
}

fn asc(a: f64, b: f64) -> std::cmp::Ordering {
    desc(b, a)
}

fn chat_row_head(chat_id: &str, title: &str, bot_id: &str) -> Vec<(&'static str, Value)> {
    vec![("chatId", chat_id.into()), ("title", title.into()), ("botId", bot_id.into())]
}

/// Totals, a by-day series (oldest first, every day present), and by-model, by-bot and by-harness rows (largest
/// first). With a harness, every one of them counts only that harness's turns; `harnesses` names every harness of
/// the range all the same, for the picker.
pub fn usage_report(state: &State, options: &ReportOptions) -> bk_base::Result<Value> {
    let ReportOptions { days, now, time_zone, group, .. } = *options;
    let custom = custom_range(options.range, now)?;
    if custom.is_none() && !USAGE_RANGES.contains(&days) {
        refuse!("Choose today, 7, 30 or 90 days");
    }
    if !USAGE_GROUPS.contains(&group) {
        refuse!("Group by day, week or month");
    }
    let filters = options.filters.check()?;
    let only = filters.harness.as_deref();
    let every: Vec<&Run> = match custom {
        Some(range) => runs_between(state, range.from, range.to),
        None => usage_runs(state, days, now, time_zone),
    };
    let bot_of_chat: HashMap<&str, &str> =
        state.chats().iter().filter(|chat| !chat.bot_id.is_empty()).map(|chat| (chat.id.as_str(), chat.bot_id.as_str())).collect();
    let runs: Vec<&Run> = every.iter().copied().filter(|run| matches(run, &filters, &bot_of_chat)).collect();
    // Decision-model calls and their estimated savings ("decision-savings-v1"): not turns, so kept apart from the
    // totals. A harness or chat filter names turns only, so they leave the decision calls out.
    let decision_calls = if filters.harness.is_some() || filters.chat_id.is_some() {
        Vec::new()
    } else {
        decision_calls_of(state, custom, days, now, time_zone, filters.billing.as_deref(), filters.bot_id.as_deref())
    };

    let mut totals = Row::new(vec![]);
    let mut by_group: IndexMap<String, Row> = IndexMap::new();
    let mut by_chat: IndexMap<String, Row> = IndexMap::new();
    let mut by_bot_model: IndexMap<String, Row> = IndexMap::new();
    let mut by_day: IndexMap<String, Row> = IndexMap::new();
    let mut by_source: IndexMap<String, Row> = IndexMap::new();
    let mut by_hour: Vec<(f64, f64)> = vec![(0.0, 0.0); 24];
    let buckets = custom.map(|range| range_buckets(range.from, range.to, time_zone));
    let bucket_of = |t: i64| buckets.as_ref().map_or_else(|| day_key(t, time_zone), |buckets| buckets.key_of(t));
    let day_head = |date: &str| vec![("date", Value::from(date))];
    match &buckets {
        Some(buckets) => {
            for key in &buckets.keys {
                by_day.insert(key.clone(), Row::new(day_head(key)));
            }
        }
        None => {
            for back in (0..days).rev() {
                let date = bucket_of(now - back * DAY);
                by_day.insert(date.clone(), Row::new(day_head(&date)));
            }
        }
    }
    let mut by_model: IndexMap<String, Row> = IndexMap::new();
    let mut by_bot: IndexMap<String, Row> = IndexMap::new();
    let mut by_harness: IndexMap<String, Row> = IndexMap::new();
    let mut by_chat_ctx: IndexMap<String, ChatContext> = IndexMap::new();
    let mut day_ttft: HashMap<String, (f64, f64)> = HashMap::new();
    let mut ctx_totals = blank_context();
    let chat_of_id: HashMap<&str, &Chat> = state.chats().iter().map(|chat| (chat.id.as_str(), chat)).collect();
    let bot_name_of_id: HashMap<&str, &str> = state.bots().iter().map(|bot| (bot.id.as_str(), bot.name.as_str())).collect();
    let bot_name = |id: &str| bot_name_of_id.get(id).copied().unwrap_or("Deleted bot").to_owned();

    for run in &runs {
        let run = *run;
        totals.add(run);
        totals.measure(run);
        let day_key_str = bucket_of(run.time);
        let day = by_day.entry(day_key_str.clone()).or_insert_with(|| Row::new(day_head(&day_key_str)));
        day.add(run);
        let date = day.head_text("date").to_owned();
        let period = group_key(&date, group)?;
        by_group.entry(period.clone()).or_insert_with(|| Row::new(vec![("key", period.as_str().into())])).add(run);
        if !run.chat_id.is_empty() {
            let row = by_chat.entry(run.chat_id.clone()).or_insert_with(|| {
                let chat = chat_of_id.get(run.chat_id.as_str()).copied();
                Row::new(chat_row_head(&run.chat_id, &text_of_chat(chat, "Deleted chat"), chat.map_or("", |chat| chat.bot_id.as_str())))
            });
            row.add(run);
        }
        let run_bot_id = bot_id_of(run, &bot_of_chat).to_owned();
        let ctx = run_context_breakdown(run);
        let ttft = run.first_token_ms.filter(|ms| *ms >= 0.0).map(js::round);
        if ctx.is_some() || ttft.is_some() {
            ctx_totals.turns += 1.0;
            if let Some(ctx) = ctx {
                ctx_totals.context_turns += 1.0;
                ctx_totals.system += ctx.system;
                ctx_totals.tools += ctx.tools;
                ctx_totals.subagents += ctx.subagents;
                ctx_totals.conversation += ctx.conversation;
                ctx_totals.peak = ctx_totals.peak.max(ctx.total);
            }
            if let Some(ms) = ttft {
                ctx_totals.ttft.push(ms);
                ctx_totals.ttft_sum += ms;
                let bucket = day_ttft.entry(day_key_str.clone()).or_default();
                bucket.0 += ms;
                bucket.1 += 1.0;
            }
            if !run.chat_id.is_empty() {
                let entry = by_chat_ctx.entry(run.chat_id.clone()).or_insert_with(|| {
                    let chat = chat_of_id.get(run.chat_id.as_str()).copied();
                    let bot_id = chat.map_or(run_bot_id.clone(), |chat| chat.bot_id.clone());
                    ChatContext {
                        chat_id: run.chat_id.clone(),
                        title: text_of_chat(chat, "Deleted chat"),
                        bot_name: bot_name(&bot_id),
                        bot_id,
                        measured: blank_context(),
                    }
                });
                entry.measured.turns += 1.0;
                if let Some(ctx) = ctx {
                    entry.measured.context_turns += 1.0;
                    entry.measured.system += ctx.system;
                    entry.measured.tools += ctx.tools;
                    entry.measured.subagents += ctx.subagents;
                    entry.measured.conversation += ctx.conversation;
                    entry.measured.peak = entry.measured.peak.max(ctx.total);
                }
                if let Some(ms) = ttft {
                    entry.measured.ttft.push(ms);
                    entry.measured.ttft_sum += ms;
                }
            }
        }
        let model = model_of(run);
        let pair = format!("{run_bot_id}\n{model}");
        by_bot_model
            .entry(pair)
            .or_insert_with(|| Row::new(vec![("botId", run_bot_id.as_str().into()), ("name", bot_name(&run_bot_id).into()), ("model", model.as_str().into())]))
            .add(run);
        // Each day's tokens by harness, for the share-over-time chart.
        let usage = super::run::usage_of(run);
        let tokens = count(usage.at("input")) + count(usage.at("output"));
        let harness = harness_of(run);
        let day = by_day.get_mut(&day_key_str).expect("the day was made above");
        let held = day.tail.entry("harnessTokens").or_insert_with(|| Value::Object(Map::new()));
        if let Some(per) = held.as_object_mut() {
            let before = per.get(&harness).and_then(Value::as_f64).unwrap_or(0.0);
            per.insert(harness.clone(), number(before + tokens));
        }
        let source = source_of(run);
        by_source.entry(source.to_owned()).or_insert_with(|| Row::new(vec![("source", source.into()), ("label", source_label(source).into())])).add(run);
        let hour = &mut by_hour[hour_of(run.time, time_zone)];
        hour.0 += 1.0;
        hour.1 += tokens;
        // Two providers can have a model of the same id; each gets its own row.
        let provider = provider_of_run(run);
        let row = by_model.entry(format!("{provider}\n{model}")).or_insert_with(|| {
            let mut head = vec![("model", Value::from(model.as_str()))];
            if !provider.is_empty() {
                head.push(("provider", provider.into()));
            }
            Row::new(head)
        });
        row.add(run);
        row.measure(run);
        let row =
            by_bot.entry(run_bot_id.clone()).or_insert_with(|| Row::new(vec![("botId", run_bot_id.as_str().into()), ("name", bot_name(&run_bot_id).into())]));
        row.add(run);
        row.measure(run);
        let row = by_harness
            .entry(harness.clone())
            .or_insert_with(|| Row::new(vec![("harness", harness.as_str().into()), ("label", harness_label(&harness).into())]));
        row.add(run);
        row.measure(run);
    }
    if runs.is_empty() {
        totals = totals.with_blank_performance();
    }
    let order = |a: &Row, b: &Row| desc(a.total.input + a.total.output, b.total.input + b.total.output).then_with(|| desc(a.total.turns, b.total.turns));
    // Every group of the range is there, oldest first, also one with no turns.
    for (key, day) in by_day.iter_mut() {
        let date = day.head_text("date").to_owned();
        let period = group_key(&date, group)?;
        by_group.entry(period.clone()).or_insert_with(|| Row::new(vec![("key", period.as_str().into())]));
        let bucket = day_ttft.get(key.as_str());
        let average = bucket.filter(|(_, n)| *n > 0.0).map(|(sum, n)| js::round(sum / n));
        day.tail.insert("avgFirstTokenMs".into(), average.map_or(Value::Null, number));
        if let Some((sum, n)) = bucket.filter(|(_, n)| *n > 0.0) {
            day.tail.insert("ttftSamples".into(), number(*n));
            day.tail.insert("ttftSumMs".into(), number(*sum));
        }
    }
    let chat_titles: HashMap<String, String> = state.chats().iter().map(|chat| (chat.id.clone(), text_of_chat(Some(chat), "Chat"))).collect();
    let allowed_chats = if filters.chat_id.is_some() || filters.bot_id.is_some() {
        let mut allowed: HashSet<String> = state
            .chats()
            .iter()
            .filter(|chat| filters.chat_id.as_deref().is_none_or(|id| chat.id == id) && filters.bot_id.as_deref().is_none_or(|id| chat.bot_id == id))
            .map(|chat| chat.id.clone())
            .collect();
        allowed.extend(filters.chat_id.clone());
        Some(allowed)
    } else {
        None
    };
    let (cache_from, cache_to) = custom.map_or((now - days * DAY, now), |range| (range.from, range.to));
    let cache_summary = options.cache.map(|cache| {
        cache.usage_summary(&CacheAsk { from_ms: cache_from, to_ms: cache_to, chat_ids: allowed_chats, harness: filters.harness.clone(), chat_titles, now })
    });
    if let Some(summary) = &cache_summary {
        for (chat_id, _) in &summary.by_chat {
            if by_chat_ctx.contains_key(chat_id) {
                continue;
            }
            let chat = chat_of_id.get(chat_id.as_str()).copied();
            let bot_id = chat.map_or("deleted".to_owned(), |chat| chat.bot_id.clone());
            by_chat_ctx.insert(
                chat_id.clone(),
                ChatContext {
                    chat_id: chat_id.clone(),
                    title: text_of_chat(chat, "Deleted chat"),
                    bot_name: bot_name(&bot_id),
                    bot_id,
                    measured: blank_context(),
                },
            );
        }
    }

    struct ChatLine {
        row: Map,
        avg_context: Option<f64>,
        avg_first: Option<f64>,
        turns: f64,
        title: String,
        chat_id: String,
        bot_id: String,
        bot_name: String,
        ttft_turns: f64,
    }
    let mut chat_lines: Vec<ChatLine> = Vec::new();
    for entry in by_chat_ctx.values() {
        let m = &entry.measured;
        let total_sum = m.system + m.tools + m.subagents + m.conversation;
        let has_ctx = m.context_turns > 0.0 && total_sum > 0.0;
        let sorted_ttft = sorted(&m.ttft);
        let ttft_turns = sorted_ttft.len() as f64;
        let chat_cache = cache_summary.as_ref().and_then(|summary| summary.by_chat.iter().find(|(id, _)| *id == entry.chat_id).map(|(_, cache)| cache));
        let avg = |value: f64| has_ctx.then(|| js::round(value / m.context_turns));
        let at = |value: Option<f64>| value.map_or(Value::Null, number);
        let avg_context = has_ctx.then(|| js::round(total_sum / m.context_turns));
        let avg_first = (ttft_turns > 0.0).then(|| js::round(m.ttft_sum / ttft_turns));
        let mut row = Map::new();
        row.insert("chatId".into(), entry.chat_id.as_str().into());
        row.insert("title".into(), entry.title.as_str().into());
        row.insert("botId".into(), entry.bot_id.as_str().into());
        row.insert("botName".into(), entry.bot_name.as_str().into());
        row.insert("turns".into(), number(m.turns));
        row.insert("contextTurns".into(), number(m.context_turns));
        row.insert("avgContext".into(), at(avg_context));
        row.insert("peakContext".into(), at(has_ctx.then_some(m.peak)));
        row.insert("system".into(), at(avg(m.system)));
        row.insert("tools".into(), at(avg(m.tools)));
        row.insert("subagents".into(), at(avg(m.subagents)));
        row.insert("conversation".into(), at(avg(m.conversation)));
        row.insert("overheadPct".into(), at(has_ctx.then(|| js::round((m.system + m.tools + m.subagents) / total_sum * 100.0))));
        row.insert("ttftTurns".into(), number(ttft_turns));
        row.insert("avgFirstTokenMs".into(), at(avg_first));
        row.insert("p50FirstTokenMs".into(), at(median(&sorted_ttft)));
        match (chat_cache, &cache_summary) {
            (Some(cache), _) => {
                row.insert("cache".into(), cache.cache.clone());
                row.insert("coldMisses".into(), number(cache.cold_misses));
                if cache.ttl_mismatch {
                    row.insert("ttlMismatch".into(), true.into());
                    row.insert("ttlMismatchCount".into(), number(cache.ttl_mismatch_count));
                }
            }
            (None, Some(_)) => {
                row.insert("cache".into(), Value::Null);
                row.insert("coldMisses".into(), 0.into());
            }
            (None, None) => {}
        }
        let mut sums = Map::new();
        for (key, value) in [("system", m.system), ("tools", m.tools), ("subagents", m.subagents), ("conversation", m.conversation), ("ttftMs", m.ttft_sum)] {
            sums.insert(key.into(), number(value));
        }
        row.insert("sums".into(), Value::Object(sums));
        let mut samples = Map::new();
        samples.insert("firstTokenMs".into(), Value::Array(sorted_ttft.iter().copied().map(number).collect()));
        row.insert("samples".into(), Value::Object(samples));
        chat_lines.push(ChatLine {
            row,
            avg_context,
            avg_first,
            turns: m.turns,
            title: entry.title.clone(),
            chat_id: entry.chat_id.clone(),
            bot_id: entry.bot_id.clone(),
            bot_name: entry.bot_name.clone(),
            ttft_turns,
        });
    }
    chat_lines.sort_by(|a, b| {
        desc(a.avg_context.unwrap_or(-1.0), b.avg_context.unwrap_or(-1.0))
            .then_with(|| desc(a.avg_first.unwrap_or(-1.0), b.avg_first.unwrap_or(-1.0)))
            .then_with(|| desc(a.turns, b.turns))
            .then_with(|| locale_compare(&a.title, &b.title))
    });
    let mut ttft_chats: Vec<&ChatLine> = chat_lines.iter().filter(|line| line.avg_first.is_some()).collect();
    ttft_chats.sort_by(|a, b| {
        asc(a.avg_first.unwrap_or(0.0), b.avg_first.unwrap_or(0.0))
            .then_with(|| locale_compare(&a.title, &b.title))
            .then_with(|| locale_compare(&a.chat_id, &b.chat_id))
    });
    let extreme = |line: &ChatLine| {
        let mut out = Map::new();
        out.insert("chatId".into(), line.chat_id.as_str().into());
        out.insert("title".into(), line.title.as_str().into());
        out.insert("botId".into(), line.bot_id.as_str().into());
        out.insert("botName".into(), line.bot_name.as_str().into());
        out.insert("avgFirstTokenMs".into(), line.avg_first.map_or(Value::Null, number));
        out.insert("ttftTurns".into(), number(line.ttft_turns));
        Value::Object(out)
    };
    let c = &ctx_totals;
    let ctx_total_sum = c.system + c.tools + c.subagents + c.conversation;
    let has_ctx_totals = c.context_turns > 0.0 && ctx_total_sum > 0.0;
    let sorted_all_ttft = sorted(&c.ttft);
    let all_ttft_turns = sorted_all_ttft.len() as f64;
    let ctx_avg = |value: f64| if has_ctx_totals { number(js::round(value / c.context_turns)) } else { Value::Null };
    let mut context = Map::new();
    context.insert("measuredChats".into(), number(chat_lines.len() as f64));
    context.insert("measuredTurns".into(), number(c.turns));
    context.insert("contextTurns".into(), number(c.context_turns));
    context.insert("avgContext".into(), if has_ctx_totals { number(js::round(ctx_total_sum / c.context_turns)) } else { Value::Null });
    context.insert("peakContext".into(), if has_ctx_totals { number(c.peak) } else { Value::Null });
    context.insert("system".into(), ctx_avg(c.system));
    context.insert("tools".into(), ctx_avg(c.tools));
    context.insert("subagents".into(), ctx_avg(c.subagents));
    context.insert("conversation".into(), ctx_avg(c.conversation));
    context.insert(
        "shares".into(),
        if has_ctx_totals {
            let mut shares = Map::new();
            for (key, value) in [("system", c.system), ("tools", c.tools), ("subagents", c.subagents), ("conversation", c.conversation)] {
                shares.insert(key.into(), number(value / ctx_total_sum));
            }
            Value::Object(shares)
        } else {
            Value::Null
        },
    );
    context
        .insert("overheadPct".into(), if has_ctx_totals { number(js::round((c.system + c.tools + c.subagents) / ctx_total_sum * 100.0)) } else { Value::Null });
    context.insert("overheadTokens".into(), ctx_avg(c.system + c.tools + c.subagents));
    context.insert("ttftTurns".into(), number(all_ttft_turns));
    context.insert("avgFirstTokenMs".into(), if all_ttft_turns > 0.0 { number(js::round(c.ttft_sum / all_ttft_turns)) } else { Value::Null });
    context.insert("p50FirstTokenMs".into(), median(&sorted_all_ttft).map_or(Value::Null, number));
    context.insert("p95FirstTokenMs".into(), percentile_sorted(&sorted_all_ttft, 95.0).map_or(Value::Null, number));
    context.insert("fastestChat".into(), ttft_chats.first().map_or(Value::Null, |line| extreme(line)));
    context.insert("slowestChat".into(), if ttft_chats.len() > 1 { ttft_chats.last().map_or(Value::Null, |line| extreme(line)) } else { Value::Null });
    if let Some(summary) = &cache_summary {
        context.insert("coldMisses".into(), number(summary.cold_misses));
        context.insert("ttlMismatchSessions".into(), number(summary.ttl_mismatch_sessions));
        if !summary.ttl_mismatches.is_empty() {
            context.insert("ttlMismatches".into(), Value::Array(summary.ttl_mismatches.clone()));
        }
    }
    let mut sums = Map::new();
    for (key, value) in [("system", c.system), ("tools", c.tools), ("subagents", c.subagents), ("conversation", c.conversation), ("ttftMs", c.ttft_sum)] {
        sums.insert(key.into(), number(value));
    }
    context.insert("sums".into(), Value::Object(sums));
    let mut samples = Map::new();
    samples.insert("firstTokenMs".into(), Value::Array(sorted_all_ttft.iter().copied().map(number).collect()));
    context.insert("samples".into(), Value::Object(samples));

    let mut models: Vec<Row> = by_model.into_values().collect();
    models.sort_by(order);
    let mut chats: Vec<&Row> = by_chat.values().filter(|row| row.total.api_priced > 0.0).collect();
    chats.sort_by(|a, b| desc(a.total.api_cost, b.total.api_cost).then_with(|| desc(a.total.turns, b.total.turns)));
    let top_chats: Vec<Value> = chats
        .into_iter()
        .take(10)
        .map(|row| {
            let mut json = row.to_json();
            let bot_id = row.head.iter().find(|(key, _)| *key == "botId").and_then(|(_, value)| value.as_str()).unwrap_or("");
            if let Some(map) = json.as_object_mut() {
                map.insert("botName".into(), bot_name(bot_id).into());
            }
            json
        })
        .collect();
    let mut seen = HashSet::new();
    let mut picker_bots: Vec<(String, String)> = Vec::new();
    for run in &every {
        let id = bot_id_of(run, &bot_of_chat);
        if !id.is_empty() && seen.insert(id.to_owned()) {
            picker_bots.push((id.to_owned(), bot_name(id)));
        }
    }
    picker_bots.sort_by(|a, b| locale_compare(&a.1, &b.1).then_with(|| locale_compare(&a.0, &b.0)));

    let mut tips: Vec<Value> = Vec::new();
    if let Some(summary) = cache_summary.as_ref().filter(|summary| summary.ttl_mismatch_sessions > 0.0) {
        let models: Vec<&str> = summary.ttl_mismatches.iter().take(3).map(|each| each.text("model").unwrap_or("")).collect();
        let mut tip = Map::new();
        tip.insert("kind".into(), "cache".into());
        tip.insert(
            "text".into(),
            format!(
                "{}{} a 1h prompt cache, but the provider only wrote 5m entries ({}).",
                js::number(summary.ttl_mismatch_sessions),
                if summary.ttl_mismatch_sessions == 1.0 { " session requested" } else { " sessions requested" },
                models.join(", "),
            )
            .into(),
        );
        tips.push(Value::Object(tip));
    }
    let bot_model_rows: Vec<&Row> = by_bot_model.values().collect();
    let model_rows: Vec<&Row> = models.iter().collect();
    // What each turn's tool definitions weighed and how they were loaded (`workspace.mjs recordToolSchema`).
    let tool_schemas: Vec<ToolSchema> = runs
        .iter()
        .filter(|run| tool_schema_tokens(run).is_some())
        .map(|run| {
            let schema = super::run::extra(run, "toolSchema");
            ToolSchema {
                tools: schema.number("tools"),
                tokens: schema.number("tokens").unwrap_or(0.0),
                loading: schema.text("loading").or_else(|| super::run::extra(run, "toolLoading").as_str()).map(str::to_owned),
                time: run.time,
            }
        })
        .collect();
    tips.extend(saving_tips(&bot_model_rows, &model_rows, &totals, &tool_schemas));

    let mut out = Map::new();
    out.insert("days".into(), custom.map_or(days, |range| js::round((range.to - range.from) as f64 / DAY as f64).max(1.0) as i64).into());
    if let (Some(range), Some(buckets)) = (custom, &buckets) {
        out.insert("range".into(), Range::to_json(range));
        out.insert("bucket".into(), buckets.unit.into());
    }
    out.insert("group".into(), group.into());
    if let Some(id) = &filters.bot_id {
        out.insert("botId".into(), id.as_str().into());
    }
    if let Some(id) = &filters.chat_id {
        out.insert("chatId".into(), id.as_str().into());
    }
    if let Some(billing) = &filters.billing {
        out.insert("billing".into(), billing.as_str().into());
    }
    let mut groups: Vec<Row> = by_group.into_values().collect();
    groups.sort_by(|a, b| locale_compare(a.head_text("key"), b.head_text("key")));
    out.insert("byGroup".into(), Value::Array(groups.iter().map(Row::to_json).collect()));
    out.insert("topChats".into(), Value::Array(top_chats));
    out.insert("tips".into(), Value::Array(tips));
    out.insert("totals".into(), totals.to_json());
    out.insert("byDay".into(), Value::Array(by_day.values().map(Row::to_json).collect()));
    out.insert("byModel".into(), Value::Array(models.iter().map(Row::to_json).collect()));
    let mut bots: Vec<Row> = by_bot.into_values().collect();
    bots.sort_by(order);
    out.insert("byBot".into(), Value::Array(bots.iter().map(Row::to_json).collect()));
    let mut harnesses: Vec<Row> = by_harness.into_values().collect();
    harnesses.sort_by(order);
    out.insert("byHarness".into(), Value::Array(harnesses.iter().map(Row::to_json).collect()));
    let mut sources: Vec<Row> = by_source.into_values().collect();
    sources.sort_by(|a, b| desc(a.total.turns, b.total.turns));
    out.insert("bySource".into(), Value::Array(sources.iter().map(Row::to_json).collect()));
    out.insert(
        "byHour".into(),
        Value::Array(
            by_hour
                .iter()
                .enumerate()
                .map(|(hour, (turns, tokens))| {
                    let mut each = Map::new();
                    each.insert("hour".into(), hour.into());
                    each.insert("turns".into(), number(*turns));
                    each.insert("tokens".into(), number(*tokens));
                    Value::Object(each)
                })
                .collect(),
        ),
    );
    out.insert("context".into(), Value::Object(context));
    out.insert("byChatContext".into(), Value::Array(chat_lines.into_iter().map(|line| Value::Object(line.row)).collect()));
    if !decision_calls.is_empty() {
        let calls: Vec<&Value> = decision_calls.iter().collect();
        if let Some(summary) = decision_summary(&calls) {
            out.insert("decisions".into(), summary);
        }
    }
    if let Some(only) = only {
        out.insert("harness".into(), only.into());
    }
    let mut ids: Vec<String> = Vec::new();
    for run in &every {
        let id = harness_of(run);
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let mut harness_list: Vec<(String, String)> = ids.into_iter().map(|id| (harness_label(&id), id)).collect();
    harness_list.sort_by(|a, b| locale_compare(&a.0, &b.0));
    out.insert(
        "harnesses".into(),
        Value::Array(
            harness_list
                .into_iter()
                .map(|(label, id)| {
                    let mut each = Map::new();
                    each.insert("id".into(), id.into());
                    each.insert("label".into(), label.into());
                    Value::Object(each)
                })
                .collect(),
        ),
    );
    out.insert(
        "bots".into(),
        Value::Array(
            picker_bots
                .into_iter()
                .map(|(id, name)| {
                    let mut each = Map::new();
                    each.insert("id".into(), id.into());
                    each.insert("name".into(), name.into());
                    Value::Object(each)
                })
                .collect(),
        ),
    );
    Ok(Value::Object(out))
}

/// Nearest-rank percentile on a pre-sorted ascending list, or nothing when empty.
pub fn percentile_sorted(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    if sorted.len() == 1 {
        return Some(js::round(sorted[0]));
    }
    let last = (sorted.len() - 1) as f64;
    let index = last.min(((p / 100.0 * sorted.len() as f64).ceil() - 1.0).max(0.0));
    Some(js::round(sorted[index as usize]))
}

/// The decision calls of a report's range: a custom range, or the last `days` calendar days in `time_zone`.
pub(crate) fn decision_calls_of(
    state: &State,
    custom: Option<Range>,
    days: i64,
    now: i64,
    time_zone: Option<&str>,
    billing: Option<&str>,
    bot_id: Option<&str>,
) -> Vec<Value> {
    let Some(all) = state.key("decisionCalls").as_array().filter(|all| !all.is_empty()) else { return Vec::new() };
    let keep = |call: &Value| {
        billing.is_none_or(|billing| call.filled("billing").unwrap_or("unknown") == billing) && bot_id.is_none_or(|bot| call.text("botId") == Some(bot))
    };
    let at = |call: &Value| call.number("at");
    if let Some(range) = custom {
        return all.iter().filter(|call| at(call).is_some_and(|at| at >= range.from as f64 && at < range.to as f64) && keep(call)).cloned().collect();
    }
    let keys = day_keys(days, now, time_zone);
    let earliest = (now - (days + 1) * DAY) as f64;
    all.iter()
        .filter(|call| at(call).is_some_and(|at| at >= earliest && at <= now as f64 && keys.contains(&day_key(at as i64, time_zone))) && keep(call))
        .cloned()
        .collect()
}
