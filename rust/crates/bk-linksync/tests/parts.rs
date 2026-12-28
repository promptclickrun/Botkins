//! The parts are made again as far as something changed. Whatever happens, they are what they would
//! be if all of them were made from nothing.

mod common;

use std::{collections::HashSet, sync::Arc};

use bk_base::{Json, Value, json};
use bk_core::{Following, Responder};
use bk_linksync::{
    parts::Parts,
    side::{Principal, Side},
    views::{Look, Views, compact_run},
};
use bk_state::Run;
use bk_team::filter::owner_parts;
use common::{
    Desk, build, fresh,
    host::{Host, Scripted, furnish, open_with, says, start},
};
use tokio::sync::Semaphore;

struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % limit
    }
}

/// The text of each part, without what only tells one build from another.
fn shown(parts: &Parts) -> Vec<(String, Value)> {
    let mut all: Vec<(String, Value)> = parts.held.iter().map(|(name, part)| (name.clone(), serde_json::from_str(&part.json).unwrap())).collect();
    for (chat, text) in &parts.texts {
        all.push((format!("text:{chat}"), json!([text.stream, text.thinking, text.boundary, text.run])));
    }
    for (chat, reasoning) in &parts.reasoning {
        all.push((format!("reasoning:{chat}"), (*reasoning.snapshot).clone()));
    }
    all.sort_by(|a, b| a.0.cmp(&b.0));
    all
}

async fn compare(kept: &mut Parts, following: &mut Following, host: &Host, desk: &Desk, watching: &[&str], after: &str) {
    // Turns go on meanwhile. What came between the two builds is told with the next marks, and
    // nothing else may make them the same.
    for attempt in 0.. {
        let marks = host.ws.notices.take_all(following);
        build(kept, host, desk, marks, watching);
        let (one, other) = (shown(kept), shown(&fresh(host, desk, watching)));
        if one == other {
            return;
        }
        if attempt < 25 {
            tokio::time::sleep(std::time::Duration::from_millis(4)).await;
            continue;
        }
        for (one, other) in one.iter().zip(&other) {
            assert_eq!(one, other, "after {after}");
        }
        assert_eq!(one.len(), other.len(), "after {after}");
    }
}

/// What the owner's device without admin mode, and one with it that follows thoughts apart, are sent of the parts. It is what
/// the rules of the team give of all of them.
fn compare_cuts(views: &mut Views, parts: &mut Parts, desk: &Desk, watching: &[&str], after: &str) {
    let watching: Vec<String> = watching.iter().map(|id| (*id).to_owned()).collect();
    let mut all = parts.values.clone();
    all.extend(parts.watched.clone());
    let all = Value::Object(all);
    let records = parts.space_records().map(<[Value]>::to_vec);
    for admin in [false, true] {
        let principal = Principal::owner(admin);
        let look = Look { principal: &principal, watching: &watching, reasoning_watch: &[], quiet: false, reasoning: admin, light: false };
        let mut expected = all.clone();
        if !admin {
            desk.with_extra(records.as_deref(), "owner", &mut |extra| expected = owner_parts(&all, &desk.team(), extra));
        }
        let names = parts.names(&watching);
        let view = views.cut(parts, desk, &look).expect("a cut");
        for name in names {
            let wanted = expected.get(&name).map(|value| if admin && name.starts_with("run:") { compact_run(value, false) } else { value.clone() });
            let wanted = wanted.map(|value| serde_json::from_str::<Value>(&bk_base::js::stringify(&value)).unwrap());
            let got = view.parts.get(&name).map(|part| serde_json::from_str::<Value>(&part.json).unwrap());
            assert_eq!(got, wanted, "{name}, admin mode {admin}, after {after}");
        }
        // The rows that are told of by their changes are the ones of the list.
        let chats = &view.parts["chats"];
        assert_eq!(*chats.json, *chats.chats().expect("its rows").whole());
    }
}

fn delta(message: &str, text: &str) -> (&'static str, Value) {
    ("assistant.message_delta", json!({"messageId": message, "deltaContent": text}))
}

fn card(id: &str) -> Value {
    json!({"surfaceId": id, "createdAt": 5, "components": [
        {"id": "root", "component": "Column", "children": ["ok"]},
        {"id": "ok", "component": "Button", "child": "label", "action": {"event": {"name": "approve"}}},
        {"id": "label", "component": "Text", "text": "Approve"},
    ]})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parts_that_are_kept_are_what_a_fresh_build_gives() {
    const CHATS: [&str; 6] = ["a", "b", "c", "d", "e", "f"];
    // How many rows had something that waits for the person, and a model that was kept.
    let (mut asking, mut keeping) = (0, 0);
    for seed in 1..=8 {
        let folder = tempfile::tempdir().unwrap();
        let gate = Arc::new(Semaphore::new(0));
        let held = gate.clone();
        let host = start(folder.path(), &CHATS, move |_, prompt| {
            let mut events = vec![
                ("assistant.reasoning_delta", json!({"reasoningId": "r1", "deltaContent": "I should look. "})),
                ("assistant.reasoning_delta", json!({"reasoningId": "r1", "deltaContent": "Then answer."})),
                delta("1", "Let me look."),
                ("tool.execution_start", json!({"toolCallId": "t1", "toolName": "shell", "arguments": {"command": "ls"}})),
                ("tool.execution_complete", json!({"toolCallId": "t1", "success": true, "result": {"content": "a.txt"}})),
                delta("2", "There is one"),
                ("session.usage_info", json!({"currentTokens": 100, "tokenLimit": 1000})),
            ];
            if prompt.contains("quick") {
                events.truncate(3);
                return says("Let me look.").after(events);
            }
            says("There is one file.").after(events).when(&held)
        });
        let desk = Desk::default();
        let mut following = host.ws.notices.follow();
        let mut kept = Parts::new("e".into(), common::inbox(&host.ws));
        let mut views = Views::default();
        let mut random = Random(seed);
        compare(&mut kept, &mut following, &host, &desk, &["a"], "the start").await;
        for step in 0..90 {
            let id = CHATS[random.below(CHATS.len())];
            let what = random.below(14);
            let there = host.ws.read().chat(id).is_some();
            let watching: Vec<&str> = CHATS.iter().copied().filter(|_| random.below(2) == 0).collect();
            match what {
                0..=2 if there => drop(host.send_with(id, &format!("work {step}"), json!({"delivery": "queue"}))),
                3 if there => drop(host.send_with(id, &format!("quick {step}"), json!({"delivery": "queue"}))),
                4 | 5 => gate.add_permits(1),
                6 if there => drop(host.ws.engine().stop(&host.ws, id, bk_base::Map::new()).await),
                7 if there => {
                    let mut state = host.ws.write();
                    let chat = state.chat_mut(id).unwrap();
                    // Somebody else's chat, which the owner sees nothing of.
                    match random.below(4) {
                        0 => chat.extra.insert("createdBy".into(), "m1".into()),
                        _ => chat.extra.shift_remove("createdBy"),
                    };
                    chat.title = Some(format!("Title {step}"));
                    chat.pinned = Some(random.below(2) == 0);
                    // A routine's chat, which keeps the model its bot had while routines have none of their own.
                    if random.below(2) == 0 {
                        chat.schedules = Some(vec![json!({"id": "r1", "routine": true, "enabled": false})]);
                        chat.extra.insert("botModel".into(), json!({"provider": "codex", "model": format!("kept {}", random.below(2))}));
                    }
                }
                8 if there => {
                    // A card in a message, or one that is answered.
                    let mut state = host.ws.write();
                    let chat = state.chat_mut(id).unwrap();
                    let at = chat.messages.len().saturating_sub(1);
                    if let Some(message) = chat.messages.get_mut(at) {
                        if message.extra.contains_key("a2uiSurfaces") {
                            message.extra.shift_remove("a2uiSurfaces");
                        } else {
                            message.extra.insert("a2uiSurfaces".into(), json!([card(&format!("s{step}"))]));
                        }
                    }
                }
                9 => {
                    // A card of a turn's own.
                    let mut state = host.ws.write();
                    let runs = state.runs().len();
                    if runs > 0 {
                        let run = state.runs()[random.below(runs)].id.clone();
                        let run = state.run_mut(&run).unwrap();
                        run.extra.insert("a2uiSurfaces".into(), json!([card(&format!("r{step}"))]));
                    }
                }
                10 => {
                    let mut state = host.ws.write();
                    state.settings_mut()["chatDisplay"] = json!({"step": step});
                    state.settings_mut()["routineModel"] = [Value::Null, json!({"provider": "codex", "model": "routines"})][random.below(2)].clone();
                }
                11 => {
                    let mut state = host.ws.write();
                    state.bot_mut("ada").unwrap().name = format!("Ada {step}");
                }
                12 if there && random.below(3) == 0 => drop(host.engine.delete_chat(&host.ws, id).await),
                13 => desk.change(json!({"members": [], "groups": [], "roles": [], "chats": {id: ["m1"]},
                    "views": {"owner": {"chatSections": {"list": [{"id": "s1", "name": "Garden"}], "of": {id: "s1"}}, "messagePins": {id: [{"index": 0}]}}}})),
                _ => tokio::time::sleep(std::time::Duration::from_millis(3)).await,
            }
            let after = format!("step {step} ({what} on {id}) of seed {seed}");
            compare(&mut kept, &mut following, &host, &desk, &watching, &after).await;
            compare_cuts(&mut views, &mut kept, &desk, &watching, &after);
            for row in kept.values["chats"].as_array().unwrap() {
                asking += usize::from(!row.list("inboxActions").is_empty());
                keeping += usize::from(row.truthy("modelKept"));
            }
        }
        gate.add_permits(1000);
        host.quiet().await;
        compare(&mut kept, &mut following, &host, &desk, &CHATS, "the end").await;
    }
    assert!(asking > 0 && keeping > 0, "nothing was compared of what waits for the person ({asking}) or of a kept model ({keeping})");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_link_is_told_of_the_spaces_the_parts_are_made_of() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Hello."));
    host.ws.write().docs_mut(bk_state::Docs::Spaces).push(json!({"id": "s1", "rev": 3}));
    let desk = Desk::default();
    fresh(&host, &desk, &[]);
    assert_eq!(desk.spaces.lock().first().map(|space| space["rev"].clone()), Some(json!(3)), "a space shared by link would keep its old copy");
}

/// While the parts are made everyone else waits for the state, and most messages are on disk.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bot_or_a_setting_that_changes_reads_no_messages() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a", "b"], |_, _| says("Hello."));
    {
        let mut state = host.ws.write();
        // An old card still asks for something, and all that came since is looked through for the person's next prompt.
        let chat = state.chat_mut("a").unwrap();
        for at in 0..400 {
            let mut line = json!({"role": "assistant", "text": format!("Line {at}"), "time": at + 1});
            if at == 0 {
                line["a2uiSurfaces"] = json!([card("s1")]);
            }
            chat.messages.push(serde_json::from_value(line).unwrap());
        }
        // A routine's chat that keeps the model its bot had, until routines have one of their own.
        let chat = state.chat_mut("b").unwrap();
        chat.schedules = Some(vec![json!({"id": "r1", "routine": true, "enabled": false})]);
        chat.extra.insert("botModel".into(), json!({"provider": "p", "model": "one"}));
    }
    let rest = async || {
        host.ws.store().flush().await.unwrap();
        assert!(!host.ws.store().rest(&HashSet::new()), "only the last messages of a chat stay in memory");
    };
    let row = |parts: &Parts, id: &str| parts.values["chats"].as_array().unwrap().iter().find(|row| row.text("id") == Some(id)).cloned().unwrap();
    let desk = Desk::default();
    // The cards of what was said before the start are read from disk.
    rest().await;
    let mut kept = fresh(&host, &desk, &[]);
    let mut following = host.ws.notices.follow();
    let before = [row(&kept, "a"), row(&kept, "b")];
    assert_eq!((before[0].list("inboxActions").len(), before[1].at("modelKept")), (1, &json!(true)), "{before:?}");

    rest().await;
    let reads = host.ws.store().message_page_reads();
    host.ws.write().bot_mut("ada").unwrap().name = "Ada the second".into();
    host.ws.write().settings_mut()["chatDisplay"] = json!({"step": 1});
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &[]);
    assert_eq!([row(&kept, "a"), row(&kept, "b")], before);
    assert_eq!(host.ws.store().message_page_reads(), reads, "messages were read from disk again");

    host.ws.write().settings_mut()["routineModel"] = json!({"provider": "p", "model": "two"});
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &[]);
    assert_eq!(row(&kept, "b").at("modelKept"), &Value::Null, "the routines' own model is what the chat answers with now");
    assert_eq!(shown(&kept), shown(&fresh(&host, &desk, &[])));

    // The chat itself changes. Its row is made anew, and what the person said since the card is far back.
    rest().await;
    let (reads, held) = (host.ws.store().message_page_reads(), host.ws.store().message_page_reads_held());
    host.ws.write().chat_mut("a").unwrap().title = Some("Another".into());
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &[]);
    assert!(host.ws.store().message_page_reads() > reads, "the messages came from disk");
    assert_eq!(host.ws.store().message_page_reads_held(), held, "everyone waited while the messages were read");
    assert_eq!(row(&kept, "a").at("inboxActions"), before[0].at("inboxActions"));
    assert_eq!(shown(&kept), shown(&fresh(&host, &desk, &[])));
}

/// After a start everything is looked at. In a workspace with thousands of chats and turns that takes longer than anybody
/// should wait, so it is made of the state as it is then, and nobody waits for it. The same goes for a field that changes later,
/// but for what a bot writes just now: that is taken with the messages.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nobody_waits_for_the_fields_or_for_the_first_time_everything_is_made() {
    type Asked = Arc<parking_lot::Mutex<Vec<(&'static str, bool)>>>;
    fn field(registry: &mut bk_core::Registry, asked: &Asked, name: &'static str, from: &'static [&'static str]) {
        let asked = asked.clone();
        registry.show(name, from, move |_, state| {
            asked.lock().push((name, bk_state::Store::is_held()));
            state.chats().len().into()
        });
    }
    let folder = tempfile::tempdir().unwrap();
    let asked = Asked::default();
    let fields = asked.clone();
    let host = open_with(folder.path(), &Scripted::new(|_, _| says("Hello.")), move |_, registry| {
        field(registry, &fields, "workflows", &["settings"]);
        field(registry, &fields, "emotes", &["emotes", "live"]);
    });
    let names: Vec<String> = (0..40).map(|at| format!("c{at}")).collect();
    let host = furnish(host, &names.iter().map(String::as_str).collect::<Vec<_>>());
    let desk = Desk::default();
    let mut following = host.ws.notices.follow();

    #[cfg(debug_assertions)]
    let before = host.ws.store().holds();
    let mut kept = fresh(&host, &desk, &["c3"]);
    assert_eq!(std::mem::take(&mut *asked.lock()), [("workflows", false), ("emotes", false)]);
    #[cfg(debug_assertions)]
    {
        let fields = host.ws.registry().shown().len() as u64;
        let holds = host.ws.store().holds() - before;
        assert!(holds < fields + 20, "{holds} looks for {fields} fields: some for each of the 40 chats");
    }

    host.ws.write().settings_mut()["chatDisplay"] = json!({"step": 1});
    host.ws.mark("live");
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["c3"]);
    assert_eq!(std::mem::take(&mut *asked.lock()), [("emotes", true), ("workflows", false)]);
    assert_eq!(shown(&kept), shown(&fresh(&host, &desk, &["c3"])));
}

/// A bot that asks stands still until it is answered, so its question is in the very next parts, and it is gone from the ones
/// after the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_question_is_in_the_next_parts_and_gone_after_its_answer() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Hello."));
    let desk = Desk::default();
    let mut following = host.ws.notices.follow();
    let mut kept = fresh(&host, &desk, &["a"]);
    let mut waiting = || {
        build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
        let live: Value = serde_json::from_str(&kept.held["live"].json).unwrap();
        live["requests"].as_array().unwrap().iter().map(|request| request["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    assert!(waiting().is_empty());

    let question = json!({"kind": "question", "chatId": "a", "botId": "ada", "title": "Which one?", "choices": ["This", "That"]});
    let first = host.ws.asks.guest_ask(&host.ws, question.as_object().unwrap().clone());
    assert_eq!(waiting(), [first.as_str()], "nobody would see the question");
    let second = host.ws.asks.guest_ask(&host.ws, question.as_object().unwrap().clone());
    assert_eq!(waiting(), [first.as_str(), second.as_str()]);

    host.ws.asks.respond(&host.ws, &first, json!({"action": "answer", "value": "This"}), &Responder { local: true, human: true, ..Responder::host() }).unwrap();
    assert_eq!(waiting(), [second.as_str()], "an answered question is still shown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_card_is_removed_on_authority_change_even_without_an_asks_mark() {
    let folder = tempfile::tempdir().unwrap();
    let host = open_with(folder.path(), &Scripted::new(|_, _| says("Hello.")), |_, registry| {
        // Stand in for the engine's projection when policy changes during a live wait.
        registry.show("requests", &["asks", "settings"], |_, state| {
            if state.settings().yes("revoked") {
                json!([])
            } else {
                json!([{"id":"q","chatId":"a","kind":"question","botId":"bo","worker":{"jobId":"job","parentBotId":"ada"}}])
            }
        });
    });
    let host = furnish(host, &["a"]);
    let desk = Desk::default();
    let mut following = host.ws.notices.follow();
    let mut kept = fresh(&host, &desk, &["a"]);
    assert_eq!(kept.values["live"]["requests"][0]["worker"]["jobId"], "job");
    let mut views = Views::default();
    let principal = Principal::owner(false);
    let look = Look { principal: &principal, watching: &[], reasoning_watch: &[], quiet: true, reasoning: false, light: false };
    let mut requests = |parts: &mut Parts| {
        let view = views.cut(parts, &desk, &look).unwrap();
        serde_json::from_str::<Value>(&view.parts["quietLive"].json).unwrap()["requests"].clone()
    };
    assert_eq!(requests(&mut kept)[0]["id"], "q");
    host.ws.write().settings_mut()["revoked"] = json!(true);
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
    assert_eq!(kept.values["live"]["requests"], json!([]));
    assert_eq!(requests(&mut kept), json!([]));
    assert_eq!(shown(&kept), shown(&fresh(&host, &desk, &["a"])));
}

/// A Connect card whose sign-in page expired is counted for the chat. Closed, by the person or by its bot, it no longer is, and every
/// device is sent a state that an older app draws without a button.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_connect_card_waits_for_nobody() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Hello."));
    let desk = Desk::default();
    host.ws.write().add_run(Run { id: "r".into(), chat_id: "a".into(), time: 5, status: "Completed".into(), ..Run::default() });
    host.ws.write().chat_mut("a").unwrap().messages.push(bk_state::Message {
        role: "assistant".into(),
        text: Some("Press Connect.".into()),
        time: Some(6),
        run_id: Some("r".into()),
        ..Default::default()
    });
    let mut following = host.ws.notices.follow();
    let mut kept = fresh(&host, &desk, &["a"]);
    let mut stands = |status: &str| {
        let card = json!({"id": "c", "botId": "ada", "toolkit": "gmail", "name": "Gmail", "status": status, "note": "Why", "updatedAt": 7, "told": true});
        host.ws.write().run_mut("r").unwrap().extra.insert("connects".into(), json!([card]));
        build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
        let chats: Value = serde_json::from_str(&kept.held["chats"].json).unwrap();
        let chat = chats.as_array().unwrap().iter().find(|chat| chat.text("id") == Some("a")).unwrap();
        let waits: Vec<String> = chat.list("inboxActions").iter().map(|row| row.text("kind").unwrap().to_owned()).collect();
        let page: Value = serde_json::from_str(&kept.held["chat:a"].json).unwrap();
        let sent = page.list("runs")[0].list("connects")[0].clone();
        assert!(sent.at("told").is_null(), "what the bot was told is the host's own");
        (waits, sent.at("status").clone(), sent.at("closed").clone())
    };
    for closed in ["dismissed", "withdrawn"] {
        assert_eq!(stands("expired"), (vec!["connection".to_owned()], json!("expired"), Value::Null));
        assert_eq!(stands(closed), (vec![], json!("unavailable"), json!(closed)));
    }
}

/// A card that asks something waits in Inbox until it is answered or closed. Every device is sent that it was closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_card_that_was_closed_waits_for_nobody() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Hello."));
    let desk = Desk::default();
    let mut message = bk_state::Message { role: "assistant".into(), text: Some("May I?".into()), time: Some(6), ..Default::default() };
    message.extra.insert("a2uiSurfaces".into(), json!([card("s")]));
    host.ws.write().chat_mut("a").unwrap().messages.push(message);
    let mut following = host.ws.notices.follow();
    let mut kept = fresh(&host, &desk, &["a"]);
    let mut shown = |kept: &mut Parts| {
        build(kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
        let chats: Value = serde_json::from_str(&kept.held["chats"].json).unwrap();
        let waits = chats.as_array().unwrap().iter().find(|chat| chat.text("id") == Some("a")).unwrap().list("inboxActions").len();
        let page: Value = serde_json::from_str(&kept.held["chat:a"].json).unwrap();
        let card = page.list("messages").iter().find_map(|message| message.list("a2uiSurfaces").first().cloned()).unwrap();
        (waits, card.at("state").clone(), card.at("declined").clone())
    };
    assert_eq!(shown(&mut kept), (1, Value::Null, Value::Null));
    if let Some(message) = host.ws.write().chat_mut("a").unwrap().messages.get_mut(0) {
        let mut closed = card("s");
        closed["state"] = json!("dismissed");
        closed["declined"] = json!(true);
        message.extra.insert("a2uiSurfaces".into(), json!([closed]));
    }
    assert_eq!(shown(&mut kept), (0, json!("dismissed"), json!(true)));
}

/// A chat that is looked at shows up to sixty messages with all steps of their turns, and a turn can have a thousand.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_state_is_free_while_the_turns_of_an_open_chat_are_made() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["a"], |_, _| says("Hello."));
    {
        let mut state = host.ws.write();
        for turn in 0..10 {
            let steps: Vec<Value> = (0..200).map(|at| json!({"id": format!("s{at}"), "name": "shell", "status": "Done", "output": "x".repeat(6000)})).collect();
            let mut run: Run =
                serde_json::from_value(json!({"id": format!("r{turn}"), "chatId": "a", "status": "Completed", "time": turn, "finished": turn})).unwrap();
            run.steps = steps.into_iter().map(|step| serde_json::from_value(step).unwrap()).collect::<Vec<_>>().into();
            state.add_run(run);
            let said = json!({"role": "assistant", "text": format!("Turn {turn}"), "time": turn, "runId": format!("r{turn}")});
            state.chat_mut("a").unwrap().messages.push(serde_json::from_value(said).unwrap());
        }
    }
    let rest = async || {
        host.ws.store().flush().await.unwrap();
        assert!(!host.ws.store().rest(&HashSet::new()), "the steps are on disk");
    };
    let desk = Desk::default();
    let mut kept = fresh(&host, &desk, &[]);
    let mut following = host.ws.notices.follow();
    let store = host.ws.store();
    rest().await;

    let (held, all) = (store.step_page_reads_held(), store.step_page_reads());
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
    let page = kept.watched["chat:a"].clone();
    assert_eq!((page.list("runs").len(), page.list("runs")[0].list("steps").len()), (10, 200));
    assert!(store.step_page_reads() > all, "they came from disk");
    assert_eq!(store.step_page_reads_held(), held, "everyone waited while the steps were read");

    // Another message, and one of the turns changes. The others are on the page as they were.
    rest().await;
    let all = store.step_page_reads();
    {
        let mut state = host.ws.write();
        state.chat_mut("a").unwrap().title = Some("Another".into());
        state.run_mut("r3").unwrap().extra.insert("rating".into(), "up".into());
    }
    build(&mut kept, &host, &desk, host.ws.notices.take_all(&mut following), &["a"]);
    // Its 200 steps are two pages, read for the chat and for its row in the list of turns.
    assert_eq!(store.step_page_reads() - all, 4, "more was read again than the turn that changed");
    assert_eq!(store.step_page_reads_held(), held);
    let run = |page: &Value| page.list("runs").iter().find(|run| run.text("id") == Some("r3")).unwrap().at("rating").clone();
    assert_eq!((run(&page), run(&kept.watched["chat:a"])), (Value::Null, json!("up")));
    assert_eq!(shown(&kept), shown(&fresh(&host, &desk, &["a"])));
}
