//! The dialog calls of another computer's window (`remote-dialogs.mjs`), after the parts of
//! `desktop/test/owner-boundaries.test.mjs` and `unified-hosts.test.mjs` that concern them: the dialog opens
//! here, the file's text goes to the computer the call was bound to, and a switch while the dialog is open
//! sends to neither. The computer and the dialogs are stand-ins that record what they are told.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bk_base::Error;
use bk_base::json::{Value, json};
use bk_fleet::remote_dialogs::{Bound, DIALOG_CALL_NAMES, DialogOptions, Dialogs, Printer, RemoteDialogs, SWITCHED, safe};
use parking_lot::Mutex;

type Answers = Box<dyn Fn(&str, &[Value]) -> bk_base::Result<Value> + Send + Sync>;

/// The computer in use: it records every call and answers from `answers`.
struct Computer {
    id: &'static str,
    still: Arc<AtomicBool>,
    seen: Mutex<Vec<(String, Vec<Value>)>>,
    answers: Answers,
}

impl Computer {
    fn new(answers: impl Fn(&str, &[Value]) -> bk_base::Result<Value> + Send + Sync + 'static) -> Arc<Self> {
        Self::switchable(Arc::new(AtomicBool::new(true)), answers)
    }
    /// A computer whose "still in use" flag is the caller's too, so an answer can move the window on.
    fn switchable(still: Arc<AtomicBool>, answers: impl Fn(&str, &[Value]) -> bk_base::Result<Value> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { id: "host-a", still, seen: Mutex::new(Vec::new()), answers: Box::new(answers) })
    }
    fn quiet() -> Arc<Self> {
        Self::new(|_, _| Ok(Value::Null))
    }
    fn names(&self) -> Vec<String> {
        self.seen.lock().iter().map(|(name, _)| name.clone()).collect()
    }
}

#[async_trait]
impl Bound for Computer {
    fn host_id(&self) -> String {
        self.id.to_owned()
    }
    fn still(&self) -> bool {
        self.still.load(Ordering::SeqCst)
    }
    async fn call(&self, name: &str, args: Vec<Value>) -> bk_base::Result<Value> {
        self.seen.lock().push((name.to_owned(), args.clone()));
        (self.answers)(name, &args)
    }
}

/// This computer's dialogs: `before_open` runs while the dialog is "open" (the window moves on there).
struct Window {
    chosen: Mutex<Option<String>>,
    save_to: Mutex<Option<String>>,
    asked: Mutex<Vec<Value>>,
    before_open: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Window {
    fn picking(path: Option<&Path>) -> Arc<Self> {
        Arc::new(Self {
            chosen: Mutex::new(path.map(|path| path.to_string_lossy().into_owned())),
            save_to: Mutex::new(None),
            asked: Mutex::new(Vec::new()),
            before_open: Mutex::new(None),
        })
    }
    fn saving(path: Option<&Path>) -> Arc<Self> {
        let window = Self::picking(None);
        *window.save_to.lock() = path.map(|path| path.to_string_lossy().into_owned());
        window
    }
}

#[async_trait]
impl Dialogs for Window {
    async fn open(&self, options: Value) -> bk_base::Result<Option<Vec<String>>> {
        self.asked.lock().push(options);
        if let Some(act) = self.before_open.lock().take() {
            act();
        }
        Ok(self.chosen.lock().clone().map(|path| vec![path]))
    }
    async fn save(&self, options: Value) -> bk_base::Result<Option<String>> {
        self.asked.lock().push(options);
        Ok(self.save_to.lock().clone())
    }
}

struct Html;

#[async_trait]
impl Printer for Html {
    async fn pdf(&self, html: &str) -> bk_base::Result<Vec<u8>> {
        Ok(format!("%PDF of {html}").into_bytes())
    }
}

fn dialogs(computer: &Arc<Computer>, window: &Arc<Window>, documents: &Path, pdf: bool) -> RemoteDialogs {
    let (computer, folder) = (computer.clone(), documents.to_path_buf());
    RemoteDialogs::new(DialogOptions {
        bind: Arc::new(move || computer.clone()),
        dialogs: window.clone(),
        documents: Arc::new(move || folder.clone()),
        pdf: pdf.then(|| Arc::new(Html) as Arc<dyn Printer>),
        skill: Arc::new(|path: &Path| Ok(json!({ "filename": path.file_name().and_then(|name| name.to_str()).unwrap_or_default(), "data": "" }))),
    })
}

fn write(folder: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = folder.join(name);
    std::fs::write(&path, bytes).expect("a file");
    path
}

#[tokio::test]
async fn a_file_picked_for_one_computer_is_never_sent_to_another_a_switch_while_the_dialog_is_open_cancels_it() {
    let folder = tempfile::tempdir().expect("a folder");
    let config = write(folder.path(), "mcp.json", br#"{"mcpServers":{"secret":{"command":"x","env":{"TOKEN":"do-not-send"}}}}"#);
    for name in ["importMcpServerFile", "workflowImport", "importTemplate", "pickSkillUpload"] {
        let computer = Computer::quiet();
        let window = Window::picking(Some(&config));
        // The person picks the file while on Studio; before the dialog closes, the window moves to Cloud.
        let moved = computer.clone();
        *window.before_open.lock() = Some(Box::new(move || moved.still.store(false, Ordering::SeqCst)));
        let error = dialogs(&computer, &window, folder.path(), false).call(name, Some(vec![])).await.expect_err("it stops");
        assert_eq!(error.message(), SWITCHED, "{name}");
        assert!(computer.names().is_empty(), "neither computer was sent anything ({name})");
    }
    // Without a switch the file goes to the computer it was picked for.
    let computer = Computer::quiet();
    let window = Window::picking(Some(&config));
    let steady = dialogs(&computer, &window, folder.path(), false);
    steady.call("importMcpServerFile", Some(vec![json!({"bots": ["nova", "pip"]})])).await.expect("sent");
    let seen = computer.seen.lock().clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].0, "importMcpServers");
    assert_eq!(seen[0].1[1], json!({"bots": ["nova", "pip"]}));
    assert!(seen[0].1[0].as_str().expect("the text").contains("do-not-send"));
    // No options: the text alone.
    steady.call("importMcpServerFile", None).await.expect("sent");
    assert_eq!(computer.seen.lock()[1].1.len(), 1);
    // A skill file holds the computer it was picked for, so its upload and its replace step go there or nowhere.
    let skill = write(folder.path(), "SKILL.md", b"---\nname: x\ndescription: y\n---\nz");
    let skills = dialogs(&computer, &Window::picking(Some(&skill)), folder.path(), false);
    assert_eq!(skills.call("pickSkillUpload", Some(vec![])).await.expect("a skill")["hostId"], json!("host-a"));
    // A dialog the person cancels sends nothing.
    let none = dialogs(&computer, &Window::picking(None), folder.path(), false);
    assert_eq!(none.call("workflowImport", None).await.expect("nothing"), Value::Null);
    assert_eq!(computer.names(), ["importMcpServers", "importMcpServers"]);
}

#[tokio::test]
async fn a_chosen_file_must_be_a_file_of_a_size_that_can_be_sent() {
    let folder = tempfile::tempdir().expect("a folder");
    let computer = Computer::quiet();
    let big = write(folder.path(), "big.json", &vec![b' '; 2 * 1024 * 1024 + 1]);
    let error = dialogs(&computer, &Window::picking(Some(&big)), folder.path(), false).call("workflowImport", None).await.expect_err("too big");
    assert_eq!(error.message(), "That file is too big to import (2 MB at most).");
    let error = dialogs(&computer, &Window::picking(Some(folder.path())), folder.path(), false).call("workflowImport", None).await.expect_err("a folder");
    assert_eq!(error.message(), "Choose a file.");
    // A template goes with the file's own name.
    let template = write(folder.path(), "pip.json", b"{\"a\":1}");
    dialogs(&computer, &Window::picking(Some(&template)), folder.path(), false).call("importTemplate", None).await.expect("sent");
    assert_eq!(computer.seen.lock()[0], ("importTemplateText".to_owned(), vec![json!({"name": "pip.json", "text": "{\"a\":1}"})]));
    assert!(computer.seen.lock().len() == 1, "nothing else was sent");
}

#[tokio::test]
async fn what_the_computer_laid_out_is_saved_here_where_the_person_says() {
    let folder = tempfile::tempdir().expect("a folder");
    let target = folder.path().join("saved.json");
    let computer = Computer::new(|name, _| {
        Ok(match name {
            "workflowExportText" => json!(r#"{"workflow":{"name":"a/b: c"}}"#),
            "exportTemplateText" => json!({"name": "pip.json", "text": "{\"t\":1}"}),
            "exportUsageText" => json!({"name": "u.csv", "text": "x,y\n"}),
            "exportUsageFile" => json!({"name": "chart.png", "base64": STANDARD.encode([1u8, 2, 3])}),
            _ => Value::Null,
        })
    });
    let window = Window::saving(Some(&target));
    let calls = dialogs(&computer, &window, folder.path(), false);
    assert_eq!(calls.call("workflowExport", Some(vec![json!("w1")])).await.expect("saved"), json!(true));
    assert_eq!(std::fs::read_to_string(&target).expect("written"), r#"{"workflow":{"name":"a/b: c"}}"#);
    let asked = window.asked.lock()[0].clone();
    assert_eq!(asked["title"], json!("Export workflow"));
    assert_eq!(asked["fallback"], json!("workflow.botkins-workflow.json"));
    assert_eq!(asked["defaultPath"], json!(folder.path().join("a b  c.botkins-workflow.json").to_string_lossy()));
    assert_eq!(asked.as_object().expect("an object").keys().collect::<Vec<_>>(), ["title", "fallback", "filters", "defaultPath"]);
    assert_eq!(calls.call("exportTemplate", Some(vec![])).await.expect("saved"), json!(true));
    assert_eq!(computer.seen.lock()[1], ("exportTemplateText".to_owned(), vec![json!({})]));
    assert_eq!(calls.call("exportUsage", Some(vec![json!(7), json!({"bot": "pip"})])).await.expect("saved"), json!(true));
    assert_eq!(computer.seen.lock()[2].1, vec![json!(7), json!({"bot": "pip"})]);
    assert_eq!(calls.call("exportUsage", Some(vec![json!(7)])).await.expect("saved"), json!(true));
    assert_eq!(computer.seen.lock()[3].1, vec![json!(7)]);
    // The usage screen's export: a picture is the computer's bytes, and the dialog names its kind.
    assert_eq!(calls.call("saveUsageExport", Some(vec![json!({"days": 7})])).await.expect("saved"), json!(true));
    assert_eq!(std::fs::read(&target).expect("written"), [1, 2, 3]);
    let asked = window.asked.lock().last().cloned().expect("asked");
    assert_eq!(asked["filters"], json!([{"name": "PNG image", "extensions": ["png"]}]));
    // A save the person cancels writes nothing and says no.
    std::fs::remove_file(&target).expect("gone");
    let cancelled = dialogs(&computer, &Window::saving(None), folder.path(), false);
    assert_eq!(cancelled.call("exportTemplate", None).await.expect("no"), json!(false));
    assert!(!target.exists());
}

#[tokio::test]
async fn a_usage_export_of_a_computer_that_is_not_connected_writes_nothing() {
    let folder = tempfile::tempdir().expect("a folder");
    let out = folder.path().join("fail.csv");
    let computer = Computer::new(|_, _| Err(Error::new("Mac Studio is not connected right now.")));
    let error = dialogs(&computer, &Window::saving(Some(&out)), folder.path(), false)
        .call("saveUsageExport", Some(vec![json!({"days": 7, "format": "csv"})]))
        .await
        .expect_err("it fails");
    assert!(error.message().contains("not connected"));
    assert!(!out.exists(), "no file is written when the computer is disconnected");
}

#[tokio::test]
async fn a_wiki_export_is_printed_here_when_a_pdf_is_asked_and_this_computer_can() {
    let folder = tempfile::tempdir().expect("a folder");
    let target = folder.path().join("wiki.pdf");
    let computer = Computer::new(|_, _| Ok(json!({"name": "Wiki export.HTML", "text": "<p>hi</p>"})));
    let window = Window::saving(Some(&target));
    let request = json!({"format": "pdf", "paths": ["a.md"], "title": "T", "everything": true});
    let saved = dialogs(&computer, &window, folder.path(), true).call("exportWiki", Some(vec![request.clone()])).await.expect("saved");
    assert_eq!(saved, json!(target.to_string_lossy()));
    assert_eq!(std::fs::read(&target).expect("written"), b"%PDF of <p>hi</p>");
    assert_eq!(computer.seen.lock()[0], ("exportWikiFile".to_owned(), vec![json!({"format": "html", "paths": ["a.md"], "title": "T", "everything": true})]));
    let asked = window.asked.lock()[0].clone();
    assert_eq!(asked["defaultPath"], json!(folder.path().join("Wiki export.pdf").to_string_lossy()));
    assert_eq!(asked["fallback"], json!("Wiki export.pdf"));
    // Without a printer here the computer is asked for the PDF itself, and what it lays out is saved as it is.
    let plain = Computer::new(|_, _| Ok(json!({"name": "w.pdf", "base64": STANDARD.encode(b"PDF")})));
    dialogs(&plain, &window, folder.path(), false).call("exportWiki", Some(vec![request])).await.expect("saved");
    assert_eq!(plain.seen.lock()[0].1[0]["format"], json!("pdf"));
    assert_eq!(std::fs::read(&target).expect("written"), b"PDF");
}

#[tokio::test]
async fn a_memory_zip_goes_in_chunks_to_the_computer_it_was_picked_for() {
    let folder = tempfile::tempdir().expect("a folder");
    let size = 5 * 1024 * 1024 + 7;
    let bytes: Vec<u8> = (0..size).map(|at| (at % 251) as u8).collect();
    let zip = write(folder.path(), "chat:export.zip", &bytes);
    let computer = Computer::quiet();
    let calls = dialogs(&computer, &Window::picking(Some(&zip)), folder.path(), false);
    let done = calls.call("pickMemoryImportZip", Some(vec![json!("pip")])).await.expect("sent");
    assert_eq!(done["name"], json!("chat export.zip"));
    assert_eq!(done["size"], json!(size));
    assert_eq!(done["hostId"], json!("host-a"));
    let upload = done["uploadId"].as_str().expect("an id").to_owned();
    let seen = computer.seen.lock().clone();
    assert_eq!(seen.len(), 3);
    let mut joined = Vec::new();
    for (at, (name, args)) in seen.iter().enumerate() {
        assert_eq!(name, "botMemoryImportUploadChunk");
        assert_eq!(args[0], json!("pip"));
        let chunk = &args[1];
        assert_eq!(
            (chunk["uploadId"].as_str(), chunk["offset"].as_u64(), chunk["last"].as_bool()),
            (Some(upload.as_str()), Some(joined.len() as u64), Some(at == 2))
        );
        joined.extend(STANDARD.decode(chunk["data"].as_str().expect("data")).expect("base64"));
    }
    assert_eq!(joined, bytes);
    assert_eq!(seen[0].1[1].as_object().expect("an object").keys().collect::<Vec<_>>(), ["uploadId", "name", "offset", "data", "last"]);
}

#[tokio::test]
async fn a_memory_zip_that_cannot_be_sent_says_why_and_a_switch_mid_way_cancels_it_there() {
    let folder = tempfile::tempdir().expect("a folder");
    let computer = Computer::quiet();
    let ask = |zip: Option<&Path>, args: Vec<Value>| {
        let calls = dialogs(&computer, &Window::picking(zip), folder.path(), false);
        async move { calls.call("pickMemoryImportZip", Some(args)).await }
    };
    for bot in [json!(null), json!(5), json!("  ")] {
        assert_eq!(ask(None, vec![bot]).await.expect_err("a bot is needed").message(), "Choose a bot first.");
    }
    assert_eq!(ask(None, vec![]).await.expect_err("a bot is needed").message(), "Choose a bot first.");
    assert_eq!(ask(None, vec![json!("pip")]).await.expect("cancelled"), Value::Null);
    let empty = write(folder.path(), "empty.zip", b"");
    assert_eq!(ask(Some(&empty), vec![json!("pip")]).await.expect_err("empty").message(), "That ZIP file is empty.");
    #[cfg(unix)]
    {
        let link = folder.path().join("link.zip");
        std::os::unix::fs::symlink(&empty, &link).expect("a link");
        assert_eq!(ask(Some(&link), vec![json!("pip")]).await.expect_err("a link").message(), "Choose a regular .zip file.");
    }
    assert_eq!(ask(Some(folder.path()), vec![json!("pip")]).await.expect_err("a folder").message(), "Choose a regular .zip file.");
    assert!(computer.names().is_empty());
    // The window moves to another computer after the first chunk: the rest is not sent, and the computer is told to drop it.
    let zip = write(folder.path(), "two.zip", &vec![7u8; 3 * 1024 * 1024]);
    let flag = Arc::new(AtomicBool::new(true));
    let moves = flag.clone();
    let computer = Computer::switchable(flag, move |name, _| {
        if name == "botMemoryImportUploadChunk" {
            moves.store(false, Ordering::SeqCst);
        }
        Ok(Value::Null)
    });
    let window = Window::picking(Some(&zip));
    let error = dialogs(&computer, &window, folder.path(), false).call("pickMemoryImportZip", Some(vec![json!("pip")])).await.expect_err("it stops");
    assert_eq!(error.message(), SWITCHED);
    // The JS tells the computer twice: where it sees the switch, and where it catches its own throw.
    assert_eq!(computer.names(), ["botMemoryImportUploadChunk", "botMemoryImportCancel", "botMemoryImportCancel"]);
}

#[test]
fn a_name_is_made_safe_as_a_file_name() {
    assert_eq!(safe(&json!("a/b\\c:d*e?f\"g<h>i|j")), "a b c d e f g h i j");
    assert_eq!(safe(&json!("  x\u{1}\u{1f}y  ")), "x y");
    assert_eq!(safe(&json!("a".repeat(200))).len(), 120);
    assert_eq!(safe(&json!("é".repeat(130))).chars().count(), 120);
    for other in [json!(null), json!(5), json!({}), json!(["a"])] {
        assert_eq!(safe(&other), "");
    }
}

#[test]
fn the_calls_are_the_ten_the_window_makes() {
    let computer = Computer::quiet();
    let folder = tempfile::tempdir().expect("a folder");
    let calls = dialogs(&computer, &Window::picking(None), folder.path(), false);
    assert_eq!(DIALOG_CALL_NAMES.len(), 10);
    assert!(DIALOG_CALL_NAMES.iter().all(|name| calls.has(name)));
    assert!(!calls.has("send"));
}
