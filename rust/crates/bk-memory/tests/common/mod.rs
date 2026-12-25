//! What the golden tests share: a workspace made of JSON, and the cases the JavaScript answered.
#![allow(dead_code)]

use std::{collections::HashMap, path::PathBuf};

use bk_base::{Json, Map, Value};
use bk_core::people::ChatPeople;
use bk_memory::ground::Ground;
use bk_state::{Bot, Chat, Doc, List, Message, Run};

/// A workspace for memory made of JSON.
pub struct World {
    pub dir: PathBuf,
    pub chats: List<Chat>,
    pub runs: Vec<Run>,
    pub bots: Vec<Bot>,
    pub settings: Value,
    pub invited: HashMap<String, Vec<String>>,
}

impl World {
    pub fn new(spec: &Value, dir: PathBuf) -> Self {
        let chats = spec
            .list("chats")
            .iter()
            .map(|chat| {
                let mut map = chat.as_object().cloned().unwrap_or_default();
                let messages = map.shift_remove("messages");
                let mut chat = Chat::from_map(map);
                for message in messages.iter().flat_map(|messages| messages.as_array().into_iter().flatten()) {
                    chat.messages.push(Message::from_map(message.as_object().cloned().unwrap_or_default()));
                }
                chat
            })
            .collect();
        let runs = spec.list("runs").iter().map(|run| Run::from_map(run.as_object().cloned().unwrap_or_default())).collect();
        let bots = spec.list("bots").iter().map(|bot| Bot::from_map(bot.as_object().cloned().unwrap_or_default())).collect();
        let invited = spec
            .object("invited")
            .map(|invited| {
                invited
                    .iter()
                    .map(|(chat, people)| (chat.clone(), people.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect()))
                    .collect()
            })
            .unwrap_or_default();
        Self { dir, chats, runs, bots, settings: spec.get("settings").cloned().unwrap_or_else(|| Value::Object(Map::new())), invited }
    }
}

impl Ground for World {
    fn dir(&self) -> &std::path::Path {
        &self.dir
    }
    fn chat(&self, id: &str) -> Option<&Chat> {
        self.chats.iter().find(|chat| chat.id == id)
    }
    fn chats(&self) -> &List<Chat> {
        &self.chats
    }
    fn run(&self, id: &str) -> Option<&Run> {
        self.runs.iter().find(|run| run.id == id)
    }
    fn bot(&self, id: &str) -> Option<&Bot> {
        self.bots.iter().find(|bot| bot.id == id)
    }
    fn bots(&self) -> &[Bot] {
        &self.bots
    }
    fn settings(&self) -> &Value {
        &self.settings
    }
    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople> {
        Some(ChatPeople { created_by: chat.person().to_owned(), invited: self.invited.get(&chat.id).cloned().unwrap_or_default() })
    }
}

/// One case the JavaScript answered.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub r: Option<Value>,
    pub err: Option<String>,
}

pub fn cases(name: &str) -> Vec<Case> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let list: Vec<Value> = serde_json::from_str(&text).expect("golden is JSON");
    list.into_iter()
        .map(|case| Case {
            f: case.text("f").unwrap_or_default().to_owned(),
            a: case.list("a").to_vec(),
            r: case.get("r").cloned(),
            err: case.text("err").map(str::to_owned),
        })
        .collect()
}

/// Replays every case with `run`, which gives what the Rust code answers (or its error), and fails
/// with the first mismatches.
pub fn replay(name: &str, mut run: impl FnMut(&Case) -> Option<Result<Value, String>>) {
    let mut bad = Vec::new();
    let mut count = 0;
    for case in cases(name) {
        let Some(got) = run(&case) else {
            bad.push(format!("{}: no such function", case.f));
            continue;
        };
        count += 1;
        let want = match (&case.err, &case.r) {
            (Some(err), _) => Err(err.clone()),
            (None, Some(r)) => Ok(r.clone()),
            (None, None) => Ok(Value::Null),
        };
        if got != want {
            bad.push(format!(
                "{} {}\n   want {}\n   got  {}",
                case.f,
                serde_json::to_string(&case.a).unwrap_or_default().chars().take(300).collect::<String>(),
                show(&want),
                show(&got)
            ));
        }
    }
    assert!(bad.is_empty(), "{} of {count} cases differ:\n{}", bad.len(), bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
}

fn show(result: &Result<Value, String>) -> String {
    match result {
        Ok(value) => serde_json::to_string(value).unwrap_or_default().chars().take(400).collect(),
        Err(error) => format!("error: {error}"),
    }
}

pub mod scene {
    //! Scenes: scripts of calls that the JavaScript ran on a real folder. Each step has what the call answered and what it asked of its
    //! neighbours, and a "tree" step has every file of the folder. Ids and the clock of the day are made equal before they are compared.

    use std::{collections::BTreeSet, path::Path, sync::LazyLock};

    use bk_base::{Json, Map, Value};
    use bk_memory::ground::Neighbours;
    use bk_state::State;
    use parking_lot::Mutex;
    use regex::Regex;
    use tempfile::TempDir;

    use super::World;

    /// What the neighbours were asked, as the generator names it.
    pub struct Recorder {
        pub asked: Mutex<BTreeSet<String>>,
        pub bots: Vec<String>,
    }

    impl Recorder {
        fn add(&self, what: String) {
            self.asked.lock().insert(what);
        }
    }

    impl Neighbours for Recorder {
        fn release_bot_sessions(&self, bot_id: &str, _busy: bool) {
            self.add(format!("release:{bot_id}"));
        }
        fn stale_for_bot(&self, bot_id: &str) {
            self.add(format!("stale:{bot_id}"));
        }
        fn stale_all(&self) {
            for bot in &self.bots {
                self.add(format!("stale:{bot}"));
            }
        }
        fn schedule_voice_context(&self, bot_id: &str) {
            self.add(format!("voice:{bot_id}"));
        }
        fn remove_voice_context(&self, bot_id: &str) {
            self.add(format!("voiceRemove:{bot_id}"));
        }
        fn changed(&self) {
            self.add("changed".into());
        }
        fn rebuild_people_derived(&self, _bot_ids: &[String]) {
            self.add("rebuild".into());
        }
    }

    /// A folder, a workspace of JSON and the neighbours, as a scene starts.
    pub struct Rig {
        pub spec: Value,
        pub dir: TempDir,
        pub world: World,
        pub state: State,
        pub nb: Recorder,
    }

    pub const ERASE_KEY: &str = "abababababababababababababababababababababababababababababababab";

    pub fn rig(spec: &Value) -> Rig {
        let dir = tempfile::tempdir().expect("a folder");
        for (rel, text) in spec.object("files").into_iter().flatten() {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
            std::fs::write(path, text.as_str().unwrap_or_default()).expect("a file");
        }
        let owner = dir.path().join("memory").join("@owner");
        std::fs::create_dir_all(&owner).expect("a folder");
        std::fs::write(owner.join(".erase-key"), format!("{ERASE_KEY}\n")).expect("a key");
        let world = World::new(spec, dir.path().to_path_buf());
        let mut state = State::default();
        for chat in &world.chats {
            state.push_chat(chat.clone());
        }
        let bots = world.bots.iter().map(|bot| bot.id.clone()).collect();
        Rig { spec: spec.clone(), dir, world, state, nb: Recorder { asked: Mutex::new(BTreeSet::new()), bots } }
    }

    fn walk(root: &Path, folder: &Path, out: &mut Map) {
        let mut names: Vec<_> = std::fs::read_dir(folder).expect("a folder").filter_map(|entry| entry.ok()).map(|entry| entry.file_name()).collect();
        names.sort();
        for name in names {
            let path = folder.join(&name);
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                // The answers name a file with `/`, as they were recorded.
                let rel = path.strip_prefix(root).expect("inside").to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
                out.insert(rel, Value::from(String::from_utf8_lossy(&std::fs::read(&path).expect("a file")).into_owned()));
            }
        }
    }

    /// Every file under a folder, as text by its path.
    pub fn tree(root: &Path) -> Value {
        let mut out = Map::new();
        walk(root, root, &mut out);
        Value::Object(out)
    }

    fn pick(out: &[Value], reference: &str) -> Value {
        let Some((step, path)) = reference.strip_prefix("$r").and_then(|rest| rest.split_once('.')) else { return Value::Null };
        let mut found = out.get(step.parse::<usize>().unwrap_or(usize::MAX)).map_or(&Value::Null, |step| step.at("r"));
        for key in path.split('.') {
            found = match key.parse::<usize>() {
                Ok(at) if found.is_array() => found.as_array().and_then(|list| list.get(at)).unwrap_or(&Value::Null),
                _ => found.at(key),
            };
        }
        found.clone()
    }

    fn resolve(out: &[Value], value: &Value) -> Value {
        match value {
            Value::String(text) if text.starts_with("$r") => pick(out, text),
            Value::Array(items) => Value::Array(items.iter().map(|item| resolve(out, item)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), resolve(out, item))).collect()),
            other => other.clone(),
        }
    }

    static ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:[a-z]{2,5}_[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b").expect("a pattern")
    });
    static DAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b20(?:2[6-9]|[3-9]\d)-\d\d-\d\d(?:T[0-9:.]+Z)?").expect("a pattern"));
    // The scene's own folder, and behind it the rest of a Windows path to a file in it.
    static FOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[^\s"]*[\\/](?:bk-scene-|\.tmp)[A-Za-z0-9]+((?:\\[^\s"\\]+)*)"#).expect("a pattern"));
    static CLOCK_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(?:17[89]\d|1[89]\d\d|[2-9]\d\d\d)\d{9}\b").expect("a pattern"));

    /// The same value with each id by the order it appears in, and the times of the day it ran as one word. Nothing before September
    /// 2026 is taken for the day's time, and the scripts keep to 2023.
    pub fn normalise(value: &mut Value, seen: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                let ids = ID.replace_all(text, |found: &regex::Captures| {
                    let id = found[0].to_owned();
                    let at = seen.iter().position(|known| *known == id).unwrap_or_else(|| {
                        seen.push(id);
                        seen.len() - 1
                    });
                    format!("<id{}>", at + 1)
                });
                let folder = FOLDER.replace_all(&ids, |found: &regex::Captures| format!("<folder>{}", found[1].replace('\\', "/")));
                let clock = CLOCK_IN_TEXT.replace_all(&folder, "<now>");
                *text = DAY.replace_all(&clock, "<today>").into_owned();
            }
            Value::Number(number) => {
                if number.as_f64().is_some_and(|n| (1.78e12..1e13).contains(&n)) {
                    *value = Value::from("<now>");
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| normalise(item, seen)),
            Value::Object(map) => map.values_mut().for_each(|item| normalise(item, seen)),
            _ => {}
        }
    }

    /// Replays the scenes of a golden file. `ops` answers one step on the rig: its name and arguments.
    pub fn replay(name: &str, ops: impl Fn(&mut Rig, &str, &[Value]) -> Option<Result<Value, String>>) {
        let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
        let scenes: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(&path).expect("a golden file")).expect("JSON");
        let mut bad = Vec::new();
        let mut steps = 0;
        for scene in &scenes {
            let mut rig = rig(scene.at("rig"));
            let mut got: Vec<Value> = Vec::new();
            for step in scene.list("out") {
                let op = step.text("op").unwrap_or_default();
                if op == "tree" {
                    got.push(bk_base::json::json!({"op": "tree", "r": tree(rig.dir.path())}));
                    continue;
                }
                rig.nb.asked.lock().clear();
                let args: Vec<Value> = step.list("a").iter().map(|arg| resolve(&got, arg)).collect();
                let answer = ops(&mut rig, op, &args).unwrap_or_else(|| Err(format!("no such step: {op}")));
                let mut record = Map::new();
                record.insert("op".into(), op.into());
                record.insert("a".into(), step.at("a").clone());
                match answer {
                    Ok(value) => record.insert("r".into(), value),
                    Err(error) => record.insert("err".into(), error.into()),
                };
                record.insert("asked".into(), Value::Array(rig.nb.asked.lock().iter().cloned().map(Value::from).collect()));
                got.push(Value::Object(record));
            }
            let (mut want, mut have) = (scene.list("out").to_vec(), got);
            let (mut seen_want, mut seen_have) = (Vec::new(), Vec::new());
            want.iter_mut().for_each(|step| normalise(step, &mut seen_want));
            have.iter_mut().for_each(|step| normalise(step, &mut seen_have));
            for (at, (want, have)) in want.iter().zip(&have).enumerate() {
                steps += 1;
                // A step that answers nothing has no "r" in the JavaScript either way.
                let (a, b) = (serde_json::to_string(want).unwrap_or_default(), serde_json::to_string(have).unwrap_or_default());
                if a != b {
                    let cut = |text: &str| text.chars().take(700).collect::<String>();
                    bad.push(format!(
                        "{} #{at} {}\n   want {}\n   got  {}",
                        scene.text("name").unwrap_or_default(),
                        want.text("op").unwrap_or_default(),
                        cut(&a),
                        cut(&b)
                    ));
                }
            }
            if want.len() != have.len() {
                bad.push(format!("{}: {} steps wanted, {} made", scene.text("name").unwrap_or_default(), want.len(), have.len()));
            }
        }
        assert!(bad.is_empty(), "{} of {steps} steps differ:\n{}", bad.len(), bad.iter().take(8).cloned().collect::<Vec<_>>().join("\n"));
    }
}
