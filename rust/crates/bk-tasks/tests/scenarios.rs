//! Replays the scenarios of tests/golden/scenarios.json on the Rust board and compares every step with what the JavaScript board did
//! (tests/generate.mjs runs them on a real JavaScript Workspace with a fake model client, tests/scenario-js.mjs).
//!
//! A step is a call, a tick of the dispatcher, a turn that ends, a restart, a tool of a bot. What it answered and what it changed
//! (tasks, chats, projects, pipelines), what the board asked the engine to send, what it asked of the jobs, and the events it told, with
//! ids and times normalised, must be the same.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{Answer, Args, Begin, BoxFuture, Call, Caller, Engine, Event, Headless, Opening, Registry, Sent, Tool, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Docs, Message, Run};
use bk_tasks::{
    Tasks, install_with,
    links::{Jobs, Links},
    text::STOP_IDLE_MS,
    util::tasks,
};
use parking_lot::Mutex;
use regex::Regex;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

// ── Names: ids, times and folders told apart from their values ─────────────────────────────────

struct Names {
    names: HashMap<String, String>,
    count: usize,
    dir: String,
    uuid: Regex,
    clock: Regex,
    cut: Regex,
}

impl Names {
    fn new(dir: &str) -> Self {
        Self {
            names: HashMap::new(),
            count: 0,
            dir: dir.into(),
            uuid: Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern"),
            cut: Regex::new("[0-9a-f]{8}-[0-9a-f-]*$").expect("a pattern"),
            clock: Regex::new(r"(?-u:\b)[0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:\s?[AP]M)?(?-u:\b)").expect("a pattern"),
        }
    }

    fn name(&mut self, id: &str, as_: &str) {
        self.names.insert(id.into(), as_.into());
    }

    fn text(&mut self, value: &str) -> String {
        let value = if self.dir.is_empty() { value.to_owned() } else { value.replace(&self.dir, "<data>") };
        // A folder inside it has `\` on Windows, as the JavaScript joins it there, and `/` in the recorded answers.
        static INSIDE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<data>(\\[A-Za-z0-9_-]+)+").expect("a pattern"));
        let value = INSIDE.replace_all(&value, |found: &regex::Captures| found[0].replace('\\', "/"));
        let mut out = String::new();
        let mut at = 0;
        for found in self.uuid.find_iter(&value) {
            out.push_str(&value[at..found.start()]);
            let known = self.names.get(found.as_str()).cloned();
            let name = known.unwrap_or_else(|| {
                self.count += 1;
                format!("#{}", self.count)
            });
            self.names.insert(found.as_str().to_owned(), name.clone());
            out.push_str(&name);
            at = found.end();
        }
        out.push_str(&value[at..]);
        // A title cut at 80 characters can end in the first part of an id.
        let out = match self.cut.find(&out) {
            Some(cut) => match self.names.iter().find(|(known, _)| known.starts_with(cut.as_str())) {
                Some((_, name)) => format!("{}{name}", &out[..cut.start()]),
                None => out,
            },
            None => out,
        };
        self.clock.replace_all(&out, "<clock>").into_owned()
    }

    fn norm(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.text(text)),
            Value::Number(number) => {
                if let Some(int) = number.as_i64().or_else(|| number.as_f64().filter(|f| f.fract() == 0.0 && f.abs() < 1e15).map(|f| f as i64)) {
                    if int > 1_000_000_000_000 && int < 100_000_000_000_000 { Value::String("T".into()) } else { Value::from(int) }
                } else {
                    value.clone()
                }
            }
            Value::Array(items) => Value::Array(items.iter().map(|item| self.norm(item)).collect()),
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, item) in map {
                    let key = self.text(key);
                    let item = self.norm(item);
                    out.insert(key, item);
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }
}

// ── The jobs the board is given ────────────────────────────────────────────────────────────────

/// What the scenario's jobs answer, as `JobsScript` of scenario-js.mjs: a value, or a list whose last item stays.
#[derive(Default)]
struct Script {
    set: Map,
    log: Vec<Value>,
    threads: usize,
}

impl Script {
    fn new() -> Self {
        let mut set = Map::new();
        for (key, value) in [
            ("setup", json!({"repo": false})),
            ("target", Value::Null),
            ("merged", json!({"merged": false})),
            ("pr", json!({"url": "https://github.com/o/r/pull/1"})),
            ("checks", json!({"state": "passed"})),
            ("merge", json!({"ok": true, "mergeCommit": "m1"})),
            ("bringIn", json!({"ok": true, "commit": "c1"})),
            ("busy", json!(false)),
            ("maxWait", json!(7_200_000)),
            ("poll", json!(15_000)),
        ] {
            set.insert(key.into(), value);
        }
        Self { set, log: Vec::new(), threads: 0 }
    }

    fn pick(&mut self, key: &str) -> Value {
        match self.set.get_mut(key) {
            Some(Value::Array(items)) if items.len() > 1 => items.remove(0),
            Some(Value::Array(items)) => items.first().cloned().unwrap_or(Value::Null),
            Some(other) => other.clone(),
            None => Value::Null,
        }
    }

    fn answer(&mut self, key: &str) -> Result<Value> {
        let value = self.pick(key);
        if let Some(message) = value.text("throw") {
            return Err(Error::new(message));
        }
        Ok(value)
    }

    fn log(&mut self, call: &str, fields: Value) {
        let mut entry = Map::new();
        entry.insert("call".into(), call.into());
        if let Value::Object(fields) = fields {
            entry.extend(fields);
        }
        self.log.push(Value::Object(entry));
    }
}

struct FakeJobs {
    script: Arc<Mutex<Script>>,
    ws: Mutex<std::sync::Weak<Workspace>>,
}

impl FakeJobs {
    fn later<T: Send + 'static>(value: Result<T>) -> BoxFuture<Result<T>> {
        Box::pin(async move { value })
    }
}

impl Jobs for FakeJobs {
    fn setup_of(&self, project: &str) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("setupOf", json!({"project": project}));
        Self::later(script.answer("setup"))
    }
    fn pull_request_target(&self, thread: &str) -> BoxFuture<Result<Option<Value>>> {
        let mut script = self.script.lock();
        script.log("pullRequestTarget", json!({"thread": thread}));
        Self::later(script.answer("target").map(|value| Some(value).filter(|value| !value.is_null())))
    }
    fn branch_merged(&self, thread: &str, target: Option<&Value>, pr_url: Option<&str>) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("branchMerged", json!({"thread": thread, "target": target.cloned().unwrap_or(Value::Null), "prUrl": pr_url}));
        Self::later(script.answer("merged"))
    }
    fn open_pull_request(&self, thread: &str, title: &str, body: &str, pr_url: Option<&str>) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("openPullRequest", json!({"thread": thread, "title": title, "body": body, "prUrl": pr_url}));
        Self::later(script.answer("pr"))
    }
    fn pull_request_checks(&self, thread: &str, url: &str, repo: &str) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("pullRequestChecks", json!({"thread": thread, "url": url, "repo": repo}));
        Self::later(script.answer("checks"))
    }
    fn merge_pull_request(&self, thread: &str, url: &str, repo: &str, bypass_rules: bool) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("mergePullRequest", json!({"thread": thread, "url": url, "repo": repo, "bypassRules": bypass_rules}));
        Self::later(script.answer("merge"))
    }
    fn bring_in(&self, thread: &str, note: Option<&str>) -> BoxFuture<Result<Value>> {
        let mut script = self.script.lock();
        script.log("bringIn", json!({"thread": thread, "note": note}));
        Self::later(script.answer("bringIn"))
    }
    fn mark_merged(&self, thread: &str, merged: Value) -> BoxFuture<Result<()>> {
        self.script.lock().log(
            "markMerged",
            json!({"thread": thread, "url": merged.at("url").clone(), "repo": merged.at("repo").clone(), "mergeCommit": merged.at("mergeCommit").clone()}),
        );
        Self::later(Ok(()))
    }
    fn check_max_wait_ms(&self) -> i64 {
        self.script.lock().pick("maxWait").as_i64().unwrap_or(7_200_000)
    }
    fn check_poll_ms(&self) -> i64 {
        self.script.lock().pick("poll").as_i64().unwrap_or(15_000)
    }
    fn is_busy(&self, chat: &str) -> bool {
        let script = self.script.lock();
        match script.set.get("busy") {
            Some(Value::Bool(all)) => *all,
            Some(Value::Array(chats)) => chats.iter().any(|item| item.as_str() == Some(chat)),
            _ => false,
        }
    }
    fn start_thread(&self, project: &str, bot: &str, prompt: &str, title: &str, turn: Map) -> BoxFuture<Result<Value>> {
        let ws = self.ws.lock().upgrade();
        let result = (|| {
            let ws = ws.ok_or_else(|| Error::new("no workspace"))?;
            let (path, failure) = {
                let mut script = self.script.lock();
                script.log("startThread", json!({"project": project, "bot": bot, "title": title}));
                let failure = script.set.get("start").cloned();
                if let Some(message) = failure.as_ref().and_then(|f| f.text("throw")) {
                    return Err(Error::new(message));
                }
                script.threads += 1;
                (format!("/work/tree-{}", script.threads), failure)
            };
            let slug: String = title.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
            let mut slug = slug;
            let mut squeezed = String::new();
            for c in slug.drain(..) {
                if c == '-' && squeezed.ends_with('-') {
                    continue;
                }
                squeezed.push(c);
            }
            let branch = format!("botkins/{}", squeezed.trim_matches('-'));
            let id = bk_base::uuid();
            let mut chat = Chat {
                id: id.clone(),
                bot_id: bot.into(),
                title: Some(title.into()),
                time: bk_base::now_ms(),
                project_id: Some(project.into()),
                ..Chat::default()
            };
            let mut job = json!({"where": "worktree", "state": "open", "path": path, "branch": branch, "projectId": project});
            let setup_error = failure.as_ref().and_then(|f| f.text("setupError")).map(str::to_owned);
            if setup_error.is_some() {
                job.put("setup", "failed");
            }
            chat.extra.insert("job".into(), job);
            ws.write().add_chat(chat);
            ws.engine().send(&ws, &id, prompt, turn)?;
            let mut out = json!({"chatId": id, "where": "worktree", "branch": branch});
            if let Some(error) = setup_error {
                out.put("setupError", error);
            }
            Ok(out)
        })();
        Self::later(result)
    }
    fn start_chat(&self, bots: &[String], project: &str) -> Result<String> {
        self.script.lock().log("startChat", json!({"bots": bots, "project": project}));
        let ws = self.ws.lock().upgrade().ok_or_else(|| Error::new("no workspace"))?;
        let id = bk_base::uuid();
        let chat = Chat {
            id: id.clone(),
            bot_id: bots[0].clone(),
            title: Some("New chat".into()),
            time: bk_base::now_ms(),
            project_id: Some(project.into()),
            ..Chat::default()
        };
        ws.write().add_chat(chat);
        Ok(id)
    }
}

// ── The engine the board sends to ──────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Rule {
    matches: Option<String>,
    text: Option<String>,
    fail: Option<String>,
    hold: bool,
    once: bool,
    used: bool,
}

struct Waiting {
    chat: String,
    run: String,
    turn: Arc<Turn>,
}

enum Ending {
    Done(String),
    Failed(String),
    Stopped,
}

#[derive(Default)]
struct Script2 {
    rules: Vec<Rule>,
    holds: HashMap<String, Waiting>,
    sent: Vec<Value>,
    /// What steered turns were told while they ran, and whether the session takes a steer.
    steered: Vec<Value>,
    steer_fails: bool,
    /// Turns that end by themselves and have not yet.
    pending: usize,
    /// Whether of turns that start together the first one ends first, against the recorded order.
    first_ends_first: bool,
    /// Resolves when the turn that started last is over.
    last: Option<tokio::sync::oneshot::Receiver<()>>,
}

/// A model client that answers from the scenario's rules, as the fake of scenario-js.mjs does.
struct Scripted {
    inner: Mutex<Script2>,
    me: std::sync::Weak<Scripted>,
}

impl Scripted {
    fn begin(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        let rule = {
            let mut inner = self.inner.lock();
            inner.sent.push(json!({"chat": chat, "text": text, "options": Value::Object(options.clone())}));
            let found = inner.rules.iter_mut().find(|rule| rule.matches.as_deref().is_none_or(|m| text.contains(m)) && !(rule.once && rule.used));
            found.map(|rule| {
                rule.used = true;
                rule.clone()
            })
        };
        let run_id = bk_base::uuid();
        let turn = {
            let mut state = ws.write();
            let Some(held) = state.chat(chat) else { return Err(Error::new("This chat no longer exists.")) };
            let bot = held.bot_id.clone();
            let task_title =
                options.text("taskId").and_then(|id| tasks(&state).iter().find(|t| t.text("id") == Some(id)).and_then(|t| t.text("title").map(str::to_owned)));
            let mut run = Run {
                id: run_id.clone(),
                chat_id: chat.into(),
                title: Some(options.text("title").map_or_else(|| bk_base::js::head(text, 100).to_owned(), str::to_owned)),
                time: bk_base::now_ms(),
                status: "Working".into(),
                ..Run::default()
            };
            if let Some(task) = options.text("taskId") {
                run.task_id = Some(task.into());
            }
            // What the person's message carried is the message's; what is left stands in the run (`send`).
            const TAKEN: [&str; 19] = [
                "attachments",
                "quote",
                "mentions",
                "promptTags",
                "voiceId",
                "clientMessageId",
                "author",
                "from",
                "also",
                "proactiveCheck",
                "merged",
                "allowScript",
                "keepTitle",
                "agent",
                "routerPolicy",
                "dispatchModel",
                "taskResult",
                "handoffFrom",
                "inbox",
            ];
            for (key, value) in &options {
                if !TAKEN.contains(&key.as_str()) && key != "taskId" && key != "title" {
                    run.extra.insert(key.clone(), value.clone());
                }
            }
            for key in ["allowScript", "routerPolicy", "dispatchModel"] {
                if options.get(key).is_some_and(|value| !value.is_null() && *value != Value::Bool(false)) && options.get("author").is_none() {
                    run.extra.insert(key.into(), options[key].clone());
                }
            }
            let turn = Turn::new(ws, Begin { chat_id: chat.into(), run_id: run_id.clone(), bot_id: bot.clone(), ..Begin::default() });
            if !ws.active.begin(&mut state, &turn) {
                return Err(Error::new("This chat is busy."));
            }
            state.add_run(run);
            if let Some(held) = state.chat_mut(chat) {
                // The first message names the chat, unless it is the main chat or the sender keeps the name (`send`).
                if held.messages.is_empty() && held.main != Some(true) && !options.yes("keepTitle") {
                    held.title = Some(bk_base::js::head(text, 80).to_owned());
                }
                let mut message = Message { role: "user".into(), text: Some(text.into()), run_id: Some(run_id.clone()), ..Message::default() };
                if let (Some(title), Some(id)) = (task_title.filter(|t| !t.is_empty()), options.text("taskId")) {
                    message.extra.insert("taskTitle".into(), title.into());
                    message.extra.insert("taskCardId".into(), id.into());
                }
                if options.truthy("taskReviewId") && options.truthy("taskResult") {
                    message.extra.insert("taskResult".into(), options["taskResult"].clone());
                }
                if (options.has("taskId") || options.has("scheduleId") || options.has("panelId") || options.truthy("proactiveCheck"))
                    && !options.truthy("author")
                    && !options.truthy("from")
                {
                    message.extra.insert("automatic".into(), true.into());
                }
                if options.truthy("from") {
                    message.extra.insert("from".into(), options["from"].clone());
                }
                held.messages.push(message);
            }
            // A person's message or a retry in a task's chat keeps or resumes the task (`send`).
            let plain = !options.has("panelId")
                && !options.has("scheduleId")
                && !options.truthy("proactiveCheck")
                && !options.truthy("reaction")
                && !options.truthy("workflowRunId");
            if plain {
                ws.tasks().turn_started(ws, &mut state, chat, &run_id, text);
            }
            turn
        };
        let waiting = Waiting { chat: chat.into(), run: run_id.clone(), turn };
        let ending = match rule {
            Some(Rule { hold: true, .. }) => {
                let turn = waiting.turn.clone();
                self.inner.lock().holds.insert(chat.into(), waiting);
                // The session takes a steer a little after the message is admitted (`onReady`).
                let (ws, me) = (ws.clone(), self.me.clone());
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(3)).await;
                    let Some(me) = me.upgrade() else { return };
                    if turn.state().ended || turn.state().stopped {
                        return;
                    }
                    let deliver = me.clone();
                    let mut state = turn.state();
                    state.steer = Some(Arc::new(move |message: Value| {
                        let deliver = deliver.clone();
                        Box::pin(async move {
                            let mut inner = deliver.inner.lock();
                            if inner.steer_fails {
                                return Err(Error::new("The session did not take the steer."));
                            }
                            inner.steered.push(message.at("prompt").clone());
                            Ok(true)
                        })
                    }));
                    state.more.insert("hadSteer".into(), true.into());
                    drop(state);
                    ws.tasks().steerable(&ws, &turn);
                });
                return Ok(Sent::default());
            }
            Some(Rule { fail: Some(message), .. }) => Ending::Failed(message),
            Some(Rule { text: Some(reply), .. }) => Ending::Done(reply),
            _ => Ending::Done("Done.".into()),
        };
        let ws = ws.clone();
        // The JavaScript session ends a failed send a little after a plain reply, so two turns started together end in that order.
        // Of turns that start together the JavaScript sessions end the last one first, so a later start ends sooner.
        let (pending, first_ends_first, earlier, over) = {
            let mut inner = self.inner.lock();
            inner.pending += 1;
            let (over, last) = tokio::sync::oneshot::channel::<()>();
            let earlier = inner.last.replace(last).filter(|_| inner.first_ends_first);
            (inner.pending as u64 - 1, inner.first_ends_first, earlier, over)
        };
        let wait = match ending {
            Ending::Failed(_) => 30,
            _ if first_ends_first => 5,
            _ => 14u64.saturating_sub(3 * pending).max(2),
        };
        let me = self.me.clone();
        tokio::spawn(async move {
            // Its end is waited for and not guessed by the clock: a busy computer runs two timers in either order.
            if let Some(earlier) = earlier {
                let _ = earlier.await;
            }
            tokio::time::sleep(Duration::from_millis(wait)).await;
            finish(&ws, &waiting, ending);
            drop(over);
            if let Some(me) = me.upgrade() {
                me.inner.lock().pending -= 1;
            }
        });
        Ok(Sent::default())
    }

    fn release(&self, ws: &Arc<Workspace>, chat: &str, ending: Ending) {
        let waiting = self.inner.lock().holds.remove(chat);
        if let Some(waiting) = waiting {
            finish(ws, &waiting, ending);
        }
    }
}

fn finish(ws: &Arc<Workspace>, waiting: &Waiting, ending: Ending) {
    {
        let mut state = ws.write();
        let status = match &ending {
            Ending::Done(_) => "Completed",
            Ending::Failed(_) => "Failed",
            Ending::Stopped => "Stopped",
        };
        if let Ending::Done(text) = &ending
            && let Some(chat) = state.chat_mut(&waiting.chat)
        {
            chat.messages.push(Message {
                role: "assistant".into(),
                text: Some(text.trim().to_owned()),
                run_id: Some(waiting.run.clone()),
                ..Message::default()
            });
        }
        if let Some(run) = state.run_mut(&waiting.run) {
            run.status = status.into();
            run.finished = Some(bk_base::now_ms());
            match &ending {
                Ending::Done(_) => run.detail = Some(String::new()),
                Ending::Failed(message) => run.detail = Some(message.clone()),
                Ending::Stopped => run.ending = Some("stopped".into()),
            }
        }
        ws.active.end(&mut state, &waiting.turn);
    }
    {
        let mut state = waiting.turn.state();
        state.steer = None;
        state.ended = true;
    }
    ws.tell(Event::Turn { chat: waiting.chat.clone(), run: waiting.run.clone() });
}

impl Engine for Scripted {
    fn submit(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.begin(ws, chat, text, options)
    }
    fn tell(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.begin(ws, chat, text, options)
    }
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.begin(ws, chat, text, options)
    }
    fn steer_update(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> BoxFuture<Value> {
        // What `steerLiveUpdate` does for a task's update: the turn takes it, and the chat shows it.
        let no = |reason: &str| json!({"steered": false, "reason": reason});
        let Some(turn) = ws.active.get(chat) else { return Box::pin(std::future::ready(no("not_steerable"))) };
        let steer = {
            let state = turn.state();
            if state.stopped || state.ended { None } else { state.steer.clone() }
        };
        let Some(steer) = steer else { return Box::pin(std::future::ready(no("not_steerable"))) };
        let task = options.text("taskId").map(str::to_owned);
        let of_task =
            |task: &str| turn.run(&ws.read(), |run| run.task_id.as_deref() == Some(task) || run.extra.text("chatTaskId") == Some(task)).unwrap_or(false);
        if task.as_deref().is_some_and(|task| !of_task(task)) {
            return Box::pin(std::future::ready(no("wrong_task")));
        }
        let (ws, chat, text, run) = (ws.clone(), chat.to_owned(), text.to_owned(), turn.run_id.clone());
        Box::pin(async move {
            match steer(json!({"prompt": text, "attachments": []})).await {
                Ok(true) => {}
                Ok(false) => return no("rejected"),
                Err(_) => return no("error"),
            }
            let mut state = ws.write();
            let title = task.as_deref().and_then(|id| tasks(&state).iter().find(|t| t.text("id") == Some(id)).and_then(|t| t.text("title").map(str::to_owned)));
            if let Some(held) = state.chat_mut(&chat) {
                let mut message = Message { role: "user".into(), text: Some(text), ..Message::default() };
                message.extra.insert("steeredRunId".into(), run.into());
                message.extra.insert("taskUpdate".into(), true.into());
                message.extra.insert("taskCardId".into(), task.clone().map_or(Value::Null, Value::from));
                message.extra.insert("taskTitle".into(), title.map_or(Value::Null, Value::from));
                held.messages.push(message);
            }
            json!({"steered": true, "chatId": chat})
        })
    }
    fn stop(&self, ws: &Arc<Workspace>, chat: &str, _options: Map) -> BoxFuture<Result<()>> {
        if let Some(turn) = ws.active.get(chat) {
            turn.state().stopped = true;
        }
        self.release(ws, chat, Ending::Stopped);
        Box::pin(async { Ok(()) })
    }
}

// ── The world a scenario runs in ───────────────────────────────────────────────────────────────

struct World {
    dir: TempDir,
    ws: Arc<Workspace>,
    registry: Registry,
    tasks: Arc<Tasks>,
    engine: Arc<Scripted>,
    jobs: Arc<Mutex<Script>>,
    names: Names,
    aliases: HashMap<String, String>,
    turns: HashMap<String, (Arc<Turn>, Vec<Tool>)>,
    events: Arc<Mutex<Vec<Value>>>,
    before: Value,
}

fn starter_bots() -> Vec<Bot> {
    [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")].iter().map(|(id, name)| Bot { id: (*id).into(), name: (*name).into(), ..Bot::default() }).collect()
}

impl World {
    fn open(dir: &TempDir, engine: &Arc<Scripted>, jobs: &Arc<Mutex<Script>>, events: &Arc<Mutex<Vec<Value>>>) -> (Arc<Workspace>, Registry, Arc<Tasks>) {
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.put_engine(engine.clone());
        let fake = Arc::new(FakeJobs { script: jobs.clone(), ws: Mutex::new(Arc::downgrade(&ws)) });
        let mut registry = Registry::default();
        let tasks = install_with(&ws, &mut registry, Links { jobs: fake, ..Links::default() }, STOP_IDLE_MS);
        let seen = events.clone();
        ws.events.on(move |_, event| {
            if let Event::Told { name, about } = event
                && name.starts_with("task.")
            {
                let mut entry = Map::new();
                entry.insert("name".into(), (*name).into());
                let task = about.at("task");
                entry.insert("task".into(), if task.is_object() { task.at("id").clone() } else { task.clone() });
                for key in ["from", "to", "by", "note"] {
                    if about.has(key) && (key == "from" || !about.at(key).is_null()) {
                        entry.insert(key.into(), about.at(key).clone());
                    }
                }
                if about.at("stage").is_object() {
                    entry.insert("stage".into(), about.at("stage").at("id").clone());
                }
                for (key, from) in [("chat", "chatId"), ("mode", "mode"), ("auto", "autoAccepted")] {
                    if about.has(from) && !about.at(from).is_null() {
                        entry.insert(key.into(), about.at(from).clone());
                    }
                }
                if about.at("update").is_object() {
                    entry.insert("update".into(), about.at("update").at("id").clone());
                }
                seen.lock().push(Value::Object(entry));
            }
        });
        (ws, registry, tasks)
    }

    fn new(scenario: &Value) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let engine = Arc::new_cyclic(|me| Scripted { inner: Mutex::default(), me: me.clone() });
        let jobs = Arc::new(Mutex::new(Script::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let (ws, registry, tasks) = Self::open(&dir, &engine, &jobs, &events);
        ws.write().bots_mut().extend(starter_bots());
        let mut world = Self {
            names: Names::new(&ws.dir().to_string_lossy()),
            dir,
            ws,
            registry,
            tasks,
            engine,
            jobs,
            aliases: HashMap::new(),
            turns: HashMap::new(),
            events,
            before: Value::Null,
        };
        world.apply_jobs(scenario.at("jobs"));
        world.set_rules(scenario.at("replies"));
        world.before = json!({"tasks": {}, "order": [], "chats": {}, "projects": {}, "pipelines": {}});
        world
    }

    fn apply_jobs(&self, values: &Value) {
        if let Some(values) = values.as_object() {
            let mut script = self.jobs.lock();
            for (key, value) in values {
                script.set.insert(key.clone(), value.clone());
            }
        }
    }

    fn set_rules(&self, rules: &Value) {
        let rules = rules.as_array().map(Vec::as_slice).unwrap_or_default();
        self.engine.inner.lock().rules = rules
            .iter()
            .map(|rule| Rule {
                matches: rule.text("match").map(str::to_owned),
                text: rule.text("text").map(str::to_owned),
                fail: rule.text("fail").map(str::to_owned),
                hold: rule.yes("hold"),
                once: rule.yes("once"),
                used: false,
            })
            .collect();
    }

    /// `{name}` in a text and a whole text that is an alias stand for the id they were given.
    fn sub(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => {
                if let Some(id) = self.aliases.get(text) {
                    return Value::String(id.clone());
                }
                let mut out = text.clone();
                for (name, id) in &self.aliases {
                    out = out.replace(&format!("{{{name}}}"), id);
                }
                Value::String(out)
            }
            Value::Array(items) => Value::Array(items.iter().map(|item| self.sub(item)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), self.sub(item))).collect()),
            other => other.clone(),
        }
    }

    fn alias(&self, name: &str) -> String {
        self.aliases.get(name).cloned().unwrap_or_else(|| panic!("no alias {name}"))
    }

    /// One look at everything a step can change, as the JavaScript runner takes it.
    fn look(&self) -> Value {
        let state = self.ws.read();
        let task_runs: std::collections::HashSet<&str> = state.runs().iter().filter(|run| run.task_id.is_some()).map(|run| run.id.as_str()).collect();
        let mut task_map = Map::new();
        let mut order = Vec::new();
        for task in tasks(&state) {
            let id = task.text("id").unwrap_or_default().to_owned();
            task_map.insert(id.clone(), task.clone());
            order.push(Value::from(id));
        }
        let mut chats = Map::new();
        for chat in state.chats() {
            if chat.title.as_deref() == Some("Main chat") && chat.messages.is_empty() {
                continue;
            }
            let mut out = Map::new();
            out.insert("botId".into(), chat.bot_id.clone().into());
            out.insert("title".into(), chat.title.clone().map_or(Value::Null, Value::from));
            if let Some(project) = chat.project_id.as_deref().filter(|p| !p.is_empty()) {
                out.insert("projectId".into(), project.into());
            }
            for key in ["job", "worktreeFrom", "worktree"] {
                if chat.extra.get(key).is_some_and(|value| !value.is_null()) {
                    out.insert(key.into(), chat.extra[key].clone());
                }
            }
            let messages: Vec<Value> = chat
                .messages
                .iter()
                .map(|message| {
                    let whole = serde_json::to_value(message).unwrap_or(Value::Null);
                    let mut keep = Map::new();
                    if message.role == "user" && message.run_id.as_deref().is_some_and(|run| task_runs.contains(run)) {
                        keep.insert("role".into(), "user".into());
                        keep.insert("runId".into(), message.run_id.clone().into());
                        return Value::Object(keep);
                    }
                    for (key, value) in whole.as_object().cloned().unwrap_or_default() {
                        let task_made = key.starts_with("task") || key.starts_with("pipeline") || key.starts_with("project");
                        if matches!(key.as_str(), "role" | "text" | "runId" | "from" | "interim") || task_made {
                            keep.insert(key, value);
                        }
                    }
                    Value::Object(keep)
                })
                .collect();
            out.insert("messages".into(), Value::Array(messages));
            chats.insert(chat.id.clone(), Value::Object(out));
        }
        let mut projects = Map::new();
        for project in state.docs(Docs::Projects) {
            let mut out = Map::new();
            out.insert("name".into(), project.at("name").clone());
            for key in ["defaultPipelineId", "shipBypassRules"] {
                if project.has(key) {
                    out.insert(key.into(), project.at(key).clone());
                }
            }
            projects.insert(project.text("id").unwrap_or_default().to_owned(), Value::Object(out));
        }
        let mut pipelines = Map::new();
        for workflow in state.docs(Docs::Workflows).iter().filter(|w| w.text("mode") == Some("pipeline")) {
            let mut out = Map::new();
            out.insert("name".into(), workflow.at("name").clone());
            if workflow.has("description") {
                out.insert("description".into(), workflow.at("description").clone());
            }
            if workflow.has("projectId") {
                out.insert("projectId".into(), workflow.at("projectId").clone());
            }
            out.insert("stages".into(), workflow.at("stages").clone());
            pipelines.insert(workflow.text("id").unwrap_or_default().to_owned(), Value::Object(out));
        }
        json!({"tasks": task_map, "order": order, "chats": chats, "projects": projects, "pipelines": pipelines})
    }

    fn fingerprint(&self) -> String {
        format!("{}|{}|{}|{}", self.look(), self.engine.inner.lock().sent.len(), self.jobs.lock().log.len(), self.ws.active.all().len())
    }

    /// Lets the board and the turns work until nothing changes any more, ticking the dispatcher on the way when asked.
    async fn quiet(&self, ticking: bool) {
        let (mut same, mut last) = (0, String::new());
        for _ in 0..400 {
            if same >= 6 {
                break;
            }
            if ticking {
                self.tasks.tick();
            }
            tokio::time::sleep(Duration::from_millis(8)).await;
            let now = self.fingerprint();
            same = if now == last { same + 1 } else { 0 };
            last = now;
        }
    }

    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        // The person who calls is the last argument of these in the JavaScript handlers (the link adds it); here it is the caller.
        let at = match name {
            "moveTask" | "reviewTask" | "interjectTask" | "taskStageGate" | "moveTaskStage" => Some(3),
            _ => None,
        };
        let mut args = args;
        let mut caller = Caller::local();
        if let Some(person) = at.and_then(|at| args.get(at)).and_then(Value::as_str).filter(|person| !person.is_empty()).map(str::to_owned) {
            caller.person = person;
            args.truncate(3);
        }
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller, cancel: CancellationToken::new() };
        let Some(answer) = self.registry.dispatch(call) else { return Err(Error::new(format!("no call {name}"))) };
        answer.await
    }

    fn chat_of(&self, op: &Value) -> String {
        if let Some(chat) = op.text("chat") {
            return self.alias(chat);
        }
        let task = self.alias(op.text("task").unwrap_or_default());
        tasks(&self.ws.read()).iter().find(|t| t.text("id") == Some(task.as_str())).and_then(|t| t.text("chatId").map(str::to_owned)).unwrap_or_default()
    }

    async fn perform(&mut self, op: &Value) -> Result<Option<Value>> {
        match op.text("op").unwrap_or_default() {
            "project" => {
                let fields = self.sub(op.at("fields"));
                let id = bk_base::uuid();
                let folder = fields.text("folder").map(str::to_owned);
                let mut project = Map::new();
                project.insert("id".into(), id.clone().into());
                project.insert("name".into(), fields.at("name").clone());
                project.insert("description".into(), "".into());
                project.insert("folders".into(), folder.iter().cloned().collect::<Vec<_>>().into());
                if let Some(folder) = &folder {
                    project.insert("folder".into(), folder.clone().into());
                }
                project.insert("todos".into(), json!([]));
                project.insert("lastUsed".into(), bk_base::now_ms().into());
                project.insert("createdAt".into(), bk_base::now_ms().into());
                for (key, value) in fields.as_object().into_iter().flatten() {
                    if key != "name" && key != "folder" {
                        project.insert(key.clone(), value.clone());
                    }
                }
                self.ws.write().docs_mut(Docs::Projects).insert(0, Value::Object(project));
                Ok(Some(id.into()))
            }
            "set" => {
                let task = self.alias(op.text("task").unwrap_or_default());
                let fields = self.sub(op.at("fields"));
                let mut state = self.ws.write();
                if let Some(held) = state.doc_mut(Docs::Tasks, &task) {
                    for (key, value) in fields.as_object().into_iter().flatten() {
                        if value.is_null() && op.yes("drop") {
                            held.fields().shift_remove(key);
                        } else {
                            held.put(key, value.clone());
                        }
                    }
                }
                Ok(None)
            }
            "settings" => {
                let values = self.sub(op.at("values"));
                let mut state = self.ws.write();
                for (key, value) in values.as_object().into_iter().flatten() {
                    state.settings_mut().put(key, value.clone());
                }
                Ok(None)
            }
            "call" => {
                let args = self.sub(op.at("args")).as_array().cloned().unwrap_or_default();
                let answered = self.call(op.text("name").unwrap_or_default(), args).await.map(Some);
                // What the call set going on its own (a check of the branch, a turn) is part of its outcome.
                self.quiet(false).await;
                answered
            }
            "together" => {
                let mut out = Vec::new();
                for item in op.list("calls") {
                    let args = self.sub(item.at("args")).as_array().cloned().unwrap_or_default();
                    out.push(match self.call(item.text("name").unwrap_or_default(), args).await {
                        Ok(answer) => answer,
                        Err(error) => json!({"error": self.names.text(&error.to_string())}),
                    });
                }
                self.quiet(false).await;
                Ok(Some(Value::Array(out)))
            }
            "tick" | "run" | "settle" => {
                let ticking = op.text("op") == Some("run");
                if op.text("op") == Some("tick") {
                    self.tasks.tick();
                }
                self.quiet(ticking).await;
                Ok(None)
            }
            "steering" => {
                self.engine.inner.lock().steer_fails = op.yes("fail");
                Ok(None)
            }
            "jobs" => {
                self.apply_jobs(op.at("set"));
                Ok(None)
            }
            "replies" => {
                self.set_rules(op.at("rules"));
                Ok(None)
            }
            "release" => {
                let chat = self.chat_of(op);
                match op.text("fail") {
                    Some(message) => self.engine.release(&self.ws, &chat, Ending::Failed(message.into())),
                    None => self.engine.release(&self.ws, &chat, Ending::Done(op.text("text").unwrap_or("Done.").into())),
                }
                self.quiet(false).await;
                Ok(None)
            }
            "stop" => {
                let chat = self.chat_of(op);
                self.ws.engine().stop(&self.ws, &chat, Map::new()).await?;
                self.quiet(false).await;
                Ok(None)
            }
            "chat" => {
                let id = bk_base::uuid();
                let chat = Chat {
                    id: id.clone(),
                    bot_id: op.text("bot").unwrap_or_default().into(),
                    title: Some(op.text("title").unwrap_or("New chat").into()),
                    time: bk_base::now_ms(),
                    ..Chat::default()
                };
                self.ws.write().add_chat(chat);
                Ok(Some(id.into()))
            }
            "turn" => {
                let chat = self.alias(op.text("chat").unwrap_or_default());
                let bot = op.text("bot").unwrap_or_default().to_owned();
                let run_id = format!("r-{}", op.text("as").unwrap_or_default());
                let turn = Turn::new(&self.ws, Begin { chat_id: chat.clone(), run_id: run_id.clone(), bot_id: bot.clone(), ..Begin::default() });
                {
                    let mut state = self.ws.write();
                    let mut run = Run { id: run_id, chat_id: chat, bot_id: Some(bot), time: bk_base::now_ms(), status: "Working".into(), ..Run::default() };
                    for (key, value) in self.sub(op.at("run")).as_object().into_iter().flatten() {
                        match key.as_str() {
                            "taskId" => run.task_id = value.as_str().map(str::to_owned),
                            "workflowRunId" => run.workflow_run_id = value.as_str().map(str::to_owned),
                            "panelId" => run.panel_id = value.as_str().map(str::to_owned),
                            _ => {
                                run.extra.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    state.add_run(run);
                    if !self.ws.active.begin(&mut state, &turn) {
                        return Err(Error::new("the chat is busy"));
                    }
                }
                let tools: Vec<Tool> = self.registry.tool_sources().iter().flat_map(|source| source.tools(&self.ws, &turn)).collect();
                self.turns.insert(op.text("as").unwrap_or_default().into(), (turn, tools));
                Ok(None)
            }
            "endTurn" => {
                let (turn, _) = &self.turns[op.text("turn").unwrap_or_default()];
                if op.yes("stop") {
                    turn.state().stopped = true;
                } else {
                    self.ws.active.end(&mut self.ws.write(), turn);
                    turn.state().ended = true;
                }
                Ok(None)
            }
            "tool" => {
                let (turn, tools) = &self.turns[op.text("turn").unwrap_or_default()];
                if op.yes("names") {
                    return Ok(Some(Value::Array(tools.iter().map(|tool| Value::from(tool.name.clone())).collect())));
                }
                let name = op.text("name").unwrap_or_default();
                let Some(tool) = tools.iter().find(|tool| tool.name == name) else { return Err(Error::new(format!("no tool {name}"))) };
                let used = Use {
                    ws: self.ws.clone(),
                    turn: turn.clone(),
                    call_id: "c".into(),
                    args: self.sub(&op.at("args").clone()),
                    cancel: CancellationToken::new(),
                };
                let answered = tool.run(used).await;
                self.quiet(false).await;
                match answered? {
                    Answer::Text(text) => Ok(Some(text.into())),
                    Answer::Json(value) | Answer::Whole(value) => Ok(Some(value.to_string().into())),
                }
            }
            "deleteChat" => {
                let id = match op.text("chat") {
                    Some(chat) => self.alias(chat),
                    None => {
                        let task = self.alias(op.text("task").unwrap_or_default());
                        let field = op.text("field").unwrap_or("chatId");
                        tasks(&self.ws.read())
                            .iter()
                            .find(|t| t.text("id") == Some(task.as_str()))
                            .and_then(|t| t.text(field).map(str::to_owned))
                            .unwrap_or_default()
                    }
                };
                let mut state = self.ws.write();
                for feature in self.ws.every_feature() {
                    feature.chats_go(&self.ws, &mut state, std::slice::from_ref(&id));
                }
                state.remove_chat(&id);
                state.retain_runs(|run| run.chat_id != id);
                Ok(None)
            }
            "deleteBot" => {
                let bot = op.text("bot").unwrap_or_default().to_owned();
                let mut state = self.ws.write();
                let chats: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == bot).map(|chat| chat.id.clone()).collect();
                for feature in self.ws.every_feature() {
                    feature.chats_go(&self.ws, &mut state, &chats);
                }
                for chat in &chats {
                    state.remove_chat(chat);
                }
                state.retain_runs(|run| !chats.contains(&run.chat_id));
                state.bots_mut().retain(|b| b.id != bot);
                for feature in self.ws.every_feature() {
                    feature.bot_goes(&self.ws, &mut state, &bot);
                }
                Ok(None)
            }
            "restart" => {
                for feature in self.ws.every_feature() {
                    feature.stop(&self.ws).await;
                }
                self.turns.clear();
                // The JavaScript workspace saves what it holds when it closes; so does a real shutdown.
                self.ws.store().stop().await?;
                let (ws, registry, tasks) = Self::open(&self.dir, &self.engine, &self.jobs, &self.events);
                self.ws = ws;
                self.registry = registry;
                self.tasks = tasks;
                {
                    let mut state = self.ws.write();
                    for feature in self.ws.every_feature() {
                        feature.migrate(&mut state);
                    }
                }
                self.tasks.resume_ships();
                self.quiet(false).await;
                Ok(None)
            }
            "decide" => {
                let task = self.alias(op.text("task").unwrap_or_default());
                let actor = self.sub(&if op.has("actor") { op.at("actor").clone() } else { json!({"kind": "person", "id": "owner"}) });
                let done = self
                    .tasks
                    .decide(&task, op.text("decision").unwrap_or_default(), &actor, &Value::from(op.text("note").unwrap_or_default()), op.text("delegate"))
                    .await?;
                self.quiet(false).await;
                Ok(Some(done.at("id").clone()))
            }
            "broughtIn" => {
                let chat = self.chat_of(op);
                if let Some(sha) = op.text("mergedSha") {
                    let mut state = self.ws.write();
                    if let Some(held) = state.chat_mut(&chat) {
                        held.extra.object_mut("job").insert("mergedSha".into(), sha.into());
                    }
                }
                self.ws.tell(Event::Told { name: "job.broughtIn", about: json!({"chat": {"id": chat}}) });
                self.quiet(false).await;
                Ok(None)
            }
            other => Err(Error::new(format!("no step {other}"))),
        }
    }

    async fn step(&mut self, op: &Value) -> Value {
        let mut step = Map::new();
        let mut name = op.text("op").unwrap_or_default().to_owned();
        if let Some(call) = op.text("name") {
            name = format!("{name} {call}");
        }
        if let Some(note) = op.text("note") {
            name = format!("{name} ({note})");
        }
        step.insert("s".into(), name.into());
        let answered = self.perform(op).await;
        if let (Ok(Some(answer)), Some(alias)) = (&answered, op.text("as")) {
            let id = answer.as_str().or_else(|| answer.text("id")).unwrap_or_default().to_owned();
            self.aliases.insert(alias.into(), id.clone());
            self.names.name(&id, alias);
        }
        match answered {
            Err(error) => {
                step.insert("error".into(), self.names.text(&error.to_string()).into());
            }
            Ok(Some(answer)) if !answer.is_null() => {
                let answer = self.names.norm(&json_text(&answer));
                step.insert("ok".into(), answer);
            }
            Ok(_) => {}
        }
        let after = {
            let look = self.look();
            self.names.norm(&look)
        };
        let mut delta = Map::new();
        for key in ["tasks", "chats", "projects", "pipelines"] {
            let was = self.before.at(key).as_object().cloned().unwrap_or_default();
            let now = after.at(key).as_object().cloned().unwrap_or_default();
            let changed: Map = now
                .iter()
                .filter(|(id, value)| was.get(*id) != Some(*value) || was.get(*id).map(|w| w.to_string()) != Some(value.to_string()))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let gone: Vec<Value> = was.keys().filter(|id| !now.contains_key(*id)).map(|id| Value::from(id.clone())).collect();
            if !changed.is_empty() {
                delta.insert(key.into(), Value::Object(changed));
            }
            if !gone.is_empty() {
                delta.insert(format!("{key}Gone"), Value::Array(gone));
            }
        }
        if self.before.at("order") != after.at("order") {
            delta.insert("order".into(), after.at("order").clone());
        }
        if !delta.is_empty() {
            step.insert("d".into(), Value::Object(delta));
        }
        let sent: Vec<Value> = std::mem::take(&mut self.engine.inner.lock().sent);
        if !sent.is_empty() {
            let sent = self.names.norm(&Value::Array(sent));
            step.insert("sent".into(), sent);
        }
        let steered: Vec<Value> = std::mem::take(&mut self.engine.inner.lock().steered);
        if !steered.is_empty() {
            let steered = self.names.norm(&Value::Array(steered));
            step.insert("steered".into(), steered);
        }
        let jobs: Vec<Value> = std::mem::take(&mut self.jobs.lock().log);
        if !jobs.is_empty() {
            let jobs = self.names.norm(&Value::Array(jobs));
            step.insert("jobs".into(), jobs);
        }
        let events: Vec<Value> = std::mem::take(&mut *self.events.lock());
        if !events.is_empty() {
            let events = self.names.norm(&Value::Array(events));
            step.insert("events".into(), events);
        }
        self.before = after;
        Value::Object(step)
    }
}

// ── Comparing ──────────────────────────────────────────────────────────────────────────────────

/// A value as the JavaScript would write it: whole floats are integers, and the objects' fields in any order.
fn canon(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(f) if number.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => Value::from(f as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canon).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| (key.clone(), canon(&map[key]))).collect())
        }
        other => other.clone(),
    }
}

fn differences(path: &str, expected: &Value, got: &Value, out: &mut Vec<String>) {
    match (expected, got) {
        (Value::Object(a), Value::Object(b)) => {
            for (key, value) in a {
                match b.get(key) {
                    Some(other) => differences(&format!("{path}.{key}"), value, other, out),
                    None => out.push(format!("{path}.{key}: expected {} but it is missing", short(value))),
                }
            }
            for (key, value) in b {
                if !a.contains_key(key) {
                    out.push(format!("{path}.{key}: not expected, got {}", short(value)));
                }
            }
        }
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
            for (index, (x, y)) in a.iter().zip(b).enumerate() {
                differences(&format!("{path}[{index}]"), x, y, out);
            }
        }
        _ if canon(expected) == canon(got) => {}
        _ => out.push(format!("{path}: expected {} but got {}", short(expected), short(got))),
    }
}

fn short(value: &Value) -> String {
    let text = value.to_string();
    if text.chars().count() > 600 { format!("{}…", text.chars().take(600).collect::<String>()) } else { text }
}

fn golden() -> Vec<Value> {
    use std::io::Read;
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/scenarios.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(std::fs::File::open(path).expect("the golden file")).read_to_string(&mut text).expect("a compressed file");
    serde_json::from_str(&text).expect("JSON")
}

/// The order of fields a task and its answers have, apart from what differs in value: a difference of order only.
fn same_order(a: &Value, b: &Value) -> bool {
    serde_json::to_string(a).ok() == serde_json::to_string(b).ok()
}

/// A tool's answer is text; when that text is JSON, it is compared as JSON (its times are told apart from its values like the rest).
fn json_text(answer: &Value) -> Value {
    match answer.as_str().filter(|text| text.starts_with('{') || text.starts_with('[')) {
        Some(text) => serde_json::from_str(text).unwrap_or_else(|_| answer.clone()),
        None => answer.clone(),
    }
}

/// A step's events grouped by task. Two tasks whose turns end together end in either order (a timing of the fakes); what a task goes
/// through is in order.
fn per_task(step: &Value, sorted: bool) -> Value {
    let Some(events) = step.at("events").as_array() else { return step.clone() };
    let mut grouped = Map::new();
    for event in events {
        let task = event.text("task").unwrap_or_default().to_owned();
        let list = grouped.entry(task).or_insert_with(|| Value::Array(Vec::new()));
        if let Some(list) = list.as_array_mut() {
            list.push(event.clone());
        }
    }
    if sorted {
        for list in grouped.values_mut() {
            if let Some(list) = list.as_array_mut() {
                list.sort_by_key(|event| event.to_string());
            }
        }
    }
    let mut out = step.clone();
    if let Some(object) = out.as_object_mut() {
        object.insert("events".into(), Value::Object(grouped));
    }
    out
}

/// The names (`#7`) of a text.
fn names_in(text: &str) -> Vec<&str> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#\d+").expect("a pattern"));
    NAME.find_iter(text).map(|found| found.as_str()).collect()
}

/// A step of a replay in which two tasks finished together, put in the recorded order: either of the two may be the first.
///
/// Only two things follow from that order: which task's messages went out first, and the numbers of the names first seen in the step.
/// The messages of each task stay in their own order, and a name gets one other name for the whole scenario (`renamed`). Everything
/// else is compared as it is.
fn in_recorded_order(expected: &Value, got: &Value, known: &HashSet<String>, renamed: &mut HashMap<String, String>) -> Option<Value> {
    let task_of = |sent: &Value| {
        let options = sent.at("options");
        options.text("taskId").or_else(|| options.at("taskResult").text("taskId")).map(str::to_owned)
    };
    let (wanted, mut left) = (expected.list("sent"), got.list("sent").to_vec());
    if wanted.len() != left.len() || wanted.iter().chain(&left).any(|sent| task_of(sent).is_none()) {
        return None;
    }
    let mut sent = Vec::new();
    for one in wanted {
        sent.push(left.remove(left.iter().position(|other| task_of(other) == task_of(one))?));
    }
    let mut step = got.clone();
    step.as_object_mut()?.insert("sent".into(), Value::Array(sent.clone()));
    for (one, other) in wanted.iter().zip(&sent) {
        let (one, other) = (one.to_string(), other.to_string());
        let (ours, theirs) = (names_in(&other), names_in(&one));
        for (ours, theirs) in ours.into_iter().zip(theirs).filter(|(ours, theirs)| ours != theirs) {
            if known.contains(ours) || known.contains(theirs) {
                return None;
            }
            renamed.insert(ours.to_owned(), theirs.to_owned());
        }
    }
    // The runs of those messages have names too, told apart by their chats.
    for (chat, held) in step.at("d").at("chats").as_object()? {
        let chat = renamed.get(chat).unwrap_or(chat);
        for (ours, theirs) in held.list("messages").iter().zip(expected.at("d").at("chats").at(chat).list("messages")) {
            if let (Some(ours), Some(theirs)) = (ours.text("runId"), theirs.text("runId"))
                && ours != theirs
                && !known.contains(ours)
                && !known.contains(theirs)
            {
                renamed.insert(ours.to_owned(), theirs.to_owned());
            }
        }
    }
    // One name each: two that became the same would hide a difference.
    (renamed.values().collect::<HashSet<_>>().len() == renamed.len()).then_some(step)
}

/// The value with its names changed.
fn with_names(value: &Value, renamed: &HashMap<String, String>) -> Value {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#\d+").expect("a pattern"));
    let text =
        |text: &str| NAME.replace_all(text, |found: &regex::Captures| renamed.get(&found[0]).cloned().unwrap_or_else(|| found[0].to_owned())).into_owned();
    match value {
        Value::String(value) => Value::String(text(value)),
        Value::Array(items) => Value::Array(items.iter().map(|item| with_names(item, renamed)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (text(key), with_names(item, renamed))).collect()),
        other => other.clone(),
    }
}

async fn replay(scenario: &Value, first_ends_first: bool) -> (usize, Vec<String>, Vec<String>) {
    let mut world = World::new(scenario);
    world.engine.inner.lock().first_ends_first = first_ends_first;
    let (mut known, mut renamed) = (HashSet::new(), HashMap::new());
    let (mut steps, mut failures, mut orders) = (0, Vec::new(), Vec::new());
    let name = scenario.text("name").unwrap_or_default();
    for (index, (op, expected)) in scenario.list("steps").iter().zip(scenario.list("trace")).enumerate() {
        let mut got = with_names(&world.step(op).await, &renamed);
        steps += 1;
        let mut found = Vec::new();
        differences("", &per_task(expected, false), &per_task(&got, false), &mut found);
        if !found.is_empty() {
            let mut names = renamed.clone();
            if let Some(step) = in_recorded_order(expected, &got, &known, &mut names) {
                let (step, mut left) = (with_names(&step, &names), Vec::new());
                differences("", &per_task(expected, false), &per_task(&step, false), &mut left);
                if left.is_empty() {
                    orders.push(format!("{name} #{index} {}: two tasks that finished together did so in the other order", op.text("op").unwrap_or_default()));
                    (got, found, renamed) = (step, left, names);
                }
            }
        }
        known.extend(names_in(&expected.to_string()).into_iter().map(str::to_owned));
        if !found.is_empty() {
            // Events raised while the state is held reach the listeners a moment later in the Rust board, so two of one task may swap.
            let mut sorted = Vec::new();
            differences("", &per_task(expected, true), &per_task(&got, true), &mut sorted);
            if sorted.is_empty() {
                orders.push(format!("{name} #{index} {}: the events of a task come in another order", op.text("op").unwrap_or_default()));
                found = sorted;
            }
        }
        if found.is_empty() && !same_order(expected, &got) {
            let (a, b) = (serde_json::to_string(expected).unwrap_or_default(), serde_json::to_string(&got).unwrap_or_default());
            let at = a.bytes().zip(b.bytes()).position(|(x, y)| x != y).unwrap_or(0);
            let around = |text: &str| text.get(at.saturating_sub(40)..(at + 60).min(text.len())).unwrap_or_default().to_owned();
            orders.push(format!(
                "{name} #{index} {}: the order of fields differs: …{}… against …{}…",
                op.text("op").unwrap_or_default(),
                around(&a),
                around(&b)
            ));
        }
        for line in found {
            failures.push(format!("{name} #{index} {} {}{line}", op.text("op").unwrap_or_default(), op.text("name").unwrap_or_default()));
        }
        if !failures.is_empty() && std::env::var("SCENARIO_ALL_STEPS").is_err() {
            // What follows a difference rests on it: only the first step that differs is told.
            break;
        }
    }
    (steps, failures, orders)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_rust_board_does_what_the_javascript_board_did() {
    let scenarios = golden();
    assert!(!scenarios.is_empty(), "the golden file has scenarios");
    let only = std::env::var("SCENARIO").ok();
    let (mut steps, mut failures, mut orders) = (0, Vec::new(), Vec::new());
    // Each scenario has a workspace of its own, so a few run side by side.
    let places = Arc::new(tokio::sync::Semaphore::new(6));
    let mut running = tokio::task::JoinSet::new();
    for scenario in scenarios.iter().filter(|scenario| only.as_deref().is_none_or(|only| scenario.text("name") == Some(only))) {
        let (scenario, places) = (scenario.clone(), places.clone());
        running.spawn(async move {
            let _place = places.acquire().await.expect("a place");
            replay(&scenario, false).await
        });
    }
    while let Some(done) = running.join_next().await {
        let (count, found, order) = done.expect("a replay");
        steps += count;
        failures.extend(found);
        orders.extend(order);
    }
    failures.sort();
    orders.sort();
    eprintln!("{} scenarios, {steps} steps compared", scenarios.len());
    if !orders.is_empty() {
        eprintln!("{} steps differ only in the order of fields:\n{}", orders.len(), orders.iter().take(10).cloned().collect::<Vec<_>>().join("\n"));
    }
    assert!(failures.is_empty(), "{} differences:\n{}", failures.len(), failures.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_two_tasks_that_finish_together_either_may_be_the_first() {
    let name = "handoff: any one reviewer is enough, all reviewers are needed";
    let mut scenario = golden().into_iter().find(|scenario| scenario.text("name") == Some(name)).expect("the scenario");
    let (steps, failures, orders) = replay(&scenario, true).await;
    assert_eq!(steps, scenario.list("steps").len());
    assert!(failures.is_empty(), "{failures:#?}");
    assert!(orders.iter().any(|order| order.contains("in the other order")), "the tasks did finish in the other order: {orders:?}");
    // Every other field still counts: one word of one message is a difference.
    let changed = scenario["trace"][2].to_string().replacen("Result.", "Other result.", 1);
    scenario["trace"][2] = serde_json::from_str(&changed).expect("JSON");
    assert!(!replay(&scenario, true).await.1.is_empty());
}
