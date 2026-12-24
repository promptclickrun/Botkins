//! `/cost` and the CSV (`usage.mjs` `costText`, `usageCsv`): plain text from the reports, never counted again.

use bk_base::{Json, Value, js, refuse, time};
use bk_state::State;

use super::{
    days::{custom_range, day_key, runs_between, usage_runs},
    filters::{BILLING_KINDS, Filters},
    ledger::{chat_usage, turn_row},
    report::{ReportOptions, decision_calls_of, usage_report},
    run::{harness_of, model_of, provider_of_run, run_api_cost, run_cost, usage_of},
    tips::{pct, usd_text},
};

fn label(kind: &str) -> &'static str {
    match kind {
        "plan" => "Plan",
        "api" => "API key",
        "credits" => "Copilot credits",
        "local" => "Local",
        _ => "Not recorded",
    }
}

/// `(n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M"` and its kin: a token count in a few characters.
fn short(n: f64) -> String {
    let strip = |text: String, zeros: bool| {
        if !text.contains('.') {
            return text;
        }
        let kept = if zeros { text.trim_end_matches('0').trim_end_matches('.') } else { text.strip_suffix(".0").unwrap_or(&text) };
        kept.to_owned()
    };
    if n >= 1e6 {
        format!("{}M", strip(js::fixed(n / 1e6, 2), true))
    } else if n >= 1e3 {
        format!("{}k", strip(js::fixed(n / 1e3, if n >= 1e5 { 0 } else { 1 }), false))
    } else {
        js::number(js::round(n))
    }
}

fn api_text(value: Option<f64>) -> String {
    value.map_or_else(|| "–".to_owned(), usd_text)
}

fn credits_words(v: f64) -> String {
    format!("{} credits", js::grouped(js::round(v * 10.0) / 10.0))
}

fn turns_word(n: f64) -> String {
    format!("{} {}", js::number(n), if n == 1.0 { "turn" } else { "turns" })
}

/// Each billing kind of a total on its own line: what it was charged, or its API price. Never added together.
fn billing_lines(totals: &Value) -> Vec<String> {
    let billing = totals.at("billing");
    BILLING_KINDS
        .iter()
        .filter_map(|kind| {
            let k = billing.get(*kind).filter(|k| k.number("turns").is_some_and(|turns| turns != 0.0))?;
            let turns = k.number("turns").unwrap_or(0.0);
            let credits = k.number("aiCredits").unwrap_or(0.0);
            let spend = if *kind == "credits" && credits != 0.0 {
                format!("{} ({})", credits_words(credits), usd_text(k.number("cost").unwrap_or(0.0)))
            } else if *kind == "api" && k.number("priced").is_some_and(|priced| priced != 0.0) {
                format!("{} billed", usd_text(k.number("cost").unwrap_or(0.0)))
            } else if *kind == "local" {
                "nothing charged".to_owned()
            } else if *kind == "plan" {
                "covered by the plan".to_owned()
            } else {
                String::new()
            };
            let priced = k.number("apiPriced").is_some_and(|priced| priced != 0.0);
            Some(format!(
                "  {}: {} · {} API price{}",
                label(kind),
                turns_word(turns),
                api_text(priced.then(|| k.number("apiCost").unwrap_or(0.0))),
                if spend.is_empty() { String::new() } else { format!(" · {spend}") },
            ))
        })
        .collect()
}

fn tokens_line(t: &Value) -> String {
    let n = |key: &str| t.number(key).unwrap_or(0.0);
    let cached = t.number("cacheHitRate").map_or(String::new(), |rate| format!(" ({} cached)", pct(rate)));
    format!("{} in{} · {} out", short(n("input") + n("cacheRead") + n("cacheWrite")), cached, short(n("output")))
}

fn turn_line(row: &Value) -> String {
    let n = |key: &str| row.number(key).unwrap_or(0.0);
    format!(
        "{} in · {} out{} · {} API{}",
        short(n("input") + n("cacheRead") + n("cacheWrite")),
        short(n("output")),
        row.number("cacheHitRate").map_or(String::new(), |rate| format!(" · {} cached", pct(rate))),
        api_text(row.number("apiCost")),
        if bk_base::json::truthy(row.at("speed")) { " ⚡" } else { "" },
    )
}

/// Decision routing in one sentence: its calls, their API price, and the estimated saving.
pub fn decision_line(d: &Value) -> String {
    let n = |key: &str| d.number(key).unwrap_or(0.0);
    let saved = if n("savedPriced") != 0.0 { usd_text(n("routingSavedUsd")) } else { "–".to_owned() };
    let mut out = format!(
        "Decision routing: {} {} at {} API price; {} {} avoided, an estimated {} tokens and {} saved{}.",
        js::number(n("calls")),
        if n("calls") == 1.0 { "call" } else { "calls" },
        api_text((n("apiPriced") != 0.0).then(|| n("apiCost"))),
        js::number(n("avoided")),
        if n("avoided") == 1.0 { "turn" } else { "turns" },
        short(n("routingSavedTokens")),
        saved,
        if n("savedUnpriced") != 0.0 { format!(" ({} unpriced)", js::number(n("savedUnpriced"))) } else { String::new() },
    );
    // Botkins Router ("model-router-v1"): routed turns, saved against the frontier pool model.
    let router = d.at("bySurface").at("router");
    let r = |key: &str| router.number(key).unwrap_or(0.0);
    let routed = if r("routedTurns") != 0.0 { r("routedTurns") } else { r("calls") };
    if routed != 0.0 {
        out.push_str(&format!(
            " Botkins Router: {} {}, an estimated {} saved; {} kept their plan without a decision call, {} kept it on a decision timeout, {} unhealthy models skipped, {} fallbacks to Single.",
            js::number(routed),
            if routed == 1.0 { "routed turn" } else { "routed turns" },
            if r("savedPriced") != 0.0 { usd_text(r("routingSavedUsd")) } else { "–".to_owned() },
            js::number(r("keptPlan")),
            js::number(r("keptOnTimeout")),
            js::number(r("healthSkipped")),
            js::number(r("healthFallbacks")),
        ));
    }
    out
}

/// What `/cost` is asked.
pub struct CostAsk<'a> {
    pub chat_id: &'a str,
    /// The turn to show as "this turn" when it has usage (else the chat's newest finished one).
    pub run_id: Option<&'a str>,
    /// "" (this turn and this chat), "turns" (the last 20 turns of the chat), or "day" | "week" | "month" (the workspace).
    pub form: &'a str,
    pub now: i64,
    pub time_zone: Option<&'a str>,
}

/// What `/cost` answers, as plain text.
pub fn cost_text(state: &State, ask: &CostAsk) -> bk_base::Result<String> {
    let word = js::trim(ask.form).to_lowercase();
    if matches!(word.as_str(), "day" | "today" | "week" | "month") {
        let days = match word.as_str() {
            "week" => 7,
            "month" => 30,
            _ => 1,
        };
        let mut options = ReportOptions::at(ask.now);
        options.days = days;
        options.time_zone = ask.time_zone;
        let report = usage_report(state, &options)?;
        let t = report.at("totals");
        let n = |key: &str| t.number(key).unwrap_or(0.0);
        let head = format!("{}, every chat: {}.", if days == 1 { "Today".to_owned() } else { format!("The last {days} days") }, turns_word(n("turns")));
        if n("turns") == 0.0 {
            return Ok(head);
        }
        let mut lines = vec![
            head,
            format!(
                "API price of all turns: {}{}.",
                api_text((n("apiPriced") != 0.0).then(|| n("apiCost"))),
                if n("apiPriced") < n("turns") {
                    format!(" ({} of {} turns priced)", js::number(n("apiPriced")), js::number(n("turns")))
                } else {
                    String::new()
                },
            ),
            format!("Tokens: {}.", tokens_line(t)),
        ];
        if n("cacheSaved") > 0.0 {
            lines.push(format!("Saved by the cache: {}.", usd_text(n("cacheSaved"))));
        }
        if report.has("decisions") {
            lines.push(decision_line(report.at("decisions")));
        }
        lines.push("By billing:".to_owned());
        lines.extend(billing_lines(t));
        let bots = report.list("byBot");
        if !bots.is_empty() {
            let mut priced: Vec<&Value> = bots.iter().filter(|bot| bot.number("apiPriced").is_some_and(|priced| priced != 0.0)).collect();
            priced.sort_by(|a, b| {
                let by = b.number("apiCost").unwrap_or(0.0) - a.number("apiCost").unwrap_or(0.0);
                if by == 0.0 { std::cmp::Ordering::Equal } else { by.total_cmp(&0.0) }
            });
            let top: Vec<String> =
                priced.iter().take(3).map(|bot| format!("{} {}", bot.text("name").unwrap_or(""), usd_text(bot.number("apiCost").unwrap_or(0.0)))).collect();
            lines.push(format!("Top bots: {}.", top.join(", ")));
        }
        return Ok(lines.join("\n"));
    }
    if !word.is_empty() && word != "turns" {
        refuse!("Use /cost, /cost turns, or /cost day, week or month.");
    }
    let usage = chat_usage(state, ask.chat_id, Some(20.0)).filter(|usage| usage.at("totals").number("turns").is_some_and(|turns| turns != 0.0));
    let Some(usage) = usage else { return Ok("No finished turns in this chat yet, so there is nothing to price.".to_owned()) };
    let t = usage.at("totals");
    let total_turns = t.number("turns").unwrap_or(0.0);
    if word == "turns" {
        let rows = usage.list("turns");
        let mut lines = vec![format!("The last {} of this chat, newest first:", turns_word(rows.len() as f64))];
        for (at, row) in rows.iter().enumerate() {
            lines.push(format!(
                "{}. {} · {} · {}",
                js::number(total_turns - at as f64),
                row.text("model").unwrap_or(""),
                label(row.text("billing").unwrap_or("")),
                turn_line(row)
            ));
        }
        if total_turns > rows.len() as f64 {
            lines.push(format!("Showing {} of {} turns. All of them are on the Usage page.", rows.len(), js::number(total_turns)));
        }
        return Ok(lines.join("\n"));
    }
    let run =
        ask.run_id.and_then(|id| state.runs().iter().find(|run| run.id == id && run.chat_id == ask.chat_id && run.usage.is_some() && run.status != "Working"));
    let latest = run.map_or_else(|| usage.at("latest").clone(), |run| turn_row(run, Some(state)));
    let n = |key: &str| t.number(key).unwrap_or(0.0);
    let requests = latest.number("requests").filter(|requests| *requests != 0.0);
    let mut lines = vec![
        format!(
            "This turn · {} · {}: {}{}.",
            latest.text("model").unwrap_or(""),
            label(latest.text("billing").unwrap_or("")),
            turn_line(&latest),
            requests.map_or(String::new(), |requests| format!(" · {} {}", js::number(requests), if requests == 1.0 { "request" } else { "requests" })),
        ),
        format!(
            "This chat · {}: {} · {} API price{}.",
            turns_word(total_turns),
            tokens_line(t),
            api_text((n("apiPriced") != 0.0).then(|| n("apiCost"))),
            if n("apiPriced") != 0.0 && n("apiPriced") < total_turns {
                format!(" ({} of {} turns priced)", js::number(n("apiPriced")), js::number(total_turns))
            } else {
                String::new()
            },
        ),
    ];
    if n("cacheSaved") > 0.0 {
        lines.push(format!("Saved by the cache: {}.", usd_text(n("cacheSaved"))));
    }
    let kinds = t.at("billing").as_object().map_or(0, |billing| billing.len());
    let by_billing = billing_lines(t);
    if kinds > 1 {
        lines.push("By billing (never added together):".to_owned());
        lines.extend(by_billing);
    } else {
        lines.extend(by_billing.into_iter().map(|line| format!("Billing:{}", js::slice(&line, 1, js::len(&line)))));
    }
    lines.push("API price is the provider's public list price for the same tokens. A model with no known price shows –.".to_owned());
    Ok(lines.join("\n"))
}

/// A cell of the CSV: a number as it is, text quoted when it has to be and guarded against spreadsheet formulas.
fn cell(value: &Value) -> String {
    if let Value::Number(number) = value {
        return js::number(number.as_f64().unwrap_or(f64::NAN));
    }
    let mut text = if value.is_null() { String::new() } else { js::string(value) };
    if text.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        text.insert(0, '\'');
    }
    if text.contains(['"', ',', '\n', '\r', '\'']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text }
}

fn at(value: Option<f64>) -> Value {
    value.map_or(Value::Null, bk_base::json::number)
}

/// What a CSV is asked.
pub struct CsvAsk<'a> {
    pub days: i64,
    pub now: i64,
    pub time_zone: Option<&'a str>,
    pub harness: Option<&'a str>,
    pub range: Option<&'a Value>,
}

/// One CSV row per turn in the range, of one harness with `harness`. Decision-model calls follow, one row each,
/// with status "decision": the kind, and the estimated saving of the turn it let Botkins skip.
pub fn usage_csv(state: &State, ask: &CsvAsk) -> bk_base::Result<String> {
    let mut narrow = Filters::default();
    narrow.harness = ask.harness;
    let only = narrow.check()?.harness;
    let custom = custom_range(ask.range, ask.now)?;
    let header = [
        "time",
        "date",
        "bot",
        "chat",
        "title",
        "status",
        "trigger",
        "model",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cost",
        "duration_ms",
        "provider",
        "cache_write_tokens",
        "harness",
        "billing",
        "api_cost",
        "speed",
        "decision_kind",
        "estimated_saved_tokens",
        "estimated_saved_usd",
    ];
    let mut rows: Vec<Vec<Value>> = vec![header.iter().map(|name| Value::from(*name)).collect()];
    let mut runs = match custom {
        Some(range) => runs_between(state, range.from, range.to),
        None => usage_runs(state, ask.days, ask.now, ask.time_zone),
    };
    runs.sort_by_key(|run| run.time);
    let zone = ask.time_zone;
    for run in runs {
        if only.as_deref().is_some_and(|only| harness_of(run) != only) {
            continue;
        }
        let chat = state.chat(&run.chat_id).filter(|_| !run.chat_id.is_empty());
        let bot_id = chat.map(|chat| chat.bot_id.as_str()).filter(|id| !id.is_empty()).or(run.bot_id.as_deref());
        let u = usage_of(run);
        let trigger = match super::run::extra(run, "trigger") {
            Value::Null => {
                if bk_base::json::truthy(super::run::extra(run, "upkeep")) {
                    Value::from("upkeep")
                } else {
                    Value::from("manual")
                }
            }
            other => other.clone(),
        };
        rows.push(vec![
            time::iso(run.time).into(),
            day_key(run.time, zone).into(),
            bot_id.and_then(|id| state.bot(id)).map_or("", |bot| bot.name.as_str()).into(),
            chat.and_then(|chat| chat.title.as_deref()).unwrap_or("").into(),
            run.title.as_deref().map_or(Value::Null, Value::from),
            run.status.as_str().into(),
            trigger,
            model_of(run).into(),
            u.at("input").clone(),
            u.at("output").clone(),
            u.at("cacheRead").clone(),
            at(run_cost(run)),
            u.at("durationMs").clone(),
            provider_of_run(run).into(),
            u.at("cacheWrite").clone(),
            harness_of(run).into(),
            u.at("billing").clone(),
            at(run_api_cost(run)),
            u.at("speed").clone(),
            "".into(),
            "".into(),
            "".into(),
        ]);
    }
    if only.is_none() {
        let mut calls: Vec<Value> = match custom {
            Some(range) => state
                .key("decisionCalls")
                .as_array()
                .map_or(&[][..], Vec::as_slice)
                .iter()
                .filter(|call| call.number("at").is_some_and(|at| at >= range.from as f64 && at < range.to as f64))
                .cloned()
                .collect(),
            None => decision_calls_of(state, None, ask.days, ask.now, zone, None, None),
        };
        calls.sort_by(|a, b| a.number("at").unwrap_or(0.0).total_cmp(&b.number("at").unwrap_or(0.0)));
        for c in &calls {
            let when = c.number("at").unwrap_or(0.0) as i64;
            let or = |key: &str, otherwise: Value| if c.at(key).is_null() { otherwise } else { c.at(key).clone() };
            let avoided = bk_base::json::truthy(c.at("avoided"));
            rows.push(vec![
                time::iso(when).into(),
                day_key(when, zone).into(),
                c.text("botId").and_then(|id| state.bot(id)).map_or("", |bot| bot.name.as_str()).into(),
                "".into(),
                format!("Decision model · {}", crate::util::text_of(c.at("kind"))).into(),
                "decision".into(),
                or("surface", "".into()),
                or("model", "".into()),
                or("input", 0.into()),
                or("output", 0.into()),
                "".into(),
                at(c.number("cost")),
                or("durationMs", "".into()),
                or("provider", "".into()),
                "".into(),
                "".into(),
                or("billing", "".into()),
                at(c.number("apiCost")),
                "".into(),
                c.at("kind").clone(),
                if avoided { or("savedTokens", 0.into()) } else { "".into() },
                if avoided { at(c.number("savedUsd")) } else { "".into() },
            ]);
        }
    }
    let mut text = rows.iter().map(|row| row.iter().map(cell).collect::<Vec<_>>().join(",")).collect::<Vec<_>>().join("\n");
    text.push('\n');
    Ok(text)
}
