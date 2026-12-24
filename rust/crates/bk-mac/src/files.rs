//! Files handed to a window that can't show a save or an open dialog: a paired phone, or another
//! computer using this one (`desktop/desktop/phonefiles.mjs`, capability "files-v1").
//!
//! Each call answers the file itself, with a name to save it under: `{ name, text }` for text,
//! `{ name, base64 }` for a zip or a PDF. Where it goes is then the person's choice on their own
//! device. A file travels in one answer of the Link, so it has a size limit, said in words.

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_core::BoxFuture;

/// What a window names when it takes files this way.
pub const FILES: &str = "files-v1";
/// The most one file may weigh, in bytes. The Link carries 6 MB in a call, and base64 adds a third.
pub const MAX_FILE: usize = 4_000_000;

/// What goes in a file.
pub enum Data<'a> {
    Text(&'a str),
    Bytes(&'a [u8]),
}

fn megabytes(bytes: usize) -> String {
    let text = js::fixed(bytes as f64 / 1_000_000.0, 1);
    text.strip_suffix(".0").map_or(text.clone(), str::to_owned)
}

/// A file as an answer: text as it is, anything else as base64. Refused in words when it is too
/// large to send.
pub fn file_answer(name: &str, data: Data) -> Result<Value> {
    let bytes = match &data {
        Data::Text(text) => text.len(),
        Data::Bytes(bytes) => bytes.len(),
    };
    if bytes > MAX_FILE {
        refuse!(
            "That file is {} MB, and at most {} MB can be sent in one piece. Export less at once, or export it on the computer itself.",
            megabytes(bytes),
            megabytes(MAX_FILE)
        );
    }
    Ok(match data {
        Data::Text(text) => json!({"name": name, "text": text}),
        Data::Bytes(bytes) => json!({"name": name, "base64": STANDARD.encode(bytes)}),
    })
}

/// The usage report of today, or the last 7, 30 or 90 days as a CSV file. `csv` makes the text.
pub fn usage_file(days: &Value, csv: impl FnOnce(i64) -> String) -> Result<Value> {
    let Some(days) = days.as_f64().filter(|days| [1.0, 7.0, 30.0, 90.0].contains(days)).map(|days| days as i64) else {
        refuse!("Choose today, 7, 30 or 90 days");
    };
    file_answer(&format!("botkins-usage-{days}d.csv"), Data::Text(&csv(days)))
}

/// The name a wiki export is saved under, without its ending.
pub fn wiki_export_name(title: &Value) -> String {
    let given = if title.is_null() { "Wiki".to_owned() } else { js::string(title) };
    let cleaned: String =
        given.chars().map(|c| if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'..='\u{1f}') { ' ' } else { c }).collect();
    // The replaced runs collapse with the white space: one space for any run of them.
    let one = js::one_line(&cleaned);
    let cut = js::head(&one, 80);
    format!("{} wiki export", if cut.is_empty() { "Wiki" } else { cut })
}

/// What a wiki export needs of the wiki, the zip maker, the PDF maker and the layout of the window.
pub trait WikiFiles: Send + Sync {
    /// The files of the export: each `{ path, ... }`.
    fn export_files(&self, paths: &Value, title: &Value, everything: bool) -> Vec<Value>;
    /// The pages of the export, for the document.
    fn export_pages(&self, paths: &Value) -> Value;
    fn zip(&self, files: Vec<Value>) -> Result<Vec<u8>>;
    /// The document the window lays out (`exportDocument` of `src/wikiExportDoc.tsx`).
    fn document(&self, title: &str, pages: Value) -> BoxFuture<Result<String>>;
    fn pdf(&self, html: String) -> BoxFuture<Result<Vec<u8>>>;
}

/// A wiki export as a file: `{ format: "zip" | "html" | "pdf", paths, title, everything? }`.
pub async fn wiki_file(options: &Value, wiki: &dyn WikiFiles) -> Result<Value> {
    let format = options.text("format").filter(|format| ["zip", "html", "pdf"].contains(format));
    let Some(format) = format else { refuse!("Choose a format to export.") };
    let name = wiki_export_name(options.at("title"));
    if format == "zip" {
        let files = wiki
            .export_files(options.at("paths"), options.at("title"), options.yes("everything"))
            .into_iter()
            .map(|mut file| {
                let path = format!("{name}/{}", file.text("path").map_or_else(|| js::string(file.at("path")), str::to_owned));
                bk_base::JsonMut::put(&mut file, "path", path);
                file
            })
            .collect();
        return file_answer(&format!("{name}.zip"), Data::Bytes(&wiki.zip(files)?));
    }
    let title = if options.at("title").is_null() { String::new() } else { js::string(options.at("title")) };
    let title = js::trim(&title);
    let html = wiki
        .document(if title.is_empty() { "Wiki" } else { title }, wiki.export_pages(options.at("paths")))
        .await
        .map_err(|error| Error::new(error.message()))?;
    if format == "html" {
        return file_answer(&format!("{name}.html"), Data::Text(&html));
    }
    file_answer(&format!("{name}.pdf"), Data::Bytes(&wiki.pdf(html).await?))
}
