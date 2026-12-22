//! Two real hosts of one owner in one process, talking over the sealed channel (`desktop/desktop/teamwork-peers.mjs`).
//!
//! Each host is a workspace in a folder of its own, with a Link, a signed-in profile manager and the peers of this crate.
//! The profile service is a stand-in on a local port, and each host answers `GET /botkins/v1/hello` and
//! `POST /botkins/v1/profile` on a local port of its own, as the Link's server does. Nothing leaves the machine.

mod common;

use std::{sync::atomic::Ordering, time::Duration};

use bk_base::{Error, Json, JsonMut, Value, js, json, now_ms};
use bk_gate::gate::Teamwork;
use bk_link::crypto::{KeyPair, b64u, boxed, hkdf32, unb64u};
use bk_teamwork::peers::Peers;

use common::*;

const DENIED: &str = "These computers must both belong to the same Botkins profile.";

// ── the tests ───────────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn a_call_goes_through_and_is_answered() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);
    assert!(Peers::available(&*a.peers));
    assert_eq!(Peers::self_id(&*a.peers), a.id);

    let hosts = Peers::hosts(&*a.peers, true).await.expect("hosts");
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].server_id, b.id);
    let pin = a.pin_for(b, "profile-1");
    assert_eq!(hosts[0].pin.as_deref(), Some(pin.as_str()));
    assert_eq!(Peers::hosts(&*a.peers, false).await.expect("hosts")[0].pin, None);

    // A node operation, one that is tracked (the sender is checked again), and one the host dispatch answers.
    let answered = Peers::call(&*a.peers, &b.id, "capabilities", json!({"n": 1}), Some(&pin)).await.expect("an answer");
    assert_eq!(answered, json!({"answered": "capabilities", "by": "node", "payload": {"n": 1}}));
    let status = Peers::call(&*a.peers, &b.id, "job.status", json!({"id": "j1"}), None).await.expect("an answer");
    assert_eq!(status, json!({"status": "done", "output": "all good"}));
    let channel = Peers::call(&*a.peers, &b.id, "channel.bots", json!({}), None).await.expect("an answer");
    assert_eq!(channel.text("by"), Some("channel"));
    let dispatched = Peers::call(&*a.peers, &b.id, "list", json!({"q": 1}), None).await.expect("an answer");
    assert_eq!(dispatched.text("by"), Some("dispatch"));
    assert_eq!(b.answers.verified.load(Ordering::SeqCst), 1);

    // The handler is told who asked, as the directory names them.
    {
        let seen = b.answers.seen.lock();
        let (_, peer, operation, payload) = &seen[0];
        assert_eq!((operation.as_str(), payload), ("capabilities", &json!({"n": 1})));
        assert_eq!((&peer.profile_id[..], &peer.server_id, &peer.server_key, &peer.target_id, &peer.target_key), ("profile-1", &a.id, &a.key, &b.id, &b.key));
        assert_eq!(peer.name, a.link.store.name());
    }

    // An error of the handler comes back as the words it had, and the other way round works too.
    let failed = Peers::call(&*a.peers, &b.id, "capabilities", json!({"fail": true}), None).await.expect_err("a failure");
    assert_eq!(failed.message(), "That did not work.");
    let back = Peers::call(&*b.peers, &a.id, "capabilities", json!({"back": true}), None).await.expect("an answer");
    assert_eq!(back.text("by"), Some("node"));
    assert_eq!(a.answers.count(), 1);

    // A computer that is not in the directory, or is this one, is refused, and an operation that is not known too.
    let unknown = Peers::call(&*a.peers, "nobody", "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(unknown.message(), DENIED);
    let myself = Peers::call(&*a.peers, &a.id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(myself.message(), DENIED);
    let operation = Peers::call(&*a.peers, &b.id, "format.disk", json!({}), None).await.expect_err("refused");
    assert_eq!(operation.message(), "Unknown teamwork operation.");
    assert!(a.dir.path().exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_pin_is_refused_before_anything_is_sent() {
    let pair = Pair::new().await;
    let refused = Peers::call(&*pair.a.peers, &pair.b.id, "capabilities", json!({}), Some("0".repeat(64).as_str())).await.expect_err("refused");
    assert_eq!(refused.message(), DENIED);
    // The pin of the other direction is not this one's.
    let other_way = pair.b.pin_for(&pair.a, "profile-1");
    let refused = Peers::call(&*pair.a.peers, &pair.b.id, "capabilities", json!({}), Some(&other_way)).await.expect_err("refused");
    assert_eq!(refused.message(), DENIED);
    assert_eq!(pair.b.answers.count(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_receiving_host_refuses_what_does_not_check_out() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);
    let from_a = Sender { keys: &a.keys, id: &a.id, profile: "profile-1" };
    let boot = boot_of(b);

    // Made right, it is answered.
    let ok = from_a.send(b, &nonce(1), now_ms(), &boot, "capabilities", json!({"x": 1})).await;
    assert_eq!(ok.status, 200);
    assert_eq!(ok.opened(), json!({"value": {"answered": "capabilities", "by": "node", "payload": {"x": 1}}}));
    assert_eq!(b.answers.count(), 1);

    // The same id again.
    assert_eq!(from_a.send(b, &nonce(1), now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    // A time that is off by more than a minute, in the past or in the future.
    assert_eq!(from_a.send(b, &nonce(2), now_ms() - 120_000, &boot, "capabilities", json!({})).await.status, 403);
    assert_eq!(from_a.send(b, &nonce(3), now_ms() + 120_000, &boot, "capabilities", json!({})).await.status, 403);
    // Another run of this computer (a request made before it started), an operation nobody may ask for, and an id that is not a nonce.
    assert_eq!(from_a.send(b, &nonce(4), now_ms(), &nonce(99), "capabilities", json!({})).await.status, 403);
    assert_eq!(from_a.send(b, &nonce(5), now_ms(), &boot, "format.disk", json!({})).await.status, 403);
    assert_eq!(from_a.send(b, "short", now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    // A body that is not a request at all.
    assert_eq!(post_raw(b, "{\"teamwork\":1}").await.0, 403);
    assert_eq!(post_raw(b, "not json").await.0, 403);

    // A changed key: this computer says it is A, with a key the directory does not hold.
    let other = KeyPair::generate().expect("keys");
    let changed = Sender { keys: &other, id: &a.id, profile: "profile-1" };
    assert_eq!(changed.send(b, &nonce(6), now_ms(), &boot, "capabilities", json!({})).await.status, 403);

    // A computer of another profile, whose directory B never lists.
    let service = &pair.service;
    let stranger = Host::new(service, pair.service_addr, "profile-2", "token-c").await;
    let from_stranger = Sender { keys: &stranger.keys, id: &stranger.id, profile: "profile-1" };
    assert_eq!(from_stranger.send(b, &nonce(7), now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    let from_stranger = Sender { keys: &stranger.keys, id: &stranger.id, profile: "profile-2" };
    assert_eq!(from_stranger.send(b, &nonce(8), now_ms(), &boot, "capabilities", json!({})).await.status, 403);
    // The stranger asking A through the transport finds no computer of its own profile to ask.
    let refused = Peers::call(&*stranger.peers, &a.id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(refused.message(), DENIED);

    // Only the first request ever reached the handler.
    assert_eq!(b.answers.count(), 1);

    // A binding that was revoked on B: nothing is answered, and A is refused in the words of the JavaScript.
    b.link.store.change(|data| data.profiles.object_mut("owner").put("revoked", true)).expect("revoked");
    let after = from_a.send(b, &nonce(9), now_ms(), &boot, "capabilities", json!({})).await;
    assert_eq!(after.status, 403);
    let refused = Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(refused.message(), DENIED);
    let refused = Peers::call(&*b.peers, &a.id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(refused.message(), DENIED);
    assert!(!Peers::available(&*b.peers));
    assert_eq!(b.answers.count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_cannot_be_reached_is_offline() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);
    let offline = |error: &Error| error.code() == Some("TEAMWORK_OFFLINE");
    let row = |hosts: Value, key: &str| json!({"serverId": b.id, "serverKey": key, "name": "B", "hosts": hosts});
    let put = |row: Value| {
        let mut rows = pair.service.rows.lock();
        rows.retain(|(_, held)| held.text("serverId") != Some(&b.id));
        rows.push(("profile-1".into(), row));
    };

    // An address nobody listens at.
    let (closed, closed_addr) = bind().await;
    drop(closed);
    put(row(json!([closed_addr.to_string()]), &b.key));
    let error = Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("offline");
    assert!(offline(&error), "{error:?}");
    assert_eq!(error.message(), "The computer or profile service is temporarily unreachable.");

    // No address at all, and one that is no address.
    put(row(json!([]), &b.key));
    assert!(offline(&Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("offline")));
    put(row(json!(["not an address!", 5, "x".repeat(400)]), &b.key));
    assert!(offline(&Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("offline")));

    // The right address, and a key that is not the one it answers with.
    let moved = b64u(&KeyPair::generate().expect("keys").public);
    put(row(json!([b.addr.to_string()]), &moved));
    assert!(offline(&Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("offline")));

    // Put right again, it works.
    put(row(json!([b.addr.to_string()]), &b.key));
    assert!(Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.is_ok());

    // The profile service is down (offline) or does not know the token (refused).
    *pair.service.broken.lock() = Some(503);
    let error = Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("offline");
    assert!(offline(&error));
    *pair.service.broken.lock() = Some(401);
    let error = Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("refused");
    assert_eq!(error.message(), DENIED);
    *pair.service.broken.lock() = None;

    // The receiving host cannot ask the service: it answers 503, which is "offline" for the sender, too.
    *pair.service.broken.lock() = Some(500);
    let (_, hello) = (0, Teamwork::boot(&*b.peers));
    let from_a = Sender { keys: &a.keys, id: &a.id, profile: "profile-1" };
    let sent = from_a.send(b, &nonce(1), now_ms(), hello.as_str().unwrap_or_default(), "job.submit", json!({})).await;
    assert_eq!(sent.status, 503);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_over_one_megabyte_is_refused() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);

    // The other computer seals an answer that does not fit, and says so instead.
    let error = Peers::call(&*a.peers, &b.id, "capabilities", json!({"big": true}), None).await.expect_err("too large");
    assert_eq!(error.message(), "Teamwork response is too large.");

    // An address that answers the hello as B and then sends more than a megabyte is not read to its end.
    let (listener, evil) = bind().await;
    let hello = json!({"botkins": 1, "serverId": b.id, "publicKey": b.key, "name": "B", "pairing": false, "teamworkBoot": nonce(7)});
    serve(listener, move |request| {
        let hello = hello.clone();
        async move { if request.method == "GET" { Reply2::json(200, &hello) } else { Reply2 { status: 200, body: vec![b' '; 2 * 1024 * 1024] } } }
    });
    {
        let mut rows = pair.service.rows.lock();
        rows.retain(|(_, held)| held.text("serverId") != Some(&b.id));
        rows.push(("profile-1".into(), json!({"serverId": b.id, "serverKey": b.key, "name": "B", "hosts": [evil.to_string()]})));
    }
    let error = Peers::call(&*a.peers, &b.id, "capabilities", json!({}), None).await.expect_err("too large");
    assert_eq!(error.code(), Some("TEAMWORK_OFFLINE"));
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_24_requests_run_at_once() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);
    let boot = boot_of(b);
    let sender = Sender { keys: &a.keys, id: &a.id, profile: "profile-1" };
    let mut running = Vec::new();
    for n in 0..24 {
        let (keys, id, to_id, to_key, boot, addr) = (a.keys.clone(), a.id.clone(), b.id.clone(), b.key.clone(), boot.clone(), b.addr);
        running.push(tokio::spawn(async move {
            let shared = keys.agree(&unb64u(&to_key).expect("a key")).expect("shared");
            let key = hkdf32(&shared, js::stringify(&json!(["profile-1", id, to_id])).as_bytes(), "botkins/teamwork-host/v1");
            let request = json!({"id": nonce(1000 + n), "boot": boot, "at": now_ms(), "operation": "capabilities", "payload": {"hold": true}});
            let body = js::stringify(
                &json!({"teamwork": 1, "from": id, "publicKey": b64u(&keys.public), "box": boxed(&key, &request, "teamwork/request").expect("sealed")}),
            );
            let response = reqwest::Client::new().post(format!("http://{addr}/botkins/v1/profile")).body(body).send().await.expect("an answer");
            response.status().as_u16()
        }));
    }
    for _ in 0..200 {
        if b.answers.count() == 24 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(b.answers.count(), 24);
    // The 25th has to wait for nobody: it is told to come back later.
    assert_eq!(sender.send(b, &nonce(2000), now_ms(), &boot, "capabilities", json!({})).await.status, 503);
    b.answers.gate.add_permits(24);
    for run in running {
        assert_eq!(run.await.expect("a request"), 200);
    }
    assert_eq!(sender.send(b, &nonce(2001), now_ms(), &boot, "capabilities", json!({})).await.status, 200);
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_4096_ids_are_kept() {
    let pair = Pair::new().await;
    let (a, b) = (&pair.a, &pair.b);
    let boot = boot_of(b);
    let (keys, id, to_id, to_key, addr) = (a.keys.clone(), a.id.clone(), b.id.clone(), b.key.clone(), b.addr);
    let shared = keys.agree(&unb64u(&to_key).expect("a key")).expect("shared");
    let key = hkdf32(&shared, js::stringify(&json!(["profile-1", id, to_id])).as_bytes(), "botkins/teamwork-host/v1");
    let client = reqwest::Client::new();
    let send = |n: usize| {
        let (client, key, id, boot, public) = (client.clone(), key, id.clone(), boot.clone(), b64u(&keys.public));
        async move {
            // A status is answered from the directory that was read a moment ago, so the count is not slowed by the service.
            let request = json!({"id": nonce(10_000 + n), "boot": boot, "at": now_ms(), "operation": "simulator.rpc", "payload": {}});
            let body =
                js::stringify(&json!({"teamwork": 1, "from": id, "publicKey": public, "box": boxed(&key, &request, "teamwork/request").expect("sealed")}));
            client.post(format!("http://{addr}/botkins/v1/profile")).body(body).send().await.expect("an answer").status().as_u16()
        }
    };
    let mut done = 0;
    while done < 4096 {
        let batch: Vec<_> = (done..(done + 16).min(4096)).map(|n| tokio::spawn(send(n))).collect();
        for run in batch {
            assert_eq!(run.await.expect("a request"), 200);
        }
        done += 16;
    }
    assert_eq!(send(5000).await, 503);
}

#[test]
fn the_boot_nonce_is_in_the_hello_and_is_a_nonce() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("a runtime");
    rt.block_on(async {
        let pair = Pair::new().await;
        let hello: Value = reqwest::get(format!("http://{}/botkins/v1/hello", pair.a.addr)).await.expect("a hello").json().await.expect("json");
        assert_eq!(hello.text("teamworkBoot"), Some(boot_of(&pair.a).as_str()));
        assert_eq!(js::len(hello.text("teamworkBoot").unwrap_or_default()), 22);
        assert_eq!(hello.text("serverId"), Some(pair.a.id.as_str()));
        assert_ne!(boot_of(&pair.a), boot_of(&pair.b));
    });
}
