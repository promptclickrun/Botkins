//! Replays what the JavaScript's `Agents` and `addBot` answered (tests/generate.mjs writes
//! tests/golden/bots.json): the whole state each call leaves, and the sessions it deletes.

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::Workspace;
use bk_prefs::{
    bots::{self, Bots},
    neighbours::{Later, Neighbours, Session},
    sections,
};
use bk_state::{Chat, Doc, Docs, Run, State};
use common::{Fresh, golden};
use parking_lot::Mutex;

/// The rest of the host, as the generator's fake workspace was: it keeps the sessions it was asked to delete.
#[derive(Default)]
struct Recording {
    sessions: Mutex<Vec<Session>>,
    agents: Vec<Value>,
    busy: Vec<String>,
}

impl Neighbours for Recording {
    fn is_compacting(&self, _ws: &Arc<Workspace>, chat: &str) -> bool {
        self.busy.iter().any(|held| held == chat)
    }

    fn agents(&self, _ws: &Arc<Workspace>) -> bk_core::BoxFuture<Vec<Value>> {
        let agents = self.agents.clone();
        Box::pin(async move { agents })
    }

    fn delete_sessions(&self, _ws: &Arc<Workspace>, sessions: Vec<Session>) -> Later {
        self.sessions.lock().extend(sessions);
        Box::pin(async {})
    }
}

fn world(input: &Value) -> Fresh {
    let world = Fresh::new().with_bots(input.list("bots"));
    {
        let mut state = world.ws.write();
        for chat in input.list("chats") {
            let mut map = chat.as_object().cloned().unwrap_or_default();
            map.shift_remove("messages");
            state.push_chat(Chat::from_map(map));
        }
        // The state keeps runs newest first, as the generator's input lists them oldest first.
        for run in input.list("runs").iter().rev() {
            state.add_run(Run::from_map(run.as_object().cloned().unwrap_or_default()));
        }
        for (docs, key) in [(Docs::Panels, "panels"), (Docs::Spaces, "spaces")] {
            if input.at(key).is_array() {
                *state.docs_mut(docs) = input.list(key).to_vec();
            }
        }
        for key in ["sections", "newBotOff"] {
            if let Some(held) = input.as_object().and_then(|map| map.get(key)) {
                *state.key_mut(key) = held.clone();
            }
        }
    }
    world
}

/// What the state holds, as the generator wrote it.
fn shape(state: &State) -> Map {
    let mut out = Map::new();
    out.put("bots", state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect::<Vec<_>>());
    out.put(
        "chats",
        state
            .chats()
            .iter()
            .map(|chat| {
                let mut map = chat.to_map();
                map.shift_remove("messages");
                Value::Object(map)
            })
            .collect::<Vec<_>>(),
    );
    out.put("runs", state.runs().iter().map(|run| Value::Object(run.to_map())).collect::<Vec<_>>());
    out.put("panels", state.docs(Docs::Panels).to_vec());
    out.put("sections", if state.key("sections").is_null() { json!([]) } else { state.key("sections").clone() });
    if !state.key("newBotOff").is_null() {
        out.put("newBotOff", state.key("newBotOff").clone());
    }
    if !state.docs(Docs::Spaces).is_empty() {
        out.put("spaces", state.docs(Docs::Spaces).to_vec());
    }
    out
}

fn changed(before: &Map, after: &Map) -> Value {
    Value::Object(after.iter().filter(|(key, held)| before.get(*key) != Some(*held)).map(|(key, held)| (key.clone(), held.clone())).collect())
}

fn id_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

#[tokio::test]
async fn bots_sections_and_chat_flags_leave_the_state_as_the_javascript_did() {
    let raw = golden("bots");
    let cases = raw.at("cases").as_array().expect("cases");
    let mut wrong = Vec::new();
    for case in cases {
        let name = case.text("fn").unwrap_or_default();
        let args: Vec<Value> = case.at("args").as_array().map(|list| list.iter().map(common::without_undefined).collect()).unwrap_or_default();
        let given = common::Given(&args);
        let extra = case.at("extra");
        let world = world(case.at("input"));
        let busy: Vec<String> =
            ["active", "compacting"].iter().flat_map(|key| extra.list(key).iter().filter_map(|chat| chat.as_str().map(str::to_owned))).collect();
        let neighbours = Arc::new(Recording { agents: extra.list("agents").to_vec(), busy: busy.clone(), ..Recording::default() });
        let handle = Bots::new(neighbours.clone());
        let before = shape(&world.ws.read());
        let mut result = Value::Null;
        let outcome: Result<(), String> = async {
            let ws = &world.ws;
            match name {
                "setBotFlags" => bots::set_bot_flags(&mut ws.write(), id_of(given.val(0)), given.val(1)),
                "makePrimary" => bots::make_primary(&mut ws.write(), id_of(given.val(0))),
                "reorderBots" => bots::reorder_bots(&mut ws.write(), given.val(0)),
                "addSection" => sections::add_section(&mut ws.write(), given.val(0)).map(|_| result = Value::from("new")),
                "renameSection" => sections::rename_section(&mut ws.write(), given.val(0), given.val(1)),
                "orderSections" => sections::order_sections(&mut ws.write(), given.val(0)),
                "deleteSection" => sections::delete_section(&mut ws.write(), given.val(0)),
                "setChatFlags" => {
                    let chat = id_of(given.val(0));
                    let found = bk_core::rules::chat(&ws.read(), chat).map(|_| ());
                    found.and_then(|()| {
                        let next = sections::chat_flags(given.val(1))?;
                        sections::set_chat_flags(&mut ws.write(), chat, next, || !busy.iter().any(|held| held == chat))
                    })
                }
                "markChatsRead" => sections::mark_chats_read(&mut ws.write(), given.val(0)).map(|_| ()),
                "renameChat" => sections::rename_chat(&mut ws.write(), id_of(given.val(0)), given.val(1)),
                "deleteBot" => handle.delete_bot(ws, id_of(given.val(0))).await,
                "importable" => {
                    let agents = handle.agents(ws).await;
                    result = Value::Array(bots::importable(&ws.read(), &agents));
                    Ok(())
                }
                "importAgents" => {
                    let person = given.opt(1).and_then(Value::as_str).unwrap_or("owner");
                    let agents = handle.agents(ws).await;
                    handle.import_agents(ws, &agents, given.val(0), person).map(|ids| result = Value::from(ids.len()))
                }
                "updateBot" => bots::update_bot(&mut ws.write(), id_of(given.val(0)), given.opt(1)),
                "addBot" => {
                    let person = given.opt(1).and_then(Value::as_str).unwrap_or("owner");
                    bots::bot_map(&ws.read(), given.opt(0), person, "new").map(|mut bot| {
                        bot.shift_remove("id");
                        let has_look = bot.shift_remove("look").is_some();
                        result = json!({"bot": bot, "hasLook": has_look, "bundle": given.val(0).as_object().and_then(|map| map.get("bundle")).cloned().unwrap_or(Value::Null)});
                    })
                }
                other => panic!("no replay for {other}"),
            }
            .map_err(|error| error.to_string())
        }
        .await;
        let after = shape(&world.ws.read());
        let sessions: Vec<Value> = neighbours.sessions.lock().iter().map(|(id, provider)| json!([id, provider])).collect();
        let want = case.clone();
        let got = match (name, &outcome) {
            ("updateBot", Ok(())) => json!({"ok": after.get("bots").cloned().unwrap_or_default()}),
            ("addBot", Ok(())) => json!({"ok": result}),
            ("addBot" | "updateBot", Err(error)) => json!({"error": error}),
            (_, Ok(())) => {
                let mut state = changed(&before, &after);
                if name == "addSection" {
                    let last = after.get("sections").and_then(Value::as_array).map_or(0, Vec::len);
                    if let Some(section) = state.get_mut("sections").and_then(|list| list.as_array_mut()).and_then(|list| list.get_mut(last.saturating_sub(1)))
                    {
                        section.put("id", "new");
                    }
                }
                if name == "deleteBot" {
                    // A space that lost a panel is noted at the time of the call.
                    let old: Vec<Value> = case.at("input").list("spaces").to_vec();
                    if let Some(spaces) = state.get_mut("spaces").and_then(Value::as_array_mut) {
                        for space in spaces {
                            let was = old.iter().find(|held| held.at("id") == space.at("id")).map(|held| held.at("updatedAt").clone());
                            if was.as_ref() != Some(space.at("updatedAt")) {
                                space.put("updatedAt", "now");
                            }
                        }
                    }
                }
                if name == "importAgents" {
                    let made = |id: &Value| !["a", "o"].contains(&id.as_str().unwrap_or_default());
                    let bots: Vec<Value> = after["bots"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|mut bot| {
                            let own = made(bot.at("id"));
                            bot.shift_remove_key("id");
                            bot.shift_remove_key("look");
                            if bot.truthy("origin") {
                                bot.put("madeNow", own);
                            }
                            bot
                        })
                        .collect();
                    let chats: Vec<Value> = after["chats"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|mut chat| {
                            let own = !made(chat.at("botId"));
                            for key in ["id", "botId", "createdAt"] {
                                chat.shift_remove_key(key);
                            }
                            chat.put("own", own);
                            chat
                        })
                        .collect();
                    let normalized = json!({"bots": bots, "chats": chats});
                    state = changed(&before, normalized.as_object().expect("an object"));
                }
                json!({"ok": {"result": result, "state": state, "sessions": sessions}})
            }
            (_, Err(error)) => json!({"error": error, "state": changed(&before, &after)}),
        };
        let mut compare = want.clone();
        for key in ["fn", "input", "extra", "args"] {
            if let Some(map) = compare.as_object_mut() {
                map.shift_remove(key);
            }
        }
        if name == "importAgents"
            && let Some(ok) = compare.get_mut("ok").and_then(Value::as_object_mut)
        {
            // The generator keeps the bots and chats whole; this keeps what does not change with the new ids.
            let state = ok.get("state").cloned().unwrap_or_default();
            ok.insert("state".into(), state);
        }
        if compare != got && name == "deleteBot" && std::env::var("SHOW").is_ok() {
            let (a, b) = (compare.at("ok").at("state"), got.at("ok").at("state"));
            for key in ["bots", "chats", "runs", "panels", "newBotOff", "spaces", "sections"] {
                if a.at(key) != b.at(key) {
                    eprintln!("DIFF {key}:\n js   {}\n rust {}", a.at(key), b.at(key));
                }
            }
            if compare.at("ok").at("sessions") != got.at("ok").at("sessions") {
                eprintln!("SESSIONS js {} rust {}", compare.at("ok").at("sessions"), got.at("ok").at("sessions"));
            }
        }
        if compare != got {
            wrong.push(format!(
                "{name}({}): {}\n  js:   {compare}\n  rust: {got}",
                serde_json::to_string(&args).unwrap_or_default().chars().take(120).collect::<String>(),
                case.at("input").at("bots").as_array().map_or(0, Vec::len)
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {} cases differ:\n{}",
        wrong.len(),
        cases.len(),
        wrong.iter().take(6).map(|text| text.chars().take(1600).collect::<String>()).collect::<Vec<_>>().join("\n")
    );
}

trait Drop2 {
    fn shift_remove_key(&mut self, key: &str);
}

impl Drop2 for Value {
    fn shift_remove_key(&mut self, key: &str) {
        self.drop_field(key);
    }
}
