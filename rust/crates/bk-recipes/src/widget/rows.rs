//! What a bot may put in a Home Screen widget besides a drawing: its text, its rows and measures, the
//! plain list a phone without art support shows, and the options and icon a person saves it with.
//! This follows the top of `home-widgets.mjs` and `widgetIcon` and `widgetOptions` of
//! `link/methods.mjs`.

use std::{cmp::Ordering, sync::LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, refuse};
use regex::Regex;
use serde_json::json;
use url::Url;

use crate::{
    jsfmt::locale_compare_numeric,
    util::js_regex,
    widget::{given, num},
};

/// The kinds of widget a bot can make without a drawing.
pub const KINDS: [&str; 7] = ["agenda", "score", "list", "metric", "groceries", "forecast", "progress"];
/// The weather a forecast day may show.
pub const CONDITIONS: [&str; 8] = ["sun", "partly-cloudy", "cloud", "rain", "storm", "snow", "fog", "wind"];
/// How a progress widget draws its value.
pub const SHAPES: [&str; 3] = ["bar", "ring", "marks"];

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
const MAX_ROW_BYTES: usize = 16_384;

static SPACES: LazyLock<Regex> = LazyLock::new(|| js_regex(r"\s+", false));
static HTTPS_HOST: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^https:\/\/[^\s/@?#]+(?:[/?#]|$)", true));
static LOOSE: LazyLock<Regex> = LazyLock::new(|| js_regex(r"[\s\\]", false));
static ICON_NAME: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", false));
static ICON_COLOR: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^#[0-9a-f]{6}$", true));

/// A way to take private keys out of a text.
pub type Scrub<'a> = &'a dyn Fn(&str) -> String;

/// Whether a character is one that shows nothing and may hide a command (`HIDDEN_SINGLE_LINE`).
fn hidden(c: char) -> bool {
    matches!(c as u32, 0..=0x1f | 0x7f..=0x9f | 0xad | 0x61c | 0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2069 | 0xfeff)
}

/// `stripHidden`: no hidden characters, and every run of white space one space.
pub fn strip_hidden(text: &str) -> String {
    let shown: String = text.chars().filter(|c| !hidden(*c)).collect();
    SPACES.replace_all(&shown, " ").into_owned()
}

/// A line of plain text of 1 to `limit` characters that holds no private key.
pub fn text(scrub: Scrub, value: Option<&Value>, limit: usize, field: &str) -> Result<String> {
    let trimmed = value.and_then(Value::as_str).map(|raw| (raw, js::trim(raw)));
    let Some((_, trimmed)) = trimmed.filter(|(raw, trimmed)| !trimmed.is_empty() && js::len(raw) <= limit && scrub(raw) == *raw) else {
        refuse!("Use non-empty {field} up to {limit} characters without private keys.");
    };
    let clean = strip_hidden(trimmed);
    if clean.is_empty() || clean != SPACES.replace_all(trimmed, " ") {
        refuse!("Use plain text for {field}.");
    }
    Ok(clean)
}

fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| n.is_finite())
}

/// A Unix time in milliseconds of the years 2001 to 2286: a safe integer of thirteen digits.
fn safe_integer_in(value: Option<&Value>) -> Option<f64> {
    finite(value).filter(|n| n.fract() == 0.0 && n.abs() <= MAX_SAFE && (1e12..1e13).contains(n))
}

/// The rows of a widget, checked and in the order a phone shows them.
pub fn rows(scrub: Scrub, kind: &str, items: Option<&Value>) -> Result<Vec<Value>> {
    let list =
        items.and_then(Value::as_array).filter(|list| list.len() <= 40 && (kind != "score" || list.len() == 2) && (kind != "metric" || !list.is_empty()));
    let Some(list) = list else { refuse!("Use two sides for a score, at least one number for a metric and at most 40 rows.") };
    if kind == "forecast" && (list.is_empty() || list.len() > 10) {
        refuse!("Use 1 to 10 days for a forecast.");
    }
    if kind == "progress" && list.is_empty() {
        refuse!("Give the current progress value.");
    }
    let mut result = Vec::with_capacity(list.len());
    for (index, raw) in list.iter().enumerate() {
        let field = |key: &str| raw.as_object().and_then(|map| given(map, key));
        let mut row = Map::new();
        row.insert("label".into(), json!(text(scrub, field("label"), 120, "label")?));
        if let Some(detail) = field("detail").filter(|_| kind != "forecast") {
            row.insert("detail".into(), json!(text(scrub, Some(detail), 220, "detail")?));
        }
        // A list may carry a number too (drawn as "label × n"; a bound ring follows the first).
        if kind == "list"
            && let Some(value) = field("value")
        {
            match finite(Some(value)).filter(|n| n.abs() <= MAX_SAFE) {
                Some(n) => row.insert("value".into(), num(n)),
                None => refuse!("Use a number for a list row's value."),
            };
        }
        if kind == "forecast" {
            if index > 0 && field("value").is_some() {
                refuse!("Use the observed forecast temperature only on the first day.");
            }
            let temps: Vec<Option<f64>> =
                [field("low"), field("high")].into_iter().chain(field("value").map(Some)).map(|t| finite(t).filter(|n| n.abs() <= 999.0)).collect();
            let condition = field("condition").and_then(Value::as_str).filter(|c| CONDITIONS.contains(c));
            let (low, high) = (finite(field("low")), finite(field("high")));
            if temps.iter().any(Option::is_none) || low > high || condition.is_none() {
                refuse!("Every forecast day needs a condition and numeric temperatures with low at or below high.");
            }
            row.insert("low".into(), num(low.unwrap_or_default()));
            row.insert("high".into(), num(high.unwrap_or_default()));
            row.insert("condition".into(), json!(condition));
            if let Some(value) = finite(field("value")) {
                row.insert("value".into(), num(value));
            }
        }
        if matches!(kind, "score" | "metric" | "progress") {
            let value = match field("value") {
                None if kind == "score" => Some(0.0),
                other => finite(other),
            };
            if kind == "progress" && value.is_none_or(|v| v < 0.0) {
                refuse!("Use nonnegative numbers for progress.");
            }
            let bad_score = kind == "score" && value.is_some_and(|v| v.fract() != 0.0 || !(0.0..=9999.0).contains(&v));
            let Some(value) = value.filter(|v| v.abs() <= MAX_SAFE && !bad_score) else {
                refuse!("Use a number for each metric or a whole score from 0 to 9999.")
            };
            row.insert("value".into(), num(value));
        }
        if kind == "groceries" {
            let aisle = match field("aisle") {
                None => "Other".to_owned(),
                some => text(scrub, some, 48, "aisle")?,
            };
            row.insert("aisle".into(), json!(aisle));
        }
        if kind == "agenda" {
            let (Some(at), Some(until)) = (safe_integer_in(field("at")), safe_integer_in(field("until"))) else {
                refuse!("Give each event start and end times in Unix milliseconds, with the end after the start.")
            };
            if until <= at {
                refuse!("Give each event start and end times in Unix milliseconds, with the end after the start.");
            }
            row.insert("at".into(), num(at));
            row.insert("until".into(), num(until));
            if let Some(link) = field("url") {
                row.insert("url".into(), json!(meeting_link(scrub, link)?));
            }
        }
        result.push(Value::Object(row));
    }
    if kind == "agenda" {
        result.sort_by(|a, b| a.number("at").partial_cmp(&b.number("at")).unwrap_or(Ordering::Equal));
    }
    if kind == "groceries" {
        result.sort_by(|a, b| locale_compare_numeric(a.text("aisle").unwrap_or_default(), b.text("aisle").unwrap_or_default()));
    }
    if js::stringify(&Value::Array(result.clone())).len() > MAX_ROW_BYTES {
        refuse!("Use fewer or shorter rows for this widget.");
    }
    Ok(result)
}

/// An event's meeting link: HTTPS to a host, with no sign-in in it and nothing that reads two ways.
fn meeting_link(scrub: Scrub, value: &Value) -> Result<String> {
    let link = text(scrub, Some(value), 1024, "meeting link")?;
    let parsed = Url::parse(&link).ok().filter(|url| url.scheme() == "https" && url.username().is_empty() && url.password().is_none_or(str::is_empty));
    match parsed {
        Some(url) if HTTPS_HOST.is_match(&link) && !LOOSE.is_match(&link) => Ok(url.as_str().to_owned()),
        _ => refuse!("Use the event's HTTPS meeting link."),
    }
}

/// A unit, and for progress a goal and its shape, which only some kinds carry.
pub fn measures(scrub: Scrub, args: &Value) -> Result<Map> {
    let kind = args.text("kind");
    let unit = given(args.as_object().unwrap_or(&Map::new()), "unit").cloned();
    if kind == Some("forecast") && !matches!(unit.as_ref().and_then(Value::as_str), Some("°C" | "°F")) {
        refuse!("Set the forecast unit to °C or °F.");
    }
    if !matches!(kind, Some("forecast" | "metric" | "progress")) {
        return Ok(Map::new());
    }
    let mut fields = Map::new();
    if let Some(unit) = &unit {
        fields.insert("unit".into(), json!(text(scrub, Some(unit), 12, "unit")?));
    }
    if kind != Some("progress") {
        return Ok(fields);
    }
    let goal = finite(args.get("goal")).filter(|g| *g > 0.0 && *g <= MAX_SAFE);
    let shape = match args.get("shape") {
        None => Some("ring"),
        Some(shape) => shape.as_str().filter(|s| SHAPES.contains(s)),
    };
    let (Some(goal), Some(shape)) = (goal, shape) else { refuse!("Set a positive progress goal and choose bar, ring or marks.") };
    fields.insert("goal".into(), num(goal));
    fields.insert("shape".into(), json!(shape));
    Ok(fields)
}

/// `new Date(ms).toLocaleString()` in English (United States): `1/2/2026, 3:04:05 PM`.
pub fn local_string(ms: i64, zone: Option<&str>) -> String {
    let at = bk_base::time::in_zone(ms, zone);
    let hour = at.hour();
    let clock = match hour % 12 {
        0 => 12,
        other => other,
    };
    format!("{}/{}/{}, {}:{:02}:{:02} {}", at.month(), at.day(), at.year(), clock, at.minute(), at.second(), if hour < 12 { "AM" } else { "PM" })
}

/// The plain list an app without art support shows for a widget.
pub fn fallback(widget: &Value, zone: Option<&str>) -> Value {
    let items = widget.list("items");
    let lines: Vec<Value> = if items.is_empty() {
        vec![json!("No items")]
    } else {
        items
            .iter()
            .take(8)
            .map(|row| {
                let goal = widget.get("goal").filter(|goal| !goal.is_null()).map(|goal| format!("of {}", js::string(goal)));
                let weather =
                    row.text("condition").filter(|c| !c.is_empty()).map(|c| format!("{c} {}° to {}°", js::string(row.at("low")), js::string(row.at("high"))));
                let when = row.number("at").filter(|at| *at != 0.0).map(|at| local_string(at as i64, zone));
                let parts: Vec<String> = [
                    row.get("aisle").filter(|v| !v.is_null()).map(js::string),
                    row.get("label").filter(|v| !v.is_null()).map(js::string),
                    row.get("value").filter(|v| !v.is_null()).map(js::string),
                    goal,
                    weather,
                    widget.get("unit").filter(|v| !v.is_null()).map(js::string),
                    when,
                ]
                .into_iter()
                .flatten()
                .collect();
                json!(parts.join(" · "))
            })
            .collect()
    };
    json!([{ "type": "list", "items": lines }])
}

/// Older chat clients index a closed three-size table. Do not send them an unknown index.
pub fn store_preview_size(widget: &mut Map) {
    match widget.get("size").and_then(Value::as_str) {
        Some(size @ ("extraLarge" | "tall")) => {
            let size = size.to_owned();
            widget.insert("tabletSize".into(), json!(size));
            widget.insert("size".into(), json!("large"));
        }
        _ => {
            widget.shift_remove("tabletSize");
        }
    }
}

/// `widgetIcon`: a Phosphor icon's name and how it is drawn, or null for none.
pub fn widget_icon(value: &Value) -> Result<Value> {
    const KEYS: [&str; 5] = ["name", "weight", "position", "color", "size"];
    if value.is_null() {
        return Ok(Value::Null);
    }
    let clean = |value: Option<&Value>| value.and_then(Value::as_str).is_some_and(|t| !t.is_empty() && js::len(t) <= 1024 && !t.contains('\0'));
    let one_of = |key: &str, list: &[&str]| value.get(key).is_none_or(|v| v.as_str().is_some_and(|v| list.contains(&v)));
    let fine = value.as_object().is_some_and(|map| map.keys().all(|key| KEYS.contains(&key.as_str())))
        && clean(value.get("name"))
        && value.text("name").is_some_and(|name| js::len(name) <= 64 && ICON_NAME.is_match(name))
        && one_of("weight", &["thin", "light", "regular", "bold", "fill", "duotone"])
        && one_of("position", &["left", "right", "ring"])
        && value.get("color").is_none_or(|c| clean(Some(c)) && c.as_str().is_some_and(|c| ICON_COLOR.is_match(c)))
        && value.get("size").is_none_or(|s| s.as_f64().is_some_and(|n| n.fract() == 0.0 && (12.0..=96.0).contains(&n)));
    if !fine {
        return Err(Error::new("Choose a valid Phosphor icon name, weight, position, size and color."));
    }
    Ok(Value::Object(KEYS.iter().filter_map(|key| value.get(key).map(|v| ((*key).to_owned(), v.clone()))).collect()))
}

/// `widgetOptions`: what a person saves a widget with, or a request to remove it, against the revision
/// of the preview they looked at.
pub fn widget_options(request: &Value) -> Result<Value> {
    let revision = request.get("revision").and_then(Value::as_f64).filter(|r| r.fract() == 0.0 && r.abs() <= MAX_SAFE && *r >= 0.0);
    let (Some(map), Some(revision)) = (request.as_object(), revision) else { return Err(Error::new("Reopen the latest widget preview.")) };
    if request.yes("remove") && map.len() == 2 && revision > 0.0 {
        return Ok(json!({ "remove": true, "revision": num(revision) }));
    }
    let with_icon = map.contains_key("icon");
    let title = request.get("title").and_then(Value::as_str).filter(|t| !t.is_empty() && js::len(t) <= 1024 && !t.contains('\0'));
    let one_of = |key: &str, list: &[&str]| request.text(key).is_some_and(|v| list.contains(&v));
    let every = request.get("everyMinutes").and_then(Value::as_f64);
    let fine = map.len() == if with_icon { 8 } else { 7 }
        && title.is_some_and(|t| !js::trim(t).is_empty() && js::len(t) <= 60 && !t.contains(['\r', '\n']))
        && one_of("size", &["small", "medium", "large", "extraLarge", "tall"])
        && one_of("style", &["coast", "ink", "meadow", "lilac"])
        && request.get("showNotes").is_some_and(Value::is_boolean)
        && request.get("showJoin").is_some_and(Value::is_boolean)
        && every.is_some_and(|e| [0.0, 30.0, 60.0, 180.0, 360.0, 1440.0].contains(&e));
    let Some(title) = title.filter(|_| fine) else { return Err(Error::new("Choose valid widget settings.")) };
    let mut out = Map::new();
    out.insert("title".into(), json!(js::trim(title)));
    for key in ["size", "style", "showNotes", "showJoin", "everyMinutes", "revision"] {
        out.insert(key.into(), request.at(key).clone());
    }
    if with_icon {
        out.insert("icon".into(), widget_icon(request.at("icon"))?);
    }
    Ok(Value::Object(out))
}
