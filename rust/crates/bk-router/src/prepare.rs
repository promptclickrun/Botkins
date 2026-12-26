//! Before a routed turn's session opens: the decision call, the sticky parent, the plan of the turn's
//! legs and the throwaway worktree a Cascade drafts in.
//!
//! Follows `Router.score`, `Router.prepare`, `planLegs`, `stickyTier` and `noteDecision` of router.mjs,
//! `routerDraftView` and the call sites in workspace.mjs (`admittedTurn`, `routeSpeaker`).

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Turn, Workspace};
use bk_models::{
    decisions::{DECISION_PROVIDERS, decide, decision_endpoint},
    failover::{Needs, has_images, turn_needs},
};
use bk_state::{Chat, Run};
use parking_lot::Mutex;

use crate::{
    host::{LivePlan, RouterHost, policy_for, speaker_policy},
    pick::{Env, Holder, pick, selection_of, sticky_break},
    plan::{
        change_step, effort_for, finish_step, is_hard_turn, orchestrate, required_tier, route_step, router_questions, router_state, scores_of, switch_pays,
    },
    policy::{self, keep_of, rank},
    pool::{model_family, pool_key, router_choice, router_ready, task_domain, top_tier},
    record::{boundary_of, note_parent_switch, recent, sticky_of, store_sticky},
    sandbox::{create_sandbox, snapshot},
};

/// The most room a worker's message may take: longer requests are answered by the parent alone.
pub const MAX_WORKER_MESSAGE: usize = 16_000;
/// Room the context needs above what it holds now.
pub const CONTEXT_HEADROOM: f64 = 8192.0;

/// The record of a routed turn while it is being made: `run.router` of the JavaScript host, which
/// many steps change at once. It is written to the run at every step that matters.
#[derive(Default)]
pub struct Rec(Mutex<Map>);

impl Rec {
    pub fn new(map: Map) -> Self {
        Self(Mutex::new(map))
    }

    /// The record as it is now.
    pub fn snap(&self) -> Map {
        self.0.lock().clone()
    }

    /// Changes the record.
    pub fn with<T>(&self, change: impl FnOnce(&mut Map) -> T) -> T {
        change(&mut self.0.lock())
    }

    /// A field of the record.
    pub fn at(&self, key: &str) -> Value {
        self.0.lock().at(key).clone()
    }

    /// Whether a field of the record is set (not null, false, 0 or empty).
    pub fn truthy(&self, key: &str) -> bool {
        self.0.lock().truthy(key)
    }

    /// Notes why the router fell back, unless an earlier reason stands (`??=`).
    pub fn fallback(&self, why: &str) {
        self.with(|record| {
            if record.at("fallback").is_null() {
                record.put("fallback", why);
            }
        });
    }
}

/// Keeps the record of a routed turn with its run: `run.router`, or this bot's entry in `run.routers`
/// (the first of them is also `run.router`).
pub fn put_record(run: &mut Run, bot: Option<&str>, record: Map) {
    match bot {
        None => run.extra.put("router", record),
        Some(bot) => {
            let routers = run.extra.list_mut("routers");
            let at = match routers.iter().position(|each| each.text("botId") == Some(bot)) {
                Some(at) => {
                    routers[at] = Value::Object(record);
                    at
                }
                None => {
                    routers.push(Value::Object(record));
                    routers.len() - 1
                }
            };
            if at == 0 {
                let first = routers[0].clone();
                run.extra.put("router", first);
            }
        }
    }
}

/// Writes the record of a turn to its run.
pub fn store_rec(ws: &Workspace, turn: &Turn, bot: Option<&str>, rec: &Rec) {
    let record = rec.snap();
    turn.change_run(&mut ws.write(), |run| put_record(run, bot, record));
}

/// What the decision call said, or why there was none.
#[derive(Default, Clone)]
pub struct Scored {
    pub scores: Option<Value>,
    /// `{ provider, model, input, output, cost?, latencyMs }`.
    pub decision: Option<Value>,
    pub fallback: Option<String>,
}

/// What a turn is routed on: its bot and prompt, the policy and what reaches its model.
pub struct Spec {
    pub bot: String,
    /// A speaker of a group or a project's chat.
    pub speaker: bool,
    pub prompt: String,
    pub policy: Value,
    /// What reaches this speaker's model, when that isn't the turn's own message.
    pub attachments: Option<Vec<Value>>,
    pub folder: Option<PathBuf>,
}

impl Spec {
    pub fn holder(&self) -> Option<&str> {
        self.speaker.then_some(self.bot.as_str())
    }
}

/// The tier a holder's sticky model works at: the tier it was picked for, or its strongest role when
/// higher. A model that is both Balanced and Frontier already meets frontier work, so the turn stays
/// Single on it rather than escalating from that model to the same model.
pub fn sticky_tier(sticky: &Value, router: &Value) -> Option<String> {
    if !sticky.is_object() {
        return None;
    }
    let entry = sticky.at("choice").is_object().then(|| router.list("pool").iter().find(|entry| pool_key(entry) == pool_key(sticky.at("choice")))).flatten();
    let tier = sticky.text("tier");
    match entry.and_then(top_tier) {
        Some(top) if rank(top).map_or(-1, |at| at as i64) > tier.and_then(rank).map_or(-1, |at| at as i64) => Some(top.to_owned()),
        _ => tier.map(str::to_owned),
    }
}

/// Notes a decision call on a trace: its model, tokens, price and latency, or why it fell back.
pub fn note_decision(record: &mut Map, scored: &Scored) {
    if let Some(decision) = &scored.decision {
        record.put("decisionModel", json!({"provider": decision.at("provider"), "model": decision.at("model")}));
        let spend = record.object_mut("spend");
        let add = |spend: &mut Map, key: &str, by: f64| {
            let sum = js::to_number(spend.at(key)) + by;
            spend.put(key, bk_base::json::number(sum));
        };
        add(spend, "input", js::to_number(decision.at("input")));
        add(spend, "output", js::to_number(decision.at("output")));
        match decision.number("cost") {
            Some(cost) => add(spend, "cost", cost),
            None => spend.put("unpriced", true),
        }
        record.put("decision", json!({"latencyMs": decision.at("latencyMs")}));
    }
    if let Some(why) = &scored.fallback
        && record.at("fallback").is_null()
    {
        record.put("fallback", why.as_str());
    }
    if let Some(scores) = &scored.scores {
        record.put("scores", scores.clone());
    }
}

/// The new sticky record of a holder.
fn sticky_record(choice: Value, tier: &str, level: &str, domain: &str, boundary: i64) -> Value {
    json!({"choice": choice, "tier": tier, "level": level, "domain": domain, "boundary": boundary, "at": now_ms()})
}

impl RouterHost {
    /// This router as an `Arc`, for work that outlives a call.
    pub(crate) fn me(&self) -> Arc<Self> {
        self.me.upgrade().expect("the router is alive while the workspace calls it")
    }

    /// The decision for a turn: scores and the call's own record, or the reason there is none. Never fails
    /// for the call: an endpoint that can't be built is `decision-unavailable`.
    #[allow(clippy::too_many_arguments)]
    pub async fn score(&self, ws: &Arc<Workspace>, chat: &str, run: &str, message: &str, level: &str, attachments: usize, project: Option<String>) -> Scored {
        let (model, provider, recent_lines) = {
            let state = ws.read();
            let model = state.settings().at("decisionModel").clone();
            let messages = state.chat(chat).map(|chat| chat.messages.clone());
            let provider = self.seams(ws).decision_connection(model.text("provider").unwrap_or_default(), Some(state.settings()));
            let provider = provider.filter(|_| !bk_core::ai_sharing::denied(state.settings()));
            (model, provider, messages)
        };
        // A page of a long history may have to be read: not with the state held.
        let recent_lines = recent_lines.map(|messages| recent(&messages, run)).unwrap_or_default();
        if !model.truthy("model") {
            return Scored { fallback: Some("no-decision-model".into()), ..Scored::default() };
        }
        let provider_id = model.text("provider").unwrap_or_default();
        let endpoint = match provider.as_ref() {
            Some(connection) if DECISION_PROVIDERS.contains(&provider_id) => decision_endpoint(provider_id, connection).ok().flatten(),
            _ => None,
        };
        let Some(endpoint) = endpoint else { return Scored { fallback: Some("decision-unavailable".into()), ..Scored::default() } };
        // Every text field is scrubbed before it is clipped, and the recent lines carry role labels
        // ("User"/"Assistant"), never raw person names, so personal metadata never crosses to an outside model.
        let lines: Vec<Value> =
            recent_lines.iter().map(|line| json!({"from": line.at("from"), "text": ws.scrub(line.text("text").unwrap_or_default())})).collect();
        let state = router_state(level, &ws.scrub(message), &lines, attachments, project.map(|name| ws.scrub(&name)).as_deref());
        let questions = router_questions();
        let timeout = std::time::Duration::from_millis(bk_models::decisions::DECISION_TIMEOUT_MS);
        let asked =
            bk_models::decisions::Ask { endpoint: &endpoint, model: model.text("model").unwrap_or_default(), state: &state, questions: &questions, timeout };
        match decide(&*self.fetch, asked, &now_ms).await {
            Ok(decided) => {
                let json = decided.to_json();
                let mut decision = Map::new();
                decision.put("provider", model.at("provider").clone());
                decision.put("model", model.at("model").clone());
                decision.put("input", json.at("usage").at("input").clone());
                decision.put("output", json.at("usage").at("output").clone());
                if let Some(cost) = json.at("usage").number("cost") {
                    decision.put("cost", bk_base::json::number(cost));
                }
                decision.put("latencyMs", json.at("latencyMs").clone());
                Scored { scores: Some(scores_of(json.at("answers"))), decision: Some(Value::Object(decision)), fallback: None }
            }
            Err(error) => Scored { fallback: Some(error.code().unwrap_or("DECISION_FAILED").to_lowercase().replace('_', "-")), ..Scored::default() },
        }
    }

    /// Whether this turn is still the one that routes: the same turn, the same router settings and the
    /// same policy. Else nothing more starts.
    pub fn routes_still(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: &Spec, router: &Value) -> bool {
        if !turn.is_live() || ws.is_closing() || !ws.active.get(&turn.chat_id).is_some_and(|active| Arc::ptr_eq(&active, turn)) {
            return false;
        }
        let state = ws.read();
        if state.settings().at("router") != router || !router_ready(state.settings()) {
            return false;
        }
        let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return false };
        let now = if spec.speaker { speaker_policy(ws, &state, chat, &spec.bot, run) } else { policy_for(&state, chat, run) };
        now.is_some_and(|policy| policy.text("level") == Some(spec.policy.text("level").unwrap_or_default()))
    }

    /// Routes a one-bot chat's turn before its session opens. A retry, a recovery, a reaction, a proactive
    /// check or a script keeps the route it has. Never fails: anything that goes wrong leaves the turn on
    /// its sticky model.
    pub async fn prepare_turn(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> Result<()> {
        let policy = {
            let state = ws.read();
            let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return Ok(()) };
            let guarded = turn.recovering
                || run.extra.truthy("router")
                || run.extra.truthy("reaction")
                || run.extra.at("recovery").truthy("proactiveCheck")
                || prompt.starts_with('/')
                || !router_ready(state.settings())
                || chat.extra.yes("isolated");
            if guarded {
                return Ok(());
            }
            policy_for(&state, chat, run)
        };
        let Some(policy) = policy else { return Ok(()) };
        {
            // An inherited policy holds the chat on the router's pick only while this routed turn runs.
            let mut state = ws.write();
            if policy.text("source") == Some("inherited") {
                if let Some(chat) = state.chat_mut(&turn.chat_id) {
                    chat.extra.put("routerPolicy", json!({"level": policy.at("level"), "runId": turn.run_id}));
                }
            } else if let Some(run) = state.run_mut(&turn.run_id)
                && !run.extra.truthy("routerPolicy")
            {
                // Routed work it started from a chat that chose the router itself still belongs to its job.
                run.extra.put("routerPolicy", json!({"level": policy.at("level"), "job": policy.at("job"), "depth": policy.at("depth")}));
            }
        }
        let spec = Spec { bot: turn.bot_id.clone(), speaker: false, prompt: prompt.to_owned(), policy, attachments: None, folder: None };
        self.prepare_core(ws, turn, spec).await;
        Ok(())
    }

    /// Routes one bot of a group's or project's chat. A retry keeps the route it has.
    pub async fn prepare_speaking(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        speaker: bk_core::Speaker,
    ) -> Result<Option<bk_core::RoutedSpeaker>> {
        let bk_core::Speaker { bot, prompt, attachments, folder } = speaker;
        let existing = {
            let mut state = ws.write();
            let Some(chat) = state.chat_mut(&turn.chat_id) else { return Ok(None) };
            let members = chat.extra.object_mut("members");
            members.entry(bot.clone()).or_insert_with(|| json!({"seen": 0, "established": false}));
            let run = state.run(&turn.run_id);
            run.and_then(|run| run.extra.list("routers").iter().find(|record| record.text("botId") == Some(&bot)).cloned())
        };
        // A retry of this turn keeps this speaker's route and its workers' result: nothing is decided again.
        if let Some(existing) = existing {
            let sticky = ws.read().chat(&turn.chat_id).map(|chat| sticky_of(chat, Some(&bot))).unwrap_or_default();
            let own = json!({"level": existing.at("level"), "job": existing.at("job"), "depth": existing.whole("depth").unwrap_or(0)});
            turn.change_run(&mut ws.write(), |run| run.extra.put("routerPolicy", own));
            let parent = if sticky.at("choice").is_object() { sticky.at("choice").clone() } else { existing.at("parent").clone() };
            let note = existing.text("note").unwrap_or_default().to_owned();
            return Ok(Some(bk_core::RoutedSpeaker {
                model: real_model(&parent),
                note,
                drafts: self.has_draft(&turn.run_id, &bot),
                reviews: self.has_plan(&turn.run_id, &bot),
            }));
        }
        let fall_back = |ws: &Arc<Workspace>| {
            // What work this speaker hands on follows: its own policy, else what the run came with.
            let mut state = ws.write();
            if let Some(run) = state.run_mut(&turn.run_id) {
                if run.extra.truthy("routerInherited") {
                    let inherited = run.extra.at("routerInherited").clone();
                    run.extra.put("routerPolicy", inherited);
                } else if !run.extra.list("routers").is_empty() {
                    run.extra.drop_field("routerPolicy");
                }
            }
        };
        let (guarded, policy) = {
            let state = ws.read();
            let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return Ok(None) };
            let recovered = turn.recovering && run.extra.at("recovery").text("botId") == Some(&bot);
            let guarded = recovered || run.extra.truthy("reaction") || run.extra.at("recovery").truthy("proactiveCheck") || prompt.starts_with('/');
            (guarded, (!guarded).then(|| speaker_policy(ws, &state, chat, &bot, run)).flatten())
        };
        let Some(policy) = policy.filter(|_| !guarded) else {
            fall_back(ws);
            return Ok(None);
        };
        let spec = Spec { bot: bot.clone(), speaker: true, prompt, policy, attachments: Some(attachments), folder: Some(folder) };
        self.prepare_core(ws, turn, spec).await;
        let (record, sticky) = {
            let state = ws.read();
            let record = state.run(&turn.run_id).and_then(|run| crate::record::record_of(run, Some(&bot)));
            (record, state.chat(&turn.chat_id).map(|chat| sticky_of(chat, Some(&bot))).unwrap_or_default())
        };
        let Some(record) = record else {
            fall_back(ws);
            return Ok(None);
        };
        let parent = if sticky.at("choice").is_object() { sticky.at("choice").clone() } else { record.at("parent").clone() };
        Ok(Some(bk_core::RoutedSpeaker {
            model: real_model(&parent),
            note: String::new(),
            drafts: self.has_draft(&turn.run_id, &bot),
            reviews: self.has_plan(&turn.run_id, &bot),
        }))
    }

    fn plan_key(run: &str, bot: Option<&str>) -> String {
        match bot {
            Some(bot) => format!("{run}/{bot}"),
            None => run.to_owned(),
        }
    }

    /// Whether a speaker's reply is a Cascade draft: held until it was judged.
    fn has_draft(&self, run: &str, bot: &str) -> bool {
        self.plan_of(&Self::plan_key(run, Some(bot))).is_some_and(|plan| {
            let plan = plan.lock();
            plan.pattern == "cascade" && !plan.done
        })
    }

    fn has_plan(&self, run: &str, bot: &str) -> bool {
        self.plan_of(&Self::plan_key(run, Some(bot))).is_some_and(|plan| !plan.lock().done)
    }

    /// The turn's routing. See `Router.prepare`.
    pub(crate) async fn prepare_core(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: Spec) {
        let level = spec.policy.text("level").unwrap_or("balanced").to_owned();
        let holder = spec.holder().map(str::to_owned);
        let router = ws.read().settings().at("router").clone();
        // A whole trace from the start: any early end still says what ran (the parent alone) and why. `rule`
        // and `policyVersion` start at the level's catch-all Single: a fallback or an early end still says
        // which table it ran under; orchestrate overwrites them with the rule that fired.
        let table = policy::table(&level);
        let mut first = Map::new();
        first.put("level", level.as_str());
        first.put("at", now_ms());
        first.put("pattern", "single");
        first.put("rule", table.list("rules").last().map(|rule| rule.at("id").clone()).unwrap_or_default());
        first.put("policyVersion", table.at("version").clone());
        first.put("workers", Vec::<Value>::new());
        first.put("spend", json!({"input": 0, "output": 0}));
        first.put("job", spec.policy.at("job").clone());
        if js::to_number(spec.policy.at("depth")) != 0.0 {
            first.put("depth", spec.policy.at("depth").clone());
        }
        if spec.policy.text("source") == Some("inherited") {
            first.put("inherited", true);
        }
        if spec.speaker {
            first.put("botId", spec.bot.as_str());
            let requests = ws.read().run(&turn.run_id).map_or(0, |run| run.usage.as_ref().map_or(0, |usage| usage.list("requests").len()));
            first.put("requestsFrom", requests);
        }
        let rec = Rec::new(first);
        let policy_now = json!({"level": spec.policy.at("level"), "job": spec.policy.at("job"), "depth": spec.policy.at("depth")});
        {
            let mut state = ws.write();
            let record = rec.snap();
            turn.change_run(&mut state, |run| {
                put_record(run, holder.as_deref(), record);
                // The policy this run hands on to the work it starts (subagents, teammates, tasks).
                run.extra.put("routerPolicy", policy_now);
            });
        }
        let mut sticky = {
            let state = ws.read();
            state.chat(&turn.chat_id).map(|chat| sticky_of(chat, holder.as_deref())).unwrap_or_default()
        };
        let outcome = self.prepare_inner(ws, turn, &spec, &router, &rec, &mut sticky).await;
        if let Err(error) = outcome {
            rec.fallback("router-error");
            tracing::error!("Botkins Router: {}", error.message());
        }
        // A decision still open here ended with the turn's preparation (superseded or an error).
        turn.change_run(&mut ws.write(), |run| {
            let now = now_ms();
            for step in run.extra.list_mut("route").iter_mut().filter(|step| step.text("status") == Some("running")) {
                step.put("status", "skipped");
                step.put("finished", now);
            }
        });
        // A plan that never got to run (an error, a superseded turn) leaves no worktree behind.
        if self.plan_of(&Self::plan_key(&turn.run_id, holder.as_deref())).is_none() {
            self.drop_sandbox_of(turn).await;
        }
        let parent_missing = rec.at("parent").is_null();
        if parent_missing {
            let state = ws.read();
            let found = router_choice(&level).ok().and_then(|choice| self.resolve_choice(&state, &choice, state.chat(&turn.chat_id), holder.as_deref()));
            drop(state);
            if let Some(found) = found {
                rec.with(|record| record.put("parent", found));
            }
        }
        // What the next turn's keep-plan reads: the plan this one ran, and how far the work was above its root.
        // Its scores ride along so a decision timeout next turn can plan the same way again.
        if sticky.at("choice").is_object() && rec.at("reason") != json!("superseded") {
            let record = rec.snap();
            let kept = if record.truthy("scores") {
                Some(record.at("scores").clone())
            } else if record.truthy("keptPlan") {
                Some(sticky.at("last").at("scores").clone()).filter(|scores| !scores.is_null())
            } else {
                None
            };
            let mut last = Map::new();
            last.put("pattern", record.at("pattern").clone());
            last.put("gap", if record.truthy("gap") { record.at("gap").clone() } else { 0.into() });
            last.put("rule", record.at("rule").clone());
            last.put("at", now_ms());
            if let Some(kept) = kept {
                last.put("scores", kept);
            }
            sticky.put("last", last);
        }
        let mut state = ws.write();
        store_sticky(&mut state, &turn.chat_id, holder.as_deref(), sticky.is_object().then_some(sticky));
        let record = rec.snap();
        turn.change_run(&mut state, |run| put_record(run, holder.as_deref(), record));
    }

    /// The part of the routing that may fail: everything after the record is in place.
    async fn prepare_inner(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: &Spec, router: &Value, rec: &Rec, sticky: &mut Value) -> Result<()> {
        let level = spec.policy.text("level").unwrap_or("balanced").to_owned();
        let holder = spec.holder();
        let table = policy::table(&level);
        let seams = self.seams(ws);
        let catalog = ws.engine().models(ws, Map::new()).await.ok();
        if !self.routes_still(ws, turn, spec, router) {
            rec.with(|record| record.put("reason", "superseded"));
            return Ok(());
        }
        let catalog = catalog.unwrap_or_default();
        let env = Env::new(&catalog, &*seams);
        let snap = self.read_turn(ws, turn, spec);
        let attachments = spec.attachments.clone().unwrap_or_else(|| snap.attachments.clone());
        // What the turn uses, so every model it runs on (the parent and each worker) can do it: pictures need
        // vision. The turn's own tool list is only known once its session opens: a pool model that says it has
        // no tools is never picked for a chat that has them (a bot always has its tools).
        let needs = turn_needs(&[Value::from("*")], &[], None, &Value::Bool(has_images(&Value::Array(attachments.clone()))));
        let decision_model = ws.read().settings().at("decisionModel").clone();
        let keep = keep_of(table);
        let context_tokens = snap.context_tokens;
        // Estimate active context tokens so candidate selection respects model context windows.
        let min_context = context_tokens + (js::len(&spec.prompt) as f64 / 4.0).ceil() + CONTEXT_HEADROOM;
        // A hard boundary always picks the root again. Nothing else does on its own: moving a root that holds
        // is a priced choice below.
        let holder_view = Holder { sticky: &sticky.clone(), boundary: snap.boundary, restart: snap.restart };
        let broke = sticky_break(holder_view, &level, router, &env, Some(&needs), min_context);
        let parent_switch = |sticky: &Value| {
            let mut state = ws.write();
            note_parent_switch(&mut state, &turn.chat_id, &turn.run_id, &level, &catalog, sticky.at("choice"), holder);
        };
        // Keep-plan (v2.3): a message shorter than keep.shortFollowUp on a root that holds, whose last plan was
        // Single with no tier gap, skips the decision call and keeps root and plan. Anything longer always
        // asks. A decision call that times out keeps the previous plan instead of a fresh pick.
        let trimmed = js::trim(&spec.prompt);
        let last = sticky.at("last").clone();
        let keepable = broke.is_none() && sticky.at("choice").is_object() && !turn.recovering && !trimmed.starts_with('/');
        let short_follow_up = keep.yes("skipDecision")
            && keepable
            && last.text("pattern") == Some("single")
            && js::to_number(last.at("gap")) <= 0.0
            && (js::len(trimmed) as f64) < js::to_number(keep.at("shortFollowUp"))
            && attachments.is_empty();
        let keep_plan = |why: &str, step: Option<&crate::plan::Step>, sticky: &Value| {
            let mut parent = sticky.at("choice").as_object().cloned().unwrap_or_default();
            parent.put("role", "parent");
            let parent = Value::Object(parent);
            rec.with(|record| {
                record.put("rule", "keep-plan");
                record.put("reason", "keep-plan");
                record.put("keptPlan", why);
                record.put("pattern", "single");
                record.put("parent", parent.clone());
                record.put("gap", 0);
            });
            if let Some(step) = step
                && parent.truthy("model")
            {
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, step, |found| {
                        found.put("chose", parent.at("model").clone());
                        if parent.truthy("reasoningEffort") {
                            found.put("choseEffort", parent.at("reasoningEffort").clone());
                        }
                        found.put("pattern", "single");
                        if !found.truthy("reason") {
                            found.put("reason", "keep-plan");
                        }
                    })
                });
            }
            parent_switch(sticky);
        };
        let bot_field = |mut step: Map| {
            if let Some(bot) = holder {
                step.put("botId", bot);
            }
            step
        };
        if short_follow_up {
            let mut step = Map::new();
            step.put("kind", "decision");
            let step = bot_field(step);
            let mut step = step;
            step.put("status", "skipped");
            step.put("reason", "keep-plan");
            step.put("finished", now_ms());
            let made = turn.change_run(&mut ws.write(), |run| route_step(run, Value::Object(step))).ok_or_else(|| Error::new("The run is gone."))?;
            keep_plan("short-follow-up", Some(&made), sticky);
            return Ok(());
        }
        let mut decided_step = Map::new();
        decided_step.put("kind", "decision");
        let mut decided_step = bot_field(decided_step);
        if decision_model.truthy("model") {
            decided_step.put("model", decision_model.at("model").clone());
        }
        if decision_model.truthy("provider") {
            decided_step.put("provider", decision_model.at("provider").clone());
        }
        let decided = turn.change_run(&mut ws.write(), |run| route_step(run, Value::Object(decided_step))).ok_or_else(|| Error::new("The run is gone."))?;
        store_rec(ws, turn, holder, rec);
        let scored = self
            .score(
                ws,
                &turn.chat_id,
                &turn.run_id,
                &spec.prompt,
                &level,
                spec.attachments.as_ref().map_or(snap.message_attachments, |files| files.len()),
                snap.project.clone(),
            )
            .await;
        {
            let mut fields = Map::new();
            match &scored.fallback {
                Some(why) => {
                    fields.put("status", "skipped");
                    fields.put("reason", why.as_str());
                }
                None => fields.put("status", "done"),
            }
            if let Some(decision) = &scored.decision {
                fields.put("input", decision.at("input").clone());
                if js::to_number(decision.at("output")) != 0.0 {
                    fields.put("output", decision.at("output").clone());
                }
            }
            turn.change_run(&mut ws.write(), |run| finish_step(run, &decided, Value::Object(fields)));
        }
        rec.with(|record| note_decision(record, &scored));
        let mut scores = scored.scores.clone();
        if !self.routes_still(ws, turn, spec, router) {
            rec.with(|record| record.put("reason", "superseded"));
            return Ok(());
        }
        let timed_out = scored.fallback.as_deref().is_some_and(|why| why.contains("timeout") || why.contains("timed-out"));
        if scores.is_none() && keep.yes("timeoutKeepsPlan") && keepable && timed_out {
            // No scores to plan by: the last turn's plan, as it was. With its scores, it is planned again
            // below (same rule, same gap, every feasibility check), never moving the root; without them,
            // Single with its last gap.
            if !last.truthy("scores") {
                keep_plan("decision-timeout", Some(&decided), sticky);
                rec.with(|record| record.put("gap", if last.truthy("gap") { last.at("gap").clone() } else { 0.into() }));
                return Ok(());
            }
            scores = Some(last.at("scores").clone());
            rec.with(|record| record.put("keptPlan", "decision-timeout"));
        }
        let scores_value = scores.clone().unwrap_or(Value::Null);
        let domain = task_domain(&scores_value);
        let hard = scores.as_ref().is_some_and(is_hard_turn);
        let needed_tier = if scores.is_some() { required_tier(&scores_value, &level, None) } else { table.text("parent").unwrap_or("balanced").to_owned() };
        let parent_tier_of = |sticky: &Value| sticky_tier(sticky, router).unwrap_or_else(|| table.text("parent").unwrap_or("balanced").to_owned());
        let chosen_of = |scores: &Value, tier: &str| orchestrate(scores, &level, tier, spec.policy.whole("depth").unwrap_or(0), None);
        // The parent at a hard boundary: a fresh routed task or pipeline stage, or an Ultra turn whose request
        // already demands frontier, picks `needed_tier` directly; otherwise it starts at the level's parent
        // tier. Inside a tier the cheapest model wins, then pool order.
        if let Some(why) = broke {
            let fresh_task = spec.policy.text("source") == Some("inherited") && snap.has_task;
            let promote = fresh_task || (level == "ultra" && needed_tier == "frontier");
            let target = if promote && scores.is_some() { needed_tier.clone() } else { table.text("parent").unwrap_or("balanced").to_owned() };
            let found = pick(router, &target, &env, Some(&needs), &[], min_context).or_else(|| pick(router, &target, &env, Some(&needs), &[], 0.0));
            match found {
                Some(found) => {
                    let effort = effort_for(&level, &found.offered, hard, if fresh_task { "child" } else { "parent" }, None);
                    *sticky = sticky_record(selection_of(&found, effort.as_deref()), &found.tier, &level, domain, snap.boundary);
                    rec.with(|record| {
                        record.put("boundary", why);
                        if why == "unhealthy" {
                            record.put("healthFallback", js::to_number(record.at("healthFallback")) as i64 + 1);
                        }
                    });
                }
                None => {
                    let health = env.skipped.lock().iter().any(|(_, why)| *why == "error-rate");
                    rec.fallback(if health { "no-healthy-model" } else { "no-pool-model" });
                    // A sticky model this turn can't use is never kept.
                    if ["capability", "context", "pool", "held", "off", "missing", "unhealthy"].contains(&why) {
                        *sticky = Value::Null;
                    }
                }
            }
        } else if sticky.at("choice").is_object() && domain != "general" {
            sticky.put("domain", domain);
        }
        let parent_now = |sticky: &Value| -> Value {
            if sticky.at("choice").is_object() {
                let mut parent = sticky.at("choice").as_object().cloned().unwrap_or_default();
                parent.put("role", "parent");
                Value::Object(parent)
            } else {
                Value::Null
            }
        };
        let resolved_parent = {
            let state = ws.read();
            router_choice(&level).ok().and_then(|choice| self.resolve_choice(&state, &choice, state.chat(&turn.chat_id), holder))
        };
        let parent = if parent_now(sticky).is_null() { resolved_parent.unwrap_or(Value::Null) } else { parent_now(sticky) };
        rec.with(|record| record.put("parent", parent.clone()));
        // The divider names the model the turn runs on, not just the pattern. Only on a step that finished
        // here: a decision Stop already closed stays as it was.
        let name_decided = |parent: &Value| {
            if parent.truthy("model") {
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, &decided, |found| {
                        if matches!(found.text("status"), Some("done" | "skipped")) {
                            found.put("chose", parent.at("model").clone());
                            if parent.truthy("reasoningEffort") {
                                found.put("choseEffort", parent.at("reasoningEffort").clone());
                            }
                        }
                    })
                });
            }
        };
        name_decided(&parent);
        parent_switch(sticky);
        if domain != "general" {
            rec.with(|record| record.put("domain", domain));
        }
        let mut parent_tier = parent_tier_of(sticky);
        let mut chosen = chosen_of(&scores_value, &parent_tier);
        // Keep-by-default (v2.3): a turn that would run better on a stronger root moves it only when the
        // expected gain beats the switch cost. A rule that names its root is weighed the same way. Only a
        // Single turn (or a rule that names its root) weighs a move: Cascade and Critique already keep the
        // root and close the gap after it. A switch that doesn't pay keeps the root and its warm cache.
        let rank_of = |tier: &str| rank(tier).unwrap_or(1) as i64;
        let target: Option<String> = if rec.truthy("keptPlan") {
            None
        } else if chosen.yes("rootSet") {
            (chosen.text("root") != Some(parent_tier.as_str())).then(|| chosen.text("root").unwrap_or_default().to_owned())
        } else if chosen.text("pattern") == Some("single") && js::to_number(chosen.at("gap")) > 0.0 {
            Some(chosen.text("required").unwrap_or_default().to_owned())
        } else {
            None
        };
        if let Some(target) = target.filter(|_| sticky.at("choice").is_object()) {
            let found = pick(router, &target, &env, Some(&needs), &[], min_context).or_else(|| pick(router, &target, &env, Some(&needs), &[], 0.0));
            // The gain is for the tier of the model actually found (pick may step down from the one wanted). A
            // rule that names its root is weighed by the distance either way.
            let diff = found.as_ref().map_or(0, |found| rank_of(&found.tier) - rank_of(&parent_tier));
            let gap = if chosen.yes("rootSet") { diff.abs() } else { diff };
            let moves = found.as_ref().is_some_and(|found| {
                pool_key(&found.entry) != pool_key(sticky.at("choice")) && (chosen.yes("rootSet") || rank_of(&found.tier) > rank_of(&parent_tier))
            });
            match found {
                None => rec.fallback("no-root-model"),
                Some(found) if moves => {
                    let pays = if broke.is_some() {
                        json!({"switch": true, "gain": null, "cost": 0, "tokens": context_tokens, "priced": true})
                    } else {
                        switch_pays(gap as f64, sticky.at("choice"), &found.entry, &Value::from(context_tokens), table, &chosen, &bk_models::pricing::pricer())
                    };
                    let mut priced = Map::new();
                    priced.put("gain", pays.at("gain").clone());
                    priced.put("cost", pays.at("cost").clone());
                    priced.put("tokens", pays.at("tokens").clone());
                    if !pays.yes("priced") {
                        priced.put("unpriced", true);
                    }
                    if pays.yes("switch") {
                        let effort = effort_for(&level, &found.offered, hard, "parent", crate::dispatch::efforts_of(&chosen));
                        *sticky = sticky_record(selection_of(&found, effort.as_deref()), &found.tier, &level, domain, snap.boundary);
                        rec.with(|record| {
                            record.put("boundary", if chosen.yes("rootSet") { "rule-root" } else { "switch-pays" });
                            if broke.is_none() {
                                let mut switched = priced.clone();
                                switched.put("to", target.as_str());
                                record.put("switch", switched);
                            }
                        });
                        parent_switch(sticky);
                        parent_tier = sticky_tier(sticky, router).unwrap_or(parent_tier);
                        if !chosen.yes("rootSet") {
                            chosen = chosen_of(&scores_value, &parent_tier);
                        }
                    } else {
                        let mut kept = priced;
                        kept.put("wanted", target.as_str());
                        rec.with(|record| record.put("kept", kept));
                    }
                }
                Some(_) => {}
            }
        }
        if sticky.at("choice").is_object() {
            // Keep the sticky model (prompt cache intact), but follow the rule's reasoning effort for this turn.
            let choice = sticky.at("choice").clone();
            let offered = catalog.iter().find(|m| m.at("id") == choice.at("model") && m.at("provider") == choice.at("provider"));
            let effort = offered.and_then(|offered| effort_for(&level, offered, hard, "parent", crate::dispatch::efforts_of(&chosen)));
            if let Some(effort) = effort
                && choice.text("reasoningEffort") != Some(effort.as_str())
            {
                sticky.fields().object_mut("choice").put("reasoningEffort", effort);
            }
        }
        let gap = (rank_of(chosen.text("required").unwrap_or("balanced")) - rank_of(&parent_tier)).max(0);
        rec.with(|record| record.put("gap", gap));
        let parent = parent_now(sticky);
        let parent = if parent.is_null() { rec.at("parent") } else { parent };
        rec.with(|record| record.put("parent", parent.clone()));
        name_decided(&parent);
        let kept_plan = rec.truthy("keptPlan");
        rec.with(|record| {
            record.put("reason", chosen.at("reason").clone());
            record.put("rule", if kept_plan { json!("keep-plan") } else { chosen.at("rule").clone() });
            record.put("policyVersion", chosen.at("policyVersion").clone());
            if chosen.truthy("limit") {
                record.put("limit", chosen.at("limit").clone());
                record.put("wanted", chosen.at("wanted").clone());
            }
            record.put("pattern", "single");
        });
        if decided_done(ws, turn, &decided) {
            let mut fields = Map::new();
            fields.put("pattern", chosen.at("pattern").clone());
            if chosen.truthy("reason") {
                fields.put("reason", chosen.at("reason").clone());
            }
            turn.change_run(&mut ws.write(), |run| change_step(run, &decided, |found| found.fields().extend(fields)));
        }
        store_rec(ws, turn, holder, rec);
        if chosen.text("pattern") == Some("single") {
            return Ok(());
        }
        // Workers only where they can't do less than the parent would (else the parent alone answers, and says
        // why): never for a command, a recovery or a script; never in Plan mode; never when the request exceeds
        // the worker prompt limit (a constraint at its end could be cut off).
        if turn.recovering || spec.prompt.trim().starts_with('/') {
            if decided_done(ws, turn, &decided) {
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, &decided, |found| {
                        found.fields().extend(json!({"pattern": "single", "reason": "command"}).as_object().cloned().unwrap_or_default())
                    })
                });
            }
            rec.with(|record| record.put("reason", "command"));
            return Ok(());
        }
        let held = if snap.plan_mode {
            Some("plan-mode")
        } else if js::len(&spec.prompt) > MAX_WORKER_MESSAGE {
            Some("long-request")
        } else {
            None
        };
        if let Some(held) = held {
            rec.with(|record| {
                record.put("held", held);
                record.put("reason", held);
            });
            // The decision wanted workers, but this turn can't hand off: the divider says so instead.
            if decided_done(ws, turn, &decided) {
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, &decided, |found| {
                        found.fields().extend(json!({"pattern": "single", "reason": held}).as_object().cloned().unwrap_or_default())
                    })
                });
            }
            return Ok(());
        }
        // One root (v2.2): the sticky parent does the work in its own session as the turn itself. Nothing runs
        // before it; the workflow's legs (critics, the judge, a revise or a repair) run after it.
        let writable = snap.writable;
        let work_folder =
            spec.folder.clone().or_else(|| snap.folder.clone()).or_else(|| (!turn.bot_id.is_empty()).then(|| ws.dir().join("files").join(&spec.bot)));
        // Judge and repair eligibility depend on the actual model doing this task. Keep this view local: the
        // next ordinary turn still owns its sticky root.
        let mut root_view = sticky.clone();
        if snap.has_task && sticky.at("choice").is_object() {
            let resolved = {
                let delegation = crate::orchestration::Delegation {
                    role: snap.scope.text("role").map(str::to_owned),
                    work_type: snap.scope.text("workType").map(str::to_owned),
                    bot_id: snap.scope.text("botId").map(str::to_owned),
                    selection: sticky.at("choice").clone(),
                    source: Some("router".into()),
                    catalog: Some(catalog.clone()),
                    needs: Some(needs.clone()),
                    ..crate::orchestration::Delegation::default()
                };
                crate::orchestration::resolve_delegation(ws, delegation).await?
            };
            if !self.routes_still(ws, turn, spec, router) {
                return Ok(());
            }
            if let Some(trace) = resolved.trace {
                let choice = resolved.selection;
                let entry = router.list("pool").iter().find(|entry| pool_key(entry) == pool_key(&choice));
                let tier =
                    entry.and_then(top_tier).map(str::to_owned).unwrap_or_else(|| crate::pool::infer_tier(&json!({"id": choice.at("model")})).to_owned());
                root_view = json!({"choice": choice, "tier": tier});
                let mut parent = choice.as_object().cloned().unwrap_or_default();
                parent.put("role", "parent");
                rec.with(|record| {
                    record.put("parent", parent);
                    record.put("orchestration", trace);
                });
                turn.change_run(&mut ws.write(), |run| {
                    change_step(run, &decided, |found| {
                        found
                            .fields()
                            .extend(json!({"chose": choice.at("model"), "choseEffort": choice.at("reasoningEffort")}).as_object().cloned().unwrap_or_default())
                    })
                });
            }
        }
        let planned =
            self.plan_legs(ws, turn, router, &env, &needs, &chosen, &root_view, &level, rec, writable, work_folder, hard, !spec.speaker, sticky).await;
        let Some(plan) = planned else {
            // A workflow whose legs had no healthy model is Single on the (healthy) root: never a broken multi-leg plan.
            if !env.skipped.lock().is_empty() {
                rec.with(|record| record.put("healthFallback", js::to_number(record.at("healthFallback")) as i64 + 1));
            }
            rec.with(|record| {
                if let Some(skipped) = health_skipped(&env) {
                    record.put("healthSkipped", skipped);
                }
            });
            return Ok(());
        };
        if !self.routes_still(ws, turn, spec, router) {
            self.drop_sandbox_plan(&plan).await;
            return Ok(());
        }
        // Kept with the turn, never saved with more than the engine needs to hold the draft.
        let stub = json!({"pattern": plan.pattern, "done": false});
        self.plans.lock().insert(Self::plan_key(&turn.run_id, holder), Arc::new(Mutex::new(plan.clone())));
        rec.with(|record| record.put("plan", stub));
        if let Some(sandbox) = &plan.sandbox {
            self.draft_view(ws, turn, spec, sandbox);
        }
        if decided_done(ws, turn, &decided) {
            let pattern = rec.at("pattern");
            turn.change_run(&mut ws.write(), |run| change_step(run, &decided, |found| found.put("pattern", pattern)));
        }
        rec.with(|record| {
            if let Some(skipped) = health_skipped(&env) {
                record.put("healthSkipped", skipped);
            }
        });
        store_rec(ws, turn, holder, rec);
        Ok(())
    }

    /// Plans a workflow turn's legs before the root runs (one root, v2.2): Critique gets its cross-family
    /// critics and a snapshot of the folder (for the turn's diff); Cascade gets its judge and its repair
    /// model, and, when the turn may write in a git folder, a throwaway worktree the root drafts in. Gives
    /// the plan, or none to run Single (the trace says why).
    #[allow(clippy::too_many_arguments)]
    async fn plan_legs(
        &self,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        router: &Value,
        env: &Env<'_>,
        needs: &Needs,
        chosen: &Value,
        holder: &Value,
        level: &str,
        rec: &Rec,
        writable: bool,
        work_folder: Option<PathBuf>,
        hard: bool,
        sandboxed: bool,
        sticky: &Value,
    ) -> Option<LivePlan> {
        let root = if holder.at("choice").truthy("model") { holder.at("choice").clone() } else { rec.at("parent") };
        if !root.truthy("model") {
            rec.fallback("no-root-model");
            return None;
        }
        let offered = env.catalog.iter().find(|m| m.at("id") == root.at("model") && m.at("provider") == root.at("provider"));
        let mut family_of = offered.cloned().unwrap_or_else(|| json!({}));
        family_of.put("provider", root.at("provider").clone());
        family_of.put("model", root.at("model").clone());
        let family = model_family(&family_of);
        let scratch = ws.dir().join("scratch").join("router");
        let requests = ws.read().run(&turn.run_id).map_or(0, |run| run.usage.as_ref().map_or(0, |usage| usage.list("requests").len()));
        let mut plan = LivePlan {
            pattern: chosen.text("pattern").unwrap_or_default().to_owned(),
            level: level.to_owned(),
            efforts: chosen.at("efforts").clone(),
            hard,
            work_folder: work_folder.as_ref().map(|folder| folder.to_string_lossy().into_owned()),
            writable,
            family,
            root: root.clone(),
            started_at: now_ms(),
            requests_from: requests,
            ..LivePlan::default()
        };
        let efforts = crate::dispatch::efforts_of(chosen);
        if chosen.text("pattern") == Some("critique") {
            let wanted = chosen.whole("critics").filter(|critics| *critics > 0).unwrap_or(2) as usize;
            // Critics read text only: they need no tools, files or pictures of their own.
            let text_only = turn_needs(&[], &[], None, &Value::Null);
            let critics = crate::pick::cross_family_critics(router, env, Some(&root), offered, wanted, Some(&text_only));
            if critics.is_empty() {
                rec.fallback("no-cross-family-critic");
                return None;
            }
            if critics.len() < wanted {
                rec.with(|record| record.put("critics", json!({"wanted": wanted, "got": critics.len()})));
            }
            plan.critics = critics.iter().map(|c| selection_of(c, effort_for(level, &c.offered, hard, "review", efforts).as_deref())).collect();
            plan.base = match &work_folder {
                Some(folder) => snapshot(folder, &scratch).await,
                None => None,
            };
            if plan.base.is_none() {
                // No diff to read (not a git folder): nothing for a critic to check, so the root's reply stands.
                rec.fallback("no-git-diff");
                return None;
            }
            rec.with(|record| record.put("pattern", "critique"));
            return Some(plan);
        }
        // Cascade: the root (the cheaper sticky model) drafts; a stronger model repairs when the judge scores it low.
        let root_tier = sticky_tier(sticky, router).or_else(|| sticky_tier(holder, router)).unwrap_or_else(|| "balanced".into());
        let above = |tier: &str| rank(tier).unwrap_or(1) > rank(&root_tier).unwrap_or(1);
        let required = chosen.text("required").unwrap_or("balanced");
        let mut repair = pick(router, required, env, Some(needs), &[&root], 0.0);
        if repair.as_ref().is_some_and(|repair| !above(&repair.tier)) {
            repair = pick(router, "frontier", env, Some(needs), &[&root], 0.0);
        }
        let Some(repair) = repair.filter(|repair| above(&repair.tier)) else {
            rec.fallback("no-distinct-escalation");
            return None;
        };
        if self.judge_model(router, env, &[&root], Some(&plan.family)).is_none() {
            rec.fallback("no-judge-model");
            return None;
        }
        let mut selection = selection_of(&repair, effort_for(level, &repair.offered, hard, "escalate", efforts).as_deref());
        selection.put("tier", repair.tier.as_str());
        plan.repair = Some(selection);
        if writable
            && sandboxed
            && let Some(folder) = &work_folder
            && let Some(sandbox) = create_sandbox(folder, ws.dir(), &turn.run_id).await
        {
            plan.sandbox = Some(sandbox);
        }
        if plan.sandbox.is_none() {
            plan.base = match &work_folder {
                Some(folder) => snapshot(folder, &scratch).await,
                None => None,
            };
        }
        rec.with(|record| {
            record.put("pattern", "cascade");
            if plan.sandbox.is_some() {
                record.put("sandbox", true);
            }
        });
        Some(plan)
    }

    /// The draft's own view of the chat, in the turn's throwaway worktree: a session of its own, told the
    /// conversation so far as text, so the chat's warm session and folder are left alone while the draft
    /// is drafted and judged.
    fn draft_view(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: &Spec, sandbox: &crate::sandbox::Sandbox) {
        let state = ws.read();
        let Some(chat) = state.chat(&turn.chat_id) else { return };
        let bot_name = state.bot(&spec.bot).map_or_else(String::new, |bot| bot.name.clone());
        let first = turn.state().live.first;
        let at = chat.messages.since(first).position(|m| m.role == "user" && m.run_id.as_deref() == Some(turn.run_id.as_str())).map(|at| first + at);
        let through = chat.extra.at("compacted").whole("through").map_or(0, |through| through.max(0) as usize);
        let end = at.unwrap_or_else(|| chat.messages.len());
        // The conversation so far is read from its end, a page at a time: on a clone, with the state let go.
        let messages = chat.messages.clone();
        let compacted = chat.extra.at("compacted").text("text").unwrap_or_default().to_owned();
        let mut view = Chat {
            id: chat.id.clone(),
            bot_id: chat.bot_id.clone(),
            title: chat.title.clone(),
            approval: chat.approval.clone(),
            created_by: chat.created_by.clone(),
            project_id: chat.project_id.clone(),
            model: chat.model.clone(),
            mode: chat.mode.clone(),
            session_id: Some(format!("router-draft-{}", turn.run_id)),
            ..Chat::default()
        };
        view.extra = chat.extra.clone();
        drop(state);
        let mut context = vec![compacted, bk_talk::canvas::fork_transcript(messages.range(through.min(end), end), &bot_name, bk_talk::canvas::FORK_CAP)];
        context.retain(|part| !part.is_empty());
        // The turn's root can't be told in its prompt where it works (the host adds the folder), so the note
        // goes with the conversation it is told.
        context.push(format!("[Botkins Router: you work in a copy of this project at {}. Use it, and relative paths, for every file and command: changes there reach the person's folder after review. Never write to the original folder directly.]", sandbox.folder.display()));
        view.extra.put("routerDraft", true);
        view.extra.put("temporary", true);
        view.extra.put("restartSession", false);
        view.extra.put("forkContext", context.join("\n\n"));
        for key in ["sessions", "routerCatchUp"] {
            view.extra.drop_field(key);
        }
        let mut held = turn.state();
        held.more.put(
            "routerSandbox",
            json!({"folder": sandbox.folder.to_string_lossy(), "path": sandbox.path.to_string_lossy(), "root": sandbox.root.to_string_lossy()}),
        );
        drop(held);
        turn.set_view(Some(view));
    }

    /// What a turn reads of its chat and run, once.
    fn read_turn(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: &Spec) -> TurnFacts {
        let state = ws.read();
        let holder = spec.holder();
        let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return TurnFacts::default() };
        let message = crate::record::turn_message(chat, turn);
        let message_attachments = message.and_then(|m| m.attachments.clone()).unwrap_or_default();
        let held = turn.state().more.at("attachments").as_array().cloned();
        let project = bk_core::rules::project_of(&state, chat).and_then(|project| project.text("name").map(str::to_owned));
        let read_only = turn.see(&state, |view| view.extra.truthy("readOnlyWorker"));
        let approval = bk_core::rules::approval(&state, chat, &turn.sender, |chat| ws.channels().tool_profile(chat));
        let plan_mode = chat.mode.as_deref() == Some("plan") || run.extra.text("mode") == Some("plan") || run.extra.truthy("planTurn");
        let sticky_holder = match holder {
            Some(bot) => chat.extra.at("members").at(bot).clone(),
            None => Value::Object(chat.extra.clone()),
        };
        TurnFacts {
            attachments: if message_attachments.is_empty() { held.unwrap_or_default() } else { message_attachments.clone() },
            message_attachments: message_attachments.len(),
            context_tokens: chat.extra.at("context").number("current").unwrap_or(0.0),
            boundary: boundary_of(chat, holder),
            restart: sticky_holder.yes("restartSession"),
            project,
            plan_mode,
            writable: chat.mode.as_deref() != Some("plan") && !read_only && approval != "read",
            folder: bk_core::rules::folder_for(&state, chat),
            has_task: run.task_id.is_some() || run.extra.truthy("taskReviewId"),
            scope: crate::orchestration::job_scope(&state, run, &spec.bot),
        }
    }

    /// Removes the throwaway worktree of a plan that never ran.
    async fn drop_sandbox_plan(&self, plan: &LivePlan) {
        if let Some(sandbox) = &plan.sandbox {
            crate::sandbox::remove_sandbox(sandbox).await;
        }
    }

    /// A sandbox the turn holds but no plan has (the plan never came to be): the worktree goes, and the
    /// turn is its own again.
    async fn drop_sandbox_of(&self, turn: &Turn) {
        let held = turn.state().more.remove("routerSandbox");
        if let Some(held) = held {
            let path = |key: &str| held.text(key).map(PathBuf::from);
            if let (Some(root), Some(path), Some(folder)) = (path("root"), path("path"), path("folder")) {
                crate::sandbox::remove_sandbox(&crate::sandbox::Sandbox { root, path, base: String::new(), folder }).await;
            }
        }
        turn.set_view(None);
    }
}

#[derive(Default)]
struct TurnFacts {
    attachments: Vec<Value>,
    message_attachments: usize,
    context_tokens: f64,
    boundary: i64,
    restart: bool,
    project: Option<String>,
    plan_mode: bool,
    writable: bool,
    folder: Option<PathBuf>,
    has_task: bool,
    scope: Value,
}

fn decided_done(ws: &Workspace, turn: &Turn, step: &crate::plan::Step) -> bool {
    turn.run(&ws.read(), |run| {
        run.extra
            .list("route")
            .iter()
            .rev()
            .find(|each| each.text("id") == Some(step.id.as_str()) && each.whole("started") == Some(step.started))
            .is_some_and(|found| matches!(found.text("status"), Some("done" | "skipped")))
    })
    .unwrap_or(false)
}

fn health_skipped(env: &Env) -> Option<Value> {
    let skipped = env.skipped.lock();
    (!skipped.is_empty()).then(|| Value::Array(skipped.iter().take(12).map(|(model, why)| json!({"model": model, "why": why})).collect()))
}

/// The model a speaker runs on: the sticky choice as a plain model choice.
fn real_model(pick: &Value) -> Option<Value> {
    pick.truthy("model").then(|| {
        let mut out = Map::new();
        out.put("model", pick.at("model").clone());
        for key in ["provider", "source", "reasoningEffort"] {
            if pick.truthy(key) {
                out.put(key, pick.at(key).clone());
            }
        }
        Value::Object(out)
    })
}
