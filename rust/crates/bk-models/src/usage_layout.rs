//! The Usage export's own layout (`src/shared/usageExport.ts` and what it uses of `usageView.ts`, which
//! JavaScript runs compiled as `generated/usage-export-doc.mjs`): the request checked, the file's name, the
//! table of each tab and the page. The page's style and the provider marks are that file's own text.

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js, json::truthy, time};

use crate::{
    usage_export::{ExportLayout, HtmlParts},
    util::locale_compare,
};

const STYLE: &str = include_str!("usage_layout/style.css");
static MARKS: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("usage_layout/marks.json")).expect("the marks are JSON"));

/// The tabs of the Usage screen, in their order.
const TABS: [(&str, &str); 7] = [
    ("overview", "Overview"),
    ("context", "Context"),
    ("harnesses", "Harnesses"),
    ("models", "Models"),
    ("bots", "Bots"),
    ("activity", "Activity"),
    ("limits", "Plans & limits"),
];
const TOTALS_HEAD: [&str; 17] = [
    "turns",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "cache_hit_rate",
    "cost_usd",
    "ai_credits",
    "median_turn_ms",
    "median_first_token_ms",
    "median_first_prompt_tokens",
    "median_tool_schema_tokens",
    "tools_per_turn",
    "finished",
    "failed",
    "stopped",
    "interrupted",
];
const SPARE: [&str; 8] = ["#BB6776", "#70834B", "#548376", "#E5484D", "#C847E0", "#14B8A6", "#EF6F2E", "#5B5FE6"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NONE: &str = "\u{2014}";
const DASH: &str = "\u{2013}";
const DOT: &str = " \u{b7} ";

/// The layout the computer's own window has.
pub struct UsageDocument;

impl ExportLayout for UsageDocument {
    fn check_request(&self, request: &Value) -> Result<Value, String> {
        check_request(request)
    }

    fn name(&self, checked: &Value) -> String {
        let format = checked.text("format").unwrap_or_default();
        let range = checked.at("range");
        let span = if truthy(range) { format!("{}-to-{}", stamp(range.at("from")), stamp(range.at("to"))) } else { format!("{}d", text(checked.at("days"))) };
        let tab = checked.text("tab").unwrap_or_default();
        let what = if checked.text("scope") == Some("full") {
            "full".to_owned()
        } else {
            match checked.filled("harness") {
                Some(harness) => format!("{tab}-{harness}"),
                None => tab.to_owned(),
            }
        };
        let shape = if format == "csv" { String::new() } else { format!("-{}", checked.text("orientation").unwrap_or("landscape")) };
        format!("botkins-usage-{span}-{what}{shape}.{format}")
    }

    fn tab_csv(&self, report: &Value, tab: &str, limits: &[Value]) -> String {
        tab_csv(report, tab, limits)
    }

    fn html(&self, parts: &HtmlParts<'_>) -> String {
        page(parts)
    }

    fn width(&self, checked: &Value) -> u32 {
        if checked.text("orientation") == Some("portrait") { 390 } else { 1120 }
    }
}

// ── the request ─────────────────────────────────────────────────────────────────────────────────

fn check_request(value: &Value) -> Result<Value, String> {
    let refuse = |why: &str| Err(why.to_owned());
    if !value.is_object() {
        return refuse("Choose what to export.");
    }
    if !value.number("days").is_some_and(|days| [1.0, 7.0, 30.0, 90.0].contains(&days)) {
        return refuse("Choose today, 7, 30 or 90 days.");
    }
    let Some(tab) = value.text("tab").filter(|tab| TABS.iter().any(|(id, _)| id == tab)) else {
        return refuse("Choose a tab to export.");
    };
    let Some(scope) = value.text("scope").filter(|scope| matches!(*scope, "view" | "full")) else {
        return refuse("Choose this view or the full report.");
    };
    let Some(format) = value.text("format").filter(|format| matches!(*format, "csv" | "png" | "html")) else {
        return refuse("Choose CSV, PNG or HTML.");
    };
    // Nothing, null and "" are no choice; anything else has to be an id.
    let chosen = |key: &str, ok: fn(&str) -> bool| match value.at(key) {
        Value::Null => true,
        Value::String(text) => text.is_empty() || ok(text),
        _ => false,
    };
    let harness_id = |text: &str| {
        let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
        text.len() <= 64 && text.chars().next().is_some_and(plain) && text.chars().all(|c| plain(c) || c == '-')
    };
    if !chosen("harness", harness_id) {
        return refuse("Choose a harness.");
    }
    let bot_id = |text: &str| js::len(text) <= 200 && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'));
    if !chosen("botId", bot_id) {
        return refuse("Choose a bot.");
    }
    if value.has("orientation") && !matches!(value.text("orientation"), Some("portrait" | "landscape")) {
        return refuse("Choose portrait or landscape.");
    }
    let range = value.at("range");
    if !range.is_null() {
        let ends = range.number("from").zip(range.number("to"));
        if !ends.is_some_and(|(from, to)| to > from) {
            return refuse("Choose a start and an end.");
        }
    }
    let mut out = Map::new();
    if truthy(range) {
        let mut ends = Map::new();
        ends.insert("from".into(), range.at("from").clone());
        ends.insert("to".into(), range.at("to").clone());
        out.insert("range".into(), Value::Object(ends));
    }
    out.insert("days".into(), value.at("days").clone());
    for (key, chosen) in [("tab", tab), ("scope", scope), ("format", format)] {
        out.insert(key.into(), chosen.into());
    }
    if scope == "view" {
        for key in ["harness", "botId"] {
            if let Some(chosen) = value.filled(key) {
                out.insert(key.into(), chosen.into());
            }
        }
    }
    if format != "csv" {
        out.insert("orientation".into(), value.text("orientation").unwrap_or("landscape").into());
    }
    if value.yes("dark") {
        out.insert("dark".into(), true.into());
    }
    Ok(Value::Object(out))
}

// ── values as JavaScript writes them ────────────────────────────────────────────────────────────

/// `String(value ?? "")`.
fn text(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// The field as a number, or not a number.
fn n(value: &Value, key: &str) -> f64 {
    value.number(key).unwrap_or(f64::NAN)
}

/// A field that is compared with `!== null`: one that isn't there is not null.
fn not_null(value: &Value, key: &str) -> bool {
    !(value.has(key) && value.at(key).is_null())
}

/// `Math.max(first, …)`: one that is not a number makes the whole not a number.
fn max_of(first: f64, rest: impl IntoIterator<Item = f64>) -> f64 {
    rest.into_iter().fold(first, |most, each| if most.is_nan() || each.is_nan() { f64::NAN } else { most.max(each) })
}

/// A share in percent, as `value.key + "%"` writes it also when the field isn't there.
fn percent_of(value: &Value, key: &str) -> String {
    if value.has(key) { format!("{}%", text(value.at(key))) } else { "undefined%".to_owned() }
}

fn esc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn tokens(value: f64) -> String {
    if value >= 1e6 {
        format!("{}M", js::fixed(value / 1e6, usize::from(value < 1e7)))
    } else if value >= 1e3 {
        format!("{}K", js::fixed(value / 1e3, usize::from(value < 1e4)))
    } else {
        js::number(js::round(value))
    }
}

fn money(value: f64) -> String {
    if value > 0.0 && value < 0.01 { "<$0.01".to_owned() } else { format!("${}", js::fixed(value, if value >= 100.0 { 0 } else { 2 })) }
}

fn percent(rate: f64) -> String {
    if rate > 0.0 && rate < 0.01 { "<1%".to_owned() } else { format!("{}%", js::number(js::round(rate * 100.0))) }
}

fn count(value: f64) -> String {
    js::grouped(js::round(value))
}

fn duration(value: &Value) -> String {
    let Some(ms) = value.as_f64() else { return NONE.to_owned() };
    if ms < 1e3 {
        format!("{} ms", js::number(js::round(ms)))
    } else if ms < 6e4 {
        format!("{} s", js::fixed(ms / 1e3, usize::from(ms < 1e4)))
    } else {
        format!("{} min", js::fixed(ms / 6e4, 1))
    }
}

fn rate(totals: &Value) -> String {
    totals.number("cacheHitRate").map_or_else(|| NONE.to_owned(), percent)
}

fn cost(totals: &Value) -> String {
    if totals.truthy("priced") { money(n(totals, "cost")) } else { NONE.to_owned() }
}

fn cost_per_turn(totals: &Value) -> String {
    if totals.truthy("priced") { money(n(totals, "cost") / n(totals, "priced")) } else { NONE.to_owned() }
}

fn clean_share(totals: &Value) -> String {
    let performance = totals.at("performance");
    if !truthy(performance) {
        return NONE.to_owned();
    }
    let all = n(performance, "finished") + n(performance, "failed") + n(performance, "stopped") + n(performance, "interrupted");
    if all != 0.0 && !all.is_nan() { percent(n(performance, "finished") / all) } else { NONE.to_owned() }
}

fn tools_per_turn(totals: &Value) -> String {
    totals.at("performance").number("toolsPerTurn").map_or_else(|| NONE.to_owned(), |each| js::fixed(each, 1))
}

fn context_tokens(value: &Value) -> String {
    let Some(value) = value.as_f64().filter(|value| *value > 0.0) else { return "0".to_owned() };
    let rounded = js::round(value);
    if rounded < 1e3 {
        return js::number(rounded);
    }
    let (of, unit) = if rounded < 999_950.0 { (1e3, "k") } else { (1e6, "M") };
    let written = js::fixed(rounded / of, 1);
    format!("{}{unit}", written.strip_suffix(".0").unwrap_or(&written))
}

/// The wait for the first token, short.
fn ttft(value: &Value) -> String {
    let Some(ms) = value.as_f64().filter(|ms| *ms >= 0.0) else { return DASH.to_owned() };
    let rounded = js::round(ms);
    if rounded < 1e3 {
        return format!("{}ms", js::number(rounded));
    }
    if rounded < 9950.0 {
        return format!("{}s", js::fixed(rounded / 1e3, 1));
    }
    if rounded < 59_950.0 {
        let written = js::fixed(rounded / 1e3, 1);
        return format!("{}s", written.strip_suffix(".0").unwrap_or(&written));
    }
    let total = js::round(rounded / 1e3);
    let (minutes, seconds) = ((total / 60.0).floor(), total % 60.0);
    if seconds > 0.0 { format!("{}m {}s", js::number(minutes), js::number(seconds)) } else { format!("{}m", js::number(minutes)) }
}

/// "Dec 21" of a "2026-12-21".
fn day_label(date: &str) -> String {
    let mut parts = date.split('-').map(|part| part.parse::<usize>().ok());
    match (parts.next().flatten(), parts.next().flatten(), parts.next().flatten()) {
        (Some(_), Some(month @ 1..=12), Some(day @ 1..=31)) => format!("{} {day}", MONTHS[month - 1]),
        _ => "Invalid Date".to_owned(),
    }
}

fn clock(hour: f64) -> (f64, &'static str) {
    let half = if hour < 12.0 { "AM" } else { "PM" };
    let shown = if hour == 0.0 {
        12.0
    } else if hour <= 12.0 {
        hour
    } else {
        hour - 12.0
    };
    (shown, half)
}

fn bucket_label(key: &str) -> String {
    if !key.contains('T') {
        return day_label(key);
    }
    let (shown, half) = clock(js::parse_number(js::slice(key, 11, 13)));
    format!("{} {half}", js::number(shown))
}

fn hour_label(hour: f64) -> String {
    let (shown, half) = clock(hour);
    format!("{}{}", js::number(shown), if half == "AM" { "a" } else { "p" })
}

/// A moment on this computer's own clock.
struct Local {
    year: i16,
    month: usize,
    day: i8,
    hour: i8,
    minute: i8,
}

impl Local {
    fn of(at: f64) -> Self {
        let at = time::in_zone(at as i64, None);
        Self { year: at.year(), month: at.month().unsigned_abs().into(), day: at.day(), hour: at.hour(), minute: at.minute() }
    }

    /// "Dec 21"
    fn date(&self) -> String {
        format!("{} {}", MONTHS[self.month.clamp(1, 12) - 1], self.day)
    }

    /// "9:05 PM"
    fn time(&self) -> String {
        let shown = match self.hour % 12 {
            0 => 12,
            hour => hour,
        };
        format!("{shown}:{:02} {}", self.minute, if self.hour < 12 { "AM" } else { "PM" })
    }
}

fn stamp(at: &Value) -> String {
    let local = Local::of(at.as_f64().unwrap_or(f64::NAN));
    format!("{}{:02}{:02}-{:02}{:02}", local.year, local.month, local.day, local.hour, local.minute)
}

fn range_label(range: &Value) -> String {
    let (from, to) = (Local::of(n(range, "from")), Local::of(n(range, "to")));
    if (from.year, from.month, from.day) == (to.year, to.month, to.day) {
        format!("{}, {} {DASH} {}", from.date(), from.time(), to.time())
    } else {
        format!("{}, {} {DASH} {}, {}", from.date(), from.time(), to.date(), to.time())
    }
}

// ── colors and marks ────────────────────────────────────────────────────────────────────────────

fn alias(id: &str) -> &str {
    match id {
        "claudeAgent" | "anthropic" => "claude",
        "openai" | "chatgpt" => "codex",
        "github" => "copilot",
        other => other,
    }
}

fn spare(key: &str) -> &'static str {
    let mut unit = [0u16; 2];
    let hash = key.chars().fold(7u64, |sum, c| (sum * 31 + u64::from(c.encode_utf16(&mut unit)[0])) & 0xffff_ffff);
    SPARE[(hash % SPARE.len() as u64) as usize]
}

fn brand_color(id: &str) -> &'static str {
    match if id.is_empty() { "unknown" } else { alias(id) } {
        "botkins" => "#A83519",
        "claude" => "#D97757",
        "codex" => "#10A37F",
        "copilot" => "#8534F3",
        "pi" => "#3B6FD8",
        "opencode" => "#6B6560",
        "grok" => "#3D3D3D",
        "kiro" => "#9046FF",
        "cursor" => "#4A4A4A",
        "antigravity" => "#4285F4",
        "fx" => "#E8A945",
        "openrouter" => "#6467F2",
        "foundry" => "#0078D4",
        "openai-api" => "#5B7083",
        "unknown" => "#9A9A98",
        key => spare(key),
    }
}

fn mark_svg(id: &str, size: u32, color: &str, label: &str) -> String {
    let mark = MARKS.at(id);
    if id.is_empty() || mark.is_null() {
        let shown = [label, id, "?"].into_iter().find(|each| !each.is_empty()).unwrap_or("?");
        let initial: String = js::trim(shown).chars().next().map(|c| c.to_uppercase().collect()).unwrap_or_default();
        return format!("<span class=\"mk tile\" style=\"width:{size}px;height:{size}px;background:{color}\">{}</span>", esc(&initial));
    }
    let paths: String = mark
        .list("paths")
        .iter()
        .map(|path| {
            let fill = path.filled("fill").map(|fill| format!(" fill=\"{fill}\"")).unwrap_or_default();
            let rule = if path.truthy("evenOdd") { " fill-rule=\"evenodd\" clip-rule=\"evenodd\"" } else { "" };
            format!("<path d=\"{}\"{fill}{rule}/>", path.text("d").unwrap_or_default())
        })
        .collect();
    format!(
        "<svg class=\"mk\" width=\"{size}\" height=\"{size}\" viewBox=\"{}\" fill=\"{}\" aria-hidden=\"true\">{paths}</svg>",
        mark.text("viewBox").unwrap_or_default(),
        mark.text("fill").unwrap_or("currentColor")
    )
}

// ── the tables ──────────────────────────────────────────────────────────────────────────────────

fn cell(value: &Value) -> String {
    if let Value::Number(number) = value {
        return js::number(js::round(number.as_f64().unwrap_or(f64::NAN) * 1e6) / 1e6);
    }
    let mut written = text(value);
    if written.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        written.insert(0, '\'');
    }
    if written.contains(['"', ',', '\n', '\r', '\'']) { format!("\"{}\"", written.replace('"', "\"\"")) } else { written }
}

fn csv_of(rows: &[Vec<Value>]) -> String {
    let lines: Vec<String> = rows.iter().map(|row| row.iter().map(cell).collect::<Vec<_>>().join(",")).collect();
    lines.join("\n") + "\n"
}

/// The field when it is a number, else an empty cell.
fn num(value: &Value, key: &str) -> Value {
    let field = value.at(key);
    if field.is_number() { field.clone() } else { "".into() }
}

/// A sum as a cell. As in JavaScript, null counts as nothing and a missing one makes it "NaN".
fn sum(value: &Value, first: &str, second: &str) -> Value {
    let part = |key: &str| if value.has(key) { js::to_number(value.at(key)) } else { f64::NAN };
    let all = part(first) + part(second);
    if all.is_nan() { "NaN".into() } else { bk_base::json::number(all) }
}

fn totals_cells(t: &Value) -> Vec<Value> {
    let performance = t.at("performance");
    let kept = |value: &Value| if truthy(value) { value.clone() } else { "".into() };
    let mut cells: Vec<Value> = ["turns", "input", "output", "cacheRead", "cacheWrite"].iter().map(|key| t.at(key).clone()).collect();
    cells.push(num(t, "cacheHitRate"));
    cells.push(if t.truthy("priced") { t.at("cost").clone() } else { "".into() });
    cells.push(kept(t.at("aiCredits")));
    for key in ["medianMs", "firstTokenMs", "firstPromptTokens", "toolSchemaTokens", "toolsPerTurn"] {
        cells.push(num(performance, key));
    }
    cells.extend(["finished", "failed", "stopped", "interrupted"].iter().map(|key| performance.at(key).clone()));
    cells
}

fn head(first: &[&str], totals: usize) -> Vec<Value> {
    first.iter().chain(&TOTALS_HEAD[..totals]).map(|each| Value::from(*each)).collect()
}

/// The chats, the fullest context first.
fn by_context(report: &Value) -> Vec<&Value> {
    let amount = |row: &Value, key: &str| row.number(key).unwrap_or(-1.0);
    let down = |a: f64, b: f64| b.partial_cmp(&a).unwrap_or(std::cmp::Ordering::Equal);
    let mut rows: Vec<&Value> = report.list("byChatContext").iter().collect();
    rows.sort_by(|a, b| {
        down(amount(a, "avgContext"), amount(b, "avgContext"))
            .then_with(|| down(amount(a, "peakContext"), amount(b, "peakContext")))
            .then_with(|| down(n(a, "turns"), n(b, "turns")))
            .then_with(|| locale_compare(&text(a.at("title")), &text(b.at("title"))))
            .then_with(|| locale_compare(&text(a.at("chatId")), &text(b.at("chatId"))))
    });
    rows
}

fn tab_csv(report: &Value, tab: &str, limits: &[Value]) -> String {
    let with_totals = |first: &[&str], list: &str, keys: &[&str]| {
        let mut rows = vec![head(first, TOTALS_HEAD.len())];
        for row in report.list(list) {
            let mut cells: Vec<Value> = keys.iter().map(|key| row.at(key).clone()).collect();
            cells.extend(totals_cells(row));
            rows.push(cells);
        }
        csv_of(&rows)
    };
    match tab {
        "overview" => {
            let mut rows = vec![head(&["date"], 8)];
            for day in report.list("byDay") {
                let mut cells = vec![day.at("date").clone()];
                cells.extend(totals_cells(day).into_iter().take(8));
                rows.push(cells);
            }
            csv_of(&rows)
        }
        "context" => {
            let names = [
                "chat",
                "bot",
                "turns",
                "avg_context_tokens",
                "peak_context_tokens",
                "system_tokens",
                "tools_tokens",
                "subagents_tokens",
                "conversation_tokens",
                "overhead_pct",
                "avg_ttft_ms",
                "p50_ttft_ms",
            ];
            let mut rows = vec![names.iter().map(|each| Value::from(*each)).collect::<Vec<_>>()];
            for row in by_context(report) {
                let mut cells: Vec<Value> = ["title", "botName", "turns"].iter().map(|key| row.at(key).clone()).collect();
                for key in ["avgContext", "peakContext", "system", "tools", "subagents", "conversation", "overheadPct", "avgFirstTokenMs", "p50FirstTokenMs"] {
                    cells.push(num(row, key));
                }
                rows.push(cells);
            }
            csv_of(&rows)
        }
        "harnesses" => with_totals(&["harness", "label"], "byHarness", &["harness", "label"]),
        "models" => with_totals(&["model", "provider"], "byModel", &["model", "provider"]),
        "bots" => with_totals(&["bot"], "byBot", &["name"]),
        "activity" => {
            let mut rows = vec![["kind", "name", "turns", "tokens"].iter().map(|each| Value::from(*each)).collect::<Vec<_>>()];
            for source in report.list("bySource") {
                rows.push(vec!["source".into(), source.at("label").clone(), source.at("turns").clone(), sum(source, "input", "output")]);
            }
            for hour in report.list("byHour") {
                rows.push(vec!["hour".into(), format!("{:0>2}:00", text(hour.at("hour"))).into(), hour.at("turns").clone(), hour.at("tokens").clone()]);
            }
            csv_of(&rows)
        }
        _ => {
            let names = ["provider", "plan", "limit", "percent_used", "used", "limit_amount", "unit", "unlimited"];
            let mut rows = vec![names.iter().map(|each| Value::from(*each)).collect::<Vec<_>>()];
            for card in limits {
                for limit in card.list("limits") {
                    let used = match (limit.at("percentUsed"), limit.number("percentRemaining")) {
                        (Value::Null, Some(left)) => bk_base::json::number(100.0 - left),
                        (used, _) if used.is_number() => used.clone(),
                        _ => "".into(),
                    };
                    rows.push(vec![
                        card.at("name").clone(),
                        card.at("plan").clone(),
                        limit.at("label").clone(),
                        used,
                        num(limit, "used"),
                        num(limit, "limit"),
                        limit.at("unit").clone(),
                        if limit.truthy("unlimited") { "yes".into() } else { "".into() },
                    ]);
                }
            }
            csv_of(&rows)
        }
    }
}

// ── the page ────────────────────────────────────────────────────────────────────────────────────

/// One thing compared: a harness, a model or a bot.
struct Row<'a> {
    label: String,
    color: &'static str,
    mark: String,
    totals: &'a Value,
}

/// One column of the comparison: its id, its name and what it shows of a row's totals.
type Column = (&'static str, &'static str, fn(&Value) -> String);

/// A median that fewer than five turns gave says how many.
fn few(written: String, samples: Option<f64>) -> String {
    match samples {
        Some(samples) if samples > 0.0 && samples < 5.0 => format!("{written} ({})", js::number(samples)),
        _ => written,
    }
}

fn approximately(totals: &Value, key: &str) -> &'static str {
    if totals.at("performance").list("approximate").iter().any(|each| each.as_str() == Some(key)) { "\u{2248}" } else { "" }
}

fn first_token(totals: &Value) -> String {
    let performance = totals.at("performance");
    let ms = performance.at("firstTokenMs");
    if ms.is_null() {
        return NONE.to_owned();
    }
    few(format!("{}{}", approximately(totals, "firstTokenMs"), duration(ms)), performance.number("firstTokenSamples"))
}

fn sampled(totals: &Value, key: &str, samples: &str) -> String {
    let performance = totals.at("performance");
    if performance.at(key).is_null() {
        return NONE.to_owned();
    }
    few(format!("{}{}", approximately(totals, key), tokens(n(performance, key))), performance.number(samples))
}

const COLUMNS: [Column; 11] = [
    ("turns", "Turns", |t| count(n(t, "turns"))),
    ("tokens", "Tokens", |t| tokens(n(t, "input") + n(t, "output"))),
    ("cache", "Cache hit", rate),
    ("cost", "Cost", cost),
    ("perTurn", "Cost / turn", cost_per_turn),
    ("typical", "Typical turn", |t| duration(t.at("performance").at("medianMs"))),
    ("first", "First token", first_token),
    ("firstPrompt", "First prompt", |t| sampled(t, "firstPromptTokens", "firstPromptSamples")),
    ("toolSchema", "Tool schemas", |t| sampled(t, "toolSchemaTokens", "toolSchemaSamples")),
    ("tools", "Tools / turn", tools_per_turn),
    ("clean", "Clean finish", clean_share),
];

/// The charts of a comparison: the column each shows, its title and its note.
const CHARTS: [(&str, &str, &str); 4] = [
    ("tokens", "Tokens", "Input and output, all turns."),
    ("cache", "Cache hit rate", "Share of all input read from the prompt cache. Older turns without cache data are left out."),
    ("typical", "Typical turn", "Median time from start to finish."),
    ("first", "Time to first token", "Median wait for the first text, thought, or tool call. Only newer turns record it."),
];

fn measure(column: &str, totals: &Value) -> Option<f64> {
    match column {
        "tokens" => Some(n(totals, "input") + n(totals, "output")),
        "cache" => totals.number("cacheHitRate"),
        "typical" => totals.at("performance").number("medianMs"),
        _ => totals.at("performance").number("firstTokenMs"),
    }
}

fn compare_rows<'a>(report: &'a Value, grouping: &str, parts: &HtmlParts<'_>) -> Vec<Row<'a>> {
    let provider = |id: &str| if id.is_empty() { String::new() } else { alias(id).to_owned() };
    match grouping {
        "harnesses" => report
            .list("byHarness")
            .iter()
            .map(|row| {
                let id = text(row.at("harness"));
                Row { label: text(row.at("label")), color: brand_color(&id), mark: provider(&id), totals: row }
            })
            .collect(),
        "models" => report
            .list("byModel")
            .iter()
            .map(|row| {
                let id = text(row.at("provider"));
                let model = text(row.at("model"));
                let label = if model == "auto" { "Auto".to_owned() } else { (parts.model_name)(&model, row.text("provider")) };
                let color = brand_color(if row.at("provider").is_null() { "unknown" } else { &id });
                Row { label, color, mark: provider(&id), totals: row }
            })
            .collect(),
        _ => report
            .list("byBot")
            .iter()
            .map(|row| {
                let key = if row.truthy("botId") { text(row.at("botId")) } else { text(row.at("name")) };
                Row { label: text(row.at("name")), color: spare(&key), mark: String::new(), totals: row }
            })
            .collect(),
    }
}

/// The bars of one chart: each row that has the measure, its share of the largest.
fn bars(rows: &[Row<'_>], column: &str) -> String {
    let known: Vec<(&Row<'_>, f64)> = rows.iter().filter_map(|row| measure(column, row.totals).map(|amount| (row, amount))).collect();
    if known.is_empty() {
        return "<div class=\"empty\">Not recorded for these turns.</div>".to_owned();
    }
    let is_rate = known.iter().all(|(_, amount)| *amount <= 1.0) && known.iter().any(|(_, amount)| *amount > 0.0 && *amount < 1.0);
    let max = if is_rate { 1.0 } else { max_of(0.0, known.iter().map(|(_, amount)| *amount)) };
    let value = COLUMNS.iter().find(|(id, ..)| *id == column).map(|(_, _, value)| *value);
    known
        .iter()
        .map(|(row, amount)| {
            let share = if max > 0.0 { amount / max } else { 0.0 };
            format!(
                "<div class=\"hb\"><span class=\"who\">{}{}</span><span class=\"track\"><i style=\"width:{}%;background:{}\"></i></span><em>{}</em></div>",
                mark_svg(&row.mark, 14, row.color, &row.label),
                esc(&row.label),
                js::number(max_of(2.0, [share * 100.0])),
                row.color,
                esc(&value.map(|value| value(row.totals)).unwrap_or_default())
            )
        })
        .collect()
}

/// The key to the colors of a stacked chart.
fn legend(entries: impl Iterator<Item = (&'static str, String)>) -> String {
    let shown: String = entries.map(|(color, label)| format!("<span><b style=\"background:{color}\"></b>{label}</span>")).collect();
    format!("<div class=\"legend2\">{shown}</div>")
}

fn share_chart(report: &Value) -> String {
    let harnesses = report.list("byHarness");
    let ids: Vec<String> = harnesses.iter().map(|row| text(row.at("harness"))).collect();
    let days: Vec<(Vec<f64>, f64)> = report
        .list("byDay")
        .iter()
        .map(|day| {
            let amounts: Vec<f64> = ids.iter().map(|id| day.at("harnessTokens").number(id).unwrap_or(0.0)).collect();
            let all = amounts.iter().sum::<f64>();
            (amounts.iter().map(|amount| if all == 0.0 { 0.0 } else { amount / all }).collect(), all)
        })
        .collect();
    if ids.len() < 2 || !days.iter().any(|(_, all)| *all != 0.0) {
        return String::new();
    }
    let (width, height) = (600.0, 140.0);
    let step = width / f64::from(u32::try_from(days.len().saturating_sub(1)).unwrap_or(1).max(1));
    let point = |(at, top): (usize, &f64)| format!("{},{}", js::fixed(at as f64 * step, 1), js::fixed(height - top * height, 1));
    let mut tops = vec![0.0; days.len()];
    let mut layers = String::new();
    for (i, id) in ids.iter().enumerate() {
        let lower = tops.clone();
        for (top, (shares, all)) in tops.iter_mut().zip(&days) {
            if *all != 0.0 {
                *top += shares[i];
            }
        }
        let mut points: Vec<String> = tops.iter().enumerate().map(point).collect();
        points.extend(lower.iter().enumerate().map(point).rev());
        layers.push_str(&format!("<polygon points=\"{}\" fill=\"{}\"/>", points.join(" "), brand_color(id)));
    }
    let key = legend(harnesses.iter().zip(&ids).map(|(row, id)| (brand_color(id), esc(&text(row.at("label"))))));
    format!(
        "<section class=\"card\"><h3>Share of tokens over time</h3><svg class=\"area\" viewBox=\"0 0 600 140\" preserveAspectRatio=\"none\">{layers}</svg>{key}</section>"
    )
}

fn compare_table(rows: &[Row<'_>], portrait: bool, heading: &str) -> String {
    if rows.is_empty() {
        return format!("<section class=\"card\"><h3>{}</h3><div class=\"empty\">No turns in this range.</div></section>", esc(heading));
    }
    if portrait {
        let each: String = rows
            .iter()
            .map(|row| {
                let small: Vec<String> = [0, 1, 2, 5].iter().map(|&at| format!("{} {}", COLUMNS[at].2(row.totals), COLUMNS[at].1.to_lowercase())).collect();
                format!(
                    "<div class=\"row\"><span class=\"lead\">{}</span><span class=\"body\"><b>{}</b><small>{}</small></span><span class=\"val\">{}</span></div>",
                    mark_svg(&row.mark, 22, row.color, &row.label),
                    esc(&row.label),
                    esc(&small.join(DOT)),
                    esc(&COLUMNS[3].2(row.totals))
                )
            })
            .collect();
        return format!("<section><h4 class=\"label\">{}</h4><div class=\"group\">{each}</div></section>", esc(heading));
    }
    let noun = heading.strip_prefix("Compare ").unwrap_or(heading);
    let mut chars = noun.chars();
    let title: String = chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default();
    let columns: String = COLUMNS.iter().map(|(_, label, _)| format!("<th class=\"n\">{}</th>", esc(label))).collect();
    let body: String = rows
        .iter()
        .map(|row| {
            let cells: String = COLUMNS.iter().map(|(_, _, value)| format!("<td class=\"n\">{}</td>", esc(&value(row.totals)))).collect();
            format!("<tr><td><span class=\"who\">{}{}</span></td>{cells}</tr>", mark_svg(&row.mark, 15, row.color, &row.label), esc(&row.label))
        })
        .collect();
    format!("<section class=\"card\"><h3>{}</h3><table><tr><th>{}</th>{columns}</tr>{body}</table></section>", esc(heading), esc(&title))
}

fn breakdown_tab(report: &Value, grouping: &str, portrait: bool, parts: &HtmlParts<'_>) -> String {
    let rows = compare_rows(report, grouping, parts);
    let charts: String = CHARTS
        .iter()
        .map(|(column, title, note)| {
            format!("<section class=\"card\"><h3>{}</h3>{}<p class=\"note\">{}</p></section>", esc(title), bars(&rows, column), esc(note))
        })
        .collect();
    let share = if grouping == "harnesses" { share_chart(report) } else { String::new() };
    format!("<div class=\"grid\">{charts}</div>{share}{}", compare_table(&rows, portrait, &format!("Compare {grouping}")))
}

fn metrics(report: &Value, shape: &str) -> String {
    let t = report.at("totals");
    let harnesses = report.list("byHarness");
    // The harness whose cache is read the most; of two alike, the first.
    let best = harnesses
        .iter()
        .filter(|row| row.number("cacheHitRate").is_some())
        .reduce(|best, row| if n(row, "cacheHitRate") > n(best, "cacheHitRate") { row } else { best });
    let performance = t.at("performance");
    let problems: Vec<String> =
        ["failed", "stopped", "interrupted"].iter().filter(|key| performance.truthy(key)).map(|key| format!("{} {key}", text(performance.at(key)))).collect();
    let turns_note = match harnesses.len() {
        0 => String::new(),
        1 => "1 harness".to_owned(),
        many => format!("{many} harnesses"),
    };
    let cost_note = if t.truthy("priced") && n(t, "priced") < n(t, "turns") { format!("From {} priced turns", count(n(t, "priced"))) } else { String::new() };
    let cache_note = match best {
        Some(best) if harnesses.len() > 1 => format!("Best: {} {}", text(best.at("label")), percent(n(best, "cacheHitRate"))),
        _ if t.number("cacheHitRate").is_some() => "Of all input".to_owned(),
        _ => String::new(),
    };
    let measured = truthy(performance);
    let clean_note = if !problems.is_empty() {
        problems.join(DOT)
    } else if measured {
        "No failures".to_owned()
    } else {
        String::new()
    };
    let shown = [
        ("Turns", count(n(t, "turns")), turns_note),
        ("Cost", cost(t), cost_note),
        ("Cache hit rate", rate(t), cache_note),
        ("Typical turn", duration(performance.at("medianMs")), if measured { "Median, start to finish".to_owned() } else { String::new() }),
        ("Finished cleanly", clean_share(t), clean_note),
    ];
    let each: String = shown
        .iter()
        .map(|(label, value, note)| {
            let note = if note.is_empty() { String::new() } else { format!("<i>{}</i>", esc(note)) };
            format!("<div class=\"metric\"><small>{}</small><b>{}</b>{note}</div>", esc(label), esc(value))
        })
        .collect();
    format!("<div class=\"metrics {shape}\">{each}</div>")
}

fn day_chart(report: &Value) -> String {
    let days = report.list("byDay");
    let all = |day: &Value| n(day, "input") + n(day, "output");
    let used = |day: &Value| all(day) != 0.0 && !all(day).is_nan();
    if !days.iter().any(used) {
        return "<div class=\"empty\">No turns in this range.</div>".to_owned();
    }
    let peak = max_of(1.0, days.iter().map(all));
    let shown: String = days
        .iter()
        .map(|day| {
            let out = if used(day) { n(day, "output") / all(day) * 100.0 } else { 0.0 };
            format!(
                "<span title=\"{}\"><i style=\"height:{}%\"><i style=\"height:{}%\"></i></i></span>",
                esc(&bucket_label(&text(day.at("date")))),
                js::number(all(day) / peak * 100.0),
                js::number(out)
            )
        })
        .collect();
    let label = |day: Option<&Value>| bucket_label(&day.map(|day| text(day.at("date"))).unwrap_or_default());
    let last = if report.truthy("range") { label(days.last()) } else { "Today".to_owned() };
    format!(
        "<div class=\"days\">{shown}</div><div class=\"axis\"><small>{}</small><small class=\"legend\"><b class=\"in\"></b>Input <b class=\"out\"></b>Output</small><small>{}</small></div>",
        esc(&label(days.first())),
        esc(&last)
    )
}

fn activity_tab(report: &Value) -> String {
    let empty = "<div class=\"empty\">No turns in this range.</div>";
    let performance = report.at("totals").at("performance");
    let ends: Vec<(&str, f64, &str)> =
        [("finished", "Finished", "#58A373"), ("failed", "Failed", "#D9534F"), ("stopped", "Stopped", "#E8A945"), ("interrupted", "Interrupted", "#9A9A98")]
            .into_iter()
            .filter_map(|(key, label, color)| performance.number(key).filter(|amount| *amount > 0.0).map(|amount| (label, amount, color)))
            .collect();
    let all: f64 = ends.iter().map(|(_, amount, _)| amount).sum();
    let outcome = if all == 0.0 {
        empty.to_owned()
    } else {
        let stack: String =
            ends.iter().map(|(_, amount, color)| format!("<i style=\"width:{}%;background:{color}\"></i>", js::number(amount / all * 100.0))).collect();
        let key = legend(ends.iter().map(|(label, amount, color)| (*color, format!("{} {}", esc(label), count(*amount)))));
        format!("<div class=\"stack\">{stack}</div>{key}")
    };
    let sources = report.list("bySource");
    let peak = max_of(1.0, sources.iter().map(|source| n(source, "turns")));
    let source_bars: String = sources
        .iter()
        .map(|source| {
            let id = text(source.at("source"));
            let color = match id.as_str() {
                "chat" => "#548376",
                "routine" => "#E8A945",
                "task" => "#BB6776",
                "workflow" => "#5B5FE6",
                "panel" => "#70834B",
                "upkeep" => "#7A6FA0",
                other => spare(other),
            };
            format!(
                "<div class=\"hb\"><span class=\"who\"><b class=\"dot\" style=\"background:{color}\"></b>{}</span><span class=\"track\"><i style=\"width:{}%;background:{color}\"></i></span><em>{}</em></div>",
                esc(&text(source.at("label"))),
                js::number(n(source, "turns") / peak * 100.0),
                count(n(source, "turns"))
            )
        })
        .collect();
    let source_bars = if sources.is_empty() { empty.to_owned() } else { source_bars };
    let hours = report.list("byHour");
    let hour_peak = max_of(1.0, hours.iter().map(|hour| n(hour, "turns")));
    let hour_bars = if hours.is_empty() {
        "<div class=\"empty\">This computer doesn't report hours.</div>".to_owned()
    } else {
        let each: String = hours
            .iter()
            .map(|hour| {
                format!(
                    "<span title=\"{}: {} turns\"><i style=\"height:{}%\"></i></span>",
                    hour_label(n(hour, "hour")),
                    text(hour.at("turns")),
                    js::number(n(hour, "turns") / hour_peak * 100.0)
                )
            })
            .collect();
        format!(
            "<div class=\"hours\">{each}</div><div class=\"axis\"><small>12a</small><small>6a</small><small>12p</small><small>6p</small><small>11p</small></div>"
        )
    };
    format!(
        "<div class=\"grid\"><section class=\"card\"><h3>How turns ended</h3>{outcome}</section><section class=\"card\"><h3>Where turns came from</h3>{source_bars}</section></div><section class=\"card\"><h3>Busiest hours</h3>{hour_bars}<p class=\"note\">Turns started in each hour of the day, on this computer's clock.</p></section>"
    )
}

fn limits_tab(limits: &[Value]) -> String {
    if limits.is_empty() {
        return "<section class=\"card\"><div class=\"empty\">No provider is signed in, so there is no plan to show.</div></section>".to_owned();
    }
    limits
        .iter()
        .map(|card| {
            let provider = text(card.at("provider"));
            let color = brand_color(&provider);
            let rows: String = card
                .list("limits")
                .iter()
                .map(|limit| {
                    let used = limit.number("percentUsed").or_else(|| limit.number("percentRemaining").map(|left| 100.0 - left));
                    let unlimited = limit.truthy("unlimited");
                    let right = if unlimited {
                        "Unlimited".to_owned()
                    } else {
                        used.map(|used| format!("{}% left", js::number(js::round(100.0 - used)))).unwrap_or_default()
                    };
                    let track = used
                        .filter(|_| !unlimited)
                        .map(|used| format!("<span class=\"track\"><i style=\"width:{}%;background:{color}\"></i></span>", js::number(used)))
                        .unwrap_or_default();
                    let amounts = limit
                        .number("used")
                        .zip(limit.number("limit"))
                        .map(|(used, of)| format!("<small>{} of {} {} used</small>", count(used), count(of), esc(&text(limit.at("unit")))))
                        .unwrap_or_default();
                    format!(
                        "<div class=\"limit\"><div class=\"lrow\"><span>{}</span><b>{}</b></div>{track}{amounts}</div>",
                        esc(&text(limit.at("label"))),
                        esc(&right)
                    )
                })
                .collect();
            let rows = if rows.is_empty() {
                let why = [card.at("note"), card.at("error")].into_iter().find(|each| !each.is_null()).map_or_else(|| "No limits to show.".to_owned(), text);
                format!("<div class=\"empty\">{}</div>", esc(&why))
            } else {
                rows
            };
            let title = if card.truthy("plan") { card.at("plan") } else { card.at("name") };
            let mark = if provider.is_empty() { "" } else { alias(&provider) };
            format!("<section class=\"card\"><h3 class=\"who\">{}{}</h3>{rows}</section>", mark_svg(mark, 16, color, &text(card.at("name"))), esc(&text(title)))
        })
        .collect()
}

// ── the context tab ─────────────────────────────────────────────────────────────────────────────

/// The four parts of a context, in the order of the split bar.
const PARTS: [(&str, &str, &str); 4] = [
    ("system", "System prompt", "info"),
    ("tools", "Tool definitions", "warning"),
    ("subagents", "Subagent definitions", "success"),
    ("conversation", "Conversation", "accent"),
];

/// The split bar of parts, each with its share.
fn split_bar(shares: impl Iterator<Item = (&'static str, f64)>) -> String {
    shares.map(|(tone, share)| format!("<i class=\"tone-{tone}\" style=\"flex:{}\"></i>", js::number(share.max(1e-3)))).collect()
}

/// The small split bar of one chat, or nothing when it has no parts.
fn chat_split(row: &Value) -> String {
    let all: f64 = PARTS.iter().map(|(key, ..)| row.number(key).unwrap_or(0.0)).sum();
    if !(n(row, "contextTurns") > 0.0 && all > 0.0) {
        return String::new();
    }
    let bar = split_bar(PARTS.iter().map(|(key, _, tone)| (*tone, (row.number(key).unwrap_or(0.0) / all).clamp(0.0, 1.0))));
    format!("<div class=\"ctx-mini\">{bar}</div>")
}

/// The split of all chats' context: the bar and a row for each part.
fn context_split(summary: &Value) -> (String, String) {
    if !(n(summary, "contextTurns") > 0.0 && summary.truthy("shares")) {
        return (String::new(), String::new());
    }
    let share = |key: &str| summary.at("shares").number(key).unwrap_or(0.0).clamp(0.0, 1.0);
    let bar = split_bar(PARTS.iter().map(|(key, _, tone)| (*tone, share(key))));
    // The rows begin with the conversation.
    let rows = [3, 0, 1, 2]
        .iter()
        .map(|&at| {
            let (key, label, tone) = PARTS[at];
            let amount = summary.number(key).unwrap_or(0.0);
            let share = share(key);
            format!(
                "<div class=\"ctx-row\"><div class=\"ctx-row-head\"><span class=\"who\"><b class=\"dot tone-{tone}\"></b>{}</span><span class=\"ctx-val\"><b>{}</b> <small>{}%</small></span></div><span class=\"track ctx-track\"><i class=\"tone-{tone}\" style=\"width:{}%\"></i></span></div>",
                esc(label),
                esc(&context_tokens(summary.at(key))),
                js::number(js::round(share * 100.0)),
                js::number((share * 100.0).max(if amount > 0.0 { 1.5 } else { 0.0 }))
            )
        })
        .collect();
    (bar, rows)
}

/// The wait for the first token by day or hour, with the average drawn across it.
fn ttft_chart(report: &Value) -> String {
    let days = report.list("byDay");
    let wait = |day: &Value| day.number("avgFirstTokenMs").filter(|ms| *ms >= 0.0);
    let known: Vec<f64> = days.iter().filter_map(wait).collect();
    let empty = "<div class=\"empty\">No TTFT measurements in this range yet.</div>".to_owned();
    if known.is_empty() {
        return empty;
    }
    let context = report.at("context");
    let average = context.number("avgFirstTokenMs").unwrap_or_else(|| js::round(known.iter().sum::<f64>() / known.len() as f64));
    let most = max_of(1.0, std::iter::once(average).chain(known.iter().copied()));
    let latest = days.iter().rposition(|day| wait(day).is_some());
    let shown: String = days
        .iter()
        .enumerate()
        .map(|(at, day)| {
            let label = bucket_label(&text(day.at("date")));
            let ms = wait(day).map(js::round);
            let title = format!("{label}: {}", ms.map_or_else(|| "no samples".to_owned(), |ms| ttft(&bk_base::json::number(ms))));
            let kind = if Some(at) == latest {
                "latest"
            } else if ms.is_some() {
                "bar"
            } else {
                "none"
            };
            let height = ms.map_or(4.0, |ms| js::round((ms / most).clamp(0.0, 1.0) * 100.0).max(6.0));
            format!("<span title=\"{}\"><i class=\"{kind}\" style=\"height:{}%\"></i></span>", esc(&title), js::number(height))
        })
        .collect();
    let label = |day: Option<&Value>| day.map(|day| bucket_label(&text(day.at("date")))).unwrap_or_default();
    let last = if report.truthy("range") { label(days.last()) } else { "Today".to_owned() };
    let line = js::round((average / most).clamp(0.0, 1.0) * 100.0).clamp(4.0, 96.0);
    let chat = |which: &str, chat: &Value| format!("<span>{which}: {} ({})</span>", esc(&text(chat.at("title"))), esc(&ttft(chat.at("avgFirstTokenMs"))));
    let foot = if context.truthy("fastestChat") {
        let slowest = if context.truthy("slowestChat") { chat("Slowest", context.at("slowestChat")) } else { String::new() };
        format!("<div class=\"ttft-foot\">{}{slowest}</div>", chat("Fastest", context.at("fastestChat")))
    } else {
        String::new()
    };
    format!(
        "<div class=\"ttft-wrap\"><div class=\"ttft-avg\" style=\"bottom:{}%\"></div><div class=\"ttft-bars\">{shown}</div></div><div class=\"axis\"><small>{}</small><small>avg {}</small><small>{}</small></div>{foot}",
        js::number(line),
        esc(&label(days.first())),
        esc(&ttft(&bk_base::json::number(average))),
        esc(&last)
    )
}

fn context_tab(report: &Value, portrait: bool, shape: &str) -> String {
    let context = report.at("context");
    let chats = report.list("byChatContext");
    if !report.has("context") && !report.has("byChatContext") {
        return "<section class=\"card\"><div class=\"empty\">Update this computer to see cross-chat context and TTFT metrics.</div></section>".to_owned();
    }
    let above = |key: &str| context.number(key).unwrap_or(0.0) > 0.0;
    let has_context = above("contextTurns") && context.number("avgContext").is_some_and(|each| each > 0.0);
    let has_wait = above("ttftTurns") && context.number("avgFirstTokenMs").is_some();
    let has_cache =
        above("coldMisses") || above("ttlMismatchSessions") || chats.iter().any(|row| row.truthy("cache") || row.number("coldMisses").unwrap_or(0.0) > 0.0);
    if !has_context && !has_wait && !has_cache {
        return "<section class=\"card\"><div class=\"empty\">No context or TTFT measurements in this range yet.</div></section>".to_owned();
    }
    let measured_turns = n(context, "measuredTurns");
    let kpis = [
        (
            "Avg context / turn",
            if not_null(context, "avgContext") { context_tokens(context.at("avgContext")) } else { DASH.to_owned() },
            if not_null(context, "peakContext") { format!("peak {}", context_tokens(context.at("peakContext"))) } else { "Not measured".to_owned() },
        ),
        (
            "Fixed overhead",
            if not_null(context, "overheadPct") { percent_of(context, "overheadPct") } else { DASH.to_owned() },
            if not_null(context, "overheadTokens") { format!("{} / turn", context_tokens(context.at("overheadTokens"))) } else { "Not measured".to_owned() },
        ),
        (
            "Avg TTFT",
            ttft(context.at("avgFirstTokenMs")),
            if above("ttftTurns") {
                format!("p50 {}{DOT}p95 {}", ttft(context.at("p50FirstTokenMs")), ttft(context.at("p95FirstTokenMs")))
            } else {
                "Not measured".to_owned()
            },
        ),
        ("Measured chats", count(n(context, "measuredChats")), format!("{}{}", count(measured_turns), if measured_turns == 1.0 { " turn" } else { " turns" })),
    ];
    let shown: String = kpis
        .iter()
        .map(|(label, value, note)| format!("<div class=\"metric\"><small>{}</small><b>{}</b><i>{}</i></div>", esc(label), esc(value), esc(note)))
        .collect();
    let split = if has_context {
        let (bar, rows) = context_split(context);
        format!("<div class=\"ctx-bar\">{bar}</div>{rows}")
    } else {
        "<div class=\"empty\">No 4-part context breakdowns in this range yet.</div>".to_owned()
    };
    let when = if report.text("bucket") == Some("hour") { "Average TTFT by hour" } else { "Average TTFT by day" };
    format!(
        "<div class=\"metrics ctx-metrics {shape}\">{shown}</div><div class=\"grid\"><section class=\"card\"><h3>Context split across chats</h3>{split}</section><section class=\"card\"><h3>{when}</h3>{}</section></div>{}",
        ttft_chart(report),
        chat_table(report, portrait)
    )
}

fn chat_table(report: &Value, portrait: bool) -> String {
    let rows = by_context(report);
    if rows.is_empty() {
        return "<section class=\"card\"><h3>Breakdown by chat</h3><div class=\"empty\">No chats measured in this range.</div></section>".to_owned();
    }
    let average = |row: &Value| if not_null(row, "avgContext") { context_tokens(row.at("avgContext")) } else { DASH.to_owned() };
    if portrait {
        let each: String = rows
            .iter()
            .map(|row| {
                let small = format!("{}{DOT}{}", average(row), ttft(row.at("avgFirstTokenMs")));
                format!(
                    "<div class=\"row ctx-crow\"><div class=\"body\"><b>{}{DOT}{}</b><small>{}</small>{}</div></div>",
                    esc(&text(row.at("title"))),
                    esc(&text(row.at("botName"))),
                    esc(&small),
                    chat_split(row)
                )
            })
            .collect();
        return format!("<section><h4 class=\"label\">By chat</h4><div class=\"group\">{each}</div></section>");
    }
    let each: String = rows
        .iter()
        .map(|row| {
            let bar = chat_split(row);
            let overhead = if not_null(row, "overheadPct") { percent_of(row, "overheadPct") } else { DASH.to_owned() };
            format!(
                "<tr><td><b>{}</b><div class=\"sub\">{}{DOT}{} {}</div></td><td>{}</td><td class=\"n\">{}</td><td class=\"n\">{}</td><td class=\"n\">{}</td></tr>",
                esc(&text(row.at("title"))),
                esc(&text(row.at("botName"))),
                count(n(row, "turns")),
                if n(row, "turns") == 1.0 { "turn" } else { "turns" },
                if bar.is_empty() { DASH.to_owned() } else { bar },
                esc(&average(row)),
                esc(&overhead),
                esc(&ttft(row.at("avgFirstTokenMs")))
            )
        })
        .collect();
    format!(
        "<section class=\"card\"><h3>Breakdown by chat</h3><table><tr><th>Chat</th><th>Context split (Sys / Tools / Sub / Convo)</th><th class=\"n\">Avg ctx</th><th class=\"n\">Overhead</th><th class=\"n\">Avg TTFT</th></tr>{each}</table></section>"
    )
}

// ── the whole ───────────────────────────────────────────────────────────────────────────────────

fn tab(parts: &HtmlParts<'_>, tab: &str, report: &Value, shape: &str) -> String {
    let portrait = shape == "portrait";
    match tab {
        "overview" => {
            let by_harness = if shape == "landscape" {
                let rows = compare_rows(report, "harnesses", parts);
                let charts: String = CHARTS[..2]
                    .iter()
                    .map(|(column, title, _)| format!("<section class=\"card\"><h3>{} by harness</h3>{}</section>", esc(title), bars(&rows, column)))
                    .collect();
                format!("<div class=\"grid\">{charts}</div>")
            } else {
                String::new()
            };
            format!("{}<section class=\"card\"><h3>Tokens by day</h3>{}</section>{by_harness}", metrics(report, shape), day_chart(report))
        }
        "context" => context_tab(report, portrait, shape),
        "harnesses" | "models" | "bots" => breakdown_tab(report, tab, portrait, parts),
        "activity" => activity_tab(report),
        _ => limits_tab(parts.limits),
    }
}

/// The page's style: "[[p|a|b]]" is a while it is portrait, "[[d|a|b]]" while it is dark, else b.
fn style(portrait: bool, dark: bool) -> String {
    let mut out = String::with_capacity(STYLE.len());
    let mut rest = STYLE;
    while let Some((before, after)) = rest.split_once("[[") {
        let (choice, after) = after.split_once("]]").unwrap_or((after, ""));
        let mut choice = choice.splitn(3, '|');
        let on = if choice.next() == Some("p") { portrait } else { dark };
        let (yes, no) = (choice.next().unwrap_or_default(), choice.next().unwrap_or_default());
        out.push_str(before);
        out.push_str(if on { yes } else { no });
        rest = after;
    }
    out + rest
}

fn tab_label(id: &str) -> &'static str {
    TABS.iter().find(|(tab, _)| *tab == id).map_or("", |(_, label)| label)
}

/// The range pills, the harness and the bot the report is of.
fn filters(request: &Value, report: &Value, harness: &str, bot: &str) -> String {
    let span = if request.truthy("range") {
        format!("<span class=\"pill on\">{}</span>", esc(&range_label(request.at("range"))))
    } else {
        [(1.0, "Today"), (7.0, "7 days"), (30.0, "30 days"), (90.0, "90 days")]
            .iter()
            .map(|(days, label)| format!("<span class=\"pill{}\">{label}</span>", if report.number("days") == Some(*days) { " on" } else { "" }))
            .collect()
    };
    let bot = if bot.is_empty() { String::new() } else { format!("<span class=\"pill on\">{}</span>", esc(bot)) };
    format!("<div class=\"filters\">{span}<span class=\"pill on\">{}</span>{bot}</div>", esc(harness))
}

/// The name a list gives the one with that id.
fn named<'a>(list: &'a [Value], key: &str, id: &str, name: &str) -> Option<&'a Value> {
    list.iter().find(|each| each.text(key) == Some(id)).map(|each| each.at(name)).filter(|name| !name.is_null())
}

fn page(parts: &HtmlParts<'_>) -> String {
    let request = parts.request;
    let shape = request.text("orientation").unwrap_or("landscape");
    let portrait = shape == "portrait";
    let full = request.text("scope") == Some("full");
    let view = request.text("tab").unwrap_or("overview");
    let harness = match request.filled("harness") {
        Some(id) => named(parts.report.list("harnesses"), "id", id, "label").map_or_else(|| id.to_owned(), text),
        None => "All harnesses".to_owned(),
    };
    let bot = match request.filled("botId") {
        Some(id) => named(parts.report.list("bots"), "id", id, "name")
            .or_else(|| named(parts.report.list("byBot"), "botId", id, "name"))
            .map_or_else(|| id.to_owned(), text),
        None => String::new(),
    };
    let made_at = Local::of(parts.made as f64);
    let made = format!("{}, {}, {}", made_at.date(), made_at.year, made_at.time());
    let span = if request.truthy("range") {
        range_label(request.at("range"))
    } else if parts.report.number("days") == Some(1.0) {
        "today".to_owned()
    } else {
        format!("last {} days", text(parts.report.at("days")))
    };
    let body = if full {
        let sections: String =
            TABS.iter().map(|(id, label)| format!("<div class=\"section\"><h2>{}</h2>{}</div>", esc(label), tab(parts, id, parts.full, shape))).collect();
        format!("{}{sections}", filters(request, parts.full, "All harnesses", ""))
    } else {
        let nav = if shape == "landscape" {
            let each: String =
                TABS.iter().map(|(id, label)| format!("<span class=\"{}\">{}</span>", if *id == view { "on" } else { "" }, esc(label))).collect();
            format!("<div class=\"tabs\">{each}</div>")
        } else {
            format!("<div class=\"menu\">{} \u{25be}</div>", esc(tab_label(view)))
        };
        format!("{nav}{}{}", filters(request, parts.report, &harness, &bot), tab(parts, view, parts.report, shape))
    };
    let title = format!("Botkins usage{DOT}{}", if full { "Full report" } else { tab_label(view) });
    let heading = if full { "Full report" } else { tab_label(view) };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\"><title>{}</title><style>{}</style></head><body><div class=\"page\"><header><div><h1>Usage</h1><div class=\"sub\">{}{DOT}{}{DOT}{}</div></div><span class=\"brand\">{}Botkins</span></header>{body}<footer>Made by Botkins on {}. Token counts and costs are as each provider reported them. Copilot turns are counted in AI credits.</footer></div></body></html>",
        esc(&title),
        style(portrait, request.yes("dark")),
        esc(heading),
        esc(&span),
        esc(&made),
        mark_svg("botkins", 22, "#A83519", ""),
        esc(&made)
    )
}
