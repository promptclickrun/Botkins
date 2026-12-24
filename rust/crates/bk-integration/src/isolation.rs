//! Isolated chats on this host: [`bk_core::Isolation`] over `bk_team::isolation`'s per-turn container.
//!
//! Follows `isolatedReply` in desktop/desktop/team-isolation.mjs. The host supplies, narrowly, whether a
//! provider is switched on, how to reach it, and the container program to run. A turn always runs in the
//! container: a program that can't start is the person's "needs Docker", never a fallback. The conversation
//! is moved into the turn, not copied. The model is asked by `reqwest` with no redirects, a time limit and
//! a cap on what is read, and the turn follows the caller's cancellation or the dropping of the call by
//! stopping the container and asking for it to be removed. Nothing here is shared between turns but the
//! connection pool.

use std::{path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Result, Value, js, refuse};
use bk_core::{BoxFuture, Isolation, Workspace};
use bk_team::isolation::{Connection, KEYED_IDS, Models, NEEDS_MODEL, Turn, UNAVAILABLE, completion_url, reply_text, request_headers, run_isolated};
use reqwest::{
    Client,
    header::{HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
};
use serde_json::json;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// The most of a model's answer that is read. The text kept is 128000 characters, so this is generous.
pub const MAX_ANSWER_BYTES: usize = 2 * 1024 * 1024;
const CONNECT_WAIT: Duration = Duration::from_secs(10);
/// A model is given long to think, but not forever.
const MAX_WAIT: Duration = Duration::from_secs(600);
/// Headers the connection itself writes.
const FRAMING: [&str; 3] = ["host", "content-length", "transfer-encoding"];

/// Whether the provider with this id exists and is switched on.
pub type Enabled = Box<dyn Fn(&str) -> bool + Send + Sync>;
/// How to reach the provider with this id now; nothing when it has no connection.
pub type Connect = Box<dyn Fn(&str) -> Option<Connection> + Send + Sync>;

/// Answers for chats that are kept apart from the computer. Install it with `Registry::put_isolation`.
pub struct Isolated {
    host: Arc<Host>,
}

struct Host {
    enabled: Enabled,
    connect: Connect,
    program: PathBuf,
    http: Client,
}

impl Isolated {
    /// `program` is the container program the host chose (`docker`, or the person's path to it); `enabled` and
    /// `connection` are asked for each turn, so a provider switched off or changed takes effect at once. The
    /// system's proxy settings apply, as they do to the gateway.
    pub fn new(
        program: impl Into<PathBuf>,
        enabled: impl Fn(&str) -> bool + Send + Sync + 'static,
        connection: impl Fn(&str) -> Option<Connection> + Send + Sync + 'static,
    ) -> Result<Self> {
        Self::make(program.into(), Box::new(enabled), Box::new(connection), true)
    }

    fn make(program: PathBuf, enabled: Enabled, connect: Connect, system_proxy: bool) -> Result<Self> {
        let mut builder = bk_trust::client()
            .user_agent(concat!("Botkins/", env!("CARGO_PKG_VERSION")))
            .redirect(Policy::none())
            .connect_timeout(CONNECT_WAIT)
            .pool_max_idle_per_host(1);
        if !system_proxy {
            builder = builder.no_proxy();
        }
        let http = builder.build().map_err(|_| Error::new("The isolated chat client couldn't start."))?;
        Ok(Self { host: Arc::new(Host { enabled, connect, program, http }) })
    }
}

impl Isolation for Isolated {
    fn reply(&self, _ws: &Arc<Workspace>, model: &Value, bot_name: &str, turns: Vec<Value>, cancel: &CancellationToken) -> BoxFuture<Result<String>> {
        let choice = Choice { host: self.host.clone(), model: model.clone() };
        let (name, cancel) = (bot_name.to_owned(), cancel.clone());
        Box::pin(answer(choice, name, turns, cancel))
    }
}

/// The model one turn uses, with the host's providers.
struct Choice {
    host: Arc<Host>,
    model: Value,
}

impl Models for Choice {
    fn effective_model(&self, _chat: &Value) -> Option<Value> {
        Some(self.model.clone())
    }

    fn is_enabled(&self, provider: &str) -> bool {
        (self.host.enabled)(provider)
    }

    fn connection(&self, provider: &str) -> Option<Connection> {
        (self.host.connect)(provider)
    }

    fn post(&self, url: &str, headers: &[(String, String)], body: String) -> impl Future<Output = Option<Value>> + Send {
        let request = request(&self.host.http, url, headers, body);
        async move { exchange(request?).await }
    }
}

/// Sends a stop to the turn when dropped, so a call that is dropped leaves no container behind.
struct Stop(watch::Sender<bool>);

impl Drop for Stop {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}

async fn answer(choice: Choice, name: String, turns: Vec<Value>, cancel: CancellationToken) -> Result<String> {
    let provider =
        choice.model.get("provider").and_then(Value::as_str).filter(|provider| KEYED_IDS.contains(provider) && choice.is_enabled(provider)).map(str::to_owned);
    let id = choice.model.get("model").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned);
    let (Some(provider), Some(id)) = (provider, id) else { refuse!("{NEEDS_MODEL}") };
    let mut turn = Turn::new(Some(Value::String(name)), turns);
    turn.program.clone_from(&choice.host.program);
    let (stop, abort) = watch::channel(cancel.is_cancelled());
    let stop = Stop(stop);
    let choice = Arc::new(choice);
    // The turn runs on a task of its own so that it is stopped, and its container removed, even when this call is dropped.
    let mut task = tokio::spawn(run_isolated(turn, move |messages| async move { ask(&*choice, &provider, &id, messages).await }, abort));
    let outcome = tokio::select! {
        done = &mut task => done,
        () = cancel.cancelled() => {
            stop.0.send_replace(true);
            task.await
        }
    };
    outcome.unwrap_or_else(|_| Err(Error::new(UNAVAILABLE)))
}

/// What the model says to the messages the container asked it, by chat completions.
async fn ask<M: Models>(models: &M, provider: &str, model: &str, messages: Vec<Value>) -> Result<String> {
    let Some(connection) = models.connection(provider) else { refuse!("{NEEDS_MODEL}") };
    let url = completion_url(&connection)?;
    let body = js::stringify(&json!({ "model": model, "messages": messages, "stream": false }));
    let Some(answer) = models.post(&url, &request_headers(&connection), body).await else { refuse!("{NEEDS_MODEL}") };
    reply_text(&answer).ok_or_else(|| Error::new(NEEDS_MODEL))
}

fn request(http: &Client, url: &str, headers: &[(String, String)], body: String) -> Option<reqwest::RequestBuilder> {
    let url = reqwest::Url::parse(url).ok().filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())?;
    let mut sent = HeaderMap::new();
    for (name, value) in headers {
        if FRAMING.iter().any(|framing| name.eq_ignore_ascii_case(framing)) {
            continue;
        }
        let mut value = HeaderValue::from_str(value).ok()?;
        // The key is in here: keep it out of any debug print.
        value.set_sensitive(true);
        sent.insert(HeaderName::from_bytes(name.as_bytes()).ok()?, value);
    }
    Some(http.post(url).headers(sent).body(body))
}

/// The JSON of a successful answer. A failure, a redirect, a body over the limit or one that isn't JSON is nothing.
async fn exchange(request: reqwest::RequestBuilder) -> Option<Value> {
    let read = async {
        let mut response = request.send().await.ok()?;
        if !response.status().is_success() || response.content_length().is_some_and(|length| length > MAX_ANSWER_BYTES as u64) {
            return None;
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len() + chunk.len() > MAX_ANSWER_BYTES {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).ok()
    };
    tokio::time::timeout(MAX_WAIT, read).await.ok().flatten()
}

#[cfg(all(test, unix))]
mod tests {
    use std::{
        fs,
        net::SocketAddr,
        os::unix::fs::PermissionsExt,
        path::Path,
        process::{Command, Stdio},
        sync::Mutex,
    };

    use axum::{
        Router,
        extract::State,
        http::{HeaderMap, StatusCode, Uri, header::LOCATION},
        routing::post,
    };
    use bk_core::{Headless, Opening};
    use tempfile::TempDir;
    use tokio::{net::TcpListener, sync::Notify, task::JoinHandle};

    use super::*;

    const KEY: &str = "Bearer sk-isolated-test";

    /// A container that behaves as the real one does: it reads the greeting, asks for the model, and answers with the reply.
    const FAKE: &str = r#"#!/bin/sh
dir="$(dirname "$0")"
case "$1" in
  probe) exit 0 ;;
  rm) echo "$@" >> "$dir/removed"; exit 0 ;;
esac
echo "$@" > "$dir/args"
echo $$ > "$dir/pid"
read -r hello
printf '%s\n' "$hello" > "$dir/hello"
printf '%s\n' '{"messages":[{"role":"system","content":"You are Ada."},{"role":"user","content":"hi"}]}'
read -r reply
printf '{"text":%s}\n' "$reply"
"#;

    fn workspace(dir: &Path) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap()
    }

    /// A fake program in a folder of its own, and a way to read what it saw.
    struct Rig {
        dir: TempDir,
        ws: Arc<Workspace>,
    }

    impl Rig {
        fn new(script: &str) -> Self {
            let dir = TempDir::new().unwrap();
            let program = dir.path().join("docker");
            fs::write(&program, script).unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
            // Another test's fork can hold the script open for a moment, which makes starting it fail until it exec's.
            for _ in 0..200 {
                if Command::new(&program).arg("probe").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let ws = workspace(dir.path());
            Self { dir, ws }
        }

        fn program(&self) -> PathBuf {
            self.dir.path().join("docker")
        }

        fn isolated(&self, base_url: &str) -> Isolated {
            let base_url = base_url.to_owned();
            let connection = move |_: &str| {
                Some(Connection {
                    base_url: base_url.clone(),
                    query: vec![("api-version".into(), "2024-10".into())],
                    headers: vec![("authorization".into(), KEY.into())],
                })
            };
            Isolated::make(self.program(), Box::new(|provider| provider != "off"), Box::new(connection), false).unwrap()
        }

        fn seen(&self, file: &str) -> Option<String> {
            fs::read_to_string(self.dir.path().join(file)).ok()
        }

        async fn eventually(&self, file: &str) -> String {
            for _ in 0..500 {
                // The shell makes the file before it writes the line.
                if let Some(text) = self.seen(file).filter(|text| text.ends_with('\n')) {
                    return text;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("{file} never appeared");
        }

        async fn reply(&self, isolated: &Isolated, model: Value, cancel: &CancellationToken) -> Result<String> {
            let turns = vec![json!({"role": "user", "text": "hello"}), json!({"role": "assistant", "text": "hi"})];
            isolated.reply(&self.ws, &model, "Ada", turns, cancel).await
        }
    }

    fn openai(model: &str) -> Value {
        json!({"provider": "openai-api", "model": model})
    }

    #[derive(Default)]
    struct Seen {
        requests: Mutex<Vec<(String, HeaderMap, String)>>,
        arrived: Notify,
    }

    async fn serve(router: Router) -> (SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (addr, tokio::spawn(async move { axum::serve(listener, router).await.unwrap() }))
    }

    async fn record(state: &Seen, uri: Uri, headers: HeaderMap, body: String) {
        state.requests.lock().unwrap().push((uri.to_string(), headers, body));
        state.arrived.notify_one();
    }

    fn completion(text: &str) -> String {
        json!({"choices": [{"message": {"content": text}}]}).to_string()
    }

    async fn answering(text: &'static str) -> (Arc<Seen>, SocketAddr, JoinHandle<()>) {
        let seen = Arc::new(Seen::default());
        let router = Router::new()
            .route(
                "/v1/chat/completions",
                post(move |State(seen): State<Arc<Seen>>, uri: Uri, headers: HeaderMap, body: String| async move {
                    record(&seen, uri, headers, body).await;
                    (StatusCode::OK, completion(text))
                }),
            )
            .with_state(seen.clone());
        let (addr, task) = serve(router).await;
        (seen, addr, task)
    }

    async fn hanging() -> (Arc<Seen>, SocketAddr, JoinHandle<()>) {
        let seen = Arc::new(Seen::default());
        let router = Router::new()
            .route(
                "/v1/chat/completions",
                post(|State(seen): State<Arc<Seen>>, uri: Uri, headers: HeaderMap, body: String| async move {
                    record(&seen, uri, headers, body).await;
                    std::future::pending::<()>().await;
                }),
            )
            .with_state(seen.clone());
        let (addr, task) = serve(router).await;
        (seen, addr, task)
    }

    fn alive(pid: &str) -> bool {
        Command::new("kill").args(["-0", pid.trim()]).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|status| status.success())
    }

    async fn gone(pid: &str) -> bool {
        for _ in 0..500 {
            if !alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    fn refused(result: Result<String>, words: &str) {
        assert_eq!(result.unwrap_err().message(), words);
    }

    #[tokio::test]
    async fn answers_through_the_container_with_the_enabled_providers_connection() {
        let rig = Rig::new(FAKE);
        let (seen, addr, server) = answering("Hello from the model").await;
        let isolated = rig.isolated(&format!("http://{addr}/v1/"));
        let text = rig.reply(&isolated, openai("gpt-test"), &CancellationToken::new()).await.unwrap();
        assert_eq!(text, "Hello from the model");

        // The container got the name and the conversation as given, and only the arguments that keep it apart.
        let hello: Value = serde_json::from_str(&rig.seen("hello").unwrap()).unwrap();
        assert_eq!(hello, json!({"name": "Ada", "turns": [{"role": "user", "text": "hello"}, {"role": "assistant", "text": "hi"}]}));
        let args = rig.seen("args").unwrap();
        for held in [
            "run",
            "--pull=never",
            "--rm",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=65534:65534",
            bk_team::isolation::RUNNER_IMAGE,
        ] {
            assert!(args.split_whitespace().any(|arg| arg == held), "{held} is missing from {args}");
        }

        // The model was asked what the container asked, at the connection's address, with its headers.
        let requests = seen.requests.lock().unwrap();
        let [(uri, headers, body)] = requests.as_slice() else { panic!("one request, got {}", requests.len()) };
        assert_eq!(uri, "/v1/chat/completions?api-version=2024-10");
        assert_eq!(headers.get("authorization").unwrap(), KEY);
        assert_eq!(headers.get("content-type").unwrap(), "application/json");
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["model"], "gpt-test");
        assert_eq!(body["stream"], false);
        assert_eq!(body["messages"][1]["content"], "hi");
        assert!(rig.seen("removed").is_none(), "a finished turn needs no removal");
        server.abort();
    }

    #[tokio::test]
    async fn refuses_other_providers_off_providers_and_no_model_without_starting_anything() {
        let rig = Rig::new(FAKE);
        let isolated = rig.isolated("http://127.0.0.1:9/v1");
        let cancel = CancellationToken::new();
        for model in [
            json!({"provider": "anthropic", "model": "claude"}),
            json!({"provider": "off", "model": "m"}),
            json!({"provider": "openai-api"}),
            json!({"provider": "openai-api", "model": ""}),
            json!({"model": "m"}),
            Value::Null,
        ] {
            refused(rig.reply(&isolated, model, &cancel).await, NEEDS_MODEL);
        }
        assert!(rig.seen("args").is_none(), "no container may start");
    }

    #[tokio::test]
    async fn keyed_providers_are_the_three_the_desktop_has() {
        for provider in ["openrouter", "foundry", "openai-api"] {
            let rig = Rig::new(FAKE);
            let (_seen, addr, server) = answering("ok").await;
            let isolated = rig.isolated(&format!("http://{addr}/v1"));
            let model = json!({"provider": provider, "model": "m"});
            assert_eq!(rig.reply(&isolated, model, &CancellationToken::new()).await.unwrap(), "ok");
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_missing_connection_or_a_bad_answer_is_the_models_refusal() {
        let rig = Rig::new(FAKE);
        let none = Isolated::make(rig.program(), Box::new(|_| true), Box::new(|_| None), false).unwrap();
        refused(
            rig.reply(&none, openai("m"), &CancellationToken::new()).await,
            "The selected model could not answer this isolated turn. Check the provider and chat completions support.",
        );

        let (_seen, addr, server) = answering("   ").await;
        let isolated = rig.isolated(&format!("http://{addr}/v1"));
        refused(
            rig.reply(&isolated, openai("m"), &CancellationToken::new()).await,
            "The selected model could not answer this isolated turn. Check the provider and chat completions support.",
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_program_that_cannot_run_is_never_replaced_by_running_here() {
        let rig = Rig::new(FAKE);
        let (seen, addr, server) = answering("ok").await;
        let connection = move |_: &str| Some(Connection { base_url: format!("http://{addr}/v1"), ..Connection::default() });
        let missing = Isolated::make(rig.dir.path().join("absent"), Box::new(|_| true), Box::new(connection), false).unwrap();
        refused(rig.reply(&missing, openai("m"), &CancellationToken::new()).await, UNAVAILABLE);
        assert!(seen.requests.lock().unwrap().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let rig = Rig::new(FAKE);
        let (elsewhere, other, other_server) = answering("stolen").await;
        let target = format!("http://{other}/v1/chat/completions");
        let router = Router::new().route("/v1/chat/completions", post(move || async move { (StatusCode::TEMPORARY_REDIRECT, [(LOCATION, target)]) }));
        let (addr, server) = serve(router).await;
        let isolated = rig.isolated(&format!("http://{addr}/v1"));
        refused(
            rig.reply(&isolated, openai("m"), &CancellationToken::new()).await,
            "The selected model could not answer this isolated turn. Check the provider and chat completions support.",
        );
        assert!(elsewhere.requests.lock().unwrap().is_empty(), "the key went to the address of a redirect");
        server.abort();
        other_server.abort();
    }

    #[tokio::test]
    async fn an_answer_over_the_limit_is_not_read() {
        let rig = Rig::new(FAKE);
        let big = "a".repeat(MAX_ANSWER_BYTES + 1024);
        let router = Router::new().route("/v1/chat/completions", post(move || async move { (StatusCode::OK, completion(&big)) }));
        let (addr, server) = serve(router).await;
        let isolated = rig.isolated(&format!("http://{addr}/v1"));
        refused(
            rig.reply(&isolated, openai("m"), &CancellationToken::new()).await,
            "The selected model could not answer this isolated turn. Check the provider and chat completions support.",
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_stop_while_the_model_thinks_ends_the_turn_and_cleans_up() {
        let rig = Rig::new(FAKE);
        let (seen, addr, server) = hanging().await;
        let isolated = rig.isolated(&format!("http://{addr}/v1"));
        let cancel = CancellationToken::new();
        let turn = tokio::spawn({
            let cancel = cancel.clone();
            let ws = rig.ws.clone();
            let model = openai("m");
            async move { isolated.reply(&ws, &model, "Ada", vec![json!({"role": "user", "text": "hello"})], &cancel).await }
        });
        seen.arrived.notified().await;
        let pid = rig.seen("pid").unwrap();
        assert!(alive(&pid));
        cancel.cancel();
        let result = tokio::time::timeout(Duration::from_secs(10), turn).await.expect("the stop is prompt").unwrap();
        refused(result, "Isolated turn stopped.");
        assert!(gone(&pid).await, "the container's client is still running");
        let removed = rig.eventually("removed").await;
        assert!(removed.starts_with("rm -f botkins-turn-"), "{removed}");
        server.abort();
    }

    #[tokio::test]
    async fn a_stop_before_the_turn_starts_nothing() {
        let rig = Rig::new(FAKE);
        let isolated = rig.isolated("http://127.0.0.1:9/v1");
        let cancel = CancellationToken::new();
        cancel.cancel();
        refused(rig.reply(&isolated, openai("m"), &cancel).await, "This operation was aborted");
        assert!(rig.seen("args").is_none());
    }

    #[tokio::test]
    async fn dropping_the_call_removes_the_container() {
        let rig = Rig::new(FAKE);
        let (seen, addr, server) = hanging().await;
        let isolated = rig.isolated(&format!("http://{addr}/v1"));
        let model = openai("m");
        let call = isolated.reply(&rig.ws, &model, "Ada", vec![json!({"role": "user", "text": "hello"})], &CancellationToken::new());
        let handle = tokio::spawn(call);
        seen.arrived.notified().await;
        let pid = rig.seen("pid").unwrap();
        handle.abort();
        let _ = handle.await;
        assert!(gone(&pid).await, "the container's client is still running");
        assert!(rig.eventually("removed").await.starts_with("rm -f botkins-turn-"));
        server.abort();
    }
}
