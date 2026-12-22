//! What runs around a routed turn's root: the tool-less legs (critics, the judge), the workers a
//! Cascade's repair uses, the review after the root's reply, the end of the turn and its trace.
//!
//! Follows `leg`, `judgeModel`, `judgeWork`, `afterTurn`, `applyDraft`, `endTurn`, `work`,
//! `workerSelection` and `settle` of router.mjs, and `routerAfterTurn` of workspace.mjs.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Ask, AskSession, Turn, Workspace};
use bk_models::{
    details::meter_limit,
    failover::{Needs, health_failure, turn_needs},
};
use bk_state::{Run, State};
use bk_teamwork::subagents::WorkerSpec;
use parking_lot::Mutex;

use crate::{
    host::{LivePlan, RouterHost},
    orchestration::{Delegation, Resolution, check_dispatch, resolve_delegation, scoped_rules},
    pick::{Candidate, Env, candidates, selection_of},
    plan::{change_step, clip_block, effort_for, finish_step, route_step, settled},
    policy::{self, leg_budget},
    pool::{has_role, infer_tier, model_family, pool_key},
    prepare::{Rec, store_rec},
    prompts::{
        ACCEPT_SCORE, CRITIC_MAX_TOKENS, JUDGE_MAX_TOKENS, LEG_TIMEOUT_MS, critic_found, critic_prompt, judge_prompt, last_check_output, parse_judge,
        repair_task, revise_prompt, worker_context,
    },
    record::{decision_cost, last_of_run, recent, record_decision_usage_in, record_of, turn_message},
    sandbox::{KEEP_REASON, apply_sandbox, diff_trees, keep_sandbox, remove_sandbox, snapshot},
    trace::{router_counters, router_saving, router_trace},
};

/// What the person is told when a Cascade's draft didn't pass review and its repair didn't finish.
pub const ROUTER_DRAFT_FAILED: &str =
    "Botkins Router couldn't finish this: the first attempt didn't pass review and the fix didn't complete, so nothing was changed. Please try again.";

/// One tool-less leg: a critic or the judge.
pub struct Leg {
    pub selection: Value,
    pub prompt: String,
    /// "critic" or "judge".
    pub role: &'static str,
    pub max_tokens: i64,
    pub timeout_ms: i64,
    /// Models the delegation rules may not choose for it.
    pub exclude: Vec<Value>,
    pub first: bool,
    /// Whether the text is in the format asked, when it must be.
    pub valid: Option<fn(&str) -> bool>,
}

/// What a worker's model is asked of the delegation rules.
pub struct WorkerAsk {
    pub selection: Value,
    pub role: String,
    pub bot: String,
    pub tier: Option<String>,
    pub needs: Needs,
    pub min_context: f64,
    pub exclude: Vec<Value>,
    pub first: bool,
    pub critic: bool,
}

/// One worker of a workflow, on a pool model, through the subagent pipeline.
pub struct WorkSpec {
    pub selection: Value,
    pub body: String,
    pub label: String,
    pub role: &'static str,
    pub tier: Option<String>,
    pub writable: bool,
    pub needs: Needs,
    pub min_context: f64,
    pub exclude: Vec<Value>,
    pub first: bool,
    pub wait_ms: Option<u64>,
    pub exact_wait: bool,
    pub parent_agent_id: Option<String>,
    pub folder: Option<String>,
}

/// The judge's verdict on a Cascade's work.
#[derive(Clone, Debug)]
pub struct Verdict {
    pub score: i64,
    pub notes: String,
    pub accepted: bool,
}

/// What the root's reply came to after its legs ran.
#[derive(Clone, Debug, PartialEq)]
pub enum Next {
    /// Nothing more.
    Nothing,
    /// Critique found problems: one more turn in the same root session with this prompt.
    Revise(String),
    /// The draft was judged well enough (and applied, or `append` says why not).
    Accepted { append: Option<String> },
    /// A stronger model repaired it: the reply is its text.
    Replaced(String),
    /// A Cascade draft was not accepted and no repair finished: the draft must not be shown.
    Failed,
}

fn step_kind(label: &str, role: &str) -> &'static str {
    let kind = |word: &str| match word {
        "draft" => Some("draft"),
        "escalate" => Some("escalate"),
        "frontier" => Some("frontier"),
        "review" => Some("review"),
        "revise" => Some("revise"),
        "repair" => Some("repair"),
        _ => None,
    };
    kind(&label.split(' ').next().unwrap_or_default().to_lowercase()).or_else(|| kind(role)).unwrap_or("draft")
}

fn requests_len(run: &Run) -> usize {
    run.usage.as_ref().map_or(0, |usage| usage.list("requests").len())
}

impl RouterHost {
    fn live(&self, ws: &Workspace, turn: &Turn) -> bool {
        turn.is_live() && !ws.is_closing()
    }

    /// The rules for the model of a worker: preferences may reorder eligible workers, not add a provider
    /// outside the pool, drop a required tier, duplicate critics or turn a review into self-review.
    pub async fn worker_selection(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, rec: &Rec, ask: WorkerAsk) -> Result<Resolution> {
        let WorkerAsk { selection, role, bot, tier, needs, min_context, exclude, first, critic } = ask;
        let work_type = {
            let state = ws.read();
            let record = rec.snap();
            let from_run = turn
                .run(&state, |run| {
                    run.extra.filled("pipelineStageId").map(str::to_owned).or_else(|| run.extra.at("orchestration").filled("workType").map(str::to_owned))
                })
                .flatten();
            record.filled("workType").map(str::to_owned).or(from_run)
        };
        let scope_role = if role == "repair" { "escalate".to_owned() } else { role.clone() };
        if scoped_rules(&ws.read(), Some(&scope_role), Some(&bot), work_type.as_deref(), None).is_empty() {
            return Ok(Resolution { selection, trace: None });
        }
        let record = rec.snap();
        let draft =
            record.list("workers").iter().rev().find(|worker| worker.text("role") == Some("draft")).cloned().unwrap_or_else(|| record.at("parent").clone());
        let parent = record.at("parent").clone();
        let pool = ws.read().settings().at("router").list("pool").to_vec();
        let accept: Arc<dyn Fn(&Value) -> bool + Send + Sync> = {
            let (scope_role, draft, pool, tier) = (scope_role.clone(), draft.clone(), pool, tier);
            Arc::new(move |row: &Value| {
                if !first || exclude.iter().any(|each| pool_key(each) == pool_key(row)) {
                    return false;
                }
                if matches!(scope_role.as_str(), "review" | "escalate") && pool_key(&draft) == pool_key(row) {
                    return false;
                }
                if critic && model_family(row) == model_family(&parent) {
                    return false;
                }
                let entry = pool.iter().find(|entry| pool_key(entry) == pool_key(row) && (!entry.truthy("source") || entry.at("source") == row.at("source")));
                let Some(entry) = entry else { return false };
                if crate::pick::decision_only(row) || tier.as_deref().is_some_and(|tier| !has_role(entry, tier)) {
                    return false;
                }
                if scope_role == "review" && !has_role(entry, "reviewer") && infer_tier(row) == "fast" {
                    return false;
                }
                let limit = meter_limit(row).unwrap_or(0.0);
                !(min_context > 0.0 && limit > 0.0 && limit < min_context)
            })
        };
        let delegation = Delegation {
            role: Some(scope_role.clone()),
            work_type,
            bot_id: Some(bot),
            selection,
            source: Some("router".into()),
            needs: Some(needs),
            accept: Some(accept),
            ..Delegation::default()
        };
        let result = resolve_delegation(ws, delegation).await.inspect_err(|_| rec.fallback("delegation-policy"))?;
        if role == "escalate"
            && pool_key(&result.selection) == pool_key(&draft)
            && crate::plan::effort_rank(result.selection.text("reasoningEffort")) <= crate::plan::effort_rank(draft.text("reasoningEffort"))
        {
            rec.fallback("delegation-policy");
            return Err(Error::new("No distinct escalation within delegation rules."));
        }
        Ok(result)
    }

    /// One tool-less leg (a critic or the judge): a plain completion in a disposable session with no
    /// tools, no skills, no MCP servers and an empty folder of its own, bounded by `max_tokens` (clipped
    /// after) and its time. Its tokens go on the run's usage tagged with `role`, and it is a step of the
    /// turn's route. Gives its text, or none when it failed or timed out. Never fails.
    pub async fn leg(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, rec: &Rec, bot: &str, leg: Leg) -> Option<String> {
        let Leg { mut selection, prompt, role, max_tokens, timeout_ms, exclude, first, valid } = leg;
        let mut fields = Map::new();
        fields.put("kind", role);
        fields.put("model", selection.at("model").clone());
        for key in ["provider", "reasoningEffort"] {
            if selection.truthy(key) {
                fields.put(key, selection.at(key).clone());
            }
        }
        let (step, agent_id) = {
            let mut state = ws.write();
            turn.change_run(&mut state, |run| {
                let step = route_step(run, Value::Object(fields));
                let route = run.extra.list("route").len();
                (step, format!("router-{role}-{route}"))
            })?
        };
        let needs = turn_needs(&[], &[], Some(&Value::Bool(false)), &Value::Null);
        let mut text = None;
        let mut status = "failed";
        let mut failure: Option<Error> = None;
        let mut orchestration = None;
        let outcome = async {
            if !self.live(ws, turn) {
                return Err(Error::new("stopped"));
            }
            let policy = ws.read().settings().at("orchestrationRules").clone();
            let ask = WorkerAsk {
                selection: selection.clone(),
                role: "review".into(),
                bot: bot.to_owned(),
                tier: None,
                needs: needs.clone(),
                min_context: 0.0,
                exclude,
                first,
                critic: role == "critic",
            };
            let resolved = self.worker_selection(ws, turn, rec, ask).await?;
            if let Some(trace) = resolved.trace {
                selection = resolved.selection;
                orchestration = Some(trace.clone());
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, &step, |found| {
                        found.put("model", selection.at("model").clone());
                        found.put("provider", selection.at("provider").clone());
                        found.put("reasoningEffort", selection.at("reasoningEffort").clone());
                        found.put("orchestration", trace);
                    })
                });
            }
            if !self.live(ws, turn) {
                return Err(Error::new("stopped"));
            }
            check_dispatch(ws, &policy, &selection, &needs).await?;
            let folder = ws.dir().join("scratch").join("router-legs");
            std::fs::create_dir_all(&folder)?;
            let mut session = Map::new();
            session.put("approval", "read");
            session.put("maxOutputTokens", max_tokens);
            session.put("skills", json!({"directories": [], "disabled": []}));
            session.put("mcpServers", json!({}));
            let ask = Ask {
                purpose: if role == "judge" { "router-judge" } else { "router-critic" },
                model: selection.clone(),
                instructions:
                    "You review another model's work for Botkins. You have no tools and need none. Answer in plain text, briefly, in the format asked.".into(),
                prompt,
                folder: Some(folder),
                timeout: Some(Duration::from_millis(timeout_ms.max(0) as u64)),
                cancel: turn.cancel.child_token(),
                session,
                ..Ask::default()
            };
            ws.engine().ask(ws, ask).await
        }
        .await;
        let mut usage = Vec::new();
        match outcome {
            Ok(reply) => {
                usage = reply.usage;
                let raw = js::trim(&reply.text);
                if turn.state().stopped {
                    status = "stopped";
                } else if !raw.is_empty() {
                    text = Some(clip_block(&ws.scrub(raw), (max_tokens * 4) as usize));
                    status = "done";
                }
            }
            Err(error) => {
                status = if turn.state().stopped {
                    "stopped"
                } else if error.code() == Some("ETIMEDOUT") {
                    "timeout"
                } else {
                    "failed"
                };
                failure = Some(error);
            }
        }
        let (mut input, mut output) = (0.0, 0.0);
        {
            let mut state = ws.write();
            for data in &usage {
                let mut data = data.clone();
                if !data.truthy("model") {
                    data.put("model", selection.at("model").clone());
                }
                data.put("workerProvider", if selection.truthy("provider") { selection.at("provider").clone() } else { Value::Null });
                turn.change_run(&mut state, |run| {
                    let before = requests_len(run);
                    bk_talk::canvas::record_canvas(run, None, None, "assistant.usage", &data, Some(&agent_id));
                    if let Some(rows) = run.usage.as_mut().and_then(|usage| usage.get_mut("requests")).and_then(Value::as_array_mut) {
                        for row in rows.iter_mut().skip(before) {
                            row.put("role", role);
                        }
                    }
                });
                input += js::to_number(data.at("inputTokens")).max(0.0);
                output += js::to_number(data.at("outputTokens")).max(0.0);
            }
            let mut finished = Map::new();
            finished.put("status", if status == "timeout" { "failed" } else { status });
            if status == "timeout" {
                finished.put("reason", "timeout");
            }
            if input != 0.0 {
                finished.put("input", input);
            }
            if output != 0.0 {
                finished.put("output", output);
            }
            turn.change_run(&mut state, |run| finish_step(run, &step, Value::Object(finished)));
        }
        rec.with(|record| {
            let mut worker = selection.as_object().cloned().unwrap_or_default();
            worker.put("role", role);
            worker.put("ok", status == "done");
            if let Some(trace) = &orchestration {
                worker.put("orchestration", trace.clone());
            }
            if status == "timeout" {
                worker.put("timeout", true);
            }
            record.list_mut("workers").push(Value::Object(worker));
        });
        // Health: a timeout, an empty reply, a reply in the wrong format (a judge with no score) or a model
        // error counts against the model; a stop, a content filter or a request too large to send says
        // nothing about it.
        let ok = status == "done" && text.as_deref().is_some_and(|text| valid.is_none_or(|valid| valid(text)));
        let says = failure.as_ref().is_none_or(|error| health_failure(&json!({"code": error.code(), "message": error.message()})));
        if status != "stopped" && (ok || status != "failed" || says) {
            self.seams(ws).record(selection.text("provider").unwrap_or_default(), selection.text("model").unwrap_or_default(), ok);
        }
        text
    }

    /// The judge for a Cascade: a reviewer-tier model other than `exclude`, of another family when there is one.
    pub fn judge_model(&self, router: &Value, env: &Env, exclude: &[&Value], family: Option<&str>) -> Option<Candidate> {
        for tier in ["reviewer", "balanced", "frontier", "fast"] {
            let list = candidates(router, tier, env, None, exclude, 0.0);
            let other = list.iter().find(|c| {
                let mut model = c.offered.as_object().cloned().unwrap_or_default();
                model.put("provider", c.entry.at("provider").clone());
                model.put("model", c.entry.at("model").clone());
                Some(model_family(&Value::Object(model)).as_str()) != family
            });
            if let Some(found) = other.or_else(|| list.first()) {
                return Some(Candidate { tier: tier.to_owned(), ..found.clone() });
            }
        }
        None
    }

    /// Scores a Cascade's work 1-5 with the judge (a tool-less leg). None when it gave no score.
    #[allow(clippy::too_many_arguments)]
    pub async fn judge_work(
        &self,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        rec: &Rec,
        bot: &str,
        router: &Value,
        env: &Env<'_>,
        evidence: (&str, &str, &str, &str),
        exclude: Vec<Value>,
        family: Option<&str>,
        level: &str,
        efforts: &Value,
        hard: bool,
    ) -> Option<Verdict> {
        let refs: Vec<&Value> = exclude.iter().collect();
        let judge = self.judge_model(router, env, &refs, family)?;
        let selection = selection_of(&judge, effort_for(level, &judge.offered, hard, "review", Some(efforts)).as_deref());
        let budget = leg_budget(policy::table(level), "judge");
        let (request, reply, diff, checks) = evidence;
        let leg = Leg {
            selection,
            prompt: judge_prompt(request, reply, diff, checks),
            role: "judge",
            max_tokens: budget.whole("maxTokens").unwrap_or(JUDGE_MAX_TOKENS),
            timeout_ms: budget.whole("timeoutMs").unwrap_or(LEG_TIMEOUT_MS),
            exclude,
            first: true,
            valid: Some(|text| parse_judge(&Value::from(text)).is_some()),
        };
        let text = self.leg(ws, turn, rec, bot, leg).await;
        let parsed = text.as_deref().and_then(|text| parse_judge(&Value::from(text)));
        turn.change_run(&mut ws.write(), |run| {
            let Some(step) = run
                .extra
                .get_mut("route")
                .and_then(Value::as_array_mut)
                .and_then(|route| route.iter_mut().rev().find(|step| step.text("kind") == Some("judge")))
            else {
                return;
            };
            if step.text("status") != Some("done") {
                return;
            }
            match &parsed {
                Some((score, _)) => {
                    step.put("status", if *score >= ACCEPT_SCORE { "accepted" } else { "rejected" });
                    step.put("score", *score);
                }
                None => {
                    step.put("status", "failed");
                    step.put("reason", "no-score");
                }
            }
        });
        parsed.map(|(score, notes)| Verdict { score, notes, accepted: score >= ACCEPT_SCORE })
    }

    /// One worker, on a pool model, through the subagent pipeline. Gives its reply text, or none when it failed.
    pub async fn work(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, rec: &Rec, spec: WorkSpec) -> Result<Option<String>> {
        let policy = ws.read().settings().at("orchestrationRules").clone();
        let ask = WorkerAsk {
            selection: spec.selection.clone(),
            role: spec.role.to_owned(),
            bot: bot.to_owned(),
            tier: spec.tier.clone(),
            needs: spec.needs.clone(),
            min_context: spec.min_context,
            exclude: spec.exclude.clone(),
            first: spec.first,
            critic: false,
        };
        let resolved = self.worker_selection(ws, turn, rec, ask).await?;
        let selection = resolved.selection;
        let receipt = resolved.trace;
        let mut fields = Map::new();
        if let Some(trace) = &receipt {
            fields.put("orchestration", trace.clone());
        }
        fields.put("kind", step_kind(&spec.label, spec.role));
        fields.put("model", selection.at("model").clone());
        for key in ["provider", "reasoningEffort"] {
            if selection.truthy(key) {
                fields.put(key, selection.at(key).clone());
            }
        }
        if let Some(tier) = &spec.tier {
            fields.put("tier", tier.as_str());
        }
        let step = turn.change_run(&mut ws.write(), |run| route_step(run, Value::Object(fields))).ok_or_else(|| Error::new("The run is gone."))?;
        let drafts = self.drafts.get().cloned().ok_or_else(|| Error::new("This host can't run a bot's turn."))?;
        // Critique reviewers and read-only pre-work workers are enforced read-only; drafters, escalators, and
        // revisers may edit workspace files under the chat's normal permissions when the spec is writable.
        let worker = WorkerSpec {
            body: spec.body.clone(),
            label: format!("Router · {}", spec.label),
            model_override: Some(selection.clone()),
            policy,
            orchestration: receipt.clone(),
            readonly: !spec.writable,
            router_worker: true,
            parent_agent_id: spec.parent_agent_id.clone(),
            folder: spec.folder.clone(),
            wait_ms: spec.wait_ms,
            exact_wait: spec.exact_wait,
            ..WorkerSpec::default()
        };
        let done = drafts.run_worker(ws, turn, worker).await;
        let done = done.unwrap_or_else(|error| json!({"status": "Error", "error": error.message()}));
        {
            let mut state = ws.write();
            let (input, output) = turn
                .run(&state, |run| {
                    run.extra
                        .list("agents")
                        .iter()
                        .find(|agent| agent.text("id") == done.text("id") && done.truthy("id"))
                        .map(|agent| (agent.at("input").clone(), agent.at("output").clone()))
                })
                .flatten()
                .unwrap_or_default();
            let mut finished = Map::new();
            finished.put("status", settled(&done));
            if let Some(id) = done.text("id") {
                finished.put("agentId", id);
            }
            if js::to_number(&input) != 0.0 {
                finished.put("input", input);
            }
            if js::to_number(&output) != 0.0 {
                finished.put("output", output);
            }
            turn.change_run(&mut state, |run| finish_step(run, &step, Value::Object(finished)));
        }
        rec.with(|record| {
            let mut worker = selection.as_object().cloned().unwrap_or_default();
            if let Some(trace) = &receipt {
                worker.put("orchestration", trace.clone());
            }
            worker.put("role", spec.role);
            if let Some(tier) = &spec.tier {
                worker.put("tier", tier.as_str());
            }
            worker.put("ok", done.text("status") == Some("Done"));
            if let Some(id) = done.text("id") {
                worker.put("id", id);
            }
            record.list_mut("workers").push(Value::Object(worker));
        });
        Ok(if done.text("status") == Some("Done") { done.filled("reply").map(str::to_owned) } else { None })
    }

    /// After the root's reply: reads the turn's diff and its last check output, then runs the critics or
    /// the judge (Critique or Cascade). Gives what the caller does with the reply.
    async fn after_core(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: Option<&str>, rec: &Rec, plan: &Arc<Mutex<LivePlan>>, said: &str) -> Next {
        let snapshot_of = plan.lock().clone();
        let cascade = snapshot_of.pattern == "cascade";
        let failed = |why: &str| {
            rec.with(|record| record.put("failed", why));
            Next::Failed
        };
        let speaker = bot.map_or_else(|| turn.bot_id.clone(), str::to_owned);
        let live = || self.live(ws, turn);
        {
            let mut state = ws.write();
            turn.change_run(&mut state, |run| {
                if let Some(rows) = run.usage.as_mut().and_then(|usage| usage.get_mut("requests")).and_then(Value::as_array_mut) {
                    for row in rows.iter_mut().skip(snapshot_of.requests_from) {
                        if !row.truthy("agent") && !row.truthy("role") {
                            row.put("role", "root");
                        }
                    }
                }
            });
        }
        if !live() {
            return if cascade { failed("stopped") } else { Next::Nothing };
        }
        let router = ws.read().settings().at("router").clone();
        let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
        let seams = self.seams(ws);
        let env = Env::new(&catalog, &*seams);
        let (request, attachments, messages, steps) = {
            let state = ws.read();
            let chat = state.chat(&turn.chat_id);
            let message = chat.and_then(|chat| turn_message(chat, turn));
            let request = ws.scrub(message.and_then(|m| m.text.as_deref()).unwrap_or_default());
            let attachments = message.and_then(|m| m.attachments.clone()).unwrap_or_default();
            let messages = chat.map(|chat| chat.messages.clone());
            let steps: Vec<Value> =
                turn.run(&state, |run| run.steps.iter().map(|step| Value::Object(bk_state::Doc::to_map(step))).collect()).unwrap_or_default();
            (request, attachments, messages, steps)
        };
        // The last lines of the conversation are read from its end, a page at a time at most: with the state let go.
        let recent_lines: Vec<Value> = messages.map(|messages| recent(&messages, &turn.run_id)).unwrap_or_default();
        let sandbox = snapshot_of.sandbox.clone();
        let where_ = sandbox.as_ref().map(|sandbox| sandbox.path.clone()).or_else(|| snapshot_of.work_folder.as_ref().map(std::path::PathBuf::from));
        let base = sandbox.as_ref().map(|sandbox| sandbox.base.clone()).or_else(|| snapshot_of.base.clone());
        let now_tree = match (&base, &where_) {
            (Some(_), Some(dir)) => snapshot(dir, &ws.dir().join("scratch").join("router")).await,
            _ => None,
        };
        // None: git couldn't give the diff in full (or its file list), so nothing of it is sent (fail closed).
        let raw: Option<String> = match (&base, &now_tree, &where_) {
            (Some(base), Some(now), Some(dir)) => diff_trees(dir, base, now, false, true).await,
            _ => Some(String::new()),
        };
        if raw.is_none() {
            rec.with(|record| record.put("diff", "unreadable"));
        }
        let diff = match &raw {
            Some(raw) => ws.scrub(raw),
            None => "(the changes couldn't be read in full; none are shown)".to_owned(),
        };
        let reply = ws.scrub(said);
        let checks = ws.scrub(&last_check_output(&steps, snapshot_of.started_at));
        if !cascade {
            if raw.is_none() {
                rec.with(|record| record.put("skipped", "diff-unreadable"));
                return Next::Nothing;
            }
            if js::trim(&diff).is_empty() {
                rec.with(|record| record.put("skipped", "no-changes"));
                return Next::Nothing;
            }
            let budget = leg_budget(policy::table(&snapshot_of.level), "critic");
            let mut excluded = vec![snapshot_of.root.clone()];
            excluded.extend(snapshot_of.critics.iter().cloned());
            let legs = snapshot_of.critics.iter().enumerate().map(|(i, selection)| {
                let leg = Leg {
                    selection: selection.clone(),
                    prompt: critic_prompt(&request, &reply, &diff, &checks),
                    role: "critic",
                    max_tokens: budget.whole("maxTokens").unwrap_or(CRITIC_MAX_TOKENS),
                    timeout_ms: budget.whole("timeoutMs").unwrap_or(LEG_TIMEOUT_MS),
                    exclude: excluded.clone(),
                    first: i == 0,
                    valid: None,
                };
                self.leg(ws, turn, rec, &speaker, leg)
            });
            let texts = futures_util::future::join_all(legs).await;
            let found: Vec<&String> = texts.iter().flatten().filter(|text| critic_found(&Value::from(text.as_str()))).collect();
            rec.with(|record| {
                record.put("critique", json!({"critics": snapshot_of.critics.len(), "answered": texts.iter().flatten().count(), "found": found.len()}))
            });
            if found.is_empty() || !live() {
                return Next::Nothing;
            }
            rec.with(|record| record.put("revised", true));
            let scrubbed: Vec<String> = found.iter().map(|text| ws.scrub(text)).collect();
            return Next::Revise(revise_prompt(&scrubbed));
        }
        // Cascade.
        let verdict = self
            .judge_work(
                ws,
                turn,
                rec,
                &speaker,
                &router,
                &env,
                (&request, &reply, &diff, &checks),
                vec![snapshot_of.root.clone()],
                Some(&snapshot_of.family),
                &snapshot_of.level,
                &snapshot_of.efforts,
                snapshot_of.hard,
            )
            .await;
        rec.with(|record| {
            record.put(
                "judge",
                match &verdict {
                    Some(verdict) => json!({"score": verdict.score, "accepted": verdict.accepted}),
                    None => json!({"accepted": false, "error": true}),
                },
            )
        });
        if !live() {
            return failed("stopped");
        }
        if verdict.as_ref().is_some_and(|verdict| verdict.accepted) {
            let append = self.apply_draft(ws, turn, rec, plan).await;
            if !live() && rec.at("applied").truthy("error") {
                return failed("stopped");
            }
            return Next::Accepted { append };
        }
        rec.with(|record| record.put("escalated", if verdict.is_some() { "judge-rejected" } else { "judge-unavailable" }));
        let lines: Vec<Value> =
            recent_lines.iter().map(|line| json!({"from": line.at("from"), "text": ws.scrub(line.text("text").unwrap_or_default())})).collect();
        let ctx = worker_context(&request, &lines, &attachments);
        let body = repair_task(
            &ctx,
            &reply,
            &diff,
            verdict.as_ref().map_or("", |verdict| verdict.notes.as_str()),
            verdict.as_ref().map(|verdict| verdict.score),
            snapshot_of.writable,
        );
        let Some(repair) = snapshot_of.repair.clone() else { return failed("repair-failed") };
        let folder = sandbox.as_ref().map(|sandbox| sandbox.folder.to_string_lossy().into_owned()).or_else(|| snapshot_of.work_folder.clone());
        let budget = leg_budget(policy::table(&snapshot_of.level), "repair");
        let spec = WorkSpec {
            selection: repair.clone(),
            body: ws.scrub(&body),
            label: "Repair".into(),
            role: "repair",
            tier: repair.text("tier").map(str::to_owned),
            writable: snapshot_of.writable,
            needs: turn_needs(&[Value::from("*")], &[], None, &Value::Null),
            min_context: 0.0,
            exclude: Vec::new(),
            first: true,
            wait_ms: budget.whole("timeoutMs").map(|ms| ms.max(0) as u64),
            exact_wait: true,
            parent_agent_id: None,
            folder,
        };
        let fixed = self.work(ws, turn, &speaker, rec, spec).await;
        turn.change_run(&mut ws.write(), |run| {
            let repair_agents: Vec<String> = run
                .extra
                .list("route")
                .iter()
                .filter(|step| step.text("kind") == Some("repair"))
                .filter_map(|step| step.text("agentId").map(str::to_owned))
                .collect();
            if let Some(rows) = run.usage.as_mut().and_then(|usage| usage.get_mut("requests")).and_then(Value::as_array_mut) {
                for row in rows.iter_mut() {
                    if row.truthy("agent") && !row.truthy("role") && row.text("agent").is_some_and(|agent| repair_agents.iter().any(|each| each == agent)) {
                        row.put("role", "repair");
                    }
                }
            }
        });
        if !live() {
            return failed("stopped");
        }
        let fixed = match fixed {
            Ok(fixed) => fixed,
            Err(error) => {
                rec.fallback("router-error");
                tracing::error!("Botkins Router after the turn: {}", error.message());
                return failed("router-error");
            }
        };
        let Some(fixed) = fixed.filter(|fixed| !js::trim(fixed).is_empty()) else { return failed("repair-failed") };
        let append = self.apply_draft(ws, turn, rec, plan).await;
        Next::Replaced(ws.scrub(&fixed) + append.as_deref().unwrap_or_default())
    }

    /// Applies an accepted or repaired Cascade's sandbox to the chat's folder. Gives what the person is
    /// told when it couldn't.
    async fn apply_draft(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, rec: &Rec, plan: &Arc<Mutex<LivePlan>>) -> Option<String> {
        let sandbox = plan.lock().sandbox.clone()?;
        let live = || self.live(ws, turn);
        if !live() {
            return None;
        }
        // The person can stop while the sandbox is read: apply_sandbox asks again just before its one `git apply`.
        let result = apply_sandbox(&sandbox, ws.dir(), live).await;
        let error = result.error.clone().unwrap_or_default();
        rec.with(|record| {
            let mut applied = Map::new();
            applied.put("files", result.files);
            if !result.applied {
                applied.put("error", error.as_str());
            }
            record.put("applied", applied);
        });
        if result.applied || (!live() && error == "the turn was stopped") {
            return None;
        }
        // Kept, not lost: the work stays in its worktree for the person to bring in by hand, also across a restart.
        plan.lock().keep_sandbox = true;
        keep_sandbox(&sandbox, KEEP_REASON).await;
        let path = sandbox.path.display();
        Some(if result.partial {
            let why = error.strip_prefix("applied, but ").unwrap_or(&error);
            format!(
                "\n\n(Botkins Router applied these changes, but your folder's git settings changed some of them ({why}). The exact changes are kept in {path}.)"
            )
        } else {
            format!("\n\n(Botkins Router couldn't apply these changes to your folder: {error}. They are kept in {path}.)")
        })
    }

    /// Reviews and mends what the root wrote, when the plan says so. Gives the turn's final reply.
    pub async fn after_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, text: String, ask: AskSession) -> Result<String> {
        let bot = turn.speaking();
        let (holder, key) = {
            let state = ws.read();
            let own = state.run(&turn.run_id).is_some_and(|run| run.extra.list("routers").iter().any(|record| record.text("botId") == Some(bot.as_str())));
            (own.then(|| bot.clone()), Self::run_key(&turn.run_id, own.then_some(bot.as_str())))
        };
        let Some(plan) = self.plan_of(&key) else { return Ok(text) };
        {
            let mut plan = plan.lock();
            if plan.done {
                return Ok(text);
            }
            plan.done = true;
        }
        // The turn's own turn is over for the engine's hold: it asks again for no more reviews.
        let record = ws.read().run(&turn.run_id).and_then(|run| record_of(run, holder.as_deref())).unwrap_or_default();
        let rec = Rec::new(record.as_object().cloned().unwrap_or_default());
        rec.with(|record| record.object_mut("plan").put("done", true));
        store_rec(ws, turn, holder.as_deref(), &rec);
        // The draft's own view of the chat is over: the root's session is open.
        turn.set_view(None);
        let (stream, held) = {
            let state = turn.state();
            (state.live.stream.clone(), state.more.truthy("routerHold"))
        };
        let said = if bk_talk::silent_reply::is_silent(if text.is_empty() { &stream } else { &text }) {
            String::new()
        } else if text.is_empty() {
            stream.clone()
        } else {
            text.clone()
        };
        let next = self.after_core(ws, turn, holder.as_deref(), &rec, &plan, &said).await;
        store_rec(ws, turn, holder.as_deref(), &rec);
        // Stopped: a held Cascade draft stays unseen (the turn's end drops it).
        if turn.state().stopped || ws.is_closing() {
            return Ok(text);
        }
        let release = || turn.state().more.put("routerHold", false);
        // Repaired: the draft's text (held, never shown) goes; the repair's reply is the turn's one reply.
        let next = match next {
            Next::Replaced(replaced) => {
                release();
                rec.with(|record| record.put("replaced", true));
                store_rec(ws, turn, holder.as_deref(), &rec);
                return Ok(replaced);
            }
            other => other,
        };
        // Not accepted and not repaired (a failed or empty repair, a router error): the draft is never shown.
        if held && !matches!(next, Next::Accepted { .. }) {
            release();
            return Ok(ROUTER_DRAFT_FAILED.to_owned());
        }
        match next {
            Next::Accepted { append } => {
                if held {
                    release();
                }
                // The draft was accepted but couldn't be applied: the person is told where the work is kept.
                Ok(match append {
                    Some(append) => format!("{}{append}", if text.is_empty() { stream } else { text }),
                    None => text,
                })
            }
            Next::Revise(prompt) => self.revise(ws, turn, &rec, text, prompt, ask).await,
            _ => Ok(text),
        }
    }

    /// One more turn in the root's own session, from what its critics found.
    #[allow(clippy::too_many_arguments)]
    async fn revise(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, rec: &Rec, text: String, prompt: String, ask: AskSession) -> Result<String> {
        let parent = rec.at("parent");
        let mut fields = Map::new();
        fields.put("kind", "revise");
        for key in ["model", "provider"] {
            if parent.truthy(key) {
                fields.put(key, parent.at(key).clone());
            }
        }
        let (step, from) = turn
            .change_run(&mut ws.write(), |run| (route_step(run, Value::Object(fields)), requests_len(run)))
            .ok_or_else(|| Error::new("The run is gone."))?;
        let revised = ask(prompt).await;
        let stopped = turn.state().stopped;
        let status = if stopped {
            "stopped"
        } else if revised.is_ok() {
            "done"
        } else {
            "failed"
        };
        {
            let mut state = ws.write();
            turn.change_run(&mut state, |run| {
                finish_step(run, &step, json!({"status": status}));
                if let Some(rows) = run.usage.as_mut().and_then(|usage| usage.get_mut("requests")).and_then(Value::as_array_mut) {
                    for row in rows.iter_mut().skip(from).filter(|row| !row.truthy("agent")) {
                        row.put("role", "revise");
                    }
                }
            });
        }
        match revised {
            Ok(out) if !js::trim(&out).is_empty() => Ok(out),
            Ok(_) => Ok(text),
            Err(error) => {
                if stopped || ws.is_closing() {
                    return Ok(text);
                }
                // The person keeps the reply they had; the revise is the router's own extra pass.
                tracing::error!("Botkins Router revise: {}", error.message());
                Ok(text)
            }
        }
    }

    pub(crate) fn run_key(run: &str, bot: Option<&str>) -> String {
        match bot {
            Some(bot) => format!("{run}/{bot}"),
            None => run.to_owned(),
        }
    }

    /// The end of a routed turn, however it ended: its throwaway worktree is removed (unless it holds
    /// work to keep), its catch-up is noted for the chat's own session, and, unless the person stopped
    /// it, its trace and saving are settled.
    pub async fn end_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) {
        let bots: Vec<Option<String>> = {
            let state = ws.read();
            let mut keys = vec![None];
            if let Some(run) = state.run(&turn.run_id) {
                keys.extend(run.extra.list("routers").iter().filter_map(|record| record.text("botId").map(|bot| Some(bot.to_owned()))));
            }
            keys
        };
        let mut had_sandbox = false;
        for bot in &bots {
            let Some(plan) = self.plans.lock().remove(&Self::run_key(&turn.run_id, bot.as_deref())) else { continue };
            let plan = plan.lock().clone();
            if let Some(sandbox) = &plan.sandbox {
                had_sandbox = true;
                if !plan.keep_sandbox {
                    remove_sandbox(sandbox).await;
                }
            }
        }
        turn.state().more.remove("routerSandbox");
        turn.set_view(None);
        let stopped = turn.state().stopped;
        let mut state = ws.write();
        let first = turn.state().live.first;
        let replaced = state.run(&turn.run_id).is_some_and(|run| run.extra.at("router").truthy("replaced"));
        if (had_sandbox || replaced)
            && let Some(name) = state.bot(&turn.bot_id).map(|bot| bot.name.clone())
            && let Some(chat) = state.chat_mut(&turn.chat_id)
            && !chat.extra.truthy("temporary")
        {
            // The turn's own messages are in the chat from where it began: nothing before that is looked at.
            let lines = chat
                .messages
                .since(first)
                .filter(|m| m.run_id.as_deref() == Some(turn.run_id.as_str()) && (m.role == "user" || m.role == "assistant") && m.interim != Some(true));
            let told = bk_talk::canvas::fork_transcript(lines, &name, bk_talk::canvas::FORK_CAP);
            if !told.is_empty() {
                let before = chat.extra.text("routerCatchUp").unwrap_or_default().to_owned();
                chat.extra.put("routerCatchUp", if before.is_empty() { told } else { format!("{before}\n\n{told}") });
            }
        }
        // The plan was this turn's only: what the engine reads of it is gone with the turn.
        if let Some(run) = state.run_mut(&turn.run_id) {
            if let Some(record) = run.extra.get_mut("router").and_then(Value::as_object_mut) {
                record.drop_field("plan");
            }
            if let Some(routers) = run.extra.get_mut("routers").and_then(Value::as_array_mut) {
                for record in routers.iter_mut().filter_map(Value::as_object_mut) {
                    record.drop_field("plan");
                }
            }
        }
        if !stopped {
            self.settle_in(ws.dir(), &mut state, &turn.chat_id, &turn.run_id, None);
        }
    }

    /// A routed bot of a group is done: its trace goes on its reply, and its saving is counted, once.
    pub fn settle_speaking(&self, state: &mut State, chat: &str, run: &str, bot: &str) {
        let Some(ws) = self.workspace() else { return };
        let Some(record) = state.run(run).and_then(|run| record_of(run, Some(bot))) else { return };
        if record.truthy("settled") {
            return;
        }
        let len = state.run(run).map_or(0, requests_len);
        if let Some(run) = state.run_mut(run) {
            crate::record::with_record(run, Some(bot), |record| {
                if record.at("requestsTo").is_null() {
                    record.put("requestsTo", len);
                }
            });
        }
        self.settle_in(ws.dir(), state, chat, run, Some(bot));
        if let Some(run) = state.run_mut(run) {
            crate::record::with_record(run, Some(bot), |record| record.put("settled", true));
        }
    }

    /// After a routed turn: the trace on its reply and one record in the decision-savings ledger (kind
    /// "router") with the estimated saving against the frontier reference model. Never fails.
    pub fn settle_in(&self, dir: &std::path::Path, state: &mut State, chat_id: &str, run_id: &str, bot: Option<&str>) {
        let Some(record) = state.run(run_id).and_then(|run| record_of(run, bot)) else { return };
        if bot.is_none() && record.truthy("settled") {
            return;
        }
        let speaker = bot.is_some_and(|bot| record.text("botId") == Some(bot));
        let rows: Vec<Value> = state.run(run_id).and_then(|run| run.usage.as_ref().map(|usage| usage.list("requests").to_vec())).unwrap_or_default();
        let requests: Vec<Value> = if speaker {
            let from = record.whole("requestsFrom").unwrap_or(0).max(0) as usize;
            let to = record.whole("requestsTo").map_or(rows.len(), |to| to.max(0) as usize);
            rows.get(from.min(rows.len())..to.min(rows.len()).max(from.min(rows.len()))).map(<[Value]>::to_vec).unwrap_or_default()
        } else {
            rows
        };
        let pool = state.settings().at("router").list("pool").to_vec();
        let frontier = pool.iter().find(|entry| has_role(entry, "frontier")).cloned().unwrap_or(Value::Null);
        // Preserve unknown when any decision call ran without a known API price (never coerce unknown decision spend to $0).
        let spend = record.at("spend").clone();
        let has_decision_spend = record.truthy("decisionModel") && (js::to_number(spend.at("input")) > 0.0 || js::to_number(spend.at("output")) > 0.0);
        let decision_api = if has_decision_spend {
            decision_cost(record.at("decisionModel").text("model"), js::to_number(spend.at("input")), js::to_number(spend.at("output")), spend.number("cost"))
        } else {
            Some(0.0)
        };
        let decision = if has_decision_spend { decision_api.filter(|cost| cost.is_finite() && !spend.truthy("unpriced")) } else { Some(0.0) };
        let saving = router_saving(&requests, &frontier, decision.unwrap_or(f64::NAN), &bk_models::pricing::pricer());
        let mut input = record.as_object().cloned().unwrap_or_default();
        input.put("routedTokens", saving.at("routedTokens").clone());
        input.put("savedTokens", saving.at("savedTokens").clone());
        input.put("savedUsd", saving.at("savedUsd").clone());
        input.put("overheadUsd", saving.at("overheadUsd").clone());
        let decision_json = record.at("decisionModel").is_object().then(|| {
            let mut decision = Map::new();
            decision.put("model", record.at("decisionModel").at("model").clone());
            if !record.at("decision").at("latencyMs").is_null() {
                decision.put("latencyMs", record.at("decision").at("latencyMs").clone());
            }
            Value::Object(decision)
        });
        if let Some(decision) = decision_json {
            input.put("decision", decision);
        } else {
            input.drop_field("decision");
        }
        let trace = router_trace(&Value::Object(input));
        let (bot_id, project) = {
            let run = state.run(run_id);
            let chat = state.chat(chat_id);
            let bot_id = if speaker { record.text("botId").map(str::to_owned) } else { None }
                .or_else(|| run.and_then(|run| run.extra.at("agent").text("botId").map(str::to_owned)))
                .or_else(|| chat.map(|chat| chat.bot_id.clone()));
            (bot_id, chat.and_then(|chat| chat.project_id.clone()))
        };
        if let Some(run) = state.run_mut(run_id) {
            crate::record::with_record(run, bot, |record| {
                record.put("routedTokens", saving.at("routedTokens").clone());
                record.put("savedTokens", saving.at("savedTokens").clone());
                record.put("savedUsd", saving.at("savedUsd").clone());
                record.put("overheadUsd", saving.at("overheadUsd").clone());
                if bot.is_none() {
                    record.put("settled", true);
                }
            });
        }
        // The reply is among the run's own messages, near the end of the chat: only those are looked at.
        let reply_at = state.chat(chat_id).and_then(|chat| {
            last_of_run(chat, state.run(run_id), |m| {
                m.role == "assistant"
                    && m.run_id.as_deref() == Some(run_id)
                    && m.interim != Some(true)
                    && (!speaker || m.bot_id.as_deref() == record.text("botId"))
            })
        });
        if let Some(chat) = state.chat_mut(chat_id)
            && let Some(reply) = reply_at.and_then(|at| chat.messages.get_mut(at))
        {
            reply.extra.put("router", trace);
        }
        // A decision call, a saving or a v2.3 counter goes on the ledger. A turn with no decision call is a routed
        // turn there, never a call.
        let counters = router_counters(&Value::Object(record.as_object().cloned().unwrap_or_default()));
        if record.truthy("decisionModel")
            || bk_base::json::truthy(saving.at("routedTokens"))
            || counters.as_object().is_some_and(|counters| !counters.is_empty())
        {
            let mut entry = Map::new();
            for (key, value) in [("provider", record.at("decisionModel").at("provider")), ("model", record.at("decisionModel").at("model"))] {
                if !value.is_null() {
                    entry.put(key, value.clone());
                }
            }
            entry.put("kind", "router");
            entry.put("input", spend.at("input").clone());
            entry.put("output", spend.at("output").clone());
            if let Some(cost) = spend.number("cost") {
                entry.put("cost", bk_base::json::number(cost));
            }
            if !record.at("decision").at("latencyMs").is_null() {
                entry.put("latencyMs", record.at("decision").at("latencyMs").clone());
            }
            if let Some(bot_id) = bot_id {
                entry.put("botId", bot_id);
            }
            if let Some(project) = project {
                entry.put("projectId", project);
            }
            let mut saved = Map::new();
            saved.put("routedTokens", saving.at("routedTokens").clone());
            saved.put("savedTokens", saving.at("savedTokens").clone());
            saved.put("savedUsd", saving.at("savedUsd").clone());
            saved.put("model", saving.at("frontier").clone());
            saved.put("pattern", record.at("pattern").clone());
            if record.truthy("job") {
                saved.put("job", record.at("job").clone());
            }
            for (key, value) in counters.as_object().into_iter().flatten() {
                saved.put(key, value.clone());
            }
            record_decision_usage_in(dir, state, &Value::Object(entry), Some(&Value::Object(saved)));
        }
    }
}
