//! The `ask_person` tool: a question card with the rich fields of `bk_talk::ask`, offered to a bot
//! wherever the person can answer, and prepared for a card that several tools share.
//!
//! The card, its checks and the wait for the answer are [`bk_core::Asks`]'s; the words and the
//! schema are `bk_talk::ask`'s. This only decides where the tool is offered, what a call must have
//! before it asks, and what the bot is told of the answer. A single call and a call grouped with
//! others by [`Tool::prepare`] end in the same [`finish`], so the answer is the same
//! either way. Nothing here keeps the workspace's state across an `await`.
//!
//! Follows `askPersonTool` in desktop/desktop/ask.mjs, and `prepareStage` in desktop/desktop/tool-defer.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::{Answer, Registry, Tool, ToolSource, Turn, Use, Workspace};
use bk_talk::ask::{ASK_PERSON_DESCRIPTION, ask_person_parameters};
use bk_tools::{bridge::INTERACTION_SCOPE, services::Prepared};

/// The tool's name.
pub const ASK_PERSON: &str = "ask_person";

/// The tool's source. Put it in with [`install`].
pub struct AskPerson;

/// Gives bots `ask_person`.
pub fn install(registry: &mut Registry) {
    registry.tools(Arc::new(AskPerson));
}

impl ToolSource for AskPerson {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if !offered(ws, turn) {
            return Vec::new();
        }
        let tool = Tool::new(ASK_PERSON, ASK_PERSON_DESCRIPTION, ask_person_parameters(), |used: Use| async move {
            let request = request(&used)?;
            let reply = used.ws.asks.question(&used.ws, &used.turn, request, &used.cancel).await?;
            Ok(finish(&reply))
        });
        vec![tool.family("help").about(INTERACTION_SCOPE, "question").preparing(|used| async move { prepare(used) })]
    }
}

/// Prepares one call of `ask_person` to be asked on a card with others: the request as
/// `Asks::stage` takes it, and what to tell the bot of its own answer. Refuses what the call
/// itself refuses before it asks.
pub fn prepare(used: Use) -> Result<Prepared> {
    let request = request(&used)?;
    Ok(Prepared { permission: false, request, binding: None, validate: None, finish: Arc::new(|reply| Box::pin(async move { Ok(finish(&reply)) })) })
}

/// A delegated specialist can reach the person through its original chat.
/// Detached helpers, channel bots and panel runs still have no such route.
fn offered(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    let state = ws.read();
    let blocked = turn.see(&state, |chat| {
        chat.extra.truthy("channel") || (chat.extra.truthy("helper") && !matches!(ws.teammates().request_worker(ws, &state, turn), Ok(Some(_))))
    });
    let panel = turn.run(&state, |run| run.panel_id.as_deref().is_some_and(|id| !id.is_empty()));
    !blocked && panel == Some(false)
}

/// Whether the turn still works: it is the chat's, or a worker's that was not stopped.
fn live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    if ws.is_closing() || !turn.is_live() {
        return false;
    }
    ws.active.is(turn) || turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id))
}

/// The call's question request, once the turn is live and it has something to ask.
fn request(used: &Use) -> Result<Value> {
    if used.cancel.is_cancelled() || !live(&used.ws, &used.turn) {
        return Err(Error::new("This turn is no longer active."));
    }
    let mut request = if used.args.is_object() { used.args.clone() } else { json!({}) };
    request.put("allowFreeform", !used.args.no("allowCustom"));
    // What cancels the wait is the call's own: a request can't say so.
    request.drop_field("signal");
    let titled = request.text("question").is_some_and(|question| !question.trim().is_empty());
    if !titled && request.at("questions").as_array().is_none_or(|questions| questions.len() < 2) {
        return Err(Error::new("Give a question, or two or more questions."));
    }
    Ok(request)
}

/// What the bot is told of an answer (`{ answer, answers? }`): the answer, or for a card of several
/// questions each answer under its question's key together with the text that was read.
fn finish(reply: &Value) -> Answer {
    if reply.truthy("answers") {
        return Answer::Text(js::stringify(&json!({"answers": reply.at("answers"), "text": reply.at("answer")})));
    }
    Answer::Text(reply.text("answer").unwrap_or_default().to_owned())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bk_core::{Asking, Begin, Headless, Item, OWNER, Opening, Responder, Stage};
    use bk_state::{Bot, Chat, Doc, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        turn: Arc<Turn>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        _dir: tempfile::TempDir,
    }

    fn map(base: Value, more: Value) -> bk_base::Map {
        let mut fields = base.as_object().cloned().unwrap_or_default();
        fields.extend(more.as_object().cloned().unwrap_or_default());
        fields
    }

    /// A headless workspace with one chat and one run, and the run's turn the chat's live one.
    fn world(chat: Value, run: Value) -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        let turn = Turn::new(&ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "pip".into(), ..Begin::default() });
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat::from_map(map(json!({"id": "c1", "botId": "pip", "title": "Chat", "time": 1}), chat)));
            state.add_run(Run::from_map(map(json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 10, "status": "Working"}), run)));
            assert!(ws.active.begin(&mut state, &turn));
        }
        let mut registry = Registry::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = events.clone();
        crate::tools::install(
            &ws,
            &mut registry,
            Arc::new(std::sync::Mutex::new(bk_credentials::recipients::RecipientGrants::new(None, None, None))),
            Arc::new(bk_secure::inputs::SecureInputs::new()),
            move |_, turn, event| {
                assert_eq!(turn.run_id, "r1");
                recorded.lock().unwrap().push(event.clone());
            },
        );
        ws.set_registry(registry);
        World { ws, turn, events, _dir: dir }
    }

    fn plain() -> World {
        world(json!({}), json!({}))
    }

    fn used(world: &World, args: Value) -> Use {
        Use { ws: world.ws.clone(), turn: world.turn.clone(), call_id: "call-1".into(), args, cancel: world.turn.cancel.child_token() }
    }

    fn the_tool(world: &World) -> Tool {
        let tools = AskPerson.tools(&world.ws, &world.turn);
        assert_eq!(tools.len(), 1);
        tools.into_iter().next().expect("the tool")
    }

    fn text(answer: Answer) -> String {
        match answer {
            Answer::Text(text) => text,
            other => panic!("expected text, got {other:?}"),
        }
    }

    /// The first card to appear, or the one after `seen` of them.
    async fn card(world: &World, seen: usize) -> Value {
        for _ in 0..400 {
            let views = world.ws.asks.views();
            if views.len() > seen {
                return views[seen].clone();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no card was raised");
    }

    fn person() -> Responder {
        Responder { person: OWNER.into(), device: None, local: true, human: true }
    }

    fn answer(world: &World, card: &Value, reply: Value) {
        world.ws.asks.respond(&world.ws, card.text("id").expect("a card id"), reply, &person()).expect("an accepted answer");
    }

    /// Answers a group's card with one response per request, as the app sends them.
    fn submit(world: &World, card: &Value, responses: Vec<(usize, Value)>) -> Result<Value> {
        let id = card.text("id").expect("a card id");
        let items = card.at("group").list("items");
        let responses: Vec<Value> = responses
            .into_iter()
            .map(|(at, mut response)| {
                response.put("requestId", items[at].at("id").clone());
                response.put("action", "answer");
                response
            })
            .collect();
        let body = json!({"action": "submitGroup", "groupId": id, "submissionId": "s1", "revision": card.at("group").at("revision"), "responses": responses});
        world.ws.asks.respond(&world.ws, id, body, &person())
    }

    /// What the bot is told when `args` is asked alone and the person replies with `reply`.
    async fn alone(world: &World, args: Value, reply: Value) -> Result<String> {
        let (tool, call) = (the_tool(world), used(world, args));
        let asked = tokio::spawn(async move { tool.run(call).await });
        let shown = card(world, 0).await;
        answer(world, &shown, reply);
        asked.await.expect("the call ends").map(text)
    }

    /// What the bot is told of each of `calls`, prepared as one stage, when the person answers `responses`.
    async fn grouped(world: &World, calls: Vec<Value>, responses: Vec<(usize, Value)>) -> Vec<String> {
        let tool = the_tool(world);
        let mut prepared = Vec::new();
        for args in calls {
            prepared.push(tool.prepare(used(world, args)).expect("preparable").await.expect("a prepared call"));
        }
        let items = prepared.iter().map(|item| Item { permission: item.permission, request: item.request.clone() }).collect();
        let (ws, turn) = (world.ws.clone(), world.turn.clone());
        let staged = tokio::spawn(async move { ws.asks.stage(&ws, &turn, items, Stage::default()).await });
        let shown = card(world, 0).await;
        assert!(shown.truthy("group"), "several questions are one card");
        submit(world, &shown, responses).expect("an accepted group");
        let decisions = staged.await.expect("the stage ends").expect("answers");
        let mut told = Vec::new();
        for (item, decision) in prepared.iter().zip(decisions) {
            told.push(text((item.finish)(decision).await.expect("a finished call")));
        }
        told
    }

    #[test]
    fn it_is_the_help_tool_that_asks_on_a_shared_card() {
        let world = plain();
        let tool = the_tool(&world);
        assert_eq!((tool.name.as_str(), tool.family), ("ask_person", Some("help")));
        assert_eq!(tool.description, ASK_PERSON_DESCRIPTION);
        assert_eq!(tool.parameters, ask_person_parameters());
        assert_eq!(tool.about.get(INTERACTION_SCOPE), Some(&json!("question")));
        assert_eq!(world.ws.registry().tool_sources().len(), 1);
    }

    #[tokio::test]
    async fn a_refusing_wrapper_stops_both_paths_before_a_card_can_appear() {
        let world = plain();
        let tool = the_tool(&world).wrap(|_, _| Box::pin(async { Err(Error::new("disabled by policy")) }));
        let make = || used(&world, json!({"question":"Is it ready?"}));
        assert_eq!(tool.run(make()).await.unwrap_err().message(), "disabled by policy");
        let refusal = tool.prepare(make()).unwrap().await.err().expect("the same wrapper refuses the group");
        assert_eq!(refusal.message(), "disabled by policy");
        assert!(world.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn wrappers_resume_once_with_the_same_arguments_and_are_dropped_with_the_card() {
        let world = plain();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let tool = the_tool(&world).wrap(move |mut used, inner| {
            let log = log.clone();
            Box::pin(async move {
                log.lock().unwrap().push("before");
                used.args.put("question", "Verified question?");
                let answer = inner(used).await?;
                log.lock().unwrap().push("after");
                Ok(answer)
            })
        });
        let make = || tool.prepare(used(&world, json!({"question":"Original?"}))).unwrap();
        let prepared = make().await.unwrap();
        assert_eq!(prepared.request["question"], "Verified question?");
        assert_eq!(*seen.lock().unwrap(), ["before"]);
        assert_eq!(text((prepared.finish)(json!({"answer":"yes"})).await.unwrap()), "yes");
        assert!((prepared.finish)(json!({"answer":"again"})).await.is_err());
        assert_eq!(*seen.lock().unwrap(), ["before", "after"]);
        let stopped = make().await.unwrap();
        world.turn.cancel.cancel();
        assert!((stopped.finish)(json!({"answer":"too late"})).await.is_err());
        assert_eq!(*seen.lock().unwrap(), ["before", "after", "before"]);
    }

    #[tokio::test]
    async fn the_tool_call_bridge_groups_real_questions_and_dropping_it_withdraws_the_card() {
        let world = plain();
        let tools = Arc::new(bk_tools::tools::Tools::new(&world.ws));
        let offered = [the_tool(&world)];
        let bridge = bk_tools::bridge::bridge_tools(&world.ws, &tools, &world.turn, "pip", &offered, &offered)
            .into_iter()
            .find(|tool| tool.name == "tool_call")
            .unwrap();
        let call = || {
            bridge.run(used(
                &world,
                json!({"calls":[
                    {"name":"ask_person","args":{"question":"Color?"}},
                    {"name":"ask_person","args":{"question":"Size?"}}
                ]}),
            ))
        };
        let pending = tokio::spawn(call());
        let shown = card(&world, 0).await;
        assert_eq!(shown.at("group").list("items").len(), 2);
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());
        assert!(world.ws.asks.views().is_empty());
        assert!(submit(&world, &shown, vec![(0, json!({"value":"blue"})), (1, json!({"value":"small"}))]).is_err());
        assert!(world.events.lock().unwrap().is_empty());
        let pending = tokio::spawn(call());
        let shown = card(&world, 0).await;
        submit(&world, &shown, vec![(1, json!({"value":"small"})), (0, json!({"value":"blue"}))]).unwrap();
        let Answer::Json(results) = pending.await.unwrap().unwrap() else { panic!("batch results") };
        assert_eq!(results["results"][0]["result"], "blue");
        assert_eq!(results["results"][1]["result"], "small");
        let events = world.events.lock().unwrap();
        assert_eq!(events.len(), 4);
        for (pair, (question, answer)) in events.as_chunks::<2>().0.iter().zip([("Color?", "blue"), ("Size?", "small")]) {
            assert_eq!(pair[0]["type"], "tool.execution_start");
            assert_eq!(pair[0]["data"]["arguments"]["question"], question);
            assert_eq!(pair[1]["type"], "tool.execution_complete");
            assert_eq!(pair[1]["data"]["success"], true);
            assert_eq!(pair[1]["data"]["result"]["content"], answer);
            let id = pair[0]["data"]["toolCallId"].as_str().unwrap();
            assert!(id.starts_with("tc_"));
            for event in pair {
                assert_eq!(event["data"]["toolCallId"], id);
                assert_eq!(event["data"]["toolName"], ASK_PERSON);
                assert_eq!(event["data"]["via"], "tool_call");
            }
        }
        assert_ne!(events[0]["data"]["toolCallId"], events[2]["data"]["toolCallId"]);
    }

    #[test]
    fn it_is_left_out_where_nobody_can_answer() {
        for (chat, run) in [(json!({"helper": true}), json!({})), (json!({"channel": true}), json!({})), (json!({}), json!({"panelId": "p1"}))] {
            let world = world(chat, run);
            assert!(AskPerson.tools(&world.ws, &world.turn).is_empty());
        }
        // A turn whose run is not there has nobody to ask either.
        let world = plain();
        let orphan = Turn::new(&world.ws, Begin { chat_id: "c1".into(), run_id: "gone".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(AskPerson.tools(&world.ws, &orphan).is_empty());
        assert_eq!(AskPerson.tools(&world.ws, &world.turn).len(), 1);
    }

    #[tokio::test]
    async fn a_plain_question_gets_the_picked_choice() {
        let world = plain();
        let (tool, call) =
            (the_tool(&world), used(&world, json!({"question": "Ship it?", "options": [{"label": "Yes", "recommended": true}, "No"], "allowCustom": false})));
        let asked = tokio::spawn(async move { tool.run(call).await });
        let shown = card(&world, 0).await;
        assert_eq!(shown.text("title"), Some("Ship it?"));
        assert_eq!(shown.texts("choices"), ["Yes", "No"]);
        assert_eq!(shown.flag("freeform"), Some(false));
        answer(&world, &shown, json!({"action": "answer", "value": "Yes"}));
        assert_eq!(text(asked.await.unwrap().unwrap()), "Yes");
        assert!(world.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn several_questions_give_each_answer_and_the_text_read() {
        let world = plain();
        let args = json!({"questions": [{"id": "env", "prompt": "Where?", "options": ["Staging", "Prod"], "allowCustom": false}, {"id": "when", "prompt": "When?", "skippable": true}]});
        let told = alone(&world, args, json!({"action": "answer", "answers": {"env": "Prod"}})).await.unwrap();
        let told: Value = serde_json::from_str(&told).expect("JSON for the bot");
        assert_eq!(told.at("answers"), &json!({"env": "Prod"}));
        assert_eq!(told.text("text"), Some("Q: Where?\nA: Prod\n\nQ: When?\nA: (skipped)"));
        assert_eq!(told.as_object().map(|fields| fields.keys().cloned().collect::<Vec<_>>()), Some(vec!["answers".to_owned(), "text".to_owned()]));
    }

    #[tokio::test]
    async fn a_question_asked_in_a_group_is_answered_as_if_asked_alone() {
        let single = json!({"question": "Ship it?", "options": ["Yes", "No"]});
        let several =
            json!({"questions": [{"id": "env", "prompt": "Where?", "options": ["Staging", "Prod"]}, {"id": "when", "prompt": "When?", "skippable": true}]});
        let (picked, typed) = (json!({"action": "answer", "value": "No"}), json!({"action": "answer", "answers": {"env": "Prod"}}));

        let one = alone(&plain(), single.clone(), picked.clone()).await.unwrap();
        let many = alone(&plain(), several.clone(), typed.clone()).await.unwrap();

        let told = grouped(&plain(), vec![single, several], vec![(0, picked), (1, typed)]).await;
        assert_eq!(told, [one, many]);
    }

    #[tokio::test]
    async fn a_group_tells_each_call_its_own_answer_in_the_order_asked() {
        let world = plain();
        let calls: Vec<Value> =
            ["A", "B", "C"].iter().map(|name| json!({"question": format!("Pick {name}"), "options": [format!("{name}1"), format!("{name}2")]})).collect();
        // The card takes its responses in any order: each still goes to its own call.
        let responses = vec![(2, json!({"value": "C2"})), (0, json!({"value": "A1"})), (1, json!({"value": "B2"}))];
        assert_eq!(grouped(&world, calls, responses).await, ["A1", "B2", "C2"]);
    }

    #[tokio::test]
    async fn a_prepared_call_has_what_the_card_asks_and_nothing_more() {
        let world = plain();
        let args = json!({"question": "Ship it?", "allowCustom": false, "signal": true, "options": ["Yes"]});
        let prepared = prepare(used(&world, args.clone())).unwrap();
        assert!(!prepared.permission && prepared.binding.is_none() && prepared.validate.is_none());
        assert!(!prepared.request.has("signal"));
        assert_eq!(prepared.request.flag("allowFreeform"), Some(false));
        assert_eq!(prepared.request.text("question"), Some("Ship it?"));
        let allowed = prepare(used(&world, json!({"question": "Ship it?"}))).unwrap();
        assert_eq!(allowed.request.flag("allowFreeform"), Some(true));
    }

    #[tokio::test]
    async fn a_question_that_hides_what_it_is_for_is_asked_alone_on_its_own_card() {
        let world = plain();
        let items = vec![
            Item { permission: false, request: prepare(used(&world, json!({"question": "What is the password?"}))).unwrap().request },
            Item { permission: false, request: prepare(used(&world, json!({"question": "Which color?", "options": ["Red"]}))).unwrap().request },
        ];
        let (ws, turn) = (world.ws.clone(), world.turn.clone());
        let staged = tokio::spawn(async move { ws.asks.stage(&ws, &turn, items, Stage::default()).await });
        let first = card(&world, 0).await;
        assert!(!first.truthy("group"));
        assert_eq!(first.text("title"), Some("What is the password?"));
        answer(&world, &first, json!({"action": "answer", "value": "hunter2"}));
        let second = card(&world, 0).await;
        assert!(!second.truthy("group"));
        assert_eq!(second.text("title"), Some("Which color?"));
        answer(&world, &second, json!({"action": "answer", "value": "Red"}));
        let answers = staged.await.unwrap().unwrap();
        assert_eq!(answers.iter().map(|reply| reply.text("answer")).collect::<Vec<_>>(), [Some("hunter2"), Some("Red")]);
    }

    #[tokio::test]
    async fn a_call_without_a_question_is_refused_before_anything_is_asked() {
        let world = plain();
        for args in [json!({}), json!({"question": "  "}), json!({"options": ["Yes"]}), json!({"questions": [{"prompt": "Only one?"}]}), Value::Null] {
            let refused = the_tool(&world).run(used(&world, args.clone())).await;
            assert_eq!(refused.unwrap_err().message(), "Give a question, or two or more questions.");
            assert_eq!(
                prepare(used(&world, args)).err().map(|error| error.message().to_owned()).as_deref(),
                Some("Give a question, or two or more questions.")
            );
        }
        assert!(world.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn a_turn_that_has_ended_asks_nothing() {
        let stopped = plain();
        let tool_of_stopped = the_tool(&stopped);
        stopped.turn.state().stopped = true;
        let refused = tool_of_stopped.run(used(&stopped, json!({"question": "Still there?"}))).await;
        assert_eq!(refused.unwrap_err().message(), "This turn is no longer active.");
        assert!(prepare(used(&stopped, json!({"question": "Still there?"}))).is_err());

        let ended = plain();
        ended.turn.state().ended = true;
        assert_eq!(
            prepare(used(&ended, json!({"question": "Still there?"}))).err().map(|error| error.message().to_owned()).as_deref(),
            Some("This turn is no longer active.")
        );

        // A turn that is not the chat's, and is no worker's either, is not live.
        let world = plain();
        let other = Turn::new(&world.ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "pip".into(), ..Begin::default() });
        let call = Use { turn: other, ..used(&world, json!({"question": "Who?"})) };
        assert!(prepare(call).is_err());

        let closing = plain();
        closing.ws.closing().cancel();
        assert!(prepare(used(&closing, json!({"question": "Closing?"}))).is_err());
        assert!(closing.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn dismissing_the_card_is_the_persons_no_and_ends_the_call() {
        let world = plain();
        let refused = alone(&world, json!({"question": "Ship it?"}), json!({"action": "cancel"})).await;
        assert_eq!(refused.unwrap_err().message(), "The user dismissed the question.");
        assert!(world.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn stopping_the_call_takes_its_card_away() {
        let world = plain();
        let (tool, call) = (the_tool(&world), used(&world, json!({"question": "Ship it?"})));
        let cancel = call.cancel.clone();
        let asked = tokio::spawn(async move { tool.run(call).await });
        card(&world, 0).await;
        cancel.cancel();
        assert_eq!(asked.await.unwrap().unwrap_err().message(), "The user dismissed the question.");
        assert!(world.ws.asks.views().is_empty());

        // The turn itself stopping ends the wait the same way.
        let world = plain();
        let (tool, call) = (the_tool(&world), used(&world, json!({"question": "Ship it?"})));
        let asked = tokio::spawn(async move { tool.run(call).await });
        card(&world, 0).await;
        world.turn.cancel.cancel();
        assert!(asked.await.unwrap().is_err());
        assert!(world.ws.asks.views().is_empty());
    }

    #[tokio::test]
    async fn a_group_that_is_stopped_gives_its_calls_nothing_to_finish() {
        let world = plain();
        let prepared: Vec<Prepared> = ["One?", "Two?"].iter().map(|question| prepare(used(&world, json!({"question": question}))).unwrap()).collect();
        let items = prepared.iter().map(|item| Item { permission: item.permission, request: item.request.clone() }).collect();
        let cancel = CancellationToken::new();
        let (ws, turn, stage) = (world.ws.clone(), world.turn.clone(), Stage { cancel: cancel.clone(), ..Stage::default() });
        let staged = tokio::spawn(async move { ws.asks.stage(&ws, &turn, items, stage).await });
        let shown = card(&world, 0).await;
        assert!(shown.truthy("group"));
        cancel.cancel();
        assert!(staged.await.unwrap().is_err());
        assert!(world.ws.asks.views().is_empty());
    }

    /// Runs `act` while another thread has the state and then looks at the cards, as whoever shows a chat does.
    fn beside_a_look_at_the_cards<T: Send + 'static>(world: &World, act: impl FnOnce(&Arc<Workspace>) -> T + Send + 'static) -> T {
        let (has, had) = std::sync::mpsc::channel();
        let (tell, told) = std::sync::mpsc::channel();
        let ws = world.ws.clone();
        std::thread::spawn(move || {
            let _state = ws.write();
            has.send(()).expect("the other thread");
            // Long enough for `act` to come to where it asks for the state.
            std::thread::sleep(Duration::from_millis(150));
            ws.asks.views()
        });
        had.recv().expect("the other thread");
        let ws = world.ws.clone();
        std::thread::spawn(move || tell.send(act(&ws)));
        told.recv_timeout(Duration::from_secs(20)).expect("the two wait for each other")
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_answer_and_a_look_at_the_cards_do_not_wait_for_each_other() {
        let world = plain();
        let items = ["Which color?", "Which size?"].map(|question| Item { permission: false, request: json!({"question": question, "choices": ["A", "B"]}) });
        // As the check of a connector's call: it asks the state whether the call may still be made.
        let ws = world.ws.clone();
        let stage = Stage { validate: Some(Arc::new(move || ws.read().chat("c1").map(drop).ok_or_else(|| Error::new("gone")))), ..Stage::default() };
        let (ws, turn) = (world.ws.clone(), world.turn.clone());
        let staged = tokio::spawn(async move { ws.asks.stage(&ws, &turn, items.into(), stage).await });
        let shown = card(&world, 0).await;
        let respond = |body: Value| {
            let id = shown.text("id").expect("a card id").to_owned();
            beside_a_look_at_the_cards(&world, move |ws| ws.asks.respond(ws, &id, body, &person()))
        };
        let (id, items) = (shown.at("id"), shown.at("group").list("items"));
        let picked = json!({
            "action": "draftGroup", "groupId": id, "revision": shown.at("group").at("revision"), "requestId": items[0].at("id"), "stepId": "", "indices": [1],
            "skipped": false,
        });
        respond(picked).expect("a kept choice");
        let revision = card(&world, 0).await.at("group").at("revision").clone();
        let responses: Vec<Value> = items.iter().map(|item| json!({"requestId": item.at("id"), "action": "answer", "value": "A"})).collect();
        respond(json!({"action": "submitGroup", "groupId": id, "submissionId": "s1", "revision": revision, "responses": responses}))
            .expect("an accepted group");
        assert_eq!(staged.await.expect("the stage ends").expect("answers").len(), 2);

        // A card that only the owner answers: whether another computer sent the work is asked of the state.
        let (ws, turn) = (world.ws.clone(), world.turn.clone());
        let view = map(json!({"kind": "permission", "title": "Run it?", "ownerOnly": true}), json!({}));
        let asking = Asking { chat: "c1".into(), bot: "pip".into(), turn: Some(turn.clone()), view, cancel: turn.cancel.child_token(), ..Asking::default() };
        let asked = tokio::spawn(async move { ws.asks.approval(&ws, asking).await });
        let id = card(&world, 0).await.text("id").expect("a card id").to_owned();
        beside_a_look_at_the_cards(&world, move |ws| ws.asks.respond(ws, &id, json!({"action": "approve"}), &person())).expect("an accepted answer");
        assert_eq!(asked.await.expect("the request ends").text("action"), Some("approve"));
    }
}
