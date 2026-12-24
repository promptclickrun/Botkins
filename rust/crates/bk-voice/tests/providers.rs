//! What is sent to each provider and what is made of the answer, against the JavaScript `Voice`
//! (`tests/golden/providers.json`, made by `tests/generate.mjs`). Nothing here reaches a network: the
//! provider is a script that hands out the answers in the file and writes down each request.

mod support;

use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
};

use base64::Engine as _;
use bk_base::{Json, JsonMut, Value, json::json};
use bk_core::BoxFuture;
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_voice::{
    digest::sha256_hex,
    live::{LiveRequest, Preview, PreviewRequest},
    net::{Body, Field, Http, Request, Response, Unreachable},
    providers::{Reading, Recording},
    voice::{Options, Voice},
};
use parking_lot::Mutex;
use support::{expand, load};

fn unb64(text: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(text).expect("a base64 text in the golden file")
}

/// A key store that wraps nothing: the file shows what is saved, as the JavaScript test's does.
struct Plain;

impl KeyStore for Plain {
    fn wrap(&self, text: &str) -> bk_base::Result<String> {
        Ok(text.to_owned())
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        Some(Secret::new(wrapped))
    }
}

/// The provider: answers in order, and keeps what it was asked.
#[derive(Default)]
struct Script {
    replies: Mutex<VecDeque<Value>>,
    seen: Mutex<Vec<Value>>,
    blobs: BTreeMap<String, Vec<u8>>,
}

fn shown(request: &Request) -> Value {
    let body = match &request.body {
        Body::Empty => json!("empty"),
        Body::Text(text) => json!({"text": text}),
        Body::Bytes(bytes) => json!({"bytes": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        Body::Form(form) => {
            let parts: Vec<Value> = form
                .0
                .iter()
                .map(|field| match field {
                    Field::Text { name, value } => json!({"name": name, "value": value}),
                    Field::File { name, file, mime, bytes } => json!({"name": name, "file": file, "type": mime, "size": bytes.len(), "sha": sha256_hex(bytes)}),
                })
                .collect();
            json!({"form": parts})
        }
    };
    let headers: Vec<Value> = request.headers.iter().map(|(name, value)| json!([name, value])).collect();
    json!({"method": request.method, "url": request.url, "headers": headers, "body": body})
}

impl Http for Script {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Unreachable>> {
        self.seen.lock().push(shown(&request));
        let reply = self.replies.lock().pop_front();
        let blobs = self.blobs.clone();
        Box::pin(async move {
            let reply = reply.ok_or(Unreachable)?;
            if reply.truthy("throw") {
                return Err(Unreachable);
            }
            let body = match reply.text("blob") {
                Some(name) => blobs.get(name).cloned().expect("a blob of the golden file"),
                None => reply.text("text").unwrap_or("").as_bytes().to_vec(),
            };
            let headers = reply
                .at("headers")
                .as_object()
                .map(|map| map.iter().map(|(name, value)| (name.to_lowercase(), value.as_str().unwrap_or("").to_owned())).collect())
                .unwrap_or_default();
            Ok(Response { status: reply.at("status").as_u64().unwrap_or(200) as u16, headers, body, complete: true })
        })
    }
}

fn recording(args: &Value, blobs: &BTreeMap<String, Vec<u8>>) -> Recording {
    let given = |name: &str| args.get(name).cloned();
    Recording {
        audio: blobs[args.text("audio").unwrap()].clone(),
        format: args.text("format").unwrap_or("").to_owned(),
        language: given("language"),
        fallback_local: args.truthy("fallbackLocal"),
        expect: given("expect"),
    }
}

fn live_request(args: &Value) -> LiveRequest {
    let given = |name: &str| args.get(name).cloned();
    LiveRequest {
        provider: given("provider"),
        sdp: given("sdp"),
        instructions: given("instructions"),
        voice: given("voice"),
        tools: given("tools"),
        first_message: given("firstMessage"),
        about: None,
        over: given("override"),
    }
}

fn preview_request(args: &Value) -> PreviewRequest {
    let given = |name: &str| args.get(name).cloned();
    PreviewRequest {
        provider: given("provider"),
        voice: given("voice"),
        text: given("text"),
        sdp: given("sdp"),
        id: given("id"),
        say: given("say"),
        stop: args.at("stop").as_bool() == Some(true),
        over: given("override"),
    }
}

/// A session's own id is random: it is `live-*` here, as in the golden file.
fn without_random_id(mut session: Value) -> Value {
    let random = session.text("id").is_some_and(|id| {
        id.len() == 17 && id.starts_with("live-") && id[5..].bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    });
    if random {
        session.put("id", "live-*");
    }
    session
}

fn reading(args: &Value) -> Reading {
    let given = |name: &str| args.get(name).cloned();
    Reading { text: args.at("text").clone(), voice: given("voice"), speed: given("speed"), over: given("override"), samples: args.truthy("samples") }
}

#[tokio::test(flavor = "multi_thread")]
async fn every_request_and_answer_matches_javascript() {
    let golden = load("providers");
    let blobs: BTreeMap<String, Vec<u8>> =
        golden.at("blobs").as_object().unwrap().iter().map(|(name, data)| (name.clone(), unb64(data.as_str().unwrap()))).collect();
    let keys = golden.at("keys");
    let mut checked = 0;
    for scenario in golden.at("scenarios").as_array().unwrap() {
        let input = scenario.at("in");
        let name = input.text("name").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let script = Arc::new(Script { blobs: blobs.clone(), ..Script::default() });
        let mut options = Options::new(dir.path(), script.clone());
        options.keys = Some(Arc::new(Plain));
        options.now = Arc::new(|| 1_700_000_000_000);
        let voice = Voice::new(options);
        for patch in input.at("patches").as_array().unwrap() {
            voice.set(patch).unwrap_or_else(|error| panic!("{name}: {}", error.message()));
        }
        for provider in input.at("keys").as_array().unwrap() {
            voice.set_key(provider, keys.at(provider.as_str().unwrap())).unwrap();
        }
        let calls = input.at("calls").as_array().unwrap();
        let wanted = scenario.at("out").at("calls").as_array().unwrap();
        for (number, (call, want)) in calls.iter().zip(wanted).enumerate() {
            let label = format!("{name} #{number} {}", call.text("op").unwrap());
            *script.replies.lock() = call.at("replies").as_array().unwrap().iter().cloned().collect();
            script.seen.lock().clear();
            let args = &expand(call.at("args"));
            let got: Result<Value, String> = match call.text("op").unwrap() {
                "transcribe" => voice.transcribe(recording(args, &blobs)).await.map(|text| json!({"text": text})).map_err(|error| error.message().to_owned()),
                "speak" => voice
                    .speak(reading(args))
                    .await
                    .map(|spoken| json!({"format": spoken.format, "size": spoken.audio.len(), "sha": sha256_hex(&spoken.audio)}))
                    .map_err(|error| error.message().to_owned()),
                "options" => {
                    voice.options(args.text("kind").unwrap(), args.at("provider"), args.get("model")).await.map_err(|error| error.message().to_owned())
                }
                "live" => voice.live(live_request(args)).await.map(without_random_id).map_err(|error| error.message().to_owned()),
                "previewLive" => voice
                    .preview_live(preview_request(args))
                    .await
                    .map(|done| match done {
                        Preview::Done(ok) => json!({"ok": ok}),
                        Preview::Webrtc { id, sdp } => json!({"kind": "webrtc", "id": id, "sdp": sdp}),
                        Preview::Audio { audio, format } => json!({"kind": "audio", "format": format, "size": audio.len(), "sha": sha256_hex(&audio)}),
                    })
                    .map_err(|error| error.message().to_owned()),
                "destination" => {
                    let done = voice.stt_destination(args.truthy("fallbackLocal"));
                    let target = if done.target.starts_with("sha256:") { "sha256:*".to_owned() } else { done.target };
                    Ok(json!({"provider": done.provider, "target": target}))
                }
                "set" => voice.set(args).map(|()| voice.settings()).map_err(|error| error.message().to_owned()),
                "setKey" => voice.set_key(args.at("provider"), args.at("key")).map(|()| voice.settings()).map_err(|error| error.message().to_owned()),
                other => panic!("{label}: an op the test doesn't know: {other}"),
            };
            match (got, want.text("error")) {
                (Ok(value), None) => assert_eq!(&value, want.at("value"), "{label}"),
                (Err(got), Some(want)) => assert_eq!(got, want, "{label}"),
                (Ok(value), Some(want)) => panic!("{label}: wanted the error {want:?}, got {value}"),
                (Err(got), None) => panic!("{label}: wanted {}, got the error {got:?}", want.at("value")),
            }
            assert_eq!(&Value::Array(script.seen.lock().clone()), want.at("requests"), "{label}: requests");
            checked += 1;
        }
        // The saved file: JavaScript's, with the same fields in the same order.
        let file = std::fs::read_to_string(dir.path().join("voice.json")).ok().map(|text| serde_json::from_str::<Value>(&text).unwrap());
        match (file, scenario.at("out").at("file")) {
            (Some(file), want) if !want.is_null() => assert_eq!(&file, want, "{name}: voice.json"),
            (None, want) => assert!(want.is_null(), "{name}: no voice.json"),
            (Some(_), _) => panic!("{name}: a voice.json that JavaScript did not write"),
        }
        voice.close();
    }
    assert!(checked > 225, "only {checked} calls checked");
}
