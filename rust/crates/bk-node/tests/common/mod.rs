//! What the tests share: a workspace in a temporary folder, a node host over it, the computer that
//! asks, and the layout of folders and programs the golden files were made in.
#![allow(dead_code)]

use std::{
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Result, Value, js, json, now_ms};
use bk_core::{BoxFuture, Headless, Opening, Workspace};
use bk_node::{host::NodeHost, ports::Adapters};
use bk_state::Docs;
use bk_teamwork::peers::{Peer, PeerHost, Peers, pin_for};
use tokio_util::sync::CancellationToken;

pub fn job(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012}")
}

/// The computer that asks.
pub fn peer() -> Peer {
    Peer {
        profile_id: "owner-profile".into(),
        server_id: "host-a".into(),
        server_key: "key-a".into(),
        name: "Laptop".into(),
        target_id: "host-b".into(),
        target_key: "key-b".into(),
        target_name: "Studio".into(),
    }
}

/// The owner's directory, as far as the node asks it: the computer that asks is in it until it is taken out.
pub struct Owner {
    pub revoked: AtomicBool,
}

impl Peers for Owner {
    fn available(&self) -> bool {
        true
    }

    fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        let asking = peer();
        let revoked = self.revoked.load(Ordering::SeqCst);
        Box::pin(async move {
            if revoked {
                return Ok(Vec::new());
            }
            let pin = with_pin.then(|| pin_for(&asking.profile_id, (&asking.target_id, &asking.target_key), (&asking.server_id, &asking.server_key)));
            Ok(vec![PeerHost { server_id: asking.server_id, name: asking.name, pin }])
        })
    }
}

/// A node host over a workspace in a folder of its own.
pub struct Rig {
    pub dir: tempfile::TempDir,
    pub root: String,
    pub ws: Arc<Workspace>,
    pub host: Arc<NodeHost>,
    pub owner: Arc<Owner>,
}

impl Rig {
    pub fn new() -> Self {
        Self::with(Adapters::default())
    }

    pub fn with(adapters: Adapters) -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let root = bk_base::os::realpath(dir.path()).expect("real path").to_string_lossy().into_owned();
        layout(&root);
        let (ws, host, owner) = open(&root, adapters);
        Self { dir, root, ws, host, owner }
    }

    /// Starts the host again over what the first one kept, as a restart does.
    pub async fn restart(&mut self) {
        self.host.close();
        self.ws.store().flush().await.expect("what the first host kept is on disk");
        let (ws, host, owner) = open(&self.root, Adapters::default());
        self.ws = ws;
        self.host = host;
        self.owner = owner;
    }

    pub fn path(&self, relative: &str) -> String {
        format!("{}/{relative}", self.root)
    }

    /// Sets the node up, shares the project and gives the bots what they ask by.
    pub fn ready(&self) {
        self.host.setup(&json!("Studio")).expect("setup");
        self.host.share_project("proj-1", true).expect("share");
    }

    /// Makes a job request as the computer that asks.
    pub async fn ask(&self, operation: &str, id: u32, fields: Value) -> Result<Value> {
        let mut payload = json!({"id": job(id), "sourceBotId": "bot-a", "sourceBotName": "Ada", "operation": operation, "resourceId": "", "path": "", "createdAt": now_ms(), "relayApproval": true});
        for (key, value) in fields.as_object().into_iter().flatten() {
            payload[key] = value.clone();
        }
        self.host.receive(peer(), "job.submit", payload).await
    }

    pub async fn status(&self, id: u32) -> Result<Value> {
        self.host.receive(peer(), "job.status", json!({"id": job(id)})).await
    }

    /// Answers the approval a job showed, as the owner does on the computer that asked.
    pub async fn answer(&self, id: u32, action: &str) -> Result<Value> {
        let shown = self.status(id).await?;
        let ask = shown.at("ask").at("id").clone();
        self.host.receive(peer(), "job.answer", json!({"id": job(id), "askId": ask, "action": action})).await
    }

    /// Waits until the job is no longer working or pending without a question.
    pub async fn settle(&self, id: u32) -> Value {
        for _ in 0..400 {
            let result = self.status(id).await.expect("status");
            let status = result.text("status").unwrap_or_default().to_owned();
            if !matches!(status.as_str(), "pending" | "working") || (status == "pending" && result.has("ask")) {
                return result;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("job {id} did not end");
    }

    /// Asks, approves once and waits for the end.
    pub async fn run(&self, operation: &str, id: u32, fields: Value) -> Value {
        let first = self.ask(operation, id, fields).await.expect("submitted");
        if first.has("ask") || first.text("status") == Some("pending") {
            self.answer(id, "approve").await.expect("answered");
        }
        self.settle(id).await
    }
}

fn open(root: &str, adapters: Adapters) -> (Arc<Workspace>, Arc<NodeHost>, Arc<Owner>) {
    let opening = Opening {
        dir: format!("{root}/data").into(),
        version: "1.2.3".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    };
    let ws = Workspace::open(opening).expect("a workspace");
    if ws.read().docs(Docs::Projects).is_empty() {
        ws.write().docs_mut(Docs::Projects).push(json!({"id": "proj-1", "name": "Proj", "folder": format!("{root}/proj")}));
    }
    let owner = Arc::new(Owner { revoked: AtomicBool::new(false) });
    let host = NodeHost::open(&ws, owner.clone(), adapters);
    (ws, host, owner)
}

/// The folders and programs of the scenarios.
pub fn layout(root: &str) {
    let make = |relative: &str, content: &str, mode: u32| {
        let path = Path::new(root).join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        fs::write(&path, content).expect("file");
        set_mode(&path, mode);
    };
    make("proj/readme.md", "hello world", 0o644);
    make("proj/docs/notes.txt", "notes", 0o644);
    make("outside/secret.txt", "top secret", 0o644);
    make("bin/tool", "#!/bin/sh\necho \"$1\"\necho err >&2\nexit 3\n", 0o755);
    make("bin/quiet", "#!/bin/sh\nprintf ok\n", 0o755);
    // Links out of the folder. (Windows gives no link to a person who is not set up to make one.)
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(format!("{root}/outside/secret.txt"), format!("{root}/proj/escape-file.txt")).expect("link");
        std::os::unix::fs::symlink(format!("{root}/outside"), format!("{root}/proj/escape-dir")).expect("link");
    }
}

/// Windows has no modes: what makes a file a program there is its name.
fn set_mode(path: impl AsRef<Path>, mode: u32) {
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(mode)).expect("mode");
    #[cfg(not(unix))]
    let _ = (path, mode);
}

/// Writes a program that runs a shell script.
pub fn program(root: &str, name: &str, script: &str) -> String {
    let path = format!("{root}/bin/{name}");
    fs::write(&path, format!("#!/bin/sh\n{script}\n")).expect("script");
    set_mode(&path, 0o755);
    path
}

#[cfg(unix)]
/// Whether a process still exists.
pub fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

pub async fn until(mut fits: impl FnMut() -> bool) {
    for _ in 0..500 {
        if fits() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("what the test waited for did not happen");
}

/// What the state holds of the node.
pub fn kept(rig: &Rig) -> Value {
    rig.ws.read().key("nodeHost").clone()
}

pub fn text(value: &Value) -> String {
    js::stringify(value)
}
