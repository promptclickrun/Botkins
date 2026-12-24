//! A file dialog for a call while another computer is in use. It follows
//! `desktop/desktop/remote-dialogs.mjs`.
//!
//! The person is at this computer, so the dialog opens here; the file's text goes over the Link by the
//! call a phone uses for the same thing, and what comes back is saved here. Nothing of either computer's
//! disk is read by the other: only the text of the one file the person chose.
//!
//! Each call is bound to the computer in use when it starts. If the window moves to another computer, or
//! the session reconnects, while the dialog is open, the call stops: the chosen file is not read, and
//! nothing is sent to either computer.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::json::{Map, Value};
use bk_base::{Error, Result, js, json};
use regex::Regex;
use tokio::io::AsyncReadExt;

use crate::owner_calls::lenient_base64;

const MAX_IMPORT: u64 = 2 * 1024 * 1024;
const MAX_MEMORY_ZIP: u64 = 100 * 1024 * 1024;
const MEMORY_ZIP_CHUNK: u64 = 2 * 1024 * 1024;

/// What a call says when the window moved to another computer while its dialog was open.
pub const SWITCHED: &str = "You switched computers, so nothing was sent. Try again.";

/// The names of the dialog calls, in the order the JS lists them.
pub const DIALOG_CALL_NAMES: [&str; 10] = [
    "workflowExport",
    "workflowImport",
    "exportTemplate",
    "importTemplate",
    "exportUsage",
    "saveUsageExport",
    "exportWiki",
    "importMcpServerFile",
    "pickSkillUpload",
    "pickMemoryImportZip",
];

/// The computer a call is bound to (`remotehosts.mjs` `bind`).
#[async_trait]
pub trait Bound: Send + Sync {
    /// The id of the computer, as the window knows it.
    fn host_id(&self) -> String;
    /// False once the window moved to another computer or the session reconnected.
    fn still(&self) -> bool;
    /// A call to that computer, by the name the window uses for it.
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value>;
}

/// This computer's file dialogs. A dialog that the person cancels answers `None`.
#[async_trait]
pub trait Dialogs: Send + Sync {
    /// Opens a file dialog with `options` (`title`, `filters`, `properties`) and says the paths chosen.
    async fn open(&self, options: Value) -> Result<Option<Vec<String>>>;
    /// Opens a save dialog with `options` (`title`, `filters`, `defaultPath`) and says the path chosen.
    async fn save(&self, options: Value) -> Result<Option<String>>;
}

/// Prints HTML to a PDF here, for a computer with no screen of its own that can only lay out HTML.
#[async_trait]
pub trait Printer: Send + Sync {
    /// The bytes of the PDF.
    async fn pdf(&self, html: &str) -> Result<Vec<u8>>;
}

/// Reads a chosen skill file: `{ filename, data }` (`link/skill-import.mjs` `pickedSkill`;
/// `bk_plugins::skill_import::picked_skill` is the one to hand in).
pub type PickSkill = Arc<dyn Fn(&Path) -> Result<Value> + Send + Sync>;

/// What the dialog calls stand on.
pub struct DialogOptions {
    /// The computer in use right now.
    pub bind: Arc<dyn Fn() -> Arc<dyn Bound> + Send + Sync>,
    /// This computer's dialogs.
    pub dialogs: Arc<dyn Dialogs>,
    /// The folder a save dialog starts in.
    pub documents: Arc<dyn Fn() -> PathBuf + Send + Sync>,
    /// Prints a PDF here, when this computer can.
    pub pdf: Option<Arc<dyn Printer>>,
    /// Reads a chosen skill file.
    pub skill: PickSkill,
}

/// The dialog calls, each `(args) => answer` in the window's shape.
pub struct RemoteDialogs {
    options: DialogOptions,
}

fn bad_name() -> &'static Regex {
    static BAD: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    BAD.get_or_init(|| Regex::new(r#"[\\/:*?"<>|\x00-\x1f]+"#).expect("a fixed pattern"))
}

/// A name that is safe as a file name: no path or reserved characters, up to 120 units.
pub fn safe(name: &Value) -> String {
    match name.as_str() {
        Some(text) => js::head(js::trim(&bad_name().replace_all(text, " ")), 120).to_owned(),
        None => String::new(),
    }
}

fn arg(args: &[Value], at: usize) -> Value {
    args.get(at).cloned().unwrap_or(Value::Null)
}

/// `a ?? b` for a value that is `null` or absent.
fn or_else(value: Value, other: Value) -> Value {
    if value.is_null() { other } else { value }
}

fn system(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

/// `file?.name`, as `String(file?.name ?? "")`.
fn name_of(file: &Value) -> String {
    match file.get("name") {
        None | Some(Value::Null) => String::new(),
        Some(name) => js::string(name),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `{ name, filters: [{ name, extensions }] }` as the dialogs are given them.
fn filter(name: &str, extension: &str) -> Value {
    json!([{ "name": name, "extensions": [extension] }])
}

impl RemoteDialogs {
    /// The calls, bound to whatever computer `bind` says is in use when each one starts.
    pub fn new(options: DialogOptions) -> Self {
        Self { options }
    }

    /// Whether `name` is a dialog call.
    pub fn has(&self, name: &str) -> bool {
        DIALOG_CALL_NAMES.contains(&name)
    }

    /// Runs one dialog call. `args` may be absent (the window passes nothing), as in `args ?? []`.
    pub async fn call(&self, name: &str, args: Option<Vec<Value>>) -> Result<Value> {
        let bound = (self.options.bind)();
        let args = args.unwrap_or_default();
        match name {
            "workflowExport" => self.workflow_export(&*bound, &args).await,
            "workflowImport" => self.workflow_import(&*bound).await,
            "exportTemplate" => self.export_template(&*bound, &args).await,
            "importTemplate" => self.import_template(&*bound).await,
            "exportUsage" => self.export_usage(&*bound, &args).await,
            "saveUsageExport" => self.save_usage_export(&*bound, &args).await,
            "exportWiki" => self.export_wiki(&*bound, &args).await,
            "importMcpServerFile" => self.import_mcp_server_file(&*bound, &args).await,
            "pickSkillUpload" => self.pick_skill_upload(&*bound).await,
            "pickMemoryImportZip" => self.pick_memory_import_zip(&*bound, &args).await,
            other => Err(Error::new(format!("{other} is not a dialog call."))),
        }
    }

    /// Opens a file and says where it is, for the bound computer: stops if the window moved on while
    /// the dialog was open.
    async fn choose_file(&self, bound: &dyn Bound, mut options: Map) -> Result<Option<String>> {
        options.insert("properties".into(), json!(["openFile"]));
        let paths = self.options.dialogs.open(Value::Object(options)).await?;
        let Some(path) = paths.and_then(|paths| paths.into_iter().next()).filter(|path| !path.is_empty()) else {
            return Ok(None);
        };
        if !bound.still() {
            return Err(Error::new(SWITCHED));
        }
        Ok(Some(path))
    }

    /// Saves a file the computer laid out (`{ name, text }` or `{ name, base64 }`) where the person says.
    async fn save_answer(&self, file: &Value, options: Map, fallback: &str) -> Result<Option<String>> {
        let named = safe(file.get("name").unwrap_or(&Value::Null));
        let default_path = (self.options.documents)().join(if named.is_empty() { fallback } else { &named });
        // `{ ...options, defaultPath }` with options = { title, fallback, filters }: the fallback goes along.
        let mut asked = Map::new();
        asked.insert("title".into(), options.get("title").cloned().unwrap_or(Value::Null));
        asked.insert("fallback".into(), Value::String(fallback.to_owned()));
        asked.insert("filters".into(), options.get("filters").cloned().unwrap_or(Value::Null));
        asked.insert("defaultPath".into(), Value::String(default_path.to_string_lossy().into_owned()));
        let Some(target) = self.options.dialogs.save(Value::Object(asked)).await?.filter(|target| !target.is_empty()) else {
            return Ok(None);
        };
        let bytes = match file.get("text") {
            Some(Value::String(text)) => text.clone().into_bytes(),
            _ => match file.get("base64") {
                None | Some(Value::Null) => Vec::new(),
                Some(data) => lenient_base64(&js::string(data)),
            },
        };
        tokio::fs::write(&target, bytes).await.map_err(system)?;
        Ok(Some(target))
    }

    async fn workflow_export(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let text = bound.call("workflowExportText", vec![arg(args, 0)]).await?;
        let mut name = Value::String("workflow".into());
        if let Ok(parsed) = serde_json::from_str::<Value>(&js::string(&text))
            && let Some(found) = parsed.get("workflow").and_then(|workflow| workflow.get("name"))
            && json::truthy(found)
        {
            name = found.clone();
        }
        let file = json!({ "name": safe(&name) + ".botkins-workflow.json", "text": text });
        let options = options("Export workflow", filter("Botkins Workflow", "json"));
        Ok(Value::Bool(self.save_answer(&file, options, "workflow.botkins-workflow.json").await?.is_some()))
    }

    async fn workflow_import(&self, bound: &dyn Bound) -> Result<Value> {
        let picked = options("Import workflow", filter("Botkins Workflow", "json"));
        match self.choose_file(bound, picked).await? {
            Some(path) => bound.call("workflowImportText", vec![Value::String(chosen_text(&path).await?)]).await,
            None => Ok(Value::Null),
        }
    }

    async fn export_template(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let file = bound.call("exportTemplateText", vec![or_else(arg(args, 0), json!({}))]).await?;
        let options = options("Export bot template", filter("Bot template", "json"));
        Ok(Value::Bool(self.save_answer(&file, options, "template.json").await?.is_some()))
    }

    async fn import_template(&self, bound: &dyn Bound) -> Result<Value> {
        let picked = options("Import a bot template", filter("Bot template", "json"));
        match self.choose_file(bound, picked).await? {
            Some(path) => {
                let text = chosen_text(&path).await?;
                bound.call("importTemplateText", vec![json!({ "name": file_name(Path::new(&path)), "text": text })]).await
            }
            None => Ok(Value::Null),
        }
    }

    async fn export_usage(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let (days, given) = (arg(args, 0), arg(args, 1));
        let sent = if json::truthy(&given) { vec![days, given] } else { vec![days] };
        let file = bound.call("exportUsageText", sent).await?;
        let options = options("Export usage", filter("CSV", "csv"));
        Ok(Value::Bool(self.save_answer(&file, options, "botkins-usage.csv").await?.is_some()))
    }

    /// The Usage screen's export (`usage-export-v1`): the computer lays the file out, and it is saved here.
    async fn save_usage_export(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let file = bound.call("exportUsageFile", vec![or_else(arg(args, 0), json!({}))]).await?;
        let name = name_of(&file);
        let ext = name.rsplit('.').next().filter(|ext| !ext.is_empty()).unwrap_or("csv").to_owned();
        let kind = match ext.as_str() {
            "csv" => ("CSV", "csv"),
            "png" => ("PNG image", "png"),
            "html" => ("Web page", "html"),
            other => ("File", other),
        };
        let options = options("Export usage", filter(kind.0, kind.1));
        let path = self.save_answer(&file, options, &format!("botkins-usage.{ext}")).await?;
        Ok(Value::Bool(path.is_some()))
    }

    /// The computer lays out the export from its own pages (a phone never sends the document itself).
    /// A PDF is printed here from the HTML the computer laid out.
    async fn export_wiki(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let request = arg(args, 0);
        let given = match &request {
            Value::Object(map) => map.clone(),
            _ => Map::new(),
        };
        let format = given.get("format").cloned().unwrap_or(Value::Null);
        let paths = match given.get("paths") {
            Some(Value::Array(paths)) => Value::Array(paths.clone()),
            _ => json!([]),
        };
        let printer = if format.as_str() == Some("pdf") { self.options.pdf.clone() } else { None };
        let mut ask = Map::new();
        if printer.is_some() {
            ask.insert("format".into(), json!("html"));
        } else if given.contains_key("format") {
            ask.insert("format".into(), format.clone());
        }
        ask.insert("paths".into(), paths);
        if let Some(Value::String(title)) = given.get("title") {
            ask.insert("title".into(), Value::String(title.clone()));
        }
        if given.get("everything") == Some(&Value::Bool(true)) {
            ask.insert("everything".into(), Value::Bool(true));
        }
        let asked = bound.call("exportWikiFile", vec![Value::Object(ask)]).await?;
        let file = match &printer {
            Some(printer) => {
                let html = match asked.get("text") {
                    None | Some(Value::Null) => String::new(),
                    Some(text) => js::string(text),
                };
                let named = if asked.get("name").is_none_or(Value::is_null) { "Wiki export.html".to_owned() } else { name_of(&asked) };
                let name = match named.len().checked_sub(5) {
                    Some(at) if named.is_char_boundary(at) && named[at..].eq_ignore_ascii_case(".html") => format!("{}.pdf", &named[..at]),
                    _ => named,
                };
                json!({ "name": name, "base64": STANDARD.encode(printer.pdf(&html).await?) })
            }
            None => asked,
        };
        let kind = match format.as_str() {
            Some("zip") => ("Zip archive", "zip"),
            Some("html") => ("Web page", "html"),
            Some("pdf") => ("PDF", "pdf"),
            _ => ("File", "*"),
        };
        let options = options("Export wiki", filter(kind.0, kind.1));
        let saved = self.save_answer(&file, options, &format!("Wiki export.{}", kind.1)).await?;
        Ok(saved.map_or(Value::Null, Value::String))
    }

    async fn import_mcp_server_file(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let picked = options("Import MCP servers", filter("MCP configuration", "json"));
        let Some(path) = self.choose_file(bound, picked).await? else { return Ok(Value::Null) };
        let text = chosen_text(&path).await?;
        let json = Value::String(js::head(&text, 1_000_000).to_owned());
        let given = arg(args, 0);
        let sent = if json::truthy(&given) { vec![json, given] } else { vec![json] };
        bound.call("importMcpServers", sent).await
    }

    /// A skill file is read here and uploaded, with its replace step, to the same computer.
    async fn pick_skill_upload(&self, bound: &dyn Bound) -> Result<Value> {
        let picked = options("Upload skill", json!([{ "name": "Skills", "extensions": ["md", "zip"] }]));
        let Some(path) = self.choose_file(bound, picked).await? else { return Ok(Value::Null) };
        let mut skill = match (self.options.skill)(Path::new(&path))? {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        skill.insert("hostId".into(), Value::String(bound.host_id()));
        Ok(Value::Object(skill))
    }

    /// A memory export ZIP (up to 100 MiB) is chosen here and streamed in 2 MiB chunks to the bound computer.
    async fn pick_memory_import_zip(&self, bound: &dyn Bound, args: &[Value]) -> Result<Value> {
        let bot_id = match args.first() {
            Some(Value::String(id)) if !js::trim(id).is_empty() => id.clone(),
            _ => return Err(Error::new("Choose a bot first.")),
        };
        let picked = options("Choose an AI data export ZIP", filter("ZIP archive", "zip"));
        let Some(path) = self.choose_file(bound, picked).await? else { return Ok(Value::Null) };
        let info = tokio::fs::symlink_metadata(&path).await.map_err(system)?;
        if info.file_type().is_symlink() || !info.is_file() {
            return Err(Error::new("Choose a regular .zip file."));
        }
        let size = info.len();
        if size == 0 {
            return Err(Error::new("That ZIP file is empty."));
        }
        if size > MAX_MEMORY_ZIP {
            return Err(Error::new("That ZIP file is too big to import (100 MiB at most)."));
        }
        let base = safe(&Value::String(file_name(Path::new(&path))));
        let name = if base.is_empty() { "export.zip".to_owned() } else { base };
        let upload_id = bk_base::uuid();
        let mut file = tokio::fs::File::open(&path).await.map_err(system)?;
        let sent = stream_zip(bound, &mut file, &bot_id, &upload_id, &name, size).await;
        if let Err(error) = sent {
            let _ = bound.call("botMemoryImportCancel", vec![json!(bot_id), json!(upload_id)]).await;
            return Err(error);
        }
        Ok(json!({ "uploadId": upload_id, "name": name, "size": size, "hostId": bound.host_id() }))
    }
}

/// The chunks of a memory ZIP, to the bound computer one after the other.
async fn stream_zip(bound: &dyn Bound, file: &mut tokio::fs::File, bot_id: &str, upload_id: &str, name: &str, size: u64) -> Result<()> {
    let mut buffer = vec![0u8; MEMORY_ZIP_CHUNK.min(size) as usize];
    let mut offset = 0u64;
    while offset < size {
        if !bound.still() {
            // The JS cancels here and again where the throw is caught, so the computer is told twice.
            let _ = bound.call("botMemoryImportCancel", vec![json!(bot_id), json!(upload_id)]).await;
            return Err(Error::new(SWITCHED));
        }
        let want = (buffer.len() as u64).min(size - offset) as usize;
        let read = file.read(&mut buffer[..want]).await.map_err(system)?;
        if read == 0 {
            break;
        }
        let last = offset + read as u64 >= size;
        let chunk = json!({ "uploadId": upload_id, "name": name, "offset": offset, "data": STANDARD.encode(&buffer[..read]), "last": last });
        bound.call("botMemoryImportUploadChunk", vec![json!(bot_id), chunk]).await?;
        offset += read as u64;
    }
    Ok(())
}

/// `{ title, filters }`, as every dialog is asked.
fn options(title: &str, filters: Value) -> Map {
    let mut map = Map::new();
    map.insert("title".into(), Value::String(title.to_owned()));
    map.insert("filters".into(), filters);
    map
}

/// Reads a chosen file as text, refusing one too big to send.
async fn chosen_text(path: &str) -> Result<String> {
    let info = tokio::fs::metadata(path).await.map_err(system)?;
    if !info.is_file() {
        return Err(Error::new("Choose a file."));
    }
    if info.len() > MAX_IMPORT {
        return Err(Error::new("That file is too big to import (2 MB at most)."));
    }
    let bytes = tokio::fs::read(path).await.map_err(system)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
