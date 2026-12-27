//! Scenarios of whole passes on a Rust workspace with a scripted model. `tests/scenario.mjs` ran the same steps on the real JavaScript
//! `Workspace` (seeds in `tests/scenarios/<name>.json`): what the model was asked, what each pass answered, the files of
//! the bot's memory folder, the voice digest requests and the ledger must be the same after every step.

use std::{
    fs,
    path::Path,
    sync::{Arc, LazyLock},
};

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_core::{Ask, Engine, Headless, Opening, Reply, Workspace};
use bk_memory::ground::Neighbours;
use bk_state::{Bot, Chat, Doc, Message, Run};
use bk_upkeep::{
    dreaming::Dream,
    feed,
    links::Links,
    memory,
    passes::Pass,
    people,
    runner::{Options, RunOptions, Upkeep},
    staging::ledger::read_ledger,
};
use parking_lot::Mutex;
use regex::Regex;
use tokio_util::sync::CancellationToken;

/// The model of the scenario: it answers what the step says and keeps what it was asked.
#[derive(Default)]
struct Scripted {
    reply: Mutex<String>,
    asked: Mutex<Vec<(String, String)>>,
}

impl Engine for Scripted {
    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> bk_core::BoxFuture<Result<Reply>> {
        self.asked.lock().push((ask.instructions.clone(), ask.prompt.clone()));
        let text = self.reply.lock().clone();
        Box::pin(async move { Ok(Reply { text, usage: Vec::new() }) })
    }
}

#[derive(Default)]
struct Voice(Mutex<Vec<String>>);

impl Neighbours for Voice {
    fn schedule_voice_context(&self, bot_id: &str) {
        self.0.lock().push(bot_id.to_owned());
    }
}

static IDS: LazyLock<Regex> = LazyLock::new(|| Regex::new("(upkeep|undo|run|promote)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}").expect("a pattern"));
static PROMOTES: LazyLock<Regex> = LazyLock::new(|| Regex::new("prm_[a-z0-9]+_[0-9a-f]{8}").expect("a pattern"));
/// The ids of new items are made from the wall clock and random characters.
static RANDOMS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b([a-z]{3,8}_)01[MN][0-9A-Z]{23}\b").expect("a pattern"));
static TIMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[0-9]{13}\b").expect("a pattern"));

fn normal(value: &Value, clock: i64) -> Value {
    let (ids, promotes, randoms, times) = (&*IDS, &*PROMOTES, &*RANDOMS, &*TIMES);
    match value {
        Value::String(text) => {
            let text = ids.replace_all(text, "$1-ID");
            let text = promotes.replace_all(&text, "prm_ID");
            let text = randoms.replace_all(&text, "${1}ULID");
            Value::from(
                times
                    .replace_all(&text, |found: &regex::Captures| {
                        if found[0].parse::<i64>().is_ok_and(|n| (n - clock).abs() < 3 * 86_400_000) { found[0].to_owned() } else { "TIME".to_owned() }
                    })
                    .into_owned(),
            )
        }
        Value::Number(number) => match number.as_i64() {
            Some(n) if n > 1_000_000_000_000 && (n - clock).abs() > 3 * 86_400_000 => Value::from("TIME"),
            _ => value.clone(),
        },
        Value::Array(list) => Value::Array(list.iter().map(|item| normal(item, clock)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), normal(item, clock))).collect()),
        other => other.clone(),
    }
}

/// Where two values first differ, as a path.
fn first_difference(want: &Value, got: &Value, at: &str) -> Option<String> {
    match (want, got) {
        (Value::Object(a), Value::Object(b)) => a
            .keys()
            .chain(b.keys())
            .find_map(|key| first_difference(a.get(key).unwrap_or(&Value::Null), b.get(key).unwrap_or(&Value::Null), &format!("{at}.{key}"))),
        (Value::Array(a), Value::Array(b)) => {
            (0..a.len().max(b.len())).find_map(|i| first_difference(a.get(i).unwrap_or(&Value::Null), b.get(i).unwrap_or(&Value::Null), &format!("{at}[{i}]")))
        }
        (Value::String(a), Value::String(b)) if a != b => {
            let cut = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
            let show = |text: &str| text.chars().skip(cut.saturating_sub(30)).take(120).collect::<String>();
            Some(format!("{at}: want …{:?}\n      got  …{:?}", show(a), show(b)))
        }
        _ if want != got => Some(format!("{at}: want {want}, got {got}")),
        _ => None,
    }
}

fn walk(root: &Path, at: &Path, out: &mut Map) {
    let Ok(entries) = fs::read_dir(at) else { return };
    let mut names: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
    names.sort();
    for path in names {
        if path.is_dir() {
            walk(root, &path, out);
        } else {
            let rel = path.strip_prefix(root).map(|rel| rel.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            let rel = PROMOTES.replace_all(&rel, "prm_ID").into_owned();
            if !rel.ends_with("upkeep.jsonl") {
                out.insert(rel, Value::from(fs::read_to_string(&path).unwrap_or_default()));
            }
        }
    }
}

fn chat_of(spec: &Value) -> (Chat, Vec<Run>) {
    let mut map = Map::new();
    map.insert("botId".into(), "pip".into());
    map.insert("title".into(), "Chat".into());
    map.insert("createdBy".into(), "owner".into());
    for (key, value) in spec.object("extra").into_iter().flatten() {
        map.insert(key.clone(), value.clone());
    }
    let id = spec.text("id").unwrap_or_default();
    map.insert("id".into(), id.into());
    let messages = spec.list("messages");
    map.insert("time".into(), messages.last().map_or(0, |m| m.number("time").unwrap_or(0.0) as i64).into());
    let mut chat = Chat::from_map(map);
    let mut runs = Vec::new();
    for message in messages {
        chat.messages.push(Message::from_map(message.as_object().cloned().unwrap_or_default()));
        if let Some(run) = message.text("runId") {
            runs.push(Run::from_map(
                json!({"id": run, "chatId": id, "botId": "pip", "status": "Done", "time": message.number("time").unwrap_or(0.0) as i64})
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
            ));
        }
    }
    (chat, runs)
}

fn seed_files(dir: &Path, files: &Map) {
    for (path, body) in files {
        let full = dir.join(path);
        fs::create_dir_all(full.parent().expect("a parent")).expect("a folder");
        let content = match body {
            Value::Array(rows) => {
                let mut text = String::new();
                for row in rows {
                    let mut row = row.as_object().cloned().unwrap_or_default();
                    // An erased entry keeps only the hash of its words; the host key is empty, as in the real host.
                    if let Some(words) = row.shift_remove("erase").and_then(|words| words.as_str().map(str::to_owned)) {
                        row.insert("textHash".into(), bk_memory::guard::continuity_text_hash(&words, "").into());
                    }
                    text.push_str(&serde_json::to_string(&Value::Object(row)).expect("a row"));
                    text.push('\n');
                }
                text
            }
            other => other.as_str().unwrap_or_default().to_owned(),
        };
        fs::write(full, content).expect("a file");
    }
}

#[tokio::test]
async fn two_nights_of_dreams_match_the_javascript() {
    replay("dream").await;
}

#[tokio::test]
async fn memory_passes_match_the_javascript() {
    replay("memory").await;
}

fn memory_workspace(data: &Path, spec: Value) -> Arc<Workspace> {
    let ws = Workspace::open(Opening {
        dir: data.into(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let (chat, runs) = chat_of(&spec);
    let mut state = ws.write();
    state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
    state.add_chat(chat);
    for run in runs {
        state.add_run(run);
    }
    drop(state);
    ws
}

async fn memory_round(upkeep: &Arc<Upkeep>, round: usize) {
    for pass in ["consolidate", "bank-curate"] {
        let options = RunOptions { bot_id: Some("pip".into()), window: Some(format!("{pass}-{round}")), force: true, ..RunOptions::default() };
        let answer = upkeep.run_pass(pass, options).await.expect("ran");
        assert_ne!(answer.text("skipped"), Some("disabled"), "{pass}: {answer}");
    }
}

#[tokio::test]
async fn memory_gets_only_the_admitted_preference_without_a_typed_lesson() {
    use bk_learning::{
        feature::{Config, install_with},
        policy::Options as Policy,
    };
    use bk_memory::files::{read_all_bank_entries, read_bot_daily_entries};
    use bk_upkeep::adapters::{Parts, links_of};
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path();
    let now = bk_base::now_ms() - 1000;
    let pref = "From now on, I prefer dates in ISO format.";
    let ws = memory_workspace(
        data,
        json!({"id":"c1", "messages": [
            {"role":"user", "runId":"old", "time":now, "text":"I prefer red notebooks."},
            {"role":"user", "runId":"off", "time":now+1, "text":"I prefer green notebooks."},
            {"role":"user", "runId":"pref", "time":now+2, "text":pref},
            {"role":"user", "runId":"ask", "time":now+3, "text":"Can you make sure the test job finished?"},
            {"role":"user", "runId":"task", "time":now+4, "text":"Always wait for the sample job.", "taskUpdate":true},
            {"role":"user", "runId":"lesson", "time":now+5, "text":"I prefer metric units."},
            {"role":"user", "runId":"edit", "time":now+6, "text":"I prefer yellow notebooks."},
            {"role":"user", "runId":"result", "time":now+7, "text":"I prefer blue notebooks.", "taskResult":{"taskId":"t1"}},
            {"role":"user", "runId":"costly", "time":now+8, "text":"I prefer dotted notebooks. You deleted my notes."}
        ]}),
    );
    let policy = Policy { enabled: Some(true), loaded_in_use: Some(true), ..Policy::default() };
    let learns = install_with(&ws, &mut bk_core::Registry::default(), Config { policy, ..Config::default() });
    let learn = |learn: bool, revision: i32| {
        let patch = json!({"requestId":format!("test-{revision}"), "expectedRevision":revision, "learn":learn});
        assert!(learns.policy.set(&ws, &mut ws.write(), &patch).expect("policy").yes("applied"));
    };
    let turn = async |run: &str| {
        {
            let state = ws.read();
            learns.climber.admit(&ws, &state, state.chat("c1").expect("chat"), run, None);
        }
        ws.tell(bk_core::Event::Turn { chat: "c1".into(), run: run.into() });
        learns.climber.settle().await;
    };
    learn(true, 0);
    turn("old").await;
    learn(false, 1);
    turn("off").await;
    learn(true, 2);
    let links = links_of(&ws, Parts { learning: Some(learns.clone()), ..Parts::default() });
    let upkeep = Upkeep::new(&ws, links, Options { battery: Some(Arc::new(|| false)), timer: false, ..Options::default() });
    assert_eq!(upkeep.analyze_chat(&ws, "c1").expect("chat").0.owner_messages, 0);
    assert_eq!(upkeep.next_due(), None);
    // An older host could advance only the ordinary input list after off/on.
    let store = bk_learning::store::Store::new(data);
    let mut saved = store.state("pip");
    saved["inputEpoch"] = learns.policy.epoch().into();
    saved["inputs"] = json!({});
    store.save_state("pip", &saved).expect("old host state");
    assert_eq!(upkeep.analyze_chat(&ws, "c1").expect("chat").0.owner_messages, 0, "stale memory inputs");
    turn("pref").await;
    let activity = upkeep.analyze_chat(&ws, "c1").expect("chat").0;
    assert_eq!(activity.owner_messages, 1);
    let scheduled = upkeep.next_due();
    {
        let state = ws.read();
        let chat = state.chat("c1").expect("chat");
        assert!(!learns.climber.review_filter(&state, "pip")(chat, chat.messages.get(2).expect("preference")));
    }
    for id in ["ask", "task", "lesson", "edit", "result", "costly"] {
        turn(id).await;
    }
    let recorded = json!([store.state("pip"), store.signals("pip")]).to_string();
    assert!(!recorded.contains("ISO format") && !recorded.contains("notebooks"));
    ws.write().chat_mut("c1").expect("chat").messages.get_mut(6).expect("message").text = Some("I prefer purple notebooks.".into());
    ws.write().retain_runs(|_| false);
    for pass in memory::passes() {
        upkeep.register_pass(pass).expect("registered");
    }
    for round in 0..2 {
        memory_round(&upkeep, round).await;
        for entries in [read_bot_daily_entries(data, "pip", None, None), read_all_bank_entries(data)] {
            assert_eq!(entries.len(), 1, "{entries:?}");
            assert_eq!(entries[0].text("text"), Some(pref));
            assert_eq!(entries[0].at("source"), &json!({"type":"chat", "chatId":"c1", "message":2, "messageTime":now+2, "botId":"pip"}));
        }
        assert_eq!(fs::read_to_string(data.join("memory/pip/MEMORY.md")).expect("curated"), format!("- {pref}\n"));
    }
    assert!(activity.substantial, "one preference triggers quiet upkeep");
    assert!(scheduled.is_some(), "the recording worker must wake quiet upkeep after the fingerprint is saved");
    let id = read_all_bank_entries(data)[0].text("id").expect("bank id").to_owned();
    let voice = Voice::default();
    {
        let state = ws.read();
        let live = bk_memory::live::Live::new(&ws, &state);
        let memory = bk_memory::memory::Memory::new(&live, &voice);
        assert!(memory.forget_entry(&id, "owner", None).expect("forgotten").yes("ok"));
    }
    memory_round(&upkeep, 2).await;
    assert_eq!(read_all_bank_entries(data).len(), 1);
    assert!(read_all_bank_entries(data)[0].truthy("tombstone"));
    let state = ws.read();
    let live = bk_memory::live::Live::new(&ws, &state);
    let memory = bk_memory::memory::Memory::new(&live, &voice);
    assert!(memory.read("pip").expect("memory").is_empty());
    assert!(memory.undo_forget(&id, None).expect("restored").yes("ok"));
    assert_eq!(memory.read("pip").expect("memory").trim(), format!("- {pref}"));
}

#[tokio::test]
async fn memory_keeps_task_notes_and_quoted_lines_out_of_dreams_and_people() {
    use bk_memory::files::{new_daily_id, utc_day_string};
    const NOW: i64 = 1_760_000_000_000;
    let dir = tempfile::tempdir().expect("a folder");
    let note = "My sister Rosa and I prefer cold tea.";
    let ws = memory_workspace(
        dir.path(),
        json!({"id":"c1", "messages":[
            {"role":"user", "time":NOW-3, "taskUpdate":true, "text":note},
            {"role":"user", "time":NOW-2, "text":"We discussed tea.\n> My brother Luis likes hiking."},
            {"role":"user", "time":NOW-1, "text":"My sister Maya loves hiking. I prefer cold tea."}
        ]}),
    );
    let files = json!({(format!("memory/pip/daily/{}.jsonl", utc_day_string(NOW))):[{
        "v":1, "id":new_daily_id(NOW), "kind":"rule", "text":note, "by":"upkeep:consolidate", "bots":["pip"],
        "confidence":0.9, "sensitivity":"normal", "createdAt":NOW, "observedAt":NOW, "updatedAt":NOW,
        "source":{"type":"chat", "chatId":"c1", "message":0, "messageTime":NOW-3, "botId":"pip"}
    }]});
    seed_files(dir.path(), files.as_object().expect("files"));
    let engine = Arc::new(Scripted::default());
    *engine.reply.lock() = "{}".into();
    ws.put_engine(engine.clone());
    ws.write().settings_mut().put("timezones", json!({"home":"UTC"}));
    ws.write().settings_mut().put("upkeepModel", json!({"id":"scripted-model", "provider":"scripted"}));
    let options = Options { now: Some(Arc::new(|| NOW)), battery: Some(Arc::new(|| false)), timer: false, ..Options::default() };
    let upkeep = Upkeep::new(&ws, Links::default(), options);
    for pass in [Arc::new(Dream) as Arc<dyn Pass>].into_iter().chain(people::passes()) {
        upkeep.register_pass(pass).expect("registered");
    }
    ws.tell(bk_core::Event::Turn { chat: "c1".into(), run: "archived".into() });
    assert!(upkeep.next_due().is_some(), "without policy tracking, the turn wakes quiet upkeep directly");
    for pass in ["people", "dream"] {
        let options = RunOptions { bot_id: (pass == "dream").then(|| "pip".into()), force: true, ..RunOptions::default() };
        let answer = upkeep.run_pass(pass, options).await.expect("ran");
        assert_eq!(answer.text("skipped"), None, "{answer}");
    }
    let index = fs::read_to_string(dir.path().join("memory/@owner/people/index.json")).expect("people");
    let prompt = engine.asked.lock().last().expect("dream prompt").1.clone();
    assert!(prompt.contains("We discussed tea."));
    for text in [index, prompt] {
        assert!(text.contains("Maya") && !text.contains("Rosa") && !text.contains("Luis"), "{text}");
    }
}

#[tokio::test]
async fn memory_rechecks_the_whole_owner_sentence_before_promotion() {
    use bk_memory::files::{new_bank_id, new_daily_id, read_all_bank_entries, read_bot_daily_entries, utc_day_string};
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path();
    let now = bk_base::now_ms() - 1000;
    let standing = "From now on, can you use ISO dates?";
    let mixed = "I prefer tea. Restart the sample job.";
    let other = "Always use square labels.";
    let ws = memory_workspace(
        data,
        json!({"id":"c1", "messages":[
            {"role":"user", "time":now, "text":"Always wait for the sample job.", "taskUpdate":true},
            {"role":"user", "time":now+1, "text":"> I prefer coffee."},
            {"role":"user", "time":now+2, "text":mixed},
            {"role":"user", "time":now+3, "text":standing},
            {"role":"user", "time":now+4, "text":other, "sender":"helper"},
            {"role":"user", "time":now+5, "text":"For this run, always use long names."}
        ]}),
    );
    for (id, extra) in [("task", json!({"taskId":"t1"})), ("elsewhere", json!({"botId":"another"}))] {
        let (chat, _) = chat_of(&json!({"id":id,"extra":extra,"messages":[{"role":"user","time":now,"text":other}]}));
        ws.write().add_chat(chat);
    }
    let entry = |id: String, index: i64, text: &str, by: &str| {
        json!({
            "v":1, "id":id, "kind":"rule", "text":text, "confidence":0.9, "sensitivity":"normal", "by":by,
            "source":{"type":"chat", "chatId":"c1", "message":index, "messageTime":now+index, "botId":"pip"},
            "bots":["pip"], "createdAt":now, "observedAt":now, "updatedAt":now
        })
    };
    let auto = "upkeep:consolidate";
    let wrong_chat = |chat: &str| {
        let mut row = entry(new_bank_id(now), 0, other, auto);
        row["source"]["chatId"] = chat.into();
        row
    };
    let files = json!({
        "memory/@owner/bank/rule.jsonl":[entry(new_bank_id(now), 0, "Never restart a build.", auto), entry(new_bank_id(now), 2, mixed, auto),
            entry(new_bank_id(now), 4, other, auto), entry(new_bank_id(now), 5, "always use long names.", auto), wrong_chat("task"), wrong_chat("elsewhere")],
        (format!("memory/pip/daily/{}.jsonl", utc_day_string(now))):[entry(new_daily_id(now), 1, "I prefer espresso.", auto),
            entry(new_daily_id(now), 3, standing, auto), entry(new_daily_id(now), 2, "Writes replies in English.", "bot")]
    });
    seed_files(data, files.as_object().expect("files"));
    let upkeep = Upkeep::new(&ws, Links::default(), Options { battery: Some(Arc::new(|| false)), timer: false, ..Options::default() });
    upkeep.register_pass(Arc::new(memory::BankCurate)).expect("registered");
    for round in 0..2 {
        let options = RunOptions { bot_id: Some("pip".into()), window: Some(format!("test-{round}")), force: true, ..RunOptions::default() };
        upkeep.run_pass("bank-curate", options).await.expect("ran");
        let file = fs::read_to_string(data.join("memory/pip/MEMORY.md")).expect("curated");
        let mut lines = file.lines().collect::<Vec<_>>();
        lines.sort();
        assert_eq!(lines, ["- From now on, can you use ISO dates?", "- Writes replies in English."]);
        assert_eq!(read_bot_daily_entries(data, "pip", None, None).len(), 3);
        assert_eq!(read_all_bank_entries(data).len(), 8);
    }
}

#[tokio::test]
async fn feed_passes_match_the_javascript() {
    replay("feed").await;
}

#[tokio::test]
async fn people_passes_match_the_javascript() {
    replay("people").await;
}

/// A bot that is used every day has tens of thousands of messages, and everyone waits while the state is held: which posts were
/// talked about, what was said yesterday and whom the owner spoke of is looked for when it is free. In a debug build a pass that
/// asks for the files of memory with the state held fails at once.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_past_is_looked_through_while_the_state_is_free() {
    const NOW: i64 = 1_800_000_000_000;
    let dir = tempfile::tempdir().expect("a temporary folder");
    let opening =
        Opening { dir: dir.path().join("data"), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let engine = Arc::new(Scripted::default());
    *engine.reply.lock() = json!({"dream": [], "synthesis": [], "stateItems": [], "closedRepairs": []}).to_string();
    ws.put_engine(engine.clone());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.settings_mut().put("timezones", json!({"home": "UTC"}));
        state.settings_mut().put("upkeepModel", json!({"id": "scripted-model", "provider": "scripted"}));
        let idea = |id: &str, title: &str| json!({"id": id, "botId": "pip", "kind": "idea", "status": "open", "title": title, "category": "Garden"});
        *state.key_mut("board") = json!([idea("idea-77", "Raised garden beds"), idea("idea-78", "A rain barrel")]);
        // One message an hour, six weeks long. One of the ideas was talked about at the beginning.
        let messages: Vec<Value> = (0..1000)
            .map(|at| {
                let text = if at == 3 {
                    "Tell me about idea-77.".to_owned()
                } else if at == 5 {
                    "My sister Rosa lives in Lisbon.".to_owned()
                } else if at == 7 {
                    "I always prefer tea in the morning.".to_owned()
                } else {
                    format!("The seedlings need water, number {at}.")
                };
                json!({"role": if at % 2 == 0 { "assistant" } else { "user" }, "text": text, "time": NOW - (1000 - at) * 3_600_000, "runId": format!("r{at}")})
            })
            .collect();
        let (chat, runs) = chat_of(&json!({"id": "old", "messages": messages}));
        state.add_chat(chat);
        for run in runs {
            state.add_run(run);
        }
    }
    let options = Options { now: Some(Arc::new(|| NOW)), battery: Some(Arc::new(|| false)), timer: false, ..Options::default() };
    let upkeep = Upkeep::new(&ws, Links::default(), options);
    for pass in [Arc::new(Dream) as Arc<dyn Pass>].into_iter().chain(feed::passes()).chain(memory::passes()).chain(people::passes()) {
        upkeep.register_pass(pass).expect("registered");
    }
    let store = ws.store();
    for pass in ["feed-taste", "dream", "people", "consolidate"] {
        store.flush().await.expect("written");
        store.rest(&std::collections::HashSet::new());
        let (held, all) = (store.message_page_reads_held(), store.message_page_reads());
        let bot_id = (pass != "people").then(|| "pip".to_owned());
        let options = RunOptions { bot_id, trigger: Some("nightly".into()), ..RunOptions::default() };
        let answer = upkeep.run_pass(pass, options).await.expect("ran");
        assert_eq!(answer.text("skipped"), None, "{pass}: {answer}");
        assert!(store.message_page_reads() - all >= 8, "{pass}: it looks through the whole chat");
        assert_eq!(store.message_page_reads_held(), held, "{pass}: everyone waited while old messages were read");
    }
    let taste = fs::read_to_string(dir.path().join("data/memory/pip/feed-taste.md")).expect("the summary");
    assert!(taste.contains("1 discussed"), "{taste}");
    let people = fs::read_to_string(dir.path().join("data/memory/@owner/people/index.json")).expect("the people");
    assert!(people.contains("Rosa"), "{people}");
    let notes = bk_memory::files::read_bot_daily_entries(&dir.path().join("data"), "pip", None, None);
    assert!(notes.iter().any(|note| note.text("text") == Some("I always prefer tea in the morning.")), "{notes:?}");
    let asked = engine.asked.lock().last().expect("a question").1.clone();
    let day = |at: usize| asked.contains(&format!("number {at}."));
    assert_eq!([day(967), day(968), day(991), day(992)], [false, true, true, false], "the dream is of the whole day before: {asked}");
}

async fn replay(name: &str) {
    let read = |path: String| fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let scenario: Value = serde_json::from_str(&read(format!("{}/tests/scenarios/{name}.json", env!("CARGO_MANIFEST_DIR")))).expect("JSON");
    let golden: Vec<Value> = serde_json::from_str(&read(format!("{}/tests/golden/scenario-{name}.json", env!("CARGO_MANIFEST_DIR")))).expect("JSON");
    let dir = tempfile::tempdir().expect("a temporary folder");
    let data = dir.path().join("data");
    let ws = Workspace::open(Opening {
        dir: data.clone(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let engine = Arc::new(Scripted::default());
    ws.put_engine(engine.clone());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.settings_mut().put("timezones", json!({"home": "UTC"}));
        state.settings_mut().put("upkeepModel", json!({"id": "scripted-model", "provider": "scripted"}));
    }
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(scenario.number("start").unwrap_or(0.0) as i64));
    let voice = Arc::new(Voice::default());
    let links = Links { neighbours: voice.clone(), ..Links::default() };
    let reading = clock.clone();
    let upkeep = Upkeep::new(
        &ws,
        links,
        Options {
            now: Some(Arc::new(move || reading.load(std::sync::atomic::Ordering::SeqCst))),
            battery: Some(Arc::new(|| false)),
            timer: false,
            ..Options::default()
        },
    );
    let passes: Vec<Arc<dyn Pass>> =
        [Arc::new(Dream) as Arc<dyn Pass>].into_iter().chain(memory::passes()).chain(people::passes()).chain(feed::passes()).collect();
    for pass in passes {
        upkeep.register_pass(pass).expect("registered");
    }

    let mut promoted: Vec<String> = Vec::new();
    let steps = scenario.list("steps");
    assert_eq!(steps.len(), golden.len());
    let mut bad = Vec::new();
    for (step, want) in steps.iter().zip(&golden) {
        let now = step.number("now").map(|n| n as i64).unwrap_or_else(|| clock.load(std::sync::atomic::Ordering::SeqCst));
        clock.store(now, std::sync::atomic::Ordering::SeqCst);
        for chat in step.list("chats") {
            let (chat, runs) = chat_of(chat);
            let mut state = ws.write();
            state.add_chat(chat);
            for run in runs {
                state.add_run(run);
            }
        }
        if let Some(board) = step.get("board") {
            let mut state = ws.write();
            if let Value::Array(held) = state.key_mut("board") {
                held.extend(board.as_array().cloned().unwrap_or_default());
            } else {
                *state.key_mut("board") = board.clone();
            }
        }
        if let Some(files) = step.object("files") {
            seed_files(&data, files);
        }
        engine.asked.lock().clear();
        if let Some(reply) = step.get("reply") {
            *engine.reply.lock() = reply.as_str().map_or_else(|| reply.to_string(), str::to_owned);
        }
        voice.0.lock().clear();
        let result = if let Some(which) = step.number("undo") {
            upkeep.undo(&Value::from("pip"), Some(&Value::from(promoted[which as usize].as_str()))).await.expect("undone")
        } else {
            let answer = upkeep
                .run_pass(
                    step.text("pass").unwrap_or("dream"),
                    RunOptions {
                        bot_id: Some("pip".into()),
                        trigger: Some(step.text("trigger").unwrap_or("nightly").into()),
                        force: step.at("force") == &Value::Bool(true),
                        ..RunOptions::default()
                    },
                )
                .await
                .expect("ran");
            promoted.push(answer.text("promoteId").unwrap_or_default().to_owned());
            answer
        };
        let asked = engine.asked.lock().clone();
        let mut files = Map::new();
        walk(&data, &data.join("memory"), &mut files);
        let ledger: Vec<Value> = ["pip", "owner"]
            .iter()
            .flat_map(|scope| read_ledger(&data, scope, 50, false).expect("a ledger"))
            .map(|mut row| {
                if row.text("status") == Some("undone") {
                    row.put("at", 0);
                }
                // Hashes of files that hold random ids differ from run to run: the files are compared as they are.
                if let Some(Value::Array(targets)) = row.get_mut("targets") {
                    for target in targets.iter_mut() {
                        for key in ["baseHash", "newHash"] {
                            if target.filled(key).is_some() {
                                target.put(key, "HASH");
                            }
                        }
                    }
                }
                for key in ["runId", "promoteId"] {
                    if row.filled(key).is_some() {
                        row.put(key, "ID");
                    }
                }
                row
            })
            .collect();
        let got = normal(
            &json!({
                "name": step.text("name"),
                "result": {"ok": result.get("ok"), "status": result.get("status"), "skipped": result.get("skipped"), "summary": result.get("summary"), "reason": result.get("reason"), "rejected": result.get("rejected")},
                "prompt": asked.last().map(|(_, prompt)| prompt.clone()),
                "instructions": asked.last().map(|(instructions, _)| instructions.clone()),
                "voice": voice.0.lock().clone(),
                "board": if ws.read().key("board").is_null() { json!([]) } else { ws.read().key("board").clone() },
                "files": files,
                "ledger": ledger,
            }),
            now,
        );
        let name = step.text("name").unwrap_or_default();
        for key in ["result", "prompt", "instructions", "voice", "board", "ledger"] {
            let mut expected = want.at(key).clone();
            // JavaScript leaves undefined fields out; a missing one is the same as null here.
            if let Value::Object(map) = &mut expected {
                map.retain(|_, value| !value.is_null());
            }
            let mut found = got.at(key).clone();
            if let Value::Object(map) = &mut found {
                map.retain(|_, value| !value.is_null());
            }
            if found != expected {
                bad.push(format!("{name}: {key} {}", first_difference(&expected, &found, "").unwrap_or_default()));
            }
        }
        let want_files = want.object("files").cloned().unwrap_or_default();
        let got_files = got.object("files").cloned().unwrap_or_default();
        for key in want_files.keys().chain(got_files.keys()) {
            if want_files.get(key) != got_files.get(key) {
                bad.push(format!(
                    "{name}: file {key} {}",
                    first_difference(want_files.get(key).unwrap_or(&Value::Null), got_files.get(key).unwrap_or(&Value::Null), "").unwrap_or_default()
                ));
            }
        }
    }
    bad.dedup();
    assert!(bad.is_empty(), "{} differences:\n{}", bad.len(), bad.iter().take(10).cloned().collect::<Vec<_>>().join("\n"));
}
