//! Replays the steps tests/http.mjs ran against the real JavaScript server: the same requests against
//! this crate's listener, and the same status, semantic headers and bodies expected.

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Json, Map, Value, json};
use bk_inbox::{
    principals::{Actor, Clock, Principals},
    service::{InboxService, ServiceOptions},
    transport::{ListenOptions, listen},
};
use regex::Regex;

const BASE: i64 = 1_800_000_000_000;
const SEMANTIC: [&str; 6] = ["content-type", "cache-control", "allow", "www-authenticate", "vary", "x-accel-buffering"];

fn golden() -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/http.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

fn expand(value: &Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.iter().map(expand).collect()),
        Value::Object(map) if map.len() == 1 && map.contains_key("$repeat") => {
            let pair = map.at("$repeat").as_array().cloned().unwrap_or_default();
            Value::String(pair[0].as_str().unwrap_or_default().repeat(pair[1].as_u64().unwrap_or(0) as usize))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect()),
        other => other.clone(),
    }
}

struct Run {
    port: u16,
    client: reqwest::Client,
    names: HashMap<String, String>,
    seen: HashMap<String, usize>,
    kinds: HashMap<&'static str, usize>,
    fill: Regex,
    ids: Vec<(Regex, &'static str)>,
}

impl Run {
    fn fill(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(
                self.fill
                    .replace_all(text, |found: &regex::Captures<'_>| self.names.get(&found[1]).cloned().unwrap_or_else(|| found[0].to_owned()))
                    .into_owned(),
            ),
            Value::Array(list) => Value::Array(list.iter().map(|item| self.fill(item)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), self.fill(item))).collect()),
            other => other.clone(),
        }
    }

    /// Ids are random, so they are named by the order they first show up.
    fn normalize(&mut self, text: &str) -> String {
        let mut out = Regex::new(r"127\.0\.0\.1:\d+").expect("a pattern").replace_all(text, "127.0.0.1:PORT").into_owned();
        for (pattern, kind) in self.ids.clone() {
            let (seen, kinds) = (&mut self.seen, &mut self.kinds);
            out = pattern
                .replace_all(&out, |found: &regex::Captures<'_>| {
                    let key = format!("{kind}:{}", &found[0]);
                    let number = *seen.entry(key).or_insert_with(|| {
                        let count = kinds.entry(kind).or_insert(0);
                        *count += 1;
                        *count
                    });
                    format!("<{kind}#{number}>")
                })
                .into_owned();
        }
        out
    }

    fn request(&self, step: &Value) -> reqwest::RequestBuilder {
        let method = reqwest::Method::from_bytes(step.text("method").unwrap_or("POST").as_bytes()).expect("a method");
        let mut request = self.client.request(method, format!("http://127.0.0.1:{}{}", self.port, step.text("path").unwrap_or("/")));
        for (name, value) in step.at("headers").as_object().into_iter().flatten() {
            request = request.header(name.as_str(), value.as_str().unwrap_or_default());
        }
        match step.get("body") {
            None => request,
            Some(body) => match body.get("raw").and_then(Value::as_str) {
                Some(raw) if body.as_object().is_some_and(|map| map.len() == 1) => request.body(raw.to_owned()),
                _ => request.body(serde_json::to_string(&expand(body)).expect("JSON")),
            },
        }
    }

    fn keep(&mut self, step: &Value, shaped: &Value) {
        for (name, path) in step.at("save").as_object().into_iter().flatten() {
            let found = path.as_str().unwrap_or_default().split('.').try_fold(shaped, |value, key| value.get(key));
            if let Some(found) = found {
                self.names.insert(name.clone(), found.as_str().map_or_else(|| found.to_string(), str::to_owned));
            }
        }
    }

    async fn http(&mut self, raw: &Value) -> Value {
        let step = self.fill(raw);
        let response = self.request(&step).send().await.expect("an answer");
        let status = response.status().as_u16();
        let mut headers = Map::new();
        for name in SEMANTIC {
            if let Some(value) = response.headers().get(name) {
                headers.insert(name.into(), json!(value.to_str().unwrap_or_default()));
            }
        }
        if response.headers().get("connection").is_some_and(|value| value == "close") {
            headers.insert("connection".into(), json!("close"));
        }
        let is_json = response.headers().get("content-type").and_then(|value| value.to_str().ok()).is_some_and(|kind| kind.starts_with("application/json"));
        let text = response.text().await.expect("a body");
        let body = if text.is_empty() {
            Value::Null
        } else if is_json {
            serde_json::from_str(&text).expect("JSON")
        } else {
            json!(text)
        };
        self.keep(raw, &json!({"status": status, "body": body}));
        json!({"status": status, "headers": headers, "body": body})
    }

    async fn stream(&mut self, raw: &Value) -> Value {
        let step = self.fill(raw);
        let mut headers = Map::new();
        let auth = format!("Bearer {}", self.names.get(&format!("TOKEN_{}", raw.text("name").unwrap_or_default())).cloned().unwrap_or_default());
        let mut request = self
            .client
            .post(format!("http://127.0.0.1:{}{}", self.port, step.text("path").unwrap_or("/")))
            .header("content-type", "application/json")
            .header("authorization", auth);
        request = request.body(serde_json::to_string(&expand(step.at("body"))).expect("JSON"));
        let mut response = request.send().await.expect("an answer");
        let status = response.status().as_u16();
        for name in SEMANTIC {
            if let Some(value) = response.headers().get(name) {
                headers.insert(name.into(), json!(value.to_str().unwrap_or_default()));
            }
        }
        let wanted = raw.at("frames").as_u64().unwrap_or(1) as usize;
        let track = raw.get("taskFrom").is_some();
        let mut frames: Vec<Value> = Vec::new();
        let mut buffer = String::new();
        let during: Vec<Value> = raw.list("during").to_vec();
        let mut done: Vec<Value> = Vec::new();
        let mut pending = status == 200 && !during.is_empty();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let delay = tokio::time::sleep(Duration::from_millis(150));
        tokio::pin!(delay);
        loop {
            if frames.len() >= wanted {
                break;
            }
            tokio::select! {
                () = &mut delay, if pending => {
                    pending = false;
                    for next in &during {
                        let result = self.http(next).await;
                        done.push(result);
                    }
                }
                chunk = response.chunk() => {
                    let Ok(Some(chunk)) = chunk else { break };
                    buffer.push_str(&String::from_utf8_lossy(&chunk));
                    while let Some(end) = buffer.find("\n\n") {
                        let block: String = buffer.drain(..end + 2).collect();
                        let mut frame = Map::new();
                        for line in block.trim_end_matches('\n').split('\n') {
                            let Some((key, value)) = line.split_once(':') else { continue };
                            let value = value.trim_start();
                            frame.insert(key.into(), if key == "data" { serde_json::from_str(value).expect("JSON") } else { json!(value) });
                        }
                        let frame = Value::Object(frame);
                        if track && !self.names.contains_key("STREAMED") && let Some(id) = frame.at("data").at("result").text("id") {
                            self.names.insert("STREAMED".into(), id.to_owned());
                        }
                        frames.push(frame);
                    }
                }
                () = tokio::time::sleep_until(deadline) => break,
            }
        }
        if pending {
            for next in &during {
                let result = self.http(next).await;
                done.push(result);
            }
        }
        json!({"status": status, "headers": headers, "frames": frames, "during": done})
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_listener_answers_as_the_javascript_server_does() {
    let dir = tempfile::tempdir().expect("a folder");
    let now: Clock = Arc::new(|| BASE);
    let principals = Principals::open(dir.path(), now.clone()).expect("principals");
    let service = InboxService::open(ServiceOptions {
        data_dir: dir.path().to_path_buf(),
        principals: principals.clone(),
        bot_name: Arc::new(|id| (id == "pip").then(|| "Pip".to_owned())),
        chat_access: None,
        around: None,
        now,
    })
    .expect("the service");
    let listener = listen(ListenOptions {
        address: "127.0.0.1:0".parse().expect("an address"),
        principals: principals.clone(),
        service: Arc::new(service),
        bots: Arc::new(|| vec![("pip".to_owned(), "Pip".to_owned())]),
        purchases: None,
        extensions: Map::new(),
        webhooks: Some(HashMap::new()),
        client: None,
        dir: dir.path().to_path_buf(),
        peers: Some(Vec::new()),
    })
    .await
    .expect("a listener");
    let ids = [
        (r"bkx1\.xc_[0-9a-f]{24}\.[A-Za-z0-9_-]+", "token"),
        (r"bkinv1_[A-Za-z0-9_-]+", "code"),
        (r"agent_[0-9a-f]{32}", "agent"),
        (r"xc_[0-9a-f]{24}", "cred"),
        (r"xi_[0-9a-f]{20}", "inv"),
        (r"xr_[0-9a-f]{20}", "role"),
        (r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "uuid"),
    ];
    let mut run = Run {
        port: listener.port(),
        client: reqwest::Client::builder().no_proxy().build().expect("a client"),
        names: HashMap::new(),
        seen: HashMap::new(),
        kinds: HashMap::new(),
        fill: Regex::new(r"\$([A-Z_]+[A-Z])\b").expect("a pattern"),
        ids: ids.iter().map(|(pattern, kind)| (Regex::new(pattern).expect("a pattern"), *kind)).collect(),
    };
    for (at, entry) in golden().iter().enumerate() {
        let step = entry.at("step");
        let actual = match step.text("op").unwrap_or_default() {
            "invite" => {
                let options = step.get("overrides").map_or_else(|| json!({}), |overrides| json!({"overrides": overrides}));
                let (_, code) = principals.create_invitation(&options, &Actor::owner()).expect("an invitation");
                run.names.insert(format!("CODE_{}", step.text("name").unwrap_or_default()), code);
                Value::Null
            }
            "revoke" => {
                let id = run.names.get(&format!("PRINCIPAL_{}", step.text("name").unwrap_or_default())).cloned().unwrap_or_default();
                principals.revoke_principal(&id, &Actor::owner()).expect("a revocation");
                Value::Null
            }
            "stream" => {
                let result = run.stream(step).await;
                serde_json::from_str(&run.normalize(&result.to_string())).expect("JSON")
            }
            _ => {
                let result = run.http(step).await;
                serde_json::from_str(&run.normalize(&result.to_string())).expect("JSON")
            }
        };
        assert_eq!(actual.to_string(), entry.at("result").to_string(), "step {at}: {step}");
    }
    listener.close().await;
}
