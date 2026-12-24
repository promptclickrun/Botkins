//! Named controls and drags in a sequence, and the window read that is saved when nobody was asked. The driver here is a
//! stage of made-up windows that answers as cua-driver does on Linux: controls in `tree_markdown`, places only with a
//! picture, a dialog as a window of its own that the window under it lists, and no drag without a picture read first.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_computer::{Neighbours, Signal, computer::ComputerUse, driver::Driver, tools::ComputerTools, tree::Reply};
use bk_core::{Answer, Begin, BoxFuture, Headless, Opening, Responder, ToolSource, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Run};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

const PID: i64 = 7;
const MAIN: i64 = 1;
const DIALOG: i64 = 2;

#[derive(Clone)]
struct Row {
    role: &'static str,
    label: &'static str,
    value: Option<String>,
    /// Left, top, width and height in the window's picture.
    at: Option<(i64, i64, i64, i64)>,
}

fn row(role: &'static str, label: &'static str) -> Row {
    Row { role, label, value: None, at: None }
}

struct Win {
    title: String,
    rows: Vec<Row>,
    over: Option<i64>,
    open: bool,
}

/// What pressing a control does.
#[derive(Clone, Copy)]
enum Effect {
    /// Opens the dialog over the main window.
    Opens,
    /// Closes the dialog.
    Closes,
    /// Renames the main window.
    Retitles,
    /// Puts more controls in the main window, as a sheet does.
    Grows,
}

type After = Box<dyn Fn(usize) + Send>;

#[derive(Default)]
struct Stage {
    windows: Mutex<BTreeMap<i64, Win>>,
    effects: Mutex<HashMap<&'static str, Effect>>,
    /// Every input that reached the driver, with the label of the control it went to.
    inputs: Mutex<Vec<(String, Value)>>,
    /// Every window read: which window, and whether a picture was asked for.
    reads: Mutex<Vec<(i64, bool)>>,
    /// The window of each snapshot.
    snapshots: Mutex<Vec<i64>>,
    /// Reads come back cut off.
    cut: AtomicBool,
    after: Mutex<Option<After>>,
}

impl Stage {
    fn form() -> Arc<Self> {
        let stage = Arc::new(Self::default());
        let mut windows = stage.windows.lock().expect("windows");
        windows.insert(
            MAIN,
            Win {
                title: "Order".into(),
                rows: vec![
                    Row { at: Some((10, 10, 200, 30)), ..row("text", "Name") },
                    Row { at: Some((10, 50, 200, 30)), ..row("password text", "Password") },
                    row("button", "Save"),
                    row("button", "Review"),
                    row("button", "Delete"),
                    row("button", "Delete"),
                    row("button", "Rename"),
                    row("button", "More"),
                ],
                over: None,
                open: true,
            },
        );
        windows.insert(
            DIALOG,
            Win {
                title: "Review order".into(),
                rows: vec![row("text", "Reference"), row("button", "Confirm"), row("button", "Save")],
                over: Some(MAIN),
                open: false,
            },
        );
        drop(windows);
        *stage.effects.lock().expect("effects") =
            HashMap::from([("Review", Effect::Opens), ("Confirm", Effect::Closes), ("Rename", Effect::Retitles), ("More", Effect::Grows)]);
        stage
    }

    /// The labels of the controls the inputs went to, as "click Save".
    fn sent(&self) -> Vec<String> {
        self.inputs.lock().expect("inputs").iter().map(|(name, args)| format!("{name} {}", args.text("label").unwrap_or_default())).collect()
    }

    fn reads(&self) -> usize {
        self.reads.lock().expect("reads").len()
    }

    fn read(&self, args: &Value) -> Result<Value> {
        let id = args.at("window_id").as_i64().ok_or_else(|| Error::new("Missing required integer field: window_id"))?;
        let picture = args.at("include_screenshot").as_bool() == Some(true);
        let windows = self.windows.lock().expect("windows");
        let window = windows.get(&id).filter(|window| window.open).ok_or_else(|| Error::new("no such window"))?;
        self.reads.lock().expect("reads").push((id, picture));
        let mut snapshots = self.snapshots.lock().expect("snapshots");
        snapshots.push(id);
        let snapshot = format!("s{:08x}", snapshots.len());
        let lines: Vec<String> = window
            .rows
            .iter()
            .enumerate()
            .map(|(at, row)| {
                let value = row.value.as_ref().map(|value| format!(" value=\"{value}\"")).unwrap_or_default();
                let place = row.at.filter(|_| picture).map(|(x, y, w, h)| format!(" @({},{}) {w}x{h}", x + w / 2, y + h / 2)).unwrap_or_default();
                format!("- [{at}] {} \"{}\"{value} [actions=[click]]{place}", row.role, row.label)
            })
            .collect();
        let cut = self.cut.load(Ordering::SeqCst);
        let mut data = json!({
            "pid": PID, "app_name": "Bench", "window_id": id, "window_title": window.title, "snapshot_id": snapshot,
            "elements_complete": !cut, "truncated": cut, "tree_markdown": lines.join("\n"),
        });
        let dialogs: Vec<Value> = windows
            .iter()
            .filter(|(_, other)| other.open && other.over == Some(id))
            .map(|(other, window)| json!({"window_id": other, "title": window.title, "transient_for": id, "modal": true}))
            .collect();
        if !dialogs.is_empty() {
            data.as_object_mut().expect("an object").insert("dialogs".into(), Value::Array(dialogs));
        }
        Ok(data)
    }

    fn input(&self, name: &str, args: &Value) -> Result<Value> {
        let id = args.at("window_id").as_i64().ok_or_else(|| Error::new("Missing required integer field: window_id"))?;
        if name == "drag" && self.reads.lock().expect("reads").iter().rev().find(|(window, _)| *window == id).is_none_or(|(_, picture)| !picture) {
            return Err(Error::new("no_screenshot"));
        }
        let mut sent = args.clone();
        let mut label = "";
        if let Some(token) = args.text("element_token") {
            let (snapshot, at) = token.split_once(':').ok_or_else(|| Error::new("bad token"))?;
            let snapshot = usize::from_str_radix(&snapshot[1..], 16).map_err(|_| Error::new("bad token"))?;
            let seen = self.snapshots.lock().expect("snapshots").get(snapshot - 1).copied();
            if seen != Some(id) {
                return Err(Error::new("a token of another window"));
            }
            let mut windows = self.windows.lock().expect("windows");
            let row = windows.get_mut(&id).and_then(|window| window.rows.get_mut(at.parse::<usize>().unwrap_or(usize::MAX)));
            let row = row.ok_or_else(|| Error::new("no such control"))?;
            label = row.label;
            if let Some(value) = args.text("value").or_else(|| args.text("text")) {
                row.value = Some(value.to_owned());
            }
        }
        sent.as_object_mut().expect("an object").insert("label".into(), label.into());
        let count = {
            let mut inputs = self.inputs.lock().expect("inputs");
            inputs.push((name.to_owned(), sent));
            inputs.len()
        };
        let effect = self.effects.lock().expect("effects").get(label).copied().filter(|_| name == "click");
        {
            let mut windows = self.windows.lock().expect("windows");
            match effect {
                Some(Effect::Opens) => windows.get_mut(&DIALOG).expect("dialog").open = true,
                Some(Effect::Closes) => windows.get_mut(&DIALOG).expect("dialog").open = false,
                Some(Effect::Retitles) => windows.get_mut(&MAIN).expect("main").title = "Order (edited)".into(),
                Some(Effect::Grows) => windows.get_mut(&MAIN).expect("main").rows.push(row("button", "Discard")),
                None => {}
            }
        }
        if let Some(after) = self.after.lock().expect("after").as_ref() {
            after(count);
        }
        Ok(json!({"ok": true, "pid": PID, "window_id": id, "delivery_mode": "background", "effect": "unverifiable"}))
    }
}

impl Driver for Stage {
    fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>> {
        let answer = match signal.and_then(Signal::reason) {
            Some(reason) => Err(reason),
            None => match name {
                "get_window_state" => self.read(&args),
                "list_windows" => Ok(json!({"windows": [{"window_id": MAIN, "pid": PID, "title": "Order", "layer": 0, "is_on_screen": true}]})),
                "click" | "double_click" | "right_click" | "type_text" | "set_value" | "hotkey" | "press_key" | "scroll" | "drag" => self.input(name, &args),
                other => Err(Error::new(format!("unknown tool: {other}"))),
            },
        };
        Box::pin(async move { answer.map(|data| Reply { data, image: None }) })
    }
}

struct World {
    ws: Arc<Workspace>,
    computer: Arc<ComputerUse>,
    stage: Arc<Stage>,
    turn: Arc<Turn>,
    _dir: TempDir,
}

/// Computer use in an owner chat, with the person's approvals as named ("ask" shows a card for everything, "all" none).
async fn world(approval: &str) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "pip".into(), ..Chat::default() });
        state.settings_mut().put("computerUse", Value::Bool(true));
        state.settings_mut().put("approval", approval);
        state.add_run(Run { id: "run-1".into(), chat_id: "chat-1".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
    }
    let turn = Turn::new(&ws, Begin { chat_id: "chat-1".into(), run_id: "run-1".into(), bot_id: "pip".into(), ..Begin::default() });
    {
        let mut state = ws.write();
        assert!(ws.active.begin(&mut state, &turn));
    }
    let stage = Stage::form();
    let computer = ComputerUse::new(&ws, Neighbours::default(), stage.clone(), || None, Some("linux"), Some(HashMap::new()));
    World { ws, computer, stage, turn, _dir: dir }
}

impl World {
    fn call(&self, name: &str, args: Value) -> BoxFuture<Result<Answer>> {
        let tool = ComputerTools::new(self.computer.clone()).tools(&self.ws, &self.turn).into_iter().find(|tool| tool.name == name).expect("the tool");
        tool.run(Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call-1".into(), args, cancel: self.turn.cancel.clone() })
    }

    /// Looks at the main window, and forgets that the stage was read for it.
    async fn observed(&self) -> Value {
        let seen = text(self.call("computer_observe", json!({"pid": PID, "window_id": "1"})).await.expect("observe"));
        self.stage.reads.lock().expect("reads").clear();
        seen
    }

    async fn sequence(&self, steps: Value) -> Result<Value> {
        self.call("computer_sequence", json!({"pid": PID, "window_id": "1", "steps": steps})).await.map(text)
    }

    /// The token of a control of the last look, by its place in the window.
    fn token(&self, seen: &Value, at: usize) -> String {
        format!("{}:{at}", seen.text("snapshot_id").expect("a snapshot"))
    }

    async fn card(&self) -> Value {
        for _ in 0..2000 {
            if let Some(card) = self.ws.asks.views().into_iter().next() {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("no card was shown");
    }

    fn answer(&self, card: &Value, action: &str) {
        let owner = Responder { person: "owner".into(), device: None, local: true, human: true };
        self.ws.asks.respond(&self.ws, card.text("id").expect("an id"), json!({"action": action}), &owner).expect("answered");
    }
}

fn text(answer: Answer) -> Value {
    match answer {
        Answer::Text(text) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Answer::Json(value) => value,
        Answer::Whole(value) => value,
    }
}

/// The last result of a sequence that stopped, with the number it stopped at.
fn stopped(said: &Value) -> (i64, Value) {
    assert_eq!(said.at("ok"), &Value::Bool(false), "{said}");
    let results = said.at("results").as_array().expect("results");
    (said.at("stoppedAt").as_i64().expect("where it stopped"), results.last().expect("a result").clone())
}

fn click(role: &str, label: &str) -> Value {
    json!({"action": "click", "role": role, "label": label, "expect": "delivered"})
}

#[tokio::test]
async fn a_named_control_is_found_in_a_dialog_that_was_not_there_at_the_start() {
    let w = world("all").await;
    let seen = w.observed().await;
    let said = w
        .sequence(json!([
            {"action": "click", "element_token": w.token(&seen, 3), "expect": "delivered"},
            {"action": "set_value", "role": "text", "label": "Reference", "text": "R-77"},
            click("button", "Confirm"),
        ]))
        .await
        .expect("a sequence");
    assert_eq!(said.at("ok"), &Value::Bool(true), "{said}");
    assert_eq!(w.stage.sent(), ["click Review", "set_value Reference", "click Confirm"]);
    let inputs = w.stage.inputs.lock().expect("inputs");
    assert_eq!(inputs[1].1.at("window_id").as_i64(), Some(DIALOG));
    assert_eq!(inputs[2].1.at("window_id").as_i64(), Some(DIALOG));
}

#[tokio::test]
async fn a_named_control_is_found_where_it_appears_in_the_same_window() {
    let w = world("all").await;
    w.observed().await;
    let said = w.sequence(json!([click("button", "More"), click("button", "Discard")])).await.expect("a sequence");
    assert_eq!(said.at("ok"), &Value::Bool(true), "{said}");
    assert_eq!(w.stage.sent(), ["click More", "click Discard"]);
}

#[tokio::test]
async fn no_match_stops_before_that_input_and_says_which_steps_ran() {
    let w = world("all").await;
    w.observed().await;
    let said = w.sequence(json!([click("button", "Save"), click("button", "save"), click("button", "Review")])).await.expect("a report");
    let (at, last) = stopped(&said);
    assert_eq!(at, 2);
    assert_eq!(last.at("verified"), &Value::Bool(false));
    assert_eq!(last.text("reason"), Some("not_run"));
    assert!(last.text("message").is_some_and(|message| message.contains("No button named \"save\"")), "{last}");
    assert_eq!(said.at("results").as_array().expect("results")[0].at("verified"), &Value::Bool(true));
    assert_eq!(w.stage.sent(), ["click Save"]);
    // The role is part of the name.
    let said = w.sequence(json!([click("check box", "Save")])).await.expect("a report");
    assert_eq!(stopped(&said).0, 1);
    assert_eq!(w.stage.sent(), ["click Save"]);
}

#[tokio::test]
async fn two_matches_stop_before_that_input() {
    let w = world("all").await;
    w.observed().await;
    let (at, last) = stopped(&w.sequence(json!([click("button", "Delete")])).await.expect("a report"));
    assert_eq!(at, 1);
    assert!(last.text("message").is_some_and(|message| message.contains("2 button controls are named \"Delete\"")), "{last}");
    assert!(w.stage.sent().is_empty());
    // One in the window and one in the dialog over it are two as well.
    let said = w.sequence(json!([click("button", "Review"), click("button", "Save")])).await.expect("a report");
    assert_eq!(stopped(&said).0, 2);
    assert_eq!(w.stage.sent(), ["click Review"]);
}

#[tokio::test]
async fn a_cut_off_read_stops_before_that_input() {
    let w = world("all").await;
    w.observed().await;
    w.stage.cut.store(true, Ordering::SeqCst);
    let (at, last) = stopped(&w.sequence(json!([click("button", "Save")])).await.expect("a report"));
    assert_eq!(at, 1);
    assert!(last.text("message").is_some_and(|message| message.contains("could not be read completely")), "{last}");
    assert!(w.stage.sent().is_empty());
}

#[tokio::test]
async fn a_named_control_that_is_a_password_field_is_refused() {
    let w = world("ask").await;
    w.observed().await;
    let said = w.sequence(json!([{"action": "set_value", "role": "password text", "label": "Password", "text": "hunter2"}])).await.expect("a report");
    let (at, last) = stopped(&said);
    assert_eq!(at, 1);
    assert!(last.text("message").is_some_and(|message| message.contains("secure") && message.contains("native_fill")), "{last}");
    assert!(!said.to_string().contains("hunter2"));
    assert!(w.ws.asks.views().is_empty(), "refused before anybody is asked");
    assert!(w.stage.sent().is_empty());
}

#[tokio::test]
async fn a_window_that_changed_under_the_sequence_stops_it() {
    let w = world("all").await;
    w.observed().await;
    let said = w.sequence(json!([click("button", "Rename"), click("button", "Save")])).await.expect("a report");
    let (at, last) = stopped(&said);
    assert_eq!(at, 1, "the window's title changed with the first step: {said}");
    assert_eq!(last.text("reason"), Some("window_changed"));
    let (at, last) = stopped(&w.sequence(json!([click("button", "Save")])).await.expect("a report"));
    assert_eq!(at, 1);
    assert!(last.text("message").is_some_and(|message| message.contains("window changed")), "{last}");
    assert_eq!(w.stage.sent(), ["click Rename"]);
}

#[tokio::test]
async fn a_named_step_needs_the_window_observed_first() {
    let w = world("all").await;
    let (at, last) = stopped(&w.sequence(json!([click("button", "Save")])).await.expect("a report"));
    assert_eq!(at, 1);
    assert!(last.text("message").is_some_and(|message| message.contains("Observe the window first")), "{last}");
    assert!(w.stage.sent().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_between_two_steps_sends_nothing_more() {
    let w = world("all").await;
    w.observed().await;
    let cancel = w.turn.cancel.clone();
    *w.stage.after.lock().expect("after") = Some(Box::new(move |_| cancel.cancel()));
    // Whether what was on its way arrived is not known; nothing after it is sent.
    w.sequence(json!([click("button", "Save"), click("button", "Review")])).await.expect_err("stopped");
    assert_eq!(w.stage.sent(), ["click Save"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_takeover_in_the_middle_sends_nothing_more() {
    let w = world("all").await;
    w.observed().await;
    let computer = w.computer.clone();
    *w.stage.after.lock().expect("after") = Some(Box::new(move |count| {
        if count == 1 {
            drop(computer.pause_and_drain());
        }
    }));
    w.sequence(json!([click("button", "Save"), click("button", "Review")])).await.expect_err("stopped");
    assert_eq!(w.stage.sent(), ["click Save"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_step_is_approved_and_a_refusal_at_step_three_of_five_leaves_two_done() {
    let w = world("ask").await;
    w.observed().await;
    let five = json!([click("button", "Save"), click("button", "Review"), click("button", "Confirm"), click("button", "More"), click("button", "Discard")]);
    for answer in ["deny", "approve"] {
        *w.stage.windows.lock().expect("windows") = Stage::form()
            .windows
            .lock()
            .expect("windows")
            .iter()
            .map(|(id, window)| (*id, Win { title: window.title.clone(), rows: window.rows.clone(), over: window.over, open: window.open }))
            .collect();
        w.stage.inputs.lock().expect("inputs").clear();
        w.observed().await;
        let running = tokio::spawn(w.call("computer_sequence", json!({"pid": PID, "window_id": "1", "steps": five.clone()})));
        for (at, title) in
            ["Step 1 of 5: Click button \"Save\"", "Step 2 of 5: Click button \"Review\"", "Step 3 of 5: Click button \"Confirm\""].iter().enumerate()
        {
            let card = w.card().await;
            assert_eq!(card.text("title"), Some(*title));
            assert_eq!(w.stage.sent().len(), at, "nothing is sent before it is approved");
            if at == 2 {
                assert!(card.text("detail").is_some_and(|detail| detail.contains("Window: Review order")), "{card}");
                w.answer(&card, answer);
                break;
            }
            w.answer(&card, "approve");
        }
        if answer == "deny" {
            let error = running.await.expect("task").expect_err("declined");
            assert!(error.message().to_lowercase().contains("declined"), "{}", error.message());
            assert_eq!(w.stage.sent(), ["click Save", "click Review"]);
        } else {
            for _ in 0..2 {
                let card = w.card().await;
                w.answer(&card, "approve");
            }
            let said = text(running.await.expect("task").expect("a sequence"));
            assert_eq!(said.at("ok"), &Value::Bool(true), "{said}");
            assert_eq!(w.stage.sent().len(), 5);
        }
    }
}

#[tokio::test]
async fn a_sequence_drags_with_a_picture_read_first() {
    let w = world("all").await;
    w.observed().await;
    let said = w
        .sequence(json!([
            {"action": "drag", "x": 20, "y": 200, "to_x": 120, "to_y": 200},
            {"action": "drag", "x": 120, "y": 200, "to_x": 120, "to_y": 300},
        ]))
        .await
        .expect("a sequence");
    assert_eq!(said.at("ok"), &Value::Bool(true), "{said}");
    let inputs = w.stage.inputs.lock().expect("inputs");
    assert_eq!(inputs.len(), 2);
    assert_eq!((inputs[0].1.at("from_x").as_i64(), inputs[0].1.at("to_x").as_i64()), (Some(20), Some(120)));
    assert_eq!(said.at("results").as_array().expect("results")[0].text("outcome"), Some("delivered"));
}

#[tokio::test]
async fn a_single_drag_reads_the_window_with_a_picture() {
    // The driver drops the picture's frame on every plain read, so a drag after one never worked.
    for approval in ["all", "ask"] {
        let w = world(approval).await;
        w.observed().await;
        let running =
            tokio::spawn(w.call("computer_act", json!({"pid": PID, "window_id": "1", "action": "drag", "x": 20, "y": 200, "to_x": 120, "to_y": 200})));
        if approval == "ask" {
            let card = w.card().await;
            assert!(card.text("detail").is_some_and(|detail| detail.contains("Drag: (20, 200) to (120, 200)")), "{card}");
            w.answer(&card, "approve");
        }
        running.await.expect("task").expect("a drag");
        assert_eq!(w.stage.sent(), ["drag "]);
    }
}

#[tokio::test]
async fn a_drag_over_a_password_field_is_refused() {
    let w = world("ask").await;
    w.observed().await;
    // It ends in the field, and it passes through it.
    for drag in [(5, 5, 50, 65), (5, 65, 400, 65)] {
        let (x, y, to_x, to_y) = drag;
        let said = w.sequence(json!([{"action": "drag", "x": x, "y": y, "to_x": to_x, "to_y": to_y}])).await.expect("a report");
        let (at, last) = stopped(&said);
        assert_eq!(at, 1);
        assert!(last.text("message").is_some_and(|message| message.contains("password")), "{last}");
    }
    // A field whose place isn't known may be anywhere.
    w.stage.windows.lock().expect("windows").get_mut(&MAIN).expect("main").rows[1].at = None;
    let said = w.sequence(json!([{"action": "drag", "x": 300, "y": 300, "to_x": 310, "to_y": 310}])).await.expect("a report");
    assert_eq!(stopped(&said).0, 1);
    assert!(w.ws.asks.views().is_empty());
    assert!(w.stage.sent().is_empty());
}

#[tokio::test]
async fn a_drag_is_refused_where_the_window_was_not_read_completely() {
    let w = world("all").await;
    w.observed().await;
    w.stage.cut.store(true, Ordering::SeqCst);
    let said = w.sequence(json!([{"action": "drag", "x": 300, "y": 300, "to_x": 310, "to_y": 310}])).await.expect("a report");
    assert_eq!(stopped(&said).0, 1);
    assert!(w.stage.sent().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_window_read_is_saved_only_when_nobody_was_asked() {
    let two = |w: &World, seen: &Value| json!([{"action": "set_value", "element_token": w.token(seen, 0), "text": "Ada"}, {"action": "click", "element_token": w.token(seen, 2), "expect": "delivered"}]);
    // Nobody is asked: a step reads before and after its input.
    let w = world("all").await;
    let seen = w.observed().await;
    let said = w.sequence(two(&w, &seen)).await.expect("a sequence");
    assert_eq!(said.at("ok"), &Value::Bool(true), "{said}");
    assert_eq!(w.stage.reads(), 4);
    let seen = w.observed().await;
    w.call("computer_act", json!({"pid": PID, "action": "click", "element_token": w.token(&seen, 2)})).await.expect("a click");
    assert_eq!(w.stage.reads(), 1);

    // A card was shown: the window may have changed while the person read it.
    let w = world("ask").await;
    let seen = w.observed().await;
    let running = tokio::spawn(w.call("computer_sequence", json!({"pid": PID, "window_id": "1", "steps": two(&w, &seen)})));
    for _ in 0..2 {
        let card = w.card().await;
        w.answer(&card, "approve");
        while w.ws.asks.views().iter().any(|other| other.text("id") == card.text("id")) {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }
    running.await.expect("task").expect("a sequence");
    assert_eq!(w.stage.reads(), 6);
    let seen = w.observed().await;
    let running = tokio::spawn(w.call("computer_act", json!({"pid": PID, "action": "click", "element_token": w.token(&seen, 2)})));
    let card = w.card().await;
    w.answer(&card, "approve");
    running.await.expect("task").expect("a click");
    assert_eq!(w.stage.reads(), 2);
}

#[tokio::test]
async fn a_step_names_its_control_one_way() {
    let w = world("all").await;
    let seen = w.observed().await;
    for step in [
        json!({"action": "click", "role": "button"}),
        json!({"action": "click", "label": "Save"}),
        json!({"action": "click", "role": "button", "label": "Save", "element_token": w.token(&seen, 2)}),
        json!({"action": "click", "role": "button", "label": " "}),
        json!({"action": "drag", "role": "button", "label": "Save"}),
        json!({"action": "drag", "x": 1, "y": 2, "to_x": 3}),
        json!({"action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4, "expect": "changed"}),
        json!({"action": "set_value", "element_token": w.token(&seen, 0), "text": "x", "expect": "delivered"}),
    ] {
        assert!(w.sequence(json!([step])).await.is_err(), "{step}");
    }
    assert!(w.stage.sent().is_empty());
}
