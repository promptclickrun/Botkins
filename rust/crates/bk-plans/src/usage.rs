//! Each connected model provider's plan and what is left of its limits. Follows
//! `desktop/desktop/providerusage.mjs`.
//!
//! Every number here was said by the provider's own tool, with the sign-in that tool already has:
//! Claude Code's `get_usage`, the Codex app server's `account/rateLimits/read`, and the Copilot
//! runtime's `account.getQuota`. Nothing in this file is a default and nothing may become one: a
//! value the provider didn't state is left out, and a limit without a percent is shown without a
//! bar. No token, email or account id is read into an answer, kept in the file or logged.
//!
//! One entry, as the window and a paired phone get it:
//! `{ provider, name, plan?, account?, limits: [...], credits?, note?, source?, updatedAt?, error? }`.
//! A limit is `{ id, label, percentRemaining?, percentUsed?, resetAt?, primary?, window?, model?,
//! used?, limit?, unit?, unlimited? }`. Times are milliseconds since 1970.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use parking_lot::Mutex;
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::{files::write_atomic, registry::Providers};

/// The name of the call and of the capability.
pub const PROVIDER_USAGE: &str = "provider-usage-v1";
/// The capability of redeeming a banked reset.
pub const CHATGPT_BANKED_RESETS: &str = "chatgpt-banked-resets-v1";
/// What redeeming a banked reset can come to.
pub const RESET_CREDIT_OUTCOMES: [&str; 4] = ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"];
const RESET_CREDIT_TYPES: [&str; 2] = ["codexRateLimits", "unknown"];
const RESET_CREDIT_STATUSES: [&str; 4] = ["available", "redeeming", "redeemed", "unknown"];
const MAX_RESET_CREDITS: usize = 50;

/// `typeof value === "number" && Number.isFinite(value)`.
fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn round(value: f64) -> f64 {
    js::round(value * 10.0) / 10.0
}

/// A percentage between 0 and 100 with one decimal, or none for anything that isn't a number.
fn percent(value: &Value) -> Option<f64> {
    let parsed = match value.as_str() {
        Some(text) if !js::trim(text).is_empty() => number(&json::number(js::parse_number(text))),
        _ => number(value),
    };
    parsed.map(|n| round(n.clamp(0.0, 100.0)))
}

/// A text with something in it, trimmed and cut to `most` characters.
fn text(value: &Value, most: usize) -> Option<String> {
    let text = value.as_str().map(js::trim).filter(|text| !text.is_empty())?;
    Some(js::head(text, most).to_owned())
}

fn slug(value: &str) -> String {
    let lower = value.to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('-');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    js::head(&out, 40).to_owned()
}

fn words(value: &str) -> String {
    js::trim(&value.replace(['_', '-'], " ")).to_owned()
}

fn capital(value: &str) -> String {
    let mut chars = value.chars();
    chars.next().map_or_else(String::new, |first| first.to_uppercase().collect::<String>() + chars.as_str())
}

/// Milliseconds since 1970 from a date as a provider writes one: ISO text, seconds or milliseconds.
pub fn instant(value: &Value) -> Option<i64> {
    if let Some(text) = value.as_str() {
        if js::trim(text).is_empty() {
            return None;
        }
        return bk_base::time::parse(text).or_else(|| spelled_date(js::trim(text))).filter(|time| *time > 0);
    }
    let n = number(value).filter(|n| *n > 0.0)?;
    // Seconds reach this size in the year 5138; milliseconds passed it in 1973.
    Some(js::round(if n < 1e11 { n * 1000.0 } else { n }) as i64)
}

/// A date written with the month's name ("Fri, 02 Jan 2026 03:04:05 GMT", "Jan 2 2026"), which `Date.parse` also reads.
/// Without a zone it is local time, as it is for `Date.parse`.
fn spelled_date(text: &str) -> Option<i64> {
    // A year alone, or a year and month, is the first of it in UTC.
    let digits = |part: &str, count: usize| part.len() == count && part.bytes().all(|byte| byte.is_ascii_digit());
    match text.split_once('-') {
        None if digits(text, 4) => return bk_base::time::parse(&format!("{text}-01-01")),
        Some((year, month)) if digits(year, 4) && digits(month, 2) => return bk_base::time::parse(&format!("{text}-01")),
        _ => {}
    }
    static SPELLED: OnceLock<Regex> = OnceLock::new();
    let pattern = SPELLED.get_or_init(|| {
        Regex::new(
            r"^(?:[A-Za-z]{3,9},?\s+)?(?:([0-9]{1,2})\s+([A-Za-z]{3,9})|([A-Za-z]{3,9})\s+([0-9]{1,2})),?\s+([0-9]{4})(?:\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?\s*(?:(GMT|UTC|Z)|([+-])([0-9]{2}):?([0-9]{2}))?$",
        )
        .expect("a fixed pattern")
    });
    let found = pattern.captures(text)?;
    let (day, month) = match (found.get(1), found.get(2)) {
        (Some(day), Some(month)) => (day.as_str(), month.as_str()),
        _ => (found.get(4)?.as_str(), found.get(3)?.as_str()),
    };
    let names = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let month = month.get(..3)?.to_ascii_lowercase();
    let number = names.iter().position(|name| *name == month)? + 1;
    let at = |index: usize| found.get(index).map_or("00", |part| part.as_str());
    let zone = match (found.get(9), found.get(10)) {
        (Some(_), _) => "Z".to_owned(),
        (None, Some(sign)) => format!("{}{}:{}", sign.as_str(), at(11), at(12)),
        _ => String::new(),
    };
    let iso = format!("{}-{number:02}-{:0>2}T{:0>2}:{}:{}{zone}", &found[5], day, at(6), at(7), at(8));
    bk_base::time::parse(&iso)
}

fn put_number(map: &mut Map, key: &str, value: f64) {
    map.put(key, json::number(value));
}

/// Banked reset credits without the fields nobody asked for or any identifier beyond a credit's id.
pub fn sanitize_reset_credits(raw: &Value) -> Option<Value> {
    if !raw.is_object() && !raw.is_array() {
        return None;
    }
    let count = raw.at("availableCount");
    let count = match count.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::trim(text).bytes().all(|b| b.is_ascii_digit()) => Some(js::parse_number(text)),
        _ => number(count),
    };
    let available = count.filter(|count| *count >= 0.0)?.floor();
    let mut credits: Option<Vec<Value>> = None;
    if let Some(items) = raw.at("credits").as_array() {
        let mut kept: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for item in items {
            if kept.len() >= MAX_RESET_CREDITS {
                break;
            }
            if !item.is_object() {
                continue;
            }
            let Some(id) = text(item.at("id"), 200) else { continue };
            if seen.contains(&id) {
                continue;
            }
            seen.push(id.clone());
            let mut credit = Map::new();
            credit.put("id", id);
            credit.put("resetType", item.text("resetType").filter(|kind| RESET_CREDIT_TYPES.contains(kind)).unwrap_or("unknown"));
            credit.put("status", item.text("status").filter(|status| RESET_CREDIT_STATUSES.contains(status)).unwrap_or("unknown"));
            if let Some(granted) = instant(item.at("grantedAt")) {
                credit.put("grantedAt", granted);
            }
            if let Some(expires) = instant(item.at("expiresAt")) {
                credit.put("expiresAt", expires);
            }
            if let Some(title) = text(item.at("title"), 120) {
                credit.put("title", title);
            }
            if let Some(description) = text(item.at("description"), 300) {
                credit.put("description", description);
            }
            kept.push(Value::Object(credit));
        }
        credits = Some(kept);
    }
    let mut out = Map::new();
    put_number(&mut out, "availableCount", available);
    if let Some(credits) = credits.filter(|credits| !credits.is_empty()) {
        out.put("credits", credits);
    }
    Some(Value::Object(out))
}

// ---- Claude ----

/// A Claude plan's name from what Claude Code says about the sign-in (`claude auth status --json`):
/// `subscriptionType` ("max") and, where there is one, `planTier` ("max_20x").
pub fn claude_plan(subscription_type: &Value, plan_tier: &Value) -> String {
    let subscription = js::trim(&nullish(subscription_type).to_lowercase()).to_owned();
    let base = match subscription.as_str() {
        "pro" => "Claude Pro".to_owned(),
        "max" => "Claude Max".to_owned(),
        "team" => "Claude Team".to_owned(),
        "enterprise" => "Claude Enterprise".to_owned(),
        "free" => "Claude Free".to_owned(),
        "" => "Claude plan".to_owned(),
        other => format!("Claude {}", capital(other)),
    };
    let tier = nullish(plan_tier).to_lowercase();
    let times = regex::Regex::new(r"(?:^|_)([0-9]{1,3})x$").expect("a fixed pattern").captures(&tier).map(|found| found[1].to_owned());
    match times {
        Some(times) => format!("{base} {times}x"),
        None => base,
    }
}

/// `String(value ?? "")`.
fn nullish(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// What Claude Code's `get_usage` reply says about the plan's limits. `utilization` is the percent
/// of a window that is used. A window Anthropic doesn't report (null) is left out.
pub fn claude_usage(reply: &Value) -> Result<Value> {
    if !reply.is_object() && !reply.is_array() {
        return Err(Error::new("Claude Code didn't say anything about usage."));
    }
    let limits = reply.at("rate_limits").is_object().then(|| reply.at("rate_limits"));
    // Claude Code says so itself when plan limits don't apply (an API key, Bedrock, Vertex).
    let Some(limits) = limits.filter(|_| !reply.no("rate_limits_available")) else {
        return Ok(if bk_base::json::truthy(reply.at("subscription_type")) {
            json!({ "account": "subscription", "limits": [], "note": "Anthropic didn't report this plan's limits." })
        } else {
            json!({ "account": "api-key", "limits": [] })
        });
    };
    let mut out: Vec<Value> = Vec::new();
    let mut add = |id: &str, label: &str, window: &str, entry: &Value, model: Option<&str>| {
        if !entry.is_object() || out.iter().any(|limit| limit.text("id") == Some(id)) {
            return;
        }
        let used = percent(entry.at("utilization"));
        let reset = instant(entry.at("resets_at"));
        if used.is_none() && reset.is_none() {
            return;
        }
        let mut limit = Map::new();
        limit.put("id", id);
        limit.put("label", label);
        limit.put("window", window);
        if let Some(used) = used {
            put_number(&mut limit, "percentUsed", used);
        }
        if let Some(reset) = reset {
            limit.put("resetAt", reset);
        }
        if let Some(model) = model {
            limit.put("model", model);
        }
        out.push(Value::Object(limit));
    };
    let scoped: Vec<&Value> =
        limits.at("model_scoped").as_array().map(|rows| rows.iter().filter(|row| text(row.at("display_name"), 80).is_some()).collect()).unwrap_or_default();
    let per_model = !scoped.is_empty() || bk_base::json::truthy(limits.at("seven_day_opus")) || bk_base::json::truthy(limits.at("seven_day_sonnet"));
    add("session", "5-hour session", "session", limits.at("five_hour"), None);
    add("weekly", if per_model { "Weekly, all models" } else { "Weekly" }, "week", limits.at("seven_day"), None);
    for row in scoped {
        let model = text(row.at("display_name"), 40).unwrap_or_default();
        add(&format!("weekly-{}", slug(&model)), &format!("Weekly, {model}"), "week", row, Some(&model));
    }
    add("weekly-opus", "Weekly, Opus", "week", limits.at("seven_day_opus"), Some("Opus"));
    add("weekly-sonnet", "Weekly, Sonnet", "week", limits.at("seven_day_sonnet"), Some("Sonnet"));
    // Paid extra usage has a monthly cap of its own. Its amounts are left out: only the percent is unambiguous.
    if limits.at("extra_usage").yes("is_enabled") {
        add("extra", "Extra usage", "month", &json!({ "utilization": limits.at("extra_usage").at("utilization") }), None);
    }
    Ok(json!({ "account": "subscription", "limits": out }))
}

// ---- ChatGPT (Codex) ----

/// A Codex limit window by its length in minutes: its id, label and, for the usual ones, its kind.
fn codex_window(minutes: &Value) -> Option<(String, String, Option<&'static str>)> {
    let m = number(minutes).filter(|m| *m > 0.0)?;
    Some(if m == 300.0 {
        ("session".into(), "5-hour session".into(), Some("session"))
    } else if m == 10080.0 {
        ("weekly".into(), "Weekly".into(), Some("week"))
    } else if (40320.0..=44640.0).contains(&m) {
        ("monthly".into(), "Monthly".into(), Some("month"))
    } else if m == 1440.0 {
        ("daily".into(), "Daily".into(), None)
    } else if m % 1440.0 == 0.0 {
        let days = js::number(m / 1440.0);
        (format!("{days}-day"), format!("{days}-day window"), None)
    } else if m % 60.0 == 0.0 {
        let hours = js::number(m / 60.0);
        (format!("{hours}-hour"), format!("{hours}-hour window"), None)
    } else {
        let minutes = js::number(m);
        (format!("{minutes}-minute"), format!("{minutes}-minute window"), None)
    })
}

/// What the Codex app server's `account/rateLimits/read` says: up to two windows per limit, each
/// with the percent used, its length and when it resets; more limits by id where a model is
/// counted by itself; and a bought credit balance.
pub fn codex_usage(reply: &Value) -> Result<Value> {
    let main = reply.at("rateLimits");
    if !main.is_object() {
        return Err(Error::new("Codex didn't say anything about limits."));
    }
    let mut out: Vec<Value> = Vec::new();
    let mut take = |snapshot: &Value, model: Option<&str>| {
        for key in ["primary", "secondary"] {
            let window = snapshot.at(key);
            if !window.is_object() {
                continue;
            }
            let used = percent(window.at("usedPercent"));
            let reset = instant(window.at("resetsAt"));
            if used.is_none() && reset.is_none() {
                continue;
            }
            let (named_id, named_label, kind) = codex_window(window.at("windowDurationMins"))
                .unwrap_or_else(|| (key.to_owned(), if key == "primary" { "Usage limit".to_owned() } else { "Second usage limit".to_owned() }, None));
            let id = match model {
                Some(model) => format!("{named_id}-{}", slug(model)),
                None => named_id,
            };
            if out.iter().any(|limit| limit.text("id") == Some(id.as_str())) {
                continue;
            }
            let mut limit = Map::new();
            limit.put("id", id);
            limit.put(
                "label",
                match model {
                    Some(model) => format!("{named_label}, {model}"),
                    None => named_label,
                },
            );
            if let Some(kind) = kind {
                limit.put("window", kind);
            }
            if let Some(used) = used {
                put_number(&mut limit, "percentUsed", used);
            }
            if let Some(reset) = reset {
                limit.put("resetAt", reset);
            }
            if let Some(model) = model {
                limit.put("model", model);
            }
            out.push(Value::Object(limit));
        }
    };
    take(main, None);
    if let Some(others) = reply.at("rateLimitsByLimitId").as_object() {
        for (id, snapshot) in others {
            if !snapshot.is_object() || Some(id.as_str()) == main.text("limitId") {
                continue;
            }
            let model = text(snapshot.at("limitName"), 40).unwrap_or_else(|| js::head(&words(id), 40).to_owned());
            take(snapshot, Some(&model));
        }
    }
    let credits = main.at("credits");
    let balance = if credits.yes("hasCredits") && !credits.yes("unlimited") { js::to_number(credits.at("balance")) } else { f64::NAN };
    let reset_credits = sanitize_reset_credits(reply.at("rateLimitResetCredits"));
    let mut result = Map::new();
    result.put("account", "subscription");
    if let Some(plan) = text(main.at("planType"), 40) {
        result.put("planType", plan);
    }
    if let Some(allowed) = reply.flag("ordinaryUsageAllowed") {
        result.put("ordinaryUsageAllowed", allowed);
    }
    result.put("limits", out);
    if balance.is_finite() && balance >= 0.0 {
        let mut credit = Map::new();
        credit.put("label", "Credits");
        put_number(&mut credit, "amount", js::round(balance * 100.0) / 100.0);
        credit.put("unit", "credits");
        result.put("credits", Value::Object(credit));
    }
    if let Some(reset_credits) = reset_credits {
        result.put("resetCredits", reset_credits);
    }
    Ok(Value::Object(result))
}

// ---- GitHub Copilot ----

/// A Copilot plan's name from the signed-in account's `copilot_plan`, or none when it has none.
pub fn copilot_plan(value: &Value) -> Option<String> {
    let plan = js::trim(&nullish(value).to_lowercase()).to_owned();
    if plan.is_empty() {
        return None;
    }
    Some(match plan.as_str() {
        "free" => "GitHub Copilot Free".to_owned(),
        "individual" => "GitHub Copilot Pro".to_owned(),
        "individual_pro" => "GitHub Copilot Pro+".to_owned(),
        "business" => "GitHub Copilot Business".to_owned(),
        "enterprise" => "GitHub Copilot Enterprise".to_owned(),
        other => format!("GitHub Copilot {}", js::head(&capital(&words(other)), 40)),
    })
}

const COPILOT_QUOTAS: [(&str, &str, &str); 3] =
    [("premium_interactions", "premium", "Premium requests"), ("chat", "chat", "Chat"), ("completions", "completions", "Code completions")];

/// What the Copilot runtime's `account.getQuota` says, with the signed-in account (`copilotUser` of
/// `account.getCurrentAuth`) for the plan and the month's reset date.
///
/// A quota's own `resetDate` is the time of the call when GitHub gives no reset for it, so it only
/// counts when it lies ahead; the account's `quota_reset_date_utc` is taken first.
pub fn copilot_usage(quota: &Value, user: &Value, now: i64) -> Result<Value> {
    let Some(snapshots) = quota.at("quotaSnapshots").as_object() else {
        return Err(Error::new("GitHub Copilot didn't say anything about its quota."));
    };
    let monthly = instant(user.at("quota_reset_date_utc")).or_else(|| instant(user.at("quota_reset_date")));
    let mut others: Vec<&String> = snapshots.keys().filter(|key| !COPILOT_QUOTAS.iter().any(|(known, _, _)| known == key)).collect();
    others.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let keys: Vec<&str> = COPILOT_QUOTAS.iter().map(|(key, _, _)| *key).chain(others.into_iter().map(String::as_str)).collect();
    let mut out: Vec<Value> = Vec::new();
    for key in keys {
        let snapshot = snapshots.get(key).unwrap_or(&Value::Null);
        if !snapshot.is_object() || snapshot.no("hasQuota") {
            continue;
        }
        let (id, label) = match COPILOT_QUOTAS.iter().find(|(known, _, _)| *known == key) {
            Some((_, id, label)) => ((*id).to_owned(), (*label).to_owned()),
            None => (slug(key), js::head(&capital(&words(key)), 60).to_owned()),
        };
        if id.is_empty() {
            continue;
        }
        let mut limit = Map::new();
        if snapshot.yes("isUnlimitedEntitlement") {
            limit.put("id", id);
            limit.put("label", label);
            limit.put("window", "month");
            limit.put("unlimited", true);
            out.push(Value::Object(limit));
            continue;
        }
        let remaining = percent(snapshot.at("remainingPercentage"));
        let most = snapshot.at("entitlementRequests");
        let most = number(most).filter(|n| *n > 0.0).map(|_| most.clone());
        let used = most.as_ref().and(number(snapshot.at("usedRequests")).filter(|n| *n >= 0.0).map(|_| snapshot.at("usedRequests").clone()));
        if remaining.is_none() && most.is_none() {
            continue;
        }
        let own = instant(snapshot.at("resetDate"));
        let reset = monthly.or_else(|| own.filter(|own| *own > now + 60_000));
        limit.put("id", id);
        limit.put("label", label);
        limit.put("window", "month");
        if let Some(remaining) = remaining {
            put_number(&mut limit, "percentRemaining", remaining);
        }
        if let Some(reset) = reset {
            limit.put("resetAt", reset);
        }
        if let Some(used) = used {
            limit.put("used", used);
            limit.put("limit", most.unwrap_or(Value::Null));
            limit.put("unit", if snapshot.yes("tokenBasedBilling") { "credits" } else { "requests" });
        }
        out.push(Value::Object(limit));
    }
    let mut result = Map::new();
    result.put("account", "subscription");
    if let Some(plan) = copilot_plan(user.at("copilot_plan")) {
        result.put("plan", plan);
    }
    result.put("limits", out);
    Ok(Value::Object(result))
}

// ---- The common shape ----

/// A provider's answer in the one shape every screen reads. Anything that isn't a real value is
/// left out, both percents are filled in from whichever was given, a reset time that has passed
/// is dropped, and one limit is marked `primary`: of the limits that count every model, the one
/// with the least left (the weekly one when two have the same).
pub fn normalize_usage(raw: &Value, now: i64) -> Value {
    let mut limits: Vec<Map> = Vec::new();
    for item in raw.at("limits").as_array().map(Vec::as_slice).unwrap_or_default() {
        let (Some(id), Some(label)) = (text(item.at("id"), 60), text(item.at("label"), 80)) else { continue };
        if limits.iter().any(|limit| limit.text("id") == Some(id.as_str())) {
            continue;
        }
        let unlimited = item.yes("unlimited");
        let mut remaining = if unlimited { None } else { percent(item.at("percentRemaining")) };
        let mut used = if unlimited { None } else { percent(item.at("percentUsed")) };
        if remaining.is_none()
            && let Some(used) = used
        {
            remaining = Some(round(100.0 - used));
        }
        if let Some(remaining) = remaining {
            used = Some(round(100.0 - remaining));
        }
        let reset = instant(item.at("resetAt"));
        let most = item.at("limit");
        let most = number(most).filter(|n| *n > 0.0).map(|_| most.clone());
        let count = most.as_ref().and(number(item.at("used")).filter(|n| *n >= 0.0).map(|_| item.at("used").clone()));
        let model = text(item.at("model"), 40);
        let mut limit = Map::new();
        limit.put("id", id);
        limit.put("label", label);
        if let Some(remaining) = remaining {
            put_number(&mut limit, "percentRemaining", remaining);
            if let Some(used) = used {
                put_number(&mut limit, "percentUsed", used);
            }
        }
        if let Some(reset) = reset.filter(|reset| *reset > now) {
            limit.put("resetAt", reset);
        }
        if let Some(window) = item.text("window").filter(|window| ["session", "week", "month"].contains(window)) {
            limit.put("window", window);
        }
        if let Some(model) = model {
            limit.put("model", model);
        }
        if let (Some(count), Some(most)) = (count, most) {
            limit.put("used", count);
            limit.put("limit", most);
            if let Some(unit) = item.text("unit").filter(|unit| ["requests", "credits"].contains(unit)) {
                limit.put("unit", unit);
            }
        }
        if unlimited {
            limit.put("unlimited", true);
        }
        limits.push(limit);
    }
    let rank = |window: Option<&str>| match window {
        Some("week") => 0,
        Some("session") => 1,
        Some("month") => 2,
        _ => 3,
    };
    let mut candidates: Vec<usize> = (0..limits.len()).filter(|index| limits[*index].has("percentRemaining") && !limits[*index].has("model")).collect();
    candidates.sort_by(|a, b| {
        let left = |index: &usize| limits[*index].at("percentRemaining").as_f64().unwrap_or(0.0);
        left(a).partial_cmp(&left(b)).unwrap_or(std::cmp::Ordering::Equal).then(rank(limits[*a].text("window")).cmp(&rank(limits[*b].text("window"))))
    });
    if let Some(first) = candidates.first() {
        limits[*first].put("primary", true);
    }
    let mut out = Map::new();
    if let Some(plan) = text(raw.at("plan"), 60) {
        out.put("plan", plan);
    }
    if let Some(account) = raw.text("account").filter(|account| *account == "subscription" || *account == "api-key") {
        out.put("account", account);
    }
    if let Some(allowed) = raw.flag("ordinaryUsageAllowed") {
        out.put("ordinaryUsageAllowed", allowed);
    }
    out.put("limits", limits.into_iter().map(Value::Object).collect::<Vec<_>>());
    if let Some(amount) = number(raw.at("credits").at("amount")).filter(|amount| *amount >= 0.0)
        && let Some(label) = text(raw.at("credits").at("label"), 40)
    {
        let mut credits = Map::new();
        credits.put("label", label);
        put_number(&mut credits, "amount", amount);
        credits.put("unit", text(raw.at("credits").at("unit"), 20).unwrap_or_else(|| "credits".to_owned()));
        out.put("credits", Value::Object(credits));
    }
    if let Some(reset_credits) = sanitize_reset_credits(raw.at("resetCredits")) {
        out.put("resetCredits", reset_credits);
    }
    if let Some(note) = text(raw.at("note"), 200) {
        out.put("note", note);
    }
    if let Some(source) = text(raw.at("source"), 60) {
        out.put("source", source);
    }
    Value::Object(out)
}

/// Whose numbers these are, without keeping who that is: a short digest of the signed-in account.
fn who_of(status: &Value) -> String {
    let digest = Sha256::digest(format!("{}\n{}", nullish(status.at("account")), nullish(status.at("plan"))).as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..12].to_owned()
}

#[derive(Clone, Default)]
struct Entry {
    value: Option<Value>,
    updated_at: Option<i64>,
    who: String,
    checked_at: i64,
    error: Option<String>,
    loading: Option<watch::Receiver<bool>>,
}

/// How a [`ProviderUsage`] is timed.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    /// An answer older than this is read again in the background when asked for.
    pub fresh_ms: i64,
    /// The least time between two reads of one provider, also when a refresh is asked for.
    pub again_ms: i64,
    /// How long a call waits for a provider before it answers without it.
    pub wait_ms: u64,
}

impl Default for Timing {
    fn default() -> Self {
        Self { fresh_ms: 120_000, again_ms: 10_000, wait_ms: 25_000 }
    }
}

/// Reads every connected provider's usage, remembers the answers (in `file`, so there is something
/// to show the moment the app opens, with its age) and reads again when they are old.
pub struct ProviderUsage {
    providers: Arc<Providers>,
    file: Option<PathBuf>,
    timing: Timing,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    changed: Arc<dyn Fn() + Send + Sync>,
    entries: Mutex<HashMap<String, Entry>>,
}

impl ProviderUsage {
    /// `file` is where the last answers are kept; without one they are kept for this run only.
    pub fn new(
        providers: Arc<Providers>,
        file: Option<PathBuf>,
        timing: Timing,
        now: Arc<dyn Fn() -> i64 + Send + Sync>,
        changed: Arc<dyn Fn() + Send + Sync>,
    ) -> Arc<Self> {
        let mut entries = HashMap::new();
        if let Some(saved) = file.as_ref().and_then(|file| crate::files::read_json(file)).and_then(|saved| saved.as_object().cloned()) {
            for (id, entry) in saved {
                let Some(updated_at) = instant(entry.at("updatedAt")) else { continue };
                let Some(who) = entry.text("who") else { continue };
                // Read through the same checks as a fresh answer; never asked about at once (checkedAt 0).
                entries.insert(
                    id,
                    Entry {
                        value: Some(normalize_usage(entry.at("value"), 0)),
                        updated_at: Some(updated_at),
                        who: who.to_owned(),
                        checked_at: 0,
                        ..Entry::default()
                    },
                );
            }
        }
        Arc::new(Self { providers, file, timing, now, changed, entries: Mutex::new(entries) })
    }

    fn save(&self, entries: &HashMap<String, Entry>) {
        let Some(file) = &self.file else { return };
        let mut kept = Map::new();
        let mut ids: Vec<&String> = entries.keys().collect();
        ids.sort();
        for id in ids {
            let entry = &entries[id];
            if let (Some(value), Some(updated)) = (&entry.value, entry.updated_at) {
                kept.put(id, json!({ "value": value, "updatedAt": updated, "who": entry.who }));
            }
        }
        if let Some(dir) = file.parent() {
            let _ = crate::files::private_dir(dir);
        }
        // Kept for this run when the file can't be written.
        let _ = write_atomic(file, js::stringify_indented(&Value::Object(kept), 2).as_bytes());
    }

    /// Forgets what one provider said (or all), after a sign-in, a sign-out or a switch.
    pub fn forget(&self, id: Option<&str>) {
        let mut entries = self.entries.lock();
        match id {
            Some(id) => {
                entries.remove(id);
            }
            None => entries.clear(),
        }
        self.save(&entries);
    }

    /// Whether a provider's numbers are old enough to be read again behind something else, and nobody reads them now.
    fn is_due(&self, entry: Option<&Entry>) -> bool {
        entry.is_none_or(|entry| entry.loading.is_none() && (self.now)() - entry.checked_at >= self.timing.fresh_ms)
    }

    /// Asks one provider now. Everyone who asks while it is being read shares the one read.
    fn read(self: &Arc<Self>, status: &Value) -> Option<watch::Receiver<bool>> {
        self.read_when(status, false)
    }

    /// The same, only when the numbers are due if `due` says so: nothing when they aren't.
    fn read_when(self: &Arc<Self>, status: &Value, due: bool) -> Option<watch::Receiver<bool>> {
        let id = status.text("id")?.to_owned();
        let provider = self.providers.require(&id).ok()?.clone();
        let who = who_of(status);
        let started = (self.now)();
        let (done, loading) = watch::channel(false);
        {
            let mut entries = self.entries.lock();
            if due && !self.is_due(entries.get(&id)) {
                return None;
            }
            let entry = entries.entry(id.clone()).or_default();
            if let Some(loading) = &entry.loading {
                return Some(loading.clone());
            }
            entry.loading = Some(loading.clone());
        }
        let me = self.clone();
        tokio::spawn(async move {
            let answer = provider.usage().await;
            let mut entries = me.entries.lock();
            let now = (me.now)();
            if let Some(entry) = entries.get_mut(&id) {
                match answer {
                    Ok(raw) => {
                        let raw = raw.unwrap_or_else(|| json!({ "limits": [], "note": format!("{} doesn't report plan limits.", provider.name()) }));
                        entry.value = Some(normalize_usage(&raw, now));
                        entry.updated_at = Some(now);
                        entry.who = who;
                        entry.error = None;
                    }
                    Err(error) => {
                        let message = js::trim(&regex::Regex::new(r"\s+").expect("a fixed pattern").replace_all(error.message(), " ")).to_owned();
                        let message = js::head(&message, 200).to_owned();
                        tracing::warn!("{} usage: {}", provider.name(), message);
                        let tidy = message.trim_end_matches(['.', '!']);
                        entry.error = Some(if message.is_empty() {
                            format!("Couldn't read {}'s limits.", provider.name())
                        } else {
                            format!("Couldn't read {}'s limits: {tidy}.", provider.name())
                        });
                    }
                }
                entry.checked_at = started.max(now);
                entry.loading = None;
            }
            me.save(&entries);
            drop(entries);
            let _ = done.send(true);
        });
        Some(loading)
    }

    /// Every provider that is switched on and connected, with its plan and limits. Without
    /// `refresh` the answer is what is known (a provider never asked is asked first), and an old
    /// answer is read again behind it; with `refresh` every provider is read again now.
    pub async fn list(self: &Arc<Self>, refresh: bool) -> Vec<Value> {
        let statuses: Vec<Value> =
            self.providers.statuses(false).await.into_iter().filter(|status| status.truthy("enabled") && status.truthy("connected")).collect();
        crate::join::all(
            statuses
                .iter()
                .map(|status| async {
                    let id = status.text("id").unwrap_or_default().to_owned();
                    let mut entry = self.entries.lock().get(&id).cloned();
                    // Another account's numbers are nobody's to show.
                    if entry.as_ref().is_some_and(|entry| entry.value.is_some() && entry.who != who_of(status)) {
                        self.entries.lock().remove(&id);
                        entry = None;
                    }
                    let age = (self.now)() - entry.as_ref().map_or(0, |entry| entry.checked_at);
                    if refresh || entry.as_ref().is_none_or(|entry| entry.value.is_none()) {
                        if (entry.as_ref().is_some_and(|entry| entry.loading.is_some()) || age >= self.timing.again_ms)
                            && let Some(mut loading) = self.read(status)
                        {
                            let arrived = tokio::time::timeout(Duration::from_millis(self.timing.wait_ms), loading.wait_for(|done| *done)).await.is_ok();
                            if !arrived {
                                let changed = self.changed.clone();
                                tokio::spawn(async move {
                                    let _ = loading.wait_for(|done| *done).await;
                                    changed();
                                });
                            }
                        }
                    } else if age >= self.timing.fresh_ms
                        && let Some(mut loading) = self.read(status)
                    {
                        let changed = self.changed.clone();
                        tokio::spawn(async move {
                            let _ = loading.wait_for(|done| *done).await;
                            changed();
                        });
                    }
                    self.view(status)
                })
                .collect(),
        )
        .await
    }

    /// A turn on this provider ended, so its numbers moved: they are read again behind it, at most once every `fresh_ms`. Nothing
    /// waits for this, and a provider that is off or signed out is never read.
    pub async fn turn_ended(self: &Arc<Self>, id: &str) {
        if !self.is_due(self.entries.lock().get(id)) {
            return;
        }
        let Ok(Some(status)) = self.providers.status_of(id).await else { return };
        if !status.truthy("enabled") || !status.truthy("connected") {
            return;
        }
        if let Some(mut loading) = self.read_when(&status, true) {
            let _ = loading.wait_for(|done| *done).await;
            (self.changed)();
        }
    }

    /// Forces a fresh read of one provider right after something that changes it (redeeming a
    /// banked reset credit), bypassing the time between reads and notifying listeners.
    pub async fn refresh_one(self: &Arc<Self>, id: &str) -> Result<Option<Value>> {
        let Some(status) = self.providers.status_of(id).await? else { return Ok(None) };
        if !status.truthy("enabled") || !status.truthy("connected") {
            return Ok(None);
        }
        let held = self.entries.lock().get(id).cloned();
        if held.as_ref().is_some_and(|entry| entry.value.is_some() && entry.who != who_of(&status)) {
            self.entries.lock().remove(id);
        }
        let pending = self.entries.lock().get(id).and_then(|entry| entry.loading.clone());
        if let Some(mut pending) = pending {
            let _ = pending.wait_for(|done| *done).await;
        }
        if let Some(mut loading) = self.read(&status) {
            let _ = loading.wait_for(|done| *done).await;
        }
        (self.changed)();
        Ok(Some(self.view(&status)))
    }

    /// One provider's entry as it is known now, without asking.
    pub fn view(&self, status: &Value) -> Value {
        let entry = self.entries.lock().get(status.text("id").unwrap_or_default()).cloned().unwrap_or_default();
        let now = (self.now)();
        let value = entry.value.clone().unwrap_or_else(|| json!({ "limits": [] }));
        let mut out = Map::new();
        out.put("provider", status.at("id").clone());
        out.put("name", status.at("name").clone());
        if let Some(fields) = value.as_object() {
            out.extend(fields.clone());
        }
        // A window that has reset since it was read no longer says when.
        let limits: Vec<Value> = value
            .list("limits")
            .iter()
            .map(|limit| match limit.get("resetAt").and_then(Value::as_i64) {
                Some(reset) if reset <= now => {
                    let mut rest = limit.clone();
                    rest.drop_field("resetAt");
                    rest
                }
                _ => limit.clone(),
            })
            .collect();
        out.put("limits", limits);
        if entry.value.is_some()
            && let Some(updated) = entry.updated_at
        {
            out.put("updatedAt", updated);
        }
        if let Some(error) = &entry.error {
            out.put("error", error.as_str());
        } else if entry.value.is_none() && entry.loading.is_some() {
            out.put("error", format!("{} hasn't answered yet.", status.text("name").unwrap_or_default()));
        }
        Value::Object(out)
    }
}

/// The time now, for the usual use.
pub fn clock() -> Arc<dyn Fn() -> i64 + Send + Sync> {
    Arc::new(now_ms)
}
