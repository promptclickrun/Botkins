//! The router as the host has it: what it keeps while a turn is routed, the policy a turn runs under,
//! the settings (status, set, edit, release) and the rules for delegated work.
//!
//! Follows the `Router` class of router.mjs (`status`, `set`, `editModel`, `release`, `dropStale`,
//! `policyFor`, `resolve`) and the parts of workspace.mjs that call it (`chosenModel`, the delegated
//! branch of the session opening).

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{
    BoxFuture, Feature, Orchestration, Router as CoreRouter, Turn, Workspace,
    chat_model::{self, Inputs},
    rules,
};
use bk_models::pricing::{BillingFacts, billing_of};
use bk_state::{Chat, Run, State};
use bk_talk::model_switch::same_choice;
use bk_teamwork::subagents::WorkerSpec;
use parking_lot::Mutex;
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    fetch::HttpDecisionFetch,
    orchestration::{Delegation, check_dispatch, job_scope, resolve_delegation},
    pick::{Seams, decision_only, fallback_choice},
    pool::{
        ROUTER_LEVELS, entry_roles, infer_tier, is_router_choice, level_of, normalize_roles, policy_field, pool_key, router_field, router_ready, with_roles,
    },
    record::sticky_of,
    sandbox::{self, Sandbox},
};

/// Runs one bounded worker for the router: a child on a model of the router's pick. The host that
/// makes the teamwork hub puts it in once the hub exists.
pub trait Drafts: Send + Sync {
    fn run_worker(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: WorkerSpec) -> BoxFuture<Result<Value>>;
}

/// [`Drafts`] through the teamwork hub (`Hub::run_worker`).
pub struct HubDrafts(pub Arc<bk_teamwork::Hub>);

impl Drafts for HubDrafts {
    fn run_worker(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: WorkerSpec) -> BoxFuture<Result<Value>> {
        let (hub, ws, turn) = (self.0.clone(), ws.clone(), turn.clone());
        Box::pin(async move { hub.run_worker(&ws, &turn, spec).await })
    }
}

/// What a routed turn keeps with it and never saves: the plan of its legs, with the throwaway
/// worktree it drafts in (`record.plan` of the JavaScript record, which is not enumerable there).
#[derive(Clone, Debug, Default)]
pub struct LivePlan {
    /// "cascade" or "critique".
    pub pattern: String,
    pub level: String,
    pub efforts: Value,
    pub hard: bool,
    pub work_folder: Option<String>,
    pub writable: bool,
    pub family: String,
    /// The sticky parent the plan was made for.
    pub root: Value,
    pub started_at: i64,
    pub requests_from: usize,
    /// Critics' models (critique).
    pub critics: Vec<Value>,
    /// The tree of the folder before the root worked (diff base).
    pub base: Option<String>,
    /// The stronger model that repairs (cascade).
    pub repair: Option<Value>,
    pub sandbox: Option<Sandbox>,
    pub keep_sandbox: bool,
    pub done: bool,
}

/// The side map of live plans, by `run` or `run/bot`.
pub type Plans = Mutex<HashMap<String, Arc<Mutex<LivePlan>>>>;

/// The Botkins Router of a workspace.
pub struct RouterHost {
    pub(crate) me: Weak<RouterHost>,
    pub(crate) ws: Weak<Workspace>,
    pub(crate) drafts: OnceLock<Arc<dyn Drafts>>,
    pub(crate) plans: Plans,
    /// A dispatch's plan, for its pre-work and its settling (by plan id).
    pub(crate) dispatches: Mutex<HashMap<String, crate::dispatch::Dispatched>>,
    /// Edits to the settings go one at a time, each on the settings as the one before left them.
    pub(crate) edits: AsyncMutex<()>,
    pub(crate) fetch: Arc<HttpDecisionFetch>,
}

/// The seams without the health of models: switching the router off picks a model that did fail lately.
struct NoHealth<'a>(&'a dyn Seams);

impl Seams for NoHealth<'_> {
    fn provider(&self, id: &str) -> Option<Value> {
        self.0.provider(id)
    }
    fn default_provider(&self) -> Option<String> {
        self.0.default_provider()
    }
    fn is_enabled(&self, provider: &Value, settings: Option<&Value>) -> bool {
        self.0.is_enabled(provider, settings)
    }
    fn held(&self, provider: &str, model: &str) -> Option<Value> {
        self.0.held(provider, model)
    }
}

/// The model choice a chat names: its own, its routine's default, its bot's, else the default
/// (`chosenModel`). A proactive routine runs on the upkeep model.
pub fn chosen_model(state: &State, chat: &Chat) -> Value {
    chat_model::chosen(state, chat, &Inputs::now(state, chat)).0
}

/// The policy of a router choice: its level, and the job and depth it carries on.
fn choice_policy(choice: &Value, inherited: Option<&Value>, run: &str) -> Value {
    json!({
        "level": level_of(choice),
        "job": inherited.and_then(|policy| policy.get("job")).cloned().unwrap_or_else(|| run.into()),
        "depth": inherited.and_then(|policy| policy.get("depth")).cloned().unwrap_or(0.into()),
        "source": "choice",
    })
}

/// The router policy a turn runs under, or none (`policyFor`):
/// 1. A run pinned to an explicit dispatch model does not route its own turn.
/// 2. An explicit router choice on the chat, routine default, or bot wins over an inherited policy.
/// 3. An explicit real model on the chat itself wins over an inherited policy.
/// 4. An inherited job policy wins over the assignee bot's default model and the workspace default.
/// 5. Otherwise, if the workspace default itself is the router, a new depth-0 routed job starts.
pub fn policy_for(state: &State, chat: &Chat, run: &Run) -> Option<Value> {
    let settings = state.settings();
    if !router_ready(settings) {
        return None;
    }
    // During a turn, a model that was changed meanwhile waits for the next one.
    let from = Inputs::of_turn(state, chat);
    if run.extra.truthy("dispatchModel") && from.model.is_none() {
        return None;
    }
    let schedules = chat.schedules.as_deref().unwrap_or_default();
    let routine = settings.truthy("routineModel") && schedules.iter().any(|entry| entry.truthy("routine"));
    let bot_model = state.bot(&chat.bot_id).and_then(|bot| bot.model.clone()).map(Value::Object);
    let inherited = policy_field(run.extra.at("routerPolicy"));
    if let Some(model) = &from.model {
        return is_router_choice(model).then(|| choice_policy(model, inherited.as_ref(), &run.id));
    }
    let scoped = routine.then(|| settings.at("routineModel").clone()).filter(|model| !model.is_null()).or_else(|| from.bot_model.clone()).or(bot_model);
    if let Some(scoped) = scoped.filter(is_router_choice) {
        return Some(choice_policy(&scoped, inherited.as_ref(), &run.id));
    }
    if let Some(mut inherited) = inherited {
        inherited.put("source", "inherited");
        return Some(inherited);
    }
    let (chosen, _) = chat_model::chosen(state, chat, &from);
    is_router_choice(&chosen).then(|| json!({"level": level_of(&chosen), "job": run.id, "depth": 0, "source": "choice"}))
}

/// The policy of one speaker of a group's or a project's chat, or none. The same precedence as a one-bot
/// chat, with the speaker's own choices: the model picked for this message, else the coordinator's own, is
/// explicit (a real model is never routed); then the chat's router choice; then the bot's, which in a channel
/// is its Lead's; then an inherited job policy; then a workspace default that is the router (a bot with a real
/// model of its own keeps it).
pub fn speaker_policy(ws: &Workspace, state: &State, chat: &Chat, bot: &str, run: &Run) -> Option<Value> {
    if !router_ready(state.settings()) {
        return None;
    }
    let inherited = policy_field(run.extra.at("routerInherited"));
    let policy = |choice: &Value, source: &str| {
        json!({
            "level": level_of(choice),
            "job": inherited.as_ref().and_then(|policy| policy.get("job")).cloned().or_else(|| run.extra.at("routerPolicy").get("job").cloned()).unwrap_or_else(|| run.id.clone().into()),
            "depth": inherited.as_ref().and_then(|policy| policy.get("depth")).cloned().unwrap_or(0.into()),
            "source": source,
        })
    };
    let from = Inputs::of_turn(state, chat);
    let bot_model = chat_model::speaker_default(state, chat, bot, &from);
    let picked = (run.extra.at("agent").text("botId") == Some(bot)).then(|| run.extra.at("agent").at("model").clone()).filter(|model| model.is_object());
    if let Some(explicit) = picked {
        return is_router_choice(&explicit).then(|| policy(&explicit, "choice"));
    }
    if let Some(project) = rules::project_of(state, chat).filter(|_| chat.extra.yes("projectChat"))
        && let Some(explicit) = ws.projects().model_for(state, Some(project), bot, bot_model.as_ref())
    {
        if !is_router_choice(&explicit) {
            return None;
        }
        // A coordinator's thinking level is for the model that the router picks, never the router's own level.
        let own = project.at("coordinator").at("model");
        let base = if own.is_object() { own } else { bot_model.as_ref().unwrap_or(state.settings().at("model")) };
        return Some(policy(if is_router_choice(base) { base } else { &explicit }, "choice"));
    }
    if let Some(model) = &from.model {
        return is_router_choice(model).then(|| policy(model, "choice"));
    }
    if let Some(bot_model) = bot_model.as_ref().filter(|model| is_router_choice(model)) {
        return Some(policy(bot_model, "choice"));
    }
    if let Some(mut inherited) = inherited {
        inherited.put("source", "inherited");
        return Some(inherited);
    }
    if bot_model.is_some() {
        return None;
    }
    is_router_choice(&from.global).then(|| policy(&from.global, "choice"))
}

impl RouterHost {
    /// Makes the router for a workspace.
    pub fn new(ws: &Arc<Workspace>, fetch: Arc<HttpDecisionFetch>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            ws: Arc::downgrade(ws),
            drafts: OnceLock::new(),
            plans: Mutex::new(HashMap::new()),
            dispatches: Mutex::new(HashMap::new()),
            edits: AsyncMutex::new(()),
            fetch,
        })
    }

    /// Where workers run: set once, when the teamwork hub exists.
    pub fn put_drafts(&self, drafts: Arc<dyn Drafts>) {
        if self.drafts.set(drafts).is_err() {
            tracing::error!("the router's workers were put in twice");
        }
    }

    pub(crate) fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    pub(crate) fn seams(&self, ws: &Workspace) -> Arc<dyn Seams> {
        crate::orchestration::seams(ws)
    }

    /// The live plan of a turn (by run, or run and bot).
    pub(crate) fn plan_of(&self, key: &str) -> Option<Arc<Mutex<LivePlan>>> {
        self.plans.lock().get(key).cloned()
    }

    /// The real model a router choice stands for now, without asking (see `fallback_choice`).
    pub fn resolve_choice(&self, state: &State, choice: &Value, chat: Option<&Chat>, bot: Option<&str>) -> Option<Value> {
        if !is_router_choice(choice) {
            return Some(choice.clone());
        }
        let seams = self.workspace().map(|ws| self.seams(&ws));
        let sticky = chat.map(|chat| sticky_of(chat, bot));
        fallback_choice(
            state.settings().at("router"),
            level_of(choice),
            sticky.as_ref().filter(|sticky| sticky.is_object()),
            seams.as_deref(),
            Some(state.settings()),
        )
    }

    /// What Settings and the phone show: the setting, whether a decision model is set, and the catalog's
    /// eligible models with their inferred tiers.
    pub async fn status(&self, ws: &Arc<Workspace>) -> Result<Value> {
        let router = router_field(ws.read().settings().at("router"))?;
        let catalog = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
        let seams = self.seams(ws);
        let state = ws.read();
        let settings = state.settings();
        let pool = router.list("pool");
        let models: Vec<Value> = catalog
            .iter()
            .filter(|m| !decision_only(m))
            .map(|m| {
                let key = format!("{}/{}", js::string(m.at("provider")), js::string(m.at("id")));
                let entry = pool.iter().find(|entry| pool_key(entry) == key);
                let roles = entry.map_or_else(|| vec![infer_tier(m).to_owned()], entry_roles);
                let held = seams.held(m.text("provider").unwrap_or_default(), m.text("id").unwrap_or_default());
                let mut out = Map::new();
                out.put("provider", m.at("provider").clone());
                out.put("providerName", if m.truthy("providerName") { m.at("providerName").clone() } else { m.at("provider").clone() });
                out.put("model", m.at("id").clone());
                out.put("name", if m.truthy("name") { m.at("name").clone() } else { m.at("id").clone() });
                if m.truthy("source") {
                    out.put("source", m.at("source").clone());
                }
                out.put("available", m.at("available") != &Value::Bool(false));
                out.put("inPool", entry.is_some());
                out.put("tier", roles.first().cloned().unwrap_or_default());
                out.put("roles", roles);
                out.put("suggestedTier", infer_tier(m));
                out.put("billing", billing_of(BillingFacts { provider: m.text("provider"), ..BillingFacts::default() }).as_str());
                if let Some(held) = held {
                    out.put("held", json!({"kind": held.at("kind"), "until": held.at("until")}));
                }
                Value::Object(out)
            })
            .collect();
        let mut out = router.as_object().cloned().unwrap_or_default();
        out.put("decisionModel", if settings.truthy("decisionModel") { settings.at("decisionModel").clone() } else { Value::Null });
        out.put("ready", router_ready(settings));
        out.put("levels", ROUTER_LEVELS.to_vec());
        out.put("models", models);
        out.put("atomicEdits", true);
        Ok(Value::Object(out))
    }

    /// Changes the router setting. A patch of `{ enabled?, pool?, preferPlan? }`, or `{ edit }` alone.
    /// Serialized and rebased on the latest settings after awaiting the model catalog, so an older pool
    /// edit can never overwrite a newer Off/On toggle. Turning the router off moves every place that
    /// chose it to its sticky or first pool model.
    pub async fn set(&self, ws: &Arc<Workspace>, patch: &Value) -> Result<Value> {
        let Some(fields) = patch.as_object() else { return Err(Error::new("Botkins Router settings are an object.")) };
        if fields.contains_key("edit") && fields.len() != 1 {
            return Err(Error::new("A Router model edit goes alone."));
        }
        let _turn = self.edits.lock().await;
        if fields.contains_key("edit") {
            self.edit_model(ws, patch.at("edit")).await?;
            return self.status(ws).await;
        }
        // Validate requested pool models up front (the catalog is read before anything is committed).
        let mut validated = None;
        if let Some(pool) = fields.get("pool") {
            let mut base = router_field(ws.read().settings().at("router"))?.as_object().cloned().unwrap_or_default();
            base.put("pool", pool.clone());
            let candidate = router_field(&Value::Object(base))?;
            let catalog = ws.engine().models(ws, Map::new()).await?;
            for entry in candidate.list("pool") {
                let offered = catalog.iter().find(|m| m.at("id") == entry.at("model") && m.at("provider") == entry.at("provider"));
                let Some(offered) = offered else {
                    return Err(Error::new(format!(
                        "{}/{} isn't offered by a switched-on provider.",
                        js::string(entry.at("provider")),
                        js::string(entry.at("model"))
                    )));
                };
                if decision_only(offered) {
                    return Err(Error::new(format!("{} is a decision model: it can't answer a chat.", js::string(offered.at("name")))));
                }
            }
            validated = Some(candidate.at("pool").clone());
        }
        let seams = self.seams(ws);
        {
            let mut state = ws.write();
            // The latest settings after any await, so only the patched fields change.
            let latest = router_field(state.settings().at("router"))?;
            let mut merged = latest.as_object().cloned().unwrap_or_default();
            for key in ["enabled", "preferPlan"] {
                if let Some(value) = fields.get(key) {
                    merged.put(key, value.clone());
                }
            }
            if let Some(pool) = validated {
                merged.put("pool", pool);
            }
            let next = router_field(&Value::Object(merged))?;
            if next.yes("enabled") && next.list("pool").is_empty() {
                return Err(Error::new("Choose at least one model for the Botkins Router pool first."));
            }
            // Off: every scope that chose the router gets a real model, from the pool as it was.
            if !next.yes("enabled") {
                release(&mut state, &latest, &*seams);
            }
            let enabled = next.yes("enabled");
            state.settings_mut().put("router", next);
            if enabled {
                drop_stale(&mut state);
            }
        }
        self.status(ws).await
    }

    /// One pool model's roles, changed on the latest settings (`atomicEdits` in the status):
    /// `{ provider, model, source?, roles, expect: { roles, enabled, turnsOff? } }`. Empty `roles` takes the
    /// model out. Every other pool entry stays as it is now, so a model another device added meanwhile is
    /// kept. `expect` is what the person saw when they chose: when it changed since, nothing changes and
    /// it fails with CONFLICT, so the device loads the pool again.
    async fn edit_model(&self, ws: &Arc<Workspace>, edit: &Value) -> Result<()> {
        if !edit.is_object() {
            return Err(Error::new("Choose a Router model to change."));
        }
        let provider = edit.text("provider").map(js::trim).unwrap_or_default().to_owned();
        let model = edit.text("model").map(js::trim).unwrap_or_default().to_owned();
        if provider.is_empty() || model.is_empty() {
            return Err(Error::new("Choose a Router model to change."));
        }
        let expect = edit.at("expect");
        if !edit.at("roles").is_array() || !expect.at("roles").is_array() || !expect.at("enabled").is_boolean() {
            return Err(Error::new("Say the model's roles and what was shown."));
        }
        let roles = if edit.list("roles").is_empty() { Vec::new() } else { normalize_roles(&json!({"roles": edit.at("roles")}))?.unwrap_or_default() };
        let key = format!("{provider}/{model}");
        let latest = router_field(ws.read().settings().at("router"))?;
        let now = latest.list("pool").iter().find(|entry| pool_key(entry) == key);
        let mut expected: Vec<String> = Vec::new();
        for role in expect.list("roles") {
            let role = js::string(role);
            if !expected.contains(&role) {
                expected.push(role);
            }
        }
        if now.map(entry_roles).unwrap_or_default() != expected || latest.yes("enabled") != expect.yes("enabled") {
            return Err(Error::coded("CONFLICT", "The Router pool changed on another device. It has been loaded again: check it and try once more."));
        }
        if !roles.is_empty() && now.is_none() {
            let catalog = ws.engine().models(ws, Map::new()).await?;
            let Some(offered) = catalog.iter().find(|m| m.text("id") == Some(&model) && m.text("provider") == Some(&provider)) else {
                return Err(Error::new(format!("{key} isn't offered by a switched-on provider.")));
            };
            if decision_only(offered) {
                return Err(Error::new(format!("{} is a decision model: it can't answer a chat.", js::string(offered.at("name")))));
            }
        }
        let seams = self.seams(ws);
        let mut state = ws.write();
        // The catalog read awaited: edit the pool as it is now, never as it was before.
        let fresh = router_field(state.settings().at("router"))?;
        let pool = fresh.list("pool");
        if roles.is_empty()
            && fresh.yes("enabled")
            && pool.len() == 1
            && pool.iter().any(|entry| pool_key(entry) == key)
            && expect.at("turnsOff") != &Value::Bool(true)
        {
            return Err(Error::coded(
                "CONFLICT",
                "This is now the last model in the Router pool, so removing it turns Botkins Router off. It has been loaded again: confirm once more.",
            ));
        }
        let next_pool: Vec<Value> = if roles.is_empty() {
            pool.iter().filter(|entry| pool_key(entry) != key).cloned().collect()
        } else if pool.iter().any(|entry| pool_key(entry) == key) {
            pool.iter().map(|entry| if pool_key(entry) == key { with_roles(entry, &roles) } else { entry.clone() }).collect()
        } else {
            let mut entry = Map::new();
            entry.put("provider", provider.as_str());
            entry.put("model", model.as_str());
            if let Some(source) = edit.filled("source") {
                entry.put("source", source);
            }
            let mut added = pool.to_vec();
            added.push(with_roles(&Value::Object(entry), &roles));
            added
        };
        let mut merged = fresh.as_object().cloned().unwrap_or_default();
        let enabled = fresh.yes("enabled") && !next_pool.is_empty();
        merged.put("pool", next_pool);
        merged.put("enabled", enabled);
        let next = router_field(&Value::Object(merged))?;
        if !next.yes("enabled") && fresh.yes("enabled") {
            release(&mut state, &fresh, &*seams);
        }
        let enabled = next.yes("enabled");
        state.settings_mut().put("router", next);
        if enabled {
            drop_stale(&mut state);
        }
        Ok(())
    }
}

/// Every scope that chose the router gets a real model again (the router was switched off).
fn release(state: &mut State, router: &Value, seams: &dyn Seams) {
    let health = NoHealth(seams);
    // The state is held: what is switched on comes from its settings as they are before any choice is replaced.
    let held = state.settings().clone();
    let real = |choice: &Value, sticky: Option<&Value>| {
        fallback_choice(router, level_of(choice), sticky.filter(|sticky| sticky.is_object()), Some(&health), Some(&held))
    };
    for key in ["model", "routineModel", "subagentModel"] {
        let current = state.settings().at(key).clone();
        if !is_router_choice(&current) {
            continue;
        }
        match real(&current, None) {
            Some(found) => state.settings_mut().put(key, found),
            None if key == "model" => {
                // No pool model to fall back on: the starting default, picked again from the switched-on providers.
                state.settings_mut().put("model", json!({"model": "auto"}));
                state.settings_mut().put("modelUnset", true);
            }
            None => state.settings_mut().drop_field(key),
        }
    }
    // Anything that should never have held it (a backup, compaction or Plan model) is cleared too.
    for key in ["backupModel", "compactionModel"] {
        if is_router_choice(state.settings().at(key)) {
            state.settings_mut().drop_field(key);
        }
    }
    for bot in state.bots_mut() {
        if bot.extra.get("backupModel").is_some_and(is_router_choice) {
            bot.extra.drop_field("backupModel");
        }
        let held = bot.model.clone().map(Value::Object);
        if let Some(model) = held.filter(is_router_choice) {
            bot.model = real(&model, None).and_then(|found| found.as_object().cloned());
        }
    }
    state.change_chats(
        |_| true,
        |chat| {
            let sticky = chat.extra.at("router").clone();
            if let Some(model) = chat.model.clone().map(Value::Object).filter(is_router_choice) {
                chat.model = real(&model, Some(&sticky)).and_then(|found| found.as_object().cloned());
            }
            if chat.extra.text("planModel") == Some(crate::pool::ROUTER_MODEL) {
                chat.extra.drop_field("planModel");
            }
            let holders: Vec<Option<String>> =
                std::iter::once(None).chain(chat.extra.at("members").as_object().into_iter().flat_map(|members| members.keys().cloned().map(Some))).collect();
            for bot in holders {
                let fields: &mut Map = match &bot {
                    None => &mut chat.extra,
                    Some(bot) => match chat.extra.get_mut("members").and_then(|members| members.get_mut(bot)).and_then(Value::as_object_mut) {
                        Some(member) => member,
                        None => continue,
                    },
                };
                let model = fields.get("botModel").cloned().filter(is_router_choice);
                if let Some(model) = model {
                    let sticky = fields.get("router").cloned();
                    match real(&model, sticky.as_ref()) {
                        Some(fallback) => fields.put("botModel", fallback),
                        None => fields.drop_field("botModel"),
                    }
                }
                fields.drop_field("router");
            }
        },
    );
}

/// Sticky bindings to a model taken out of the pool are dropped: the next turn picks again.
fn drop_stale(state: &mut State) {
    let keys: Vec<String> = state.settings().at("router").list("pool").iter().map(pool_key).collect();
    state.change_chats(
        |_| true,
        |chat| {
            let stale = |sticky: &Value| sticky.at("choice").truthy("model") && !keys.contains(&pool_key(sticky.at("choice")));
            if stale(chat.extra.at("router")) {
                chat.extra.drop_field("router");
            }
            // Each speaker of a group or project chat keeps its own sticky model.
            if let Some(members) = chat.extra.get_mut("members").and_then(Value::as_object_mut) {
                for member in members.values_mut() {
                    if stale(member.at("router")) {
                        member.fields().drop_field("router");
                    }
                }
            }
        },
    );
}

/// The decision models of the providers that are switched on, as the picker shows them.
pub async fn decision_models(ws: &Arc<Workspace>) -> Result<Value> {
    let catalog = ws.engine().models(ws, Map::new()).await?;
    let mut rows = Vec::new();
    for m in catalog.iter().filter(|m| decision_only(m)) {
        let mut out = Map::new();
        out.put("provider", m.at("provider").clone());
        out.put("model", m.at("id").clone());
        out.put("name", if m.truthy("name") { m.at("name").clone() } else { m.at("id").clone() });
        out.put("providerName", if m.truthy("providerName") { m.at("providerName").clone() } else { m.at("provider").clone() });
        if m.truthy("price") {
            out.put("price", m.at("price").clone());
        }
        rows.push(Value::Object(out));
    }
    Ok(Value::Array(rows))
}

impl Feature for RouterHost {
    fn migrate(&self, state: &mut State) {
        // The plan of a turn lives in memory only: one saved by an older version, or before a crash, would
        // hold a reply back that nobody is going to judge.
        state.change_runs(
            |run| run.extra.has("router") || run.extra.has("routers"),
            |run| {
                if let Some(record) = run.extra.get_mut("router").and_then(Value::as_object_mut) {
                    record.drop_field("plan");
                }
                if let Some(records) = run.extra.get_mut("routers").and_then(Value::as_array_mut) {
                    for record in records.iter_mut().filter_map(Value::as_object_mut) {
                        record.drop_field("plan");
                    }
                }
            },
        );
    }

    fn start(&self, ws: &Arc<Workspace>) {
        // Worktrees of turns a crash cut off, which no turn will take away.
        let dir = ws.dir().to_path_buf();
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        handle.spawn(async move { sandbox::sweep_router_sandboxes(&dir, 60 * 60 * 1000).await });
    }
}

/// What the rules for delegated work decide for the turn that is about to open a session.
impl Orchestration for RouterHost {
    fn decide(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, choice: &Value) -> BoxFuture<Result<Option<Value>>> {
        let (host, ws, turn, choice) = (self.me(), ws.clone(), turn.clone(), choice.clone());
        Box::pin(async move {
            let request = {
                let state = ws.read();
                let rules = !crate::orchestration::active_rules(&state).is_empty();
                let Some(run) = turn.run(&state, Run::clone) else { return Ok(None) };
                let (helper, host_dispatch, chat_model) =
                    turn.see(&state, |chat| (chat.extra.truthy("helper"), chat.extra.truthy("hostDispatch"), chat.model.clone().map(Value::Object)));
                let delegated = !helper && !run.extra.truthy("reaction") && (run.task_id.is_some() || run.extra.truthy("taskReviewId") || host_dispatch);
                if !delegated || !rules {
                    return Ok(None);
                }
                let scope = if host_dispatch { json!({"role": "teammate", "botId": turn.bot_id}) } else { job_scope(&state, &run, &turn.bot_id) };
                let same = |pin: &Value| {
                    !pin.is_null()
                        && same_choice(pin, &choice)
                        && pin.at("source") == choice.at("source")
                        && pin.at("reasoningEffort") == choice.at("reasoningEffort")
                };
                let human = !host_dispatch && !run.extra.truthy("taskReviewId") && (chat_model.as_ref().is_some_and(&same) || same(scope.at("ownerPin")));
                let requested = same(run.extra.at("dispatchModel")).then(|| run.extra.at("dispatchModel").text("reasoningEffort").map(str::to_owned)).flatten();
                let attachments = turn.state().more.at("attachments").clone();
                (run, scope, human, requested, host_dispatch && chat_model.is_some(), attachments)
            };
            let (run, scope, human, requested, host_retry, attachments) = request;
            let resolved = resolve_delegation(
                &ws,
                Delegation {
                    role: scope.text("role").map(str::to_owned),
                    work_type: scope.text("workType").map(str::to_owned),
                    bot_id: scope.text("botId").map(str::to_owned),
                    selection: choice.clone(),
                    human,
                    requested_effort: requested,
                    attachments,
                    retry: host_retry,
                    source: Some(if run.extra.truthy("router") { "router" } else { "default" }.into()),
                    ..Delegation::default()
                },
            )
            .await?;
            let mut out = Map::new();
            out.put("selection", resolved.selection.clone());
            let Some(trace) = resolved.trace else { return Ok(Some(Value::Object(out))) };
            // The run's router plan was made for one root: it can't follow a rule that moved it.
            {
                let state = ws.read();
                let key = turn.run_id.clone();
                let plan = host.plan_of(&key);
                if state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("router"))
                    && let Some(plan) = plan
                    && !same_choice(&plan.lock().root, &resolved.selection)
                {
                    return Err(Error::new("The task model changed while planning its reviewers. Retry this task."));
                }
            }
            if let Some(run) = ws.write().run_mut(&turn.run_id)
                && run.extra.truthy("router")
            {
                let parent = {
                    let mut parent = resolved.selection.as_object().cloned().unwrap_or_default();
                    parent.put("role", "parent");
                    Value::Object(parent)
                };
                let chose = json!({"chose": resolved.selection.at("model"), "choseEffort": resolved.selection.at("reasoningEffort")});
                crate::record::with_record(run, None, |record| {
                    record.put("parent", parent);
                    record.put("orchestration", trace.clone());
                });
                crate::plan::change_last_decision(run, &chose);
            }
            out.put("trace", trace);
            Ok(Some(Value::Object(out)))
        })
    }

    fn check(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, choice: &Value, needs: &Value) -> BoxFuture<Result<()>> {
        let (ws, turn, choice, needs) = (ws.clone(), turn.clone(), choice.clone(), needs.clone());
        Box::pin(async move {
            let (delegated, rules) = {
                let state = ws.read();
                let run = turn.run(&state, Run::clone);
                turn.see(&state, |chat| {
                    let helper = chat.extra.truthy("helper");
                    let delegated = !helper
                        && !run.as_ref().is_some_and(|run| run.extra.truthy("reaction"))
                        && (run.as_ref().is_some_and(|run| run.task_id.is_some() || run.extra.truthy("taskReviewId")) || chat.extra.truthy("hostDispatch"));
                    let rules = if helper { chat.extra.at("delegationRules").clone() } else { state.settings().at("orchestrationRules").clone() };
                    (delegated || (helper && chat.extra.has("delegationRules")), rules)
                })
            };
            if !delegated {
                return Ok(());
            }
            let needs = bk_models::failover::Needs::from_json(&needs);
            check_dispatch(&ws, &rules, &choice, &needs).await?;
            if turn.state().stopped || ws.is_closing() {
                return Err(Error::new("The request stopped."));
            }
            Ok(())
        })
    }
}

impl CoreRouter for RouterHost {
    fn is_ready(&self, state: &State) -> bool {
        router_ready(state.settings())
    }

    fn resolve(&self, state: &State, choice: &Value, chat: Option<&Chat>) -> Option<Value> {
        self.resolve_choice(state, choice, chat, None)
    }

    fn prepare(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> BoxFuture<Result<()>> {
        let (host, ws, turn, prompt) = (self.me(), ws.clone(), turn.clone(), prompt.to_owned());
        Box::pin(async move { host.prepare_turn(&ws, &turn, &prompt).await })
    }

    fn after(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, text: String, ask: bk_core::AskSession) -> BoxFuture<Result<String>> {
        let (host, ws, turn) = (self.me(), ws.clone(), turn.clone());
        Box::pin(async move { host.after_turn(&ws, &turn, text, ask).await })
    }

    fn end(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> BoxFuture<()> {
        let (host, ws, turn) = (self.me(), ws.clone(), turn.clone());
        Box::pin(async move { host.end_turn(&ws, &turn).await })
    }

    fn prepare_speaker(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, speaker: bk_core::Speaker) -> BoxFuture<Result<Option<bk_core::RoutedSpeaker>>> {
        let (host, ws, turn) = (self.me(), ws.clone(), turn.clone());
        Box::pin(async move { host.prepare_speaking(&ws, &turn, speaker).await })
    }

    fn settle_speaker(&self, state: &mut State, chat: &str, run: &str, bot: &str) {
        self.settle_speaking(state, chat, run, bot);
    }
}
