//! The browser tools a bot has in a turn: the tools of the paired browsers and the built-in Chromium, each run through the working tab's lane.
//!
//! Follows desktop/desktop/browsertools.mjs (`BrowserExtensionTools`, `listedBrowserTools`).
//!
//! Differences from the JavaScript host, on purpose:
//! - A member's turn gets no browser tools. `turnAccess(chat, task)` is called there with the wrong arguments, so its member check never
//!   fires; the workspace's own filter caught it. Here the tool source checks, with the same rule the workspace uses.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::json as obj};
use bk_core::{Answer, Asking, Automation, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Chat, Run};
use regex::Regex;
use tokio_util::sync::CancellationToken;

use crate::{
    execution::pause,
    readiness::page_readiness,
    router::{BrowserRouter, Context},
    working::{Owner, WorkingTab},
};

const WATCH_MS: u64 = 500;

/// Whether a name is one a browser tool may have: `browser_` and up to 42 more lowercase letters or underscores.
fn name_ok(name: &str) -> bool {
    static NAME: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^browser_[a-z_]{1,42}$").expect("a fixed pattern"));
    NAME.is_match(name)
}

/// The tools of a list that are well formed, each name once.
pub fn listed_browser_tools(list: &[Value]) -> Vec<Value> {
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for tool in list {
        let Some(name) = tool.text("name").filter(|name| name_ok(name) && !seen.contains(name)) else { continue };
        if tool.text("description").is_none_or(|text| js::trim(text).is_empty()) {
            continue;
        }
        let parameters = tool.at("parameters");
        if !parameters.is_object() || parameters.text("type") != Some("object") {
            continue;
        }
        seen.push(name);
        out.push(tool.clone());
    }
    out
}

/// Whether nobody is there: a helper, a host dispatch, a subagent, a channel, a routine, a task, a workflow, a panel refresh or a reaction.
pub fn is_unattended_turn(chat: &Chat, run: Option<&Run>, held: &Map) -> bool {
    chat.extra.truthy("helper")
        || chat.extra.truthy("hostDispatch")
        || chat.extra.truthy("subagent")
        || chat.extra.truthy("channel")
        || run.is_some_and(|run| {
            run.extra.truthy("scheduleId")
                || run.workflow_run_id.is_some()
                || run.extra.truthy("proactive")
                || run.extra.at("recovery").truthy("proactiveCheck")
                || run.extra.truthy("unattended")
                || run.panel_id.is_some()
                || run.extra.truthy("routineId")
                || run.task_id.is_some()
                || run.extra.truthy("workflowId")
                || run.extra.truthy("reaction")
        })
        || held.truthy("unattended")
        || held.truthy("subagent")
}

/// Whether the turn is still the one that is running (`turnLive`), and the host is open.
fn live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    if ws.is_closing() || turn.state().stopped {
        return false;
    }
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.ended
}

/// The browser tools of a workspace.
pub struct BrowserToolSource {
    router: Arc<BrowserRouter>,
    working: Arc<WorkingTab>,
}

impl BrowserToolSource {
    pub fn new(router: Arc<BrowserRouter>, working: Arc<WorkingTab>) -> Self {
        Self { router, working }
    }

    /// How many tools there are and how many only read (`summary`).
    pub fn summary(&self) -> Value {
        let list = listed_browser_tools(&self.router.tools(false, false));
        obj!({"tools": list.len(), "readOnly": list.iter().filter(|tool| tool.yes("readOnly")).count()})
    }
}

/// What a turn is, read once at the start of its listing.
struct Facts {
    unattended: bool,
    member: bool,
    agent: bool,
    owner_only: bool,
    invited: bool,
    fork: Option<String>,
}

fn facts(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Option<Facts> {
    let state = ws.read();
    let chat = state.chat(&turn.chat_id)?;
    let held = turn.state().more.clone();
    let unattended = turn.run(&state, |run| is_unattended_turn(chat, Some(run), &held)).unwrap_or_else(|| is_unattended_turn(chat, None, &held));
    let people = ws.people(&state);
    let access = people.access(chat, &turn.sender);
    Some(Facts {
        unattended,
        member: access.member,
        agent: access.agent,
        owner_only: people.is_owner_only(chat),
        invited: !people.of(chat).invited.is_empty(),
        fork: chat.extra.text("activeFork").map(str::to_owned),
    })
}

/// Ends the wait of a call when the turn is no longer the live one.
struct Watch(tokio::task::JoinHandle<()>);

impl Drop for Watch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl ToolSource for BrowserToolSource {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(now) = facts(ws, turn) else { return Vec::new() };
        if now.member {
            return Vec::new();
        }
        listed_browser_tools(&self.router.tools(now.unattended, false))
            .into_iter()
            .map(|tool| {
                let name = tool.text("name").unwrap_or_default().to_owned();
                let (router, working) = (self.router.clone(), self.working.clone());
                let handler_name = name.clone();
                Tool::new(name, tool.text("description").unwrap_or_default(), tool.at("parameters").clone(), move |used| {
                    let (router, working, name) = (router.clone(), working.clone(), handler_name.clone());
                    async move { run(&router, &working, &name, used).await }
                })
                .family("browser")
            })
            .collect()
    }
}

async fn run(router: &Arc<BrowserRouter>, working: &Arc<WorkingTab>, name: &str, used: Use) -> Result<Answer> {
    let (ws, turn) = (used.ws.clone(), used.turn.clone());
    let now = facts(&ws, &turn);
    let unattended = now.as_ref().is_none_or(|facts| facts.unattended);
    let alive = {
        let (ws, turn) = (ws.clone(), turn.clone());
        move || live(&ws, &turn) && turn.run(&ws.read(), |_| ()).is_some()
    };
    if !alive() {
        return Err(Error::new("This turn is no longer active"));
    }
    let gone = used.cancel.child_token();
    let _watch = {
        let (gone, alive) = (gone.clone(), alive.clone());
        Watch(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(WATCH_MS)).await;
                if !alive() {
                    gone.cancel();
                    return;
                }
            }
        }))
    };
    let turn_cancel = turn.cancel.clone();
    let cancel = CancellationToken::new();
    {
        let (cancel, gone, turn_cancel) = (cancel.clone(), gone.clone(), turn_cancel.clone());
        tokio::spawn(async move {
            tokio::select! { () = gone.cancelled() => {}, () = turn_cancel.cancelled() => {} }
            cancel.cancel();
        });
    }
    let context =
        Context { cancel: Some(cancel.clone()), bot_id: Some(turn.speaking()), chat_id: Some(turn.chat_id.clone()), unattended, member: false, purchase: None };
    let scrubbed = |text: &str| ws.scrub(text);
    let outcome = call(router, working, name, &used, &context, unattended, &alive).await;
    cancel.cancel();
    match outcome {
        Ok(result) => {
            let raw = match &result {
                Value::String(text) => text.clone(),
                other => js::stringify(other),
            };
            Ok(Answer::Text(scrubbed(&raw)))
        }
        Err(error) => {
            let message = scrubbed(error.message());
            Err(match error.code() {
                Some(code) => Error::coded(code, message),
                None => Error::new(message),
            })
        }
    }
}

async fn call(
    router: &Arc<BrowserRouter>,
    working: &Arc<WorkingTab>,
    name: &str,
    used: &Use,
    context: &Context,
    unattended: bool,
    alive: &(impl Fn() -> bool + Clone + Send + Sync + 'static),
) -> Result<Value> {
    let (ws, turn) = (used.ws.clone(), used.turn.clone());
    let cancel = context.cancel.clone().unwrap_or_default();
    let mut input = if used.args.is_object() { used.args.clone() } else { obj!({}) };
    // Whether the person themself is at this chat: nobody else's words, no agent, nobody invited, and nothing automatic.
    let owner = {
        let (ws, turn, alive, cancel) = (ws.clone(), turn.clone(), alive.clone(), cancel.clone());
        move || match facts(&ws, &turn) {
            Some(now) => {
                !now.unattended
                    && alive()
                    && !cancel.is_cancelled()
                    && turn.sender.from.is_none()
                    && turn.sender.agent_origin.is_none()
                    && !now.member
                    && !now.agent
                    && now.owner_only
            }
            None => false,
        }
    };
    let fork = facts(&ws, &turn).and_then(|now| now.fork);
    if name == "browser_snapshot" && working.private_control() && owner() {
        let resume = "Resume browser";
        let confirm = {
            let (ws, turn, cancel) = (ws.clone(), turn.clone(), cancel.clone());
            move |device: Option<String>| async move {
                let Some(device) = device else { return Ok(false) };
                let view = obj!({"kind": "question", "title": "Finished entering private details?", "ownerOnly": true, "freeform": false,
                    "detail": "Resume lets the bot read this tab again. It does not approve a payment.", "choices": [resume, "Keep paused"]});
                let asking = Asking {
                    chat: turn.chat_id.clone(),
                    bot: turn.speaking(),
                    turn: Some(turn.clone()),
                    view: view.as_object().cloned().unwrap_or_default(),
                    detach: false,
                    timeout: Some(Duration::from_millis(120_000)),
                    cancel: cancel.clone(),
                    validate: None,
                    device: Some(device),
                };
                let answer = ws.asks.request(&ws, asking).await;
                Ok(answer.text("action") == Some("answer") && answer.text("value") == Some(resume))
            }
        };
        let pinned = working.resume_for_snapshot(&turn.speaking(), &turn.chat_id, fork.as_deref(), &input, owner.clone(), confirm).await?;
        if let Some(pinned) = pinned {
            input = pinned;
        }
    }
    let result = working
        .run(
            name,
            {
                let (router, working, ws, turn, input, context, alive, owner, fork) =
                    (router.clone(), working.clone(), ws.clone(), turn.clone(), input.clone(), context.clone(), alive.clone(), owner.clone(), fork.clone());
                let name = name.to_owned();
                move |check| async move {
                    if !alive() {
                        return Err(Error::new("This turn is no longer active"));
                    }
                    let cancel = context.cancel.clone();
                    let counted = ws.services.get::<dyn Automation>();
                    let who = obj!({"botId": turn.speaking(), "chatId": turn.chat_id});
                    let began = Instant::now();
                    let call = async {
                        Ok::<Value, Error>(if name == "browser_restart" {
                            restart(&router, &working, &ws, &turn, &context, unattended, &alive, &check).await?
                        } else {
                            let opened = router.call(&name, &input, &context).await?;
                            let can_read = || {
                                let state = ws.read();
                                matches!(ws.policy().of(&ws, &state, &turn, &turn.speaking(), "browser_snapshot", Some("browser")), "always" | "deferred")
                            };
                            let reads = !unattended && json::truthy(opened.at("snapshot")) && can_read();
                            let read = reads.then(|| {
                                let (router, context, input, ws, alive, check, opened) =
                                    (router.clone(), context.clone(), input.clone(), ws.clone(), alive.clone(), check.clone(), opened.clone());
                                let turn = turn.clone();
                                move || {
                                    let (router, context, input, ws, alive, check, opened, turn) = (
                                        router.clone(),
                                        context.clone(),
                                        input.clone(),
                                        ws.clone(),
                                        alive.clone(),
                                        check.clone(),
                                        opened.clone(),
                                        turn.clone(),
                                    );
                                    async move {
                                        check()?;
                                        let readable = {
                                            let state = ws.read();
                                            matches!(
                                                ws.policy().of(&ws, &state, &turn, &turn.speaking(), "browser_snapshot", Some("browser")),
                                                "always" | "deferred"
                                            )
                                        };
                                        if !alive() || !readable {
                                            return Err(Error::new("This page can no longer be read."));
                                        }
                                        let mut args = Map::new();
                                        args.put("browser", opened.at("browser").clone());
                                        args.put("tabId", opened.at("tabId").clone());
                                        if input.has("maxChars") {
                                            args.put("maxChars", input.at("maxChars").clone());
                                        }
                                        router.call("browser_snapshot", &Value::Object(args), &context).await
                                    }
                                }
                            });
                            page_readiness(&name, opened, read, |wait| {
                                let cancel = cancel.clone();
                                async move { pause(wait, cancel.as_ref()).await.map_err(Error::from) }
                            })
                            .await?
                        })
                    };
                    let answer = call.await;
                    if let Some(counted) = &counted {
                        let ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
                        counted.called("browser", &name, &input, answer.as_ref().ok(), ms, &who);
                    }
                    let mut answer = answer?;
                    let tab = json::whole(answer.at("tabId")).and_then(|id| u64::try_from(id).ok());
                    if !unattended
                        && answer.truthy("browser")
                        && let Some(tab) = tab.filter(|_| name != "browser_close_tab")
                    {
                        let owned = owner().then(|| Owner { bot_id: turn.speaking(), chat_id: turn.chat_id.clone(), fork_id: fork.clone() });
                        working.target(&js::string(answer.at("browser")), Some(tab), None, owned);
                        if let Some(counted) = counted {
                            answer = counted.observed(name.clone(), input.clone(), answer, who).await;
                        }
                    }
                    Ok(answer)
                }
            },
            None,
            true,
        )
        .await?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
async fn restart(
    router: &Arc<BrowserRouter>,
    working: &Arc<WorkingTab>,
    ws: &Arc<Workspace>,
    turn: &Arc<Turn>,
    context: &Context,
    unattended: bool,
    alive: &(impl Fn() -> bool + Clone + Send + Sync + 'static),
    check: &crate::working::Check,
) -> Result<Value> {
    let private = || facts(ws, turn).is_some_and(|now| !now.member && !now.invited);
    if unattended || !private() {
        return Err(Error::new("Restart requires a private owner chat."));
    }
    let restarted = router
        .restart_native(context, |count| {
            let (ws, turn, alive, check, cancel) = (ws.clone(), turn.clone(), alive.clone(), check.clone(), context.cancel.clone().unwrap_or_default());
            async move {
                let view = obj!({"kind": "permission", "risk": "high", "remember": false,
                    "title": "Restart built-in Chromium?", "detail": format!("This closes {count} built-in tab(s) across chats. Unsaved work will be lost.")});
                let asking = Asking {
                    chat: turn.chat_id.clone(),
                    bot: turn.speaking(),
                    turn: Some(turn.clone()),
                    view: view.as_object().cloned().unwrap_or_default(),
                    cancel,
                    ..Asking::default()
                };
                let answer = ws.asks.request(&ws, asking).await;
                check()?;
                Ok(answer.text("action") == Some("approve") && alive() && facts(&ws, &turn).is_some_and(|now| !now.member && !now.invited))
            }
        })
        .await?;
    if working.target_of().is_some_and(|(browser, _)| browser == "native") {
        working.target("native", None, None, None);
    }
    Ok(restarted)
}
