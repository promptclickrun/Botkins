//! Replays what the JavaScript `Push` class did with made-up stores, states and clocks: every step's sends (sealed parts opened), what the
//! phones' records became and what the calls answered. The scenarios are in tests/gen/push.mjs.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Value, js};
use bk_relay::push::{Attention, Item, Push, PushHost};
use bk_team::relay_key::RelayKey;
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use serde_json::json;
use sha2::Sha256;

const START: i64 = 1_795_200_000_000;

#[derive(Default)]
struct World {
    devices: Vec<Value>,
    pushes: HashMap<String, Value>,
    team: Value,
    looks: Value,
    name: String,
    relay_url: String,
    relay_enabled: bool,
    keys: Vec<String>,
    snapshot: Value,
    attention: Option<Attention>,
    has_attention: bool,
    people: bool,
    changed: i64,
    now: i64,
}

#[derive(Clone)]
struct Host(Arc<Mutex<World>>);

impl Host {
    fn world(&self) -> std::sync::MutexGuard<'_, World> {
        self.0.lock().expect("the world")
    }
}

fn device_key(id: &str) -> Vec<u8> {
    let mut key = format!("device-{id}").into_bytes();
    key.resize(32, b'k');
    key
}

impl PushHost for Host {
    fn devices(&self) -> Vec<Value> {
        self.world().devices.clone()
    }
    fn push(&self, device_id: &str) -> Option<Value> {
        self.world().pushes.get(device_id).cloned()
    }
    fn set_push(&self, device_id: &str, record: Option<Value>) -> bool {
        let mut world = self.world();
        if !world.devices.iter().any(|device| device.text("id") == Some(device_id)) {
            return false;
        }
        if world.pushes.get(device_id) == record.as_ref() {
            return false;
        }
        match record {
            Some(record) => world.pushes.insert(device_id.to_owned(), record),
            None => world.pushes.remove(device_id),
        };
        true
    }
    fn relay_key(&self) -> RelayKey {
        RelayKey { public_key: String::new(), private_key: String::new() }
    }
    fn team(&self) -> Value {
        self.world().team.clone()
    }
    fn looks(&self) -> Value {
        self.world().looks.clone()
    }
    fn name(&self) -> String {
        self.world().name.clone()
    }
    fn device_key(&self, device_id: &str) -> Option<Vec<u8>> {
        self.world().keys.iter().any(|id| id == device_id).then(|| device_key(device_id))
    }
    fn relay_url(&self) -> String {
        self.world().relay_url.clone()
    }
    fn relay_enabled(&self) -> bool {
        self.world().relay_enabled
    }
    fn snapshot(&self) -> Value {
        self.world().snapshot.clone()
    }
    fn attention(&self) -> Option<Attention> {
        let world = self.world();
        if world.has_attention { world.attention.clone() } else { None }
    }
    fn people(&self, chat: &Value, person: &str) -> Option<bool> {
        if !self.world().people {
            return None;
        }
        let people: Vec<Value> = if chat.has("people") {
            chat.list("people").to_vec()
        } else {
            vec![if chat.at("createdBy").is_null() { "owner".into() } else { chat.at("createdBy").clone() }]
        };
        Some(people.iter().any(|one| one.as_str() == Some(person)))
    }
    fn changed(&self) {
        self.world().changed += 1;
    }
    fn now(&self) -> i64 {
        self.world().now
    }
}

fn unseal(text: &str, aad: &str) -> Value {
    let Ok(bytes) = STANDARD.decode(text) else { return "unopened".into() };
    if bytes.len() < 28 {
        return "unopened".into();
    }
    for id in ["a", "b", "c", "d", "e", "f"] {
        let mut key = [0u8; 32];
        Hkdf::<Sha256>::new(Some(id.as_bytes()), &device_key(id)).expand(b"botkins/push/v1", &mut key).expect("a length");
        let Ok(cipher) = ChaCha20Poly1305::new_from_slice(&key) else { continue };
        let Ok(nonce) = <[u8; 12]>::try_from(&bytes[..12]) else { continue };
        if let Ok(plain) = cipher.decrypt(&nonce.into(), Payload { msg: &bytes[12..], aad: aad.as_bytes() })
            && let Ok(content) = serde_json::from_slice::<Value>(&plain)
        {
            return json!({"for": id, "content": content});
        }
    }
    "unopened".into()
}

fn opened(item: &Item) -> Value {
    let mut copy = item.body.clone();
    if let Some(text) = copy.at("payload").text("b").map(str::to_owned) {
        copy["payload"]["b"] = unseal(&text, "botkins-push-v1");
    }
    if let Some(text) = copy.at("payload").at("aps").at("content-state").text("sealed").map(str::to_owned) {
        copy["payload"]["aps"]["content-state"]["sealed"] = unseal(&text, "botkins-card-v1");
    }
    copy
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn call(push: &mut Push<Host>, name: &str, args: &[Value]) -> Result<Value, String> {
    let arg = |index: usize| args.get(index).cloned().unwrap_or(Value::Null);
    let fail = |error: bk_base::Error| error.to_string();
    Ok(match name {
        "register" => push.register(text(&arg(0)), &arg(1), &arg(2)).map(|()| Value::Null).map_err(fail)?,
        "setPrefs" => push.set_prefs(text(&arg(0)), &arg(1)).map(|()| Value::Null).map_err(fail)?,
        "unregister" => {
            push.unregister(text(&arg(0)));
            Value::Null
        }
        "setActivity" => push.set_activity(text(&arg(0)), &arg(1), &arg(2)).map(|()| Value::Null).map_err(fail)?,
        "setPresence" => {
            push.set_presence(text(&arg(0)), &arg(1), &arg(2));
            Value::Null
        }
        "heard" => {
            push.heard(text(&arg(0)));
            Value::Null
        }
        "forget" => {
            push.forget(text(&arg(0)));
            Value::Null
        }
        "wake" => push.wake(text(&arg(0)), arg(1) == Value::Bool(true)).into(),
        "notify" => {
            let options = arg(2);
            let expiration = options.at("expiration").as_i64().unwrap_or(900);
            push.notify(text(&arg(0)), &arg(1), options.truthy("urgent"), expiration, options.text("collapse")).into()
        }
        "teamJoin" => {
            push.team_join(&arg(0));
            Value::Null
        }
        "goalLetter" => push.goal_letter(&arg(0)).into(),
        "sealTest" => {
            let mut sealed = push.seal_test(text(&arg(0))).map_err(fail)?;
            if let Some(text) = sealed.text("sealed").map(str::to_owned) {
                sealed["sealed"] = unseal(&text, "botkins-card-v1");
            }
            sealed
        }
        "view" => push.view(text(&arg(0))).unwrap_or(Value::Null),
        "status" => push.status(),
        other => panic!("a call that is not known: {other}"),
    })
}

fn world_of(setup: &Value) -> World {
    let attention = setup
        .get("attention")
        .filter(|value| value.is_object())
        .map(|value| Attention { focused: value.yes("focused"), chat_id: value.text("chatId").map(str::to_owned) });
    World {
        devices: setup.list("devices").to_vec(),
        pushes: setup.object("pushes").map(|map| map.iter().map(|(id, record)| (id.clone(), record.clone())).collect()).unwrap_or_default(),
        team: setup.at("team").clone(),
        looks: setup.at("looks").clone(),
        name: setup.text("name").unwrap_or_default().to_owned(),
        relay_url: setup.text("relayUrl").unwrap_or_default().to_owned(),
        relay_enabled: setup.yes("relayEnabled"),
        keys: setup
            .object("keys")
            .map(|map| map.iter().filter(|(_, held)| **held == Value::Bool(true)).map(|(id, _)| id.clone()).collect())
            .unwrap_or_default(),
        snapshot: json!({}),
        attention,
        has_attention: setup.yes("hasAttention"),
        people: setup.yes("people"),
        changed: 0,
        now: START,
    }
}

fn advance(push: &mut Push<Host>, host: &Host, ms: i64) {
    let target = host.world().now + ms;
    while let Some(due) = push.due().filter(|due| *due <= target) {
        {
            let mut world = host.world();
            world.now = world.now.max(due);
        }
        push.tick();
    }
    host.world().now = target;
}

#[test]
fn worker_requests_go_to_the_originator_and_approvals_are_opened_in_the_app() {
    let record = json!({"token":"token","prefs":{"previews":true, "requests":true}});
    let host = Host(Arc::new(Mutex::new(world_of(&json!({
        "devices":[{"id":"a","kind":"phone"},{"id":"b","kind":"phone","memberId":"caller"},{"id":"c","kind":"phone","memberId":"invited"}],
        "pushes":{"a":record,"b":record,"c":record},
        "keys":{"a":true,"b":true,"c":true},"people":true
    })))));
    let mut push = Push::new(host.clone());
    push.start();
    let worker = json!({"parentBotId":"lead","jobId":"job"});
    host.world().snapshot = json!({
        "chats":[{"id":"chat","botId":"lead","people":["owner","caller","invited"]}],
        "requests":[
            {"id":"q","chatId":"chat","worker":worker,"askedBy":{"memberId":"caller"},"kind":"question",
                "title":"Enter your private API key", "choices":["private choice"], "questions":[{"prompt":"private passcode"}]},
            {"id":"p","chatId":"chat","worker":worker,"askedBy":{"memberId":"caller"},"kind":"permission","title":"private title","preview":"private command"}
        ]
    });
    push.soon();
    advance(&mut push, &host, 300);
    let mut received = Vec::new();
    for item in push.take_batches().iter().flatten() {
        let payload = opened(item);
        let envelope = payload.at("payload").at("b");
        let body = envelope.at("content");
        if body.text("k") == Some("request") {
            received.push((envelope.at("for").clone(), body.at("r").clone()));
            assert_eq!(body.at("q").text("k"), Some("open"));
            assert!(!body.to_string().contains("private"));
        }
    }
    assert_eq!(received, [(json!("a"), json!("q")), (json!("b"), json!("q")), (json!("a"), json!("p"))]);
}

#[test]
fn what_the_phones_are_told_matches_the_javascript() {
    let mut told = 0usize;
    let mut kinds: HashMap<String, usize> = HashMap::new();
    for case in common::load("push") {
        let name = case.text("name").unwrap_or_default().to_owned();
        let host = Host(Arc::new(Mutex::new(world_of(case.at("setup")))));
        let mut push = Push::new(host.clone());
        for (index, step) in case.list("steps").iter().enumerate() {
            let expected = &case.at("out").as_array().expect("the answers")[index];
            let mut ret = Value::Null;
            let mut err: Option<String> = None;
            match step.text("op").unwrap_or("call") {
                "state" => host.world().snapshot = common::taken(step.at("state")),
                "attention" => {
                    let value = step.get("value").filter(|value| value.is_object());
                    host.world().attention = value.map(|value| Attention { focused: value.yes("focused"), chat_id: value.text("chatId").map(str::to_owned) });
                }
                "start" => push.start(),
                "soon" => push.soon(),
                "advance" => advance(&mut push, &host, step.at("ms").as_i64().expect("ms")),
                _ => match call(&mut push, step.text("fn").expect("fn"), step.list("args")) {
                    Ok(value) => ret = value,
                    Err(error) => err = Some(error),
                },
            }
            let sends: Vec<Value> = push.take_batches().iter().map(|batch| Value::Array(batch.iter().map(opened).collect())).collect();
            for batch in &sends {
                for item in batch.as_array().into_iter().flatten() {
                    told += 1;
                    let kind =
                        item.at("payload").at("b").at("content").text("k").map_or_else(|| item.text("type").unwrap_or_default().to_owned(), str::to_owned);
                    *kinds.entry(kind).or_default() += 1;
                }
            }
            let at = format!("{name}, step {index}: {step}");
            assert!(
                common::same_json(expected.at("sends"), &Value::Array(sends.clone())),
                "{at}\n  sends differ at {}",
                common::first_difference(expected.at("sends"), &Value::Array(sends.clone()))
            );
            let pushes = host.world().pushes.clone();
            let theirs = expected.object("pushes").expect("the records");
            assert_eq!(theirs.len(), pushes.len(), "{at}: which phones have a record");
            for (id, record) in theirs {
                assert!(
                    pushes.get(id).is_some_and(|ours| common::same_json(record, ours)),
                    "{at}\n  record of {id} differs at {}",
                    common::first_difference(record, pushes.get(id).unwrap_or(&Value::Null))
                );
            }
            if step.has("fn") {
                assert!(common::same_json(expected.at("ret"), &ret), "{at}\n  answer\n  JavaScript: {}\n  Rust:       {ret}", expected.at("ret"));
            }
            assert_eq!(expected.text("err").map(str::to_owned), err, "{at}: the error");
            assert_eq!(expected.at("changed").as_i64(), Some(host.world().changed), "{at}: how often the phones were told");
        }
    }
    assert!(told > 2500, "the scenarios tell enough: {told}");
    for kind in ["request", "reply", "routine", "mention", "reminder", "task", "team", "goal-letter", "test", "liveactivity", "background"] {
        assert!(kinds.contains_key(kind), "{kind} is told in some scenario: {kinds:?}");
    }
    let _ = js::len("");
}
