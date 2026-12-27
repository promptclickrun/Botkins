//! Two computers of one owner talking to each other (`teamwork-peers.test.mjs`), over a transport
//! that hands the sealed body straight to the other one.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, json};
use bk_core::BoxFuture;
use bk_link::crypto::{KeyPair, b64u};
use bk_teamwork::peers::{Handlers, Home, LinkPeers, Peer, Peers, Profile, Row, Transport, Verify, is_offline, pin_for};
use parking_lot::Mutex;

/// What the profile service says: the rows of the directory, which a test changes.
type Directory = Arc<Mutex<Vec<Row>>>;

struct Account {
    server: String,
    keys: KeyPair,
    owner: Arc<Mutex<String>>,
    rows: Directory,
    offline: Arc<Mutex<bool>>,
    /// How often the directory was read.
    reads: Arc<Mutex<usize>>,
}

impl Profile for Account {
    fn owner(&self) -> Result<String> {
        Ok(self.owner.lock().clone())
    }

    fn token(&self) -> Option<String> {
        Some("session".into())
    }

    fn home(&self, _token: &str) -> BoxFuture<Result<Home>> {
        *self.reads.lock() += 1;
        let (rows, owner, offline) = (self.rows.lock().clone(), self.owner.lock().clone(), *self.offline.lock());
        Box::pin(async move { if offline { Err(Error::new("offline")) } else { Ok(Home { profile_id: owner, hosts: rows }) } })
    }

    fn server_id(&self) -> String {
        self.server.clone()
    }

    fn keys(&self) -> KeyPair {
        self.keys.clone()
    }
}

/// Posts to the other computer's `receive`, keeping what was sent.
struct Wire {
    other: Arc<Mutex<Option<Arc<LinkPeers>>>>,
    sent: Arc<Mutex<Vec<String>>>,
    tamper: Arc<Mutex<bool>>,
}

impl Transport for Wire {
    fn find(&self, _routes: Vec<String>, _remote: &Row) -> BoxFuture<Result<(String, String)>> {
        let boot = self.other.lock().as_ref().map(|other| other.boot().to_owned()).unwrap_or_default();
        Box::pin(async move { Ok(("127.0.0.1:1".to_owned(), boot)) })
    }

    fn post(&self, _host: &str, body: String, _timeout: Duration) -> BoxFuture<Result<(u16, Value)>> {
        self.sent.lock().push(body.clone());
        let (other, tamper) = (self.other.lock().clone(), *self.tamper.lock());
        Box::pin(async move {
            if tamper {
                return Ok((200, json!({"box": "forged-reply"})));
            }
            let message: Value = serde_json::from_str(&body).map_err(|error| Error::new(error.to_string()))?;
            match other {
                Some(other) => Ok(match other.receive(&message).await {
                    Ok(reply) => (200, reply),
                    // The link server answers an unreachable profile service with 503, anything else with 403.
                    Err(error) if is_offline(&error) => (503, Value::Null),
                    Err(_) => (403, Value::Null),
                }),
                None => Ok((503, Value::Null)),
            }
        })
    }
}

/// Answers dispatch, and keeps who asked.
struct Answering {
    peers: Arc<Mutex<Vec<(Peer, Verify)>>>,
}

impl Handlers for Answering {
    fn node(&self, _peer: Peer, _operation: String, _payload: Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("No node here.")) })
    }

    fn channel(&self, _peer: Peer, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        // A turn that has written two interim lines and still works, or none yet.
        Box::pin(async move {
            match (operation.as_str(), payload.text("id")) {
                ("channel.status", Some("quiet")) => Ok(json!({"status": "working"})),
                ("channel.status", _) => Ok(json!({"status": "working", "lines": ["Looking.", "Found it."]})),
                _ => Err(Error::new("No channel here.")),
            }
        })
    }

    fn dispatch(&self, peer: Peer, verify: Verify, operation: String, payload: Value) -> BoxFuture<Result<Value>> {
        self.peers.lock().push((peer, verify));
        Box::pin(async move {
            Ok(if operation == "status" { json!({"status": "working"}) } else { json!({"operation": operation, "message": payload.at("message")}) })
        })
    }
}

struct Side {
    peers: Arc<LinkPeers>,
    row: Row,
    rows: Directory,
    owner: Arc<Mutex<String>>,
    offline: Arc<Mutex<bool>>,
    sent: Arc<Mutex<Vec<String>>>,
    tamper: Arc<Mutex<bool>>,
    asked: Arc<Mutex<Vec<(Peer, Verify)>>>,
    reads: Arc<Mutex<usize>>,
}

fn row(name: &str, keys: &KeyPair) -> Row {
    Row { server_id: format!("server-{name}"), server_key: b64u(&keys.public), name: name.into(), hosts: vec![json!("127.0.0.1:1")], member: false }
}

fn pair() -> (Side, Side) {
    let (ka, kb) = (KeyPair::generate().expect("keys"), KeyPair::generate().expect("keys"));
    let (ra, rb) = (row("Office", &ka), row("Kitchen", &kb));
    let rows: Directory = Arc::new(Mutex::new(vec![ra.clone(), rb.clone()]));
    let side = |own: Row, keys: KeyPair, rows: Directory| {
        let (owner, offline) = (Arc::new(Mutex::new("owner".to_owned())), Arc::new(Mutex::new(false)));
        let (other, sent, tamper) = (Arc::new(Mutex::new(None)), Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(false)));
        let (asked, reads) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(0)));
        let account = Account { server: own.server_id.clone(), keys, owner: owner.clone(), rows: rows.clone(), offline: offline.clone(), reads: reads.clone() };
        let wire = Wire { other: other.clone(), sent: sent.clone(), tamper: tamper.clone() };
        let peers = LinkPeers::new(Arc::new(account), Arc::new(wire), Arc::new(Answering { peers: asked.clone() })).expect("a link");
        (Side { peers, row: own, rows, owner, offline, sent, tamper, asked, reads }, other)
    };
    let ((a, to_b), (b, to_a)) = (side(ra, ka, rows.clone()), side(rb, kb, Arc::new(Mutex::new(rows.lock().clone()))));
    *to_b.lock() = Some(b.peers.clone());
    *to_a.lock() = Some(a.peers.clone());
    (a, b)
}

#[tokio::test]
async fn a_request_reaches_the_other_computer_sealed_and_once() {
    let (a, b) = pair();
    let hosts = a.peers.hosts(false).await.expect("hosts");
    assert_eq!(hosts.iter().map(|host| (host.server_id.as_str(), host.name.as_str())).collect::<Vec<_>>(), [("server-Kitchen", "Kitchen")]);
    let data = json!({"message": "private question", "serverId": "spoof", "name": "spoof"});
    let answered = a.peers.call(&b.row.server_id, "submit", data.clone(), None).await.expect("an answer");
    assert_eq!(answered, json!({"operation": "submit", "message": "private question"}));
    let (peer, verify) = b.asked.lock()[0].clone();
    assert_eq!(
        (peer.name.as_str(), peer.server_id.as_str(), peer.target_key.as_str()),
        ("Office", a.row.server_id.as_str(), b.row.server_key.as_str()),
        "who asked is the directory's word, not the payload's"
    );
    let body = a.sent.lock()[0].clone();
    assert!(!body.contains("private question"), "the message is sealed");
    // The same body again is a replay.
    let replay: Value = serde_json::from_str(&body).expect("json");
    assert!(b.peers.receive(&replay).await.is_err());
    assert_eq!(b.asked.lock().len(), 1);
    verify().await.expect("the computer is still the owner's");
    // A request that names a different pin is refused before it is sent.
    let pinned = a.peers.hosts(true).await.expect("hosts");
    let pin = pinned[0].pin.clone().expect("a pin");
    assert_eq!(pin, pin_for("owner", (&a.row.server_id, &a.row.server_key), (&b.row.server_id, &b.row.server_key)));
    assert!(a.peers.call(&b.row.server_id, "submit", data.clone(), Some("a different host identity")).await.is_err());
    a.peers.call(&b.row.server_id, "submit", data.clone(), Some(&pin)).await.expect("the right pin");
    // Only operations that exist are sent.
    assert!(a.peers.call(&b.row.server_id, "link.sync", json!({}), None).await.is_err());
}

#[tokio::test]
async fn a_computer_that_stopped_belonging_is_refused_and_one_that_is_away_is_offline() {
    let (a, b) = pair();
    let data = json!({"message": "hello"});
    a.peers.call(&b.row.server_id, "submit", data.clone(), None).await.expect("an answer");
    let (_, verify) = b.asked.lock()[0].clone();
    // The sender becomes a member's computer: the receiver refuses and can't verify it.
    let kept = b.rows.lock().clone();
    b.rows.lock().iter_mut().for_each(|row| row.member = row.server_id == a.row.server_id);
    assert!(a.peers.call(&b.row.server_id, "submit", data.clone(), None).await.is_err());
    assert!(verify().await.is_err());
    // Its key changed.
    *b.rows.lock() = kept.clone();
    verify().await.expect("back as it was");
    b.rows.lock().iter_mut().for_each(|row| {
        if row.server_id == a.row.server_id {
            row.server_key = b.row.server_key.clone()
        }
    });
    assert!(verify().await.is_err());
    *b.rows.lock() = kept;
    // The profile service is away: the call says offline, not refused.
    *b.offline.lock() = true;
    // A status check may be answered from a read up to ten seconds old, so this one asks for a fresh lookup.
    let error = a.peers.call(&b.row.server_id, "submit", data.clone(), None).await.expect_err("offline");
    assert_eq!(error.code(), Some("TEAMWORK_OFFLINE"));
    *b.offline.lock() = false;
    // Another owner's profile.
    *b.owner.lock() = "other".into();
    assert!(a.peers.call(&b.row.server_id, "submit", data.clone(), None).await.is_err());
    *b.owner.lock() = "owner".into();
    // A forged reply is not believed.
    *a.tamper.lock() = true;
    assert!(a.peers.call(&b.row.server_id, "status", json!({}), None).await.is_err());
    *a.tamper.lock() = false;
    assert!(a.rows.lock().len() == 2);
}

#[tokio::test]
async fn a_channels_interim_lines_arrive_while_the_turn_still_works() {
    let (a, b) = pair();
    let status = |id: &str, told: usize| a.peers.call(&b.row.server_id, "channel.status", json!({"id": id, "told": told}), None);
    let lines = json!({"status": "working", "lines": ["Looking.", "Found it."]});
    assert_eq!(status("busy", 0).await.expect("an answer"), lines);
    assert_eq!(status("busy", 1).await.expect("an answer"), lines);
    // Without news only the status travels, and neither computer reads the directory again.
    let before = (*a.reads.lock(), *b.reads.lock());
    assert_eq!(status("busy", 2).await.expect("an answer"), json!({"status": "working"}));
    assert_eq!(status("quiet", 0).await.expect("an answer"), json!({"status": "working"}));
    assert_eq!((*a.reads.lock(), *b.reads.lock()), before);
    // What was written isn't given to a computer that stopped being the owner's.
    b.rows.lock().iter_mut().for_each(|row| row.member = row.server_id == a.row.server_id);
    assert!(status("busy", 0).await.is_err());
}
