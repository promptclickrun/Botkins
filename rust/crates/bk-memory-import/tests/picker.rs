//! The local dialog is the only way to obtain a host path from the import picker.
mod common;

use std::{path::PathBuf, sync::Arc};

use bk_base::{Result, Value, json};
use bk_core::{Args, BoxFuture, Call, Caller, Device, Host, Opening, Registry, Workspace};
use bk_memory_import::limits::MAX_ZIP_BYTES;
use parking_lot::Mutex;

#[derive(Default)]
struct Dialog {
    chosen: Mutex<Option<Vec<PathBuf>>>,
    requests: Mutex<Vec<Value>>,
}

impl Host for Dialog {
    fn choose_open(&self, options: Value) -> BoxFuture<Result<Option<Vec<PathBuf>>>> {
        self.requests.lock().push(options);
        let paths = self.chosen.lock().take();
        Box::pin(async move { Ok(paths) })
    }
}

fn opened(dir: &tempfile::TempDir) -> (Arc<Workspace>, Arc<Dialog>) {
    let host = Arc::new(Dialog::default());
    let ws = Workspace::open(Opening { dir: dir.path().join("data"), host: host.clone(), scrub: None, version: "fixture".into(), closing: Default::default() })
        .unwrap();
    let mut registry = Registry::default();
    let memory = bk_memory::install(&ws, &mut registry);
    bk_memory_import::install(&ws, &mut registry, memory, common::upkeep(&ws), Default::default());
    ws.set_registry(registry);
    (ws, host)
}

fn request(ws: &Arc<Workspace>) -> Call {
    Call { ws: ws.clone(), method: "pickMemoryImportZip".into(), args: Args(vec!["ignored-bot".into()]), caller: Caller::local(), cancel: Default::default() }
}

#[tokio::test]
async fn returns_only_the_local_choice_or_null_when_cancelled() {
    let dir = tempfile::tempdir().unwrap();
    let (ws, host) = opened(&dir);
    assert_eq!(ws.call(request(&ws)).await.unwrap(), Value::Null);
    assert_eq!(
        host.requests.lock()[0],
        json!({
            "title":"Choose an AI data export ZIP", "properties":["openFile"],
            "filters":[{"name":"ZIP archive","extensions":["zip"]}]
        })
    );
    *host.chosen.lock() = Some(vec![]);
    assert_eq!(ws.call(request(&ws)).await.unwrap(), Value::Null);
    let path = dir.path().join("Export 1.zip");
    std::fs::write(&path, b"PK12").unwrap();
    *host.chosen.lock() = Some(vec![path.clone(), dir.path().join("ignored.zip")]);
    assert_eq!(ws.call(request(&ws)).await.unwrap(), json!({"path":path,"name":"Export 1.zip","size":4}));
}

#[tokio::test]
async fn refuses_missing_empty_oversized_and_non_regular_files() {
    let dir = tempfile::tempdir().unwrap();
    let (ws, host) = opened(&dir);
    let bad = async |path| {
        *host.chosen.lock() = Some(vec![path]);
        ws.call(request(&ws)).await.unwrap_err().message().to_owned()
    };
    let path = dir.path().join("export.zip");
    assert_eq!(bad(path.clone()).await, "Could not read that ZIP file.");
    assert_eq!(bad(dir.path().to_owned()).await, "Choose a regular .zip file.");
    let file = std::fs::File::create(&path).unwrap();
    assert_eq!(bad(path.clone()).await, "That ZIP file is empty.");
    file.set_len(MAX_ZIP_BYTES + 1).unwrap();
    assert_eq!(bad(path.clone()).await, "That ZIP file is too big to import (100 MiB at most).");
    file.set_len(MAX_ZIP_BYTES).unwrap();
    *host.chosen.lock() = Some(vec![path.clone()]);
    assert_eq!(ws.call(request(&ws)).await.unwrap()["size"], MAX_ZIP_BYTES);
    #[cfg(unix)]
    {
        let link = dir.path().join("redirect.zip");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert_eq!(bad(link).await, "Choose a regular .zip file.");
    }
}

#[tokio::test]
async fn an_off_machine_or_cancelled_call_never_opens_the_picker() {
    let dir = tempfile::tempdir().unwrap();
    let (ws, host) = opened(&dir);
    let mut member = request(&ws);
    member.caller.person = "member".into();
    assert!(ws.call(member).await.is_err());
    let mut paired = request(&ws);
    paired.caller.device = Some(Device { id: "phone".into(), kind: "phone".into() });
    assert!(ws.call(paired).await.is_err());
    let cancelled = request(&ws);
    cancelled.cancel.cancel();
    assert_eq!(ws.call(cancelled).await.unwrap(), Value::Null);
    assert!(host.requests.lock().is_empty());
}
