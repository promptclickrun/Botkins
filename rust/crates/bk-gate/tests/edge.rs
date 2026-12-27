//! The gate and the process at the network's edge, as they are when the process ends and comes back,
//! when it falls behind, and when a device that it carries is taken away. The edge here is a
//! stand-in that speaks the protocol over memory: no socket is opened, and nothing is announced.

mod support;

use std::{
    collections::HashSet,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Waker},
    time::{Duration, Instant},
};

use bk_base::{Json, Value, json};
use bk_gate::{
    edge::{Dialer, FromEdge},
    relay::{Relay, RelayStatus},
};
use bk_ipc::{BoxFuture, Handler, Incoming, Options, Peer, RpcError, reply};
use bk_linkhost::Edge as _;
use bk_linksync::sync::Via;
use bk_proto::{
    edge::{self, Answer, Credit, Dial, Listen, Listening, Of, Request, Socket, What, ask, call, said, tell},
    role::HOST_STOPPING,
};
use bk_relay::relay::{
    Dial as _, Event, Route, SocketId,
    wire::{follow_header, request_frame},
};
use bytes::Bytes;
use parking_lot::Mutex;
use serde_json::value::RawValue;
use support::{Phone, Pipe, World, host::says, incoming, until, world, world_saying};
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

/// The process at the edge, as far as the workspace can tell.
struct Standin {
    port: u16,
    /// `(call, when, bytes)` of each piece of a follow it was sent.
    parts: Mutex<Vec<(u64, Instant, Bytes)>>,
    dials: Mutex<Vec<Dial>>,
    /// What the relay link has it write to its sockets.
    frames: Mutex<Vec<Bytes>>,
    /// The sessions it was told are over.
    over: Mutex<Vec<String>>,
    listens: Mutex<Vec<Listen>>,
    /// How often it was asked to stop listening.
    quiets: AtomicUsize,
    peer: OnceLock<Peer>,
    /// While this is set, it doesn't get on with what it is sent.
    hold: watch::Sender<bool>,
    /// How many pieces it has begun on, held or not.
    begun: watch::Sender<usize>,
    /// The call whose way it says is congested, when it lets that one's next piece go.
    slow: Mutex<Option<u64>>,
}

impl Standin {
    fn new(port: u16) -> Arc<Self> {
        Arc::new(Self {
            port,
            parts: Mutex::default(),
            dials: Mutex::default(),
            frames: Mutex::default(),
            over: Mutex::default(),
            listens: Mutex::default(),
            quiets: AtomicUsize::new(0),
            peer: OnceLock::new(),
            hold: watch::channel(false).0,
            begun: watch::channel(0).0,
            slow: Mutex::default(),
        })
    }
}

struct Edge(Arc<Standin>);

impl Handler for Edge {
    fn request(&self, asked: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let me = self.0.clone();
        Box::pin(async move {
            match asked.method.as_str() {
                call::LISTEN => {
                    me.listens.lock().push(asked.parse()?);
                    reply(&Listening { port: me.port })
                }
                call::QUIET => {
                    me.quiets.fetch_add(1, Ordering::SeqCst);
                    reply(&true)
                }
                HOST_STOPPING => reply(&true),
                other => Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {other}"))),
            }
        })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let me = self.0.clone();
        Box::pin(async move {
            match event.method.as_str() {
                tell::PART => {
                    me.begun.send_modify(|begun| *begun += 1);
                    let mut held = me.hold.subscribe();
                    let _ = held.wait_for(|held| !*held).await;
                    let Ok(Of { call }) = event.parse() else { return };
                    me.parts.lock().push((call, Instant::now(), event.bytes));
                    // The next piece can go: the one before it was written.
                    let pressure = if *me.slow.lock() == Some(call) { 1.0 } else { 0.0 };
                    if let Some(peer) = me.peer.get() {
                        let _ = peer.event(said::CREDIT, &Credit { call, ready: true, pressure }).await;
                    }
                }
                tell::DIAL => me.dials.lock().push(event.parse().unwrap()),
                tell::SEND => me.frames.lock().push(event.bytes),
                tell::PEER_OVER => me.over.lock().push(event.parse::<Value>().unwrap().text("session").unwrap().to_owned()),
                _ => {}
            }
        })
    }
}

/// One connection of the edge process to the workspace.
struct Connection {
    /// The workspace's end of it.
    workspace: Peer,
    /// The edge's end.
    edge: Peer,
    standin: Arc<Standin>,
}

/// A connection with this number, as the hub makes it: the edge says hello and the gate serves it.
fn connect(world: &World, number: u64, options: Options, port: u16) -> Connection {
    let (connection, register) = before_registration(world, number, options, port);
    tokio::spawn(register);
    connection
}

/// The peers can exchange calls before the gate knows where to forward the pieces.
fn before_registration(world: &World, number: u64, options: Options, port: u16) -> (Connection, impl Future<Output = ()> + 'static) {
    let (workspace_side, edge_side) = tokio::io::duplex(64 * 1024);
    let ((wr, ww), (er, ew)) = (tokio::io::split(workspace_side), tokio::io::split(edge_side));
    let workspace = Peer::connect(wr, ww, FromEdge::new(&world.gate, number), options);
    let standin = Standin::new(port);
    let edge = Peer::connect(er, ew, Edge(standin.clone()), options);
    let _ = standin.peer.set(edge.clone());
    let (process, served) = (world.gate.edge.clone(), workspace.clone());
    (Connection { workspace, edge, standin }, async move { process.serve(served, number).await })
}

/// What a device asks: a call of its session, through the edge.
// Each test says every part of the call it makes, side by side.
#[allow(clippy::too_many_arguments)]
fn serve(
    edge: &Peer,
    phone: &Phone,
    call: u64,
    seq: u64,
    method: &str,
    args: Value,
    follow: bool,
    pressure: f64,
    via: edge::Via,
) -> JoinHandle<Result<(Answer, Bytes), RpcError>> {
    let request = Request { call, route: "rpc".into(), session: phone.session.clone(), from: "10.0.0.7".into(), via, follow, pressure };
    let (edge, body) = (edge.clone(), phone.sealed(seq, method, args));
    tokio::spawn(async move { edge.request_bytes::<_, Answer>(ask::SERVE, &request, body.into()).await })
}

fn request_follow(chat: &str) -> Value {
    json!([{"epoch": "e", "have": {}, "watch": [chat], "appends": {}, "wait": 0, "text": "chunks", "chatSummaries": "delta", "chatPages": "delta", "runSummaries": "delta", "runSteps": "delta"}])
}

fn pieces_of(standin: &Standin, call: u64) -> usize {
    standin.parts.lock().iter().filter(|(of, ..)| *of == call).count()
}

/// Right after a start the window can ask before the process has come.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn turning_on_phone_access_waits_for_a_process_that_is_about_to_come() {
    let world = world(&["a"]);
    let link = world.link.clone();
    let asked = tokio::spawn(async move { link.set_enabled(true).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!asked.is_finished(), "it waits");
    let one = connect(&world, 1, Options::default(), 4101);
    tokio::time::timeout(Duration::from_secs(5), asked).await.unwrap().unwrap().expect("it is on");
    assert_eq!(one.standin.listens.lock().len(), 1);
    assert_eq!(world.gate.edge.listens().unwrap().port, 4101);
}

/// It listens before it is saved as on. Something else that changes in between doesn't turn it off again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phone_access_that_is_being_turned_on_is_not_turned_off_by_another_change() {
    let world = world(&["a"]);
    let one = connect(&world, 1, Options::default(), 4101);
    let closing = CancellationToken::new();
    let kept = tokio::spawn(world.gate.clone().keep(closing.clone()));
    // The status is told between the two: here the gate is told of a change then, and gets the time to act on it.
    let (gate, link) = (Arc::downgrade(&world.gate), Arc::downgrade(&world.link));
    world.link.on_event(Arc::new(move |_| {
        let (Some(gate), Some(link)) = (gate.upgrade(), link.upgrade()) else { return };
        if gate.edge.listens().is_some() && !link.enabled() {
            gate.configure();
            std::thread::sleep(Duration::from_millis(300));
        }
    }));
    world.link.set_enabled(true).await.expect("it is on");
    assert_eq!(one.standin.quiets.load(Ordering::SeqCst), 0, "it was never turned off");
    assert!(world.gate.edge.listens().is_some());
    world.link.start_pairing(None).await.expect("a code can be asked for at once");

    // Turned off, it is quiet.
    world.link.set_enabled(false).await.expect("it is off");
    until("it is quiet", || one.standin.quiets.load(Ordering::SeqCst) == 1).await;
    assert!(world.gate.edge.listens().is_none());
    closing.cancel();
    kept.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phone_access_that_could_not_be_saved_ends_with_nothing_that_listens() {
    let world = world(&["a"]);
    let one = connect(&world, 1, Options::default(), 4101);
    let closing = CancellationToken::new();
    let kept = tokio::spawn(world.gate.clone().keep(closing.clone()));
    let (edge, file) = (world.gate.edge.clone(), world.folder.path().join("link/link.json"));
    world.link.on_event(Arc::new(move |_| {
        // It listens, and from here on nothing can be saved: a folder is where the file belongs.
        if edge.listens().is_some() && !file.is_dir() {
            let _ = std::fs::remove_file(&file);
            std::fs::create_dir_all(file.join("in the way")).unwrap();
        }
    }));
    world.link.set_enabled(true).await.expect_err("it can't be saved");
    until("it is quiet", || one.standin.quiets.load(Ordering::SeqCst) == 1).await;
    assert!(world.gate.edge.listens().is_none() && !world.link.enabled());
    closing.cancel();
    kept.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_late_close_of_an_old_connection_ends_what_was_of_it_and_nothing_of_the_new_one() {
    let world = world(&["a", "b"]);
    let device = world.add_device(0);
    let (first, second) = (world.open_session(&device, Via::Direct).await, world.open_session(&device, Via::Direct).await);
    let one = connect(&world, 1, Options::default(), 4101);
    let following = serve(&one.edge, &first, 1, first.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Http);
    until("the first piece of the old follow", || pieces_of(&one.standin, 1) == 1).await;
    let (events, mut socket_events) = mpsc::unbounded_channel();
    let _wire = Dialer(world.gate.edge.clone()).dial(10 as SocketId, "wss://relay.invalid/room", &[], events.clone()).unwrap();
    until("the old socket is dialled", || one.standin.dials.lock().len() == 1).await;
    assert_eq!(world.sync.waiting(), 1);

    // The process comes again while the old connection is not closed yet.
    let two = connect(&world, 2, Options::default(), 4102);
    let mut arrivals = world.gate.edge.arrivals();
    arrivals.wait_for(|number| *number == Some(2)).await.unwrap();
    // What went through the old one is over: the sockets say so, at once.
    let (socket, event) = tokio::time::timeout(Duration::from_secs(5), socket_events.recv()).await.unwrap().unwrap();
    assert!(matches!((socket, event), (10, Event::Close(1006))));
    // The new one has what it is asked.
    let second_seq = second.next();
    let following_again = serve(&two.edge, &second, 1, second_seq, "link.follow", request_follow("b"), true, 0.0, edge::Via::Http);
    until("the first piece of the new follow", || pieces_of(&two.standin, 1) == 1).await;
    let _wire = Dialer(world.gate.edge.clone()).dial(11 as SocketId, "wss://relay.invalid/room", &[], events.clone()).unwrap();
    until("the new socket is dialled at the new process", || two.standin.dials.lock().len() == 1).await;
    assert_eq!(one.standin.dials.lock().len(), 1, "nothing was dialled at the old one after it was replaced");
    assert_eq!(world.sync.waiting(), 2);

    // The old process says something late: it is not heard. The new one's word is.
    one.edge.event(said::NEARBY, &json!({"state": "on"})).await.unwrap();
    two.edge.event(said::NEARBY, &json!({"state": "starting"})).await.unwrap();
    until("the new one is heard", || world.gate.edge.nearby() == "starting").await;
    one.edge.event(said::NEARBY, &json!({"state": "failed"})).await.unwrap();
    one.edge.event(said::PEERS, &json!({"enabled": true, "active": 9})).await.unwrap();
    two.edge.event(said::PEERS, &json!({"enabled": true, "active": 1})).await.unwrap();
    until("the peers of the new one", || world.gate.edge.peers() == json!({"enabled": true, "active": 1})).await;
    assert_eq!(world.gate.edge.nearby(), "starting");

    // Now the close of the old one comes.
    one.workspace.close();
    assert!(tokio::time::timeout(Duration::from_secs(5), following).await.unwrap().unwrap().is_err(), "the call through the old process is over");
    until("the old follow is gone", || world.sync.waiting() == 1).await;
    assert!(world.gate.edge.is_here(), "the process that is there now is still here");
    assert_eq!(*arrivals.borrow(), Some(2));
    assert_eq!((world.gate.edge.nearby().as_str(), world.gate.edge.peers()), ("starting", json!({"enabled": true, "active": 1})));
    assert!(!following_again.is_finished());

    // The new follow goes on, and what a socket of the new process says reaches its link.
    world.rename("b", "Changed");
    until("the new follow is told", || pieces_of(&two.standin, 1) >= 2).await;
    let told = second.piece(second_seq, 2, &two.standin.parts.lock()[1].2);
    assert_eq!(told["parts"]["chats"]["set"][0]["title"], "Changed", "{told}");
    two.edge.event_bytes(said::SOCKET, &Socket { socket: 2, what: What::Open }, Bytes::new()).await.unwrap();
    let dialled = two.standin.dials.lock()[0].socket;
    two.edge.event_bytes(said::SOCKET, &Socket { socket: dialled, what: What::Open }, Bytes::new()).await.unwrap();
    let (socket, event) = tokio::time::timeout(Duration::from_secs(5), socket_events.recv()).await.unwrap().unwrap();
    assert!(matches!((socket, event), (11, Event::Open)), "{socket}");
    assert_eq!(world.sync.waiting(), 1);

    // It is the new process that is asked to listen, and its answer that is kept.
    let wanted = Listen { port: 0, fallback: true, bind: Some("127.0.0.1".into()), announce: None };
    assert_eq!(world.gate.edge.listen(&wanted).await.unwrap(), 4102);
    assert_eq!(one.standin.listens.lock().len(), 0);
    assert_eq!(world.gate.edge.listens().map(|listens| listens.port), Some(4102));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_that_comes_after_a_later_one_is_not_taken() {
    let world = world(&["a"]);
    let newer = connect(&world, 5, Options::default(), 4105);
    until("the newer one is here", || world.gate.edge.is_here()).await;
    let device = world.add_device(0);
    let phone = world.open_session(&device, Via::Direct).await;
    // The older one is slow to be served, and is not let in beside it.
    let older = connect(&world, 4, Options::default(), 4104);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(*world.gate.edge.arrivals().borrow(), Some(5));
    let wanted = Listen { port: 0, fallback: true, bind: Some("127.0.0.1".into()), announce: None };
    assert_eq!(world.gate.edge.listen(&wanted).await.unwrap(), 4105);
    assert!(older.standin.listens.lock().is_empty());
    // What it still asks ends with it: the connection is the hub's to close.
    let follow = serve(&older.edge, &phone, 7, phone.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Http);
    until("the late connection's follow runs", || world.sync.waiting() == 1).await;
    older.workspace.close();
    assert!(tokio::time::timeout(Duration::from_secs(5), follow).await.unwrap().unwrap().is_err());
    until("its follow is gone", || world.sync.waiting() == 0).await;
    assert!(world.gate.edge.is_here() && !newer.workspace.is_closed());
}

/// The edge that falls behind: its connection to the workspace holds a few frames, the edge reads
/// none, and what the workspace has to say waits. Nothing is lost, and the state stays free.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edge_that_is_overloaded_slows_the_workspace_down_and_loses_no_answer() {
    let world = world(&["a"]);
    let device = world.add_device(0);
    let phone = world.open_session(&device, Via::Direct).await;
    // Large pages: the answers are what fill the queue.
    {
        let mut state = world.host.ws.write();
        let chat = state.chat_mut("a").unwrap();
        for at in 0..200 {
            chat.messages.push(bk_state::Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("{at} {}", "word ".repeat(100)), at));
        }
    }
    let options = Options { outbox: 2, event_queue: 4, ..Options::default() };
    let connection = connect(&world, 1, options, 4101);
    connection.standin.hold.send_replace(true);

    // A follow whose first piece the edge doesn't get on with: what comes after it waits behind it.
    let following = serve(&connection.edge, &phone, 1, phone.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Http);
    connection.standin.begun.subscribe().wait_for(|begun| *begun == 1).await.unwrap();
    // And many calls with large answers.
    let seqs: Vec<u64> = (0..16).map(|_| phone.next()).collect();
    let calls: Vec<_> = seqs
        .iter()
        .enumerate()
        .map(|(at, seq)| serve(&connection.edge, &phone, 100 + at as u64, *seq, "link.messages", json!(["a", 200, 200]), false, 0.0, edge::Via::Http))
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(calls.iter().all(|call| !call.is_finished()), "no answer comes while the edge holds");
    assert_eq!(pieces_of(&connection.standin, 1), 0);

    // The workspace is not held by it: the state is free, and changes go on.
    let begun = std::time::Instant::now();
    for at in 0..200 {
        world.rename("a", &format!("title {at}"));
    }
    assert!(begun.elapsed() < Duration::from_secs(5), "{:?}", begun.elapsed());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(pieces_of(&connection.standin, 1), 0, "nothing more is sent on its way");

    connection.standin.hold.send_replace(false);
    for (call, seq) in calls.into_iter().zip(&seqs) {
        let (answer, bytes) = tokio::time::timeout(Duration::from_secs(20), call).await.expect("answered").unwrap().unwrap();
        assert_eq!(answer.status, 200);
        let page = phone.read(*seq, &bytes);
        assert_eq!(page["r"]["messages"].as_array().map(Vec::len), Some(200), "every answer comes whole");
    }
    // The follow has the latest, in as few pieces as the way took.
    world.rename("a", "the last");
    until("the follow has the last title", || {
        let parts = connection.standin.parts.lock();
        parts.last().is_some_and(|(_, _, piece)| {
            let count = parts.len() as u64;
            let told = phone.piece(1, count, piece);
            told.to_string().contains("the last")
        })
    })
    .await;
    assert!(pieces_of(&connection.standin, 1) <= 4, "{} pieces", pieces_of(&connection.standin, 1));
    following.abort();
}

/// The request of a follow through the gate itself, over a way of the test's.
fn follow_of(phone: &Phone, seq: u64, pipe: &Arc<Pipe>, via: Via) -> bk_gate::gate::Incoming {
    let body = phone.sealed(seq, "link.follow", request_follow("a"));
    incoming("rpc", &phone.session, body, &phone.device, via, Some(pipe.clone() as Arc<dyn bk_gate::gate::Pieces>))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_through_the_gate_ends_when_its_way_is_gone_though_nobody_says_they_left() {
    let world = world(&["a"]);
    let device = world.add_device(0);
    let phone = world.open_session(&device, Via::Relay).await;
    let pipe = Pipe::new();
    pipe.ready.store(false, Ordering::SeqCst);
    let seq = phone.next();
    let (gate, asked) = (world.gate.clone(), follow_of(&phone, seq, &pipe, Via::Relay));
    let following = tokio::spawn(async move { gate.serve(asked).await });
    until("the follow is set", || world.sync.waiting() == 1).await;

    pipe.gone.cancel();
    let served = tokio::time::timeout(Duration::from_secs(5), following).await.expect("the follow ended").unwrap();
    assert_eq!(served.status, 200);
    assert_eq!(phone.read(seq, &served.body)["r"]["v"], Value::Null, "it says nothing");
    assert_eq!((pipe.count(), world.sync.waiting()), (0, 0));
}

/// The relay's socket is at the edge. When it dies, the phone has not left: it may come again on the
/// socket that replaces it. The follows that were sent on the old one are over all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_over_the_relay_ends_when_the_relays_own_socket_dies() {
    let world = world(&["a"]);
    let relay = Relay::new(&world.gate);
    world.gate.set_relay(relay.clone());
    let connection = connect(&world, 1, Options::default(), 4101);
    let device = world.add_device(0);
    let phone = world.open_session(&device, Via::Relay).await;
    world
        .link
        .store
        .change(|data| {
            data.enabled = true;
            data.relay.enabled = true;
            data.relay.url = "https://relay.invalid".into();
        })
        .unwrap();
    // Nothing goes on the network: the link's socket is a request to the stand-in, which opens none.
    relay.apply();
    until("the relay is dialled", || !connection.standin.dials.lock().is_empty()).await;
    let socket = connection.standin.dials.lock()[0].socket;
    connection.edge.event_bytes(said::SOCKET, &Socket { socket, what: What::Open }, Bytes::new()).await.unwrap();
    until("the link is up", || relay.is_connected()).await;

    let (conn, from, seq) = ([1; 8], [2; 8], phone.next());
    let body = phone.sealed(seq, "link.follow", request_follow("a"));
    let asked = request_frame(conn, from, 1, Route::Rpc, &phone.session, &body);
    connection.edge.event_bytes(said::SOCKET, &Socket { socket, what: What::Binary }, asked.into()).await.unwrap();
    let header = follow_header(&conn, 1);
    let piece = || connection.standin.frames.lock().iter().find(|frame| frame.starts_with(&header)).cloned();
    until("the first piece of the follow goes out", || piece().is_some()).await;
    let told = phone.piece(seq, 1, &piece().unwrap()[header.len()..]);
    assert_eq!(told["parts"]["chats"][0]["id"], "a", "{told}");
    assert_eq!(world.sync.waiting(), 1);

    connection.edge.event_bytes(said::SOCKET, &Socket { socket, what: What::Closed(1006) }, Bytes::new()).await.unwrap();
    // Well before the link gives the phone up for gone, which it does after a grace of fifteen seconds.
    let over = async {
        while world.sync.waiting() != 0 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), over).await.expect("the follow of the dead socket is over");
    relay.stop();
}

/// Words of a reply that is being written, at a pace of one each 5 ms.
async fn write_reply(world: &World, words: usize) {
    let turn = world.host.ws.active.get("a").expect("the bot is at work");
    for at in 0..words {
        let event =
            json!({"sessionId": "a", "turn": turn.run_id, "type": "assistant.message_delta", "data": {"messageId": "1", "deltaContent": format!("word{at} ")}});
        world.host.engine.heard(&world.host.ws, bk_proto::session::tell::EVENT, event).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_follow_is_paced_by_what_its_own_way_says_of_itself() {
    check_follows(HeldBack::Send).await;
    check_follows(HeldBack::Registration).await;
}

enum HeldBack {
    Send,
    Registration,
}

async fn check_follows(held_back: HeldBack) {
    let held = Arc::new(tokio::sync::Semaphore::new(0));
    let gate = held.clone();
    let world = world_saying(&["a"], move |_, _| says("never").when(&gate));
    let device = world.add_device(0);
    let (direct, peer) = (world.open_session(&device, Via::Direct).await, world.open_session(&device, Via::Peer).await);
    let (connection, register) = before_registration(&world, 1, Options::default(), 4101);
    // The harness records SEND before user.message sets eventId. A follow started in that gap
    // can get a second piece for run:a before the other follow gets its first.
    let accept = Arc::new(tokio::sync::Semaphore::new(0));
    world.host.harness.waits.lock().insert(bk_proto::session::call::SEND, accept.clone());
    let sent = world.host.send("a", "Write");
    let accepted = || world.host.run(&sent).extra.text("eventId").is_some();
    let start = async |phone: &Phone, call, pressure, via| {
        until("the prompt is accepted and the edge is here", || accepted() && world.gate.edge.is_here()).await;
        let seq = phone.next();
        let follow = serve(&connection.edge, phone, call, seq, "link.follow", request_follow("a"), true, pressure, via);
        (seq, follow)
    };

    // Call 1 comes on a way that is well, call 2 on one that says it is full up.
    *connection.standin.slow.lock() = Some(2);
    let mut fast = std::pin::pin!(start(&direct, 1, 0.0, edge::Via::Http));
    let mut slow = std::pin::pin!(start(&peer, 2, 1.0, edge::Via::Peer));
    // serve spawns the call and returns its handle without yielding. Poll the actual starts
    // while one prerequisite is missing, then resume those same futures after releasing it.
    let mut check_blocked = |why: &str| {
        let mut cx = Context::from_waker(Waker::noop());
        let direct = fast.as_mut().poll(&mut cx).is_ready();
        let peer = slow.as_mut().poll(&mut cx).is_ready();
        assert!(!direct && !peer, "follow started while {why}: direct={direct}, peer={peer}");
    };
    match held_back {
        HeldBack::Send => {
            tokio::spawn(register);
            until("the edge is here and SEND is logged", || world.gate.edge.is_here() && !world.host.harness.prompts().is_empty()).await;
            assert!(!accepted());
            check_blocked("SEND was held");
            accept.add_permits(1);
        }
        HeldBack::Registration => {
            accept.add_permits(1);
            until("the prompt is accepted", accepted).await;
            assert!(!world.gate.edge.is_here());
            check_blocked("the edge was not registered");
            tokio::spawn(register);
        }
    }
    let ((first, fast), (second, slow)) = tokio::join!(fast, slow);
    until("both follows are set", || world.sync.waiting() == 2 && pieces_of(&connection.standin, 1) == 1 && pieces_of(&connection.standin, 2) == 1).await;
    assert_eq!(world.gate.edge.follows(), 2);
    // Exercise both startup orders, but time the reply only once.
    if matches!(held_back, HeldBack::Registration) {
        check_pacing(&world, &connection.standin, (&direct, first), (&peer, second)).await;
    }
    fast.abort();
    slow.abort();
    held.add_permits(1);
}

async fn check_pacing(world: &World, standin: &Standin, (direct, first): (&Phone, u64), (peer, second): (&Phone, u64)) {
    write_reply(world, 360).await;
    tokio::time::sleep(Duration::from_millis(800)).await;

    // When each piece with words of the reply reached the edge, by the call it is of.
    let words = |call: u64, seq: u64, phone: &Phone| -> Vec<Instant> {
        let parts = standin.parts.lock();
        let own = parts.iter().filter(|(of, ..)| *of == call).enumerate();
        own.filter(|(at, (.., piece))| phone.piece(seq, *at as u64 + 1, piece).to_string().contains("\"text:a\"")).map(|(_, (_, when, _))| *when).collect()
    };
    let (fast_words, slow_words) = (words(1, first, direct), words(2, second, peer));
    let gaps = |times: &[Instant]| -> Vec<u128> { times.windows(2).map(|two| two[1].duration_since(two[0]).as_millis()).collect() };
    assert!(slow_words.len() >= 2 && fast_words.len() >= 2 * slow_words.len(), "{} fast, {} slow", fast_words.len(), slow_words.len());
    // A full way is given 600 ms between two pieces, a good one 125 ms.
    assert!(gaps(&slow_words).iter().all(|gap| *gap >= 500), "{:?}", gaps(&slow_words));
    assert!(gaps(&fast_words).iter().any(|gap| *gap < 400), "{:?}", gaps(&fast_words));
}

/// The request of a wait for news, by a device that holds what it was sent before.
async fn request_wait(world: &World, phone: &Phone) -> Value {
    let mut request = request_follow("a");
    let first = phone.call(world, Via::Direct, "link.sync", request.clone()).await;
    request[0]["have"] = first["r"]["v"].clone();
    request[0]["wait"] = json!(25_000);
    request
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_others_are_told_of_a_device_that_comes_and_not_of_each_session_it_opens() {
    let world = world(&["c"]);
    let told = Arc::new(AtomicUsize::new(0));
    let hear = told.clone();
    world.link.on_change(Arc::new(move || _ = hear.fetch_add(1, Ordering::SeqCst)));
    let (one, two) = (world.add_device(1), world.add_device(2));
    let before = told.load(Ordering::SeqCst);
    let told = || told.load(Ordering::SeqCst) - before;
    world.open_session(&one, Via::Direct).await;
    assert_eq!(told(), 1);
    world.open_session(&one, Via::Direct).await;
    assert_eq!(told(), 1, "it was here already");
    world.open_session(&two, Via::Direct).await;
    assert_eq!(told(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_that_is_taken_away_is_gone_from_every_way_at_once() {
    let world = world(&["a"]);
    let (gone, stays) = (world.add_device(0), world.add_device(1));
    let connection = connect(&world, 1, Options::default(), 4101);
    let direct = world.open_session(&gone, Via::Direct).await;
    let peer = world.open_session(&gone, Via::Peer).await;
    let relay = world.open_session(&gone, Via::Relay).await;
    let waits = world.open_session(&gone, Via::Direct).await;
    let other = world.open_session(&stays, Via::Direct).await;

    let asked = request_wait(&world, &waits).await;
    let wait = serve(&connection.edge, &waits, 1, waits.next(), "link.sync", asked, false, 0.0, edge::Via::Http);
    let over_http = serve(&connection.edge, &direct, 2, direct.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Http);
    let over_peer = serve(&connection.edge, &peer, 3, peer.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Peer);
    let pipe = Pipe::new();
    let (gate, asked) = (world.gate.clone(), follow_of(&relay, relay.next(), &pipe, Via::Relay));
    let over_relay = tokio::spawn(async move { gate.serve(asked).await });
    let other_seq = other.next();
    let kept = serve(&connection.edge, &other, 4, other_seq, "link.follow", request_follow("a"), true, 0.0, edge::Via::Http);
    until("all of them wait", || world.sync.waiting() == 5 && pieces_of(&connection.standin, 4) == 1).await;
    assert_eq!(world.sync.sessions(), 5);

    assert!(world.link.remove_device(&gone.id).unwrap());
    let ended = async {
        for call in [wait, over_http, over_peer] {
            assert_eq!(call.await.unwrap().unwrap().0.status, 200);
        }
        assert_eq!(over_relay.await.unwrap().status, 200);
    };
    tokio::time::timeout(Duration::from_secs(5), ended).await.expect("every call of the device ended");
    assert_eq!((world.sync.waiting(), world.sync.sessions(), world.gate.edge.follows()), (1, 1, 1));
    assert!([&direct, &peer, &relay, &waits].iter().all(|phone| world.gate.known(&phone.session).is_none()));
    let live: Vec<String> = world.link.edge().status().live.keys().cloned().collect();
    assert_eq!(live, [stays.id.as_str()]);
    // The edge is told of each, so that the direct connections of those sessions go with them.
    let all: HashSet<String> = [&direct, &peer, &relay, &waits].iter().map(|phone| phone.session.clone()).collect();
    until("the edge is told", || all.iter().all(|session| connection.standin.over.lock().contains(session))).await;
    assert!(!connection.standin.over.lock().contains(&other.session));

    // Nothing more is taken on any of them, however it comes.
    for (call, (phone, via)) in [(&direct, edge::Via::Http), (&peer, edge::Via::Peer)].into_iter().enumerate() {
        let (answer, _) =
            serve(&connection.edge, phone, 10 + call as u64, phone.next(), "link.sync", request_follow("a"), false, 0.0, via).await.unwrap().unwrap();
        assert_eq!(answer.status, 401);
    }
    let served =
        world.gate.serve(incoming("rpc", &relay.session, relay.sealed(relay.next(), "link.sync", request_follow("a")), "relay", Via::Relay, None)).await;
    assert_eq!(served.status, 401);

    // The other device goes on.
    world.rename("a", "Still here");
    until("it is told", || {
        let parts = connection.standin.parts.lock();
        let mut own = parts.iter().filter(|(call, ..)| *call == 4).enumerate();
        own.any(|(at, (.., piece))| other.piece(other_seq, at as u64 + 1, piece).to_string().contains("Still here"))
    })
    .await;
    assert!(!kept.is_finished());
    kept.abort();
}

/// Two hundred devices that come, ask for what is new and are never heard of again. In the test's
/// own time, so that the minutes that a follow lives go by at once.
#[tokio::test(start_paused = true)]
async fn nothing_is_left_of_two_hundred_devices_that_vanish() {
    let world = world(&["a"]);
    let connection = connect(&world, 1, Options::default(), 4101);
    let (mut phones, mut calls, mut pipes) = (Vec::new(), Vec::new(), Vec::new());
    for at in 0..200 {
        let device = world.add_device(at);
        let phone = world.open_session(&device, Via::Direct).await;
        let call = at as u64 + 1;
        match at % 4 {
            // A follow over the network, and one over the relay. Both will say that they left.
            0 | 1 => calls.push((at, serve(&connection.edge, &phone, call, phone.next(), "link.follow", request_follow("a"), true, 0.0, edge::Via::Http))),
            2 => {
                let asked = request_wait(&world, &phone).await;
                calls.push((at, serve(&connection.edge, &phone, call, phone.next(), "link.sync", asked, false, 0.0, edge::Via::Http)));
            }
            _ => {
                let pipe = Pipe::new();
                let (gate, asked) = (world.gate.clone(), follow_of(&phone, phone.next(), &pipe, Via::Relay));
                tokio::spawn(async move { gate.serve(asked).await });
                pipes.push(pipe);
            }
        }
        phones.push(phone);
    }
    until("what is let in waits", || world.sync.waiting() > 0 && calls.iter().filter(|(_, call)| call.is_finished()).count() > 0).await;
    // A gate keeps only so many sessions: the older ones are over, and their calls with them.
    assert!(world.sync.sessions() <= 48, "{}", world.sync.sessions());
    assert!(world.sync.waiting() <= 48, "{}", world.sync.waiting());
    assert!(world.gate.edge.follows() <= 48, "{}", world.gate.edge.follows());
    let before = world.sync.waiting();

    // Half of them are seen to leave: the connection of one in four is closed, and the relay way of one in four.
    for (at, call) in &calls {
        if at % 4 == 0 {
            call.abort();
        }
    }
    pipes.iter().for_each(|pipe| pipe.gone.cancel());
    until("the ones that left are let go of", || world.sync.waiting() < before).await;
    // The others say nothing at all. Their time passes.
    tokio::time::sleep(Duration::from_secs(5 * 60)).await;
    assert_eq!((world.sync.waiting(), world.gate.edge.follows()), (0, 0));
    for (_, call) in calls {
        assert!(call.is_finished());
    }

    // The sessions go when another is opened after they were idle for long.
    for phone in &phones {
        if let Some(session) = world.gate.known(&phone.session) {
            session.used.store(1, Ordering::Relaxed);
        }
    }
    let device = world.add_device(200);
    let last = world.open_session(&device, Via::Direct).await;
    assert_eq!((world.sync.sessions(), world.link.edge().status().live.len()), (1, 1));
    until("the edge is told of every session that is over", || {
        let over = connection.standin.over.lock();
        phones.iter().all(|phone| over.contains(&phone.session))
    })
    .await;
    assert!(!connection.standin.over.lock().contains(&last.session));
}

struct Knocked(Arc<AtomicUsize>);

impl bk_gate::GuestHost for Knocked {
    fn address(&self, _address: Value) {}

    fn enter(&self, _asked: Value) -> bk_core::BoxFuture<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::ready(json!({"refused": "gone"})))
    }

    fn call(&self, _who: Value, _op: String, _args: Value) -> bk_core::BoxFuture<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::ready(json!({"refused": "gone"})))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guests_request_is_answered_through_the_relay_alone() {
    let world = world(&[]);
    let knocks = Arc::new(AtomicUsize::new(0));
    world.gate.set_guests(Arc::new(Knocked(knocks)));
    let body = || serde_json::to_vec(&json!({"guest": 1, "box": "x"})).unwrap();
    let asked = |via| tokio::time::timeout(Duration::from_secs(5), world.gate.serve(incoming("profile", "", body(), "from", via, None)));
    for via in [Via::Direct, Via::Peer] {
        assert_eq!(asked(via).await.expect("answered").status, 404);
    }
    assert_eq!(asked(Via::Relay).await.expect("answered").status, 200);
}
