//! The hub: every other process of the host connects to the workspace here.
//!
//! A connection says hello first, with the secret of this start and what it is. From then on what
//! it asks goes to whoever serves that role. A role that connects again takes the place of the one
//! before it.

use std::{
    collections::HashMap,
    io,
    path::Path,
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
    runtime::Handle,
    sync::watch,
    task::{JoinHandle, JoinSet},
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

pub struct Hub {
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
    pub fn new(boot: &str, version: &str, data_dir: &std::path::Path) -> Arc<Self> {
        Arc::new(Self {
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

    /// [`Self::listen`], with the connections read and written on a thread that does nothing else. What they ask is still
    /// worked on here. Part of the workspace asks the app for a key and waits where it stands, holding what others then wait
    /// for: the app's answer must be read even when every thread here waits for that one.
    pub fn listen_apart(self: Arc<Self>, address: &Path, closing: CancellationToken) -> io::Result<JoinHandle<()>> {
        let work = Handle::current();
        let apart = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        let listener = {
            let _there = apart.enter();
            bk_rt::hub::listen(address)?
        };
        let (done, listened) = tokio::sync::oneshot::channel();
        std::thread::Builder::new().name("bk-hub".into()).spawn(move || {
            apart.block_on(async move {
                self.take(listener, closing, Some(work)).await;
                let _ = done.send(());
                // The connections that are still open live here: this thread ends with the process.
                std::future::pending::<()>().await;
            });
        })?;
        Ok(tokio::spawn(async move {
            let _ = listened.await;
        }))
    }

    /// Takes connections until the host stops. Then the others are told, so that they end quietly.
    pub async fn listen(self: Arc<Self>, listener: Listener, closing: CancellationToken) {
        self.take(listener, closing, None).await;
    }

    async fn take(self: Arc<Self>, mut listener: Listener, closing: CancellationToken, work: Option<Handle>) {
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
            let connection = Arc::new(Connection { hub: self.clone(), peer: OnceLock::new(), role: OnceLock::new(), work: work.clone() });
            let peer = Peer::connect(reader, writer, Forward(connection.clone()), Options::default());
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
    peer: OnceLock<Peer>,
    role: OnceLock<Arc<dyn Handler>>,
    /// Where what this connection asks is worked on, when it is read on a thread of its own.
    work: Option<Handle>,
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
        let peer = self.peer.get().cloned().ok_or_else(RpcError::disconnected)?;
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

/// Does `made` where the work is done. It ends with whoever waits for it, and a panic in it is theirs.
async fn there<T: Send + 'static>(work: Option<Handle>, made: BoxFuture<T>) -> T {
    let Some(work) = work else { return made.await };
    let mut one = JoinSet::new();
    one.spawn_on(made, &work);
    match one.join_next().await.expect("one was started") {
        Ok(done) => done,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

impl Handler for Forward {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let connection = self.0.clone();
        let made: BoxFuture<_> = Box::pin(async move {
            match connection.role.get() {
                Some(handler) => handler.request(call, cancel).await,
                None => connection.hello(&call).await,
            }
        });
        Box::pin(there(self.0.work.clone(), made))
    }

    fn answer(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
        let connection = self.0.clone();
        let made: BoxFuture<_> = Box::pin(async move {
            match connection.role.get() {
                Some(handler) => handler.answer(call, cancel).await,
                None => connection.hello(&call).await.map(Answer::from),
            }
        });
        Box::pin(there(self.0.work.clone(), made))
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let connection = self.0.clone();
        let made: BoxFuture<()> = Box::pin(async move {
            if let Some(handler) = connection.role.get() {
                handler.event(event).await;
            }
        });
        Box::pin(there(self.0.work.clone(), made))
    }

    fn replied(&self, id: u64) {
        let Some(handler) = self.0.role.get().cloned() else { return };
        match &self.0.work {
            // It goes on with a turn, which is work.
            Some(work) => drop(work.spawn(async move { handler.replied(id) })),
            None => handler.replied(id),
        }
    }

    fn closed(&self) {
        let Some(handler) = self.0.role.get().cloned() else { return };
        match &self.0.work {
            Some(work) => drop(work.spawn(async move { handler.closed() })),
            None => handler.closed(),
        }
    }
}
