//! What goes wrong in one process must not take the connection with it: a handler that panics, a
//! side that is slow, a side that asks for too much.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_ipc::{Answer, BoxFuture, Handler, Incoming, Mute, Options, Peer, RpcError, reply};
use bytes::Bytes;
use serde_json::{Value, json, value::RawValue};
use tokio::sync::{Semaphore, mpsc};
use tokio_util::sync::CancellationToken;

fn connect<A: Handler, B: Handler>(a: A, b: B, options: Options) -> (Peer, Peer) {
    let (left, right) = tokio::io::duplex(64 * 1024);
    let ((lr, lw), (rr, rw)) = (tokio::io::split(left), tokio::io::split(right));
    (Peer::connect(lr, lw, a, options), Peer::connect(rr, rw, b, options))
}

async fn within<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), future).await.unwrap_or_else(|_| panic!("{what}: not in time"))
}

/// Panics on the call named "boom", answers every other with its own name.
struct Brittle {
    events: mpsc::UnboundedSender<String>,
}

impl Handler for Brittle {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        Box::pin(async move {
            match call.method.as_str() {
                "boom" => panic!("a feature broke"),
                "boom-later" => {
                    tokio::task::yield_now().await;
                    panic!("a feature broke after it waited");
                }
                name => reply(&name),
            }
        })
    }

    fn answer(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
        if call.method == "boom-with-bytes" {
            return Box::pin(async { panic!("a feature broke where bytes go") });
        }
        let answer = self.request(call, cancel);
        Box::pin(async move { answer.await.map(Answer::from) })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let events = self.events.clone();
        Box::pin(async move {
            if event.method == "boom" {
                panic!("an event broke");
            }
            let _ = events.send(event.method);
        })
    }
}

#[tokio::test]
async fn a_handler_that_panics_is_answered_with_fault_and_the_connection_goes_on() {
    let (events, _unread) = mpsc::unbounded_channel();
    let (client, server) = connect(Mute, Brittle { events }, Options::default());
    for method in ["boom", "boom-later", "boom-with-bytes"] {
        let error = within(method, client.request::<_, Value>(method, &json!({}))).await.unwrap_err();
        assert_eq!(error.code.as_deref(), Some("FAULT"), "{method}: {error:?}");
        assert_eq!(error.message, "The request could not be worked on.");
        // The connection is the same, and the next call is answered by name.
        assert!(!client.is_closed() && !server.is_closed());
        assert_eq!(within("next", client.request::<_, String>("next", &json!({}))).await.unwrap(), "next");
    }
}

#[tokio::test]
async fn calls_that_panic_beside_calls_that_succeed_each_get_their_own_answer() {
    let (events, _unread) = mpsc::unbounded_channel();
    let (client, _server) = connect(Mute, Brittle { events }, Options::default());
    let asks = (0..60).map(|at| {
        let client = client.clone();
        async move {
            let boom = at % 3 == 0;
            let method = if boom { "boom".to_owned() } else { format!("fine{at}") };
            let answer = client.request::<_, String>(&method, &json!({})).await;
            (boom, method, answer)
        }
    });
    for (boom, method, answer) in within("all answered", futures_all(asks)).await {
        match (boom, answer) {
            (true, Err(error)) => assert_eq!(error.code.as_deref(), Some("FAULT")),
            (false, Ok(name)) => assert_eq!(name, method),
            (boom, other) => panic!("{method} (boom: {boom}): {other:?}"),
        }
    }
}

/// `join_all` without another crate.
async fn futures_all<T>(futures: impl Iterator<Item = impl Future<Output = T> + Send + 'static>) -> Vec<T>
where
    T: Send + 'static,
{
    let tasks: Vec<_> = futures.map(tokio::spawn).collect();
    let mut all = Vec::new();
    for task in tasks {
        all.push(task.await.unwrap());
    }
    all
}

/// An event handler that panics is the one thing the connection has no answer to give for. What is
/// asked after it must still be answered, and the events after it still be handled.
#[tokio::test]
async fn an_event_handler_that_panics_does_not_stop_what_follows_it() {
    let (events, mut handled) = mpsc::unbounded_channel();
    let (client, server) = connect(Mute, Brittle { events }, Options::default());
    client.event("before", &json!({})).await.unwrap();
    client.event("boom", &json!({})).await.unwrap();
    client.event("after", &json!({})).await.unwrap();
    assert_eq!(within("the event before", handled.recv()).await.as_deref(), Some("before"));
    assert_eq!(within("the event after", handled.recv()).await.as_deref(), Some("after"), "the events after a fault are still handled");
    assert_eq!(within("a request", client.request::<_, String>("next", &json!({}))).await.unwrap(), "next");
    assert!(!client.is_closed() && !server.is_closed());
}

/// Answers each call when it is let to, and counts what runs at once.
struct Gated {
    gate: Arc<Semaphore>,
}

impl Handler for Gated {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let gate = self.gate.clone();
        Box::pin(async move {
            tokio::select! {
                permit = gate.acquire() => permit.expect("open").forget(),
                () = cancel.cancelled() => return Err(RpcError::cancelled()),
            }
            reply(&call.method)
        })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn a_side_that_asks_for_too_much_is_told_it_is_busy_and_the_ones_that_run_are_not_hurt() {
    let gate = Arc::new(Semaphore::new(0));
    let options = Options { max_inbound: 3, ..Options::default() };
    let (client, _server) = connect(Mute, Gated { gate: gate.clone() }, options);
    let running: Vec<_> = (0..3)
        .map(|at| {
            let client = client.clone();
            tokio::spawn(async move { client.request::<_, String>(&format!("call{at}"), &json!({})).await })
        })
        .collect();
    // They all run: the fourth is one too many.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let busy = within("the fourth", client.request::<_, String>("one-too-many", &json!({}))).await.unwrap_err();
    assert_eq!(busy.code.as_deref(), Some("BUSY"));
    gate.add_permits(3);
    let mut names = Vec::new();
    for call in running {
        names.push(within("a running call", call).await.unwrap().unwrap());
    }
    names.sort();
    assert_eq!(names, ["call0", "call1", "call2"]);
    // Room again.
    gate.add_permits(1);
    assert_eq!(within("after", client.request::<_, String>("room-again", &json!({}))).await.unwrap(), "room-again");
}

/// Counts what comes, and is slow about it until it is let go.
struct Slow {
    seen: Arc<AtomicU64>,
    let_go: tokio::sync::watch::Receiver<bool>,
}

impl Handler for Slow {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let (mut let_go, seen) = (self.let_go.clone(), self.seen.clone());
        Box::pin(async move {
            let _ = let_go.wait_for(|go| *go).await;
            let (at, bytes): (u64, usize) = call.parse()?;
            assert_eq!(call.bytes.len(), bytes);
            seen.fetch_add(1, Ordering::SeqCst);
            reply(&at)
        })
    }

    fn answer(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Answer, RpcError>> {
        let bytes = call.bytes.clone();
        let answer = self.request(call, cancel);
        // What came goes back, so that a lost byte shows.
        Box::pin(async move { answer.await.map(|value| Answer { value, bytes }) })
    }

    fn event(&self, _event: Incoming) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

/// A process that can't keep up (a full queue of calls, of bytes) holds the one that sends back, and
/// loses no answer: each of the calls comes back with its own bytes, once the slow one goes on.
#[tokio::test]
async fn a_side_that_is_full_slows_the_sender_down_and_no_answer_is_lost() {
    let (let_go, held) = tokio::sync::watch::channel(false);
    let seen = Arc::new(AtomicU64::new(0));
    // A small box and a small room for bytes: both fill at once.
    let options = Options { outbox: 4, event_queue: 4, waiting_bytes: 256 * 1024, max_inbound: 1024, ..Options::default() };
    let (client, _server) = connect(Mute, Slow { seen: seen.clone(), let_go: held }, options);
    let sent = Arc::new(AtomicU64::new(0));
    let size = 100 * 1024;
    let sending: Vec<_> = (0..40u64)
        .map(|at| {
            let (client, sent) = (client.clone(), sent.clone());
            tokio::spawn(async move {
                let bytes = Bytes::from(vec![at as u8; size]);
                sent.fetch_add(1, Ordering::SeqCst);
                let (answer, back): (u64, Bytes) = client.request_bytes("work", &(at, size), bytes).await.unwrap();
                assert_eq!(answer, at);
                assert!(back.len() == size && back.iter().all(|byte| *byte == at as u8), "the bytes of {at} came back whole");
                at
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(seen.load(Ordering::SeqCst), 0, "nothing was answered while the side was held");
    let_go.send(true).unwrap();
    let mut done = Vec::new();
    for call in sending {
        done.push(within("an answer", call).await.unwrap());
    }
    done.sort_unstable();
    assert_eq!(done, (0..40).collect::<Vec<_>>());
    assert_eq!(seen.load(Ordering::SeqCst), 40);
}

/// The connection ends while calls are on their way and others are waiting for their answer: every
/// one of them is told, none hangs, and what is asked later is told too.
#[tokio::test]
async fn when_the_connection_ends_every_waiting_call_is_told() {
    let gate = Arc::new(Semaphore::new(0));
    let (client, server) = connect(Mute, Gated { gate }, Options::default());
    let waiting: Vec<_> = (0..20)
        .map(|at| {
            let client = client.clone();
            tokio::spawn(async move { client.request::<_, String>(&format!("call{at}"), &json!({})).await })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(100)).await;
    server.close();
    for call in waiting {
        let error = within("a waiting call", call).await.unwrap().unwrap_err();
        assert_eq!(error.code.as_deref(), Some("DISCONNECTED"));
    }
    within("closed", client.closed()).await;
    assert_eq!(client.event("late", &json!({})).await.unwrap_err().code.as_deref(), Some("DISCONNECTED"));
}

#[tokio::test]
async fn a_panic_message_is_never_what_the_caller_reads() {
    // What the caller reads is a sentence of ours, not the text of the panic, which may name a path
    // or a value.
    let (events, _unread) = mpsc::unbounded_channel();
    let (client, _server) = connect(Mute, Brittle { events }, Options::default());
    let error = client.request::<_, Value>("boom", &json!({})).await.unwrap_err();
    assert!(!error.message.contains("a feature broke"), "{error:?}");
}
