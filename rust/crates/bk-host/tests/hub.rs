//! The hub by itself, with roles that only count: who is let in, when, and what is left of a
//! connection when it ends.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_host::hub::{Hub, Serves};
use bk_ipc::{BoxFuture, Handler, Incoming, Mute, Options, Peer, RpcError, reply};
use bk_proto::role::{HELLO, HOST_STOPPING, Hello, HelloReply, Role};
use parking_lot::Mutex;
use serde_json::{Value, json, value::RawValue};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::sync::CancellationToken;

const BOOT: &str = "a-made-up-secret-of-this-start";

/// What the roles of this hub were made of, and what became of it.
#[derive(Default)]
struct Counted {
    made: AtomicUsize,
    dropped: AtomicUsize,
    /// `(number, the hub's end)` of each that arrived.
    here: Mutex<Vec<(u64, Peer)>>,
    /// The numbers of the ones whose connection ended.
    gone: Mutex<Vec<u64>>,
}

struct Held(Arc<Counted>);

impl Handler for Held {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        Box::pin(async move { reply(&call.method) })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.0.dropped.fetch_add(1, Ordering::SeqCst);
    }
}

struct Stub(Arc<Counted>);

impl Serves for Stub {
    fn handler(&self, _number: u64) -> Arc<dyn Handler> {
        self.0.made.fetch_add(1, Ordering::SeqCst);
        Arc::new(Held(self.0.clone()))
    }

    fn arrived(&self, peer: Peer, number: u64) -> BoxFuture<()> {
        let counted = self.0.clone();
        Box::pin(async move {
            counted.here.lock().push((number, peer.clone()));
            peer.closed().await;
            counted.gone.lock().push(number);
        })
    }
}

struct Rig {
    hub: Arc<Hub>,
    socket: std::path::PathBuf,
    closing: CancellationToken,
    _folder: tempfile::TempDir,
}

/// A folder whose paths stay short: a socket's path may be no longer than about a hundred bytes. A pipe on Windows is not a path.
fn short_folder() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    builder.prefix("bk");
    #[cfg(unix)]
    return builder.tempdir_in("/tmp").unwrap();
    #[cfg(windows)]
    return builder.tempdir().unwrap();
}

/// The two halves of a connection to the hub on which nothing has been said.
async fn raw(socket: &std::path::Path) -> (impl AsyncRead + Unpin + Send + use<>, impl AsyncWrite + Unpin + Send + use<>) {
    #[cfg(unix)]
    return tokio::net::UnixStream::connect(socket).await.unwrap().into_split();
    // A pipe has one free instance at a time: whoever comes between two is told it is busy, and asks again.
    #[cfg(windows)]
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(socket) {
            Err(error) if error.raw_os_error() == Some(231) => tokio::time::sleep(Duration::from_millis(10)).await,
            opened => return tokio::io::split(opened.unwrap()),
        }
    }
}

/// On the hub's own thread, as the workspace does.
fn listen(hub: &Arc<Hub>, socket: &std::path::Path, closing: &CancellationToken) {
    let thread = bk_host::hub::thread().unwrap();
    let listener = {
        let _there = thread.enter();
        bk_rt::hub::listen(socket).unwrap()
    };
    thread.spawn(hub.clone().listen(listener, closing.clone()));
}

/// A hub that listens and is not open yet.
fn rig() -> Rig {
    let folder = short_folder();
    #[cfg(unix)]
    let socket = folder.path().join("hub.sock");
    #[cfg(windows)]
    let socket = bk_rt::hub::address(&bk_rt::Paths::new(folder.path()), BOOT);
    let hub = Hub::new(BOOT, "0.0.0", folder.path());
    let closing = CancellationToken::new();
    listen(&hub, &socket, &closing);
    Rig { hub, socket, closing, _folder: folder }
}

impl Rig {
    async fn connect(&self, role: Role) -> Result<(Peer, HelloReply), RpcError> {
        bk_rt::hub::connect(&self.socket, role, BOOT, Mute).await
    }

    /// A connection that has said nothing yet.
    async fn bare(&self) -> Peer {
        let (reader, writer) = raw(&self.socket).await;
        Peer::connect(reader, writer, Mute, Options::default())
    }
}

fn hello(role: Role, boot: &str) -> Hello {
    Hello { role, pid: std::process::id(), version: "0".into(), boot: boot.into() }
}

fn code(error: Result<Value, RpcError>) -> String {
    error.expect_err("refused").code.expect("a code")
}

async fn until(what: &str, mut fits: impl FnMut() -> bool) {
    for _ in 0..5_000 {
        if fits() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("{what}: not in time");
}

#[tokio::test]
async fn an_early_hello_can_use_its_role_before_the_workspace_opens() {
    let rig = rig();
    // Two hellos of one connection, and one of a role that nobody will serve.
    let early = rig.bare().await;
    let asked: Vec<_> = (0..2)
        .map(|_| {
            let early = early.clone();
            tokio::spawn(async move { early.request::<_, Value>(HELLO, &hello(Role::Harness, BOOT)).await })
        })
        .collect();
    let nobody = rig.bare().await;
    let unserved = tokio::spawn(async move { nobody.request::<_, Value>(HELLO, &hello(Role::Shell, BOOT)).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(asked.iter().all(|call| !call.is_finished()) && !unserved.is_finished(), "the workspace isn't open yet");

    let counted = Arc::new(Counted::default());
    rig.hub.serve(Role::Harness, Arc::new(Stub(counted.clone())));
    let mut answers = Vec::new();
    for call in asked {
        answers.push(tokio::time::timeout(Duration::from_secs(5), call).await.expect("answered").unwrap());
    }
    // One of the two is let in: a connection says hello once.
    answers.sort_by_key(Result::is_err);
    let welcome: HelloReply = serde_json::from_value(answers[0].clone().expect("the first is let in")).unwrap();
    assert_eq!(welcome.epoch, rig.hub.epoch());
    assert_eq!(code(answers.remove(1)), "HELLO_AGAIN");
    assert!(!*rig.hub.opened().borrow());
    assert!(!unserved.is_finished());
    rig.hub.open();
    let unserved = tokio::time::timeout(Duration::from_secs(5), unserved).await.expect("answered").unwrap();
    assert_eq!(code(unserved), "UNKNOWN_ROLE");
    until("it arrived", || counted.here.lock().len() == 1).await;
    assert_eq!(rig.hub.processes(), [(Role::Harness, std::process::id())]);
}

#[tokio::test]
async fn who_does_not_belong_or_is_not_served_gets_nothing() {
    let rig = rig();
    let counted = Arc::new(Counted::default());
    rig.hub.serve(Role::Harness, Arc::new(Stub(counted.clone())));
    rig.hub.open();

    let stranger = rig.bare().await;
    assert_eq!(code(stranger.request("anything", &json!({})).await), "HELLO_REQUIRED");
    assert_eq!(code(stranger.request(HELLO, &hello(Role::Harness, "another-secret-of-the-same-length")).await), "FORBIDDEN");
    assert_eq!(code(stranger.request(HELLO, &hello(Role::Harness, "")).await), "FORBIDDEN");
    // It stays outside: what it asks next is not served.
    assert_eq!(code(stranger.request("anything", &json!({})).await), "HELLO_REQUIRED");
    let Err(refused) = rig.connect(Role::Link).await else { panic!("nobody serves it") };
    assert_eq!(refused.code.as_deref(), Some("UNKNOWN_ROLE"));
    assert_eq!((counted.made.load(Ordering::SeqCst), rig.hub.processes().len(), rig.hub.peer(Role::Harness).is_none()), (0, 0, true));
}

#[tokio::test]
async fn a_role_that_comes_again_takes_the_place_of_the_one_before_it_and_nothing_is_left_of_a_connection() {
    let rig = rig();
    let counted = Arc::new(Counted::default());
    let lines = Arc::new(Counted::default());
    rig.hub.serve(Role::Link, Arc::new(Stub(counted.clone())));
    rig.hub.serve(Role::Cli, Arc::new(Stub(lines.clone())));
    rig.hub.open();

    let (first, _) = rig.connect(Role::Link).await.unwrap();
    until("the first is here", || counted.here.lock().len() == 1).await;
    let (second, _) = rig.connect(Role::Link).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), first.closed()).await.expect("the one before is let go");
    until("its end is known", || counted.gone.lock().len() == 1).await;
    until("the second is here", || counted.here.lock().len() == 2).await;
    let numbers: Vec<u64> = counted.here.lock().iter().map(|(number, _)| *number).collect();
    let (earlier, later) = (numbers[0], numbers[1]);
    assert!(earlier < later);
    assert_eq!(counted.gone.lock()[..], [earlier]);
    assert!(!second.is_closed());
    assert_eq!(second.request::<_, String>("ping", &json!({})).await.unwrap(), "ping");
    assert_eq!(rig.hub.processes(), [(Role::Link, std::process::id())]);

    // Command lines come and go: none takes another's place, and nothing is kept of one that left.
    let mut calls = Vec::new();
    for _ in 0..20 {
        calls.push(rig.connect(Role::Cli).await.unwrap().0);
    }
    assert!(calls.iter().all(|call| !call.is_closed()));
    assert_eq!(rig.hub.processes(), [(Role::Link, std::process::id())]);
    calls.iter().for_each(Peer::close);
    until("they are let go of", || lines.gone.lock().len() == 20 && lines.dropped.load(Ordering::SeqCst) == 20).await;

    second.close();
    until("the role is free", || rig.hub.peer(Role::Link).is_none() && rig.hub.processes().is_empty()).await;
    until("both handlers are dropped", || counted.dropped.load(Ordering::SeqCst) == 2).await;
}

#[tokio::test]
async fn the_ones_that_are_there_hear_that_the_host_is_stopping() {
    struct Told(Arc<AtomicUsize>);
    impl Handler for Told {
        fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
            let told = self.0.clone();
            Box::pin(async move {
                assert_eq!(call.method, HOST_STOPPING);
                told.fetch_add(1, Ordering::SeqCst);
                reply(&true)
            })
        }

        fn event(&self, _event: Incoming) -> BoxFuture<()> {
            Box::pin(async {})
        }
    }
    let rig = rig();
    rig.hub.serve(Role::Link, Arc::new(Stub(Arc::default())));
    rig.hub.serve(Role::Cli, Arc::new(Stub(Arc::default())));
    rig.hub.open();
    let told = Arc::new(AtomicUsize::new(0));
    let _link = bk_rt::hub::connect(&rig.socket, Role::Link, BOOT, Told(told.clone())).await.unwrap();
    let _line = rig.connect(Role::Cli).await.unwrap();
    rig.closing.cancel();
    until("the process is told", || told.load(Ordering::SeqCst) == 1).await;
}

/// What the workspace holds while it asks the app, and what the app's own question then waits for.
struct Asking(Arc<Mutex<()>>);

impl Handler for Asking {
    fn request(&self, _call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let held = self.0.clone();
        Box::pin(async move {
            drop(held.lock());
            reply(&"the team")
        })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

struct App(Arc<Mutex<()>>, Arc<Mutex<Option<Peer>>>);

impl Serves for App {
    fn handler(&self, _number: u64) -> Arc<dyn Handler> {
        Arc::new(Asking(self.0.clone()))
    }

    fn arrived(&self, peer: Peer, _number: u64) -> BoxFuture<()> {
        *self.1.lock() = Some(peer);
        Box::pin(async {})
    }
}

/// The desktop app: asked for a key, its window asks the workspace something before the answer comes.
struct Window(Arc<std::sync::OnceLock<Peer>>);

impl Handler for Window {
    fn request(&self, _call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let workspace = self.0.clone();
        Box::pin(async move {
            let workspace = workspace.get().expect("connected").clone();
            tokio::spawn(async move { workspace.request::<_, String>("team", &json!({})).await });
            // So that the workspace is already at work on that when the key arrives.
            tokio::time::sleep(Duration::from_millis(200)).await;
            reply(&"the key")
        })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

/// The app is asked for a key where the asker stands, holding what others then wait for (`bk_host::shell`, the key store).
/// Its answer must be read however little of the workspace is free: a start of the desktop app hung on this.
#[test]
fn an_answer_is_read_while_everybody_else_waits_for_the_asker() {
    let runtime = || tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
    // One thread for the workspace's work, so that what is a matter of luck with four is certain.
    let (workspace, app) = (runtime(), runtime());
    let folder = short_folder();
    #[cfg(unix)]
    let socket = folder.path().join("hub.sock");
    #[cfg(windows)]
    let socket = bk_rt::hub::address(&bk_rt::Paths::new(folder.path()), BOOT);
    let (held, there) = (Arc::new(Mutex::new(())), Arc::new(Mutex::new(None)));
    let hub = {
        let _inside = workspace.enter();
        let hub = Hub::new(BOOT, "0.0.0", folder.path());
        listen(&hub, &socket, &CancellationToken::new());
        hub.serve(Role::Shell, Arc::new(App(held.clone(), there.clone())));
        hub.open();
        hub
    };
    let window = Arc::new(std::sync::OnceLock::new());
    let peer = app.block_on(bk_rt::hub::connect(&socket, Role::Shell, BOOT, Window(window.clone()))).unwrap().0;
    let _ = window.set(peer);
    let (done, answered) = std::sync::mpsc::channel();
    workspace.spawn(async move {
        let asked = there.lock().clone().expect("the app is there");
        let _held = held.lock();
        let runtime = tokio::runtime::Handle::current();
        let key = tokio::task::block_in_place(|| runtime.block_on(asked.request::<_, String>("key", &json!({}))));
        let _ = done.send(key.expect("an answer"));
    });
    let key = answered.recv_timeout(Duration::from_secs(10));
    // A thread that stands for ever is left behind: waiting for it would hang the test.
    workspace.shutdown_background();
    app.shutdown_background();
    drop(hub);
    assert_eq!(key.as_deref(), Ok("the key"), "the app answered, and nobody read it");
}
