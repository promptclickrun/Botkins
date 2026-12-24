//! Exports of the wiki (a zip of Markdown files, one document as HTML or PDF) and of the usage
//! report (CSV, PNG or HTML): saved where the person chooses, or sent as a file in the answer.
//! Follows `runtime.mjs` (`exportWiki`, `recordExport`, the usage exports) and `phonefiles.mjs`.
//!
//! The layout of a document is the window's own code, which this crate does not have: the host
//! gives it through [`WikiLayout`] and [`UsageLayout`].

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    task::{Context, Poll, Waker},
};

use bk_base::{Error, Json, Result, Value, js, json::truthy, now_ms, refuse, time};
use bk_cards::artifacts::{Artifacts, Ctx, Record};
use bk_core::{BoxFuture, Call, Workspace};
use bk_models::{
    friendly_model,
    usage::{CsvAsk, usage_csv},
    usage_export::{ExportContext, ExportFile, ExportLayout, ExportTools, FileBody, HtmlParts, file_answer, usage_export_file},
};
use bk_plugins::zip::{ZipFileEntry, ZipTime, zip};
use parking_lot::{Mutex, RwLock};
use serde_json::json;

use crate::wiki::Wiki;

/// The most a page of an export may hold, in UTF-16 units.
const MAX_HTML: usize = 40_000_000;
const CHOOSE_FORMAT: &str = "Choose a format to export.";

/// The window's layout of a wiki export as one document.
pub trait WikiLayout: Send + Sync {
    /// The page for a title and the pages `Wiki::export_pages` gave.
    fn document(&self, title: &str, pages: &[Value]) -> String;
}

/// The window's layout of the usage export.
pub trait UsageLayout: ExportLayout + Send + Sync {}
impl<T: ExportLayout + Send + Sync> UsageLayout for T {}

/// The plans and limits of the providers (`ProviderUsage.list`).
pub trait ProviderLimits: Send + Sync {
    /// Every provider's plan and limits. An error counts as none.
    fn list(&self) -> BoxFuture<std::result::Result<Vec<Value>, String>>;
}

/// What the host gives for the exports, once it has it.
#[derive(Default)]
pub struct Hooks {
    pub wiki_layout: Option<Arc<dyn WikiLayout>>,
    pub usage_layout: Option<Arc<dyn UsageLayout>>,
    pub limits: Option<Arc<dyn ProviderLimits>>,
}

/// The export calls.
pub struct Exports {
    wiki: Arc<Wiki>,
    /// The file the last wiki export saved.
    last: Mutex<Option<PathBuf>>,
    pub(crate) hooks: RwLock<Hooks>,
}

/// The layout the context holds, which is generic over its type.
struct Layout(Arc<dyn UsageLayout>);

impl ExportLayout for Layout {
    fn check_request(&self, request: &Value) -> std::result::Result<Value, String> {
        self.0.check_request(request)
    }
    fn name(&self, checked: &Value) -> String {
        self.0.name(checked)
    }
    fn tab_csv(&self, report: &Value, tab: &str, limits: &[Value]) -> String {
        self.0.tab_csv(report, tab, limits)
    }
    fn html(&self, parts: &HtmlParts) -> String {
        self.0.html(parts)
    }
    fn width(&self, checked: &Value) -> u32 {
        self.0.width(checked)
    }
}

/// What an export asks of the host, answered at once: the limits are fetched before, and the page is
/// drawn after, so the state is not held while either waits.
struct Tools {
    limits: Vec<Value>,
    picture: Mutex<Option<(String, u32)>>,
}

impl ExportTools for Tools {
    fn limits(&self) -> impl Future<Output = std::result::Result<Vec<Value>, String>> + Send {
        std::future::ready(Ok(self.limits.clone()))
    }

    fn snapshot(&self, html: &str, width: u32, _scale: u32) -> impl Future<Output = Option<std::result::Result<Vec<u8>, String>>> + Send {
        *self.picture.lock() = Some((html.to_owned(), width));
        std::future::ready(Some(Ok(Vec::new())))
    }

    fn model_name(&self, id: &str, _provider: Option<&str>) -> String {
        friendly_model(id)
    }
}

/// The answer of a future that has none to wait for.
fn at_once<T>(future: impl Future<Output = T>) -> Option<T> {
    let mut future = std::pin::pin!(future);
    match future.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(answer) => Some(answer),
        Poll::Pending => None,
    }
}

/// The name a wiki export is saved under, without its ending (`wikiExportName`).
pub fn wiki_export_name(title: &Value) -> String {
    let text = if title.is_null() { "Wiki".to_owned() } else { js::string(title) };
    let mut plain = String::new();
    let mut gap = false;
    for c in text.chars() {
        if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c <= '\u{1f}' || js::is_space(c) {
            gap = true;
        } else {
            if gap && !plain.is_empty() {
                plain.push(' ');
            }
            gap = false;
            plain.push(c);
        }
    }
    // The cut is made after the trim and not trimmed again, so a name may end in a space.
    let name = js::head(&plain, 80);
    format!("{} wiki export", if name.is_empty() { "Wiki" } else { name })
}

fn zip_time(ms: Option<i64>) -> Option<ZipTime> {
    let at = time::in_zone(ms?, None);
    Some(ZipTime {
        year: i32::from(at.year()),
        month: at.month() as u32,
        day: at.day() as u32,
        hour: at.hour() as u32,
        minute: at.minute() as u32,
        second: at.second() as u32,
    })
}

fn zipped(name: &str, files: Vec<crate::wiki::ExportFile>) -> Result<Vec<u8>> {
    let entries: Vec<ZipFileEntry> =
        files.into_iter().map(|file| ZipFileEntry { path: format!("{name}/{}", file.path), data: file.data.into_bytes(), time: zip_time(file.time) }).collect();
    zip(&entries)
}

fn object(value: &Value) -> &Value {
    if value.is_object() { value } else { &Value::Null }
}

impl Exports {
    pub fn new(wiki: Arc<Wiki>) -> Self {
        Self { wiki, last: Mutex::new(None), hooks: RwLock::new(Hooks::default()) }
    }

    fn usage_layout(&self) -> Result<Layout> {
        self.hooks.read().usage_layout.clone().map(Layout).ok_or_else(|| Error::new("This computer can't lay out a usage export."))
    }

    /// Keeps a file the person saved as a file of a bot, so the app can show it. The bot is the owner's
    /// choice, else the one of the chat the window shows, else the first.
    pub fn record(&self, ws: &Arc<Workspace>, path: &Path, owner: Option<&str>) {
        let Some(artifacts) = ws.get::<Artifacts>() else { return };
        let viewing = ws.host.window_viewing();
        let state = ws.read();
        let chat = viewing.as_deref().and_then(|id| state.chat(id));
        let bot_id = owner.map(str::to_owned).or_else(|| chat.map(|chat| chat.bot_id.clone())).or_else(|| state.bots().first().map(|bot| bot.id.clone()));
        let Some(bot_id) = bot_id.filter(|id| !id.is_empty()) else { return };
        let chat_id = chat.filter(|chat| chat.bot_id == bot_id).map(|chat| chat.id.clone());
        let record = Record { bot_id, chat_id, source: "export".into(), ..Record::default() };
        artifacts.record(&Ctx { ws, state: &state }, &path.to_string_lossy(), &record);
    }

    /// Keeps a file the answer carries as one of the first bot's.
    fn kept(&self, ws: &Arc<Workspace>, file: &ExportFile) -> Result<Value> {
        let json = file.to_json();
        if let Some(artifacts) = ws.get::<Artifacts>() {
            let state = ws.read();
            artifacts.exported(&Ctx { ws, state: &state }, &json, None)?;
        }
        Ok(json)
    }

    async fn choose(&self, ws: &Arc<Workspace>, title: &str, default: PathBuf, kind: &str, ext: &str) -> Result<Option<PathBuf>> {
        let options = json!({"title": title, "defaultPath": default.to_string_lossy(), "filters": [{"name": kind, "extensions": [ext]}]});
        ws.host.choose_save(options).await
    }

    async fn save(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        tokio::fs::write(path, bytes).await.map_err(|error| Error::system(error.to_string()))
    }

    /// `exportWiki(request)`: saves an export where the person chooses. The path, or null when they cancel.
    pub async fn export_wiki(&self, ws: &Arc<Workspace>, request: &Value) -> Result<Value> {
        let request = object(request);
        let name = wiki_export_name(request.at("title"));
        let (kind, ext) = match request.text("format") {
            Some("zip") => ("Zip archive", "zip"),
            Some("html") => ("Web page", "html"),
            Some("pdf") => ("PDF", "pdf"),
            _ => refuse!("{CHOOSE_FORMAT}"),
        };
        let data = if ext == "zip" {
            let files = self.wiki.export_files(request.at("paths"), request.at("title"), truthy(request.at("everything")))?;
            zipped(&name, files)?
        } else {
            let html = request.text("html").filter(|html| !js::trim(html).is_empty() && js::len(html) <= MAX_HTML);
            let Some(html) = html else { refuse!("There is nothing to export.") };
            if ext == "html" { html.as_bytes().to_vec() } else { ws.host.pdf(html.to_owned()).await? }
        };
        let default = ws.host.documents().join(format!("{name}.{ext}"));
        let Some(path) = self.choose(ws, "Export wiki", default, kind, ext).await? else { return Ok(Value::Null) };
        self.save(&path, &data).await?;
        self.record(ws, &path, None);
        *self.last.lock() = Some(path.clone());
        Ok(path.to_string_lossy().into_owned().into())
    }

    /// `exportWikiFile(request)`: the export as a file in the answer.
    pub async fn export_wiki_file(&self, ws: &Arc<Workspace>, request: &Value) -> Result<Value> {
        let request = object(request);
        let format = request.text("format").filter(|format| ["zip", "html", "pdf"].contains(format));
        let Some(format) = format else { refuse!("{CHOOSE_FORMAT}") };
        let name = wiki_export_name(request.at("title"));
        let file = if format == "zip" {
            let files = self.wiki.export_files(request.at("paths"), request.at("title"), request.at("everything") == &Value::Bool(true))?;
            file_answer(&format!("{name}.zip"), FileBody::Bytes(zipped(&name, files)?))?
        } else {
            let layout = self.hooks.read().wiki_layout.clone().ok_or_else(|| Error::new("This computer can't lay out a wiki export."))?;
            let title = if request.at("title").is_null() { String::new() } else { js::string(request.at("title")) };
            let title = js::trim(&title);
            let html = layout.document(if title.is_empty() { "Wiki" } else { title }, &self.wiki.export_pages(request.at("paths"))?);
            if format == "html" {
                file_answer(&format!("{name}.html"), FileBody::Text(html))?
            } else {
                file_answer(&format!("{name}.pdf"), FileBody::Bytes(ws.host.pdf(html).await?))?
            }
        };
        self.kept(ws, &file)
    }

    /// `revealWikiExport()`: shows the file the last export saved.
    pub fn reveal_export(&self, ws: &Arc<Workspace>) -> Result<Value> {
        let last = self.last.lock().clone();
        if let Some(path) = last {
            ws.host.show_in_folder(&path.to_string_lossy())?;
        }
        Ok(Value::Null)
    }

    /// `revealWiki(path)`: shows the wiki folder, or one page's file.
    pub async fn reveal(&self, ws: &Arc<Workspace>, path: &Value) -> Result<Value> {
        let target = match path.as_str().filter(|path| !path.is_empty()) {
            Some(path) => self.wiki.file(&crate::wiki::wiki_path(Some(path))?)?,
            None => self.wiki.root().to_path_buf(),
        };
        if target == self.wiki.root() {
            ws.host.open_path(&target.to_string_lossy()).await?;
        } else {
            ws.host.show_in_folder(&target.to_string_lossy())?;
        }
        Ok(Value::Null)
    }

    async fn usage_file(&self, ws: &Arc<Workspace>, request: &Value, unlimited: bool) -> Result<ExportFile> {
        let layout = self.usage_layout()?;
        // Only a request that asks for the plans and limits waits for the providers.
        let wants =
            layout.check_request(request).map(|checked| checked.text("scope") == Some("full") || checked.text("tab") == Some("limits")).unwrap_or(false);
        let held = self.hooks.read().limits.clone();
        let limits = match held.filter(|_| wants) {
            Some(limits) => limits.list().await.unwrap_or_default(),
            None => Vec::new(),
        };
        let tools = Tools { limits, picture: Mutex::new(None) };
        let zone = time::local_zone();
        let made = {
            let state = ws.read();
            let context = ExportContext { state: &state, time_zone: Some(zone.as_str()), now: now_ms(), layout: &layout, tools: &tools, unlimited };
            at_once(usage_export_file(request, &context))
        };
        let mut file = made.ok_or_else(|| Error::system("the usage export waited for something"))??;
        let picture = tools.picture.lock().take();
        if let (Some((html, width)), FileBody::Bytes(_)) = (picture, &file.body) {
            let png = match ws.host.page_picture(html, width).await {
                Err(error) if error.code() == Some("HOST_UNAVAILABLE") => refuse!("This computer can't make a picture. Export HTML or CSV instead."),
                other => other?,
            };
            file = if unlimited { ExportFile { name: file.name, body: FileBody::Bytes(png) } } else { file_answer(&file.name, FileBody::Bytes(png))? };
        }
        Ok(file)
    }

    /// `exportUsageText(days, options)`: the CSV of 1, 7, 30 or 90 days, as a file in the answer.
    pub fn usage_text(&self, ws: &Arc<Workspace>, days: &Value, options: &Value) -> Result<Value> {
        let Some(days) = days.as_f64().filter(|days| [1.0, 7.0, 30.0, 90.0].contains(days)) else { refuse!("Choose today, 7, 30 or 90 days") };
        let csv = self.csv(ws, days as i64, options)?;
        let file = file_answer(&format!("botkins-usage-{}d.csv", days as i64), FileBody::Text(csv))?;
        self.kept(ws, &file)
    }

    fn csv(&self, ws: &Arc<Workspace>, days: i64, options: &Value) -> Result<String> {
        let zone = time::local_zone();
        let harness = options.is_object().then(|| options.text("harness")).flatten();
        let range = options.is_object().then(|| options.at("range")).filter(|range| range.is_object());
        let state = ws.read();
        usage_csv(&state, &CsvAsk { days, now: now_ms(), time_zone: Some(zone.as_str()), harness, range })
    }

    /// `exportUsageFile(request)`: the usage export as a file in the answer, kept as the first bot's.
    pub async fn usage_file_answer(&self, ws: &Arc<Workspace>, request: &Value) -> Result<Value> {
        let file = self.usage_file(ws, request, false).await?;
        self.kept(ws, &file)
    }

    /// `usageExportHere(request)`: the same file, kept nowhere.
    pub async fn usage_here(&self, ws: &Arc<Workspace>, request: &Value) -> Result<Value> {
        Ok(self.usage_file(ws, request, true).await?.to_json())
    }

    /// `saveUsageExport(request)`: saves the export where the person chooses. False when they cancel.
    pub async fn save_usage(&self, ws: &Arc<Workspace>, request: &Value) -> Result<Value> {
        let file = self.usage_file(ws, request, true).await?;
        let ext = file.name.rsplit('.').next().unwrap_or_default().to_owned();
        let kind = match ext.as_str() {
            "csv" => "CSV",
            "png" => "PNG Image",
            "html" => "Web page",
            other => other,
        };
        let default = ws.host.documents().join(&file.name);
        let Some(path) = self.choose(ws, "Export usage", default, kind, &ext).await? else { return Ok(false.into()) };
        let bytes = match &file.body {
            FileBody::Text(text) => text.as_bytes().to_vec(),
            FileBody::Bytes(bytes) => bytes.clone(),
        };
        self.save(&path, &bytes).await?;
        self.record(ws, &path, None);
        Ok(true.into())
    }

    /// `exportUsage(days, options)`: saves the CSV of the days where the person chooses.
    pub async fn save_csv(&self, ws: &Arc<Workspace>, days: &Value, options: &Value) -> Result<Value> {
        let csv = self.csv(ws, bk_base::json::whole(days).unwrap_or(30), options)?;
        let default = PathBuf::from(format!("botkins-usage-{}d.csv", js::string(days)));
        let Some(path) = self.choose(ws, "Export usage", default, "CSV", "csv").await? else { return Ok(false.into()) };
        self.save(&path, csv.as_bytes()).await?;
        self.record(ws, &path, None);
        Ok(true.into())
    }
}

/// The wiki-export request of a call: its place is the first argument.
pub fn request_of(call: &Call) -> Value {
    if truthy(call.args.at(0)) { call.args.at(0).clone() } else { Value::Object(Default::default()) }
}
