//! The sockets to the relay. The workspace has them opened, gives what is to be sent, and is told
//! what comes. Each keeps its own heartbeat here, so that a busy workspace never looks dead.

use std::{collections::HashMap, sync::Arc};

use bk_ipc::{Incoming, Peer};
use bk_proto::edge::{Close, Dial, Frame, Heartbeat, Socket, What, said};
use bk_relay::relay::{Dial as _, Event, Incoming as Unread, Message, Out, Reserved, SocketId, Sockets as Real};
use bytes::Bytes;
use parking_lot::Mutex;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

struct Held {
    out: UnboundedSender<Out>,
    unread: Arc<Unread>,
}

pub(crate) struct Sockets {
    held: Mutex<HashMap<u64, Held>>,
    events: UnboundedSender<(SocketId, Event)>,
    written: UnboundedSender<(SocketId, usize)>,
}

/// What the sockets say, on the way to the workspace.
pub(crate) struct Heard {
    events: UnboundedReceiver<(SocketId, Event)>,
    written: UnboundedReceiver<(SocketId, usize)>,
}

impl Sockets {
    pub fn new() -> (Arc<Self>, Heard) {
        let (events, heard) = mpsc::unbounded_channel();
        let (written, done) = mpsc::unbounded_channel();
        (Arc::new(Self { held: Mutex::default(), events, written }), Heard { events: heard, written: done })
    }

    pub fn dial(&self, dial: &Dial) {
        match Real.dial(dial.socket, &dial.url, &dial.protocols, self.events.clone()) {
            Ok(wire) => drop(self.held.lock().insert(dial.socket, Held { out: wire.out, unread: wire.incoming })),
            Err(error) => {
                tracing::warn!("a socket to the relay can't be opened: {error}");
                let _ = self.events.send((dial.socket, Event::Close(1006)));
            }
        }
    }

    pub fn send(&self, frame: Frame, bytes: &Bytes) {
        let message = if frame.text { Message::Text(String::from_utf8_lossy(bytes).into_owned()) } else { Message::Binary(bytes.to_vec()) };
        let (written, socket) = (self.written.clone(), frame.socket);
        let room = Reserved::telling(bytes.len(), move |size| {
            let _ = written.send((socket, size));
        });
        if let Some(held) = self.held.lock().get(&frame.socket) {
            let _ = held.out.send(Out::Send(message, room));
        }
    }

    pub fn beat(&self, beat: Heartbeat) {
        if let Some(held) = self.held.lock().get(&beat.socket) {
            let _ = held.out.send(Out::Heartbeat { interval_ms: beat.interval_ms, timeout_ms: beat.timeout_ms });
        }
    }

    pub fn probe(&self, socket: u64) {
        if let Some(held) = self.held.lock().get(&socket) {
            let _ = held.out.send(Out::Probe);
        }
    }

    pub fn close(&self, close: Close) {
        if let Some(held) = self.held.lock().remove(&close.socket)
            && close.code.is_some()
        {
            let _ = held.out.send(Out::Close(close.code));
        }
    }

    /// Tells the workspace what comes, one after the other. While it doesn't take more, a socket
    /// ends itself once too much is waiting.
    pub async fn tell(self: Arc<Self>, mut heard: Heard, peer: Peer) {
        loop {
            let (socket, what, bytes) = tokio::select! {
                Some((socket, size)) = heard.written.recv() => (socket, What::Sent(size), Bytes::new()),
                event = heard.events.recv() => {
                    let Some((socket, event)) = event else { return };
                    match event {
                        Event::Open => (socket, What::Open, Bytes::new()),
                        Event::Rtt(ms) => (socket, What::Rtt(ms), Bytes::new()),
                        Event::Message(Message::Text(text)) => (socket, What::Text, Bytes::from(text)),
                        Event::Message(Message::Binary(bytes)) => (socket, What::Binary, Bytes::from(bytes)),
                        Event::Close(code) => {
                            self.held.lock().remove(&socket);
                            (socket, What::Closed(code), Bytes::new())
                        }
                    }
                }
            };
            let size = bytes.len();
            let sent = peer.event_bytes(said::SOCKET, &Socket { socket, what }, bytes).await;
            if matches!(what, What::Text | What::Binary)
                && let Some(held) = self.held.lock().get(&socket)
            {
                held.unread.release(size);
            }
            if sent.is_err() {
                return;
            }
        }
    }

    /// Does what an event of the workspace's asks.
    pub fn happened(&self, event: &Incoming) {
        use bk_proto::edge::tell;
        match event.method.as_str() {
            tell::DIAL => drop(event.parse().map(|dial: Dial| self.dial(&dial))),
            tell::SEND => drop(event.parse().map(|frame: Frame| self.send(frame, &event.bytes))),
            tell::HEARTBEAT => drop(event.parse().map(|beat: Heartbeat| self.beat(beat))),
            tell::PROBE => drop(event.parse().map(|probe: Close| self.probe(probe.socket))),
            tell::CLOSE => drop(event.parse().map(|close: Close| self.close(close))),
            _ => {}
        }
    }
}
