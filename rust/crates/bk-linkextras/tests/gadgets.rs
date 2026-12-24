//! The gadget scenarios of `mobile/tests/gadget.test.ts` that are the computer's side: introduction, settings,
//! Wi-Fi, a recording in pieces and a reply read aloud.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bk_base::{Error, Json, Result, Value, json};
use bk_core::BoxFuture;
use bk_linkextras::{GadgetHost, Gadgets, Spoken, wav_from_pcm};
use parking_lot::Mutex;

#[derive(Default)]
struct Host {
    devices: Mutex<Vec<Value>>,
    chats: Mutex<HashMap<String, Value>>,
    bots: Vec<Value>,
    heard: Mutex<Vec<(usize, Option<String>)>>,
    said: Mutex<Vec<String>>,
    version: AtomicU64,
    no_speech: bool,
}

fn tone(seconds: f64, rate: u32) -> Vec<u8> {
    let count = (seconds * f64::from(rate)) as usize;
    (0..count).flat_map(|i| (((i as f64 * 0.05).sin() * 8000.0) as i16).to_le_bytes()).collect()
}

impl GadgetHost for Host {
    fn device(&self, id: &str) -> Option<Value> {
        self.devices.lock().iter().find(|device| device.text("id") == Some(id)).cloned()
    }
    fn devices(&self) -> Vec<Value> {
        self.devices.lock().clone()
    }
    fn set_gadget(&self, id: &str, patch: &Value) {
        let mut devices = self.devices.lock();
        let Some(device) = devices.iter_mut().find(|device| device.text("id") == Some(id)) else { return };
        let mut gadget = device.at("gadget").as_object().cloned().unwrap_or_default();
        for (key, value) in patch.as_object().into_iter().flatten() {
            if value.is_null() || value.as_str() == Some("") {
                gadget.shift_remove(key);
            } else {
                gadget.insert(key.clone(), value.clone());
            }
        }
        device.as_object_mut().expect("an object").insert("gadget".into(), Value::Object(gadget));
    }
    fn part(&self, name: &str) -> Option<Value> {
        match name {
            "bots" => Some(Value::Array(self.bots.clone())),
            "meta" => Some(json!({ "app": "Botkins", "version": "1", "name": "Mac", "capabilities": ["gadgets-v1", "avatar-generation-v2", "x"] })),
            "voice" if self.no_speech => Some(json!({ "stt": { "provider": "device" }, "tts": { "provider": "device" } })),
            "voice" => Some(json!({ "stt": { "provider": "openai" }, "tts": { "provider": "openai" } })),
            _ => None,
        }
    }
    fn chat(&self, id: &str) -> Option<Value> {
        self.chats.lock().get(id).cloned()
    }
    fn bot_exists(&self, id: &str) -> bool {
        self.bots.iter().any(|bot| bot.text("id") == Some(id))
    }
    fn create_chat(&self, bot: &str, _person: &str) -> BoxFuture<Result<Value>> {
        let id = format!("chat-{}", self.chats.lock().len() + 1);
        self.chats.lock().insert(id.clone(), json!({ "id": id.clone(), "botId": bot, "title": "Chat", "messages": [] }));
        Box::pin(async move { Ok(Value::String(id)) })
    }
    fn send(&self, chat: &str, text: &str, _busy: bool, _person: &str) -> BoxFuture<Result<()>> {
        let mut chats = self.chats.lock();
        if let Some(messages) =
            chats.get_mut(chat).and_then(|chat| chat.as_object_mut()).and_then(|chat| chat.get_mut("messages")).and_then(Value::as_array_mut)
        {
            messages.push(json!({ "role": "user", "text": text }));
            messages.push(json!({ "role": "assistant", "text": "Here is the plan for the launch week. First we write the notes. Then we ship it on Friday." }));
        }
        Box::pin(async { Ok(()) })
    }
    fn transcribe(&self, wav: Vec<u8>, language: Option<String>) -> BoxFuture<Result<String>> {
        self.heard.lock().push((wav.len(), language));
        let refuse = self.no_speech;
        Box::pin(async move { if refuse { Err(Error::new("This computer does its own speech.")) } else { Ok("Plan the launch week".to_owned()) } })
    }
    fn speak(&self, text: &str, _bot: Option<&str>) -> BoxFuture<Result<Spoken>> {
        self.said.lock().push(text.to_owned());
        // One second for each 20 characters, at 24 kHz.
        let audio = wav_from_pcm(&tone(text.chars().count() as f64 / 20.0, 24_000), 24_000);
        Box::pin(async move { Ok(Spoken { format: "wav".into(), audio }) })
    }
    fn add_device(&self, name: &str, key: &[u8]) -> Result<Value> {
        let id = format!("dev-{}", self.devices.lock().len() + 1);
        let device = json!({ "id": id, "name": name, "platform": "esp32", "kind": "gadget", "publicKey": URL_SAFE_NO_PAD.encode(key) });
        self.devices.lock().push(device.clone());
        Ok(device)
    }
    fn remove_device(&self, id: &str) {
        self.devices.lock().retain(|device| device.text("id") != Some(id));
    }
    fn introduction(&self, device: &Value) -> Value {
        json!({ "deviceId": device.at("id").clone(), "serverId": "srv", "serverKey": "k", "name": "Mac", "hosts": [] })
    }
    fn draws(&self) -> bool {
        true
    }
    fn look_id(&self, look: &Value) -> Option<String> {
        Some(format!("look-{}", look.at("hue")))
    }
    fn svg(&self, look: &Value, pose: &str) -> Option<String> {
        Some(format!("<svg look={} pose={pose}/>", look.at("hue")))
    }
    fn next_version(&self) -> u64 {
        self.version.fetch_add(1, Ordering::SeqCst) + 1
    }
    fn devices_view(&self, _asking: &str) -> Value {
        Value::Array(self.devices())
    }
}

fn world(no_speech: bool) -> (Arc<Host>, Arc<Gadgets>) {
    let bots = vec![json!({ "id": "bot-mira", "name": "Mira", "look": { "hue": 1 } }), json!({ "id": "bot-quill", "name": "Quill", "look": { "hue": 2 } })];
    let host = Arc::new(Host { bots, no_speech, ..Host::default() });
    host.devices.lock().push(json!({ "id": "phone", "name": "Phone", "kind": "phone", "platform": "ios", "publicKey": "other" }));
    let gadgets = Gadgets::new(host.clone());
    (host, gadgets)
}

fn key(byte: u8) -> String {
    URL_SAFE_NO_PAD.encode([byte; 32])
}

fn failure(result: Result<Value>) -> String {
    result.expect_err("a refusal").message().to_owned()
}

fn gadget_part(gadgets: &Gadgets, device: &Value) -> Value {
    let view = gadgets.view(device);
    let (_, text, _) = view.parts.iter().find(|(name, _, _)| name == "gadget").expect("the gadget part").clone();
    serde_json::from_str(&text).expect("json")
}

#[tokio::test]
async fn a_gadget_is_introduced_and_found_again_by_its_key() {
    let (host, gadgets) = world(false);
    assert_eq!(failure(gadgets.add(&json!({ "publicKey": "AAAA" }))), "That isn't a gadget's key.");
    assert_eq!(failure(gadgets.add(&json!({ "publicKey": key(7), "botId": "bot-nobody" }))), "This bot no longer exists.");
    let intro = gadgets.add(&json!({ "publicKey": key(7), "botId": "bot-mira", "board": "esp32 (v2)" })).expect("introduced");
    let id = intro.text("deviceId").expect("an id").to_owned();
    let device = host.device(&id).expect("paired");
    assert_eq!(device.text("name"), Some("esp32 (v2)"));
    assert_eq!(device.at("gadget"), &json!({ "botId": "bot-mira", "board": "esp32 (v2)" }));
    // A key some phone paired with is not a gadget's to take.
    host.devices.lock().push(json!({ "id": "other", "name": "Other", "kind": "phone", "publicKey": key(5) }));
    assert_eq!(failure(gadgets.add(&json!({ "publicKey": key(5) }))), "That key belongs to another paired device.");
    // The owner sets something; set up again, it keeps it.
    gadgets.configure(&json!(id), &json!({ "volume": 35, "mic": "high", "botId": "bot-quill" })).expect("configured");
    let again = gadgets.add(&json!({ "publicKey": key(7) })).expect("introduced again");
    let kept = host.device(again.text("deviceId").expect("an id")).expect("paired");
    assert_eq!(kept.at("gadget").at("settings").at("volume"), &json!(35));
    assert_eq!(kept.at("gadget").at("settings").at("mic"), &json!("high"));
    assert_eq!(kept.at("gadget").text("botId"), Some("bot-quill"));
    assert_eq!(host.devices().iter().filter(|device| device.text("kind") == Some("gadget")).count(), 1);
}

#[tokio::test]
async fn the_owner_sets_settings_and_a_bad_value_changes_nothing() {
    let (host, gadgets) = world(false);
    let id = gadgets.add(&json!({ "publicKey": key(1), "botId": "bot-mira" })).expect("introduced").text("deviceId").expect("an id").to_owned();
    let device = host.device(&id).expect("paired");
    assert_eq!(
        gadget_part(&gadgets, &device).at("settings"),
        &json!({ "volume": 60, "mic": "normal", "mute": false, "brightness": 80, "dimAfter": 30, "offAfter": 300 })
    );
    gadgets.configure(&json!(id), &json!({ "volume": 35, "mic": "high", "dimAfter": 60 })).expect("configured");
    let device = host.device(&id).expect("paired");
    assert_eq!(
        gadget_part(&gadgets, &device).at("settings"),
        &json!({ "volume": 35, "mic": "high", "mute": false, "brightness": 80, "dimAfter": 60, "offAfter": 300 })
    );
    assert!(gadgets.configure(&json!(id), &json!({ "volume": 101, "brightness": 50 })).expect_err("refused").message().contains("Volume is from 0 to 100"));
    assert!(gadgets.configure(&json!(id), &json!({ "mic": "loud" })).expect_err("refused").message().contains("low, normal or high"));
    assert_eq!(host.device(&id).expect("paired").at("gadget").at("settings").at("brightness"), &Value::Null);
    assert!(gadgets.configure(&json!("nobody"), &json!({ "volume": 10 })).expect_err("refused").message().contains("no longer paired"));
    assert!(gadgets.configure(&json!("phone"), &json!({ "volume": 10 })).expect_err("refused").message().contains("no longer paired"));
    assert!(gadgets.configure(&json!(id), &json!({ "botId": "bot-nobody" })).expect_err("refused").message().contains("no longer exists"));
    // The person mutes it on the gadget itself.
    gadgets.set(&host.device(&id).expect("paired"), &json!({ "settings": { "mute": true } })).expect("set");
    assert_eq!(host.device(&id).expect("paired").at("gadget").at("settings").at("mute"), &json!(true));
    // A call that is not a gadget's.
    assert_eq!(gadgets.of(Some("phone")).expect_err("refused").message(), "Only a gadget can do that.");
}

#[tokio::test]
async fn wifi_and_restart_reach_the_gadget_once() {
    let (host, gadgets) = world(false);
    let id = gadgets.add(&json!({ "publicKey": key(2) })).expect("introduced").text("deviceId").expect("an id").to_owned();
    let device = host.device(&id).expect("paired");
    gadgets.hello(&device, &json!({ "board": "test", "wifi": { "network": "Home network", "saved": ["Home network", "Studio", "Home network"], "signal": -58, "password": "nope" } }));
    assert_eq!(
        host.device(&id).expect("paired").at("gadget").at("wifi"),
        &json!({ "network": "Home network", "saved": ["Home network", "Studio"], "signal": -58 })
    );
    assert_eq!(
        gadgets.queue_wifi(&json!(id), &json!({ "add": { "ssid": "Cabin", "password": "pine-needles-9" } })).expect("queued"),
        json!({ "queued": true })
    );
    let device = host.device(&id).expect("paired");
    let changes = gadget_part(&gadgets, &device).at("wifi").at("changes").clone();
    let change = changes.as_array().expect("changes")[0].clone();
    assert_eq!(change.at("add"), &json!({ "ssid": "Cabin", "password": "pine-needles-9" }));
    // The password is in no field the host keeps.
    assert!(!host.devices().iter().any(|device| device.to_string().contains("pine-needles-9")));
    gadgets.set(&device, &json!({ "wifiDone": [change.at("id").clone()] })).expect("set");
    assert_eq!(gadget_part(&gadgets, &device).at("wifi"), &Value::Null);
    gadgets.queue_wifi(&json!(id), &json!({ "forget": "Studio" })).expect("queued");
    assert_eq!(gadget_part(&gadgets, &device).at("wifi").at("changes").as_array().map(Vec::len), Some(1));
    assert!(
        gadgets
            .queue_wifi(&json!(id), &json!({ "add": { "ssid": "Cabin", "password": "short" } }))
            .expect_err("refused")
            .message()
            .contains("8 to 63 characters")
    );
    assert!(gadgets.queue_wifi(&json!(id), &json!({ "add": { "ssid": "", "password": "" } })).expect_err("refused").message().contains("network's name"));
    for ssid in ["a", "b", "c", "d"] {
        let _ = gadgets.queue_wifi(&json!(id), &json!({ "forget": ssid }));
    }
    assert_eq!(gadgets.pending_wifi(&id).len(), 4);
    assert!(gadgets.queue_wifi(&json!(id), &json!({ "forget": "e" })).expect_err("refused").message().contains("hasn't taken the last changes yet"));
    assert_eq!(gadgets.device_view(&host.device(&id).expect("paired")).at("wifiWaiting").as_array().map(Vec::len), Some(4));
    gadgets.restart(&json!(id)).expect("restarted");
    assert_eq!(gadgets.device_view(&host.device(&id).expect("paired")).at("restarting"), &json!(true));
    let restart = gadget_part(&gadgets, &device).text("restart").map(str::to_owned).expect("a restart");
    gadgets.set(&device, &json!({ "restarting": restart })).expect("set");
    assert_eq!(gadget_part(&gadgets, &device).at("restart"), &Value::Null);
}

#[tokio::test]
async fn a_recording_is_heard_once_and_the_reply_is_read_in_slices() {
    let (host, gadgets) = world(false);
    let id = gadgets.add(&json!({ "publicKey": key(3), "botId": "bot-mira" })).expect("introduced").text("deviceId").expect("an id").to_owned();
    let device = host.device(&id).expect("paired");
    gadgets.hello(&device, &json!({ "board": "test", "rate": 16000 }));
    let recording = tone(2.0, 16_000);
    let piece = recording.len() / 4;
    let mut last = Value::Null;
    for index in 0..4 {
        let mut input = json!({ "take": "t1", "rate": 16000, "audio": STANDARD.encode(&recording[index * piece..(index + 1) * piece]) });
        if index == 3 {
            input.as_object_mut().expect("an object").insert("last".into(), true.into());
        }
        last = gadgets.hear(&device, &input, "owner").await.expect("heard");
        if index < 3 {
            assert_eq!(last, json!({ "got": (index + 1) * piece }));
        }
    }
    assert_eq!(last.text("text"), Some("Plan the launch week"));
    // The computer's speech model got the whole of it, once.
    assert_eq!(host.heard.lock().clone(), vec![(recording.len() + 44, None)]);
    let device = host.device(&id).expect("paired");
    let part = gadget_part(&gadgets, &device);
    let reply = part.at("reply").clone();
    assert_eq!(part.text("phase"), Some("idle"));
    let parts = reply.at("parts").as_u64().expect("parts");
    let first = gadgets.speak(&device, &json!({ "reply": reply.at("id").clone(), "part": 0, "max": 8000 })).await.expect("spoken");
    assert_eq!(
        (first.at("from").as_u64(), first.at("rate").as_u64(), first.at("part").as_u64(), first.at("parts").as_u64()),
        (Some(0), Some(16_000), Some(0), Some(parts))
    );
    assert_eq!(STANDARD.decode(first.text("audio").expect("audio")).expect("base64").len(), 8000);
    let total = first.at("total").as_u64().expect("total") as usize;
    let mut whole = STANDARD.decode(first.text("audio").expect("audio")).expect("base64");
    let mut from = 8000;
    while from < total {
        let next = gadgets.speak(&device, &json!({ "reply": reply.at("id").clone(), "part": 0, "from": from, "max": 8000 })).await.expect("spoken");
        whole.extend(STANDARD.decode(next.text("audio").expect("audio")).expect("base64"));
        from += 8000;
    }
    assert_eq!(whole.len(), total);
    let first_text = host.said.lock()[0].clone();
    // One second for each 20 characters at 24 kHz, so two thirds as many samples at 16 kHz.
    let expected = ((((first_text.chars().count() as f64 / 20.0 * 24_000.0) as usize) * 16_000) / 24_000) * 2;
    assert_eq!(whole.len(), expected);
    let peak = whole.chunks(2).map(|pair| i16::from_le_bytes([pair[0], pair[1]]).unsigned_abs()).max().unwrap_or(0);
    assert!((6500..=8000).contains(&peak), "peak {peak}");
    // A part is made once however many slices are fetched, and the part after it is made ahead.
    assert_eq!(host.said.lock().iter().filter(|text| **text == first_text).count(), 1);
    assert!(failure(gadgets.speak(&device, &json!({ "reply": reply.at("id").clone(), "part": parts })).await).contains("no more to read"));
    assert!(failure(gadgets.speak(&device, &json!({ "reply": "chat-nope:0", "part": 0 })).await).contains("reply is gone"));
    assert_eq!(
        gadgets.speak(&device, &json!({ "reply": reply.at("id").clone(), "part": 0, "rate": 24000, "max": 2000 })).await.expect("spoken").at("rate"),
        &json!(24_000)
    );
    // A slip of the button, a recording given up, and a rate it can't take.
    assert!(
        failure(gadgets.hear(&device, &json!({ "take": "t2", "rate": 16000, "audio": STANDARD.encode(tone(0.1, 16_000)), "last": true }), "owner").await)
            .contains("too short")
    );
    gadgets.hear(&device, &json!({ "take": "t3", "rate": 16000, "audio": STANDARD.encode(tone(1.0, 16_000)) }), "owner").await.expect("kept");
    assert_eq!(gadgets.hear(&device, &json!({ "take": "t3", "cancel": true }), "owner").await.expect("cancelled"), json!({ "got": 0 }));
    assert!(failure(gadgets.hear(&device, &json!({ "take": "t4", "rate": 12345, "audio": "" }), "owner").await).contains("rate"));
    assert!(failure(gadgets.hear(&device, &json!({ "take": "bad name!", "rate": 16000, "audio": "" }), "owner").await).contains("no name"));
    assert!(failure(gadgets.hear(&device, &json!({ "take": "t5", "rate": 16000, "audio": "AA" }), "owner").await).contains("cut off"));
    assert_eq!(host.heard.lock().len(), 1, "nothing else was transcribed");
}

#[tokio::test]
async fn a_computer_with_no_speech_provider_says_so() {
    let (host, gadgets) = world(true);
    let id = gadgets.add(&json!({ "publicKey": key(4) })).expect("introduced").text("deviceId").expect("an id").to_owned();
    let device = host.device(&id).expect("paired");
    assert_eq!(gadget_part(&gadgets, &device).at("voice"), &json!({ "hear": false, "speak": false }));
    let input = json!({ "take": "t1", "rate": 16000, "audio": STANDARD.encode(tone(1.0, 16_000)), "last": true });
    assert!(failure(gadgets.hear(&device, &input, "owner").await).contains("does its own speech"));
    assert_eq!(failure(gadgets.say(&device, &json!("  "), "owner").await), "There was nothing to send.");
    assert_eq!(failure(gadgets.say(&device, &json!("x".repeat(8001)), "owner").await), "That is too long to send from a gadget.");
    // Faces: a pose the kit has, and one it doesn't.
    assert_eq!(gadgets.face(&device, &json!({ "pose": "ready" })).expect("a face").text("svg"), Some("<svg look=1 pose=ready/>"));
    assert_eq!(gadgets.face(&device, &json!({ "pose": "dance" })).expect_err("refused").message(), "That isn't a pose a Botkin takes.");
}
