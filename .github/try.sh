set -e
if [ "$RUNNER_OS" = Linux ]; then
  cargo fmt --all --check
  cargo clippy -p bk-plans --all-targets --locked -- -D warnings
fi
if [ "$RUNNER_OS" != Windows ]; then cargo test -p bk-plans --locked --no-fail-fast; fi

cd ../desktop
node --test test/copilot-notices.test.mjs
export PROOF="$(node -e 'console.log(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "bk-proof-")))')"

cat > zz-stage.mjs <<'JS'
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stageCopilot } from "./scripts/stage-app.mjs";

const { platform, arch } = process;
const name = `@microsoft/copilot-sdk-${platform}-${arch}`;
for (const kind of ["with", "without"]) {
  const folder = join(process.env.PROOF, kind);
  // "without" is what our packaging stages. "with" has GitHub's package as it comes.
  stageCopilot({ folder, modules: "node_modules", platform, arch });
  if (kind === "with") cpSync(join("node_modules", name), join(folder, "node_modules", name), { recursive: true });
  console.log(`staged ${kind}: ${readdirSync(join(folder, "node_modules", name, "prebuilds", `${platform}-${arch}`)).sort().join(" ")}`);
}
JS
node zz-stage.mjs

cd ../rust
cat > crates/bk-plans/tests/zz_shipped.rs <<'RS'
//! Written by a try run, not part of the tree: the runtime that ships, started as Botkins starts it, with and without
//! Microsoft's sign-in library, against a stand-in model on this computer and with no sign-in at all.
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_plans::{
    copilot_cli::Shipped,
    copilot_runtime::{Launch, Runtime},
};
use serde_json::{Value, json};

const REPLY: &str = "Hello from the stand-in.";

/// A model on 127.0.0.1 that answers every chat completion with one sentence and notes each path asked.
fn stand_in() -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let noted = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let noted = noted.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().expect("the stream"));
                let mut first = String::new();
                if reader.read_line(&mut first).unwrap_or(0) == 0 {
                    return;
                }
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                noted.lock().unwrap().push(first.split_whitespace().nth(1).unwrap_or("").to_owned());
                let asked: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let (kind, reply) = if asked["stream"] == true {
                    let chunk = |delta: Value, finish: Value| {
                        let choice = json!({ "index": 0, "delta": delta, "finish_reason": finish });
                        format!("data: {}\n\n", json!({ "id": "c1", "object": "chat.completion.chunk", "created": 0, "model": "made-up", "choices": [choice] }))
                    };
                    let text = chunk(json!({ "role": "assistant", "content": REPLY }), Value::Null);
                    ("text/event-stream", format!("{text}{}data: [DONE]\n\n", chunk(json!({}), json!("stop"))))
                } else {
                    let choice = json!({ "index": 0, "message": { "role": "assistant", "content": REPLY }, "finish_reason": "stop" });
                    let usage = json!({ "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 });
                    ("application/json", json!({ "id": "c1", "object": "chat.completion", "created": 0, "model": "made-up", "choices": [choice], "usage": usage }).to_string())
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len());
            });
        }
    });
    (port, seen)
}

/// Nothing of the computer's own: a home of its own, and no sign-in.
fn launch(program: &str, home: &Path) -> Launch {
    let mut env = BTreeMap::new();
    for name in ["PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    let own = home.display().to_string();
    for name in ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP"] {
        env.insert(name.to_owned(), own.clone());
    }
    Launch {
        file: program.to_owned(),
        base_directory: Some(home.join("copilot")),
        working_directory: Some(home.to_path_buf()),
        env,
        use_logged_in_user: false,
        lend: true,
        ..Launch::default()
    }
}

async fn create(runtime: &Runtime, port: u16) -> Result<String, String> {
    let params = json!({
        "model": "local/made-up",
        "inference": {
            "providers": [{ "name": "local", "type": "openai", "baseUrl": format!("http://127.0.0.1:{port}/v1"), "apiKey": "made-up", "wireApi": "completions" }],
            "models": [{ "id": "made-up", "provider": "local" }],
        },
        "github": { "capi": { "enabled": false }, "telemetryEnabled": false },
        "tools": { "availableTools": [] },
        "permissions": { "request": true },
    });
    let reply = runtime.call("session.create", Some(params)).await.map_err(|error| error.message)?;
    Ok(reply["sessionId"].as_str().unwrap_or("").to_owned())
}

/// What the runtime does from its start to its stop, in words.
async fn round(mark: &str, program: &str, home: &Path, port: u16, seen: &Mutex<Vec<String>>) -> Vec<String> {
    let mut said = Vec::new();
    let mut say = |line: String| {
        println!("{mark} {line}");
        said.push(line);
    };
    let runtime = match tokio::time::timeout(Duration::from_secs(60), Runtime::start(&launch(program, home))).await {
        Ok(Ok(runtime)) => runtime,
        Ok(Err(error)) => {
            say(format!("start: {}", error.message));
            return said;
        }
        Err(_) => {
            say("start: nothing within a minute".to_owned());
            return said;
        }
    };
    say("start: connected".to_owned());
    say(match runtime.status().await {
        Ok(status) => format!("status.get: version {}, protocol {}", status["version"], status["protocolVersion"]),
        Err(error) => format!("status.get: {}", error.message),
    });
    say(match runtime.auth_status().await {
        Ok(auth) => format!("auth.getStatus: isAuthenticated {}", auth["isAuthenticated"]),
        Err(error) => format!("auth.getStatus: {}", error.message),
    });
    say(match runtime.models().await {
        Ok(models) => format!("models.list: {} models", models.len()),
        Err(error) => format!("models.list: {}", error.message),
    });
    // A message answered by the stand-in, the runtime's requests handled by Botkins' own code.
    match create(&runtime, port).await {
        Err(error) => say(format!("session.create: {error}")),
        Ok(id) => {
            seen.lock().unwrap().clear();
            match runtime.call("session.send", Some(json!({ "sessionId": id, "prompt": "Say hello." }))).await {
                Err(error) => say(format!("session.send: {}", error.message)),
                Ok(_) => {
                    let mut answer = "none within a minute".to_owned();
                    for _ in 0..240 {
                        let reply = runtime.call("session.getMessages", Some(json!({ "sessionId": id }))).await.unwrap_or(Value::Null);
                        let events = reply["events"].as_array().cloned().unwrap_or_default();
                        if let Some(event) = events.iter().find(|event| matches!(event["type"].as_str(), Some("assistant.message" | "session.error"))) {
                            let words = event["data"]["content"].as_str().or(event["data"]["message"].as_str()).unwrap_or("");
                            answer = format!("{}: {words}", event["type"].as_str().unwrap_or(""));
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                    say(format!("message: {answer}"));
                    say(format!("stand-in was asked: {:?}", seen.lock().unwrap().iter().collect::<BTreeSet<_>>()));
                }
            }
        }
    }
    // The borrow, as a chat on the Copilot plan makes it: header names only.
    match create(&runtime, port).await {
        Err(error) => say(format!("session.create: {error}")),
        Ok(id) => say(match runtime.borrow(&id, Some("local/made-up")).await {
            Ok(lent) => format!("borrow: {} with {:?}", lent.url.replace(&port.to_string(), "PORT"), lent.headers.keys().collect::<Vec<_>>()),
            Err(error) => format!("borrow: {}", error.message),
        }),
    }
    runtime.stop().await;
    say(format!("stop: stopped {}", runtime.is_closed()));
    said
}

#[tokio::test(flavor = "multi_thread")]
async fn the_shipped_runtime_answers_without_microsofts_sign_in_library() {
    let proof = PathBuf::from(std::env::var("PROOF").expect("PROOF"));
    let (port, seen) = stand_in();
    let mut told = Vec::new();
    for kind in ["with", "without"] {
        let program = Shipped::in_modules(&proof.join(kind).join("node_modules/@microsoft")).expect("the runtime").program(None).expect("it can be run");
        let home = tempfile::tempdir().expect("a home");
        let mut said = Vec::new();
        for turn in ["first start", "after a restart"] {
            said.extend(round(&format!("[{kind}, {turn}]"), &program, home.path(), port, &seen).await);
        }
        told.push(said);
    }
    assert_eq!(told[0], told[1], "the same with and without the files");
    let answered = told[1].iter().filter(|line| line.as_str() == format!("message: assistant.message: {REPLY}")).count();
    assert_eq!(answered, 2, "answered on the first start and after the restart");
}
RS
proof=0
cargo test -p bk-plans --locked --test zz_shipped -- --nocapture || proof=1

cd ../desktop
cat > zz-switch.mjs <<'JS'
// What the real runtime says when a client asks it for its Microsoft sign-in. Never with the library and the switch off:
// that would try to show a sign-in window.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { platform, arch } = process;
const program = (kind) => join(process.env.PROOF, kind, "node_modules/@microsoft", `copilot-sdk-${platform}-${arch}`, "prebuilds", `${platform}-${arch}`, "copilot-runtime" + (platform === "win32" ? ".exe" : ""));

async function ask(kind, off) {
  const home = mkdtempSync(join(tmpdir(), "bk-switch-"));
  const system = Object.fromEntries(["PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  const own = Object.fromEntries(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP"].map((name) => [name, home]));
  const env = { ...system, ...own, COPILOT_HOME: join(home, "copilot"), ...(off && { COPILOT_ENTRA_DISABLE_ONEAUTH: "1" }) };
  const child = spawn(program(kind), ["--headless", "--no-auto-update", "--stdio", "--no-auto-login"], { env, cwd: home, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  const send = (message) => {
    const body = JSON.stringify(message);
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  let buffered = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      const head = buffered.indexOf("\r\n\r\n");
      if (head < 0) return;
      const length = Number(/content-length:\s*(\d+)/i.exec(buffered.subarray(0, head).toString())?.[1] ?? 0);
      if (buffered.length < head + 4 + length) return;
      const message = JSON.parse(buffered.subarray(head + 4, head + 4 + length).toString());
      buffered = buffered.subarray(head + 4 + length);
      if (message.method && message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } });
      else waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve) => {
      const n = ++id;
      const timer = setTimeout(() => resolve({ error: { message: "no answer in 30 s" } }), 30000);
      waiting.set(n, (message) => (clearTimeout(timer), resolve(message)));
      send({ jsonrpc: "2.0", id: n, method, params });
    });
  await call("connect", { supportedTaskKinds: ["agent", "client", "shell"], entra: { clientId: "00000000-0000-0000-0000-000000000000" } });
  const session = (await call("session.create", { tools: { availableTools: [] }, permissions: { request: true } })).result?.sessionId;
  let reply = await call("session.accounts.login.begin", { sessionId: session, kind: "entra" });
  if (reply.result?.flowId) reply = await call("session.accounts.login.advance", { sessionId: session, flowId: reply.result.flowId });
  const still = child.exitCode === null ? "still running" : `ended with ${child.exitCode}`;
  console.log(`[${kind}, switch ${off ? "on" : "off"}] Microsoft sign-in: ${reply.error ? reply.error.message : JSON.stringify(reply.result).slice(0, 300)} (${still})`);
  child.kill();
}
for (const [kind, off] of [["without", true], ["without", false], ["with", true]]) await ask(kind, off);
JS
node zz-switch.mjs
cd "$PROOF"
for file in */node_modules/@microsoft/copilot-sdk-*/prebuilds/*/runtime.node; do
  echo "$file: $(grep -a -c 'disabled by COPILOT_ENTRA_DISABLE_ONEAUTH' "$file") line(s) with the switch's own message"
done
exit $proof
