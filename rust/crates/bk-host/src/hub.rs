//! The hub: every other process of the host connects to the workspace here.
//!
//! A connection says hello first, with the secret of this start and what it is. From then on what
//! it asks goes to whoever serves that role. A role that connects again takes the place of the one
//! before it.

use std::{
    collections::HashMap,
    io,
    sync::{Arc, OnceLock},
    task::Poll,
};

use bk_ipc::{Answer, BoxFuture, Handler, Incoming, Options, Peer, RpcError, reply};
use bk_proto::{
    PROTOCOL,
    role::{HELLO, HOST_STOPPING, Hello, HelloReply, Role},
};
use bk_rt::hub::Listener;
use parking_lot::Mutex;
use serde_json::{json, value::RawValue};
use tokio::{
    runtime::{Builder, Handle, Runtime},
    sync::{SetOnce, watch},
};
use tokio_util::sync::CancellationToken;

/// Who serves a role.
pub trait Serves: Send + Sync {
    /// Answers what the other side asks. Made when it connects. `number` goes up with each
    /// connection: one that takes the place of another has the higher one, whichever of them gets to
    /// run first.
    fn handler(&self, number: u64) -> Arc<dyn Handler>;
    /// It is here, for as long as this runs. The connection's events and requests are handled
    /// beside it.
    fn arrived(&self, peer: Peer, number: u64) -> BoxFuture<()>;
}

struct Connected {
    number: u64,
    pid: u32,
    peer: Peer,
}

#[derive(Default)]
struct Connections {
    count: u64,
    held: HashMap<Role, Connected>,
}

/// How long a listener that takes no connection is quiet about it before it says so again.
const SAY_AGAIN: std::time::Duration = std::time::Duration::from_secs(10);

/// Where a workspace reads and writes its connections: one thread that does no work, so it never waits for a lock.
///
/// Who asks the desktop app about a key holds a thread and what it was changing until the answer is there, and everybody else
/// who needs that waits. When these are all the threads that work, one of them can't be the one that reads the answer.
pub fn thread() -> io::Result<&'static Runtime> {
    static THREAD: Mutex<Option<&'static Runtime>> = Mutex::new(None);
    let mut thread = THREAD.lock();
    if let Some(there) = *thread {
        return Ok(there);
    }
    let made = Builder::new_multi_thread().worker_threads(1).thread_name("hub").enable_all().build()?;
    // It stays for as long as the process does.
    Ok(*thread.insert(Box::leak(Box::new(made))))
}

pub struct Hub {
    /// Where what the others ask for is worked on.
    work: Handle,
    boot: String,
    epoch: String,
    version: String,
    data_dir: String,
    serves: Mutex<HashMap<Role, Arc<dyn Serves>>>,
    /// Everything there is is served. Who comes earlier waits for its hello to be answered.
    open: watch::Sender<bool>,
    connected: Mutex<Connections>,
}

impl Hub {
    /// What the others ask for is worked on where this is called, wherever [`Self::listen`] runs.
    pub fn new(boot: &str, version: &str, data_dir: &std::path::Path) -> Arc<Self> {
        Arc::new(Self {
            work: Handle::current(),
            boot: boot.to_owned(),
            epoch: bk_base::uuid(),
            version: version.to_owned(),
            data_dir: data_dir.to_string_lossy().into_owned(),
            serves: Mutex::default(),
            open: watch::Sender::new(false),
            connected: Mutex::default(),
        })
    }

    /// From now on this serves a role.
    pub fn serve(&self, role: Role, serves: Arc<dyn Serves>) {
        self.serves.lock().insert(role, serves);
        // An early hello might already be waiting. Recheck the registered
        // roles without releasing commands that require the whole workspace.
        self.open.send_modify(|_| {});
    }

    /// Everybody is served who can be. A role that nobody serves is refused from now on.
    pub fn open(&self) {
        self.open.send_replace(true);
    }

    /// Whether [`Self::open`] was called: who answers some of its calls earlier waits here with the others.
    pub fn opened(&self) -> watch::Receiver<bool> {
        self.open.subscribe()
    }

    /// Who serves a role, as soon as that is known.
    async fn serves(&self, role: Role) -> Option<Arc<dyn Serves>> {
        let mut open = self.open.subscribe();
        loop {
            let settled = *open.borrow_and_update();
            let serves = self.serves.lock().get(&role).cloned();
            if serves.is_some() || settled {
                return serves;
            }
            open.changed().await.ok()?;
        }
    }

    /// New on every start: whoever holds something of another one takes all of it again.
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    /// The process that has this role now.
    pub fn peer(&self, role: Role) -> Option<Peer> {
        self.connected.lock().held.get(&role).filter(|held| !held.peer.is_closed()).map(|held| held.peer.clone())
    }

    /// `(role, pid)` of the processes that are connected. Command lines come and go: they are none.
    pub fn processes(&self) -> Vec<(Role, u32)> {
        let mut all: Vec<(Role, u32)> = self
            .connected
            .lock()
            .held
            .iter()
            .filter(|(role, held)| **role != Role::Cli && !held.peer.is_closed())
            .map(|(role, held)| (*role, held.pid))
            .collect();
        all.sort_by_key(|(role, _)| role.as_str());
        all
    }

    /// Takes connections until the host stops. Then the others are told, so that they end quietly.
    pub async fn listen(self: Arc<Self>, mut listener: Listener, closing: CancellationToken) {
        // A host that has no file left for a connection stays so for a while: it is said every few seconds, not at each try.
        let mut said: Option<tokio::time::Instant> = None;
        loop {
            let (reader, writer) = tokio::select! {
                () = closing.cancelled() => break,
                accepted = bk_rt::hub::accept(&mut listener) => match accepted {
                    Ok(taken) => taken,
                    Err(error) => {
                        if said.is_none_or(|said| said.elapsed() >= SAY_AGAIN) {
                            tracing::warn!("a connection could not be taken: {error}");
                            said = Some(tokio::time::Instant::now());
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                },
            };
            let connection = Arc::new(Connection { hub: self.clone(), peer: SetOnce::new(), role: OnceLock::new() });
            let peer = Peer::connect_for(self.work.clone(), reader, writer, Forward(connection.clone()), Options::default());
            let _ = connection.peer.set(peer);
        }
        let peers: Vec<Peer> = self.connected.lock().held.iter().filter(|(role, _)| **role != Role::Cli).map(|(_, held)| held.peer.clone()).collect();
        for peer in peers {
            let nothing = json!({});
            let _ = tokio::time::timeout(std::time::Duration::from_secs(1), peer.request::<_, bool>(HOST_STOPPING, &nothing)).await;
        }
    }

    /// Closes what is still connected.
    pub fn close(&self) {
        for (_, held) in self.connected.lock().held.drain() {
            held.peer.close();
        }
    }
}

struct Connection {
    hub: Arc<Hub>,
    peer: SetOnce<Peer>,
    role: OnceLock<Arc<dyn Handler>>,
}

impl Connection {
    async fn hello(self: &Arc<Self>, call: &Incoming) -> Result<Box<RawValue>, RpcError> {
        if call.method != HELLO {
            return Err(RpcError::coded("HELLO_REQUIRED", "Say hello before using the Botkins workspace."));
        }
        let hello: Hello = call.parse()?;
        if !same(&hello.boot, &self.hub.boot) {
            return Err(RpcError::coded("FORBIDDEN", "This process does not belong to this Botkins start."));
        }
        let Some(serves) = self.hub.serves(hello.role).await else {
            return Err(RpcError::coded("UNKNOWN_ROLE", format!("The workspace has no use for a {} process.", hello.role.as_str())));
        };
        // The first words can be here before whoever took the connection has put it down.
        let peer = self.peer.wait().await.clone();
        let number = {
            let mut connected = self.hub.connected.lock();
            connected.count += 1;
            connected.count
        };
        if self.role.set(serves.handler(number)).is_err() {
            return Err(RpcError::coded("HELLO_AGAIN", "This process already said hello."));
        }
        // Any number of command lines can be connected at once. Of the others there is one: the last
        // that came.
        let before = (hello.role != Role::Cli).then(|| {
            let mut connected = self.hub.connected.lock();
            let own = Connected { number, pid: hello.pid, peer: peer.clone() };
            match connected.held.get(&hello.role) {
                Some(held) if held.number > number => Some(own),
                _ => connected.held.insert(hello.role, own),
            }
        });
        if let Some(before) = before.flatten() {
            before.peer.close();
        }
        // What it does at once is done before the answer, so the first event of this process finds
        // somebody who hears it.
        let mut arrived = serves.arrived(peer, number);
        if std::future::poll_fn(|cx| Poll::Ready(arrived.as_mut().poll(cx).is_pending())).await {
            tokio::spawn(arrived);
        }
        reply(&HelloReply { epoch: self.hub.epoch.clone(), version: self.hub.version.clone(), data_dir: self.hub.data_dir.clone(), protocol: PROTOCOL })
    }
}

/// Compares two secrets in a time that says nothing about where they differ.
fn same(given: &str, own: &str) -> bool {
    given.len() == own.len() && given.bytes().zip(own.bytes()).fold(0, |differs, (a, b)| differs | (a ^ b)) == 0
}

struct Forward(Arc<Connection>);

impl Handler for Forward {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        match self.0.role.get() {
            Some(handler) => handler.request(call, cancel),
            None => {
                let connection = self.0.clone();
                Box::pin(async move { connection.hello(&call).await })
            }
        }
    }

    fn answer(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
        match self.0.role.get() {
            Some(handler) => handler.answer(call, cancel),
            None => {
                let hello = self.request(call, cancel);
                Box::pin(async move { hello.await.map(Answer::from) })
            }
        }
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        match self.0.role.get() {
            Some(handler) => handler.event(event),
            None => Box::pin(async {}),
        }
    }

    fn replied(&self, id: u64) {
        if let Some(handler) = self.0.role.get() {
            handler.replied(id);
        }
    }

    fn closed(&self) {
        if let Some(handler) = self.0.role.get() {
            handler.closed();
        }
    }
}
