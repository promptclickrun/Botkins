//! Replays scripts of calls that the JavaScript ran on a real workspace (`tests/gen/scenes.mjs`): the handlers, the tools, the store, the
//! scheduler and its check. Every step answers what the JavaScript answered. The ids that differ from run to run are numbered by where they
//! first appear, and the clock is the same on both sides.

mod common;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    sync::{Arc, LazyLock},
};

use bk_base::{Json, Map, Value, json::json, time};
use bk_core::{Answer, Begin, Headless, Opening, Registry, Tool, ToolSource, Turn, Use, Workspace};
use bk_following::{
    Following, Options, install,
    jobs::{Exclusions, Fut},
    matters::{FIELD, Keep},
    runner::owns,
    tools::Tools,
};
use bk_proactive::verifier::{PassCall, PassReply, PassRequest, Upkeep};
use bk_state::{Bot, Chat, Doc, Message};
use common::unfolded;
use parking_lot::Mutex;
use regex::Regex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

static IDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern"));

/// The ids that differ from run to run are numbered by where they first appear (`uuid1`, `uuid2`…), as the script does.
/// A receipt's fingerprint and the id of a delivery are hashes of things that name this run's ids, so only that there is one is compared
/// (the hashes themselves are held to the JavaScript's by the pure cases).
fn hashed(steps: Vec<Value>) -> Vec<Value> {
    static HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[0-9a-f]{64}\b").expect("a pattern"));
    let text = HASH.replace_all(&serde_json::to_string(&steps).expect("json"), "hash").into_owned();
    serde_json::from_str(&text).expect("json again")
}

fn numbered(state: &Value, steps: &[Value]) -> Vec<Value> {
    // Ids of a seeded store are numbered already: this run's own come after them.
    static NUMBERED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"uuid[0-9]+").expect("a pattern"));
    let seeded: HashSet<String> = NUMBERED.find_iter(&state.to_string()).map(|found| found.as_str().to_owned()).collect();
    let mut seen: Vec<String> = Vec::new();
    let plain = serde_json::to_string(steps).expect("json");
    let text = IDS.replace_all(&plain, |found: &regex::Captures| {
        let id = found[0].to_owned();
        let at = seen.iter().position(|known| *known == id).unwrap_or_else(|| {
            seen.push(id);
            seen.len() - 1
        });
        format!("uuid{}", seeded.len() + at + 1)
    });
    serde_json::from_str(&text).expect("json again")
}

/// Where two values first differ, for a failure message.
fn first_diff(want: &Value, got: &Value, path: &str) -> Option<String> {
    match (want, got) {
        (Value::Object(a), Value::Object(b)) => {
            if a.keys().ne(b.keys()) {
                return Some(format!("{path}: keys {:?} vs {:?}", a.keys().collect::<Vec<_>>(), b.keys().collect::<Vec<_>>()));
            }
            a.iter().find_map(|(key, value)| first_diff(value, &b[key], &format!("{path}.{key}")))
        }
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                return Some(format!("{path}: {} items vs {}", a.len(), b.len()));
            }
            a.iter().zip(b).enumerate().find_map(|(at, (a, b))| first_diff(a, b, &format!("{path}[{at}]")))
        }
        _ => (want != got).then(|| format!("{path}: want {want} got {got}")),
    }
}

fn map_of(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

/// What the scripted model and the person's rules do, as the script sets them.
#[derive(Default)]
struct Fake {
    reply: Option<Value>,
    no_model: bool,
    effect: Option<Value>,
    calls: Vec<Value>,
    rules: Option<String>,
    answer: Value,
    throws: bool,
    change_rules: Option<Option<String>>,
    asked: Vec<Value>,
    /// The script holds these calls open, to change things while a check or the silence check is under way.
    hold: bool,
    waiting: VecDeque<oneshot::Sender<Value>>,
    hold_silence: bool,
    quiet: VecDeque<oneshot::Sender<()>>,
}

struct Model {
    fake: Arc<Mutex<Fake>>,
    ws: Mutex<Option<Arc<Workspace>>>,
}

impl Upkeep for Model {
    fn resolve_model<'a>(&'a self, _bot_id: &'a str, _pass: &'a Value) -> bk_proactive::util::Fut<'a, Result<Option<Value>, bk_base::Error>> {
        let none = self.fake.lock().no_model;
        Box::pin(async move { Ok((!none).then(|| json!({"id": "fake"}))) })
    }

    fn run_pass<'a>(&'a self, call: &'a PassCall<'a>, request: &'a PassRequest) -> bk_proactive::util::Fut<'a, Result<PassReply, bk_base::Error>> {
        let (reply, effect, held) = {
            let mut fake = self.fake.lock();
            fake.calls.push(json!({
                "botId": call.bot_id, "pass": call.pass, "instructions": request.instructions, "prompt": request.prompt, "maxOutputTokens": request.max_output_tokens,
            }));
            let held = fake.hold.then(|| {
                let (release, held) = oneshot::channel();
                fake.waiting.push_back(release);
                held
            });
            (fake.reply.clone(), fake.effect.clone(), held)
        };
        if let (Some(effect), Some(ws)) = (effect.as_ref().and_then(|effect| effect.get("push")), self.ws.lock().clone()) {
            let mut state = ws.write();
            if let Some(chat) = state.chat_mut(effect.text("chatId").unwrap_or_default()) {
                chat.messages.push(Message::from_map(map_of(effect.at("message"))));
            }
        }
        Box::pin(async move {
            let reply = match held {
                Some(held) => held.await.ok().filter(|reply| !reply.is_null()),
                None => reply,
            };
            match reply {
                Some(reply) if reply.yes("throws") => Err(bk_base::Error::new("model down")),
                Some(reply) => Ok(PassReply { text: reply.text("text").map(str::to_owned), stop_reason: reply.text("stopReason").map(str::to_owned) }),
                None => Ok(PassReply { text: None, stop_reason: None }),
            }
        })
    }
}

struct Rules(Arc<Mutex<Fake>>);

impl Exclusions for Rules {
    fn preferences(&self, _bot_id: &str) -> Option<String> {
        self.0.lock().rules.clone()
    }

    fn silence(&self, bot_id: &str, candidate: &Value, _cancel: &CancellationToken) -> Fut<Option<Value>> {
        let mut fake = self.0.lock();
        fake.asked.push(json!({"botId": bot_id, "candidate": candidate}));
        if let Some(rules) = fake.change_rules.clone() {
            fake.rules = rules;
        }
        let (throws, answer) = (fake.throws, fake.answer.clone());
        let held = fake.hold_silence.then(|| {
            let (release, held) = oneshot::channel();
            fake.quiet.push_back(release);
            held
        });
        Box::pin(async move {
            if let Some(held) = held {
                held.await.ok();
            }
            if throws { Some(json!({"stage": "error"})) } else { (!answer.is_null()).then_some(answer) }
        })
    }
}

struct Rig {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    registry: Registry,
    following: Arc<Following>,
    fake: Arc<Mutex<Fake>>,
    on: bool,
    exclusions: bool,
    keep: Keep,
    turns: HashMap<String, Arc<Turn>>,
    clock: i64,
    rt: tokio::runtime::Runtime,
}

fn open(dir: &std::path::Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

fn start(ws: &Arc<Workspace>, on: bool, exclusions: bool, keep: Keep, fake: &Arc<Mutex<Fake>>) -> (Registry, Arc<Following>) {
    let mut registry = Registry::default();
    let model = Arc::new(Model { fake: fake.clone(), ws: Mutex::new(Some(ws.clone())) });
    let exclusions: Option<Arc<dyn Exclusions>> = exclusions.then(|| Arc::new(Rules(fake.clone())) as Arc<dyn Exclusions>);
    let following = install(ws, &mut registry, Options { enabled: Some(on), upkeep: model, exclusions, keep });
    (registry, following)
}

fn keep_of(value: &Value) -> Keep {
    let mut keep = Keep::default();
    for (key, limit) in value.as_object().into_iter().flatten() {
        let slot = match key.as_str() {
            "deliveries" => &mut keep.deliveries,
            "sources" => &mut keep.sources,
            "identities" => &mut keep.identities,
            "receipts" => &mut keep.receipts,
            "lifecycle" => &mut keep.lifecycle,
            "reminders" => &mut keep.reminders,
            other => panic!("no such limit: {other}"),
        };
        *slot = limit.as_u64().unwrap_or_default() as usize;
    }
    keep
}

fn rig(state: &Value, on: bool, exclusions: bool, keep: Keep) -> Rig {
    let dir = tempfile::tempdir().expect("a folder");
    let fake = Arc::new(Mutex::new(Fake { rules: Some("rules-1".into()), answer: Value::Null, reply: Some(json!({"text": "{}"})), ..Fake::default() }));
    let ws = open(dir.path());
    {
        let mut guard = ws.write();
        for bot in state.list("bots") {
            guard.bots_mut().push(Bot::from_map(map_of(bot)));
        }
        for chat in state.list("chats") {
            let mut map = map_of(chat);
            let messages = map.shift_remove("messages");
            let mut chat = Chat::from_map(map);
            for message in messages.iter().flat_map(|messages| messages.as_array().into_iter().flatten()) {
                chat.messages.push(Message::from_map(map_of(message)));
            }
            guard.push_chat(chat);
        }
        if let Some(saved) = state.get(FIELD) {
            *guard.key_mut(FIELD) = saved.clone();
        }
    }
    // The host starts on what is saved.
    let (registry, following) = start(&ws, on, exclusions, keep, &fake);
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    Rig { dir, ws, registry, following, fake, on, exclusions, keep, turns: HashMap::new(), clock: 0, rt }
}

/// What a script names that is only known at run time: the host, a matter, an outcome, a job, a revision, a delivery.
fn sub(rig: &Rig, value: &Value) -> Value {
    match value {
        Value::String(text) => {
            let found = rig.following.with_store(&rig.ws, |matters, _| {
                if text == "$host" {
                    return Some(Value::from(matters.host_id()));
                }
                let (kind, at) = text.strip_prefix('$')?.split_once(':')?;
                let at: usize = at.parse().ok()?;
                match kind {
                    "matter" => matters.matters.get(at)?.get("matterId").cloned(),
                    "outcome" => matters.outcomes.get(at)?.get("matterId").cloned(),
                    "job" => matters.matters.get(at)?.at("job").get("jobId").cloned(),
                    "delivery" => matters.deliveries.get(at)?.get("deliveryId").cloned(),
                    "observed" => matters.identities.get(at)?.get("matterId").cloned(),
                    "rev" => matters.matters.get(at)?.get("revision").cloned(),
                    _ => None,
                }
            });
            found.flatten().unwrap_or_else(|| value.clone())
        }
        Value::Array(items) => Value::Array(items.iter().map(|item| sub(rig, item)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), sub(rig, item))).collect()),
        other => other.clone(),
    }
}

/// Does `act`, lets everything run until it is quiet, and gives what the model and the rules were asked meanwhile.
fn seen(rig: &mut Rig, act: impl FnOnce(&Rig)) -> Value {
    {
        let mut fake = rig.fake.lock();
        fake.calls.clear();
        fake.asked.clear();
    }
    let on: &Rig = rig;
    on.rt.block_on(async {
        act(on);
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    });
    let fake = rig.fake.lock();
    json!({"passes": fake.calls, "asked": fake.asked, "held": fake.waiting.len(), "quiet": fake.quiet.len()})
}

/// The tools as a turn of this chat, bot and run would hold them.
fn turn_of(rig: &mut Rig, chat_id: &str, bot_id: &str, run_id: &str) -> Arc<Turn> {
    if let Some(turn) = rig.turns.get(chat_id) {
        if turn.run_id == run_id && turn.bot_id == bot_id {
            return turn.clone();
        }
        let old = rig.turns.remove(chat_id).expect("a turn");
        rig.ws.active.end(&mut rig.ws.write(), &old);
    }
    let turn = Turn::new(&rig.ws, Begin { chat_id: chat_id.into(), run_id: run_id.into(), bot_id: bot_id.into(), ..Begin::default() });
    rig.ws.active.begin(&mut rig.ws.write(), &turn);
    rig.turns.insert(chat_id.into(), turn.clone());
    turn
}

fn tools_of(rig: &Rig, turn: &Arc<Turn>) -> Vec<Tool> {
    if !rig.on {
        return Vec::new();
    }
    Tools(rig.following.clone()).tools(&rig.ws, turn)
}

/// Runs `act` on the store with the state held, as the host does, and gives its answer or its error.
fn store(rig: &Rig, act: impl FnOnce(&mut bk_following::matters::Matters, &mut bk_state::State) -> bk_base::Result<Value>) -> Result<Value, String> {
    rig.following.with_store(&rig.ws, act).unwrap_or(Ok(Value::Null)).map_err(|e| error_text(&e))
}

fn error_text(error: &bk_base::Error) -> String {
    error.message().to_owned()
}

fn step(rig: &mut Rig, op: &str, a: &[Value]) -> Result<Value, String> {
    // What the script names that is only known now is looked up before the state is held.
    let a: Vec<Value> = a.iter().map(|value| sub(rig, value)).collect();
    let a = a.as_slice();
    let text = |at: usize| a.get(at).and_then(Value::as_str).unwrap_or_default().to_owned();
    let int = |at: usize| a.get(at).and_then(Value::as_i64).unwrap_or(0);
    let empty = Value::Null;
    let arg = |at: usize| a.get(at).unwrap_or(&empty).clone();
    let ws = rig.ws.clone();
    let following = rig.following.clone();
    match op {
        "clock" => {
            rig.clock = int(0);
            Ok(Value::Null)
        }
        "read" => following.read(&ws, &arg(0)).map_err(|e| error_text(&e)),
        "mutate" => following.mutate(&ws, &arg(0)).map_err(|e| error_text(&e)),
        "part" => Ok(rig.registry.shown().iter().find(|shown| shown.name == "improvement").map_or(Value::Null, |shown| (shown.make)(&ws, &ws.read()))),
        "rows" => Ok(match following.with_store(&ws, |matters, _| matters.persisted()).flatten() {
            Some(rows) => json!({FIELD: rows}),
            None => json!({}),
        }),
        "events" => Ok(Value::Array(
            following
                .with_store(&ws, |matters, _| {
                    let id = sub_matter(matters.matters.get(int(0) as usize));
                    matters.events(&id)
                })
                .unwrap_or_default(),
        )),
        "observe" => store(rig, |matters, state| matters.observe(&matters.owner_work(state), &arg(0))),
        "track" => store(rig, |matters, state| matters.track(&matters.owner_work(state), &arg(0))),
        "assess" => store(rig, |matters, state| Ok(matters.assess(&matters.owner_work(state), &text(0), text(1).as_str(), &arg(2)))),
        "delivery" => store(rig, |matters, state| matters.record_delivery(&matters.owner_work(state), &arg(0))),
        "resolve" => store(rig, |matters, state| matters.resolve(&matters.owner_work(state), &text(0), &arg(1))),
        "replyTo" => store(rig, |matters, state| {
            let work = matters.owner_work(state);
            let Some(chat) = state.chat(&text(0)).cloned() else { return Ok(json!({"applied": false, "reason": "not-found"})) };
            let owned = owns(&ws, state, &chat);
            matters.resolve_reply(&work, &chat, int(1) as usize, owned, &arg(2))
        }),
        "answerTurn" => store(rig, |matters, state| {
            let work = matters.owner_work(state);
            let Some(chat) = state.chat(&text(0)).cloned() else { return Ok(json!({"applied": false, "reason": "not-found"})) };
            let owned = owns(&ws, state, &chat);
            matters.answer_turn(&work, &chat, &text(1), owned, &arg(2))
        }),
        "context" => store(rig, |matters, state| matters.context(&matters.owner_work(state), &text(0), &arg(1), a.get(2).and_then(Value::as_str))),
        "finish" => store(rig, |matters, _| {
            let snapshot = matters.matters.get(int(0) as usize).cloned().unwrap_or(Value::Null);
            matters.finish_check(&snapshot, &arg(1))
        }),
        "due" => store(rig, |matters, _| matters.due(int(0)).map(Value::Array)),
        "agreed" => store(rig, |matters, _| {
            let found = matters
                .matters
                .get(int(0) as usize)
                .map(|m| (m.text("matterId").unwrap_or_default().to_owned(), m.at("job").text("jobId").unwrap_or_default().to_owned()));
            Ok(found.and_then(|(matter, job)| matters.agreed_reminder(&matter, &job)).unwrap_or(Value::Null))
        }),
        "push" => {
            let mut state = ws.write();
            if let Some(chat) = state.chat_mut(&text(0)) {
                chat.messages.push(Message::from_map(map_of(&arg(1))));
            }
            Ok(Value::Null)
        }
        "chat" => {
            let state = ws.read();
            let Some(chat) = state.chat(&text(0)) else { return Err("no chat".into()) };
            let rows: Vec<Value> = chat
                .messages
                .iter()
                .map(|m| {
                    let mut row = Map::new();
                    for key in ["role", "text", "time", "runId", "clientMessageId", "proactiveRunId", "followUp"] {
                        let value = m.field(key);
                        if !value.is_null() {
                            row.insert(key.into(), value);
                        }
                    }
                    Value::Object(row)
                })
                .collect();
            let unread = chat.field("unread");
            Ok(json!({"time": chat.field("time"), "unread": if unread.is_null() { Value::Null } else { unread }, "messages": rows}))
        }
        "tools" => {
            let turn = turn_of(rig, &text(0), &text(1), &text(2));
            Ok(Value::Array(tools_of(rig, &turn).iter().map(|tool| Value::from(tool.name.clone())).collect()))
        }
        "tool" => {
            let turn = turn_of(rig, &text(0), &text(1), &text(2));
            let tools = tools_of(rig, &turn);
            let Some(tool) = tools.iter().find(|tool| tool.name == text(3)) else { return Ok(Value::from("not offered")) };
            let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "c".into(), args: arg(4), cancel: CancellationToken::new() };
            let answer = rig.rt.block_on(tool.run(used)).map_err(|e| error_text(&e))?;
            let text = match answer {
                Answer::Text(text) => text,
                Answer::Json(value) | Answer::Whole(value) => value.to_string(),
            };
            serde_json::from_str(&text).map_err(|e| e.to_string())
        }
        "stopTurn" => {
            if let Some(turn) = rig.turns.get(&text(0)) {
                turn.state().stopped = true;
            }
            Ok(Value::Null)
        }
        "endTurn" => {
            if let Some(turn) = rig.turns.remove(&text(0)) {
                rig.ws.active.end(&mut rig.ws.write(), &turn);
            }
            Ok(Value::Null)
        }
        "restart" => {
            rig.rt.block_on(ws.store().flush()).map_err(|e| error_text(&e))?;
            rig.turns.clear();
            let ws = open(rig.dir.path());
            let (registry, following) = start(&ws, rig.on, rig.exclusions, rig.keep, &rig.fake);
            rig.ws = ws;
            rig.registry = registry;
            rig.following = following;
            Ok(Value::Null)
        }
        "pass" => {
            let mut fake = rig.fake.lock();
            let spec = arg(0);
            for (key, value) in spec.as_object().into_iter().flatten() {
                match key.as_str() {
                    "reply" => fake.reply = (!value.is_null()).then(|| value.clone()),
                    "noModel" => fake.no_model = value.as_bool().unwrap_or(false),
                    "effect" => fake.effect = (!value.is_null()).then(|| value.clone()),
                    "hold" => fake.hold = value.as_bool().unwrap_or(false),
                    _ => {}
                }
            }
            Ok(Value::Null)
        }
        "exclusions" => {
            let mut fake = rig.fake.lock();
            let spec = arg(0);
            for (key, value) in spec.as_object().into_iter().flatten() {
                match key.as_str() {
                    "answer" => fake.answer = value.clone(),
                    "throws" => fake.throws = value.as_bool().unwrap_or(false),
                    "hold" => fake.hold_silence = value.as_bool().unwrap_or(false),
                    "rules" => fake.rules = value.as_str().map(str::to_owned),
                    "changeRules" => fake.change_rules = Some(value.as_str().map(str::to_owned)),
                    _ => {}
                }
            }
            Ok(Value::Null)
        }
        // The host's clock is the script's: a tick's own time only says what is due.
        "tickStart" => Ok(seen(rig, |_| drop(following.start_due(int(0))))),
        "release" => {
            let reply = arg(0);
            Ok(seen(rig, |rig| {
                if let Some(held) = rig.fake.lock().waiting.pop_front() {
                    held.send(reply).ok();
                }
            }))
        }
        "releaseSilence" => Ok(seen(rig, |rig| {
            if let Some(held) = rig.fake.lock().quiet.pop_front() {
                held.send(()).ok();
            }
        })),
        "patchBot" => {
            let patch = arg(1);
            if let Some(bot) = ws.write().bot_mut(&text(0)) {
                bot.created_by = patch.text("createdBy").map(str::to_owned);
            }
            Ok(Value::Null)
        }
        "patchChat" => {
            let patch = arg(1);
            if let Some(chat) = ws.write().chat_mut(&text(0)) {
                chat.created_by = patch.text("createdBy").map(str::to_owned);
            }
            Ok(Value::Null)
        }
        "tick" => {
            {
                let mut fake = rig.fake.lock();
                fake.calls.clear();
                fake.asked.clear();
            }
            rig.rt.block_on(following.run_due(int(0)));
            let fake = rig.fake.lock();
            Ok(json!({"passes": fake.calls, "asked": fake.asked}))
        }
        other => Err(format!("no such op: {other}")),
    }
}

fn sub_matter(matter: Option<&Value>) -> String {
    matter.and_then(|m| m.text("matterId")).unwrap_or_default().to_owned()
}

#[test]
fn scenes_do_what_javascript_did() {
    let scenes: Vec<Value> =
        serde_json::from_str(&fs::read_to_string(format!("{}/tests/golden/scenes.json", env!("CARGO_MANIFEST_DIR"))).expect("the golden")).expect("JSON");
    for scene in &scenes {
        let name = scene.text("scene").unwrap_or_default();
        // While the host starts, the clock is where the script first puts it.
        let started = scene
            .list("steps")
            .iter()
            .find(|step| step.text("op") == Some("clock"))
            .map_or(0, |step| step.list("a").first().and_then(Value::as_i64).unwrap_or(0));
        let mut rig = time::with_now(started, || rig(scene.at("state"), scene.yes("following"), !scene.has("noExclusions"), keep_of(scene.at("keep"))));
        let steps: Vec<Value> = scene.list("steps").iter().map(|step| unfolded(step, scene.list("shared"))).collect();
        let mut got = Vec::new();
        for want in &steps {
            let (op, a) = (want.text("op").unwrap_or_default(), want.list("a"));
            let mut out = Map::new();
            out.insert("op".into(), op.into());
            out.insert("a".into(), Value::Array(a.to_vec()));
            let clock = rig.clock;
            match time::with_now(clock, || step(&mut rig, op, a)) {
                Ok(_) if op == "clock" => {}
                Ok(value) => {
                    out.insert("r".into(), value);
                }
                Err(error) => {
                    out.insert("err".into(), error.into());
                }
            }
            got.push(Value::Object(out));
        }
        let got = hashed(numbered(scene.at("state"), &got));
        let wanted = hashed(steps.clone());
        let mut bad = Vec::new();
        for (index, (want, got)) in wanted.iter().zip(got.iter()).enumerate() {
            if want.text("op") == Some("clock") {
                continue;
            }
            // The script's `r` of a step that answered nothing is null, which the replay leaves out.
            let mut want = want.clone();
            if want.get("r").is_some_and(Value::is_null) && got.get("r").is_none() {
                want.as_object_mut().map(|map| map.shift_remove("r"));
            }
            if want != *got {
                bad.push(format!(
                    "step {index} {} first difference: {}\n   want {}\n   got  {}",
                    want.text("op").unwrap_or_default(),
                    first_diff(&want, got, "").unwrap_or_default(),
                    serde_json::to_string(&want).unwrap_or_default().chars().take(300).collect::<String>(),
                    serde_json::to_string(got).unwrap_or_default().chars().take(300).collect::<String>(),
                ));
            }
        }
        assert_eq!(steps.len(), got.len(), "{name}: every step ran");
        assert!(bad.is_empty(), "{name}: {} steps differ:\n{}", bad.len(), bad.iter().take(8).cloned().collect::<Vec<_>>().join("\n"));
    }
}
