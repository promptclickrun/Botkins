//! Text-only chats for roles that must stay isolated: who is isolated, what a message may carry, and the
//! per-turn runner in a container.
//!
//! Follows desktop/desktop/team-isolation.mjs. The host owns model routing and credentials. The container has
//! one request/response pipe, no workspace, no services and no network. A turn is one container: it is sent
//! the bot's name and the recent conversation, answers with the messages to send to the model, is sent the
//! model's reply, and answers with it.

use std::{path::PathBuf, process::Stdio, time::Duration};

use bk_base::{Error, Map, Result, Value, js, refuse, uuid};
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::watch,
};
use url::Url;

use crate::{
    authorize::member_in_chat,
    dynamic::{D, items_of, property},
    roles::{has_action, role_of_member},
    views::OWNER,
};

/// The container image a turn runs in. It is never pulled by a turn.
pub const RUNNER_IMAGE: &str = "node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4";
/// What a person is told when the container can't run.
pub const UNAVAILABLE: &str = "Isolated chat requires Docker and the Botkins runner image. See the Teams setup guide.";
/// What a person is told when the chat's model can't answer an isolated turn.
pub const NEEDS_MODEL: &str = "Choose an OpenAI API, OpenRouter or Azure Foundry chat completions model for this isolated bot.";
const STOPPED: &str = "Isolated turn stopped.";
const NO_ANSWER: &str = "The selected model could not answer this isolated turn. Check the provider and chat completions support.";
const ABORTED: &str = "This operation was aborted";
/// The providers whose chat completions an isolated turn may use.
pub const KEYED_IDS: [&str; 3] = ["openrouter", "foundry", "openai-api"];

/// The program that runs in the container. It is self-contained: neither the worker nor the model can supply a
/// URL, headers, a tool name or a provider selection to the host.
pub const RUNNER: &str = r##"async function runner() {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  const input = lines[Symbol.asyncIterator]();
  const receive = async () => JSON.parse((await input.next()).value);
  const { name, turns } = await receive();
  const messages = [{ role: "system", content: "You are " + name + ", a team assistant. Work only with this conversation. You have no tools, files or access to the host." }];
  let remaining = 64000;
  const recent = [];
  for (const turn of turns.reverse()) {
    if (remaining <= 0) break;
    const content = turn.text.slice(0, remaining);
    recent.unshift({ role: turn.role, content });
    remaining -= content.length;
  }
  console.log(JSON.stringify({ messages: [...messages, ...recent] }));
  const reply = await receive();
  if (typeof reply !== "string" || !reply.trim()) process.exit(1);
  console.log(JSON.stringify({ text: reply }));
  lines.close();
}"##;

/// Whether a chat is isolated: marked so, or made or written by, or shared with, a person whose role is isolated.
pub fn isolated_chat(team: &Value, chat: &Value, writer: &Value) -> bool {
    let chat = D::of(chat);
    if !chat.truthy() {
        return false;
    }
    if chat.g("isolated").is_true() {
        return true;
    }
    let invited = D::of(team).g("chats").by(chat.g("id"));
    let invited = if invited.nullish() { Vec::new() } else { items_of(invited) };
    [chat.g("createdBy").0.cloned(), Some(writer.clone())].into_iter().flatten().chain(invited).any(|id| {
        D::of(&id).truthy()
            && id.as_str() != Some(OWNER)
            && id.as_str().and_then(|id| role_of_member(team, id)).is_some_and(|role| D::of(role).g("isolated").truthy())
    })
}

/// What a turn is asked of the workspace.
#[derive(Clone, Debug, Default)]
pub struct Workspace {
    /// The team as the workspace has it (nothing when it has none).
    pub team: Option<Value>,
    /// The people invited to this chat, when the workspace is told chat membership by the link.
    pub invited: Option<Vec<Value>>,
    /// Whether the workspace is part of a linked team.
    pub linked_team: bool,
    /// Whether a turn is already running in this chat.
    pub active: bool,
}

/// Checks a message before it starts a turn and marks the chat isolated. Fails with what a person is told.
pub fn isolated_input(ws: &Workspace, chat: &mut Value, text: &Value, options: &Value) -> Result<()> {
    let options = D::of(options);
    let member = options.g("author").g("memberId");
    let mut team = ws.team.clone().filter(|team| D::of(team).truthy());
    // The workspace's chat membership view is authoritative, including in a split host.
    if let (Some(held), Some(invited), true) = (&team, &ws.invited, D::of(chat).truthy()) {
        let mut fields = held.as_object().cloned().unwrap_or_default();
        let mut chats = Map::new();
        chats.insert(property(D::of(chat).g("id")), Value::Array(invited.clone()));
        fields.insert("chats".into(), Value::Object(chats));
        team = Some(Value::Object(fields));
    }
    // Also checked when a queued message is about to start: the link may have disconnected, or a newer team
    // snapshot may have arrived since it was sent.
    let held = team.clone().unwrap_or(Value::Null);
    let isolated = isolated_chat(&held, chat, member.0.unwrap_or(&Value::Null));
    if (ws.linked_team || isolated) && member.truthy() && !member.is_str(OWNER) {
        let who = member.str().unwrap_or_default();
        let perms = member.str().and_then(|who| role_of_member(&held, who)).and_then(|role| role.get("perms")).unwrap_or(&Value::Null);
        if !member_in_chat(&held, chat, who) || !has_action(perms, "agents", "chat") {
            refuse!("This chat is no longer shared with your role.");
        }
    }
    if !isolated {
        return Ok(());
    }
    let one = D::of(chat);
    let scheduled = options.g("scheduleId");
    if one.g("botIds").has_len()
        || one.g("projectChat").truthy()
        || one.g("channel").truthy()
        || one.g("hostDispatch").truthy()
        || one.g("helper").truthy()
        || one.g("schedules").has_len()
        || options.g("attachments").has_len()
        || options.g("mentions").has_len()
        || options.g("agent").truthy()
        || (scheduled.defined() && !scheduled.0.is_some_and(Value::is_null))
        || options.g("workflowRunId").truthy()
        || options.g("delivery").is_str("interrupt")
        || js::trim_start(&js::string(text)).starts_with('/')
    {
        refuse!("Use a single-bot text chat without commands, mentions or uploads for isolated work.");
    }
    if ws.active {
        refuse!("Wait for this isolated turn to finish before sending again.");
    }
    // Keep the conversation isolated even after the person leaves. Its text must never be replayed into a
    // regular harness with local tools.
    if let Some(fields) = chat.as_object_mut() {
        fields.insert("isolated".into(), true.into());
    }
    Ok(())
}

/// The arguments of the container run. `id` names the container, so it can be removed.
pub fn docker_args(id: &str) -> Vec<String> {
    let mut args: Vec<String> = [
        "run",
        "--pull=never",
        "--rm",
        "--name",
        id,
        "-i",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--pids-limit=32",
        "--memory=128m",
        "--cpus=1",
        "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m",
        RUNNER_IMAGE,
        "node",
        "-e",
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect();
    args.push(format!("({RUNNER})()"));
    args
}

/// What one turn is run with.
#[derive(Clone, Debug)]
pub struct Turn {
    /// The bot's name, which the model is told it is. Without one the container is sent none.
    pub name: Option<Value>,
    /// The conversation so far: `{ role, text }`.
    pub turns: Vec<Value>,
    /// The container program (`docker`, or a path to it).
    pub program: PathBuf,
}

impl Turn {
    /// A turn run with `docker` from the search path.
    pub fn new(name: Option<Value>, turns: Vec<Value>) -> Self {
        Self { name, turns, program: PathBuf::from("docker") }
    }
}

/// How a turn is told to stop: send `true` on the channel's sender.
pub type Abort = watch::Receiver<bool>;

enum Next {
    Line(std::io::Result<Option<String>>),
    Stopped,
    Reply(Result<String>),
}

/// Runs one turn in a container. `infer` answers the messages the container asks the model, with the model's
/// reply. Fails with what a person is told: [`UNAVAILABLE`] when the container can't run or misbehaves,
/// [`STOPPED`](the text "Isolated turn stopped.") when told to stop, and the model's refusal otherwise.
pub async fn run_isolated<F, Fut>(turn: Turn, infer: F, mut abort: Abort) -> Result<String>
where
    F: FnOnce(Vec<Value>) -> Fut,
    Fut: Future<Output = Result<String>> + Send,
{
    if *abort.borrow() {
        refuse!("{ABORTED}");
    }
    let id = format!("botkins-turn-{}", uuid());
    let mut command = Command::new(&turn.program);
    command.args(docker_args(&id)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let Ok(mut worker) = command.spawn() else { refuse!("{UNAVAILABLE}") };
    let (Some(mut stdin), Some(stdout)) = (worker.stdin.take(), worker.stdout.take()) else { refuse!("{UNAVAILABLE}") };
    let mut lines = BufReader::new(stdout).lines();
    let outcome = conversation(&turn, infer, &mut abort, &mut stdin, &mut lines, &mut worker).await;
    drop(stdin);
    if outcome.is_ok() {
        // The container leaves by itself once it has answered. Reap it, but not forever.
        tokio::spawn(async move {
            if tokio::time::timeout(Duration::from_secs(30), worker.wait()).await.is_err() {
                let _ = worker.start_kill();
            }
        });
    } else {
        // The container may outlive its client: ask Docker to remove it, and don't wait.
        let _ = worker.start_kill();
        if let Ok(mut remove) = Command::new(&turn.program).args(["rm", "-f", &id]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
            tokio::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(30), remove.wait()).await;
            });
        }
    }
    outcome
}

async fn conversation<F, Fut>(
    turn: &Turn,
    infer: F,
    abort: &mut Abort,
    stdin: &mut tokio::process::ChildStdin,
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    worker: &mut tokio::process::Child,
) -> Result<String>
where
    F: FnOnce(Vec<Value>) -> Fut,
    Fut: Future<Output = Result<String>> + Send,
{
    let unavailable = || Error::new(UNAVAILABLE);
    let mut hello = Map::new();
    if let Some(name) = &turn.name {
        hello.insert("name".into(), name.clone());
    }
    hello.insert("turns".into(), Value::Array(turn.turns.clone()));
    let first = format!("{}\n", Value::Object(hello));
    if stdin.write_all(first.as_bytes()).await.is_err() {
        return Err(unavailable());
    }
    let mut infer = Some(infer);
    let mut pending: Option<std::pin::Pin<Box<Fut>>> = None;
    let mut reading = true;
    // "request" until the container asks, "pending" while the model answers, then "reply".
    let mut phase = "request";
    loop {
        let next = tokio::select! {
            biased;
            () = stopped(abort) => Next::Stopped,
            reply = async { pending.as_mut().expect("pending").await }, if pending.is_some() => Next::Reply(reply),
            line = lines.next_line(), if reading => Next::Line(line),
            _ = worker.wait(), if !reading => return Err(unavailable()),
        };
        match next {
            Next::Stopped => return Err(Error::new(STOPPED)),
            Next::Reply(reply) => {
                pending = None;
                let reply = reply.map_err(|_| Error::new(NO_ANSWER))?;
                phase = "reply";
                let line = format!("{}\n", Value::String(reply));
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    return Err(unavailable());
                }
            }
            Next::Line(Ok(Some(line))) => {
                let parsed = serde_json::from_str::<Value>(&line).ok();
                if phase == "pending" {
                    // The container spoke while the model was answering. A line that is not JSON fails the way
                    // the model's own failure does; one that is JSON is the container misbehaving.
                    return Err(if parsed.is_some() { unavailable() } else { Error::new(NO_ANSWER) });
                }
                let Some(body) = parsed else { return Err(unavailable()) };
                let body = D::of(&body);
                if phase == "request" && body.g("messages").arr().is_some() {
                    phase = "pending";
                    let messages = body.g("messages").list().to_vec();
                    pending = infer.take().map(|infer| Box::pin(infer(messages)));
                } else if phase == "reply" && body.g("text").str().is_some() {
                    return Ok(body.g("text").str().unwrap_or_default().to_owned());
                } else {
                    return Err(unavailable());
                }
            }
            // The container closed its output or stopped.
            Next::Line(Ok(None) | Err(_)) => reading = false,
        }
    }
}

async fn stopped(abort: &mut Abort) {
    while !*abort.borrow() {
        if abort.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// How a provider is reached: the base address, extra query parameters and the headers (the keys).
#[derive(Clone, Debug, Default)]
pub struct Connection {
    /// The address, up to and not including "/chat/completions".
    pub base_url: String,
    /// Query parameters to set.
    pub query: Vec<(String, String)>,
    /// Headers to send.
    pub headers: Vec<(String, String)>,
}

/// What an isolated reply needs from the host's providers.
pub trait Models: Sync {
    /// The model the chat uses: `{ provider, model }`.
    fn effective_model(&self, chat: &Value) -> Option<Value>;
    /// Whether that provider exists and is switched on.
    fn is_enabled(&self, provider: &str) -> bool;
    /// How to reach it; nothing when it has no connection now.
    fn connection(&self, provider: &str) -> Option<Connection>;
    /// Posts a request to the model without following redirects. Answers the reply's JSON, or nothing when the
    /// request failed or the answer was not a success.
    fn post(&self, url: &str, headers: &[(String, String)], body: String) -> impl Future<Output = Option<Value>> + Send;
}

/// The conversation as the container is sent it: the last 32 user and assistant messages with text, cut to 32000.
pub fn turns_of(chat: &Value) -> Vec<Value> {
    let messages: Vec<&Value> = D::of(chat)
        .g("messages")
        .list()
        .iter()
        .filter(|message| {
            let message = D::of(message);
            (message.g("role").is_str("user") || message.g("role").is_str("assistant")) && message.g("text").str().is_some()
        })
        .collect();
    let from = messages.len().saturating_sub(32);
    messages[from..]
        .iter()
        .map(|message| {
            let message = D::of(message);
            json!({ "role": message.g("role").0.cloned().unwrap_or(Value::Null), "text": js::head(message.g("text").str().unwrap_or_default(), 32000) })
        })
        .collect()
}

/// The address of a chat completions request, with the connection's query parameters set.
pub fn completion_url(connection: &Connection) -> Result<String> {
    let mut url = Url::parse(&format!("{}/chat/completions", connection.base_url.trim_end_matches('/'))).map_err(|_| Error::new("Invalid URL"))?;
    if !connection.query.is_empty() {
        let mut pairs: Vec<(String, String)> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
        for (key, value) in &connection.query {
            match pairs.iter().position(|(held, _)| held == key) {
                Some(place) => {
                    pairs[place].1.clone_from(value);
                    let mut seen = false;
                    pairs.retain(|(held, _)| held != key || !std::mem::replace(&mut seen, true));
                }
                None => pairs.push((key.clone(), value.clone())),
            }
        }
        url.query_pairs_mut().clear().extend_pairs(pairs);
    }
    Ok(url.to_string())
}

/// The headers of the request: the connection's, with `content-type` set to JSON in the place it already has.
pub fn request_headers(connection: &Connection) -> Vec<(String, String)> {
    let mut headers = connection.headers.clone();
    match headers.iter().position(|(key, _)| key == "content-type") {
        Some(place) => {
            headers[place].1 = "application/json".into();
            let mut seen = false;
            headers.retain(|(key, _)| key != "content-type" || !std::mem::replace(&mut seen, true));
        }
        None => headers.push(("content-type".into(), "application/json".into())),
    }
    headers
}

/// The model's answer, if it is text with something in it, cut to 128000.
pub fn reply_text(answer: &Value) -> Option<String> {
    let text = D::of(answer).g("choices").at(0).g("message").g("content").str()?;
    if js::trim(text).is_empty() { None } else { Some(js::head(text, 128_000).to_owned()) }
}

/// One isolated turn: the chat's recent text goes to the model by way of a container, and the answer comes back.
/// The caller holds the sender of `abort` and sends `true` to stop it.
pub async fn isolated_reply<M: Models>(models: &M, program: PathBuf, chat: &Value, bot_name: Option<&Value>, abort: Abort) -> Result<String> {
    let choice = models.effective_model(chat);
    let choice = D(choice.as_ref());
    let provider = choice.g("provider").str().filter(|provider| KEYED_IDS.contains(provider) && models.is_enabled(provider));
    let (Some(provider), true) = (provider, choice.g("model").truthy()) else { refuse!("{NEEDS_MODEL}") };
    let model = choice.g("model").0.cloned().unwrap_or(Value::Null);
    let mut turn = Turn::new(bot_name.cloned(), turns_of(chat));
    turn.program = program;
    run_isolated(
        turn,
        |messages| async move {
            let Some(connection) = models.connection(provider) else { refuse!("{NEEDS_MODEL}") };
            let url = completion_url(&connection)?;
            let body = js::stringify(&json!({ "model": model, "messages": messages, "stream": false }));
            let Some(answer) = models.post(&url, &request_headers(&connection), body).await else { refuse!("{NEEDS_MODEL}") };
            reply_text(&answer).ok_or_else(|| Error::new(NEEDS_MODEL))
        },
        abort,
    )
    .await
}
