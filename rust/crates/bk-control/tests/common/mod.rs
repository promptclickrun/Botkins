//! A workspace in a temporary folder, a control socket over it, and a client of that socket.

#![allow(dead_code)]

use std::{path::PathBuf, sync::Arc};

use bk_base::{Result, Value};
use bk_control::{Basic, Client, Control, Options, Terminal, logs::Log};
use bk_core::{Headless, Opening, Registry, Workspace};
use tokio_util::sync::CancellationToken;

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub ws: Arc<Workspace>,
    pub control: Arc<Control>,
    pub terminal: Arc<dyn Terminal>,
    pub log: Arc<Log>,
    pub client: Client,
    pub socket: PathBuf,
    listening: Option<bk_control::Listening>,
}

impl Harness {
    pub async fn new() -> Self {
        Self::with(|_| {}, |terminal| terminal).await
    }

    /// `registry` adds the workspace's own calls the test needs; `terminal` may wrap the stand-in host.
    pub async fn with(registry: impl FnOnce(&mut Registry), terminal: impl FnOnce(Basic) -> Basic) -> Self {
        Self::with_options(registry, terminal, |options| options).await
    }

    /// As [`Harness::with`], with a say in the options of the control calls.
    pub async fn with_options(registry: impl FnOnce(&mut Registry), terminal: impl FnOnce(Basic) -> Basic, options: impl FnOnce(Options) -> Options) -> Self {
        Self::over(tempfile::tempdir().unwrap(), |_, calls| registry(calls), terminal, options).await
    }

    /// Over a folder that may already hold a workspace (in `data`), with the calls made for the one that opens.
    pub async fn over(
        dir: tempfile::TempDir,
        registry: impl FnOnce(&Arc<Workspace>, &mut Registry),
        terminal: impl FnOnce(Basic) -> Basic,
        options: impl FnOnce(Options) -> Options,
    ) -> Self {
        let data = dir.path().join("data");
        let opening =
            Opening { dir: data.clone(), version: "9.9.9".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).unwrap();
        let mut calls = Registry::default();
        registry(&ws, &mut calls);
        ws.set_registry(calls);
        let log = Log::in_memory(1000);
        let settings = bk_control::paths::Settings {
            root: Some(dir.path().to_string_lossy().into_owned()),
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
        };
        let paths = bk_control::paths::terminal_paths(&settings);
        let terminal: Arc<dyn Terminal> = Arc::new(terminal(Basic::new("9.9.9", log.clone(), Some(paths.clone()))));
        let control = bk_control::install(&ws, options(Options::new(terminal.clone())));
        let socket = paths.socket.clone();
        std::fs::create_dir_all(&paths.data_dir).unwrap();
        bk_control::control::own_folder(&paths.run_dir).unwrap();
        let listening = control.listen(&socket).await.unwrap();
        Self { dir, ws, control, terminal, log, client: Client::new(&socket), socket, listening: Some(listening) }
    }

    pub async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.client.call(method, args).await
    }

    pub async fn close(mut self) {
        if let Some(listening) = self.listening.take() {
            listening.close().await;
        }
    }

    /// Every line the log has said, joined.
    pub fn said(&self) -> String {
        let read = self.log.read(0, None).view();
        read["entries"].as_array().into_iter().flatten().map(|entry| entry["text"].as_str().unwrap_or("").to_owned()).collect::<Vec<_>>().join("\n")
    }
}
