//! A real data channel between this crate's `PeerHost` and JavaScript's `werift` (the stack the JavaScript host and the
//! phone use), over 127.0.0.1 and with no STUN server: calls, a follow, 6 MiB each way, and the loss of the connection.
//! The phone's side is `werift_client.mjs`, which frames with the real `link/peer.mjs`.

mod common;

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use bk_peer::{PeerAnswer, PeerHost, PeerOptions, rtc::WebRtc};
use common::*;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::mpsc,
};

/// Node 24 or later: the one `BOTKINS_NODE` names, Homebrew's on a Mac, or else the one on the search path.
fn node() -> Option<String> {
    let known = "/opt/homebrew/opt/node@24/bin/node";
    let node = std::env::var("BOTKINS_NODE").unwrap_or_else(|_| if std::path::Path::new(known).exists() { known.to_owned() } else { "node".to_owned() });
    let version = std::process::Command::new(&node).arg("--version").output().ok()?.stdout;
    let major: u32 = String::from_utf8_lossy(&version).strip_prefix('v')?.split('.').next()?.parse().ok()?;
    (major >= 24).then_some(node)
}

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().expect("the repository root")
}

/// The phone: a node process speaking JSON lines.
struct Phone {
    child: Child,
    stdin: ChildStdin,
    lines: mpsc::UnboundedReceiver<Value>,
    backlog: Vec<Value>,
}

impl Phone {
    fn start() -> Option<Self> {
        let Some(node) = node().filter(|_| root().join("desktop/node_modules/werift/lib/index.mjs").exists()) else {
            eprintln!("skipped: Node 24 or desktop/node_modules/werift is not here");
            return None;
        };
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/werift_client.mjs");
        let mut child = Command::new(node)
            .arg(script)
            .env("BOTKINS_ROOT", root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .expect("node starts");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    let _ = tx.send(value);
                }
            }
        });
        Some(Self { child, stdin, lines, backlog: Vec::new() })
    }

    async fn say(&mut self, message: Value) {
        self.stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
    }

    /// The next message that `matches`; others are kept for later.
    async fn wait(&mut self, what: &str, matches: impl Fn(&Value) -> bool) -> Value {
        if let Some(at) = self.backlog.iter().position(&matches) {
            return self.backlog.remove(at);
        }
        let end = tokio::time::Instant::now() + Duration::from_secs(40);
        loop {
            let next =
                tokio::time::timeout_at(end, self.lines.recv()).await.unwrap_or_else(|_| panic!("timed out waiting for {what}; backlog {:?}", self.backlog));
            let message = next.unwrap_or_else(|| panic!("the phone ended while waiting for {what}; backlog {:?}", self.backlog));
            if matches(&message) {
                return message;
            }
            self.backlog.push(message);
        }
    }

    async fn event(&mut self, name: &str) -> Value {
        let name = name.to_owned();
        self.wait(&name.clone(), move |message| message["event"] == name).await
    }

    async fn answer(&mut self, id: u32) -> Value {
        self.wait("an answer", move |message| message["event"] == "answer" && message["id"] == id).await
    }
}

fn sha(bytes: &[u8]) -> String {
    use std::fmt::Write;
    // SHA-256 by the system's own `shasum` would need a process; the phone sends its digest, and this one is computed here with ring-free code.
    let digest = sha256(bytes);
    digest.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// A small SHA-256, for the test only, so the crate needs no hash dependency for it.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in message.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [t1.wrapping_add(t2), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for i in 0..8 {
            h[i] = h[i].wrapping_add(v[i]);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn big() -> Vec<u8> {
    (0..6 * 1024 * 1024usize).map(|i| (i * 31 + 7) as u8).collect()
}

/// A host on loopback with no ICE server, whose link echoes calls, follows on "follow" and sends 6 MiB on "make".
fn host() -> (PeerHost, Arc<FakeLink>) {
    let link = FakeLink::new();
    link.script(|mut call| {
        Box::pin(async move {
            match call.body.as_slice() {
                b"follow" => {
                    let push = call.push.take().expect("a follow");
                    for part in ["one", "two", "three"] {
                        push.send(part.as_bytes());
                    }
                    PeerAnswer { status: 200, body: b"followed".to_vec() }
                }
                b"make" => PeerAnswer { status: 200, body: big() },
                _ => PeerAnswer { status: 200, body: call.body },
            }
        })
    });
    // The other tests' 200 ms for the next piece of a frame are over before a slow computer has sent it: the host then closes the
    // channel, as it should. Here it waits as long as it really does.
    let timings = bk_peer::Timings { gather: Duration::from_secs(2), assembly_idle: bk_peer::Timings::default().assembly_idle, ..fast() };
    let options = PeerOptions { from_env: false, timings, ..PeerOptions::default() };
    let host = PeerHost::new(options, link.clone(), Arc::new(WebRtc::bound_to(vec!["127.0.0.1:0".to_owned()]))).unwrap();
    (host, link)
}

/// Negotiates through the host's own signaling calls, as the sealed calls would.
async fn negotiate(host: &PeerHost, phone: &mut Phone) -> Value {
    let offered = phone.event("offer").await;
    let mut offer = offered["offer"].clone();
    offer["candidates"] = offered["candidates"].clone();
    let answer = host.signal("s1", "link.peer.offer", &[offer]).await.expect("the host accepts the offer");
    let sdp = answer["answer"]["sdp"].as_str().unwrap();
    assert!(sdp.contains("typ host"), "the answer holds a local candidate");
    assert!(!sdp.contains("typ srflx") && !sdp.contains("typ relay"), "no STUN or TURN server was asked: {sdp}");
    phone.say(json!({ "cmd": "answer", "answer": answer["answer"], "candidates": answer["candidates"] })).await;
    answer
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_a_follow_and_six_mebibytes_cross_a_real_data_channel() {
    let Some(mut phone) = Phone::start() else { return };
    let (host, link) = host();
    let answer = negotiate(&host, &mut phone).await;
    phone.event("open").await;
    until("the host sees the channel open", || host.status()["active"] == 1).await;
    assert_eq!(answer["done"], true);

    // A call, as the session and the device that negotiated it.
    phone.say(json!({ "cmd": "call", "id": 1, "session": "s1", "push": false, "body": "73656c6564" })).await;
    let reply = phone.answer(1).await;
    assert_eq!((reply["status"].clone(), reply["length"].clone()), (json!(200), json!(5)));
    assert_eq!(*link.served.lock(), vec![("s1".to_owned(), "d1".to_owned(), format!("peer:{}", answer["peerId"].as_str().unwrap()), false)]);

    // Another session's name is refused at the channel.
    phone.say(json!({ "cmd": "call", "id": 2, "session": "s9", "push": false, "body": "00" })).await;
    assert_eq!(phone.answer(2).await["status"], 401);
    assert_eq!(link.served.lock().len(), 1);

    // A follow: pieces in order, then the answer.
    phone.say(json!({ "cmd": "call", "id": 3, "session": "s1", "push": true, "body": hex("follow") })).await;
    for part in ["one", "two", "three"] {
        let seen = phone.wait("a piece", |message| message["event"] == "part" && message["id"] == 3).await;
        assert_eq!(seen["text"], part);
    }
    assert_eq!(phone.answer(3).await["length"], 8);

    // A ping.
    phone.say(json!({ "cmd": "ping", "id": 41 })).await;
    assert_eq!(phone.event("pong").await["id"], 41);

    // 6 MiB to the host, echoed back whole.
    phone.say(json!({ "cmd": "big", "id": 4, "session": "s1", "bytes": 6 * 1024 * 1024 })).await;
    let sent = phone.event("sent").await;
    let reply = phone.answer(4).await;
    assert_eq!(reply["length"], 6 * 1024 * 1024);
    assert_eq!(reply["sha"], sent["sha"], "the echo is the bytes that were sent");

    // 6 MiB from the host.
    phone.say(json!({ "cmd": "call", "id": 5, "session": "s1", "push": false, "body": hex("make") })).await;
    let reply = phone.answer(5).await;
    assert_eq!(reply["length"], 6 * 1024 * 1024);
    assert_eq!(reply["sha"], sha(&big()));

    // The phone closes: the host's peer is gone.
    phone.say(json!({ "cmd": "close" })).await;
    until("the host drops the closed peer", || host.active_count() == 0).await;
    assert_eq!(host.status()["active"], 0);
    host.close_all().await;
}

fn hex(text: &str) -> String {
    text.bytes().map(|byte| format!("{byte:02x}")).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_host_says_bye_and_a_lost_phone_is_noticed() {
    let Some(mut phone) = Phone::start() else { return };
    let (host, _link) = host();
    negotiate(&host, &mut phone).await;
    phone.event("open").await;
    until("open", || host.status()["active"] == 1).await;
    // The session ends: the phone is told, and the peer is gone.
    host.close_session("s1");
    phone.event("bye").await;
    until("the peer is gone", || host.active_count() == 0).await;

    // A phone that dies without saying anything: the host notices when the connection fails.
    let Some(mut lost) = Phone::start() else { return };
    negotiate(&host, &mut lost).await;
    lost.event("open").await;
    until("open again", || host.status()["active"] == 1).await;
    lost.child.start_kill().unwrap();
    let began = std::time::Instant::now();
    until_long("the lost phone is noticed", || host.active_count() == 0).await;
    eprintln!("a lost phone was noticed after {:?}", began.elapsed());
}

async fn until_long(what: &str, check: impl Fn() -> bool) {
    for _ in 0..1500 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("timed out waiting for {what}");
}
