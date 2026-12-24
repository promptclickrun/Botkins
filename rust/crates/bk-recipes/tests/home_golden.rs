//! The saved Home Screen widgets, held to the JavaScript `HomeWidgets` on the same made-up workspace
//! (`tests/golden/home.json.gz`): what the `render_widget` tool refuses and keeps, saving, refreshing,
//! publishing, pausing and removing. Only what a widget puts in its routine (name, prompt, enabled) is
//! compared; the routine's own cadence is `bk-routines`' business.

mod common;

use std::collections::HashMap;
use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Result, Value, js};
use bk_core::{Answer, Begin, Engine, Headless, Opening, Sender, Sent, Turn, Use, Workspace};
use bk_recipes::widget::home::{HomeWidgets, Plain};
use bk_routines::{
    outside::{Alone, Widgets as _},
    routines::Routines,
};
use bk_state::{Bot, Chat, Run};
use common::{golden, hash};
use parking_lot::Mutex;
use serde_json::json;
use tokio_util::sync::CancellationToken;

const NOW: i64 = 1_768_480_245_123;

fn now() -> i64 {
    NOW
}

#[derive(Default)]
struct Scripted {
    sent: Mutex<Vec<Value>>,
}

impl Engine for Scripted {
    fn send(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.sent.lock().push(json!({ "chatId": chat, "text": text, "opts": Value::Object(options) }));
        Ok(Sent::default())
    }
}

/// Ids that are random are all the same text.
fn norm(value: &Value) -> Value {
    match value {
        Value::String(text) if text.len() == 36 && text.matches('-').count() == 4 => json!("UUID"),
        Value::Array(list) => Value::Array(list.iter().map(norm).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), norm(item))).collect()),
        other => other.clone(),
    }
}

struct World {
    engine: Arc<Scripted>,
    ws: Arc<Workspace>,
    home: Arc<HomeWidgets>,
    _routines: Arc<Routines>,
    chats: Vec<String>,
    runs: Vec<String>,
    turns: HashMap<String, Arc<Turn>>,
    last_review: Option<String>,
    _dir: tempfile::TempDir,
}

fn world(setup: &Value) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: Some(Arc::new(scrub)),
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let engine = Arc::new(Scripted::default());
    ws.put_engine(engine.clone());
    let mut chats = Vec::new();
    let runs: Vec<String> = setup.list("runs").iter().filter_map(|run| run.text("id").map(str::to_owned)).collect();
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "b1".into(), name: "Alfie".into(), ..Bot::default() });
        for chat in setup.list("chats") {
            chats.push(chat.text("id").unwrap_or_default().to_owned());
            state.push_chat(serde_json::from_value::<Chat>(chat.clone()).expect("a chat"));
        }
        for run in setup.list("runs") {
            state.add_run(serde_json::from_value::<Run>(run.clone()).expect("a run"));
        }
    }
    let home = HomeWidgets::with_clock(&ws, Arc::new(Plain), now, Some("UTC".into()), Arc::new(|| {}));
    let routines = Routines::new(Arc::new(Alone));
    home.attach(routines.clone());
    home.listen(&ws);
    World { ws, home, _routines: routines, engine, chats, runs, turns: HashMap::new(), last_review: None, _dir: dir }
}

fn scrub(text: &str) -> Option<String> {
    text.contains("sk-live-secret").then(|| text.replace("sk-live-secret", "[redacted]"))
}

impl World {
    /// The turn of a run, taking its chat the way the JavaScript's `ws.active.set` does.
    fn turn(&mut self, run: &str, people: &[String], child: bool) -> Arc<Turn> {
        let chat = self.ws.read().run(run).map(|run| run.chat_id.clone()).expect("a run");
        let turn = self.turns.entry(run.to_owned()).or_insert_with(|| {
            Turn::new(
                &self.ws,
                Begin {
                    chat_id: chat.clone(),
                    run_id: run.to_owned(),
                    bot_id: "b1".into(),
                    sender: Sender { also: people.iter().filter(|p| *p != "owner").cloned().collect(), ..Sender::default() },
                    child_id: child.then(|| "x".to_owned()),
                    ..Begin::default()
                },
            )
        });
        let turn = turn.clone();
        let mut state = self.ws.write();
        if !self.ws.active.is(&turn) {
            if let Some(held) = self.ws.active.get(&chat) {
                self.ws.active.end(&mut state, &held);
            }
            self.ws.active.begin(&mut state, &turn);
        }
        turn
    }

    /// What the JavaScript's `describe` makes of an answer.
    fn describe(&mut self, answer: Result<Answer>) -> Value {
        match answer {
            Err(error) => json!({ "err": error.message() }),
            Ok(Answer::Text(text)) => json!({ "ok": serde_json::from_str::<Value>(&text).expect("JSON") }),
            Ok(Answer::Json(value)) => json!({ "ok": value }),
            Ok(Answer::Whole(value)) => {
                let parts = value.list("content");
                let first = parts.first().and_then(|part| part.text("text")).unwrap_or_default().to_owned();
                if value.yes("isError") {
                    return json!({ "proofError": first, "images": parts.len() - 1 });
                }
                let mut text: Value = serde_json::from_str(&first).expect("JSON");
                if let Some(id) = text.text("reviewId").map(str::to_owned) {
                    self.last_review = Some(id);
                    text.put("reviewId", "REVIEW");
                }
                let mut kinds: Vec<&str> = parts.iter().skip(1).filter_map(|part| part.text("type")).collect();
                kinds.dedup();
                json!({ "proof": { "text": text, "images": parts.len() - 1, "kinds": kinds } })
            }
        }
    }

    async fn call(&mut self, run: &str, step: &Value) -> Value {
        let people: Vec<String> = step.texts("people").into_iter().map(str::to_owned).collect();
        let turn = self.turn(run, &people, step.yes("child"));
        if let Some(read) = step.get("read").and_then(Value::as_bool) {
            turn.state().more.insert("widgetRead".into(), Value::Bool(read));
        }
        let text = js::stringify(step.at("args")).replace("\"$review\"", &js::stringify(&json!(self.last_review.clone().unwrap_or_else(|| "none".into()))));
        let args: Value = serde_json::from_str(&text).expect("JSON");
        let tools = self.home.tools(&self.ws, &turn);
        let Some(tool) = tools.first() else { return json!({ "none": true }) };
        let answer = tool.run(Use { ws: self.ws.clone(), turn: turn.clone(), call_id: "call".into(), args, cancel: turn.cancel.clone() }).await;
        self.describe(answer)
    }

    /// The same view the generator takes: cards and the routines of widgets, with ids that are random made alike.
    fn snapshot(&self) -> Value {
        let state = self.ws.read();
        let mut cards = Vec::new();
        // The JavaScript lists the runs in the order it made them; the state lists the newest first.
        for run in self.runs.iter().filter_map(|id| state.run(id)) {
            for card in run.extra.list("cards") {
                let mut shown = Map::new();
                shown.insert("run".into(), json!(run.id));
                for (key, value) in card.as_object().cloned().unwrap_or_default() {
                    match key.as_str() {
                        "widget" => {
                            let mut widget = value.as_object().cloned().unwrap_or_default();
                            let (drawing, layout, data) = (widget.shift_remove("drawing"), widget.shift_remove("layout"), widget.shift_remove("data"));
                            if let Some(drawing) = drawing.filter(bk_base::json::truthy) {
                                widget.insert("drawing".into(), json!(hash(&js::stringify(&drawing))));
                            }
                            if let Some(layout) = layout.filter(bk_base::json::truthy) {
                                widget.insert("layout".into(), json!(hash(&js::stringify(&layout))));
                            }
                            if let Some(data) = data.filter(bk_base::json::truthy) {
                                widget.insert("data".into(), data);
                            }
                            shown.insert(key, Value::Object(widget));
                        }
                        _ => {
                            shown.insert(key, value);
                        }
                    }
                }
                if !shown.contains_key("widget") {
                    shown.insert("widget".into(), json!({}));
                }
                cards.push(Value::Object(shown));
            }
        }
        let mut routines = Vec::new();
        for chat in state.chats() {
            let Some(schedules) = &chat.schedules else { continue };
            let id = if self.chats.contains(&chat.id) { chat.id.clone() } else { "built".to_owned() };
            let entries: Vec<Value> = schedules
                .iter()
                .map(|entry| {
                    let mut kept = Map::new();
                    for key in ["id", "enabled", "widgetId", "name", "prompt", "widgetMinutes"] {
                        if let Some(value) = entry.get(key) {
                            kept.insert(key.into(), value.clone());
                        }
                    }
                    Value::Object(kept)
                })
                .collect();
            routines.push(json!({ "chat": id, "title": chat.title, "entries": entries }));
        }
        norm(&json!({ "cards": cards, "routines": routines, "sent": self.engine.sent.lock().clone() }))
    }
}

async fn play(record: &Value, setup: &Value) -> Vec<Value> {
    let mut w = world(setup);
    let mut out = Vec::new();
    for step in record.list("steps") {
        let op = step.text("op").unwrap_or_default();
        let result = match op {
            "design" | "publish" => w.call(step.text("run").unwrap_or_default(), step).await,
            "save" => {
                let answer = w.home.save(
                    &w.ws,
                    step.text("chat").unwrap_or_default(),
                    step.text("id").unwrap_or_default(),
                    step.at("request"),
                    step.text("person").unwrap_or("owner"),
                );
                w.describe(answer.map(Answer::Json))
            }
            "views" => json!({ "ok": w.home.view(&w.ws.read()) }),
            "binding" => {
                let state = w.ws.read();
                let run = state.run(step.text("run").unwrap_or_default()).expect("a run").clone();
                let chat = state.chat(&run.chat_id).expect("a chat").clone();
                match bk_core::Widgets::check(&*w.home, &state, &chat, &run) {
                    Ok(()) => json!({ "ok": true }),
                    Err(error) => json!({ "err": error.message() }),
                }
            }
            "dispatch" => {
                let chat = step.text("chat").unwrap_or_default();
                let entry = w.ws.read().chat(chat).and_then(|chat| chat.schedules.as_ref().and_then(|list| list.first().cloned())).expect("an entry");
                match w.home.dispatch(&w.ws, chat, &entry, step.text("trigger").unwrap_or("scheduled")) {
                    Ok(_) => json!({ "ok": { "id": "turn" } }),
                    Err(error) => json!({ "err": error.message() }),
                }
            }
            "switched" => {
                let chat = step.text("chat").unwrap_or_default().to_owned();
                let enabled = step.yes("enabled");
                let mut entry = w.ws.read().chat(&chat).and_then(|chat| chat.schedules.as_ref().and_then(|list| list.first().cloned())).expect("an entry");
                let mut state = w.ws.write();
                // The routines keep the entry as the widgets left it, with the switch, and only when the widgets did not refuse.
                match w.home.switched(&mut state, &mut entry, enabled) {
                    Ok(()) => {
                        entry.put("enabled", enabled);
                        if let Some(slot) = state.chat_mut(&chat).and_then(|chat| chat.schedules.as_mut()).and_then(|list| list.first_mut()) {
                            *slot = entry;
                        }
                        json!({ "ok": null })
                    }
                    Err(error) => json!({ "err": error.message() }),
                }
            }
            "removeChats" => {
                let ids: Vec<String> = step.texts("ids").into_iter().map(str::to_owned).collect();
                w.home.remove_chats(&mut w.ws.write(), &ids);
                json!({ "ok": null })
            }
            other => panic!("unknown step {other}"),
        };
        out.push(json!({ "op": op, "result": norm(&result), "after": w.snapshot() }));
    }
    out
}

#[tokio::test]
async fn saved_widgets_behave_as_the_javascript_does() {
    let all = golden("home");
    let setups = all[0].list("setups").to_vec();
    let mut failures = Vec::new();
    for record in &all[1..] {
        let setup = &setups[record.whole("setup").expect("a setup") as usize];
        let got = play(record, setup).await;
        let want = record.list("out");
        for (at, (got, want)) in got.iter().zip(want).enumerate() {
            let same_result = js::stringify(got.at("result")) == js::stringify(want.at("result"));
            let same_after = js::stringify(got.at("after")) == js::stringify(want.at("after"));
            if !(same_result && same_after) {
                failures.push(format!(
                    "{} step {at}\n  result {}\n    want {}\n  after  {}\n    want {}",
                    record.text("name").unwrap_or_default(),
                    if same_result { "same".to_owned() } else { js::stringify(got.at("result")) },
                    if same_result { "same".to_owned() } else { js::stringify(want.at("result")) },
                    if same_after { "same".to_owned() } else { js::stringify(got.at("after")) },
                    if same_after { "same".to_owned() } else { js::stringify(want.at("after")) },
                ));
            }
        }
        assert_eq!(got.len(), want.len(), "{}", record.text("name").unwrap_or_default());
    }
    assert!(
        failures.is_empty(),
        "{} of {} scenarios differ:\n{}",
        failures.len(),
        all.len() - 1,
        failures.iter().take(3).map(|text| text.chars().take(2500).collect::<String>()).collect::<Vec<_>>().join("\n\n")
    );
}
