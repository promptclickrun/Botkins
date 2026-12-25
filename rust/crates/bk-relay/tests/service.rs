//! What the push service does with the relay's answers, against the JavaScript: the signed post, the batches, what each status makes of a
//! phone's record, the sentences a failure ends in, `test` and `updateAvailable`. Scenarios: tests/gen/service.mjs.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bk_base::{Json, Value, json};
use bk_relay::net::{Answer, Call, Net, Reply, Unreached};
use bk_relay::push::service::PushService;
use bk_relay::push::{Item, Push, PushHost};
use bk_team::relay_key::RelayKey;
use ring::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};

const NOW: i64 = 1_795_200_000_000;

fn key() -> RelayKey {
    let seed = [7u8; 32];
    let pair = Ed25519KeyPair::from_seed_unchecked(&seed).expect("a seed");
    RelayKey { public_key: URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()), private_key: URL_SAFE_NO_PAD.encode(seed) }
}

fn device_key(id: &str) -> Vec<u8> {
    let mut key = format!("device-{id}").into_bytes();
    key.resize(32, b'k');
    key
}

#[derive(Default)]
struct World {
    pushes: HashMap<String, Value>,
    relay_url: String,
    relay_enabled: bool,
    no_keys: bool,
    changed: usize,
    logs: Vec<String>,
}

#[derive(Clone)]
struct Host(Arc<Mutex<World>>);

impl Host {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl PushHost for Host {
    fn devices(&self) -> Vec<Value> {
        vec![
            json!({"id": "a", "name": "Maya's iPhone", "kind": "phone"}),
            json!({"id": "b", "name": "iPad", "kind": "phone"}),
            json!({"id": "c", "name": "Second phone", "kind": "phone"}),
            json!({"id": "d", "name": "Ana's phone", "kind": "phone", "memberId": "ana"}),
        ]
    }
    fn push(&self, device_id: &str) -> Option<Value> {
        self.world().pushes.get(device_id).cloned()
    }
    fn set_push(&self, device_id: &str, record: Option<Value>) -> bool {
        let mut world = self.world();
        if !["a", "b", "c", "d"].contains(&device_id) || world.pushes.get(device_id) == record.as_ref() {
            return false;
        }
        match record {
            Some(record) => world.pushes.insert(device_id.to_owned(), record),
            None => world.pushes.remove(device_id),
        };
        true
    }
    fn relay_key(&self) -> RelayKey {
        key()
    }
    fn team(&self) -> Value {
        json!({})
    }
    fn name(&self) -> String {
        "Maya's Mac".to_owned()
    }
    fn device_key(&self, device_id: &str) -> Option<Vec<u8>> {
        (!self.world().no_keys).then(|| device_key(device_id))
    }
    fn relay_url(&self) -> String {
        self.world().relay_url.clone()
    }
    fn relay_enabled(&self) -> bool {
        self.world().relay_enabled
    }
    fn snapshot(&self) -> Value {
        json!({})
    }
    fn changed(&self) {
        self.world().changed += 1;
    }
    fn log(&self, line: &str) {
        self.world().logs.push(line.to_owned());
    }
    fn now(&self) -> i64 {
        NOW
    }
}

/// The relay: answers from a script and writes down what it was sent.
#[derive(Default)]
struct Relay {
    script: Mutex<Vec<Value>>,
    posts: Mutex<Vec<Value>>,
}

impl Net for Relay {
    fn send(&self, call: Call) -> Reply<'_> {
        Box::pin(async move {
            let body: Value = serde_json::from_slice(call.body.as_deref().unwrap_or_default()).expect("a JSON body");
            let sends_text = body.text("sends").expect("sends").to_owned();
            let sends: Vec<Value> = serde_json::from_str(&sends_text).expect("a list");
            // The signature must be the relay's key over the text that was sent.
            let signed = format!("botkins-push-v1:{}:{sends_text}", body.at("time"));
            let public = URL_SAFE_NO_PAD.decode(body.text("key").expect("key")).expect("a key");
            let signature = URL_SAFE_NO_PAD.decode(body.text("sig").expect("sig")).expect("a signature");
            UnparsedPublicKey::new(&ED25519, public).verify(signed.as_bytes(), &signature).expect("a good signature");
            let unsealed = |item: &Value| item.at("payload").text("b").is_some_and(|b| b != "c2VhbGVk");
            let any_sealed = sends.iter().any(unsealed);
            let sends: Vec<Value> = sends
                .into_iter()
                .map(|mut item| {
                    if unsealed(&item) {
                        item["payload"]["b"] = json!("SEALED");
                    }
                    item
                })
                .collect();
            let headers: serde_json::Map<String, Value> = call.headers.iter().map(|(name, value)| (name.clone(), json!(value))).collect();
            self.posts.lock().unwrap_or_else(PoisonError::into_inner).push(json!({
                "url": call.url, "method": call.method, "headers": headers, "key": body.at("key"), "time": body.at("time"),
                "sig": if any_sealed { json!("SIG") } else { body.at("sig").clone() }, "sends": sends,
            }));
            let next = {
                let mut script = self.script.lock().unwrap_or_else(PoisonError::into_inner);
                if script.is_empty() { None } else { Some(script.remove(0)) }
            };
            let count = body.at("sends").as_str().map_or(0, |_| serde_json::from_str::<Vec<Value>>(&sends_text).map_or(0, |list| list.len()));
            let Some(next) = next else {
                return Ok(Answer { status: 200, body: serde_json::to_vec(&json!({"results": vec![json!({"status": 200}); count]})).expect("JSON") });
            };
            if next.yes("throws") {
                return Err(Unreached);
            }
            let status = next.whole("status").unwrap_or(200) as u16;
            let text = if let Some(text) = next.text("text") {
                text.as_bytes().to_vec()
            } else if next.has("json") {
                serde_json::to_vec(next.at("json")).expect("JSON")
            } else if next.has("results") {
                serde_json::to_vec(&json!({"results": next.at("results")})).expect("JSON")
            } else {
                serde_json::to_vec(&json!({"results": vec![json!({"status": 200}); count]})).expect("JSON")
            };
            Ok(Answer { status, body: text })
        })
    }
}

async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn the_service_posts_and_settles_as_the_javascript_does() {
    let cases = common::load("service");
    let mut posted = 0;
    for case in &cases {
        let setup = case.at("setup");
        let host = Host(Arc::new(Mutex::new(World {
            pushes: setup.object("pushes").map(|map| map.iter().map(|(id, record)| (id.clone(), record.clone())).collect()).unwrap_or_default(),
            relay_url: setup.text("relayUrl").unwrap_or_default().to_owned(),
            relay_enabled: setup.yes("relayEnabled"),
            no_keys: setup.yes("noKeys"),
            ..World::default()
        })));
        let relay = Arc::new(Relay { script: Mutex::new(case.list("fetch").to_vec()), posts: Mutex::default() });
        let service = PushService::start(Push::new(host.clone()), relay.clone());
        for (index, step) in case.list("steps").iter().enumerate() {
            relay.posts.lock().unwrap_or_else(PoisonError::into_inner).clear();
            host.world().logs.clear();
            let answer: Result<Value, String> = match step.text("op").unwrap_or_default() {
                "send" => {
                    let items = step.list("items").iter().cloned().map(Item::plain).collect();
                    service.send(items, step.yes("loud")).await.map(Value::Array).map_err(|error| error.to_string())
                }
                "test" => service.test(step.text("device").unwrap_or_default()).await.map(|()| Value::Null).map_err(|error| error.to_string()),
                "update" => {
                    let told = service.update_available(step.at("version"));
                    if let Some(device) = step.text("unregister") {
                        host.set_push(device, None);
                    }
                    Ok(json!(told))
                }
                other => panic!("unknown step {other}"),
            };
            settle().await;
            let want = &case.list("out")[index];
            let (ret, err) = match &answer {
                Ok(value) => (value.clone(), None),
                Err(error) => (Value::Null, Some(error.clone())),
            };
            let world = host.world();
            let mut pushes = serde_json::Map::new();
            let mut ids: Vec<&String> = world.pushes.keys().collect();
            ids.sort();
            for id in ids {
                pushes.insert(id.clone(), world.pushes[id].clone());
            }
            let got = {
                let mut entry = json!({
                    "posts": relay.posts.lock().unwrap_or_else(PoisonError::into_inner).clone(),
                    "logs": world.logs,
                    "pushes": Value::Object(pushes),
                    "changed": world.changed,
                    "ret": ret,
                });
                if let Some(err) = err {
                    entry["err"] = json!(err);
                }
                entry
            };
            posted += got.list("posts").len();
            // The sealed bytes of the JavaScript's own results differ; the results of `send` are the relay's words.
            assert!(
                common::same_json(&sorted(want), &sorted(&got)),
                "{} step {index}\n  at {}\n  JavaScript: {want}\n  Rust:       {got}",
                case.at("name"),
                common::first_difference(&sorted(want), &sorted(&got))
            );
        }
        service.dispose();
    }
    assert!(posted >= 50, "{posted} posts");
}

/// Keys in alphabetical order, so the comparison does not depend on how a record was built.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| (key.clone(), sorted(&map[key]))).collect())
        }
        Value::Array(list) => Value::Array(list.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

/// The service looks through the open chats whenever something changed, and whoever wants to tell it something waits for that look.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn others_are_answered_while_it_looks() {
    let relay = Arc::new(Relay { script: Mutex::default(), posts: Mutex::default() });
    let service = PushService::new(Push::new(Host(Arc::default())), relay);
    let (begins, mut began) = tokio::sync::mpsc::unbounded_channel();
    let (answered, answers) = std::sync::mpsc::channel();
    let looks = tokio::spawn(async move {
        service.with(|_| {
            let _ = begins.send(());
            answers.recv_timeout(std::time::Duration::from_secs(5)).is_ok()
        })
    });
    began.recv().await.unwrap();
    // A single thread answers, and it is the one that looks.
    let _ = tokio::spawn(async move { answered.send(()) }).await;
    assert!(looks.await.unwrap(), "nobody was answered");
}
