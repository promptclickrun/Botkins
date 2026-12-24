//! Replays the A2UI host scenarios that `tests/gen/host.mjs` ran on the real JavaScript: the same cards, the same
//! steps, and the same answers, messages sent to the bot, workflow calls and chat contents at the end.

use std::path::PathBuf;
use std::sync::Arc;

use bk_base::{Json, Map, Result, Value, json, time::with_now};
use bk_cards::a2ui_host::{A2ui, ApplyExtra, Who};
use bk_cards::seams::{Board, Payments, Seams, Workflows};
use bk_cards::surfaces;
use bk_core::{Engine, Headless, Opening, Sent, Workspace};
use bk_state::{Bot, Chat, Message, Run};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// The moment the generator holds the JavaScript clock at (2026-01-15T12:30:45.123Z).
const FIXED_NOW: i64 = 1_768_480_245_123;

#[derive(Default)]
struct Scripted {
    sent: Mutex<Vec<Value>>,
}

impl Engine for Scripted {
    fn submit(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.sent.lock().push(json!({"chatId": chat, "prompt": text, "opts": Value::Object(options)}));
        Ok(Sent::default())
    }
}

type Calls = Arc<Mutex<Vec<Value>>>;

struct Flows {
    runs: Vec<Value>,
    calls: Calls,
}

impl Workflows for Flows {
    fn available(&self) -> bool {
        true
    }
    fn find_run(&self, _ws: &Arc<Workspace>, id: &str) -> Option<Value> {
        self.runs.iter().find(|run| run.text("id") == Some(id)).cloned()
    }
    fn respond_approval(&self, _ws: &Arc<Workspace>, run: &str, node: Option<&str>, decision: &str, note: &str) -> Result<()> {
        self.calls.lock().push(json!(["respondApproval", run, node, decision, note]));
        Ok(())
    }
    fn run_manual(&self, _ws: &Arc<Workspace>, workflow: &str, inputs: Map, by: &str) -> Result<Value> {
        self.calls.lock().push(json!(["runManual", workflow, {"inputs": Value::Object(inputs), "triggeredBy": by}]));
        Ok(json!({"id": "wfr-new"}))
    }
}

struct Letters {
    brief: Option<Value>,
    calls: Calls,
}

impl Board for Letters {
    fn read_goal_brief(&self, _ws: &Arc<Workspace>, goal: &str, date: &str, actor: &str) -> Option<Value> {
        self.calls.lock().push(json!(["readGoalBrief", goal, date, actor]));
        self.brief.clone()
    }
    fn mark_goal_letter_read(&self, _ws: &Arc<Workspace>, goal: &str, date: &str, read: bool, actor: &str) -> Result<Value> {
        self.calls.lock().push(json!(["markRead", goal, date, read, actor]));
        Ok(json!({"read": read}))
    }
}

struct Reviews {
    calls: Calls,
}

impl Payments for Reviews {
    fn available(&self) -> bool {
        true
    }
    fn review_action(&self, _ws: &Arc<Workspace>, _chat: &str, surface: &Value, action: &Value) -> Result<Value> {
        self.calls.lock().push(json!(["review", surface.at("surfaceId"), action.at("name")]));
        Ok(json!({"ok": true, "route": "payment"}))
    }
}

/// 64-bit FNV-1a over the UTF-8 bytes, as `tests/gen/lib.mjs` computes it.
fn fnv(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// A long string as the generator keeps it: its length (in UTF-16 units) and hash.
fn shrink(value: Value) -> Value {
    match value {
        Value::String(text) if bk_base::js::len(&text) > 400 => json!({"$h": fnv(&text), "n": bk_base::js::len(&text)}),
        Value::Array(items) => Value::Array(items.into_iter().map(shrink).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, value)| (key, shrink(value))).collect()),
        other => other,
    }
}

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/host.json");
    serde_json::from_str(&std::fs::read_to_string(&path).expect("the golden file")).expect("JSON")
}

fn texts(chat: &Chat) -> Value {
    Value::Array(chat.messages.iter().map(|message: &Message| serde_json::to_value(message).expect("a message")).collect())
}

/// The state the scenarios compare: each chat's messages, and what each run holds of cards.
fn snapshot(ws: &Workspace) -> (Value, Value) {
    let state = ws.read();
    let mut chats: Vec<Value> = state.chats().iter().map(|chat| json!({"id": chat.id, "messages": texts(chat)})).collect();
    chats.sort_by(|a, b| a.text("id").cmp(&b.text("id")));
    let mut ordered: Vec<&Run> = state.runs().iter().collect();
    ordered.sort_by(|a, b| a.id.cmp(&b.id));
    let runs = ordered
        .into_iter()
        .map(|run| {
            let mut out = Map::new();
            out.insert("id".into(), Value::from(run.id.as_str()));
            for key in ["a2uiSurfaces", "a2uiUpdatedIds", "cards"] {
                if let Some(value) = run.extra.get(key) {
                    out.insert(key.into(), value.clone());
                }
            }
            Value::Object(out)
        })
        .collect();
    (Value::Array(chats), Value::Array(runs))
}

fn play(scenario: &Value, team: &Value) -> Value {
    let setup = scenario.at("setup");
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let engine = Arc::new(Scripted::default());
    ws.put_engine(engine.clone());
    ws.set_team(team.clone());
    let calls: Calls = Arc::default();
    {
        let mut state = ws.write();
        for (id, name) in [("bot-alfie", "Alfie"), ("bot-glory", "Glory")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
        }
        let mut chat = Chat { id: "chat-main".into(), bot_id: "bot-alfie".into(), title: Some("Alfie".into()), time: 1, main: Some(true), ..Chat::default() };
        for message in setup.list("messages") {
            chat.messages.push(serde_json::from_value(message.clone()).expect("a message"));
        }
        state.push_chat(chat);
        for run in setup.list("runs") {
            let mut run: Run = serde_json::from_value(run.clone()).expect("a run");
            run.chat_id = "chat-main".into();
            state.add_run(run);
        }
    }
    let seams = Seams {
        workflows: setup.truthy("workflows").then(|| Arc::new(Flows { runs: setup.list("workflowRuns").to_vec(), calls: calls.clone() }) as Arc<dyn Workflows>),
        board: Some(Arc::new(Letters { brief: setup.get("brief").cloned(), calls: calls.clone() })),
        payments: setup.truthy("payments").then(|| Arc::new(Reviews { calls: calls.clone() }) as Arc<dyn Payments>),
        ..Seams::default()
    };
    let host = A2ui::new(seams);

    let mut known: Vec<String> = vec!["chat-main".into()];
    let mut renames: Vec<(String, String)> = Vec::new();
    let mut results = Vec::new();
    for step in scenario.list("steps") {
        let (sent_before, calls_before) = (engine.sent.lock().len(), calls.lock().len());
        let actor = step.text("actor").unwrap_or("owner");
        let chat = step.text("chat").unwrap_or("chat-main");
        let run_id = step.text("run").unwrap_or("run-1");
        let bot = step.text("bot").unwrap_or("bot-alfie");
        let ensure_run = || {
            let mut state = ws.write();
            if state.run(run_id).is_none() {
                state.add_run(Run { id: run_id.into(), chat_id: chat.into(), status: "Working".into(), ..Run::default() });
            }
        };
        let out: Result<Value> = with_now(FIXED_NOW, || match step.text("op").unwrap_or_default() {
            "apply" => {
                ensure_run();
                let extra = step.at("extra");
                let given = ApplyExtra {
                    allow_members: extra.at("allowMembers") == &Value::Bool(true),
                    inline_catalogs: extra.get("inlineCatalogs").and_then(Value::as_array).cloned(),
                    timeout_ms: extra.at("timeoutMs").as_f64(),
                    ..ApplyExtra::default()
                };
                host.apply_messages(&ws, &Who { bot: bot.into(), chat: chat.into(), run: run_id.into(), turn: None }, step.at("messages"), &given)
            }
            "attach" | "legacy" => {
                ensure_run();
                let from = step.whole("from").unwrap_or(0) as usize;
                let mut state = ws.write();
                if let Some((chat, run)) = state.chat_and_run_mut(chat, run_id) {
                    if step.text("op") == Some("attach") {
                        surfaces::attach_run_surfaces(chat, run, Some(bot), from);
                    } else {
                        surfaces::attach_legacy_cards(chat, run, Some(bot), from);
                    }
                }
                Ok(Value::Null)
            }
            "action" => host.action(&ws, chat, step.at("payload"), actor).map(|done| done.answer),
            "function" => host.function(&ws, chat, step.at("payload"), actor).map(|done| done.answer),
            "patch" => host.patch_data(&ws, chat, step.at("payload"), actor),
            "respond" => host.settle_agent_function_response(&ws, chat, step.at("body")),
            "card" => host.card_action(&ws, chat, step.at("target"), step.text("action").unwrap_or_default(), actor).map(|done| done.answer),
            other => panic!("step {other}"),
        });
        let out = match out {
            Ok(value) => value,
            Err(error) => json!({"$error": error.message()}),
        };
        // A chat the host made has a UUID here and a counted name in the JavaScript.
        for chat in ws.read().chats() {
            if !known.contains(&chat.id) {
                renames.push((chat.id.clone(), format!("chat-{}", known.len() + 1)));
                known.push(chat.id.clone());
            }
        }
        let sent: Vec<Value> = engine.sent.lock()[sent_before..].to_vec();
        let made: Vec<Value> = calls.lock()[calls_before..].to_vec();
        results.push(json!({"out": out, "sent": sent, "calls": made}));
    }
    let (chats, runs) = snapshot(&ws);
    let mut text =
        serde_json::to_string(&json!({"results": results, "chats": chats, "runs": runs, "created": renames.iter().map(|(_, name)| name).collect::<Vec<_>>()}))
            .expect("JSON");
    for (id, name) in &renames {
        text = text.replace(id.as_str(), name);
    }
    let mut done: Value = serde_json::from_str(&text).expect("JSON");
    if let Some(chats) = done.get_mut("chats").and_then(Value::as_array_mut) {
        chats.sort_by(|a, b| a.text("id").cmp(&b.text("id")));
    }
    shrink(done)
}

/// Keeps what the Rust side compares: the JavaScript's chats hold fields of the fake that mean nothing here.
fn expected(done: &Value) -> Value {
    let chats: Vec<Value> = done.list("chats").iter().map(|chat| json!({"id": chat.at("id"), "messages": chat.at("messages")})).collect();
    let mut sorted: Vec<&Value> = done.list("runs").iter().collect();
    sorted.sort_by(|a, b| a.text("id").cmp(&b.text("id")));
    let runs: Vec<Value> = sorted
        .into_iter()
        .map(|run| {
            let mut out = Map::new();
            for key in ["id", "a2uiSurfaces", "a2uiUpdatedIds", "cards"] {
                if let Some(value) = run.get(key) {
                    out.insert(key.into(), value.clone());
                }
            }
            Value::Object(out)
        })
        .collect();
    json!({"results": done.at("results"), "chats": chats, "runs": runs, "created": done.at("created")})
}

/// Walks two values and names the first place they differ.
fn first_difference(path: &str, a: &Value, b: &Value) -> Option<String> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for key in x.keys().chain(y.keys()) {
                match (x.get(key), y.get(key)) {
                    (Some(p), Some(q)) => {
                        if let Some(found) = first_difference(&format!("{path}.{key}"), p, q) {
                            return Some(found);
                        }
                    }
                    (p, q) => {
                        return Some(format!(
                            "{path}.{key}: rust {:?} / js {:?}",
                            p.map(|v| v.to_string().chars().take(200).collect::<String>()),
                            q.map(|v| v.to_string().chars().take(200).collect::<String>())
                        ));
                    }
                }
            }
            None
        }
        (Value::Array(x), Value::Array(y)) => {
            if x.len() != y.len() {
                return Some(format!("{path}: rust has {} items, js {}", x.len(), y.len()));
            }
            x.iter().zip(y).enumerate().find_map(|(index, (p, q))| first_difference(&format!("{path}[{index}]"), p, q))
        }
        _ => (a != b).then(|| {
            format!("{path}: rust {} / js {}", a.to_string().chars().take(300).collect::<String>(), b.to_string().chars().take(300).collect::<String>())
        }),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_does_what_the_javascript_does() {
    let all = golden();
    let team = all["team"][0]["o"].clone();
    let rows = all.list("scenarios");
    assert!(rows.len() >= 12, "the golden file has {} scenarios", rows.len());
    let mut failures = Vec::new();
    for row in rows {
        let scenario = row.at("i");
        let name = scenario.text("name").unwrap_or_default();
        let ours = play(scenario, &team);
        if let Some(found) = first_difference("", &ours, &expected(row.at("o"))) {
            failures.push(format!("{name}: {found}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
