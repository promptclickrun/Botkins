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
    search::{BRIDGE_TOOL_NAMES, deferred_prompt_line, recent_tools_for_run, resolve_deferral_mode, tool_loading_field, tool_loading_for},
    summary::locale_compare,
    tools::{Reads, Tools},
    view::view,
};

/// The harness's own tools that change nothing on the computer or elsewhere.
const HARNESS_READS: [&str; 7] = ["read", "glob", "grep", "list", "webfetch", "websearch", "skill"];

/// The harness Botkins runs its own turns on.
const HARNESS: &str = "botkins";

/// In a native coding session these shipped defaults can be named in the prompt and opened
/// through the bridge. Questions, reactions and delegation still have direct tools.
const CODING_ON_DEMAND: &[&str] = &[
    "how_to_botkins",
    "memory_explain",
    "memory_forget",
    "memory_read",
    "memory_save",
    "memory_search",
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

fn coding_defaults(turn: &Turn, state: &State, task: &Task) -> bool {
    if task.plugin_tools.is_some() || tool_loading_field(state.settings().at("toolLoading")) != "auto" {
        return false;
    }
    let held = turn.state();
    let route = held.more.at("route");
    if !route.yes("coding") || route.text("runner") != Some(HARNESS) {
        return false;
    }
    // Codex can claim the session after this listing, depending on the sign-in. Mirror
    // bk_codex's owner lookup, including older sessions that only identify the connection.
    let named = |key: &str| route.at("choice").text(key).map(str::trim).filter(|value| !value.is_empty());
    let Some(owner) = named("provider").or_else(|| named("source")) else { return false };
    !matches!(owner.strip_prefix("botkins-").unwrap_or(owner), "codex" | "chatgpt")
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
pub fn with_scene<T>(ws: &Arc<Workspace>, state: &State, turn: &Arc<Turn>, task: &Task, with: impl FnOnce(&Scene) -> T) -> T {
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
    tool.wrap({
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
                    (!decision.allowed)
                        .then(|| decision.reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| format!("Tool \"{name}\" is not allowed in this turn.")))
                };
                if let Some(reason) = blocked {
                    return Err(Error::new(reason));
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
    })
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
        let coding = coding_defaults(turn, &state, &task);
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
                    _ if coding && !server && CODING_ON_DEMAND.contains(&name.as_str()) => {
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
        let named = if coding {
            CODING_ON_DEMAND.iter().copied().filter(|name| deferred.iter().any(|tool| tool.name == *name)).collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        PreparedTools { mode: "bridge", always, deferred, exposed, deferred_line: deferred_prompt_line(&items, &unique, &named) }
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
