//! The parts of a pipeline that wait: running a stage in a chat or worktree, shipping a branch through a pull request,
//! and a person's or reviewer's decision on a gate.
//!
//! Follows `runStage`, `worktreeChat`, the Ship flows, `decide` and `resumeShips` in desktop/desktop/pipelines.mjs.
//! The state is held only for a moment at each step: every step finds its task again by id.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Workspace, rules};
use bk_state::State;
use bk_team::task_roles::{Actor, default_person_id, normalize_actor, task_assignee};

use crate::{
    Tasks,
    cx::{Cx, external_by_ref, truthy},
    pipelines::{NOTE_MAX, stage_in, system},
    updates::{can_steer, restore_updates_seen},
    util::{cut, id_of},
};

/// What the task must still be for a background step to go on.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cur {
    /// A pull request turn is being prepared.
    PrTurn,
    /// A gate is being prepared (it must not have been opened meanwhile).
    Gate,
    /// A branch is being shipped (the task must not have been stopped).
    Ship,
}

/// What shipping through a pull request left to do.
pub(crate) enum Shipped {
    Done,
    Pending { url: String },
}

fn done_like(status: Option<&str>) -> bool {
    matches!(status, Some("done" | "blocked" | "archived"))
}

fn format_check_wait(ms: i64) -> String {
    if ms >= 3_600_000 && ms % 3_600_000 == 0 {
        format!("{}h", ms / 3_600_000)
    } else if ms >= 60_000 && ms % 60_000 == 0 {
        format!("{}m", ms / 60_000)
    } else if ms >= 1_000 && ms % 1_000 == 0 {
        format!("{}s", ms / 1_000)
    } else {
        format!("{}ms", ms.max(0))
    }
}

/// What the first part of running a stage decided.
struct StagePlan {
    stage: Value,
    bot: String,
    bot_name: String,
    from: String,
    prompt: String,
    turn: Map,
    in_worktree: bool,
    unseen: bool,
    prev_id: Value,
    prev_seq: Value,
}

impl Cx<'_> {
    /// Whether a working task sitting in a Ship stage should be resumed across a restart instead of blocked.
    pub fn can_resume_ship(&self, task: &Value) -> bool {
        can_resume_ship_in(self.st, task)
    }

    /// Whether a background step may go on with this task.
    pub(crate) fn is_current(&self, task: &Value, stage: &str, cur: Cur) -> bool {
        if !self.owns(task) || task.text("stageId") != Some(stage) || done_like(task.text("status")) || self.closing() {
            return false;
        }
        match cur {
            Cur::PrTurn => true,
            Cur::Gate => !task.truthy("gate"),
            Cur::Ship => task.at("stoppedAt").is_null() && !self.me.is_closed(),
        }
    }

    /// A ship stage: checks whether the branch is already merged before running PR mode or pausing at a human Ship gate;
    /// `mode: "pr"` runs the assignee in the worktree thread to open a pull request; `bring_in` with gate `auto` ships on
    /// its own; otherwise Bring in waits for a person at its gate once verified not already merged.
    pub fn open_ship(&mut self, task: &mut Value, stage: &Value, by: &Value) {
        let name = stage.text("name").unwrap_or_default().to_owned();
        if stage.at("entryAction").text("mode") == Some("pr") && task_assignee(Some(task)).is_some_and(|a| a.kind == "bot") {
            if !task.truthy("threadChatId") {
                self.set_status(task, "ready", by, &format!("{name}: the assignee opens a pull request."), None);
                return;
            }
            self.prepare_ship_pr_turn(task, stage, by);
            return;
        }
        if stage.at("exitGate").text("kind") == Some("auto") {
            if !task.truthy("threadChatId") {
                self.pass(task, by, "Shipped.");
                return;
            }
            self.auto_ship(task, stage, by, true);
            return;
        }
        if !task.truthy("threadChatId") {
            let approvers = self.approvers(task);
            self.open_gate(task, stage, approvers, "merged");
            return;
        }
        self.prepare_ship_gate(task, stage, by, "bring_in");
    }

    /// Checks whether a branch is already merged before dispatching a `mode: "pr"` bot turn.
    pub fn prepare_ship_pr_turn(&mut self, task: &Value, stage: &Value, by: &Value) {
        let id = id_of(task).to_owned();
        if !self.me.starting.lock().insert(id.clone()) {
            return;
        }
        let (stage, by) = (stage.clone(), by.clone());
        self.fx.then(move |tasks| {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.ship_pr_turn_task(&id, &stage, &by).await });
        });
    }

    /// Checks whether a branch is already merged before pausing at a human-gated Ship stage.
    pub fn prepare_ship_gate(&mut self, task: &Value, stage: &Value, by: &Value, reason: &str) {
        let id = id_of(task).to_owned();
        if !self.me.starting.lock().insert(id.clone()) {
            return;
        }
        let (stage, by, reason) = (stage.clone(), by.clone(), reason.to_owned());
        self.fx.then(move |tasks| {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.ship_gate_task(&id, &stage, &by, &reason).await });
        });
    }

    /// An autonomous Ship stage for a task with a worktree thread: checks merged, then opens or reuses the pull request,
    /// waits for checks and merges, or brings the branch in locally when there is no GitHub remote.
    pub fn auto_ship(&mut self, task: &mut Value, stage: &Value, by: &Value, local_fallback: bool) {
        let id = id_of(task).to_owned();
        if !self.me.starting.lock().insert(id.clone()) {
            return;
        }
        if task.text("status") != Some("working") {
            let note = format!("{}: shipping the branch.", stage.text("name").unwrap_or_default());
            self.set_status(task, "working", by, &note, None);
        }
        let (stage, by) = (stage.clone(), by.clone());
        self.fx.then(move |tasks| {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.auto_ship_task(&id, &stage, &by, local_fallback).await });
        });
    }

    /// Continues waiting on pending PR checks (or resumes an approved Ship handoff after restart) in the background.
    pub fn watch_pull_request_ship(&mut self, task: &Value, stage: &Value, target: Option<Value>, url: Option<String>, by: &Value) {
        let id = id_of(task).to_owned();
        if !self.me.starting.lock().insert(id.clone()) {
            return;
        }
        let (stage, by) = (stage.clone(), by.clone());
        self.fx.then(move |tasks| {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.watch_task(&id, &stage, target, url, &by).await });
        });
    }

    /// The first part of running a stage: checks it, and makes the stage's message. None when an outside agent took it.
    fn stage_plan(&mut self, id: &str) -> Result<Option<StagePlan>> {
        let mut task = self.get(&Value::from(id))?;
        let stage = self.stage_of_task(&task);
        let action = stage.as_ref().map(|s| s.at("entryAction").clone()).unwrap_or_default();
        let runnable = action.text("kind") == Some("run") || (action.text("kind") == Some("ship") && action.text("mode") == Some("pr"));
        let Some(stage) = stage.filter(|_| runnable) else { return Err(Error::new("This stage has nothing to run.")) };
        if self.closing() {
            return Err(Error::new("Botkins is closing"));
        }
        let ship = action.text("kind") == Some("ship");
        let actor = if ship { task_assignee(Some(&task)) } else { self.stage_actor(&task, Some(&stage)) };
        if actor.as_ref().is_some_and(|a| a.kind == "external") {
            if ship {
                let reason = "An external agent cannot run local Ship stages.";
                self.block(&mut task, reason, &system());
                self.put(&task);
                return Err(Error::new(reason));
            }
            let resuming = task.at("stageRun").text("stageId") == stage.text("id") || task.truthy("pendingNote");
            let unseen = self.unseen_updates(&task);
            let prompt = self.external_stage_prompt(&task, &stage, resuming, &unseen);
            let result = self.start_external(&mut task, Some(&stage), Some(prompt));
            self.put(&task);
            return result.map(|_| None);
        }
        let Some(actor) = actor.filter(|a| a.kind == "bot") else { return Err(Error::new("Give the task to a bot first.")) };
        let Some(bot) = self.st.bot(&actor.id) else { return Err(Error::new("Unknown bot")) };
        let (bot_id, bot_name) = (bot.id.clone(), bot.name.clone());
        let from = task.text("status").unwrap_or_default().to_owned();
        let resuming = task.at("stageRun").text("stageId") == stage.text("id") || task.truthy("pendingNote");
        let unseen = self.unseen_updates(&task);
        let (prev_id, prev_seq) = (task.at("seenUpdateId").clone(), task.at("seenUpdateSeq").clone());
        let prompt = self.stage_prompt(&task, &stage, resuming, &unseen);
        // Advance the cursor before the stage turn starts so `on_turn_steerable` never repeats updates the prompt has.
        if let Some(last) = unseen.last().and_then(|u| u.text("id")) {
            let last = last.to_owned();
            self.mark_updates_seen(&mut task, &last);
        }
        let mut turn = Map::new();
        turn.insert("taskId".into(), id.into());
        turn.insert("pipelineStageId".into(), stage.at("id").clone());
        turn.insert("title".into(), format!("Task · {} · {}", stage.text("name").unwrap_or_default(), cut(task.text("title").unwrap_or_default(), 70)).into());
        for (key, value) in self.dispatch_options(&task) {
            turn.insert(key, value);
        }
        let in_worktree = action.text("where") == Some("worktree") || ship;
        self.put(&task);
        Ok(Some(StagePlan { stage, bot: bot_id, bot_name, from, prompt, turn, in_worktree, unseen: !unseen.is_empty(), prev_id, prev_seq }))
    }

    /// The chat for a plain stage: the task's chat when it is this bot's and free, else a new one.
    fn plain_chat_for(&mut self, id: &str, bot: &str) -> Result<String> {
        let task = self.get(&Value::from(id))?;
        let reuse = task.filled("chatId").is_some_and(|chat| {
            self.st.chat(chat).is_some_and(|c| c.bot_id == bot && !c.extra.truthy("job") && !c.extra.truthy("worktreeFrom")) && !self.ws.active.has(chat)
        });
        if reuse {
            return Ok(task.text("chatId").unwrap_or_default().to_owned());
        }
        self.create_chat(bot, &format!("Task · {}", cut(task.text("title").unwrap_or_default(), 80)), None)
    }
}

impl Tasks {
    /// Runs `work` on a task found by id, then puts it back. Nothing when the task is gone.
    pub(crate) fn tweak<R>(&self, ws: &Arc<Workspace>, id: &str, work: impl FnOnce(&mut Cx, &mut Value) -> R) -> Option<R> {
        self.with(ws, |cx| {
            let mut task = cx.find(id)?;
            let out = work(cx, &mut task);
            cx.put(&task);
            Some(out)
        })
    }

    fn current(&self, ws: &Arc<Workspace>, id: &str, stage: &str, cur: Cur) -> bool {
        self.with(ws, |cx| cx.find(id).is_some_and(|task| cx.is_current(&task, stage, cur)))
    }

    // ── Running a stage ─────────────────────────────────────────────────────────────────────────

    /// Starts a task's run stage in its chat or worktree thread. Called by `start` for a pipeline task.
    pub async fn run_stage(self: &Arc<Self>, id: &str) -> Result<()> {
        if !self.starting.lock().insert(id.to_owned()) {
            return Ok(());
        }
        let result = self.run_stage_held(id).await;
        self.starting.lock().remove(id);
        result
    }

    async fn run_stage_held(self: &Arc<Self>, id: &str) -> Result<()> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let files = self.ready_files(&ws, id);
        let Some(plan) = self.with(&ws, |cx| cx.stage_plan(id))? else { return Ok(()) };
        drop(files);
        let chat = if plan.in_worktree { self.worktree_chat(&ws, id, &plan).await } else { self.plain_chat(&ws, id, &plan) };
        let chat = match chat {
            Ok(Some(chat)) => chat,
            Ok(None) => {
                // Waiting for the person's yes on the worktree setup.
                self.tweak(&ws, id, |_, task| {
                    if plan.unseen {
                        restore_updates_seen(task, &plan.prev_id, &plan.prev_seq);
                    }
                });
                return Ok(());
            }
            Err(error) => {
                let message = error.to_string();
                self.tweak(&ws, id, |cx, task| {
                    if plan.unseen {
                        restore_updates_seen(task, &plan.prev_id, &plan.prev_seq);
                    }
                    cx.block(task, &message, &system());
                });
                return Err(error);
            }
        };
        self.with(&ws, |cx| {
            let Some(mut task) = cx.find(id) else { return };
            task.put("chatId", chat.clone());
            let seen = task.filled("seenUpdateId").map(str::to_owned);
            let mut run =
                json!({"stageId": plan.stage.at("id"), "botId": plan.bot, "where": if plan.in_worktree { "worktree" } else { "chat" }, "startedAt": now_ms()});
            if let Some(seen) = seen {
                run.put("seenUpdateId", seen);
            }
            task.put("stageRun", run);
            task.drop_field("pendingNote");
            task.drop_field("reviewerBotId");
            cx.clear_pending_reviews(id);
            let run_id = cx.st.runs().iter().find(|r| r.chat_id == chat && r.task_id.as_deref() == Some(id)).map(|r| r.id.clone());
            if let Some(run_id) = run_id {
                task.put("runId", run_id);
            }
            let note =
                if plan.from == "working" { String::new() } else { format!("{}: {} started.", plan.stage.text("name").unwrap_or_default(), plan.bot_name) };
            cx.set_status(&mut task, "working", &system(), &note, None);
            cx.put(&task);
            // Flush any updates that arrived during worktree setup if the turn already takes steers.
            if let Some(turn) = cx.ws.active.get(&chat)
                && can_steer(&turn)
                && !cx.unseen_updates(&task).is_empty()
            {
                cx.fx.then(move |tasks| {
                    let tasks = tasks.clone();
                    tokio::spawn(async move { tasks.on_turn_steerable(&chat, &turn).await });
                });
            }
        });
        Ok(())
    }

    /// A plain chat for a run stage.
    fn plain_chat(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, plan: &StagePlan) -> Result<Option<String>> {
        let chat = self.with(ws, |cx| cx.plain_chat_for(id, &plan.bot))?;
        let sent = ws.engine().send(ws, &chat, &plan.prompt, plan.turn.clone());
        sent.map(|_| Some(chat))
    }

    /// The task's git worktree thread for a run stage. The first time, a thread made like any coordinator thread (its setup
    /// commands still need the person's yes); after that, the same thread when the bot is its bot, else a chat of the
    /// stage's bot working in the same worktree. Without a project repository it falls back to a plain chat.
    async fn worktree_chat(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, plan: &StagePlan) -> Result<Option<String>> {
        enum Where {
            Thread(String),
            Beside { thread: String, project: String },
            New,
        }
        let jobs = self.links.jobs.clone();
        let place = self.with(ws, |cx| {
            let task = cx.find(id)?;
            let thread = task.filled("threadChatId").and_then(|t| cx.st.chat(t)).cloned();
            let open = thread.as_ref().is_some_and(|t| t.extra.at("job").text("where") == Some("worktree") && t.extra.at("job").text("state") == Some("open"));
            Some(match thread.filter(|_| open) {
                Some(thread) => {
                    if thread.bot_id == plan.bot && !cx.ws.active.has(&thread.id) && !jobs.is_busy(&thread.id) {
                        Where::Thread(thread.id.clone())
                    } else {
                        Where::Beside { thread: thread.id.clone(), project: thread.project_id.clone().unwrap_or_default() }
                    }
                }
                None => Where::New,
            })
        });
        let Some(place) = place else { return Err(Error::new("This task no longer exists.")) };
        match place {
            Where::Thread(thread) => {
                ws.engine().send(ws, &thread, &plan.prompt, plan.turn.clone())?;
                return Ok(Some(thread));
            }
            Where::Beside { thread, project } => {
                let chat = jobs.start_chat(std::slice::from_ref(&plan.bot), &project)?;
                self.with(ws, |cx| {
                    let title = cx.find(id).map(|t| cut(t.text("title").unwrap_or_default(), 70)).unwrap_or_default();
                    let path = cx.st.chat(&thread).map(|t| t.extra.at("job").at("path").clone()).unwrap_or_default();
                    if let Some(held) = cx.st.chat_mut(&chat) {
                        held.title = Some(format!("Task · {title}"));
                        held.extra.insert("worktreeFrom".into(), thread.clone().into());
                        held.extra.insert("worktree".into(), json!({"path": path, "threadChatId": thread}));
                    }
                });
                ws.engine().send(ws, &chat, &plan.prompt, plan.turn.clone())?;
                return Ok(Some(chat));
            }
            Where::New => {}
        }
        let project = self.with(ws, |cx| cx.find(id).and_then(|t| cx.project_of(&t)));
        let info = match project.as_ref().filter(|p| p.truthy("folder")) {
            Some(project) => jobs.setup_of(project.text("id").unwrap_or_default()).await?,
            None => json!({"repo": false}),
        };
        let Some(project) = project.filter(|_| truthy(info.at("repo")) && truthy(info.at("sha"))) else {
            self.tweak(ws, id, |cx, task| {
                let status = task.text("status").unwrap_or_default().to_owned();
                cx.record_history(task, &status, &status, &system(), "No git repository for this task's project: this stage works in a plain chat.", None);
            });
            return self.plain_chat(ws, id, plan);
        };
        if truthy(info.at("error")) {
            return Err(Error::new(js::string(info.at("error"))));
        }
        let project_name = project.text("name").unwrap_or_default().to_owned();
        let allowed = self.with(ws, |cx| cx.st.bot(&plan.bot).is_some_and(|bot| rules::can_use_project(cx.st, bot, &project)));
        if !allowed {
            return Err(Error::new(format!("{} has no access to {project_name}.", plan.bot_name)));
        }
        if truthy(info.at("hash")) && !truthy(info.at("approved")) {
            // The setup is the repository's: it runs only after the person said yes.
            self.tweak(ws, id, |cx, task| {
                let person = default_person_id(Some(task), None, Some(&project));
                if let Some(stage) = cx.stage_of_task(task) {
                    cx.open_gate(task, &stage, vec![Actor::new("person", person)], "setup");
                }
            });
            return Ok(None);
        }
        let title = self.with(ws, |cx| cx.find(id).map(|t| t.text("title").unwrap_or_default().to_owned())).unwrap_or_default();
        let result = jobs.start_thread(project.text("id").unwrap_or_default(), &plan.bot, &plan.prompt, &title, plan.turn.clone()).await?;
        let chat_id = js::string(result.at("chatId"));
        self.with(ws, |cx| {
            let branch = cx.st.chat(&chat_id).map(|c| c.extra.at("job").at("branch").clone()).unwrap_or_default();
            if let Some(held) = cx.st.chat_mut(&chat_id) {
                held.extra.object_mut("job").insert("taskId".into(), id.into());
            }
            if let Some(mut task) = cx.find(id) {
                task.put("threadChatId", chat_id.clone());
                if truthy(&branch) {
                    task.put("branch", branch);
                }
                cx.put(&task);
            }
        });
        if truthy(result.at("setupError")) {
            return Err(Error::new(js::string(result.at("setupError"))));
        }
        Ok(Some(chat_id))
    }

    // ── Ship ────────────────────────────────────────────────────────────────────────────────────

    /// Passes Ship when the branch is already merged (by GitHub PR or ancestor of `origin/<default>`).
    async fn pass_already_merged(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, merged: &Value, by: &Value, target: Option<&Value>) {
        let (thread, url) = self
            .tweak(ws, id, |_, task| {
                if truthy(merged.at("url")) && !task.truthy("prUrl") {
                    task.put("prUrl", merged.at("url").clone());
                }
                if let Some(commit) = merged.filled("mergeCommit") {
                    Cx::record_merge_commit(task, commit);
                }
                (task.filled("threadChatId").map(str::to_owned), if truthy(merged.at("url")) { merged.at("url").clone() } else { task.at("prUrl").clone() })
            })
            .unwrap_or_default();
        if let Some(thread) = thread {
            let info = json!({"url": url, "repo": target.map(|t| t.at("repo").clone()), "mergeCommit": merged.at("mergeCommit")});
            let _ = self.links.jobs.mark_merged(&thread, info).await;
        }
        let parts: Vec<String> =
            [merged.filled("url").map(str::to_owned), merged.filled("mergeCommit").map(|c| format!("as {c}"))].into_iter().flatten().collect();
        let note = if parts.is_empty() { "Merged.".to_owned() } else { format!("Merged ({}).", parts.join(" ")) };
        self.tweak(ws, id, |cx, task| cx.pass(task, by, &note));
    }

    async fn ship_pr_turn_task(self: &Arc<Self>, id: &str, stage: &Value, by: &Value) {
        let Some(ws) = self.ws() else { return };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let name = stage.text("name").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let mut should_tick = false;
        let thread = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("threadChatId").map(str::to_owned))).unwrap_or_default();
        let ready = |tasks: &Arc<Self>, ws: &Arc<Workspace>| {
            tasks.tweak(ws, id, |cx, task| cx.set_status(task, "ready", by, &format!("{name}: the assignee opens a pull request."), None));
        };
        let outcome: Result<()> = async {
            let target = jobs.pull_request_target(&thread).await.unwrap_or(None);
            if !self.current(&ws, id, &stage_id, Cur::PrTurn) {
                return Ok(());
            }
            let pr_url = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("prUrl").map(str::to_owned)));
            let already = jobs.branch_merged(&thread, target.as_ref(), pr_url.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if !self.current(&ws, id, &stage_id, Cur::PrTurn) {
                return Ok(());
            }
            if truthy(already.at("merged")) {
                self.pass_already_merged(&ws, id, &already, &system(), target.as_ref()).await;
                return Ok(());
            }
            ready(self, &ws);
            should_tick = true;
            Ok(())
        }
        .await;
        if outcome.is_err() && self.current(&ws, id, &stage_id, Cur::PrTurn) {
            ready(self, &ws);
            should_tick = true;
        }
        self.starting.lock().remove(id);
        if should_tick {
            self.wake();
        }
    }

    async fn ship_gate_task(self: &Arc<Self>, id: &str, stage: &Value, by: &Value, reason: &str) {
        let Some(ws) = self.ws() else { return };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let thread = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("threadChatId").map(str::to_owned))).unwrap_or_default();
        let open_gate = |tasks: &Arc<Self>, ws: &Arc<Workspace>| {
            tasks.tweak(ws, id, |cx, task| {
                let approvers = cx.approvers(task);
                cx.open_gate(task, stage, approvers, reason);
            });
        };
        let target = jobs.pull_request_target(&thread).await.unwrap_or(None);
        if self.current(&ws, id, &stage_id, Cur::Gate) {
            let pr_url = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("prUrl").map(str::to_owned)));
            let already = jobs.branch_merged(&thread, target.as_ref(), pr_url.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if self.current(&ws, id, &stage_id, Cur::Gate) {
                if truthy(already.at("merged")) {
                    self.pass_already_merged(&ws, id, &already, &system(), target.as_ref()).await;
                } else {
                    open_gate(self, &ws);
                }
            }
        }
        let _ = by;
        self.starting.lock().remove(id);
    }

    async fn auto_ship_task(self: &Arc<Self>, id: &str, stage: &Value, by: &Value, local_fallback: bool) {
        let Some(ws) = self.ws() else { return };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let outcome: Result<()> = async {
            let thread = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("threadChatId").map(str::to_owned))).unwrap_or_default();
            let target = jobs.pull_request_target(&thread).await.unwrap_or(None);
            if !self.current(&ws, id, &stage_id, Cur::Ship) {
                return Ok(());
            }
            let pr_url = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("prUrl").map(str::to_owned)));
            let already = jobs.branch_merged(&thread, target.as_ref(), pr_url.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if !self.current(&ws, id, &stage_id, Cur::Ship) {
                return Ok(());
            }
            if truthy(already.at("merged")) {
                self.pass_already_merged(&ws, id, &already, &system(), target.as_ref()).await;
                return Ok(());
            }
            if let Some(target) = target {
                self.ship_via_pull_request(&ws, id, stage, &target, &system(), true, Cur::Ship, true).await?;
                return Ok(());
            }
            if !local_fallback {
                self.tweak(&ws, id, |cx, task| {
                    let note = match task.filled("prUrl") {
                        Some(url) => format!("Pull request: {url}"),
                        None => "Shipped.".to_owned(),
                    };
                    cx.pass(task, &system(), &note);
                });
                return Ok(());
            }
            let result = jobs.bring_in(&thread, None).await?;
            if !self.current(&ws, id, &stage_id, Cur::Ship) {
                return Ok(());
            }
            if !truthy(result.at("ok")) {
                let conflicts: Vec<String> = result.list("conflicts").iter().map(js::string).collect();
                let message = format!("It clashes with your checkout in {}. Ask the bot to catch up first.", conflicts.join(", "));
                self.tweak(&ws, id, |cx, task| cx.block(task, &message, &system()));
                return Ok(());
            }
            // job.broughtIn usually already passed the gate; guard in case the event didn't fire.
            self.tweak(&ws, id, |cx, task| {
                if task.text("stageId") == Some(stage_id.as_str()) && task.text("status") != Some("done") {
                    if let Some(commit) = result.filled("commit") {
                        Cx::record_merge_commit(task, commit);
                    }
                    let note = format!("Brought in{}.", result.filled("commit").map(|c| format!(" as {c}")).unwrap_or_default());
                    cx.pass(task, &system(), &note);
                }
            });
            Ok(())
        }
        .await;
        if let Err(error) = outcome
            && self.current(&ws, id, &stage_id, Cur::Ship)
        {
            let message = if error.to_string().is_empty() { "Couldn't ship the branch.".to_owned() } else { error.to_string() };
            self.tweak(&ws, id, |cx, task| cx.block(task, &message, &system()));
        }
        let _ = by;
        self.starting.lock().remove(id);
    }

    async fn watch_task(self: &Arc<Self>, id: &str, stage: &Value, target: Option<Value>, url: Option<String>, by: &Value) {
        let Some(ws) = self.ws() else { return };
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let outcome: Result<()> = async {
            let thread = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("threadChatId").map(str::to_owned))).unwrap_or_default();
            let resolved = match target {
                Some(target) => Some(target),
                None => jobs.pull_request_target(&thread).await.unwrap_or(None),
            };
            if !self.current(&ws, id, &stage_id, Cur::Ship) {
                return Ok(());
            }
            let task_url = self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("prUrl").map(str::to_owned)));
            let known = url.clone().or(task_url);
            let already = jobs.branch_merged(&thread, resolved.as_ref(), known.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if !self.current(&ws, id, &stage_id, Cur::Ship) {
                return Ok(());
            }
            if truthy(already.at("merged")) {
                self.pass_already_merged(&ws, id, &already, by, resolved.as_ref()).await;
                return Ok(());
            }
            let Some(resolved) = resolved else {
                self.tweak(&ws, id, |cx, task| cx.block(task, "This repository has no GitHub remote, or the GitHub CLI isn't signed in.", &system()));
                return Ok(());
            };
            let pr_url = url.or_else(|| self.with(&ws, |cx| cx.find(id).and_then(|t| t.filled("prUrl").map(str::to_owned))));
            match pr_url {
                Some(pr_url) => {
                    self.finish_pull_request_ship(&ws, id, stage, &resolved, &pr_url, by, true, Cur::Ship).await?;
                }
                None => {
                    self.ship_via_pull_request(&ws, id, stage, &resolved, by, true, Cur::Ship, true).await?;
                }
            }
            Ok(())
        }
        .await;
        if let Err(error) = outcome
            && self.current(&ws, id, &stage_id, Cur::Ship)
        {
            let message = if error.to_string().is_empty() { "Couldn't ship the branch.".to_owned() } else { error.to_string() };
            self.tweak(&ws, id, |cx, task| cx.block(task, &message, &system()));
        }
        self.starting.lock().remove(id);
    }

    /// Ships a branch through GitHub's pull request flow: checks already-merged (unless skipped), opens or reuses the PR,
    /// waits for required checks, sends back to Build on check failure, and merges with the repository's merge method.
    #[allow(clippy::too_many_arguments)]
    async fn ship_via_pull_request(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        id: &str,
        stage: &Value,
        target: &Value,
        by: &Value,
        wait_inline: bool,
        cur: Cur,
        skip_merged_check: bool,
    ) -> Result<Shipped> {
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let (thread, title, body, pr_url) = self
            .with(ws, |cx| {
                let task = cx.find(id)?;
                Some((
                    task.text("threadChatId").unwrap_or_default().to_owned(),
                    task.text("title").unwrap_or_default().to_owned(),
                    cx.pull_request_body(&task),
                    task.filled("prUrl").map(str::to_owned),
                ))
            })
            .ok_or_else(|| Error::new("This task no longer exists."))?;
        if !skip_merged_check {
            let already = jobs.branch_merged(&thread, Some(target), pr_url.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if !self.current(ws, id, &stage_id, cur) {
                return Ok(Shipped::Done);
            }
            if truthy(already.at("merged")) {
                self.pass_already_merged(ws, id, &already, by, Some(target)).await;
                return Ok(Shipped::Done);
            }
        }
        let pr = jobs.open_pull_request(&thread, &title, &body, pr_url.as_deref()).await?;
        if !self.current(ws, id, &stage_id, cur) {
            return Ok(Shipped::Done);
        }
        if truthy(pr.at("empty")) {
            self.tweak(ws, id, |cx, task| cx.pass(task, by, "Nothing to ship: the branch has no changes."));
            return Ok(Shipped::Done);
        }
        let url = js::string(pr.at("url"));
        self.tweak(ws, id, |_, task| task.put("prUrl", url.clone()));
        self.finish_pull_request_ship(ws, id, stage, target, &url, by, wait_inline, cur).await
    }

    /// Waits for required checks on `url` and merges once green, sending back on check failure or blocking on merge errors or timeout.
    #[allow(clippy::too_many_arguments)]
    async fn finish_pull_request_ship(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        id: &str,
        stage: &Value,
        target: &Value,
        url: &str,
        by: &Value,
        wait_inline: bool,
        cur: Cur,
    ) -> Result<Shipped> {
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let jobs = self.links.jobs.clone();
        let max_wait = jobs.check_max_wait_ms();
        let thread = self.with(ws, |cx| cx.find(id).and_then(|t| t.filled("threadChatId").map(str::to_owned))).unwrap_or_default();
        let repo = js::string(target.at("repo"));
        let mut checks = jobs.pull_request_checks(&thread, url, &repo).await?;
        while checks.text("state") == Some("pending") {
            if !self.current(ws, id, &stage_id, cur) {
                return Ok(Shipped::Done);
            }
            let started = self
                .tweak(ws, id, |_, task| {
                    if !task.truthy("shipChecksStartedAt") {
                        task.put("shipChecksStartedAt", now_ms());
                    }
                    task.whole("shipChecksStartedAt").unwrap_or_else(now_ms)
                })
                .unwrap_or_else(now_ms);
            if !wait_inline {
                return Ok(Shipped::Pending { url: url.to_owned() });
            }
            let elapsed = now_ms() - started;
            if elapsed >= max_wait {
                let pending: Vec<String> = checks.list("pendingNames").iter().map(js::string).collect();
                let names =
                    if pending.is_empty() { checks.list("checks").iter().filter_map(|c| c.filled("name").map(str::to_owned)).collect() } else { pending };
                let message = format!(
                    "Required checks still pending after {}{}",
                    format_check_wait(max_wait),
                    if names.is_empty() { ".".to_owned() } else { format!(": {}", names.join(", ")) }
                );
                self.tweak(ws, id, |cx, task| cx.block(task, &message, &system()));
                return Ok(Shipped::Done);
            }
            let remaining = max_wait - elapsed;
            tokio::time::sleep(Duration::from_millis(jobs.check_poll_ms().min(remaining).max(0) as u64)).await;
            if !self.current(ws, id, &stage_id, cur) {
                return Ok(Shipped::Done);
            }
            checks = jobs.pull_request_checks(&thread, url, &repo).await?;
        }
        if !self.current(ws, id, &stage_id, cur) {
            return Ok(Shipped::Done);
        }
        self.tweak(ws, id, |_, task| task.drop_field("shipChecksStartedAt"));
        match checks.text("state") {
            Some("failed") => {
                let summary = checks.filled("summary").map(|s| format!(":\n{s}")).unwrap_or_else(|| ".".into());
                let feedback = format!("Required pull request checks failed on {url}{summary}");
                self.tweak(ws, id, |cx, task| cx.send_back_from_ship(task, stage, &feedback));
                return Ok(Shipped::Done);
            }
            Some("error") => {
                let already = jobs.branch_merged(&thread, Some(target), Some(url)).await.unwrap_or_else(|_| json!({"merged": false}));
                if !self.current(ws, id, &stage_id, cur) {
                    return Ok(Shipped::Done);
                }
                if truthy(already.at("merged")) {
                    self.pass_already_merged(ws, id, &already, by, Some(target)).await;
                    return Ok(Shipped::Done);
                }
                let message = checks.filled("message").unwrap_or("Couldn't read required pull request checks.").to_owned();
                self.tweak(ws, id, |cx, task| cx.block(task, &message, &system()));
                return Ok(Shipped::Done);
            }
            _ => {}
        }
        let bypass = self
            .with(ws, |cx| {
                let task = cx.find(id)?;
                Some(match task.at("shipBypassRules") {
                    Value::Bool(b) => *b,
                    _ => cx.project_of(&task).is_some_and(|p| p.truthy("shipBypassRules")),
                })
            })
            .unwrap_or(false);
        let merged = jobs.merge_pull_request(&thread, url, &repo, bypass).await?;
        if !self.current(ws, id, &stage_id, cur) {
            return Ok(Shipped::Done);
        }
        if !truthy(merged.at("ok")) {
            let reason = merged.filled("reason").unwrap_or("Couldn't merge pull request.").to_owned();
            self.tweak(ws, id, |cx, task| cx.block(task, &reason, &system()));
            return Ok(Shipped::Done);
        }
        self.tweak(ws, id, |cx, task| {
            if let Some(merged_url) = merged.filled("url") {
                task.put("prUrl", merged_url);
            }
            if let Some(commit) = merged.filled("mergeCommit") {
                Cx::record_merge_commit(task, commit);
            }
            let commit = merged.filled("mergeCommit").map(|c| format!(" ({c})")).unwrap_or_default();
            let note = if truthy(merged.at("alreadyMerged")) {
                format!("Merged{commit}.")
            } else {
                format!("Merged pull request: {}{commit}.", merged.filled("url").unwrap_or(url))
            };
            cx.pass(task, by, &note);
        });
        Ok(Shipped::Done)
    }

    /// Resumes every working Ship task that survived a service restart.
    pub fn resume_ships(self: &Arc<Self>) {
        let Some(ws) = self.ws() else { return };
        if self.is_closed() || ws.is_closing() {
            return;
        }
        self.with(&ws, |cx| {
            let ids: Vec<String> = cx.all().iter().filter(|t| cx.can_resume_ship(t)).map(|t| id_of(t).to_owned()).collect();
            for id in ids {
                let Some(mut task) = cx.find(&id) else { continue };
                let Some(stage) = cx.stage_of_task(&task) else { continue };
                if stage.at("exitGate").text("kind") == Some("auto") {
                    let local = stage.at("entryAction").text("mode") != Some("pr");
                    cx.auto_ship(&mut task, &stage, &system(), local);
                } else {
                    let by: Value = task.filled("shipApprovedBy").unwrap_or("person").into();
                    let url = task.filled("prUrl").map(str::to_owned);
                    cx.watch_pull_request_ship(&task, &stage, None, url, &by);
                }
                cx.put(&task);
            }
        });
    }

    /// Whether any working Ship task survived a restart and should be resumed.
    pub fn has_resumable_ship(&self, ws: &Arc<Workspace>) -> bool {
        self.with(ws, |cx| cx.all().iter().any(|t| cx.can_resume_ship(t)))
    }

    // ── Gate decisions ──────────────────────────────────────────────────────────────────────────

    /// A person's or reviewer's decision on an open gate: "approve" or "send_back" (with a note), or "ship" (Bring in now).
    /// `actor` is `{ kind, id }`. Review gates count each reviewer under the stage's rule; other gates pass on one approval.
    pub async fn decide(self: &Arc<Self>, task_id: &str, decision: &str, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Value> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let step = self.with(&ws, |cx| cx.decide_sync(task_id, decision, actor, note, delegate))?;
        match step {
            Decided::Done(task) => Ok(task),
            Decided::Setup { by, words, project, stage } => {
                let info = self.links.jobs.setup_of(&project).await?;
                self.with(&ws, |cx| {
                    let mut task = cx.get(&Value::from(task_id))?;
                    if truthy(info.at("hash")) && !truthy(info.at("approved")) {
                        return Err(Error::new("Allow this project's worktree setup commands on its Repo card first."));
                    }
                    task.drop_field("gate");
                    let text = format!(
                        "{} gate passed: worktree setup allowed{}.",
                        stage.text("name").unwrap_or_default(),
                        if words.is_empty() { String::new() } else { format!(" ({words})") }
                    );
                    let recorded = cx.record_update(&mut task, &by, &text, "gate", false, false);
                    cx.after_update(task_id, recorded);
                    cx.set_status(&mut task, "ready", &by, &format!("{}: setup allowed.", stage.text("name").unwrap_or_default()), None);
                    cx.put(&task);
                    Ok(task)
                })
            }
            Decided::Ship { by, words, stage } => self.decide_ship(&ws, task_id, &by, &words, &stage).await,
        }
    }

    async fn decide_ship(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, by: &Value, words: &str, stage: &Value) -> Result<Value> {
        if !self.starting.lock().insert(id.to_owned()) {
            return Err(Error::new("Ship is already running for this task."));
        }
        let jobs = self.links.jobs.clone();
        let stage_id = stage.text("id").unwrap_or_default().to_owned();
        let mut handoff: Option<(Value, String)> = None;
        let result: Result<Value> = async {
            let (thread, pr_url) = self
                .with(ws, |cx| cx.find(id).map(|t| (t.text("threadChatId").unwrap_or_default().to_owned(), t.filled("prUrl").map(str::to_owned))))
                .ok_or_else(|| Error::new("This task no longer exists."))?;
            let target = jobs.pull_request_target(&thread).await.unwrap_or(None);
            let already = jobs.branch_merged(&thread, target.as_ref(), pr_url.as_deref()).await.unwrap_or_else(|_| json!({"merged": false}));
            if truthy(already.at("merged")) {
                self.pass_already_merged(ws, id, &already, by, target.as_ref()).await;
                return self.with(ws, |cx| cx.get(&Value::from(id)));
            }
            if let Some(target) = target {
                self.tweak(ws, id, |cx, task| {
                    task.drop_field("gate");
                    task.put("shipApprovedBy", by.clone());
                    cx.set_status(task, "working", by, &format!("{}: shipping via pull request.", stage.text("name").unwrap_or_default()), None);
                });
                let outcome = match self.ship_via_pull_request(ws, id, stage, &target, by, false, Cur::Ship, true).await {
                    Ok(outcome) => outcome,
                    Err(error) => {
                        if self.current(ws, id, &stage_id, Cur::Ship) {
                            let message = if error.to_string().is_empty() { "Couldn't ship the branch.".to_owned() } else { error.to_string() };
                            self.tweak(ws, id, |cx, task| cx.block(task, &message, &system()));
                        }
                        Shipped::Done
                    }
                };
                if let Shipped::Pending { url } = outcome
                    && self.current(ws, id, &stage_id, Cur::Ship)
                {
                    handoff = Some((target, url));
                }
                return self.with(ws, |cx| cx.get(&Value::from(id)));
            }
            let result = jobs.bring_in(&thread, (!words.is_empty()).then_some(words)).await?;
            if !truthy(result.at("ok")) {
                let conflicts: Vec<String> = result.list("conflicts").iter().map(js::string).collect();
                return Err(Error::new(format!("It clashes with your checkout in {}. Ask the bot to catch up first.", conflicts.join(", "))));
            }
            // job.broughtIn passed the gate.
            self.with(ws, |cx| cx.get(&Value::from(id)))
        }
        .await;
        self.starting.lock().remove(id);
        if let Some((target, url)) = handoff {
            self.with(ws, |cx| {
                if let Some(task) = cx.find(id) {
                    cx.watch_pull_request_ship(&task, stage, Some(target), Some(url), by);
                }
            });
        }
        result
    }
}

/// What the part of `decide` that does not wait did.
pub(crate) enum Decided {
    Done(Value),
    /// The setup of the project's worktree is the question: waits for the project's repository.
    Setup {
        by: Value,
        words: String,
        project: String,
        stage: Value,
    },
    /// Bring in now: waits for jobs.
    Ship {
        by: Value,
        words: String,
        stage: Value,
    },
}

impl Cx<'_> {
    fn decide_sync(&mut self, task_id: &str, decision: &str, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Decided> {
        let mut task = self.get(&Value::from(task_id))?;
        let result = self.decide_inner(&mut task, decision, actor, note, delegate);
        self.put(&task);
        result
    }

    fn decide_inner(&mut self, task: &mut Value, decision: &str, actor: &Value, note: &Value, delegate: Option<&str>) -> Result<Decided> {
        let stage = self.stage_of_task(task);
        let Some(stage) = stage.filter(|_| task.truthy("gate")) else { return Err(Error::new("This task isn't waiting at a gate.")) };
        if !["approve", "send_back", "ship"].contains(&decision) {
            return Err(Error::new("Use approve, send_back or ship."));
        }
        let who = normalize_actor(Some(actor), true, "actor")?.ok_or_else(|| Error::new("Give the actor as { kind, id }."))?;
        let gate_kind = task.at("gate").text("kind").unwrap_or_default().to_owned();
        if who.kind == "external" {
            if decision == "ship" || (gate_kind != "reviewers_all" && gate_kind != "reviewers_any") {
                return Err(Error::new("An external agent can only decide review gates it is assigned to."));
            }
            let assignee = task_assignee(Some(task));
            if assignee.as_ref().is_some_and(|a| a.kind == "external" && a.id == who.id)
                || task.at("externalAttribution").text("agentId") == Some(who.id.as_str())
            {
                return Err(Error::new("An external agent cannot review a task it is assigned to or produced."));
            }
        }
        let (owner, listed) = self.gate_vote(task, &who);
        if !owner && !listed {
            return Err(Error::new("Only the owner or someone this gate waits on can decide it."));
        }
        let by: Value = match delegate {
            Some(d) => d.into(),
            None => match who.kind {
                "bot" => who.id.clone().into(),
                "external" => external_by_ref(&who.id).into(),
                _ if who.id == "owner" => "person".into(),
                _ => who.id.clone().into(),
            },
        };
        let words = match note {
            Value::String(text) => js::head(js::trim(text), NOTE_MAX).to_owned(),
            _ => String::new(),
        };
        let stage_name = stage.text("name").unwrap_or_default().to_owned();
        let reason = task.at("gate").text("reason").unwrap_or_default().to_owned();
        let id = id_of(task).to_owned();
        if reason == "setup" {
            if decision == "send_back" {
                self.block(task, if words.is_empty() { "The worktree setup wasn't allowed." } else { &words }, &by);
                return Ok(Decided::Done(task.clone()));
            }
            return Ok(Decided::Setup { by, words, project: task.text("projectId").unwrap_or_default().to_owned(), stage });
        }
        if decision == "send_back" {
            if reason == "work" {
                self.block(task, if words.is_empty() { "Sent back." } else { &words }, &by);
                return Ok(Decided::Done(task.clone()));
            }
            self.send_back(task, &by, &words, None)?;
            return Ok(Decided::Done(task.clone()));
        }
        if (decision == "ship" || reason == "bring_in") && task.truthy("threadChatId") {
            return Ok(Decided::Ship { by, words, stage });
        }
        if gate_kind == "reviewers_all" || gate_kind == "reviewers_any" {
            let key = format!("{}:{}", who.kind, who.id);
            let from = (who.kind == "external").then(|| self.me.links.external.attribution_of(&who.id)).flatten();
            let voter = match delegate {
                Some(d) => Actor::new("bot", d),
                None => who.clone(),
            };
            let mut vote = Map::new();
            vote.insert("decision".into(), "approved".into());
            if !words.is_empty() {
                vote.insert("note".into(), words.clone().into());
            }
            vote.insert("at".into(), now_ms().into());
            vote.insert("byName".into(), self.actor_label(&voter.to_value()).unwrap_or_else(|| voter.id.clone()).into());
            if let Some(from) = from {
                vote.insert("from".into(), from);
            }
            task.object_mut("reviewDecisions").insert(key, Value::Object(vote));
            let state = self.gate_review_state(task);
            if state.outcome == "approved" || (owner && !listed) {
                let count = if state.reviewers.len() > 1 { format!(" ({}/{})", state.approved.len(), state.reviewers.len()) } else { String::new() };
                let text = format!("{stage_name} gate approved{count}{}", if words.is_empty() { ".".to_owned() } else { format!(": {words}") });
                let recorded = self.record_update(task, &by, &text, "gate", false, false);
                self.after_update(&id, recorded);
                let note =
                    if state.reviewers.len() > 1 { format!("Approved ({}/{}).", state.approved.len(), state.reviewers.len()) } else { "Approved.".to_owned() };
                self.pass(task, &by, &note);
                return Ok(Decided::Done(task.clone()));
            }
            if !words.is_empty() {
                let recorded = self.record_update(task, &by, &format!("{stage_name} review note (approved): {words}"), "gate", false, false);
                self.after_update(&id, recorded);
            }
            task.object_mut("gate").insert("waitingOn".into(), Value::Array(state.pending.iter().map(Actor::to_value).collect()));
            let next_bot = state.pending.iter().find(|r| r.kind == "bot").map(|r| r.id.clone());
            let prev = task.text("reviewerBotId").map(str::to_owned);
            self.clear_pending_reviews(&id);
            match &next_bot {
                Some(bot) => task.put("reviewerBotId", bot.clone()),
                None => task.drop_field("reviewerBotId"),
            }
            let progress = format!("Approved ({}/{}). Waiting on the others.", state.approved.len(), state.reviewers.len());
            self.record_history(task, "review", "review", &by, &progress, None);
            task.put("updatedAt", now_ms());
            if let Some(next) = next_bot.filter(|next| Some(next.as_str()) != prev.as_deref()) {
                let _ = next;
                let reply = task.text("result").unwrap_or_default().to_owned();
                self.notify_creator(task, false, false, &reply);
            }
            return Ok(Decided::Done(task.clone()));
        }
        let text = format!("{stage_name} gate approved{}", if words.is_empty() { ".".to_owned() } else { format!(": {words}") });
        let recorded = self.record_update(task, &by, &text, "gate", false, false);
        self.after_update(&id, recorded);
        let pass_note = if !words.is_empty() {
            words
        } else if reason == "work" {
            "Done.".to_owned()
        } else {
            "Approved.".to_owned()
        };
        self.pass(task, &by, &pass_note);
        Ok(Decided::Done(task.clone()))
    }
}

/// Whether a working task sitting in a Ship stage should be resumed across a restart instead of blocked.
pub(crate) fn can_resume_ship_in(st: &State, task: &Value) -> bool {
    if task.text("status") != Some("working") || !task.at("stoppedAt").is_null() || !task.truthy("threadChatId") || task.text("kind") == Some("epic") {
        return false;
    }
    let Some(stage) = stage_in(st, task) else { return false };
    if stage.at("entryAction").text("kind") != Some("ship") {
        return false;
    }
    if stage.at("exitGate").text("kind") == Some("auto") {
        if stage.at("entryAction").text("mode") == Some("pr") {
            let id = stage.text("id").unwrap_or_default();
            return task.truthy("prUrl") || task.at("stageResults").truthy(id);
        }
        return true;
    }
    !task.truthy("gate") && (task.truthy("prUrl") || task.truthy("shipApprovedBy"))
}
