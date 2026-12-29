//! The calls of the apps about chats and turns.
//!
//! Follows their handlers in desktop/desktop/runtime.mjs. Who a call is from comes with it: an
//! argument that names a person is only believed from this computer's own window.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, time};
use bk_core::{Call, OWNER, Registry, Workspace, rules};
use bk_models::{
    cache_windows::ReportAsk,
    pricing::{price_info, pricer},
    usage::{ReportOptions, chat_usage, job_usage, usage_report, usage_turns},
};

use crate::{Harness, Inside, Line, TurnEngine, commands::clear_approvals, new_chat, send::is_goal, shown::step_detail};

/// How much of a step's input and output the window shows.
const STEP_CHARS: usize = 12_000;

/// Puts the turns in the workspace: they run on this harness.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, harness: Arc<dyn Harness>) -> Arc<TurnEngine> {
    let engine = TurnEngine::new(ws, harness);
    ws.put_engine(engine.clone());
    ws.add_feature(engine.clone());
    let weak = Arc::downgrade(&engine);
    let _ = ws.events.on(move |_, event| {
        let bk_core::Event::Told { name, about } = event else { return };
        let Some(engine) = weak.upgrade() else { return };
        match *name {
            "provider.changed" => engine.invalidate_offers(),
            // A used reset gives the plan its quota back: what waited for it can run again now.
            "provider.quotaReset" => {
                if let Err(error) = engine.holds.lock().clear_provider_quota(about.text("provider").unwrap_or_default()) {
                    tracing::warn!(%error, "a model hold that a reset lifted couldn't be saved");
                }
            }
            _ => {}
        }
    });
    engine.show(registry);
    answer(registry, &engine);
    engine
}

/// The person a call is for: whoever makes it, or whom this computer's own window names.
fn person(call: &Call, place: usize) -> String {
    let named = call.args.text(place).filter(|_| call.caller.is_local()).filter(|person| !person.is_empty());
    named.unwrap_or(&call.caller.person).to_owned()
}

/// What `send` was given beside the text, as the turn takes it.
fn send_options(call: &Call, from: Option<Value>) -> Map {
    let given = call.args.options(2);
    let ws = &call.ws;
    let mut options = Map::new();
    let delivery = given.text("delivery").filter(|delivery| matches!(*delivery, "steer" | "queue" | "interrupt")).unwrap_or("default");
    options.put("delivery", delivery);
    let author = match call.caller.member() {
        Some(member) => Some(Value::Object(ws.people(&ws.read()).author(member))),
        None => Some(given.at("author").clone()).filter(|author| author.is_object() && call.caller.is_local()),
    };
    let allowed = given.yes("allowScript") && from.is_none();
    // A person's own words at this moment, and nothing an agent or a member wrote: an offer to pay
    // listens to no other.
    let own = allowed && author.as_ref().is_none_or(|author| author.filled("memberId").is_none());
    options.set("ownerInstruction", own.then_some(true));
    for key in ["attachments", "quote", "mentions", "promptTags", "voiceId", "clientMessageId", "agent", "location"] {
        options.set(key, Some(given.at(key).clone()).filter(|value| !value.is_null()));
    }
    options.set("author", author);
    options.set("from", from);
    options.set("tz", given.text("tz"));
    options.set("notify", given.no("notify").then_some(false));
    options.set("allowScript", allowed.then_some(true));
    // A message that a hook sent while it ran carries the hook's token: its turn doesn't run those
    // hooks again.
    let chain = given.text("hookChain").and_then(|token| ws.plugins().hook_chain(token)).filter(|chain| !chain.is_empty());
    options.set("hookChain", chain);
    options
}

fn sender(call: &Call) -> Result<Option<Value>> {
    let from = call.args.options(2).at("from");
    if from.text("kind") != Some("agent") {
        return Ok(None);
    }
    let bots: Vec<Value> = call.ws.read().bots().iter().map(|bot| json!({"id": bot.id})).collect();
    let known = json!({"bots": bots, "team": *call.ws.team()});
    bk_methods::agent::checked_agent_from(Some(from), Some(&known))
}

fn answer(registry: &mut Registry, engine: &Arc<TurnEngine>) {
    macro_rules! quick {
        ($name:literal, |$engine:ident, $call:ident| $answer:expr) => {{
            let $engine = engine.clone();
            registry.answer($name, move |$call| $answer);
        }};
    }
    macro_rules! waits {
        ($name:literal, |$engine:ident, $call:ident| $answer:expr) => {{
            let engine = engine.clone();
            registry.call($name, move |$call| {
                let $engine = engine.clone();
                async move { $answer }
            });
        }};
    }
    let text = |call: &Call, place: usize| call.args.text(place).unwrap_or_default().to_owned();

    // ── messages and turns ──────────────────────────────────────────────────────────────────────

    waits!("send", |engine, call| {
        let chat = text(&call, 0);
        let Some(words) = call.args.text(1) else { refuse!("Invalid message") };
        let from = sender(&call)?;
        if from.is_some() && call.args.options(2).truthy("author") {
            refuse!("A message cannot be from both an agent and a team member.");
        }
        let goal = from.is_none() && is_goal(words);
        let options = send_options(&call, from);
        let sent = engine.submit_with(&call.ws, &chat, words, options, Inside::default())?;
        // Every other failure is in the turn's run. A change of a goal has none.
        if goal {
            sent.finished().await?;
        }
        Ok(Value::Null)
    });
    waits!("stop", |engine, call| {
        let target = call.args.at(1);
        if target.is_object() || target.is_array() {
            return engine.stop_submission(&call.ws, &text(&call, 0), target).await;
        }
        let mut options = Map::new();
        options.set("externalTaskRequestId", Some(target.clone()).filter(|id| !id.is_null()));
        engine.stop_chat(&call.ws, &text(&call, 0), &options).await.map(|()| Value::Null)
    });
    waits!("stopHelper", |engine, call| engine.stop_helper(&call.ws, &text(&call, 0), &text(&call, 1)).await.map(|()| Value::Null));
    quick!("retry", |engine, call| {
        engine.retry(&call.ws, &text(call, 0), call.args.options(1).yes("allowScript"))?;
        Ok(Value::Null)
    });
    quick!("unqueue", |engine, call| {
        engine.unqueue(&call.ws, &text(call, 0), &text(call, 1));
        Ok(Value::Null)
    });
    waits!("sendNow", |engine, call| {
        let interrupts = call.args.options(2).text("mode") == Some("interrupt");
        engine.send_now(&call.ws, &text(&call, 0), &text(&call, 1), interrupts).await.map(|()| Value::Null)
    });
    quick!("compact", |engine, call| {
        let mut options = call.args.at(1).as_object().cloned().unwrap_or_default();
        if let Some(member) = call.caller.member() {
            options.put("author", Value::Object(call.ws.people(&call.ws.read()).author(member)));
        }
        engine.compact_chat(&call.ws, &text(call, 0), &options)?;
        Ok(Value::Null)
    });
    waits!("sideQuestion", |engine, call| engine.side_question(&call.ws, &text(&call, 0), call.args.at(1)).await.map(Value::from));
    waits!("changeChatGoal", |engine, call| {
        let change = bk_methods::usage::chat_goal_change(Some(call.args.at(1)))?;
        engine.change_goal(&call.ws, &text(&call, 0), change.as_object().cloned().unwrap_or_default(), &Map::new()).await.map(|()| Value::Null)
    });
    quick!("warmChat", |engine, call| {
        engine.prewarm(&call.ws, &text(call, 0));
        Ok(Value::Null)
    });
    quick!("recordVoiceLine", |engine, call| {
        let options = call.args.options(5);
        // A part of the wrong kind is refused as a line with no id is, after the chat is looked for.
        let well_formed = call.args.at(2).is_string() && call.args.at(3).is_boolean();
        let role = match options.as_object().and_then(|fields| fields.get("role")) {
            None => "user",
            Some(role) => role.as_str().unwrap_or(""),
        };
        let (id, words) = (call.args.text(1).filter(|_| well_formed).unwrap_or(""), call.args.text(2).unwrap_or(""));
        let member = call.caller.member().map(|member| call.ws.people(&call.ws.read()).author(member));
        let named = call.args.at(4).as_object().filter(|_| call.caller.is_local()).cloned();
        let author = member.or(named);
        let (after, run) = (options.text("afterVoiceId"), options.text("runId"));
        let line = Line { id, text: words, is_final: call.args.at(3).as_bool() == Some(true), author: author.as_ref(), role, after, run };
        engine.record_voice(&call.ws, &text(call, 0), &line)?;
        Ok(Value::Null)
    });

    // ── chats ───────────────────────────────────────────────────────────────────────────────────

    quick!("createChat", |_engine, call| {
        let mut state = call.ws.write();
        let id = new_chat(&mut state, &text(call, 0), "New chat")?;
        if let (Some(member), Some(chat)) = (call.caller.member(), state.chat_mut(&id)) {
            chat.created_by = Some(member.to_owned());
        }
        Ok(id.into())
    });
    quick!("createTopicChannel", |engine, call| {
        engine.create_topic_channel(&call.ws, call.args.at(0), call.args.at(1), call.args.at(2), call.caller.member()).map(Value::from)
    });
    quick!("updateTopicChannel", |engine, call| {
        engine.update_topic_channel(&call.ws, &text(call, 0), call.args.at(1), call.args.at(2), call.args.at(3)).map(Value::from)
    });
    waits!("deleteChat", |engine, call| engine.delete_chat(&call.ws, &text(&call, 0)).await.map(|()| Value::Null));
    waits!("forkChat", |engine, call| engine.fork_chat(&call.ws, &text(&call, 0), call.args.at(1), call.caller.member()).await.map(Value::from));
    waits!("changeMainFork", |engine, call| {
        let person = person(&call, 4);
        engine.change_main(&call.ws, &text(&call, 0), &text(&call, 1), call.args.text(2), call.args.text(3), &person).await.map(Value::from)
    });
    quick!("reactToMessage", |engine, call| {
        let actor = match person(call, 5) {
            person if person == OWNER => person,
            member => format!("member:{member}"),
        };
        engine.react(&call.ws, &text(call, 0), call.args.at(1), call.args.at(2), &text(call, 3), &actor, call.args.text(4))
    });
    quick!("clearApprovals", |_engine, call| {
        // Naming nothing clears every chat; anything else that is named, and is not the id of a chat, is a chat that is not there.
        let named = call.args.at(0);
        let chat = match named.as_str() {
            Some(id) => Some(id).filter(|id| !id.is_empty()),
            None => bk_base::json::truthy(named).then_some(""),
        };
        clear_approvals(&call.ws, &mut call.ws.write(), chat).map(|()| Value::Null)
    });
    quick!("copyReply", |_engine, call| {
        let reply = {
            let state = call.ws.read();
            let chat = rules::chat(&state, &text(call, 0))?;
            chat.messages
                .iter()
                .rposition(|message| message.role == "assistant" && message.interim != Some(true) && !message.words().is_empty())
                .and_then(|at| rules::answer_at(chat, at))
                .map(|answer| answer.text)
        };
        let Some(reply) = reply else { refuse!("This chat has no reply to copy.") };
        call.ws.host.write_clipboard(&reply).map(|()| Value::Null)
    });
    quick!("stepDetail", |_engine, call| {
        let place = |at: usize| call.args.string(at);
        Ok(step_detail(&call.ws, &place(0), &place(1), &place(2), STEP_CHARS))
    });
    waits!("catalog", |engine, call| {
        let person = person(&call, 3);
        engine.catalog_of(&call.ws, &text(&call, 0), call.args.text(1).filter(|id| !id.is_empty()), bk_base::json::truthy(call.args.at(2)), &person).await
    });
    quick!("reloadBotTools", |engine, call| engine.reload_bot_tools(&call.ws, &text(call, 0)).map(|()| Value::Null));

    // ── models ──────────────────────────────────────────────────────────────────────────────────

    waits!("models", |engine, call| {
        let mut options = Map::new();
        let given = call.args.options(0);
        options.set("refresh", given.yes("refresh").then_some(true));
        options.set("computerUse", given.yes("computerUse").then_some(true));
        options.set("provider", Some(given.at("provider").clone()).filter(|provider| !provider.is_null()));
        engine.models(&options).await.map(Value::from)
    });
    waits!("setModel", |engine, call| {
        let speed = call.args.0.get(3);
        engine.set_model(&call.ws, &text(&call, 0), call.args.at(1), call.args.at(2), speed).await.map(|()| Value::Null)
    });
    quick!("modelHolds", |engine, _call| engine.holds.lock().list(now_ms()).map(Value::from));
    quick!("clearModelHold", |engine, call| {
        let key = call.args.text(0).filter(|key| is_hold(key)).ok_or_else(|| Error::new("Choose a hold to clear."))?;
        engine.holds.lock().clear(key, now_ms()).map(Value::from)
    });

    // ── what it cost ────────────────────────────────────────────────────────────────────────────

    quick!("usage", |engine, call| {
        let given = call.args.options(1);
        let mut asked = Map::new();
        asked.set("days", call.args.0.first().cloned());
        asked.put("timeZone", time::local_zone());
        for key in ["harness", "botId", "chatId", "billing", "group", "range"] {
            let fits = |value: &Value| if key == "range" { value.is_object() } else { value.is_string() || !matches!(key, "harness" | "group") };
            asked.set(key, Some(given.at(key).clone()).filter(|value| !value.is_null() && fits(value)));
        }
        let asked = Value::Object(asked);
        // The state first: a turn's start and end have it and then look at the caches.
        let state = call.ws.read();
        let caches = engine.caches.lock();
        let options = ReportOptions { cache: Some(&*caches), ..ReportOptions::from_json(&asked, now_ms()) };
        usage_report(&state, &options)
    });
    quick!("usageTurns", |_engine, call| {
        let given = call.args.options(0);
        usage_turns(&call.ws.read(), given.text("chatId"), given.text("botId"), given.number("limit")).map(Value::from)
    });
    quick!("jobUsage", |_engine, call| Ok(job_usage(&call.ws.read(), &text(call, 0)).unwrap_or_default()));
    quick!("chatUsage", |_engine, call| {
        chat_usage(&call.ws.read(), &call.args.string(0), call.args.options(1).number("limit")).ok_or_else(|| Error::new("There is no chat with that id."))
    });
    quick!("chatCache", |engine, call| {
        let id = call.args.string(0);
        let ask = {
            let state = call.ws.read();
            let Some(chat) = state.chat(&id) else { refuse!("There is no chat with that id.") };
            let bot_name = state.bot(&chat.bot_id).map_or("Deleted bot", |bot| bot.name.as_str()).to_owned();
            ReportAsk {
                title: chat.title.clone().unwrap_or_default(),
                bot_id: chat.bot_id.clone(),
                bot_name,
                limit: call.args.options(1).number("limit"),
                now: now_ms(),
            }
        };
        Ok(engine.caches.lock().chat_report(&id, &ask))
    });
    quick!("usagePrices", |_engine, call| {
        let model = Some(call.args.at(0)).filter(|model| !model.is_null()).map(js::string);
        let overrides = call.ws.read().settings().at("pricing").at("overrides").clone();
        Ok(price_info(model.as_deref(), &pricer(), &overrides))
    });
    // A menu is made again when it is next asked for. Open sessions stay as they are.
    waits!("clearCache", |engine, call| {
        engine.clear_menus();
        call.ws.host.clear_cache().await;
        Ok(Value::Null)
    });
}

/// `model:<plan>/<model>` or `provider:<plan>`.
fn is_hold(key: &str) -> bool {
    let rest = key.strip_prefix("model:").or_else(|| key.strip_prefix("provider:"));
    rest.is_some_and(|rest| (1..=200).contains(&js::len(rest)) && !rest.contains(js::is_space))
}
