//! The same command lines against the real service of the JavaScript host and against this crate's
//! control socket over a workspace of the Rust host's features (`tests/parity.mjs`). It needs Node 24
//! and the packages in `desktop/node_modules`; without them the test says so and passes.
//!
//! It talks over the control socket, which Windows has none of.

#![cfg(unix)]

mod common;

use std::{path::PathBuf, process::Stdio, sync::Arc};

use bk_base::{Json, Value, json};
use bk_control::{Basic, Options, Terminal, logs::Log};
use bk_core::Headless;
use bk_fleet::PairInput;
use bk_host::assemble::{LinkSetting, Setting, assemble};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

/// Node 24 or later: the one `NODE` names, Homebrew's on a Mac, or else the one on the search path.
fn node() -> Option<PathBuf> {
    let known = "/opt/homebrew/opt/node@24/bin/node";
    let node = std::env::var("NODE").unwrap_or_else(|_| if std::path::Path::new(known).exists() { known.to_owned() } else { "node".to_owned() });
    let version = std::process::Command::new(&node).arg("--version").output().ok()?.stdout;
    let major: u32 = String::from_utf8_lossy(&version).strip_prefix('v')?.split('.').next()?.parse().ok()?;
    (major >= 24).then(|| PathBuf::from(node))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "historical comparison with the frozen JavaScript host; run the opt-in legacy reference audit"]
async fn the_command_line_gets_the_same_answers_from_both_hosts() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let Some(node) = node() else {
        eprintln!("no Node 24: the parity comparison did not run");
        return;
    };
    if !root.join("../../../desktop/node_modules").exists() {
        eprintln!("no packages in desktop/node_modules: the parity comparison did not run");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let closing = CancellationToken::new();
    let setting = Setting {
        host: Arc::new(Headless::default()),
        version: "9.9.9".into(),
        keys: None,
        trial: true,
        link: LinkSetting::default(),
        app: Default::default(),
        closing: closing.clone(),
    };
    let assembly = assemble(&dir.path().join("data"), setting).unwrap();
    assembly.configure();
    assembly.start().await;

    let log = Log::in_memory(1000);
    let paths = bk_control::paths::terminal_paths(&bk_control::paths::Settings {
        root: Some(dir.path().join("r").to_string_lossy().into_owned()),
        socket: None,
        data_dir_env: None,
        socket_env: None,
        xdg_data_home: None,
        platform: "linux".into(),
        home: dir.path().to_path_buf(),
        uid: None,
        owns: Box::new(|_, _| false),
        record: Box::new(|| None),
        exists: Box::new(|_| false),
    });
    let computers = assembly.linked.fleet.as_ref().clone();
    // The name the workspace gives this computer, which the stand-in host of the control socket doesn't report.
    let here = bk_fleet::nearby::computer_name_here();
    let terminal: Arc<dyn Terminal> = Arc::new(Basic::new("9.9.9", log, Some(paths.clone())).with_remote(Arc::new(computers.clone())));
    let control = bk_control::install(&assembly.ws, Options::new(terminal));
    std::fs::create_dir_all(&paths.data_dir).unwrap();
    bk_control::control::own_folder(&paths.run_dir).unwrap();
    let listening = control.listen(&paths.socket).await.unwrap();

    let names = dir.path().join("calls.txt");
    std::fs::write(&names, control.names().join("\n")).unwrap();
    // `PARITY_SHOW=1` prints every command line with both answers.
    let show = std::env::var_os("PARITY_SHOW").map(|_| "--show");
    let mut child = tokio::process::Command::new(node)
        .arg(root.join("tests/parity.mjs"))
        .args(show)
        .arg("--names")
        .arg(&names)
        .arg("--socket")
        .arg(&paths.socket)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut answers = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut complaints = child.stderr.take().unwrap();
    let complained = tokio::spawn(async move {
        let mut said = String::new();
        let _ = complaints.read_to_string(&mut said).await;
        said
    });
    let mut said = String::new();
    while let Some(line) = lines.next_line().await.unwrap() {
        // The script asks for the Rust host to be paired with a computer it made.
        let Some(asked) = serde_json::from_str::<Value>(&line).ok().and_then(|line| line.get("pair").cloned()) else {
            said.push_str(&line);
            said.push('\n');
            continue;
        };
        let word = |key: &str| asked.text(key).map(str::to_owned);
        let input = PairInput { address: word("address"), code: word("code"), ..PairInput::default() };
        let reply = match computers.pair(&input).await {
            Ok(paired) => json!({"id": paired.at("id"), "here": here}),
            Err(error) => json!({"error": error.message()}),
        };
        answers.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
    }
    let status = child.wait().await.unwrap();
    said.push_str(&complained.await.unwrap());
    listening.close().await;
    closing.cancel();
    assembly.stop().await.unwrap();
    println!("{said}");
    assert!(status.success(), "the answers of the two hosts differ:\n{said}");
}
