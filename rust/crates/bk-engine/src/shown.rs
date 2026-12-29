//! What the apps are shown of chats and turns.
//!
//! A chat's messages and what a run did are not among it: whoever sends those takes the part of them
//! that is looked at.
//!
//! Follows the chats, runs and live fields of `snapshot` in desktop/desktop/workspace.mjs.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Value, json, now_ms};
use bk_core::{
    QUEUES, Registry, Turn, Workspace,
    chat_model::{self, Inputs, Source},
    work::Work,
};
use bk_state::{Chat, Doc, Rows, Run, State, Step};
use bk_talk::{activity::is_reaction_step, silent_reply};

use crate::{TurnEngine, options, plans::supports_goal, send::hidden, steer};

/// What only the host has of a chat.
const PRIVATE: [&str; 6] = ["savedForks", "compacted", "forkContext", "sessions", "pendingReactions", "turnModel"];

/// What the host has alone of any chat.
const NEVER_SHOWN: [&str; 4] = ["sessions", "savedForks", "pendingReactions", "turnModel"];

/// Child mailboxes and helper routes are internal. In particular a chat
/// shared tomorrow cannot publish a private worker's earlier transcript.
fn hide_delegated_sessions(shown: &mut Map) {
    if let Some(held) = shown.get_mut("childWork").and_then(Value::as_array_mut) {
        held.retain(|row| !row.yes("delegated"));
        if held.is_empty() {
            shown.shift_remove("childWork");
        }
    }
    if let Some(helpers) = shown.get_mut("helpers").and_then(Value::as_object_mut) {
        helpers.retain(|_, helper| {
            if let Some(routes) = helper.get_mut("routes").and_then(Value::as_object_mut) {
                routes.retain(|slug, route| !slug.starts_with("thread-") && !route.has("threadId"));
            }
            !helper.has("threadId")
        });
    }
}

/// A turn that did nothing but react to a message: nobody is told of it.
fn is_ambient(run: &Run, turn: Option<&Turn>) -> bool {
    hangs_on_steps(run, turn) && run.steps.known(only_reacted)
}

/// Whether the steps of the turn say if it is ambient. What the run itself says comes first.
fn hangs_on_steps(run: &Run, turn: Option<&Turn>) -> bool {
    let quiet = if run.status == "Completed" {
        run.extra.truthy("silent") || run.extra.truthy("noOutput")
    } else {
        run.is_working()
            && turn.is_some_and(|turn| {
                let held = turn.state();
                turn.run_id == run.id && silent_reply::may_be_silent(&held.live.stream) && !held.more.truthy("routerHold")
            })
    };
    let shows = || ["cards", "a2uiSurfaces", "teamwork", "agents"].iter().any(|key| !run.extra.list(key).is_empty());
    quiet && !shows() && !run.steps.is_empty()
}

/// Looked at a few at a time, and not kept in memory for it.
fn only_reacted(steps: &Rows<Step>) -> bool {
    (0..steps.len()).step_by(STEPS_AT_ONCE).all(|at| steps.read_window(at, at + STEPS_AT_ONCE).iter().all(|step| is_reaction_step(step)))
}

/// Reads what [`is_shown`] needs of the steps of finished turns, as far as they are on disk alone. A workspace has thousands of
/// quiet turns, and who asks about all of them has the state. `which` says which ones will be asked about.
pub fn ready_to_show(ws: &Workspace, which: impl Fn(&Run) -> bool) {
    ws.store().learn_of_steps(|run| which(run) && hangs_on_steps(run, None), |steps| _ = steps.known(only_reacted));
}

/// A turn that only reacted has a step or two.
const STEPS_AT_ONCE: usize = 4;

/// Whether the apps are shown this run at all.
pub fn is_shown(ws: &Workspace, run: &Run) -> bool {
    !hidden(run) && !is_ambient(run, run.is_working().then(|| ws.active.get(&run.chat_id)).flatten().as_deref())
}

/// What a turn does now, in a few words.
pub fn intent_of(work: &Work, state: &State, turn: &Turn) -> String {
    let run = turn.run(state, |run| {
        let recovery = run.extra.at("recovery");
        let waits = |key: &str, states: &[&str]| run.extra.list(key).iter().any(|item| item.text("status").is_some_and(|status| states.contains(&status)));
        let step = run.steps.iter().rev().filter(|step| step.status.as_deref() == Some("Running") && !is_reaction_step(step));
        let step = step.map(|step| bk_a2ui::avatar::intent_from_tool_step(&step.name.clone().into(), step.extra.at("label"))).find(|intent| !intent.is_empty());
        (recovery.truthy("payloadStage"), recovery.truthy("retried"), waits("teamwork", &["working", "waiting"]), waits("agents", &["Running"]), step)
    });
    let (summarizes, retried, teammate, helper, step) = run.unwrap_or_default();
    let limit = work.status().whole("limit").unwrap_or(0);
    let held = turn.state();
    let (writes, reason) = (!held.live.stream.is_empty(), held.more.text("retryReason").unwrap_or_default());
    if held.waiting {
        return format!("Waiting for a free slot: {limit} replies at once is the limit");
    }
    if reason == "payload" || (summarizes && !writes) {
        return "Compacting conversation".into();
    }
    if matches!(reason, "filter" | "failover") {
        return "Trying another model".into();
    }
    if retried && !writes {
        return "Retrying connection".into();
    }
    if !held.intent.is_empty() {
        return held.intent.clone();
    }
    if teammate {
        return "Waiting on teammate".into();
    }
    if helper {
        return "Waiting on subagent".into();
    }
    step.unwrap_or_default()
}

/// The turns that the apps are shown: a reaction's turn is not until it replies.
fn shown_turns(ws: &Workspace, state: &State) -> Vec<Arc<Turn>> {
    let mut turns = ws.active.all();
    turns.retain(|turn| turn.run(state, |run| !hidden(run) && !is_ambient(run, Some(turn))).unwrap_or(false));
    turns
}

/// What a run that works shows beside what is saved of it. While this and the run stay as they
/// are, [`TurnEngine::run_shown`] gives the same.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Beside {
    run: Option<String>,
    progress: Option<i64>,
    check: Value,
    /// The thought that is shown live: which, how long it is, and whether it ended.
    thought: Option<(String, usize, Option<i64>)>,
}

impl TurnEngine {
    pub fn beside(&self, ws: &Workspace, chat: &str) -> Beside {
        let Some(turn) = ws.active.get(chat).filter(|turn| turn.is_live()) else { return Beside::default() };
        let held = turn.state();
        let live = &held.live;
        let thought = live.thinking_block.as_ref().filter(|block| block.overflow && !live.thinking.is_empty() && block.bot_id == live.speaker);
        Beside {
            run: Some(turn.run_id.clone()),
            progress: live.last_progress_at,
            check: options::present(held.more.at("liveCheck")).unwrap_or_default(),
            thought: thought.map(|block| (block.id.clone(), block.text.len(), block.finished)),
        }
    }

    /// A chat as the apps have it, without its messages. Which request of an outside agent it works
    /// on (`externalTaskRequestId`) is for the caller to add: [`bk_core::Tasks::external_requests`].
    pub fn chat_shown(&self, ws: &Workspace, state: &State, chat: &Chat) -> Map {
        Self::chat_shown_with(ws, chat, self.kept_model(state, chat))
    }

    /// The same from a [`Self::chat_taken`] and its [`Self::kept_model`], when the state is free again.
    pub fn chat_shown_with(ws: &Workspace, chat: &Chat, kept: Option<Value>) -> Map {
        // The transcripts of forks that are not looked at, and what the sessions keep, stay here.
        // Another chat than a bot's main one says of itself that it was summarized.
        let mut shown = chat.to_map_without(if chat.is_main() { &PRIVATE } else { &NEVER_SHOWN });
        hide_delegated_sessions(&mut shown);
        if supports_goal(chat) {
            shown.put("canGoal", true);
        }
        if let Some(kept) = kept {
            shown.put("model", kept);
            shown.put("modelKept", true);
        }
        let preview = ws.active.get(&chat.id).map(|turn| turn.state().more.at("cachePreview").clone()).unwrap_or_default();
        if preview.is_object() && preview.at("base") == chat.extra.at("context").at("cache") {
            shown.object_mut("context").put("cache", preview.at("cache").clone());
        }
        shown
    }

    /// A copy of a chat without what no app is shown: its forks can be whole conversations.
    pub fn chat_taken(chat: &Chat) -> Chat {
        chat.without(&NEVER_SHOWN)
    }

    /// The model of a chat that keeps the one its bot had: the chat shows it, and says that nobody
    /// set it for the chat. Of what the apps have of a chat, only this hangs on bots and settings.
    pub fn kept_model(&self, state: &State, chat: &Chat) -> Option<Value> {
        match chat_model::chosen(state, chat, &Inputs::now(state, chat)) {
            (kept, Source::Kept) => Some(kept),
            _ => None,
        }
    }

    /// A run as the apps have it, with its steps. What it would go on with after a restart is not
    /// theirs.
    pub fn run_shown(&self, ws: &Workspace, run: &Run) -> Value {
        let mut shown = bk_talk::activity::visible_activity(run);
        for name in crate::PRIVATE_RUN_FIELDS {
            shown.drop_field(name);
        }
        shown.drop_field("recovery");
        shown.drop_field(crate::cut_off::OPEN_CALLS);
        shown.drop_field(bk_core::BACKGROUND_JOBS);
        if run.is_working()
            && let Some(turn) = ws.active.get(&run.chat_id).filter(|turn| turn.run_id == run.id && turn.is_live())
        {
            let held = turn.state();
            shown.put("lastProgressAt", held.live.last_progress_at.unwrap_or(run.time));
            if run.extra.has("reasoning") {
                shown.put("reasoning", bk_talk::canvas::live_reasoning(run, &held.live));
            }
            shown.set("liveCheck", options::present(held.more.at("liveCheck")));
        }
        shown
    }

    /// The messages that wait in each chat, without those that are just joining the reply under way.
    fn queued_shown(&self, ws: &Workspace, state: &State) -> Value {
        let mut queued = Map::new();
        for (chat, list) in state.key(QUEUES).as_object().into_iter().flatten() {
            let turn = ws.active.get(chat);
            let item = |item: &Value| {
                if item.truthy("taskReviewId") {
                    return None;
                }
                let joins = turn.as_ref().is_some_and(|turn| {
                    let interrupts = turn.state().more.truthy("interruptsForSteering");
                    let delivering = turn.state().delivering.as_deref() == item.text("id");
                    !interrupts && (delivering || (item.truthy("steer") && steer::can_steer(state, turn, item)))
                });
                if joins {
                    return None;
                }
                // The apps offer to interrupt instead of adding to the reply. A pick of another bot
                // is only wrong for this one, so it isn't kept as a failure.
                let other =
                    turn.as_ref().is_some_and(|turn| turn.state().steer.is_some() && (steer::has_other_model(turn) || !steer::is_for(state, turn, item)));
                let mut shown = Map::new();
                shown.set("clientMessageId", options::client_message_id(item));
                shown.put("id", item.at("id").clone());
                shown.put("text", item.at("text").clone());
                shown.set("from", options::present(item.at("from")));
                shown.set("handoffFrom", options::handoff(item));
                shown.set("attachments", (!item.list("attachments").is_empty()).then(|| item.at("attachments").clone()));
                shown.set("steerFailed", (item.truthy("steerFailed") || other).then_some(true));
                Some(Value::Object(shown))
            };
            let shown: Vec<Value> = list.as_array().into_iter().flatten().filter_map(item).collect();
            if !shown.is_empty() {
                queued.put(chat, shown);
            }
        }
        Value::Object(queued)
    }

    pub(crate) fn show(self: &Arc<Self>, registry: &mut Registry) {
        /// What changes while turns work.
        const LIVE: &[&str] = &["live", "stream", "runs", "chats"];
        let of_turns = |make: fn(&Workspace, &State, &Arc<Turn>) -> Option<Value>| {
            move |ws: &Arc<Workspace>, state: &State| {
                let turns = shown_turns(ws, state);
                Value::Object(turns.iter().filter_map(|turn| Some((turn.chat_id.clone(), make(ws, state, turn)?))).collect())
            }
        };
        registry.show("intents", LIVE, of_turns(|ws, state, turn| Some(intent_of(&ws.work, state, turn).into())));
        registry.show(
            "streams",
            LIVE,
            of_turns(|_, _, turn| {
                let held = turn.state();
                Some(if held.more.truthy("routerHold") { String::new() } else { silent_reply::visible_stream(&held.live.stream).into_owned() }.into())
            }),
        );
        // In a group chat, the member who is replying right now.
        registry.show("speakers", LIVE, of_turns(|_, _, turn| turn.state().live.speaker.clone().map(Value::from)));
        registry.show("thinking", LIVE, of_turns(|_, _, turn| Some(turn.state().live.thinking.clone()).filter(|text| !text.is_empty()).map(Value::from)));
        registry.show("steerable", LIVE, of_turns(|_, _, turn| Some(steer::takes_words(turn).into())));
        let engine = self.clone();
        registry.show("queued", &["queues", "pendingMessages", "live", "chats"], move |ws, state| engine.queued_shown(ws, state));
        let engine = self.clone();
        registry.show("emotes", &["emotes", "live"], move |_, _| engine.emotes_shown());
        let engine = self.clone();
        registry.show("compactions", &["compactions", "live"], move |_, _| engine.compactions_shown());
        let engine = self.clone();
        registry.show("modelHolds", &["modelHolds"], move |_, _| Value::Array(engine.holds.lock().list(now_ms()).unwrap_or_default()));
        // The people named with "@" in the last minutes, for the alerts of their phones.
        let engine = self.clone();
        registry.show("mentions", &["chats"], move |_, _| Value::Array(engine.recent_mentions()));
        registry.show("requests", &["asks", "team", "bots", "settings", "projects", "hostToolPolicy", "toolPolicies", "chats", "tasks"], move |ws, state| {
            Value::Array(ws.asks.visible(ws, state))
        });
        registry.show("replyLimits", &["settings"], move |_, state| bk_core::work::reply_limits(state.settings(), bk_core::work::replies_env().as_deref()));
    }
}

/// One step's input and output, whole up to `most` characters. Null when it is gone.
///
/// The state is held to find the step and not to clean it of secrets, which can take long.
pub fn step_detail(ws: &Workspace, chat: &str, run: &str, step: &str, most: usize) -> Value {
    let Some((name, input, output, status)) = step_words(&ws.read(), chat, run, step) else { return Value::Null };
    let mut detail = Map::new();
    if bk_talk::activity::private_step_text(&name) {
        return Value::Object(detail);
    }
    if bk_talk::time_location::is_location_tool_name(&name) {
        let hint = if status.as_deref() == Some("Failed") { "error" } else { "ok" };
        detail.set("input", options::filled_text(&bk_talk::time_location::redact_location_step_input(&name, Some(&input))));
        detail.set("output", options::filled_text(&bk_talk::time_location::redact_location_step_output(&name, Some(&output), hint)));
        return Value::Object(detail);
    }
    let cut = |text: &Value| {
        let text = ws.scrub(text.as_str().filter(|text| !text.is_empty())?);
        Some(if bk_base::js::len(&text) > most { format!("{}…", bk_base::js::head(&text, most - 1)) } else { text })
    };
    detail.set("input", cut(&input));
    detail.set("output", cut(&output));
    json!(detail)
}

/// A step's name, input, output and status, as they are kept.
fn step_words(state: &State, chat: &str, run: &str, step: &str) -> Option<(String, Value, Value, Option<String>)> {
    let run = state.run(run).filter(|run| run.chat_id == chat)?;
    let private = bk_talk::activity::delegated_ids(&run.extra);
    if private.contains(step) {
        return None;
    }
    let found = run.steps.iter().find(|each| each.id == step).filter(|each| !each.extra.filled("agentId").is_some_and(|id| private.contains(id))).map(|each| {
        let of = |text: &Option<String>| text.clone().map_or(Value::Null, Value::from);
        (each.name.clone().unwrap_or_default(), of(&each.input), of(&each.output), each.status.clone())
    });
    let of_teammate = || {
        let each = run
            .extra
            .list("teamwork")
            .iter()
            .filter(|ask| !ask.yes("delegated"))
            .flat_map(|ask| ask.list("steps"))
            .find(|each| each.text("id") == Some(step))?;
        Some((each.text("name").unwrap_or_default().to_owned(), each.at("input").clone(), each.at("output").clone(), each.text("status").map(str::to_owned)))
    };
    found.or_else(of_teammate)
}
