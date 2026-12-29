//! Which tools a turn has and how the model is told of them: each candidate is checked against the
//! policy, sorted into "always" and "deferred", and the deferred ones are found through the bridge.
//!
//! Follows `policyFor`, `sessionTools`, the enforcing wrapper of `#sessionToolCandidates`,
//! `deferredFamiliesForBot` and `prepareTurnTools` of desktop/desktop/workspace.mjs, in the two modes
//! Botkins' harness uses: "all" and "bridge".

use std::{collections::HashSet, sync::Arc, time::Instant};

use bk_base::{Error, Json, Result, Value, json::json, now_ms};
use bk_core::{Answer, Automation, BoxFuture, Defer, Loading, Policy, PreparedTools, ServersReady, Tool, Turn, Use, Workspace};
use bk_state::State;

use crate::{
    bridge::bridge_tools,
    decide::{Ask, Listing, Lookup, Scene, Task, evaluate, policy_for},
    families::{Catalog, family_for_tool, resolve_bot_tool_setting},
    scope::is_tool_verified_read_only,
    search::{BRIDGE_TOOL_NAMES, deferred_prompt_line, recent_tools_for_run, resolve_deferral_mode, tool_loading_for},
    summary::locale_compare,
    tools::{Reads, Tools},
    view::view,
};

/// The harness's own tools that change nothing on the computer or elsewhere.
const HARNESS_READS: [&str; 7] = ["read", "glob", "grep", "list", "webfetch", "websearch", "skill"];

/// The harness Botkins runs its own turns on.
const HARNESS: &str = "botkins";

/// Name these less frequent built-ins in the prompt and load their full
/// schemas on demand. The native coding tools, memory read/search/save,
/// questions, reactions and delegation stay directly callable.
const ON_DEMAND_DEFAULTS: &[&str] = &[
    "how_to_botkins",
    "memory_explain",
    "memory_forget",
    "note_add",
    "note_list",
    "note_resolve",
    "people_read",
    "proactive_rule",
    "proactive_trace",
    "render_card",
    "render_ui",
    "session_search",
    "side_pane_show",
    "task_create",
    "task_list",
    "wiki_read",
    "wiki_search",
];

/// A separate project-only experiment. The bridge advertises all four
/// names and still supplies the complete definitions. Keep asking the
/// person, showing a plan and reading memory on the direct path.
const PROJECT_DEFAULTS: &[&str] = &["emote", "memory_save", "react", "subagent_run"];

fn project_defaults(turn: &Turn, state: &State, task: &Task) -> bool {
    if !bk_base::experiments::enabled("project-tools")
        || state.settings().yes("codeMode")
        || task.child_id.is_some()
        || task.subagent
        || task.recovering
        || task.read_only_worker
        || task.unattended
        || turn.own_run.is_some()
    {
        return false;
    }
    let Some(run) = state.run(&turn.run_id) else { return false };
    let held = turn.state();
    let route = held.more.at("route");
    route.yes("hosted")
        && route.yes("coding")
        && run.task_id.is_none()
        && run.panel_id.is_none()
        && !["scheduleId", "planTurn", "goalRevision", "proactive", "upkeep", "reaction", "inbox", "agent", "childOf"].iter().any(|key| run.extra.truthy(key))
}

fn compact_defaults(turn: &Turn, state: &State, task: &Task) -> bool {
    if task.plugin_tools.is_some() || tool_loading_for(state.settings(), HARNESS) != "deferred" {
        return false;
    }
    // A ChatGPT plan and a separately signed-in Codex can both use this
    // bridge. The workspace picks the tool list before sign-in is resolved.
    let held = turn.state();
    let route = held.more.at("route");
    route.text("runner") == Some(HARNESS) && ["provider", "source"].iter().any(|key| route.at("choice").text(key).is_some_and(|value| !value.trim().is_empty()))
}

/// Ordinary chat turns pin nothing. For scheduled and task turns keep only the latest matching
/// references, preserving order on equal timestamps. Steps are paged in only for those runs.
fn recent_candidates(state: &State, chat: &str, current: &Value) -> Vec<Value> {
    use crate::search::RECENT_RUN_LOOKBACK;
    let scheduled = !current.at("scheduleId").is_null();
    if !scheduled && !current.truthy("taskId") {
        return Vec::new();
    }
    let mut kept: Vec<&bk_state::Run> = Vec::with_capacity(RECENT_RUN_LOOKBACK);
    for run in state.runs().iter() {
        if current.text("id") == Some(&run.id) || run.status == "Working" {
            continue;
        }
        if scheduled {
            if run.chat_id != chat || run.extra.at("scheduleId") != current.at("scheduleId") {
                continue;
            }
        } else if run.task_id.as_deref().is_none_or(str::is_empty)
            || (run.task_id.as_deref() != current.text("taskId") && !(current.truthy("botId") && run.bot_id.as_deref() == current.text("botId")))
        {
            continue;
        }
        let at = kept.partition_point(|other| other.time >= run.time);
        if at < RECENT_RUN_LOOKBACK {
            if kept.len() == RECENT_RUN_LOOKBACK {
                kept.pop();
            }
            kept.insert(at, run);
        }
    }
    kept.into_iter()
        .map(|run| {
            bk_base::json!({
                "id": run.id, "chatId": run.chat_id, "taskId": run.task_id, "botId": run.bot_id,
                "scheduleId": run.extra.at("scheduleId"), "time": run.time, "usedTools": run.extra.at("usedTools")
            })
        })
        .collect()
}

/// Runs `with` over the turn's chat and run as a decision sees them.
pub fn with_scene<T>(ws: &Workspace, state: &State, turn: &Arc<Turn>, task: &Task, with: impl FnOnce(&Scene) -> T) -> T {
    let own = turn.own_run.as_ref().map(|run| run.lock().clone());
    let run = state.run(&turn.run_id).or(own.as_ref());
    turn.see(state, |chat| with(&Scene::new(ws, state, chat, run, task)))
}

/// "always", "deferred", "off" or "denied" for one tool in a turn (`policyFor`). `tool` is the JSON
/// view of the tool when the caller has it.
#[allow(clippy::too_many_arguments)]
pub fn decide(
    tools: &Tools,
    ws: &Arc<Workspace>,
    state: &State,
    turn: &Arc<Turn>,
    bot: &str,
    tool_name: &str,
    tool: Option<&Value>,
    family: Option<&str>,
    listing: Option<&Listing>,
) -> &'static str {
    let task = Task::of(turn);
    with_scene(ws, state, turn, &task, |scene| {
        policy_for(scene, &Reads { data: tools.data(), state }, bot, tool_name, tool, family, listing, &|name| Some(tools.tool_family_for(name, None)))
    })
}

/// A tool whose handler first counts the use, then checks the policy as it is now and refuses a call
/// the turn may no longer make, then does the work.
fn guarded(tools: &Arc<Tools>, bot: &str, tool: Tool, shown: Value) -> Tool {
    let name = tool.name.clone();
    // What the computer drivers do is counted, once the call is allowed.
    let computer = tool.family == Some("computerUse") || name == "node_computer_task";
    let (counting, checking) = (tools.clone(), tools.clone());
    let bot = bot.to_owned();
    let metadata = bk_base::experiments::enabled("operations").then(|| shown.clone());
    let guarded = tool
        .wrap({
            let (name, bot) = (name.clone(), bot.clone());
            move |used: Use, inner| {
                let (tools, name, shown, bot) = (checking.clone(), name.clone(), shown.clone(), bot.clone());
                Box::pin(async move {
                    let ws = used.ws.clone();
                    let blocked = {
                        let state = ws.read();
                        if state.run(&used.turn.run_id).is_some_and(|run| run.extra.truthy("inbox")) {
                            ws.inbox().validate(&state, &used.turn)?;
                        }
                        let task = Task::of(&used.turn);
                        let decision = with_scene(&ws, &state, &used.turn, &task, |scene| {
                            evaluate(
                                scene,
                                &Reads { data: tools.data(), state: &state },
                                &Ask { bot: &bot, tool_name: &name, tool: Some(&shown), catalog: None, allow_multi_execute_outer: true, listing: None },
                            )
                        });
                        (!decision.allowed).then(|| {
                            decision.reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| format!("Tool \"{name}\" is not allowed in this turn."))
                        })
                    };
                    if let Some(reason) = blocked {
                        return Err(Error::coded("DENIED", reason));
                    }
                    match ws.services.get::<dyn Automation>().filter(|_| computer) {
                        Some(counted) => {
                            let (args, who) = (used.args.clone(), json!({"botId": used.turn.speaking(), "chatId": used.turn.chat_id}));
                            count_computer(&*counted, &name, &args, &who, inner(used)).await
                        }
                        None => inner(used).await,
                    }
                })
            }
        })
        .wrap({
            let (name, bot) = (name, bot);
            move |used: Use, inner| {
                // Usage accounting must never fail a tool call.
                counting.record_tool_usage(&bot, &name, now_ms());
                inner(used)
            }
        });
    match metadata {
        Some(shown) => crate::operations::observe(guarded, &shown),
        None => guarded,
    }
}

/// Runs a computer driver's tool and counts what came of it. The driver answers with JSON as text: the outcome is read
/// from that, and the answer goes on as it was.
async fn count_computer(counted: &dyn Automation, name: &str, args: &Value, who: &Value, call: BoxFuture<Result<Answer>>) -> Result<Answer> {
    let began = Instant::now();
    let reply = call.await;
    let ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
    let outcome = reply.as_ref().ok().map(|reply| match reply {
        Answer::Text(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        Answer::Json(value) | Answer::Whole(value) => value.clone(),
    });
    counted.called("computer", name, args, outcome.as_ref(), ms, who);
    reply
}

/// The families of what a bot is told it can find on demand: stable for the prompt, so it changes
/// only when the bot's policy does.
fn deferred_families(tools: &Tools, ws: &Arc<Workspace>, state: &State, turn: &Arc<Turn>, bot: &str, deferred: &[Tool], listing: &Listing) -> Vec<String> {
    if deferred.is_empty() {
        return Vec::new();
    }
    let mut families: Vec<String> = Vec::new();
    let (helper, panel) = turn.see(state, |chat| (chat.extra.truthy("helper"), chat.panel_id.as_deref().is_some_and(|id| !id.is_empty())));
    let catalog = tools.memo_entries();
    if !helper && !panel && !catalog.is_empty() {
        for entry in &catalog {
            let Some(name) = entry.text("name").filter(|name| !name.is_empty() && !BRIDGE_TOOL_NAMES.contains(name)) else { continue };
            let family = tools.tool_family_for(name, entry.text("family"));
            if family == "payments" && decide(tools, ws, state, turn, bot, name, None, Some(&family), Some(listing)) == "denied" {
                continue;
            }
            if resolve_bot_tool_setting(&listing.bot, name, &family, Some(&listing.host)).setting == "deferred"
                && !family.is_empty()
                && !families.contains(&family)
            {
                families.push(family);
            }
        }
    }
    for tool in deferred {
        let explicit = tool.about.get("family").map_or(tool.family, Value::as_str);
        let family = tools.tool_family_for(&tool.name, explicit);
        if !family.is_empty() && !families.contains(&family) {
            families.push(family);
        }
    }
    families.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    families
}

/// The policy of the workspace's tools, as the engine asks it.
pub struct ToolPolicy {
    tools: Arc<Tools>,
}

impl ToolPolicy {
    pub fn new(tools: Arc<Tools>) -> Self {
        Self { tools }
    }
}

impl Policy for ToolPolicy {
    fn independent_read(&self, tool: &Tool) -> bool {
        // A hint from an external tool, without a trusted effect
        // declaration, is insufficient. Modal and staged calls stay ordered.
        tool.read_only == Some(true) && crate::bridge::independent_read(tool)
    }

    fn authority_for(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>) -> Value {
        let task = Task::of(turn);
        let listing =
            with_scene(ws, state, turn, &task, |scene| crate::decide::listing_policies(scene, &Reads { data: self.tools.data(), state }, &turn.bot_id));
        let scopes = listing.scopes.into_iter().map(|s| (s.source, s.scope_id, s.map)).collect::<Vec<_>>();
        let mut value = json!([listing.bot, listing.host, scopes, task.plugin_tools, task.read_only_worker, task.unattended, state.settings().at("macTools")]);
        value.sort_all_objects();
        value
    }

    fn prepare(
        &self,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        bot: &str,
        candidates: Vec<Tool>,
        servers: &ServersReady,
        loading: Option<&Loading>,
    ) -> PreparedTools {
        // On a new computer the catalog was made before there was a bot to ask the features with.
        self.tools.ensure_probed(ws);
        let state = ws.snapshot();
        let task = Task::of(turn);
        let compact = compact_defaults(turn, &state, &task);
        let project = if compact && project_defaults(turn, &state, &task) { PROJECT_DEFAULTS } else { &[] };
        let on_demand = |name: &str| ON_DEMAND_DEFAULTS.contains(&name) || project.contains(&name);
        let direct: HashSet<&str> = servers.tools.iter().map(|tool| tool.name.as_str()).collect();
        let mut all = Vec::new();
        let (mut always, mut deferred) = (Vec::new(), Vec::new());
        // Listing is one snapshot. Build the chat and run cards once, even for a large catalog.
        // guarded() and the bridge still check the live policy at invocation.
        let listing = with_scene(ws, &state, turn, &task, |scene| {
            let reads = Reads { data: self.tools.data(), state: &state };
            let listing = crate::decide::listing_policies(scene, &reads, bot);
            let sources = scene.run_card.at("recovery").truthy("proactiveCheck").then(|| ws.services.get::<dyn crate::services::SourceTools>()).flatten();
            let chat_id = &scene.chat.id;
            let runs = recent_candidates(&state, chat_id, &scene.run_card);
            let steps =
                |id: &str| -> Vec<String> { state.run(id).map(|run| run.steps.iter().filter_map(|step| step.name.clone()).collect()).unwrap_or_default() };
            let pinned = recent_tools_for_run(&runs, Some(chat_id), &scene.run_card, None, &steps);
            let family_for = |name: &str| Some(self.tools.tool_family_for(name, None));
            for candidate in candidates {
                let name = &candidate.name;
                let shown = view(&candidate);
                let decision = policy_for(scene, &reads, bot, name, Some(&shown), shown.text("family"), Some(&listing), &family_for);
                if decision != "always" && decision != "deferred" {
                    continue;
                }
                let server = direct.contains(name.as_str());
                // A session that already began sends each tool as it first did.
                let kept = loading.and_then(|loading| loading.kept.get(name)).and_then(Value::as_str);
                let send_now = match kept {
                    Some("always") => true,
                    Some("deferred") => false,
                    _ if pinned.contains(name) => true,
                    _ if decision == "deferred" => false,
                    _ if compact && !server && on_demand(name) => {
                        let family = family_for_tool(Some(name), Some(&shown), None);
                        resolve_bot_tool_setting(&listing.bot, name, &family, Some(&listing.host)).source != "default"
                    }
                    _ => true,
                };
                let tool = if let Some(sources) = &sources {
                    let tool = if server { candidate } else { guarded(&self.tools, bot, candidate, shown.clone()) };
                    let Some(tool) = sources.wrap(&state, turn, tool, &shown) else { continue };
                    tool
                } else if server {
                    candidate
                } else {
                    guarded(&self.tools, bot, candidate, shown)
                };
                all.push(tool.clone());
                if send_now {
                    always.push(tool);
                } else {
                    deferred.push(tool);
                }
            }
            listing
        });
        // A profile's explicit list is already narrow: it goes out directly.
        let mode = if task.plugin_tools.is_some() {
            "all"
        } else {
            resolve_deferral_mode(HARNESS, state.settings(), loading.is_some_and(|loading| loading.keeps_deferring) || !deferred.is_empty())
        };
        let direct_all = |tools: &[Tool]| -> Vec<Tool> {
            tools
                .iter()
                .map(|tool| {
                    let mut tool = tool.clone();
                    tool.defer = Defer::Never;
                    tool
                })
                .collect()
        };
        if mode == "all" {
            let exposed = direct_all(&always).into_iter().chain(direct_all(&deferred)).collect();
            return PreparedTools { mode: "all", always, deferred, exposed, deferred_line: String::new() };
        }

        if compact {
            // Tool sources may enumerate the same cards in different orders.
            // The bridge always follows the stable direct prefix.
            always.sort_by(|a, b| a.name.cmp(&b.name));
        }
        let mut names: Vec<String> = servers.deferred.clone();
        names.extend(deferred.iter().filter_map(|tool| tool.about.text("mcpServer").filter(|name| !name.is_empty()).map(str::to_owned)));
        let mut unique: Vec<String> = Vec::new();
        for name in names {
            if !unique.contains(&name) {
                unique.push(name);
            }
        }
        unique.sort_by(|a, b| locale_compare(a, b));
        let families = deferred_families(&self.tools, ws, &state, turn, bot, &deferred, &listing);
        drop(state);
        let bridge = bridge_tools(ws, &self.tools, turn, bot, &all, &deferred);
        let items: Vec<Value> = families.into_iter().map(Value::String).collect();
        let exposed = direct_all(&always).into_iter().chain(bridge).collect();
        let named = if compact {
            ON_DEMAND_DEFAULTS.iter().chain(project).copied().filter(|name| deferred.iter().any(|tool| tool.name == *name)).collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        PreparedTools { mode: "bridge", always, deferred, exposed, deferred_line: deferred_prompt_line(&items, &unique, &named) }
    }

    fn suggest(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, candidates: &[Tool], prompt: &str) -> Option<Value> {
        let name = crate::guidance::suggest(prompt, candidates.iter().map(|tool| tool.name.as_str()))?;
        let tool = view(candidates.iter().find(|tool| tool.name == name)?);
        // The preparation snapshot is a ceiling. Refresh permissions at
        // dispatch as well as here, just before describing the match.
        let decision = decide(&self.tools, ws, &ws.read(), turn, &turn.bot_id, name, Some(&tool), tool.text("family"), None);
        if !matches!(decision, "always" | "deferred") {
            return None;
        }
        crate::guidance::hint(&tool)
    }

    fn of(&self, ws: &Arc<Workspace>, state: &State, turn: &Arc<Turn>, bot: &str, tool: &str, family: Option<&str>) -> &'static str {
        decide(&self.tools, ws, state, turn, bot, tool, None, family, None)
    }

    fn switched_off(&self, state: &State, bot: &str, tool: &str, family: Option<&str>) -> bool {
        let reads = Reads { data: self.tools.data(), state };
        let family = self.tools.tool_family_for(tool, family);
        resolve_bot_tool_setting(&reads.bot(bot), tool, &family, Some(&reads.host())).setting == "off"
    }

    fn loading(&self, state: &State) -> &'static str {
        tool_loading_for(state.settings(), HARNESS)
    }

    fn only_reads(&self, tool: &str) -> bool {
        let row = self.tools.data().catalog_entry(tool).map(|row| Catalog::from([(tool.to_owned(), row.to_json())]));
        HARNESS_READS.contains(&tool) || is_tool_verified_read_only(Some(tool), None, row.as_ref())
    }
}
