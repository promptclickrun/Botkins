//! Work a routed turn hands on: the model, effort and pattern of a subagent or a teammate's ask, the
//! read-only drafts and reviews a Cascade or Critique of a child runs before it answers, and the rules
//! for which model delegated work runs on.
//!
//! Follows `planDispatch`, `preWork`, `settleDispatch`, `runPattern`, `cascade` and `critique` of
//! router.mjs, and `resolveDelegation` as workspace code calls it.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, uuid};
use bk_core::{BoxFuture, Turn, Workspace};
use bk_models::failover::{Needs, has_images, turn_needs};
use bk_state::State;
use bk_teamwork::port::{Dispatch, Plan, PreWork, Resolved, Router as TeamRouter, Rules};

use crate::{
    host::RouterHost,
    legs::WorkSpec,
    orchestration::{Delegation, resolve_delegation, scoped_rules},
    pick::{Candidate, Env, pick, reviewers, selection_of},
    plan::{effort_for, effort_rank, forced_critics, is_hard_turn, orchestrate, required_tier},
    policy::{self, tier_of_rank, workflow_depth_of},
    pool::{child_policy, has_role, infer_tier, is_router_choice, model_family, policy_field, pool_key, router_ready},
    prepare::Rec,
    prompts::{draft_task, escalate_task, parent_note, review_task, revise_task, worker_context},
    record::{decision_cost, record_decision_usage_in},
    trace::{router_counters, router_trace},
};

/// The most of a reviewer's text that goes into the revise prompt.
const MAX_FEEDBACK: usize = 4000;
/// How long a Critique's draft and reviews may take.
const WORKER_WAIT_MS: u64 = 8 * 60_000;

/// What the router keeps of one dispatch between planning and settling: the plan's own trace, which
/// its pre-work fills in, and what it needs to run.
#[derive(Clone)]
pub struct Dispatched {
    pub rec: Arc<Rec>,
    pub chosen: Value,
    pub needs: Needs,
    pub level: String,
    pub scores: Value,
    pub tier: Option<String>,
    pub catalog: Vec<Value>,
}

/// Key of the plan id in a plan's trace, taken out again when the child is settled.
const PLAN_KEY: &str = "_plan";

fn plan_trace(rec: &Rec, id: &str) -> Map {
    let mut trace = rec.snap();
    trace.put(PLAN_KEY, id);
    trace
}

impl RouterHost {
    fn stash(&self, dispatched: Dispatched) -> String {
        let id = uuid();
        self.dispatches.lock().insert(id.clone(), dispatched);
        id
    }

    fn dispatched(&self, plan: &Plan) -> Option<Dispatched> {
        plan.trace.text(PLAN_KEY).and_then(|id| self.dispatches.lock().get(id).cloned())
    }

    /// The model, reasoning effort and pattern for one piece of work a routed turn hands on (a subagent
    /// or a teammate ask). Nothing when the router doesn't apply (no inherited policy, or the router
    /// off).
    ///
    /// 1. An explicit model on this dispatch (`explicit.selection`) wins. If `explicit.pattern` is also
    ///    given (cascade or critique), a complete pre-work plan is built so the pattern actually runs.
    /// 2. Otherwise the router scores this specific task and picks the best pool model, effort and
    ///    pattern for it. The only exception is a dedicated review specialist bot with an explicit
    ///    model, whose review model is preserved unless overridden on this dispatch.
    pub async fn plan_dispatch(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, dispatch: Dispatch) -> Result<Option<Plan>> {
        let Dispatch { kind, body, explicit, keep_specialist_model } = dispatch;
        let parent = turn.run(&ws.read(), |run| policy_field(run.extra.at("routerPolicy"))).flatten();
        let Some(parent) = parent.filter(|_| router_ready(ws.read().settings())) else { return Ok(None) };
        let Some(policy) = child_policy(&parent) else { return Ok(None) };
        let level = explicit.filled("level").unwrap_or(parent.text("level").unwrap_or("balanced")).to_owned();
        let table = policy::table(&level);
        let depth = policy.whole("depth").unwrap_or(0);
        let mut first = Map::new();
        first.put("level", level.as_str());
        first.put("job", policy.at("job").clone());
        first.put("depth", depth);
        first.put("dispatch", kind);
        first.put("pattern", "single");
        first.put("rule", table.list("rules").last().map(|rule| rule.at("id").clone()).unwrap_or_default());
        first.put("policyVersion", table.at("version").clone());
        first.put("workers", Vec::<Value>::new());
        first.put("spend", json!({"input": 0, "output": 0}));
        let rec = Arc::new(Rec::new(first));
        let router = ws.read().settings().at("router").clone();
        let needs = turn_needs(&[Value::from("*")], &[], None, &Value::Bool(has_images(&Value::Null)));
        let forced = explicit.filled("pattern").map(str::to_owned);
        let pinned = |selection: Option<Value>, reason: &'static str, catalog: Vec<Value>| -> Plan {
            let forced = forced.as_deref().filter(|pattern| *pattern != "single");
            let Some(forced) = forced else {
                rec.with(|record| {
                    record.put("reason", reason);
                    record.put("rule", "dispatch.single");
                    if let Some(selection) = &selection {
                        record.put("parent", with_role(selection, "child", None));
                    }
                });
                let id = self.stash(Dispatched {
                    rec: rec.clone(),
                    chosen: Value::Null,
                    needs: needs.clone(),
                    level: level.clone(),
                    scores: Value::Null,
                    tier: None,
                    catalog,
                });
                return Plan { selection, pattern: "single".into(), trace: plan_trace(&rec, &id) };
            };
            let limited = depth >= workflow_depth_of(table);
            let base_tier =
                selection.as_ref().map_or_else(|| table.text("parent").unwrap_or("balanced"), |selection| infer_tier(&json!({"id": selection.at("model")})));
            let forced_tier = if forced == "cascade" { tier_of_rank(policy::rank(base_tier).unwrap_or(1).max(1)) } else { base_tier };
            let rule = format!("dispatch.{forced}");
            let chosen = if limited {
                json!({"pattern": "single", "required": forced_tier, "reason": reason, "limit": "depth", "wanted": forced, "rule": rule})
            } else {
                json!({"pattern": forced, "required": forced_tier, "reason": "dispatch-pattern", "rule": rule, "critics": forced_critics(&level)})
            };
            rec.with(|record| {
                record.put("reason", chosen.at("reason").clone());
                record.put("rule", chosen.at("rule").clone());
                if chosen.truthy("limit") {
                    record.put("limit", chosen.at("limit").clone());
                    record.put("wanted", chosen.at("wanted").clone());
                }
                if let Some(selection) = &selection {
                    record.put("parent", with_role(selection, "child", Some(base_tier)));
                }
            });
            let pattern = chosen.text("pattern").unwrap_or("single").to_owned();
            let id = self.stash(Dispatched {
                rec: rec.clone(),
                chosen,
                needs: needs.clone(),
                level: level.clone(),
                scores: Value::Null,
                tier: Some(base_tier.to_owned()),
                catalog,
            });
            Plan { selection, pattern, trace: plan_trace(&rec, &id) }
        };
        if let Some(selection) = explicit.get("selection").filter(|selection| selection.is_object()) {
            let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
            return Ok(Some(pinned(Some(selection.clone()), "dispatch-choice", catalog)));
        }
        if let Some(model) = keep_specialist_model.as_ref().filter(|model| !is_router_choice(model)) {
            let _ = model;
            let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
            return Ok(Some(pinned(None, "specialist-model", catalog)));
        }
        let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
        let seams = self.seams(ws);
        let env = Env::new(&catalog, &*seams);
        let scored = self.score(ws, "", "", &body, &level, 0, None).await;
        rec.with(|record| crate::prepare::note_decision(record, &scored));
        let scores = scored.scores.clone().unwrap_or(Value::Null);
        let required = required_tier(&scores, &level, None);
        // The child's own pattern: compare required work against the level's baseline parent tier so hard
        // delegated tasks can also use Cascade or Critique instead of always staying Single.
        let baseline = table.text("parent").unwrap_or("balanced").to_owned();
        let mut chosen = orchestrate(&scores, &level, &baseline, depth, None);
        // A fresh child runs at the tier its work needs, or at the rule's own root when the rule names one.
        let child_tier = if chosen.yes("rootSet") { chosen.text("root").unwrap_or(&required).to_owned() } else { required.clone() };
        let found = pick(&router, &child_tier, &env, Some(&needs), &[], 0.0);
        let skipped = |env: &Env| {
            let skipped = env.skipped.lock();
            (!skipped.is_empty()).then(|| Value::Array(skipped.iter().take(12).map(|(model, why)| json!({"model": model, "why": why})).collect()))
        };
        let Some(found) = found else {
            rec.with(|record| {
                if let Some(list) = skipped(&env) {
                    record.put("healthSkipped", list);
                }
                if record.at("fallback").is_null() {
                    record.put("fallback", "no-pool-model");
                }
            });
            let id = self.stash(Dispatched {
                rec: rec.clone(),
                chosen: Value::Null,
                needs: needs.clone(),
                level: level.clone(),
                scores: Value::Null,
                tier: None,
                catalog,
            });
            return Ok(Some(Plan { selection: None, pattern: "single".into(), trace: plan_trace(&rec, &id) }));
        };
        let hard = scored.scores.as_ref().is_some_and(is_hard_turn);
        let wanted_effort = explicit.filled("effort").filter(|effort| found.offered.list("efforts").iter().any(|each| each.as_str() == Some(effort)));
        let effort = wanted_effort.map(str::to_owned).or_else(|| effort_for(&level, &found.offered, hard, "child", efforts_of(&chosen)));
        let selection = selection_of(&found, effort.as_deref());
        if let Some(forced) = &forced {
            let limited = forced != "single" && depth >= workflow_depth_of(table);
            let forced_tier = if forced == "cascade" { tier_of_rank(policy::rank(&found.tier).unwrap_or(1).max(1)) } else { found.tier.as_str() };
            let rule = format!("dispatch.{forced}");
            chosen = if limited {
                json!({"pattern": "single", "required": required, "reason": "dispatch-pattern", "limit": "depth", "wanted": forced, "rule": rule})
            } else {
                json!({"pattern": forced, "required": forced_tier, "reason": "dispatch-pattern", "rule": rule, "critics": forced_critics(&level)})
            };
        }
        rec.with(|record| {
            record.put("reason", chosen.at("reason").clone());
            record.put("rule", chosen.at("rule").clone());
            if chosen.truthy("limit") {
                record.put("limit", chosen.at("limit").clone());
                record.put("wanted", chosen.at("wanted").clone());
            }
            record.put("parent", with_role(&selection, "child", Some(&found.tier)));
            if scored.scores.is_some() {
                record.put("scores", scores.clone());
            }
            if let Some(list) = skipped(&env) {
                record.put("healthSkipped", list);
            }
        });
        let pattern = chosen.text("pattern").unwrap_or("single").to_owned();
        let id = self.stash(Dispatched { rec: rec.clone(), chosen, needs, level, scores, tier: Some(found.tier.clone()), catalog });
        Ok(Some(Plan { selection: Some(selection), pattern, trace: plan_trace(&rec, &id) }))
    }

    /// Pre-work for a dispatched child that runs Cascade or Critique: drafters, escalators and revisers
    /// get write access under normal chat permissions when the child itself is not read-only, while
    /// Critique reviewers stay strictly read-only. Gives the note to add to the child's task, or nothing
    /// when nothing was prepared.
    pub async fn pre_work(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, plan: &Plan, work: PreWork) -> Result<String> {
        let Some(dispatched) = self.dispatched(plan).filter(|dispatched| plan.pattern != "single" && dispatched.chosen.is_object()) else {
            return Ok(String::new());
        };
        let PreWork { body, readonly, parent_agent_id } = work;
        let rec = dispatched.rec.clone();
        // What teamwork learned of the work since the plan was made.
        if let Some(work_type) = plan.trace.get("workType").filter(|work_type| !work_type.is_null()) {
            rec.with(|record| record.put("workType", work_type.clone()));
        }
        let router = ws.read().settings().at("router").clone();
        let live = || {
            turn.is_live()
                && !ws.is_closing()
                && ws.active.get(&turn.chat_id).is_some_and(|active| Arc::ptr_eq(&active, turn))
                && ws.read().settings().at("router") == &router
                && router_ready(ws.read().settings())
        };
        let ctx = worker_context(&ws.scrub(&body), &[], &[]);
        let allow = {
            let state = ws.read();
            let (plan_mode, read_only, approval) = match state.chat(&turn.chat_id) {
                Some(chat) => (
                    chat.mode.as_deref() == Some("plan"),
                    turn.see(&state, |view| view.extra.truthy("readOnlyWorker")),
                    bk_core::rules::approval(&state, chat, &turn.sender, |chat| ws.channels().tool_profile(chat)),
                ),
                None => (false, false, String::new()),
            };
            !readonly && !plan_mode && !read_only && approval != "read"
        };
        let seams = self.seams(ws);
        let env = Env::new(&dispatched.catalog, &*seams);
        let bot = turn.bot_id.clone();
        let run = Pattern {
            host: self,
            ws,
            turn,
            bot: &bot,
            rec: &rec,
            router: &router,
            env: &env,
            needs: &dispatched.needs,
            min_context: 0.0,
            chosen: &dispatched.chosen,
            ctx: &ctx,
            prompt: &ws.scrub(&body),
            level: &dispatched.level,
            scores: &dispatched.scores,
            live: &live,
            allow_worker_writes: allow,
            parent_agent_id: Some(parent_agent_id),
            folder: None,
        };
        let result = run.run().await?;
        let Some(result) = result.filter(|_| live()) else { return Ok(String::new()) };
        let record = rec.snap();
        let models: Vec<String> = record.list("workers").iter().map(|worker| js::string(worker.at("model"))).collect();
        Ok(parent_note(record.text("pattern").unwrap_or("single"), &ws.scrub(&result), &models, allow))
    }

    /// The trace and the decision-ledger record of one dispatch, once its child is done. Its usage is
    /// already on the parent run (each child's requests are tagged with the child's id), so nothing is
    /// counted twice here.
    pub fn settle_dispatch(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, plan: &Plan, child: &str) {
        let Some(id) = plan.trace.text(PLAN_KEY) else { return };
        let Some(dispatched) = self.dispatches.lock().remove(id) else { return };
        let rec = dispatched.rec;
        let mut state = ws.write();
        let agent_orchestration = turn
            .run(&state, |run| run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(child)).map(|agent| agent.at("orchestration").clone()))
            .flatten()
            .filter(|trace| trace.is_object());
        // The delegation rules that moved this child's model are what the trace shows of it.
        rec.with(|record| {
            if let Some(work_type) = plan.trace.get("workType").filter(|work_type| !work_type.is_null()) {
                record.put("workType", work_type.clone());
            }
            if let Some(trace) = &agent_orchestration {
                record.put("orchestration", trace.clone());
            }
        });
        let t = rec.snap();
        let mut input = t.clone();
        match t.at("decisionModel") {
            model if model.is_object() => input.put("decision", json!({"model": model.at("model")})),
            _ => input.drop_field("decision"),
        }
        let trace = router_trace(&Value::Object(input));
        let workers = t.list("workers").len();
        turn.change_run(&mut state, |run| {
            if let Some(agent) = run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(child)) {
                let mut row = trace.as_object().cloned().unwrap_or_default();
                row.put("workers", workers);
                agent.put("router", row);
            }
            if let Some(ask) = run.extra.list_mut("teamwork").iter_mut().find(|ask| ask.text("id") == Some(child)) {
                ask.put("router", trace.clone());
            }
        });
        let model = t.at("decisionModel");
        if model.is_object() {
            let spend = t.at("spend");
            let has_spend = js::to_number(spend.at("input")) > 0.0 || js::to_number(spend.at("output")) > 0.0;
            let api = if has_spend {
                decision_cost(model.text("model"), js::to_number(spend.at("input")), js::to_number(spend.at("output")), spend.number("cost"))
            } else {
                Some(0.0)
            };
            let cost = if has_spend { api.filter(|cost| cost.is_finite() && !spend.truthy("unpriced")) } else { Some(0.0) };
            let bot = turn.run(&state, |run| run.extra.at("agent").text("botId").map(str::to_owned)).flatten();
            let mut entry = Map::new();
            entry.put("provider", model.at("provider").clone());
            entry.put("model", model.at("model").clone());
            entry.put("kind", "router");
            entry.put("input", spend.at("input").clone());
            entry.put("output", spend.at("output").clone());
            if let Some(cost) = spend.number("cost") {
                entry.put("cost", bk_base::json::number(cost));
            }
            if !t.at("decision").at("latencyMs").is_null() {
                entry.put("latencyMs", t.at("decision").at("latencyMs").clone());
            }
            if let Some(bot) = bot {
                entry.put("botId", bot);
            }
            let mut saved = Map::new();
            saved.put("routedTokens", 0);
            saved.put("savedTokens", 0);
            saved.put("savedUsd", cost.map_or(Value::Null, |cost| bk_base::json::number(-cost)));
            saved.put("pattern", t.at("pattern").clone());
            saved.put("job", t.at("job").clone());
            for (key, value) in router_counters(&Value::Object(t.clone())).as_object().into_iter().flatten() {
                saved.put(key, value.clone());
            }
            record_decision_usage_in(ws.dir(), &mut state, &Value::Object(entry), Some(&Value::Object(saved)));
        }
    }
}

/// A selection with its place in the work, and the tier its model was picked for.
fn with_role(selection: &Value, role: &str, tier: Option<&str>) -> Value {
    let mut out = selection.as_object().cloned().unwrap_or_default();
    out.put("role", role);
    if let Some(tier) = tier {
        out.put("tier", tier);
    }
    Value::Object(out)
}

/// The efforts of a chosen rule, when it names any.
pub(crate) fn efforts_of(chosen: &Value) -> Option<&Value> {
    Some(chosen.at("efforts")).filter(|efforts| !efforts.is_null())
}

/// One workflow of a dispatched child: what it runs on and what it may do.
struct Pattern<'a> {
    host: &'a RouterHost,
    ws: &'a Arc<Workspace>,
    turn: &'a Arc<Turn>,
    bot: &'a str,
    rec: &'a Rec,
    router: &'a Value,
    env: &'a Env<'a>,
    needs: &'a Needs,
    min_context: f64,
    chosen: &'a Value,
    ctx: &'a str,
    prompt: &'a str,
    level: &'a str,
    scores: &'a Value,
    live: &'a (dyn Fn() -> bool + Sync),
    allow_worker_writes: bool,
    parent_agent_id: Option<String>,
    folder: Option<String>,
}

impl Pattern<'_> {
    /// Runs the chosen workflow. A Critique that can't be made may become a Cascade when the level's own
    /// rules say so, or when the dispatch asked for it by name.
    async fn run(&self) -> Result<Option<String>> {
        if self.chosen.text("pattern") == Some("critique") {
            let result = self.critique().await?;
            if result.is_some() {
                return Ok(result);
            }
            if self.chosen.text("reason") != Some("dispatch-pattern") {
                let table = policy::table(self.level);
                let parent_tier = self.rec.at("parent").text("tier").unwrap_or("balanced").to_owned();
                let inputs = crate::plan::rule_inputs(self.scores);
                let required = self.chosen.text("required").unwrap_or("balanced");
                let fallback = table.list("rules").iter().find(|rule| {
                    rule.text("pattern") != Some("critique") && crate::plan::rule_matches(rule.at("when"), self.scores, &inputs, required, &parent_tier)
                });
                if fallback.and_then(|rule| rule.text("pattern")) != Some("cascade") {
                    return Ok(None);
                }
            }
        }
        self.cascade().await
    }

    /// One router worker, when this turn is still live.
    #[allow(clippy::too_many_arguments)]
    async fn run1(
        &self,
        candidate: &Candidate,
        body: String,
        role: &'static str,
        label: &str,
        writable: bool,
        wait_ms: Option<u64>,
        exclude: Vec<Value>,
        first: bool,
    ) -> Result<Option<String>> {
        if !(self.live)() {
            return Ok(None);
        }
        let hard = is_hard_turn(self.scores);
        let selection = selection_of(candidate, effort_for(self.level, &candidate.offered, hard, role, efforts_of(self.chosen)).as_deref());
        let spec = WorkSpec {
            selection,
            body: self.ws.scrub(&body),
            label: label.to_owned(),
            role,
            tier: Some(candidate.tier.clone()),
            writable,
            needs: self.needs.clone(),
            min_context: self.min_context,
            exclude,
            first,
            wait_ms,
            exact_wait: false,
            parent_agent_id: self.parent_agent_id.clone(),
            folder: self.folder.clone(),
        };
        self.host.work(self.ws, self.turn, self.bot, self.rec, spec).await
    }

    fn pick_with_context(&self, tier: &str, exclude: &[&Value]) -> Option<Candidate> {
        pick(self.router, tier, self.env, Some(self.needs), exclude, self.min_context)
            .or_else(|| pick(self.router, tier, self.env, Some(self.needs), exclude, 0.0))
    }

    /// Cascade: an efficient model drafts a solution (one tier below what the work requires), the
    /// judge scores whether the draft is good enough, and a stronger model takes over when it falls short.
    async fn cascade(&self) -> Result<Option<String>> {
        let writable = self.allow_worker_writes;
        let hard = is_hard_turn(self.scores);
        let required_tier = self.chosen.text("required").unwrap_or("balanced");
        let required = policy::rank(required_tier).unwrap_or(1);
        let draft_rank = required.saturating_sub(1);
        let drafter = if required > 0 { self.pick_with_context(tier_of_rank(draft_rank), &[]) } else { None };
        let mut strong = match &drafter {
            Some(drafter) => self.pick_with_context(required_tier, &[&drafter.entry]),
            None => self.pick_with_context(required_tier, &[]),
        };
        // A drafter that also holds the escalation role (Balanced + Frontier): another model of that tier takes
        // over when there is one; else the same model only when it is asked for more reasoning; else there is
        // nothing to escalate to, and the turn stays Single on its own model.
        if let Some(drafter) = &drafter
            && drafter.tier != required_tier
            && has_role(&drafter.entry, required_tier)
            && strong.as_ref().map(|strong| strong.tier.as_str()) != Some(required_tier)
        {
            let draft_effort = effort_for(self.level, &drafter.offered, hard, "draft", efforts_of(self.chosen));
            let escalate_effort = effort_for(self.level, &drafter.offered, hard, "escalate", efforts_of(self.chosen));
            if effort_rank(escalate_effort.as_deref()) > effort_rank(draft_effort.as_deref()) {
                strong = Some(Candidate { tier: required_tier.to_owned(), ..drafter.clone() });
            } else {
                self.rec.with(|record| record.put("pattern", "single"));
                self.rec.fallback("no-distinct-escalation");
                return Ok(None);
            }
        }
        self.rec.with(|record| record.put("pattern", "cascade"));
        let mut draft: Option<String> = None;
        if let Some(drafter) = &drafter
            && Some(drafter.tier.as_str()) != strong.as_ref().map(|strong| strong.tier.as_str())
        {
            let exclude: Vec<Value> = strong.iter().map(|strong| strong.entry.clone()).collect();
            draft = self.run1(drafter, draft_task(self.ctx, writable), "draft", "Draft", writable, None, exclude, true).await?.map(|text| self.ws.scrub(&text));
            if let Some(text) = draft.clone().filter(|_| (self.live)()) {
                // The 1-5 judge (a tool-less leg on a reviewer-tier model), as on a chat turn.
                let actual = self
                    .rec
                    .snap()
                    .list("workers")
                    .iter()
                    .rev()
                    .find(|worker| worker.text("role") == Some("draft"))
                    .cloned()
                    .unwrap_or_else(|| drafter.entry.clone());
                let mut model = self.env.catalog.iter().find(|m| pool_key(m) == pool_key(&actual)).and_then(Value::as_object).cloned().unwrap_or_default();
                for (key, value) in actual.as_object().into_iter().flatten() {
                    model.put(key, value.clone());
                }
                let family = model_family(&Value::Object(model));
                let verdict = self
                    .host
                    .judge_work(
                        self.ws,
                        self.turn,
                        self.rec,
                        self.bot,
                        self.router,
                        self.env,
                        (self.prompt, &text, "", ""),
                        vec![actual],
                        Some(&family),
                        self.level,
                        self.chosen.at("efforts"),
                        hard,
                    )
                    .await;
                // A verdict that came after the turn was stopped is not the turn's.
                if !(self.live)() {
                    return Ok(None);
                }
                self.rec.with(|record| {
                    record.put(
                        "judge",
                        match &verdict {
                            Some(verdict) => json!({"score": verdict.score, "accepted": verdict.accepted}),
                            None => json!({"accepted": false, "error": true}),
                        },
                    )
                });
                if verdict.as_ref().is_some_and(|verdict| verdict.accepted) {
                    return Ok(Some(text));
                }
                self.rec.with(|record| record.put("escalated", if verdict.is_some() { "judge-rejected" } else { "judge-unavailable" }));
            }
        }
        let Some(strong) = strong.filter(|_| (self.live)()) else { return Ok(draft) };
        let (body, role, label) = match &draft {
            Some(draft) => (escalate_task(self.ctx, draft, writable), "escalate", "Escalate"),
            None => (draft_task(self.ctx, writable), "draft", "Frontier"),
        };
        let fixed = self.run1(&strong, body, role, label, writable, None, Vec::new(), true).await?;
        Ok(fixed.or(draft))
    }

    /// Critique: a model drafts, the rule's read-only reviewers check it in parallel, and the drafter
    /// revises. Gives the result, or none if it can't be made.
    async fn critique(&self) -> Result<Option<String>> {
        let writable = self.allow_worker_writes;
        let required = self.chosen.text("required").unwrap_or("balanced");
        let Some(drafter) = self.pick_with_context(required, &[]) else { return Ok(None) };
        // The rule says how many critics (Balanced 1, Ultra 2 or 3); a plan without a rule keeps the older two.
        let critics = self.chosen.whole("critics").filter(|critics| *critics > 0).unwrap_or(2) as usize;
        let team = reviewers(self.router, self.env, Some(&drafter), critics, Some(self.needs));
        if team.len() < critics {
            self.rec.fallback("too-few-reviewers");
            return Ok(None);
        }
        self.rec.with(|record| record.put("pattern", "critique"));
        // Drafter and reviser inherit write capability when the chat permits edits; reviewers stay strictly
        // read-only. Multi-file coding drafts and reviews get up to 8 minutes.
        let reserved: Vec<Value> = team.iter().map(|candidate| candidate.entry.clone()).collect();
        let raw = self.run1(&drafter, draft_task(self.ctx, writable), "draft", "Draft", writable, Some(WORKER_WAIT_MS), reserved.clone(), true).await?;
        let draft = raw.map(|text| self.ws.scrub(&text));
        let Some(draft) = draft.filter(|_| (self.live)()) else { return Ok(None) };
        let reading: Vec<_> = team
            .iter()
            .enumerate()
            .map(|(i, reviewer)| {
                let (label, task, reserved) = (format!("Review {}", i + 1), review_task(self.ctx, &draft), reserved.clone());
                async move { self.run1(reviewer, task, "review", &label, false, Some(WORKER_WAIT_MS), reserved, i == 0).await }
            })
            .collect();
        let reviews = futures_util::future::join_all(reading).await;
        let mut feedback = Vec::new();
        for (i, review) in reviews.into_iter().enumerate() {
            if let Some(text) = review? {
                let name = team[i].offered.filled("name").map_or_else(|| js::string(team[i].entry.at("model")), str::to_owned);
                feedback.push(format!("Reviewer {} ({name}):\n{}", i + 1, crate::plan::clip_block(&self.ws.scrub(&text), MAX_FEEDBACK)));
            }
        }
        let clean = |text: &str| {
            let tail = js::trim_end(text).to_ascii_lowercase();
            tail.ends_with("no problems") || tail.ends_with("no problems.")
        };
        if feedback.is_empty() || feedback.iter().all(|each| clean(each)) || !(self.live)() {
            return Ok(Some(draft));
        }
        let revised = self
            .run1(
                &drafter,
                revise_task(self.ctx, &draft, &feedback.join("\n\n"), writable),
                "revise",
                "Revise",
                writable,
                Some(WORKER_WAIT_MS),
                Vec::new(),
                true,
            )
            .await?;
        Ok(revised.or(Some(draft)))
    }
}

impl TeamRouter for RouterHost {
    fn plan(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, dispatch: Dispatch) -> BoxFuture<Result<Option<Plan>>> {
        let (host, ws, turn) = (self.me(), ws.clone(), turn.clone());
        Box::pin(async move { host.plan_dispatch(&ws, &turn, dispatch).await })
    }

    fn pre_work(&self, ws: &Arc<Workspace>, child: &Arc<Turn>, plan: &Plan, work: PreWork) -> BoxFuture<Result<String>> {
        let (host, ws, turn, plan) = (self.me(), ws.clone(), child.clone(), plan.clone());
        Box::pin(async move { host.pre_work(&ws, &turn, &plan, work).await })
    }

    fn settle(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, plan: &Plan, child: &str) {
        self.settle_dispatch(ws, turn, plan, child);
    }

    fn resolve(&self, selection: &Value) -> Option<Value> {
        let ws = self.workspace()?;
        let state = ws.read();
        self.resolve_choice(&state, selection, None, None)
    }
}

impl Rules for RouterHost {
    fn governs(&self, state: &State, role: &str, bot: &str, work_type: Option<&str>) -> bool {
        !scoped_rules(state, Some(role), Some(bot), work_type, None).is_empty()
    }

    fn resolve(&self, ws: &Arc<Workspace>, context: Value) -> BoxFuture<Result<Resolved>> {
        let ws = ws.clone();
        Box::pin(async move {
            let delegation = Delegation {
                role: context.filled("role").map(str::to_owned),
                work_type: context.filled("workType").map(str::to_owned),
                bot_id: context.filled("botId").map(str::to_owned),
                selection: context.at("selection").clone(),
                human: context.yes("human"),
                requested_effort: context.filled("requestedEffort").map(str::to_owned),
                attachments: context.at("attachments").clone(),
                source: context.filled("source").map(str::to_owned),
                ..Delegation::default()
            };
            let resolved = resolve_delegation(&ws, delegation).await?;
            Ok(Resolved { selection: Some(resolved.selection).filter(|selection| !selection.is_null()), trace: resolved.trace })
        })
    }

    fn confirm(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, selection: Option<&Value>, description: &str) -> BoxFuture<Result<()>> {
        let (ws, turn, selection, description) = (ws.clone(), turn.clone(), selection.cloned(), description.to_owned());
        Box::pin(async move {
            let Some(selection) = selection.filter(|selection| selection.truthy("model")) else { return Err(Error::new("Name a model for this exception.")) };
            let effort = selection.filled("reasoningEffort").unwrap_or("default effort");
            let choice = format!("{}/{} ({effort})", js::string(selection.at("provider")), js::string(selection.at("model")));
            crate::tools::review(&ws, &turn, "Override delegation rules for this job?", &format!("{choice}\n{description}")).await
        })
    }
}
