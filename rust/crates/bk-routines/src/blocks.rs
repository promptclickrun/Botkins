//! The blocks a panel or an inline card is made of: what is checked of each, and how the pages of html blocks are kept
//! (the first part of desktop/desktop/panels.mjs).

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_state::State;

use crate::{cadence::text_field, outside::Frames};

/// The tones a badge has.
pub const TONES: [&str; 5] = ["neutral", "positive", "warning", "negative", "accent"];

fn string() -> Value {
    json!({"type": "string"})
}

fn strings() -> Value {
    json!({"type": "array", "items": string()})
}

fn block_type(value: &str) -> Value {
    json!({"type": "string", "const": value})
}

/// A JSON Schema object with no properties but those listed.
pub fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

/// The JSON Schema of one block, as `today_publish` and `render_card` take them.
pub fn block_schema() -> Value {
    json!({"anyOf": [
        object(json!({"type": block_type("markdown"), "text": string()}), &["type", "text"]),
        object(json!({"type": block_type("metric"), "label": string(), "value": string(), "note": string()}), &["type", "label", "value"]),
        object(json!({"type": block_type("list"), "items": strings()}), &["type", "items"]),
        object(json!({"type": block_type("table"), "columns": strings(), "rows": {"type": "array", "items": strings()}}), &["type", "columns", "rows"]),
        object(
            json!({"type": block_type("bars"), "label": string(), "items": {"type": "array", "items": object(json!({"label": string(), "value": {"type": "number"}}), &["label", "value"])}}),
            &["type", "label", "items"],
        ),
        // A custom view: one self-contained HTML page drawn in a sandboxed frame. Without `html`, a panel keeps the page it
        // has at that position and only its data changes. `sqlite: true` opts into a host-local per-panel SQLite database.
        object(json!({"type": block_type("html"), "html": string(), "data": {}, "height": {"type": "integer"}, "sqlite": {"type": "boolean"}}), &["type"]),
        // Bighelp Cards v1 elements: progress, badges and a line chart.
        object(json!({"type": block_type("progress"), "label": string(), "value": {"type": "number"}, "max": {"type": "number"}, "note": string()}), &["type", "label", "value", "max"]),
        object(
            json!({"type": block_type("badges"), "items": {"type": "array", "items": object(json!({"label": string(), "tone": {"type": "string", "enum": TONES}}), &["label"])}}),
            &["type", "items"],
        ),
        object(
            json!({
                "type": block_type("line"),
                "label": string(),
                "labels": strings(),
                "series": {"type": "array", "items": object(json!({"name": string(), "values": {"type": "array", "items": {"type": "number"}}}), &["name", "values"])},
            }),
            &["type", "label", "labels", "series"],
        ),
    ]})
}

/// An array of one to `limit` items, each converted.
fn list(value: &Value, limit: usize, mut convert: impl FnMut(&Value) -> Result<Value>, name: &str) -> Result<Vec<Value>> {
    match value.as_array() {
        Some(items) if !items.is_empty() && items.len() <= limit => items.iter().map(&mut convert).collect(),
        _ => refuse!("Invalid {name}"),
    }
}

fn texts(value: &Value, limit: usize, max: usize, item_name: &str, name: &str) -> Result<Vec<Value>> {
    list(value, limit, |item| text_field(item, max, item_name).map(Value::String), name)
}

/// `Number.isFinite` of a value.
fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// Checks one block and gives it as it is kept. An html block carries its checked page as `pending`; the page is stored
/// by [`store_frames`] once the whole write is valid.
fn block(b: &Value, frames: &dyn Frames) -> Result<Value> {
    let short = |value: &Value| text_field(value, 200, "label");
    let mut out = Map::new();
    let kind = b.text("type").unwrap_or("");
    match kind {
        "markdown" => {
            out.put("type", kind);
            out.put("text", text_field(b.at("text"), 8000, "markdown")?);
        }
        "metric" => {
            out.put("type", kind);
            out.put("label", short(b.at("label"))?);
            out.put("value", short(b.at("value"))?);
            out.put("note", if bk_base::json::truthy(b.at("note")) { short(b.at("note"))? } else { String::new() });
        }
        "list" => {
            out.put("type", kind);
            out.put("items", Value::Array(texts(b.at("items"), 40, 800, "item", "list")?));
        }
        "table" => {
            let columns = list(b.at("columns"), 10, |column| short(column).map(Value::String), "columns")?;
            let rows = list(
                b.at("rows"),
                50,
                |row| {
                    let Some(cells) = row.as_array().filter(|cells| cells.len() == columns.len()) else { refuse!("Each table row needs one cell per column") };
                    cells
                        .iter()
                        .map(|cell| match cell.as_str() {
                            Some(text) if js::len(text) <= 500 => Ok(cell.clone()),
                            _ => Err(Error::new("Invalid table cell")),
                        })
                        .collect::<Result<Vec<_>>>()
                        .map(Value::Array)
                },
                "rows",
            )?;
            out.put("type", kind);
            out.put("columns", Value::Array(columns));
            out.put("rows", Value::Array(rows));
        }
        "bars" => {
            out.put("type", kind);
            out.put("label", short(b.at("label"))?);
            let items = list(
                b.at("items"),
                30,
                |item| {
                    if finite(item.at("value")).is_none_or(|value| value < 0.0) {
                        refuse!("Bar values must be nonnegative numbers");
                    }
                    Ok(json!({"label": short(item.at("label"))?, "value": item.at("value").clone()}))
                },
                "bars",
            )?;
            out.put("items", Value::Array(items));
        }
        "progress" => {
            let (value, max) = (finite(b.at("value")), finite(b.at("max")));
            let (Some(number), Some(top)) = (value, max) else { refuse!("Progress needs a nonnegative value and a positive max") };
            if top <= 0.0 || number < 0.0 {
                refuse!("Progress needs a nonnegative value and a positive max");
            }
            out.put("type", kind);
            out.put("label", short(b.at("label"))?);
            out.put("value", if number < top { b.at("value").clone() } else { b.at("max").clone() });
            out.put("max", b.at("max").clone());
            out.put("note", if bk_base::json::truthy(b.at("note")) { short(b.at("note"))? } else { String::new() });
        }
        "badges" => {
            out.put("type", kind);
            let items = list(
                b.at("items"),
                12,
                |item| {
                    let label = text_field(item.at("label"), 60, "badge")?;
                    let tone = item.text("tone").filter(|tone| TONES.contains(tone)).unwrap_or("neutral");
                    Ok(json!({"label": label, "tone": tone}))
                },
                "badges",
            )?;
            out.put("items", Value::Array(items));
        }
        "line" => {
            let labels = texts(b.at("labels"), 120, 40, "label", "labels")?;
            let series = list(
                b.at("series"),
                6,
                |series| {
                    let values = series.at("values");
                    if !values.as_array().is_some_and(|values| values.len() == labels.len() && values.iter().all(|value| finite(value).is_some())) {
                        refuse!("Each line series needs one number per label");
                    }
                    Ok(json!({"name": short(series.at("name"))?, "values": values.clone()}))
                },
                "series",
            )?;
            out.put("type", kind);
            out.put("label", short(b.at("label"))?);
            out.put("labels", Value::Array(labels));
            out.put("series", Value::Array(series));
        }
        "html" => {
            out.put("type", kind);
            let height = finite(b.at("height")).map_or(320.0, |height| js::round(height).clamp(80.0, 1200.0));
            out.put("height", bk_base::json::number(height));
            if b.at("sqlite") == &Value::Bool(true) {
                out.put("sqlite", true);
            }
            if b.has("html") {
                let mut page = json!({"html": b.at("html").clone()});
                if b.has("data") {
                    page.put("data", b.at("data").clone());
                }
                out.put("pending", frames.fields(&page)?);
            } else {
                out.put("keep", true);
                if b.has("data") {
                    let page = frames.fields(&json!({"html": "-", "data": b.at("data").clone()}))?;
                    out.put("pending", json!({"json": page.at("json").clone()}));
                }
            }
        }
        _ => refuse!("Unknown panel block"),
    }
    Ok(Value::Object(out))
}

/// One to eighteen checked blocks, at most two of them html, whose size (apart from the pages) is under 48000 characters.
pub fn rich_blocks(value: &Value, frames: &dyn Frames) -> Result<Vec<Value>> {
    let blocks = list(value, 18, |item| block(item, frames), "blocks")?;
    if blocks.iter().filter(|b| b.text("type") == Some("html")).count() > 2 {
        refuse!("Use at most two html blocks.");
    }
    // A frame's page is stored on its own, so it doesn't count toward the size of the blocks.
    let kept: Vec<Value> = blocks
        .iter()
        .map(|block| {
            let mut block = block.clone();
            block.drop_field("pending");
            block
        })
        .collect();
    if js::len(&js::stringify(&Value::Array(kept))) > 48000 {
        refuse!("Content exceeds 48000 characters");
    }
    Ok(blocks)
}

/// What a store of pages is told besides the page.
#[derive(Default)]
pub struct Stored<'a> {
    /// Panels and spaces keep versions of a page.
    pub versioned: bool,
    /// The whole call opted into a SQLite database.
    pub sqlite: bool,
    pub title: Option<&'a str>,
    pub revision: Option<i64>,
    pub previous_title: Option<&'a str>,
    pub previous_revision: Option<i64>,
}

impl Stored<'_> {
    /// The options of a page, as the pages' store takes them. `first` goes first (`sqlite` or `versioned`).
    fn options(&self, first: Vec<(&str, Value)>, previous: bool) -> Value {
        let mut out = Map::new();
        for (key, value) in first {
            out.put(key, value);
        }
        if let Some(title) = self.title {
            out.put("title", title);
        }
        if let Some(revision) = self.revision {
            out.put("revision", revision);
        }
        if previous {
            if let Some(title) = self.previous_title {
                out.put("previousTitle", title);
            }
            if let Some(revision) = self.previous_revision {
                out.put("previousRevision", revision);
            }
        }
        Value::Object(out)
    }
}

/// Stores the pages of checked html blocks as frames of `owner` and gives the blocks as they are kept:
/// `{ type: "html", frame, height }`. `previous` is the owner's current blocks: an html block sent without a page keeps the
/// page at the same position, with new data when some was sent.
pub fn store_frames(
    frames: &dyn Frames,
    state: &mut State,
    owner: &str,
    bot: &str,
    blocks: &[Value],
    previous: &[Value],
    options: &Stored,
) -> Result<Vec<Value>> {
    let previous_html: Vec<&Value> = previous.iter().filter(|p| p.text("type") == Some("html")).collect();
    let mut used: Vec<String> = Vec::new();
    let take = |candidate: &Value, used: &mut Vec<String>| -> bool {
        let frame = candidate.text("frame").unwrap_or("").to_owned();
        if used.contains(&frame) {
            return false;
        }
        used.push(frame);
        true
    };
    let mut html_index = 0;
    let mut matched: Vec<Option<Value>> = Vec::new();
    for (index, b) in blocks.iter().enumerate() {
        if b.text("type") != Some("html") {
            matched.push(None);
            continue;
        }
        let by_place = previous.get(index).filter(|p| p.text("type") == Some("html"));
        let old = if let Some(candidate) = by_place.filter(|candidate| take(candidate, &mut used)) {
            Some(candidate.clone())
        } else if let Some(candidate) = previous_html.get(html_index).filter(|candidate| take(candidate, &mut used)) {
            Some((*candidate).clone())
        } else {
            let fallback = previous_html.iter().find(|candidate| !used.iter().any(|frame| Some(frame.as_str()) == candidate.text("frame")));
            if let Some(fallback) = fallback {
                take(fallback, &mut used);
            }
            fallback.map(|found| (*found).clone())
        };
        html_index += 1;
        if b.truthy("keep") && old.is_none() {
            refuse!(
                "{}",
                if previous.is_empty() { "An html block needs its page in `html`." } else { "This panel has no html block to keep. Send the page in `html`." }
            );
        }
        matched.push(old);
    }
    let mut out = Vec::new();
    for (b, old) in blocks.iter().zip(matched) {
        if b.text("type") != Some("html") {
            out.push(b.clone());
            continue;
        }
        let want_sqlite = b.at("sqlite") == &Value::Bool(true) || options.sqlite;
        let keep = b.truthy("keep");
        let pending = b.at("pending");
        let shown = |frame: &str| json!({"type": "html", "frame": frame, "height": b.at("height").clone()});
        if options.versioned {
            if keep && pending.is_null() {
                let old = old.as_ref().map(|old| old.text("frame").unwrap_or("")).unwrap_or("");
                if want_sqlite && !frames.has_sqlite(state, old) {
                    let page = json!({"html": frames.html(state, old), "json": js::stringify(&frames.data(state, old))});
                    frames.update(state, old, &page, &options.options(vec![("sqlite", true.into())], true))?;
                }
                out.push(shown(old));
                continue;
            }
            if let Some(old) = &old {
                let frame = old.text("frame").unwrap_or("");
                let page = if keep { json!({"html": frames.html(state, frame), "json": pending.at("json").clone()}) } else { pending.clone() };
                let first = if want_sqlite { vec![("sqlite", true.into())] } else { Vec::new() };
                frames.update(state, frame, &page, &options.options(first, true))?;
                out.push(shown(frame));
                continue;
            }
            let created =
                frames.create(state, owner, bot, pending, &options.options(vec![("versioned", true.into()), ("sqlite", want_sqlite.into())], false))?;
            out.push(shown(&created));
            continue;
        }
        let old_frame = old.as_ref().and_then(|old| old.text("frame")).unwrap_or("");
        if keep && pending.is_null() {
            out.push(shown(old_frame));
            continue;
        }
        let page = if keep { json!({"html": frames.html(state, old_frame), "json": pending.at("json").clone()}) } else { pending.clone() };
        let created = frames.create(state, owner, bot, &page, &json!({}))?;
        out.push(shown(&created));
    }
    Ok(out)
}
