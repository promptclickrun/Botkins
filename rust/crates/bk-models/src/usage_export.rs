//! The Usage screen's export ("usage-export-v1"; `usage-export.mjs`): CSV, PNG or HTML, of the view that is open
//! (its tab, range and harness) or of the full report (every tab, every harness). PNG and HTML come in portrait,
//! laid out as the phone shows Usage, or landscape, as the computer does.
//!
//! The layout is the window's own (`src/shared/usageExport.ts`, compiled into `generated/usage-export-doc.mjs`),
//! so every device gets the same file: here it is the caller's [`ExportLayout`]. This file does what surrounds it:
//! which reports the layout is given, the limits of plans, the size a phone can be sent, and the file answer.

use std::future::Future;

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Map, Value, js, json::truthy, refuse};
use bk_state::State;

use crate::usage::{CsvAsk, ReportOptions, usage_csv, usage_report};

/// The phone may offer the new export menu only when the computer says so.
pub const USAGE_EXPORT: &str = "usage-export-v1";
/// A usage report or export may cover a custom range (`{ from, to }`) in place of 7, 30 or 90 days.
pub const USAGE_RANGE: &str = "usage-range-v1";
/// The most one file may weigh, in bytes. The link carries 6 MB in a call, and base64 adds a third.
pub const MAX_FILE: usize = 4_000_000;

/// What the layout is given to write a page.
pub struct HtmlParts<'a> {
    /// The report of the view.
    pub report: &'a Value,
    /// The report of everything, every harness and bot.
    pub full: &'a Value,
    /// The plans and limits cards.
    pub limits: &'a [Value],
    pub request: &'a Value,
    /// When it was made, ms since 1970.
    pub made: i64,
    /// A model's name as people read it, or its id (`id`, `provider`).
    pub model_name: &'a dyn Fn(&str, Option<&str>) -> String,
}

/// The window's own layout of the export.
pub trait ExportLayout {
    /// The request checked and completed, or the sentence saying what is wrong with it.
    fn check_request(&self, request: &Value) -> Result<Value, String>;
    /// The file's name.
    fn name(&self, checked: &Value) -> String;
    /// The table of one tab as CSV.
    fn tab_csv(&self, report: &Value, tab: &str, limits: &[Value]) -> String;
    /// The page as HTML.
    fn html(&self, parts: &HtmlParts) -> String;
    /// The width of the picture of the page, in pixels.
    fn width(&self, checked: &Value) -> u32;
}

/// What the host gives to make an export.
pub trait ExportTools {
    /// The providers' plans and limits (`ProviderUsage.list`), for the tab that shows them. An error counts as none.
    fn limits(&self) -> impl Future<Output = Result<Vec<Value>, String>> + Send;
    /// A PNG of a page (the host's snapshot), or nothing when this computer can't make a picture.
    fn snapshot(&self, html: &str, width: u32, scale: u32) -> impl Future<Output = Option<Result<Vec<u8>, String>>> + Send;
    /// A model's name as people read it, or its id.
    fn model_name(&self, id: &str, provider: Option<&str>) -> String;
}

/// A file as an answer: text as it is, anything else as base64.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileBody {
    Text(String),
    Bytes(Vec<u8>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExportFile {
    pub name: String,
    pub body: FileBody,
}

impl ExportFile {
    /// `{ name, text }` or `{ name, base64 }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("name".into(), self.name.as_str().into());
        match &self.body {
            FileBody::Text(text) => out.insert("text".into(), text.as_str().into()),
            FileBody::Bytes(bytes) => out.insert("base64".into(), STANDARD.encode(bytes).into()),
        };
        Value::Object(out)
    }
}

fn megabytes(bytes: usize) -> String {
    let text = js::fixed(bytes as f64 / 1_000_000.0, 1);
    text.strip_suffix(".0").unwrap_or(&text).to_owned()
}

/// A file as an answer. Refused in words when it is too large to send.
pub fn file_answer(name: &str, body: FileBody) -> bk_base::Result<ExportFile> {
    let bytes = match &body {
        FileBody::Text(text) => text.len(),
        FileBody::Bytes(bytes) => bytes.len(),
    };
    if bytes > MAX_FILE {
        refuse!(
            "That file is {} MB, and at most {} MB can be sent in one piece. Export less at once, or export it on the computer itself.",
            megabytes(bytes),
            megabytes(MAX_FILE)
        );
    }
    Ok(ExportFile { name: name.to_owned(), body })
}

/// Plans and limits as a card of the export: only what is shown, never an account's secrets.
fn limits_cards(list: &[Value]) -> Vec<Value> {
    list.iter()
        .map(|entry| {
            let mut card = Map::new();
            for key in ["provider", "name"] {
                if entry.has(key) {
                    card.insert(key.into(), entry.at(key).clone());
                }
            }
            if truthy(entry.at("plan")) {
                card.insert("plan".into(), entry.at("plan").clone());
            }
            let limits = entry.list("limits").iter().map(|each| {
                let mut limit = Map::new();
                for key in ["label", "percentUsed", "percentRemaining", "unlimited", "used", "limit", "unit"] {
                    if each.has(key) {
                        limit.insert(key.into(), each.at(key).clone());
                    }
                }
                Value::Object(limit)
            });
            card.insert("limits".into(), Value::Array(limits.collect()));
            for key in ["note", "error"] {
                if truthy(entry.at(key)) {
                    card.insert(key.into(), entry.at(key).clone());
                }
            }
            Value::Object(card)
        })
        .collect()
}

/// What an export is made with.
pub struct ExportContext<'a, L: ExportLayout, T: ExportTools> {
    pub state: &'a State,
    pub time_zone: Option<&'a str>,
    pub now: i64,
    pub layout: &'a L,
    pub tools: &'a T,
    /// A file is not limited to what a phone is sent in one piece (an export on the computer itself).
    pub unlimited: bool,
}

/// The export as a file. `request` is `{ days, tab, scope, format, orientation?, harness?, botId?, range? }`.
pub async fn usage_export_file<L: ExportLayout, T: ExportTools>(request: &Value, context: &ExportContext<'_, L, T>) -> bk_base::Result<ExportFile> {
    let ExportContext { state, time_zone, now, layout, tools, unlimited } = *context;
    let checked = layout.check_request(request).map_err(Error::new)?;
    let name = layout.name(&checked);
    let report_of = |harness: Option<&str>, bot_id: Option<&str>| {
        let mut args = Map::new();
        args.insert("days".into(), checked.at("days").clone());
        args.insert("now".into(), now.into());
        if let Some(zone) = time_zone {
            args.insert("timeZone".into(), zone.into());
        }
        for (key, value) in [("harness", harness), ("botId", bot_id)] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                args.insert(key.into(), value.into());
            }
        }
        if truthy(checked.at("range")) {
            args.insert("range".into(), checked.at("range").clone());
        }
        let args = Value::Object(args);
        usage_report(state, &ReportOptions::from_json(&args, now))
    };
    let report = report_of(checked.text("harness"), checked.text("botId"))?;
    let scope = checked.text("scope");
    let tab = checked.text("tab").unwrap_or_default();
    let needs_limits = scope == Some("full") || tab == "limits";
    let cards = if needs_limits { limits_cards(&tools.limits().await.unwrap_or_default()) } else { Vec::new() };
    let answer = |body: FileBody| if unlimited { Ok(ExportFile { name: name.clone(), body }) } else { file_answer(&name, body) };
    let range = truthy(checked.at("range")).then(|| checked.at("range"));

    let format = checked.text("format");
    if format == Some("csv") {
        // The full report is every turn, one row each; a view is the table its tab shows.
        if scope == Some("full") {
            let ask = CsvAsk { days: checked.whole("days").unwrap_or(30), now, time_zone, harness: None, range };
            return answer(FileBody::Text(usage_csv(state, &ask)?));
        }
        return answer(FileBody::Text(layout.tab_csv(&report, tab, &cards)));
    }
    let full = if scope == Some("full") { report.clone() } else { report_of(None, None)? };
    let model_name = |id: &str, provider: Option<&str>| tools.model_name(id, provider);
    let html = layout.html(&HtmlParts { report: &report, full: &full, limits: &cards, request: &checked, made: now, model_name: &model_name });
    if format == Some("html") {
        return answer(FileBody::Text(html));
    }
    // A long portrait page at twice the pixels would be too big to send to a phone in one piece.
    let scale = if scope == Some("full") && checked.text("orientation") == Some("portrait") { 1 } else { 2 };
    match tools.snapshot(&html, layout.width(&checked), scale).await {
        None => refuse!("This computer can't make a picture. Export HTML or CSV instead."),
        Some(Err(why)) => Err(Error::new(why)),
        Some(Ok(png)) => answer(FileBody::Bytes(png)),
    }
}
