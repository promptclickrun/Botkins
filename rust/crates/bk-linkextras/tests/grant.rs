//! Turning the screen on from a phone: what `grant.mjs` says of keys and signatures (made by Node's own
//! crypto), and the rules of tickets, ported from `mobile/tests/screen-grant.test.ts`.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Json, Value, json};
use bk_linkextras::{
    GrantSession, NO_PRESENCE_KEY, NOT_A_PHONE, NOT_CONFIRMED, NOT_DIRECT, NOT_HEADLESS, Route, ScreenGrants, ScreenGrantsOptions, TICKET_GONE, TICKET_MS,
    clean_presence_key, grant_message, signed_by_phone,
};
use parking_lot::Mutex;
use ring::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair},
};

fn golden_object() -> Value {
    common::golden_value("grant")
}

#[test]
fn keys_signatures_and_messages_are_judged_as_node_does() {
    let all = golden_object();
    for case in all.list("keys") {
        let got = clean_presence_key(case.at("key"));
        assert_eq!(got, case.at("expect").as_str(), "{}", case.at("key"));
    }
    for case in all.list("messages") {
        let args: Vec<&str> = case.list("args").iter().map(|a| a.as_str().unwrap_or_default()).collect();
        assert_eq!(grant_message(args[0], args[1], args[2], args[3]), case.text("expect").unwrap_or_default());
    }
    let mut accepted = 0;
    for case in all.list("signatures") {
        let got = signed_by_phone(case.text("key").unwrap_or_default(), case.text("message").unwrap_or_default(), case.at("sig"));
        assert_eq!(got, case.yes("expect"), "{} {}", case.at("sig"), case.at("message"));
        accepted += got as usize;
    }
    assert!(accepted >= 10);
}

/// A phone's presence key made here, and how it signs.
struct Phone {
    pair: EcdsaKeyPair,
    spki: String,
}

fn phone() -> Phone {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).expect("a key");
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).expect("a pair");
    let prefix = [
        0x30u8, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42,
        0x00,
    ];
    let der = [prefix.as_slice(), pair.public_key().as_ref()].concat();
    Phone { spki: URL_SAFE_NO_PAD.encode(der), pair }
}

impl Phone {
    fn sign(&self, message: &str) -> Value {
        Value::String(URL_SAFE_NO_PAD.encode(self.pair.sign(&SystemRandom::new(), message.as_bytes()).expect("signed").as_ref()))
    }
}

struct Rig {
    grants: ScreenGrants,
    now: Arc<AtomicI64>,
    applied: Arc<Mutex<Vec<(String, Value)>>>,
    headless: Arc<std::sync::atomic::AtomicBool>,
    own_relay: Arc<std::sync::atomic::AtomicBool>,
}

fn rig(device: Value) -> Rig {
    let now = Arc::new(AtomicI64::new(1_000_000));
    let applied = Arc::new(Mutex::new(Vec::new()));
    let headless = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let own_relay = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (clock, log, flag, relay) = (now.clone(), applied.clone(), headless.clone(), own_relay.clone());
    let mut options = ScreenGrantsOptions::new(
        "srv",
        move |id| if id == "dev1" { device.clone() } else { Value::Null },
        move || flag.load(Ordering::SeqCst),
        move |level, by| log.lock().push((level.to_owned(), by)),
    );
    options.now = Arc::new(move || clock.load(Ordering::SeqCst));
    options.over_relay = Arc::new(move || relay.load(Ordering::SeqCst));
    Rig { grants: ScreenGrants::new(options), now, applied, headless, own_relay }
}

fn says<T>(result: bk_base::Result<T>) -> Option<String> {
    result.err().map(|error| error.message().to_owned())
}

const SESSION: fn() -> GrantSession = || GrantSession { id: "s1".into(), device_id: "dev1".into() };

fn ticket_of(value: &Value) -> String {
    value.text("ticket").unwrap_or_default().to_owned()
}

#[test]
fn a_ticket_lasts_a_minute_and_ends_with_its_session_or_its_device() {
    let key = phone();
    let rig = rig(json!({ "id": "dev1", "name": "Phone", "kind": "phone", "presenceKey": key.spki }));
    let session = SESSION();
    let sig = |ticket: &str| key.sign(&grant_message("srv", "dev1", "view", ticket));
    let begin = |level: &str| rig.grants.begin(&session, Route::Http, &json!(level)).expect("a ticket");

    let open = begin("view");
    assert_eq!(open.at("expiresAt").as_i64(), Some(rig.now.load(Ordering::SeqCst) + TICKET_MS));
    assert!(URL_SAFE_NO_PAD.decode(ticket_of(&open)).expect("base64url").len() >= 32);
    rig.now.fetch_add(TICKET_MS + 1, Ordering::SeqCst);
    let ticket = ticket_of(&open);
    assert_eq!(says(rig.grants.confirm(&session, Route::Http, &json!(ticket), &sig(&ticket))).as_deref(), Some(TICKET_GONE));

    let open = begin("view");
    rig.now.fetch_add(TICKET_MS, Ordering::SeqCst);
    let ticket = ticket_of(&open);
    assert_eq!(rig.grants.confirm(&session, Route::Http, &json!(ticket), &sig(&ticket)).expect("confirmed"), json!({ "screen": "view" }));
    let now = rig.now.load(Ordering::SeqCst);
    assert_eq!(*rig.applied.lock(), vec![("view".to_owned(), json!({ "deviceId": "dev1", "name": "Phone", "at": now }))]);

    let open = begin("view");
    rig.grants.drop_session("s1");
    let ticket = ticket_of(&open);
    assert_eq!(says(rig.grants.confirm(&session, Route::Http, &json!(ticket), &sig(&ticket))).as_deref(), Some(TICKET_GONE));
    let open = begin("view");
    rig.grants.forget("dev1");
    let ticket = ticket_of(&open);
    assert_eq!(says(rig.grants.confirm(&session, Route::Http, &json!(ticket), &sig(&ticket))).as_deref(), Some(TICKET_GONE));
    let open = begin("view");
    rig.grants.clear();
    let ticket = ticket_of(&open);
    assert_eq!(says(rig.grants.confirm(&session, Route::Http, &json!(ticket), &sig(&ticket))).as_deref(), Some(TICKET_GONE));

    // Through the relay nothing is taken: begin, confirm and revoke alike.
    let open = begin("view");
    let ticket = ticket_of(&open);
    assert_eq!(says(rig.grants.confirm(&session, Route::Relay, &json!(ticket), &sig(&ticket))).as_deref(), Some(NOT_DIRECT));
    assert_eq!(says(rig.grants.begin(&session, Route::Relay, &json!("view"))).as_deref(), Some(NOT_DIRECT));
    assert_eq!(says(rig.grants.revoke(&session, Route::Relay)).as_deref(), Some(NOT_DIRECT));
    assert_eq!(says(rig.grants.begin(&session, Route::Peer, &json!("view"))).as_deref(), Some(NOT_DIRECT));
    assert_eq!(rig.applied.lock().len(), 1);
    // On a host whose relay is its own, the relay is taken too.
    rig.own_relay.store(true, Ordering::SeqCst);
    assert!(rig.grants.begin(&session, Route::Relay, &json!("view")).is_ok());
    assert_eq!(says(rig.grants.begin(&session, Route::Peer, &json!("view"))).as_deref(), Some(NOT_DIRECT));
}

#[test]
fn a_ticket_works_once_for_one_level_one_session_and_one_signature() {
    let key = phone();
    let rig = rig(json!({ "id": "dev1", "name": "Phone", "kind": "phone", "presenceKey": key.spki }));
    let session = SESSION();
    let begin = |level: &str| ticket_of(&rig.grants.begin(&session, Route::Http, &json!(level)).expect("a ticket"));
    let confirm = |ticket: &str, sig: &Value| says(rig.grants.confirm(&session, Route::Http, &json!(ticket), sig));
    let sig = |level: &str, ticket: &str| key.sign(&grant_message("srv", "dev1", level, ticket));

    // A signature for another level, by another key, over other words, or none: refused, and the ticket is used up.
    let other = phone();
    type Attempt<'a> = Box<dyn Fn(&str) -> Value + 'a>;
    let attempts: Vec<Attempt> = vec![
        Box::new(|t| sig("view", t)),
        Box::new(|t| other.sign(&grant_message("srv", "dev1", "control", t))),
        Box::new(|t| key.sign(t)),
        Box::new(|_| json!("")),
        Box::new(|_| json!("AAAA")),
    ];
    for bad in attempts {
        let ticket = begin("control");
        assert_eq!(confirm(&ticket, &bad(&ticket)).as_deref(), Some(NOT_CONFIRMED));
        assert_eq!(confirm(&ticket, &sig("control", &ticket)).as_deref(), Some(TICKET_GONE));
    }
    // Used once.
    let first = begin("view");
    assert_eq!(rig.grants.confirm(&session, Route::Http, &json!(first), &sig("view", &first)).expect("confirmed"), json!({ "screen": "view" }));
    assert_eq!(confirm(&first, &sig("view", &first)).as_deref(), Some(TICKET_GONE));
    // Asking again ends the ticket before.
    let (older, newer) = (begin("control"), begin("control"));
    assert_eq!(confirm(&older, &sig("control", &older)).as_deref(), Some(TICKET_GONE));
    assert_eq!(confirm(&newer, &sig("control", &newer)).as_deref(), Some(TICKET_GONE));
    // A ticket belongs to its session.
    let ticket = begin("control");
    let second = GrantSession { id: "s2".into(), device_id: "dev1".into() };
    assert_eq!(says(rig.grants.confirm(&second, Route::Http, &json!(ticket), &sig("control", &ticket))).as_deref(), Some(TICKET_GONE));
    // Something that is not a ticket at all, and a level that is not one.
    begin("control");
    assert_eq!(confirm("nope", &json!("AAAA")).as_deref(), Some(TICKET_GONE));
    assert_eq!(says(rig.grants.begin(&session, Route::Http, &json!("off"))).as_deref(), Some("The screen can be set to view or control."));
    assert_eq!(says(rig.grants.confirm(&session, Route::Http, &json!(7), &json!("AAAA"))).as_deref(), Some(TICKET_GONE));
    assert_eq!(rig.applied.lock().len(), 1, "none of the refused tries turned the screen on");
    // Off is one call.
    assert_eq!(rig.grants.revoke(&session, Route::Http).expect("off"), json!({ "screen": "off" }));
    assert_eq!(rig.applied.lock().last().map(|(level, _)| level.as_str()), Some("off"));
}

#[test]
fn only_a_phone_on_a_headless_host_with_a_key() {
    let key = phone();
    let session = SESSION();
    let desk = rig(json!({ "id": "dev1", "name": "Mac", "kind": "desktop", "presenceKey": key.spki }));
    assert_eq!(says(desk.grants.begin(&session, Route::Http, &json!("view"))).as_deref(), Some(NOT_A_PHONE));
    assert_eq!(says(desk.grants.revoke(&session, Route::Http)).as_deref(), Some(NOT_A_PHONE));
    let nobody = rig(Value::Null);
    assert_eq!(says(nobody.grants.revoke(&session, Route::Http)).as_deref(), Some(NOT_A_PHONE));
    // A phone from before keys, or with something that is not a P-256 key: no grant, but it can turn the screen off.
    for sent in [json!(null), json!("not-a-key"), json!(&key.spki[..60])] {
        let old = rig(json!({ "id": "dev1", "name": "Old", "kind": "phone", "presenceKey": sent }));
        assert_eq!(says(old.grants.begin(&session, Route::Http, &json!("view"))).as_deref(), Some(NO_PRESENCE_KEY));
        assert_eq!(old.grants.revoke(&session, Route::Http).expect("off"), json!({ "screen": "off" }));
    }
    let window = rig(json!({ "id": "dev1", "name": "Phone", "kind": "phone", "presenceKey": key.spki }));
    window.headless.store(false, Ordering::SeqCst);
    for result in [window.grants.begin(&session, Route::Http, &json!("view")), window.grants.revoke(&session, Route::Http)] {
        assert_eq!(says(result).as_deref(), Some(NOT_HEADLESS));
    }
    assert_eq!(says(window.grants.confirm(&session, Route::Http, &json!("x"), &json!("y"))).as_deref(), Some(NOT_HEADLESS));
    assert!(window.applied.lock().is_empty());
}
