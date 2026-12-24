//! The real `installTeamworkPeers` of the JavaScript host against the Rust peers, in both directions (`tests/interop.mjs` is the
//! JavaScript half). The profile service is the stand-in of `tests/common`; both halves ask it for the directory.

mod common;

use std::{path::Path, process::Stdio};

use bk_base::{Json, JsonMut, Value, js, json, now_ms};
use bk_link::crypto::KeyPair;
use bk_teamwork::peers::{Peers, pin_for};
use common::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const DENIED: &str = "These computers must both belong to the same Botkins profile.";
const OFFLINE: &str = "The computer or profile service is temporarily unreachable.";
const JS_ID: &str = "js-host-0001";
const JS_NAME: &str = "The JavaScript host";

/// Node 24 or later: the one `NODE` names, Homebrew's on a Mac, or else the one on the search path.
fn node() -> Option<String> {
    let known = "/opt/homebrew/opt/node@24/bin/node";
    let node = std::env::var("NODE").unwrap_or_else(|_| if std::path::Path::new(known).exists() { known.to_owned() } else { "node".to_owned() });
    let version = std::process::Command::new(&node).arg("--version").output().ok()?.stdout;
    let major: u32 = String::from_utf8_lossy(&version).strip_prefix('v')?.split('.').next()?.parse().ok()?;
    (major >= 24).then_some(node)
}

/// The JavaScript host: a Node process that takes JSON lines.
struct Js {
    _child: Child,
    stdin: ChildStdin,
    lines: tokio::io::Lines<BufReader<ChildStdout>>,
    next: u64,
    target: Target,
}

impl Js {
    /// Starts the process, or says why the test cannot run here.
    async fn start(service_url: &str, token: &str) -> Option<Self> {
        let Some(node) = node() else {
            eprintln!("skipped: no Node 24 (set NODE)");
            return None;
        };
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/interop.mjs");
        let mut child = Command::new(node)
            .arg(script)
            .args([service_url, token, "profile-1", JS_ID])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .expect("node starts");
        let stdin = child.stdin.take().expect("a stdin");
        let mut lines = BufReader::new(child.stdout.take().expect("a stdout")).lines();
        let ready: Value = serde_json::from_str(&lines.next_line().await.expect("a line").expect("a ready line")).expect("json");
        let ready = ready.at("ready").clone();
        let target = Target {
            addr: ready.text("addr").expect("an address").parse().expect("an address"),
            id: ready.text("serverId").expect("an id").to_owned(),
            key: ready.text("serverKey").expect("a key").to_owned(),
        };
        Some(Self { _child: child, stdin, lines, next: 1, target })
    }

    /// One command; the answer is `{ value }` or `{ error, code }`.
    async fn ask(&mut self, cmd: &str, mut args: Value) -> Value {
        let id = self.next;
        self.next += 1;
        args.put("id", id);
        args.put("cmd", cmd);
        self.stdin.write_all(format!("{}\n", js::stringify(&args)).as_bytes()).await.expect("written");
        let line = self.lines.next_line().await.expect("a line").expect("an answer");
        let answer: Value = serde_json::from_str(&line).expect("json");
        assert_eq!(answer.whole("id"), Some(id as i64));
        answer
    }

    async fn value(&mut self, cmd: &str, args: Value) -> Value {
        let answer = self.ask(cmd, args).await;
        assert!(answer.get("error").is_none(), "{cmd}: {}", js::stringify(&answer));
        answer.at("value").clone()
    }

    async fn call(&mut self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Value {
        self.ask("call", json!({"server": server, "operation": operation, "payload": payload, "pin": pin})).await
    }
}

/// Two hosts of one profile: a Rust one (the pair's, signed in with `token-a`) and the JavaScript one, both in the directory.
async fn world() -> Option<(Pair, Js)> {
    let pair = Pair::new().await;
    pair.service.tokens.lock().insert("token-js".into(), "profile-1".into());
    // The second Rust host of the pair is not part of this test: the directory holds one Rust host and the JavaScript one.
    pair.service.rows.lock().retain(|(_, row)| row.text("serverId") != Some(pair.b.id.as_str()));
    let js = Js::start(&format!("http://{}", pair.service_addr), "token-js").await?;
    pair.service
        .rows
        .lock()
        .push(("profile-1".into(), json!({"serverId": js.target.id, "serverKey": js.target.key, "name": JS_NAME, "hosts": [js.target.addr.to_string()]})));
    Some((pair, js))
}

#[tokio::test(flavor = "multi_thread")]
async fn rust_and_javascript_hosts_call_each_other() {
    let Some((pair, mut node)) = world().await else { return };
    let (rust, js_id, js_key) = (&pair.a, node.target.id.clone(), node.target.key.clone());
    assert_eq!(node.value("available", json!({})).await, json!(true));

    // The pins are the same text, whichever side makes them.
    let from_rust = pin_for("profile-1", (&rust.id, &rust.key), (&js_id, &js_key));
    let from_js = pin_for("profile-1", (&js_id, &js_key), (&rust.id, &rust.key));
    let formula = |source: (&str, &str), target: (&str, &str)| json!({"profileId": "profile-1", "source": {"serverId": source.0, "serverKey": source.1}, "target": {"serverId": target.0, "serverKey": target.1}});
    assert_eq!(node.value("pin", formula((&rust.id, &rust.key), (&js_id, &js_key))).await, json!(from_rust));
    assert_eq!(node.value("pin", formula((&js_id, &js_key), (&rust.id, &rust.key))).await, json!(from_js));
    let rust_sees = Peers::hosts(&*rust.peers, true).await.expect("hosts");
    assert_eq!(
        rust_sees.iter().map(|host| (host.server_id.as_str(), host.name.as_str(), host.pin.as_deref())).collect::<Vec<_>>(),
        vec![(js_id.as_str(), JS_NAME, Some(from_rust.as_str()))]
    );
    let js_sees = node.value("hosts", json!({"withPin": true})).await;
    assert_eq!(js_sees, json!([{"serverId": rust.id, "name": rust.link.store.name(), "pin": from_js}]));

    // Rust asks JavaScript: a node operation, a tracked one, a channel one and one the host dispatch answers.
    let ask = |operation: &'static str, payload: Value| {
        let (peers, id, pin) = (rust.peers.clone(), js_id.clone(), from_rust.clone());
        async move { Peers::call(&*peers, &id, operation, payload, Some(&pin)).await }
    };
    assert_eq!(ask("capabilities", json!({"n": 1})).await.expect("an answer"), json!({"answered": "capabilities", "by": "node", "payload": {"n": 1}}));
    assert_eq!(ask("job.status", json!({"id": "j"})).await.expect("an answer"), json!({"status": "done", "output": "all good"}));
    assert_eq!(ask("channel.bots", json!({})).await.expect("an answer").text("by"), Some("channel"));
    assert_eq!(ask("list", json!({"q": 1})).await.expect("an answer").text("by"), Some("dispatch"));
    assert_eq!(ask("capabilities", json!({"fail": true})).await.expect_err("a failure").message(), "That did not work.");
    let seen = node.value("seen", json!({})).await;
    let seen = seen.as_array().expect("a list");
    assert_eq!(seen.len(), 5);
    assert_eq!(
        seen[0],
        json!({"kind": "node", "operation": "capabilities", "payload": {"n": 1}, "peer": {
            "profileId": "profile-1", "serverId": rust.id, "serverKey": rust.key, "name": rust.link.store.name(),
            "targetId": js_id, "targetKey": js_key, "targetName": JS_NAME}})
    );
    assert_eq!(seen[2].text("kind"), Some("channel"));
    assert_eq!(seen[3].text("kind"), Some("dispatch"));

    // JavaScript asks Rust, with the right pin, and with a wrong one.
    let answered = node.value_of(&rust.id, "capabilities", json!({"n": 2}), Some(&from_js)).await;
    assert_eq!(answered, json!({"answered": "capabilities", "by": "node", "payload": {"n": 2}}));
    assert_eq!(node.value_of(&rust.id, "job.status", json!({}), None).await, json!({"status": "done", "output": "all good"}));
    assert_eq!(node.value_of(&rust.id, "list", json!({}), None).await.text("by"), Some("dispatch"));
    assert_eq!(node.value_of(&rust.id, "channel.bots", json!({}), None).await.text("by"), Some("channel"));
    let refused = node.call(&rust.id, "capabilities", json!({}), Some(&"0".repeat(64))).await;
    assert_eq!(refused.text("error"), Some(DENIED));
    let failed = node.call(&rust.id, "capabilities", json!({"fail": true}), None).await;
    assert_eq!(failed.text("error"), Some("That did not work."));
    let unknown = node.call(&rust.id, "format.disk", json!({}), None).await;
    assert_eq!(unknown.text("error"), Some("Unknown teamwork operation."));
    {
        let seen = rust.answers.seen.lock();
        let (kind, peer, operation, payload) = &seen[0];
        assert_eq!((*kind, operation.as_str(), payload), ("node", "capabilities", &json!({"n": 2})));
        assert_eq!(
            (&peer.profile_id[..], &peer.server_id[..], &peer.server_key[..], &peer.name[..], &peer.target_id[..], &peer.target_key[..], &peer.target_name[..]),
            ("profile-1", JS_ID, js_key.as_str(), JS_NAME, rust.id.as_str(), rust.key.as_str(), rust.link.store.name().as_str())
        );
    }

    // An answer over a megabyte is refused by both.
    assert_eq!(ask("capabilities", json!({"big": true})).await.expect_err("too large").message(), "Teamwork response is too large.");
    let big = node.call(&rust.id, "capabilities", json!({"big": true}), None).await;
    assert_eq!(big.text("error"), Some("Teamwork response is too large."));
}

impl Js {
    async fn value_of(&mut self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Value {
        let answer = self.call(server, operation, payload, pin).await;
        assert!(answer.get("error").is_none(), "{operation}: {}", js::stringify(&answer));
        answer.at("value").clone()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn each_refuses_the_other_in_the_same_words() {
    let Some((pair, mut node)) = world().await else { return };
    let (rust, js_id) = (&pair.a, node.target.id.clone());
    let boot = node.value("boot", json!({})).await.as_str().unwrap_or_default().to_owned();
    let sender = Sender { keys: &rust.keys, id: &rust.id, profile: "profile-1" };

    // A request made by hand to JavaScript: right once, then refused for a repeated id, an old time, another run and a changed key.
    let ok = sender.send(&node.target, &"a".repeat(22), now_ms(), &boot, "capabilities", json!({"x": 1})).await;
    assert_eq!(ok.status, 200);
    assert_eq!(ok.opened().at("value").text("by"), Some("node"));
    assert_eq!(sender.send(&node.target, &"a".repeat(22), now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    assert_eq!(sender.send(&node.target, &"b".repeat(22), now_ms() - 120_000, &boot, "capabilities", json!({})).await.status, 403);
    assert_eq!(sender.send(&node.target, &"c".repeat(22), now_ms(), &"z".repeat(22), "capabilities", json!({})).await.status, 403);
    assert_eq!(sender.send(&node.target, &"d".repeat(22), now_ms(), &boot, "format.disk", json!({})).await.status, 403);
    let other = KeyPair::generate().expect("keys");
    let changed = Sender { keys: &other, id: &rust.id, profile: "profile-1" };
    assert_eq!(changed.send(&node.target, &"e".repeat(22), now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    let seen = node.value("seen", json!({})).await;
    assert_eq!(seen.as_array().map(Vec::len), Some(1));

    // A computer of another profile.
    let stranger = Host::new(&pair.service, pair.service_addr, "profile-2", "token-c").await;
    let from_stranger = Sender { keys: &stranger.keys, id: &stranger.id, profile: "profile-1" };
    assert_eq!(from_stranger.send(&node.target, &"f".repeat(22), now_ms(), &boot, "capabilities", json!({})).await.status, 403);

    // A computer that cannot be reached, from each side.
    let (closed, closed_addr) = bind().await;
    drop(closed);
    let set_hosts = |id: &str, hosts: Vec<String>| {
        let mut rows = pair.service.rows.lock();
        for (_, row) in rows.iter_mut().filter(|(_, row)| row.text("serverId") == Some(id)) {
            row.put("hosts", json!(hosts));
        }
    };
    set_hosts(&js_id, vec![closed_addr.to_string()]);
    let error = Peers::call(&*rust.peers, &js_id, "capabilities", json!({}), None).await.expect_err("offline");
    assert_eq!((error.code(), error.message()), (Some("TEAMWORK_OFFLINE"), OFFLINE));
    set_hosts(&js_id, vec![node.target.addr.to_string()]);
    set_hosts(&rust.id, vec![closed_addr.to_string()]);
    let offline = node.call(&rust.id, "capabilities", json!({}), None).await;
    assert_eq!((offline.text("code"), offline.text("error")), (Some("TEAMWORK_OFFLINE"), Some(OFFLINE)));
    set_hosts(&rust.id, vec![rust.addr.to_string()]);
    assert_eq!(node.value_of(&rust.id, "capabilities", json!({}), None).await.text("by"), Some("node"));

    // A binding revoked on one side refuses both ways, whichever side holds it.
    rust.link.store.change(|data| data.profiles.object_mut("owner").put("revoked", true)).expect("revoked");
    let from_js = node.call(&rust.id, "capabilities", json!({}), None).await;
    assert_eq!(from_js.text("error"), Some(DENIED));
    let from_rust = Peers::call(&*rust.peers, &js_id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(from_rust.message(), DENIED);
    assert_eq!(rust.answers.count(), 1);
    node.value("revoke", json!({})).await;
    let refused = node.call(&rust.id, "capabilities", json!({}), None).await;
    assert_eq!(refused.text("error"), Some(DENIED));
    assert_eq!(node.value("available", json!({})).await, json!(false));
}
