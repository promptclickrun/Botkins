//! The rules of a peer, on a scripted WebRTC stack: who may signal, what a peer is bound to, which
//! servers may be asked, what is dropped, how many peers there may be.

mod common;

use std::{sync::atomic::Ordering, time::Duration};

use bk_peer::{
    ChannelEvent, ConnState, DEFAULT_STUN_URL, FRAME_BYE, FRAME_FOLLOW_PART, FRAME_PING, FRAME_PONG, FRAME_RPC_CANCEL, MAX_PEER_CHUNK, PcEvent, PeerAnswer,
    PeerOptions,
};
use common::*;
use serde_json::{Value, json};

fn code_of(error: &bk_base::Error) -> Option<&str> {
    error.code()
}

#[tokio::test]
async fn nothing_is_signaled_without_an_open_session() {
    let rig = new_rig(options());
    for method in ["link.peer.config", "link.peer.offer", "link.peer.candidate", "link.peer.close"] {
        let error = rig.host.signal("nobody", method, &[offer()]).await.unwrap_err();
        assert_eq!(code_of(&error), Some("STATUS:401"), "{method}");
    }
    assert_eq!(rig.connector.connects(), 0, "no connection was made for a session that is not open");
    // A session that ended is as good as none.
    rig.link.sessions.lock().clear();
    assert!(rig.host.signal("s1", "link.peer.offer", &[offer()]).await.is_err());
    // A gadget or a browser is never given a peer.
    rig.link.open("g1", "gadget", false);
    let error = rig.host.signal("g1", "link.peer.config", &[]).await.unwrap_err();
    assert_eq!(error.message(), "Peer connections aren't available for this device.");
    assert_eq!(rig.connector.connects(), 0);
}

#[tokio::test]
async fn stun_is_asked_only_where_javascript_would_ask() {
    // The default relay: Cloudflare's STUN, and only there.
    let rig_default = new_rig(options());
    *rig_default.link.relay.lock() = Some("https://relay.botkins.app".into());
    let config = rig_default.host.signal("s1", "link.peer.config", &[]).await.unwrap();
    assert_eq!(config["iceServers"], json!([{ "urls": [DEFAULT_STUN_URL] }]));
    assert_eq!(config["maxChunkBytes"], MAX_PEER_CHUNK);
    rig_default.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    assert_eq!(rig_default.connector.lines.lock()[0].config.servers.len(), 1);

    // A relay of the person's own, no relay at all, or the default switched off: no server.
    for (relay, allow) in [(Some("https://relay.example.com"), None), (None, None), (Some("https://relay.botkins.app"), Some(false))] {
        let rig = new_rig(PeerOptions { allow_default_stun: allow, ..options() });
        *rig.link.relay.lock() = relay.map(str::to_owned);
        let config = rig.host.signal("s1", "link.peer.config", &[]).await.unwrap();
        assert_eq!(config["iceServers"], json!([]), "{relay:?}");
        rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
        assert!(rig.connector.lines.lock()[0].config.servers.is_empty(), "{relay:?}");
    }

    // Peer off: refused, and nothing is made.
    let off = new_rig(PeerOptions { enabled: Some(false), ..options() });
    *off.link.relay.lock() = Some("https://relay.botkins.app".into());
    let config = off.host.signal("s1", "link.peer.config", &[]).await.unwrap();
    assert_eq!(config["enabled"], false);
    let error = off.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap_err();
    assert_eq!(error.message(), "Peer connections are disabled on this computer.");
    assert_eq!(off.connector.connects(), 0);
    assert!(!off.host.available());

    // Servers the person set: those and no others, and a credential never leaves the computer.
    let own = new_rig(PeerOptions {
        ice_servers: Some(json!([{ "urls": ["stun:stun.example.org:3478"] }, { "urls": "turn:turn.example.org", "username": "me", "credential": "secret" }])),
        ..options()
    });
    *own.link.relay.lock() = Some("https://relay.botkins.app".into());
    let config = own.host.signal("s1", "link.peer.config", &[]).await.unwrap();
    assert_eq!(config["iceServers"], json!([{ "urls": ["stun:stun.example.org:3478"] }]));
    own.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    let used = own.connector.lines.lock()[0].config.servers.clone();
    assert_eq!(used.len(), 2);
    assert_eq!(used[1].credential.as_deref(), Some("secret"));
    assert!(!used.iter().any(|server| server.urls.iter().any(|url| url == DEFAULT_STUN_URL)));

    // A wrong setting fails at the start.
    let bad = PeerOptions { ice_servers: Some(json!([{ "urls": "http://nope" }])), ..options() };
    let error = bk_peer::PeerHost::new(bad, FakeLink::new(), std::sync::Arc::new(FakeConnector::default())).err().unwrap();
    assert_eq!(error.message(), "ICE server URLs must use stun:, stuns:, turn:, or turns:.");
}

#[tokio::test]
async fn an_offer_gets_an_answer_with_candidates() {
    let rig = new_rig(options());
    let answer = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    assert_eq!(answer["answer"], json!({ "type": "answer", "sdp": "v=0\r\ns=answer with candidates\r\n" }));
    assert_eq!(answer["candidates"], json!([{ "candidate": "candidate:1 1 udp 1 127.0.0.1 9 typ host", "sdpMid": "0", "sdpMLineIndex": 0 }]));
    assert_eq!(answer["done"], true);
    assert_eq!(rig.host.active_count(), 1);
    assert_eq!(rig.host.status(), json!({ "enabled": true, "active": 0 }), "not open yet");
    // The phone's candidates reach the connection, and later ones are handed back.
    let peer_id = answer["peerId"].as_str().unwrap();
    let more = rig.host.signal("s1", "link.peer.candidate", &[json!({ "peerId": peer_id, "candidates": [{ "candidate": "c1" }] })]).await.unwrap();
    assert_eq!(more, json!({ "candidates": [], "done": true }));
    assert_eq!(rig.connector.lines.lock()[0].candidates.lock().len(), 1);
    // A bad request is refused in JavaScript's words.
    let error = rig.host.signal("s1", "link.peer.offer", &[json!({ "type": "offer", "sdp": "x" })]).await.unwrap_err();
    assert_eq!(error.message(), "Invalid peer offer.");
    let error = rig.host.signal("s1", "link.peer.candidate", &[json!({})]).await.unwrap_err();
    assert_eq!(error.message(), "Invalid peer candidate request.");
    let error = rig.host.signal("s1", "link.peer.close", &[Value::Null]).await.unwrap_err();
    assert_eq!(error.message(), "Invalid peer close request.");
    // A connection that can't be made says so without its reason.
    rig.connector.fail.store(true, Ordering::SeqCst);
    let error = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap_err();
    assert_eq!(error.message(), "Peer connection setup failed.");
}

#[tokio::test]
async fn a_peer_serves_only_the_session_that_negotiated_it() {
    let rig = new_rig(options());
    rig.link.open("s2", "d2", true);
    let mut phone = rig.connect("s1").await;

    // A call that names another session is answered 401 and never served.
    phone.call(1, "s2", false, b"sealed-for-someone-else");
    let frames = phone.until("the 401", |frames| frames.len() == 1).await;
    let (id, status, body) = answer_of(&frames[0]);
    assert_eq!((id, status), (1, 401));
    assert_eq!(body, br#"{"error":"session"}"#);
    assert!(rig.link.served.lock().is_empty());

    // Its own session is served, as that session and its device, never as the local network.
    phone.call(2, "s1", false, b"sealed");
    let frames = phone.until("the answer", |frames| frames.len() == 2).await;
    assert_eq!(answer_of(&frames[1]), (2, 200, b"sealed".to_vec()));
    assert_eq!(*rig.link.served.lock(), vec![("s1".to_owned(), "d1".to_owned(), format!("peer:{}", phone.peer_id), false)]);
}

#[tokio::test]
async fn another_session_cannot_reach_a_peer() {
    let rig = new_rig(options());
    rig.link.open("s2", "d2", true);
    let phone = rig.connect("s1").await;
    let id = phone.peer_id.clone();
    let candidate = json!({ "peerId": id, "candidates": [{ "candidate": "x" }] });
    let error = rig.host.signal("s2", "link.peer.candidate", &[candidate]).await.unwrap_err();
    assert_eq!(error.message(), "That peer connection is no longer active.");
    let error = rig.host.signal("s2", "link.peer.close", &[json!({ "peerId": id })]).await.unwrap_err();
    assert_eq!(error.message(), "That peer connection doesn't belong to this session.");
    // A peer that is not there is "not closed", without telling whether another session has it.
    let none = rig.host.signal("s2", "link.peer.close", &[json!({ "peerId": "unknown" })]).await.unwrap();
    assert_eq!(none, json!({ "closed": false }));
    assert_eq!(rig.host.active_count(), 1);
    // The owner closes it, and the phone is told.
    let closed = rig.host.signal("s1", "link.peer.close", &[json!({ "peerId": id })]).await.unwrap();
    assert_eq!(closed, json!({ "closed": true }));
    assert_eq!(rig.host.active_count(), 0);
    assert!(phone.line.closed.load(Ordering::SeqCst));
    assert!(phone.channel.frames().last().is_some_and(|frame| frame == &[FRAME_BYE]));
}

#[tokio::test]
async fn framing_that_breaks_the_rules_drops_the_peer() {
    let first = |id: u32, total: u32, body: usize| {
        let mut chunk = vec![1u8];
        chunk.extend_from_slice(&id.to_be_bytes());
        chunk.extend_from_slice(&total.to_be_bytes());
        chunk.push(0);
        chunk.extend(vec![7u8; body]);
        chunk
    };
    let middle = |id: u32, total: u32, body: usize| {
        let mut chunk = first(id, total, body);
        chunk[0] = 0;
        chunk
    };
    let cases: Vec<(&str, Vec<ChannelEvent>)> = vec![
        ("a first chunk repeated", vec![ChannelEvent::Message(first(1, 100, 10)), ChannelEvent::Message(first(1, 100, 10))]),
        ("a chunk that runs past the length", vec![ChannelEvent::Message(first(1, 20, 10)), ChannelEvent::Message(middle(1, 20, 15))]),
        ("a chunk of no frame", vec![ChannelEvent::Message(middle(5, 20, 5))]),
        ("a length past the limit", vec![ChannelEvent::Message(first(1, u32::MAX, 10))]),
        ("a chunk over 16 KiB", vec![ChannelEvent::Message(first(1, 100_000, MAX_PEER_CHUNK + 1))]),
        ("a short header", vec![ChannelEvent::Message(vec![3, 0, 0])]),
        ("a text message", vec![ChannelEvent::Text]),
        ("an unknown frame", vec![ChannelEvent::Message(vec![3, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0xee])]),
        ("a call too short to read", vec![ChannelEvent::Message(vec![3, 0, 0, 0, 1, 0, 0, 0, 3, 0, 1, 0, 0])]),
        ("a call that names more session than it holds", vec![ChannelEvent::Message(vec![3, 0, 0, 0, 1, 0, 0, 0, 8, 0, 1, 0, 0, 0, 1, 0, 9, b'x'])]),
    ];
    for (what, events) in cases {
        let rig = new_rig(options());
        let phone = rig.connect("s1").await;
        for event in events {
            phone.messages.send(event).unwrap();
        }
        until(what, || rig.host.active_count() == 0).await;
        assert!(phone.line.closed.load(Ordering::SeqCst), "{what}");
        assert!(!phone.channel.is_open(), "{what}");
        assert!(rig.link.served.lock().is_empty(), "{what}");
    }
}

#[tokio::test]
async fn a_frame_that_never_ends_drops_the_peer() {
    let rig = new_rig(options());
    let phone = rig.connect("s1").await;
    let mut chunk = vec![1u8, 0, 0, 0, 1, 0, 0, 0, 100, 0];
    chunk.extend(vec![1u8; 10]);
    phone.messages.send(ChannelEvent::Message(chunk)).unwrap();
    assert_eq!(rig.host.active_count(), 1, "the peer waits for the rest");
    until("the peer is dropped for the unfinished frame", || rig.host.active_count() == 0).await;
}

#[tokio::test]
async fn a_quiet_peer_has_no_assembly_timer_and_a_busy_one_is_kept() {
    let rig = new_rig(options());
    let mut phone = rig.connect("s1").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(rig.host.active_count(), 1, "a peer that sends nothing is not dropped for it");
    // A frame in several chunks that keeps arriving is whole in the end, however long it takes.
    let body = vec![9u8; 3 * MAX_PEER_CHUNK];
    phone.call(1, "s1", false, &body);
    phone.until("the answer", |frames| frames.len() == 1).await;
}

#[tokio::test]
async fn a_peer_that_never_opens_or_loses_its_connection_is_closed() {
    let slow = new_rig(PeerOptions { timings: bk_peer::Timings { handshake: Duration::from_millis(150), ..fast() }, ..options() });
    slow.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    assert_eq!(slow.host.active_count(), 1);
    until("the handshake times out", || slow.host.active_count() == 0).await;

    let rig = new_rig(options());
    let phone = rig.connect("s1").await;
    // A short break is waited out; a long one ends the peer.
    phone.line.events.send(PcEvent::State(ConnState::Disconnected)).unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    phone.line.events.send(PcEvent::State(ConnState::Connected)).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rig.host.active_count(), 1);
    phone.line.events.send(PcEvent::State(ConnState::Disconnected)).unwrap();
    until("the grace runs out", || rig.host.active_count() == 0).await;

    let rig = new_rig(options());
    let phone = rig.connect("s1").await;
    phone.line.events.send(PcEvent::State(ConnState::Failed)).unwrap();
    until("a failed connection", || rig.host.active_count() == 0).await;
}

#[tokio::test]
async fn only_the_one_channel_of_the_protocol_is_kept() {
    let rig = new_rig(options());
    let answer = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    let line = rig.connector.lines.lock()[0].clone();
    let stray = FakeChannel::new();
    let (_tx, events) = tokio::sync::mpsc::unbounded_channel();
    line.events.send(PcEvent::Channel(bk_peer::IncomingChannel { label: "other".into(), io: std::sync::Arc::new(stray.clone()), events })).unwrap();
    until("the stray channel is closed", || !stray.is_open()).await;
    assert_eq!(rig.host.active_count(), 1);
    let _ = answer;
}

#[tokio::test]
async fn peers_are_limited_per_session_per_device_and_per_host() {
    // Two for a session: the third replaces the oldest.
    let rig = new_rig(options());
    let first = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    let second = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    let third = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.unwrap();
    until("the oldest is closed", || rig.host.peer(first["peerId"].as_str().unwrap()).is_none()).await;
    assert!(rig.host.peer(second["peerId"].as_str().unwrap()).is_some());
    assert!(rig.host.peer(third["peerId"].as_str().unwrap()).is_some());

    // Four for a device, over any sessions.
    let rig = new_rig(options());
    for session in ["a", "b", "c", "e"] {
        rig.link.open(session, "device", true);
        rig.host.signal(session, "link.peer.offer", &[offer()]).await.unwrap();
    }
    assert_eq!(rig.host.active_count(), 4);
    rig.link.open("f", "device", true);
    rig.host.signal("f", "link.peer.offer", &[offer()]).await.unwrap();
    until("one of the device's peers made room", || rig.host.active_count() == 4).await;

    // And a cap for the whole host.
    let rig = new_rig(PeerOptions { max_peers: 3, ..options() });
    for n in 0..4 {
        rig.link.open(&format!("s{n}"), &format!("d{n}"), true);
        rig.host.signal(&format!("s{n}"), "link.peer.offer", &[offer()]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    until("the host cap", || rig.host.active_count() == 3).await;
}

#[tokio::test]
async fn a_session_that_ends_or_a_device_that_is_removed_takes_its_peers_along() {
    let rig = new_rig(options());
    rig.link.open("s2", "d2", true);
    let one = rig.connect("s1").await;
    let two = rig.connect("s2").await;
    rig.host.close_session("s1");
    until("the session's peer closes", || rig.host.active_count() == 1).await;
    assert!(one.channel.frames().last().is_some_and(|frame| frame == &[FRAME_BYE]));
    assert!(two.channel.is_open());
    rig.host.close_device("d2");
    until("the device's peer closes", || rig.host.active_count() == 0).await;
    let three = rig.connect("s1").await;
    rig.host.close_all().await;
    assert_eq!(rig.host.active_count(), 0);
    assert!(!three.channel.is_open());
}

#[tokio::test]
async fn calls_are_limited_cancelled_and_answered_in_their_own_words() {
    let rig = new_rig(options());
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    rig.link.script(move |call| {
        let started = started_tx.clone();
        Box::pin(async move {
            let _ = started.send(call.gone.clone());
            if call.body == b"hang" {
                call.gone.cancelled().await;
                return PeerAnswer { status: 200, body: b"cancelled".to_vec() };
            }
            if call.body == b"huge" {
                return PeerAnswer { status: 200, body: vec![0; 8 * 1024 * 1024 + 64 * 1024] };
            }
            PeerAnswer { status: 202, body: b"done".to_vec() }
        })
    });
    let mut phone = rig.connect("s1").await;
    for id in 1..=16 {
        phone.call(id, "s1", false, b"hang");
    }
    let mut tokens = Vec::new();
    for _ in 0..16 {
        tokens.push(started_rx.recv().await.unwrap());
    }
    phone.call(17, "s1", false, b"one more");
    let frames = phone.until("the busy answer", |frames| frames.len() == 1).await;
    assert_eq!(answer_of(&frames[0]), (17, 429, br#"{"error":"busy"}"#.to_vec()));
    // The same id twice is one call. A cancel reaches the call that is running.
    phone.call(1, "s1", false, b"hang");
    let mut cancel = vec![FRAME_RPC_CANCEL];
    cancel.extend_from_slice(&1u32.to_be_bytes());
    phone.send(&cancel);
    until("the call is told", || tokens[0].is_cancelled()).await;
    assert!(!tokens[1].is_cancelled());
    // The answer of a cancelled call is not sent.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(phone.channel.frames().len(), 1);
    // An answer that is too large for the channel is told so.
    phone.call(18, "s1", false, b"huge");
    let frames = phone.until("too large", |frames| frames.iter().any(|frame| frame[0] == 2 && frame[4] == 18)).await;
    let (_, status, body) = answer_of(frames.iter().find(|frame| frame[4] == 18).unwrap());
    assert_eq!((status, body), (413, br#"{"error":"too_large"}"#.to_vec()));
    // A ping is answered with its own id.
    let mut ping = vec![FRAME_PING];
    ping.extend_from_slice(&77u32.to_be_bytes());
    phone.send(&ping);
    let frames = phone.until("a pong", |frames| frames.iter().any(|frame| frame[0] == FRAME_PONG)).await;
    assert!(frames.contains(&vec![FRAME_PONG, 0, 0, 0, 77]));
    // A bye ends the peer; the calls still running are told.
    phone.send(&[FRAME_BYE]);
    until("the bye", || rig.host.active_count() == 0).await;
    assert!(tokens[1].is_cancelled());
}

#[tokio::test]
async fn a_follow_pushes_its_pieces_in_order_and_stops_when_the_peer_goes() {
    let rig = new_rig(options());
    let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel();
    rig.link.script(move |mut call| {
        let push_tx = push_tx.clone();
        Box::pin(async move {
            let push = call.push.take().expect("the call asked for pieces");
            for part in [b"one".as_slice(), b"two", b"three"] {
                assert!(push.ready());
                push.send(part);
            }
            let _ = push_tx.send(push);
            PeerAnswer { status: 200, body: b"end".to_vec() }
        })
    });
    let mut phone = rig.connect("s1").await;
    phone.call(5, "s1", true, b"follow");
    let frames = phone.until("the follow", |frames| frames.len() == 4).await;
    let kinds: Vec<(u8, Vec<u8>)> = frames.iter().map(|frame| (frame[0], frame[5..].to_vec())).collect();
    assert_eq!(kinds[0], (FRAME_FOLLOW_PART, b"one".to_vec()));
    assert_eq!(kinds[1], (FRAME_FOLLOW_PART, b"two".to_vec()));
    assert_eq!(kinds[2], (FRAME_FOLLOW_PART, b"three".to_vec()));
    assert_eq!(answer_of(&frames[3]), (5, 200, b"end".to_vec()));
    let push = push_rx.recv().await.unwrap();
    // A peer with a lot waiting is not ready for more.
    phone.channel.state.buffered.store(10 * 1024 * 1024, Ordering::SeqCst);
    assert!(!push.ready());
    phone.channel.state.buffered.store(0, Ordering::SeqCst);
    assert!(push.ready());
    rig.host.close_all().await;
    assert!(push.closed().is_cancelled());
    assert!(!push.ready());
    let before = phone.channel.state.sent.lock().len();
    push.send(b"late");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(phone.channel.state.sent.lock().len(), before, "nothing is written after the peer closed");
}

#[tokio::test]
async fn a_small_answer_passes_a_large_transfer_but_pieces_keep_their_order() {
    let rig = new_rig(options());
    rig.link.script(|call| {
        Box::pin(async move {
            if call.body == b"big" {
                PeerAnswer { status: 200, body: vec![5; 20 * MAX_PEER_CHUNK] }
            } else {
                PeerAnswer { status: 200, body: b"small".to_vec() }
            }
        })
    });
    let mut phone = rig.connect("s1").await;
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    *phone.channel.state.gate.lock() = Some(gate.clone());
    phone.call(1, "s1", false, b"big");
    // The transfer begins: three of its twenty chunks go out.
    gate.add_permits(3);
    until("the transfer has begun", || phone.channel.state.sent.lock().len() == 3).await;
    phone.call(2, "s1", false, b"small");
    tokio::time::sleep(Duration::from_millis(50)).await;
    // The fourth chunk of the transfer was already taken and waits for the channel; the small answer is the next message.
    gate.add_permits(2);
    until("the small answer got through", || phone.channel.state.sent.lock().len() == 5).await;
    let chunks = phone.channel.state.sent.lock().clone();
    assert_eq!(chunks[4][0], 3, "the fifth message is a whole frame (first and last): the small answer");
    gate.add_permits(100);
    let frames = phone.until("the transfer ends", |frames| frames.len() == 2).await;
    assert_eq!(answer_of(&frames[0]).0, 2);
    assert_eq!(answer_of(&frames[1]).0, 1);
}
