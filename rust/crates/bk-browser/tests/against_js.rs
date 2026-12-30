//! The Rust engine and the JavaScript host's engine do the same steps on the same pages (a local server, real Chrome, headless, a
//! temporary profile) and must answer the same, word for word. Skipped on a computer without Chrome or without Node.
//!
//! The steps are `compare-script.json`; `compare.mjs` runs them on the JavaScript engine.

use std::time::Duration;
use std::{path::Path, process::Stdio, sync::Arc};

use bk_browser::engine::{EngineOptions, FixedSettings, NativeBrowserEngine};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const MAIN: &str = r#"<!doctype html>
<html><head><title>Botkins Browser Test</title></head><body>
<h1>Checkout Form</h1>
<button id="revert" onclick="document.querySelector('#name').value='Temporary';setTimeout(()=>document.querySelector('#name').value='Reset',45)">Revert</button>
<button id="route" onclick="history.pushState({}, '', '#other')">Route</button>
<button id="toggle" role="switch" aria-checked="false" aria-disabled="true" onclick="this.setAttribute('aria-checked','true')">Notify</button>
<button id="enable" onclick="setTimeout(()=>document.querySelector('#toggle').removeAttribute('aria-disabled'),120)">Enable</button>
<label for="name">Full Name</label>
<input id="name" type="text" aria-label="Full Name" />
<label for="plan">Plan</label>
<select id="plan" aria-label="Plan"><option value="free">Free</option><option value="pro">Pro</option></select>
<button id="go" type="button" onclick="
  const p = document.createElement('button');
  p.id = 'confirm';
  p.textContent = 'Confirm ' + document.getElementById('name').value + ' ' + document.getElementById('plan').value;
  document.body.appendChild(p);
">Continue</button>
<a href="/two">Second page</a>
<div style="height:3000px"></div>
</body></html>"#;

const LOGIN: &str = r#"<!doctype html><html><head><title>Sign in</title></head><body>
<form action="/two" method="post" onsubmit="return false">
<label for="em">Email</label><input id="em" name="email" type="email" autocomplete="username" aria-label="Email">
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" aria-label="Password">
<button type="submit">Sign in</button></form></body></html>"#;

const DIALOG: &str = r#"<!doctype html><html><head><title>Dialog</title></head><body>
<button id="alert" onclick="setTimeout(() => alert('Hello from the page'), 0)">Alert</button></body></html>"#;

const TWO: &str = "<!doctype html><title>Second</title><p>The second page</p><a href=\"/\">Home</a>";

async fn serve() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let address = listener.local_addr().expect("an address");
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 4096];
                let count = stream.read(&mut buffer).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buffer[..count]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let body = match path.split('?').next().unwrap_or("/") {
                    "/two" => TWO,
                    "/login" => LOGIN,
                    "/dialog" => DIALOG,
                    _ => MAIN,
                };
                let _ = stream
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            });
        }
    });
    format!("http://127.0.0.1:{}", address.port())
}

const VOLATILE: [&str; 9] = ["elapsedMs", "durationMs", "ms", "waitedMs", "path", "bytes", "at", "ts", "time"];

/// What changes from run to run, or between the engines, is left out (the same as `compare.mjs`).
fn normal(value: &Value, base: &str) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace(base, "{base}")),
        Value::Array(list) => Value::Array(list.iter().map(|held| normal(held, base)).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().filter(|(key, _)| !VOLATILE.contains(&key.as_str())).map(|(key, held)| (key.clone(), normal(held, base))).collect())
        }
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9e15 => json!(float as i64),
            _ => value.clone(),
        },
        other => other.clone(),
    }
}

fn resolve(value: &Value, base: &str, tab: Option<u64>, elements: &[Value]) -> Value {
    match value {
        Value::String(text) if text == "{tab}" => tab.map_or(Value::Null, |id| json!(id)),
        Value::String(text) if text.starts_with('@') => {
            let (role, name) = text[1..].split_once('|').unwrap_or(("", ""));
            let found = elements.iter().find(|element| element["role"] == role && element["name"] == name);
            found.and_then(|element| element["ref"].as_str()).map_or_else(|| json!("e-missing"), |reference| json!(reference))
        }
        Value::String(text) => Value::String(text.replace("{base}", base)),
        Value::Array(list) => Value::Array(list.iter().map(|held| resolve(held, base, tab, elements)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, held)| (key.clone(), resolve(held, base, tab, elements))).collect()),
        other => other.clone(),
    }
}

fn node() -> Option<String> {
    ["/opt/homebrew/opt/node@24/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        .iter()
        .find(|path| Path::new(path).exists())
        .map(|path| (*path).to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "historical comparison with the frozen JavaScript host; run the opt-in legacy reference audit"]
async fn the_rust_engine_answers_what_the_javascript_engine_answers() {
    let dir = tempfile::tempdir().expect("a folder");
    let engine = NativeBrowserEngine::new(EngineOptions {
        data_dir: Some(dir.path().to_path_buf()),
        settings: Arc::new(FixedSettings { display_mode: Some(json!("headless")), persist: false, ..FixedSettings::default() }),
        allow_private: true,
        idle_ms: Some(120_000),
        ..EngineOptions::default()
    });
    let Some(node) = node() else { return eprintln!("skipped: no Node on this computer") };
    if engine.executable().is_none() {
        return eprintln!("skipped: no Chrome on this computer");
    }
    let base = serve().await;
    let here = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let out = dir.path().join("js.json");
    let status = tokio::process::Command::new(node).arg(here.join("compare.mjs")).arg(&base).arg(&out).stdin(Stdio::null()).status().await.expect("node ran");
    assert!(status.success(), "the JavaScript engine's run failed");
    let js: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(&out).expect("its answers")).expect("JSON");
    let script: Value = serde_json::from_str(&std::fs::read_to_string(here.join("compare-script.json")).expect("the steps")).expect("JSON");
    let steps = script["steps"].as_array().expect("steps");
    assert_eq!(js.len(), steps.len());

    let (mut tab, mut elements) = (None::<u64>, Vec::<Value>::new());
    let mut wrong = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let args = resolve(&step["args"], &base, tab, &elements);
        let started = std::time::Instant::now();
        let answered = engine.call(step["name"].as_str().unwrap_or(""), &args, Some("chat-1"), None).await;
        if started.elapsed() > Duration::from_secs(3) {
            eprintln!("slow: step {index} {} took {:?}", step["name"], started.elapsed());
        }
        let got = match answered {
            Ok(value) => {
                if step["tab"] == true
                    && let Some(id) = value["tabId"].as_u64()
                {
                    tab = Some(id);
                }
                if step["refs"] == true {
                    elements = value["elements"].as_array().cloned().unwrap_or(elements);
                }
                json!({"ok": value})
            }
            Err(error) => json!({"error": error.message()}),
        };
        let got = normal(&got, &base);
        if got != js[index] {
            wrong.push(format!("step {index} {} {}\n  js:   {}\n  rust: {}", step["name"], args, js[index], got));
        }
    }
    engine.close().await;
    if let Some(path) = std::env::var_os("COMPARE_DUMP") {
        let _ = std::fs::write(path, serde_json::to_string_pretty(&js).unwrap_or_default());
    }
    assert!(wrong.is_empty(), "{} of {} steps differ:\n{}", wrong.len(), steps.len(), wrong.join("\n"));
}
