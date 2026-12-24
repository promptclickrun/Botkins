//! A panel's database file made by the JavaScript host (tests/golden/database.json: the file and what its store answered) is read
//! by the Rust host through `spaces.dbQuery`, and a file the Rust host wrote is left where the JavaScript host can read it (set
//! `BK_SPACES_KEEP_DB` to a path to keep it; tests/read-db.mjs reads it with the JavaScript store).

use std::{path::Path, sync::Arc};

use base64::Engine as _;
use bk_base::{Error, Json, Result, Value, json};
use bk_cards::frames::{CreateOptions, Frames, frame_fields};
use bk_core::{Args, Call, Caller, Headless, Opening, Registry, Workspace};
use bk_state::Docs;
use tokio_util::sync::CancellationToken;

fn golden() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/database.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// A workspace with one panel that has a database, and its frame.
fn world(dir: &Path) -> (Arc<Workspace>, Registry, String, String) {
    let ws = Workspace::open(Opening {
        dir: dir.join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let frames = Arc::new(Frames::new(ws.dir()));
    ws.services.put(frames.clone());
    let mut registry = Registry::default();
    bk_spaces::install(&ws, &mut registry);
    let panel = bk_base::uuid();
    let space = bk_spaces::spaces::ensure(&mut ws.write(), "owner").at("today").text("id").unwrap_or_default().to_owned();
    let frame = {
        let mut state = ws.write();
        let fields = frame_fields(&Value::from("<p>x</p>"), None).expect("a page");
        let options = CreateOptions { sqlite: true, versioned: true, title: Some("db".into()), revision: Some(1) };
        let frame = frames.create(&mut state, &format!("panel:{panel}"), Some("pip"), &fields, &options).expect("a frame");
        state.docs_mut(Docs::Panels).push(json!({
            "id": panel, "key": "db", "botId": "pip", "spaceId": space, "size": "wide", "hidden": false, "revision": 1, "routine": null, "title": "db",
            "blocks": [{"type": "html", "height": 320, "sqlite": true, "frame": frame}], "frameRev": 1, "updatedAt": bk_base::now_ms(),
        }));
        frame
    };
    (ws, registry, panel, frame)
}

async fn call(ws: &Arc<Workspace>, registry: &Registry, name: &str, args: Vec<Value>) -> Result<Value> {
    let call = Call { ws: ws.clone(), method: name.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
    registry.dispatch(call).ok_or_else(|| Error::new(format!("no call {name}")))?.await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_database_the_javascript_made_is_read_by_the_rust_host() {
    let golden = golden();
    let folder = tempfile::tempdir().expect("a temporary folder");
    let (ws, registry, panel, frame) = world(folder.path());
    // The file of the JavaScript host takes the place of the new one, before it is opened again.
    let frames = ws.services.get::<Frames>().expect("frames");
    frames.sqlite.close(&frame);
    let path = ws.dir().join("frames").join(format!("{frame}.db"));
    for tail in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{tail}", path.display()));
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(golden.text("file").unwrap_or_default()).expect("base64");
    std::fs::write(&path, bytes).expect("the file");
    let mut failures = Vec::new();
    for query in golden.list("queries") {
        let args = vec![panel.clone().into(), query.at("sql").clone(), query.at("params").clone()];
        let got = call(&ws, &registry, "spaces.dbQuery", args).await;
        match (query.get("ok"), query.text("error"), got) {
            (Some(want), _, Ok(got)) if canon(want) == canon(&got) => {}
            (None, Some(want), Err(got)) if got.to_string() == want => {}
            (want, error, got) => failures.push(format!(
                "{}\n    expected {} {}\n    got      {got:?}",
                query.text("sql").unwrap_or_default(),
                want.map_or(String::new(), Value::to_string),
                error.unwrap_or_default()
            )),
        }
    }
    assert!(failures.is_empty(), "{} differences:\n{}", failures.len(), failures.join("\n"));
    // And writes to it as the JavaScript host's store would accept them.
    call(&ws, &registry, "spaces.dbExec", vec![panel.clone().into(), "INSERT INTO notes (title, score) VALUES (?, ?)".into(), json!(["from rust", 9.5])])
        .await
        .expect("an insert");
    let counted = call(&ws, &registry, "spaces.dbQuery", vec![panel.into(), "SELECT COUNT(*) AS n FROM notes".into()]).await.expect("a count");
    assert_eq!(counted["rows"][0]["n"], Value::from(4));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_database_the_rust_host_made_is_left_for_the_javascript_host() {
    let folder = tempfile::tempdir().expect("a temporary folder");
    let (ws, registry, panel, frame) = world(folder.path());
    for (sql, params) in [
        ("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, score REAL, body TEXT)", json!([])),
        ("INSERT INTO notes (title, score, body) VALUES (?, ?, ?)", json!(["alpha", 1.5, "first"])),
        ("INSERT INTO notes (title, score, body) VALUES (?, ?, ?)", json!(["café 😀", 2, null])),
    ] {
        call(&ws, &registry, "spaces.dbExec", vec![panel.clone().into(), sql.into(), params]).await.expect("a write");
    }
    let rows = call(&ws, &registry, "spaces.dbQuery", vec![panel.into(), "SELECT * FROM notes ORDER BY id".into()]).await.expect("rows");
    assert_eq!(rows.at("rows").as_array().map(Vec::len), Some(2));
    // The file is whole once the store closes it (its log is written into it), whichever host reads it next.
    let frames = ws.services.get::<Frames>().expect("frames");
    frames.sqlite.close(&frame);
    let file = ws.dir().join("frames").join(format!("{frame}.db"));
    assert!(file.exists());
    if let Ok(keep) = std::env::var("BK_SPACES_KEEP_DB") {
        std::fs::copy(&file, keep).expect("a copy");
    }
}

/// A value as the JavaScript would write it: whole floats are integers.
fn canon(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(f) if number.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => Value::from(f as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canon).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), canon(item))).collect()),
        other => other.clone(),
    }
}
