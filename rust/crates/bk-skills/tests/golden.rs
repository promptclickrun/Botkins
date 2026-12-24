//! The skills on a real workspace, against what the JavaScript host did with the same steps (`tests/golden/scenarios.json`, made by
//! `tests/generate.mjs`): the same files are made, the same calls follow, and then the same answers (refusals word for word), the same files
//! (names, kinds, modes, bytes) and the same state must come out.

#![cfg(unix)]

use std::{
    collections::HashSet,
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Json, Map, Value, js, json};
use bk_core::{Feature, Headless, Opening, Registry, Workspace};
use bk_plugins::{
    feature::services::{Added, Integrations},
    util::sha256_hex,
};
use bk_skills::{Neighbours, Options, SkillKeeper};
use bk_state::Bot;
use tokio_util::sync::CancellationToken;

struct Reachable(bool);
impl Neighbours for Reachable {
    fn reachable(&self) -> bool {
        self.0
    }
}

const ROOTS: [&str; 4] = ["skills", ".agent-skills", ".agent-learned-skills", ".agent-catalog-skills"];

fn bundled_folder() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/skills").canonicalize().expect("the skills that ship with the app")
}

struct Host {
    ws: Arc<Workspace>,
    keeper: Arc<SkillKeeper>,
    base: PathBuf,
    data: PathBuf,
    ext: PathBuf,
    bundled: String,
    ids: Vec<String>,
    made: Vec<Bot>,
    before: Vec<(String, Value)>,
    last_state: Option<String>,
    _dir: tempfile::TempDir,
}

fn is_hex(bytes: &[u8]) -> bool {
    bytes.iter().all(u8::is_ascii_hexdigit)
}

fn is_uuid_at(bytes: &[u8]) -> bool {
    bytes.len() >= 36
        && is_hex(&bytes[0..8])
        && bytes[8] == b'-'
        && is_hex(&bytes[9..13])
        && bytes[13] == b'-'
        && is_hex(&bytes[14..18])
        && bytes[18] == b'-'
        && is_hex(&bytes[19..23])
        && bytes[23] == b'-'
        && is_hex(&bytes[24..36])
}

impl Host {
    fn new(reachable: bool) -> Self {
        let dir = tempfile::Builder::new().prefix("botkins-skills-").tempdir().expect("a temporary folder");
        let base = dir.path().canonicalize().expect("its real path");
        let data = base.join("data");
        let ext = base.join("ext");
        fs::create_dir_all(&data).expect("data");
        fs::create_dir_all(&ext).expect("ext");
        let opening =
            Opening { dir: data.clone(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        {
            let mut state = ws.write();
            for (id, name, role, instructions) in [
                ("pip", "Pip", "Everyday helper", "Help the user plan, write and think clearly."),
                ("scout", "Scout", "Research partner", "Help investigate questions. Distinguish evidence from inference."),
                ("patch", "Patch", "Coding companion", "Help write and explain maintainable software."),
            ] {
                state.bots_mut().push(Bot {
                    id: id.into(),
                    name: name.into(),
                    role: Some(role.into()),
                    instructions: Some(instructions.into()),
                    ..Bot::default()
                });
            }
        }
        let bundled = bundled_folder();
        let mut registry = Registry::default();
        let servers = bk_mcp::feature::install(&ws, &mut registry);
        let keeper = bk_skills::install(
            &ws,
            &mut registry,
            Options { bundled: vec![bundled.clone()], neighbours: Arc::new(Reachable(reachable)), mcp: Some(servers.integrations.clone()) },
        );
        ws.set_registry(registry);
        keeper.migrate(&mut ws.write());
        Self {
            ws,
            keeper,
            base,
            data,
            ext,
            bundled: bundled.to_string_lossy().into_owned(),
            ids: Vec::new(),
            made: Vec::new(),
            before: Vec::new(),
            last_state: None,
            _dir: dir,
        }
    }

    /// What a text keeps of the temporary folder, and of the names that are made at random (eight characters between dots, before new, old and tmp).
    fn places(&self, text: &str) -> String {
        let text = text.replace(self.base.to_string_lossy().as_ref(), "@root").replace(&self.bundled, "@bundled");
        let bytes = text.as_bytes();
        let mut out = String::new();
        let mut at = 0;
        while at < text.len() {
            let staged = ["import-", "install-"].iter().find(|word| {
                bytes[at] == b'.'
                    && text[at + 1..].starts_with(**word)
                    && bytes.len() >= at + 1 + word.len() + 6
                    && bytes[at + 1 + word.len()..at + 1 + word.len() + 6].iter().all(u8::is_ascii_alphanumeric)
            });
            if let Some(word) = staged {
                out.push_str(&format!(".{word}<r>"));
                at += 1 + word.len() + 6;
                continue;
            }
            let masked = ["new", "old", "tmp"].iter().find(|word| {
                bytes[at] == b'.'
                    && bytes.len() >= at + 10 + word.len()
                    && is_hex(&bytes[at + 1..at + 9])
                    && bytes[at + 9] == b'.'
                    && text[at + 10..].starts_with(**word)
            });
            if let Some(word) = masked {
                out.push_str(&format!(".<r>.{word}"));
                at += 10 + word.len();
            } else {
                let next = text[at..].chars().next().map_or(1, char::len_utf8);
                out.push_str(&text[at..at + next]);
                at += next;
            }
        }
        out
    }

    /// A text with the ids made at random numbered in the order they are seen, as the generator does.
    fn numbered(&mut self, text: &str) -> String {
        let bytes = text.as_bytes();
        let mut out = String::new();
        let mut at = 0;
        while at < text.len() {
            if is_uuid_at(&bytes[at..]) && text.is_char_boundary(at + 36) {
                let id = &text[at..at + 36];
                let index = self.ids.iter().position(|seen| seen == id).unwrap_or_else(|| {
                    self.ids.push(id.to_owned());
                    self.ids.len() - 1
                });
                out.push_str(&format!("<id{index}>"));
                at += 36;
            } else {
                let next = text[at..].chars().next().map_or(1, char::len_utf8);
                out.push_str(&text[at..at + next]);
                at += next;
            }
        }
        out
    }

    fn clean(&mut self, value: &Value) -> Value {
        let text = self.places(&js::stringify(value));
        serde_json::from_str(&self.numbered(&text)).expect("JSON again")
    }

    fn with_paths(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => {
                if let Some(rest) = text.strip_prefix("@ext") {
                    Value::from(format!("{}{rest}", self.ext.display()))
                } else if let Some(rest) = text.strip_prefix("@data") {
                    Value::from(format!("{}{rest}", self.data.display()))
                } else {
                    value.clone()
                }
            }
            Value::Array(list) => Value::Array(list.iter().map(|item| self.with_paths(item)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), self.with_paths(item))).collect()),
            _ => value.clone(),
        }
    }

    /// The files below the skill folders and the folder of outside files, as the generator keeps them.
    fn files(&self) -> Vec<(String, Value)> {
        let mut out = Vec::new();
        for root in ROOTS {
            self.walk(&self.data.join(root), &format!("data/{root}"), &mut out);
        }
        self.walk(&self.ext, "ext", &mut out);
        out
    }

    fn walk(&self, path: &Path, name: &str, out: &mut Vec<(String, Value)>) {
        let Ok(info) = fs::symlink_metadata(path) else { return };
        let mode = format!("{:o}", info.permissions().mode() & 0o777);
        if info.file_type().is_symlink() {
            let to = fs::read_link(path).map(|to| to.to_string_lossy().into_owned()).unwrap_or_default();
            out.push((name.into(), json!({ "t": "l", "to": self.places(&to) })));
        } else if info.is_dir() {
            out.push((name.into(), json!({ "t": "d", "m": mode })));
            let mut entries: Vec<String> = fs::read_dir(path)
                .map(|list| list.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
                .unwrap_or_default();
            entries.sort();
            for entry in entries {
                self.walk(&path.join(&entry), &format!("{name}/{entry}"), out);
            }
        } else {
            let Ok(bytes) = fs::read(path) else {
                out.push((name.into(), json!({ "t": "f", "m": mode, "c": "<unreadable>" })));
                return;
            };
            let text = String::from_utf8_lossy(&bytes).into_owned();
            let content =
                if bytes.len() <= 500 && !text.contains('\u{fffd}') { self.places(&text) } else { format!("{}:{}", bytes.len(), &sha256_hex(&bytes)[..16]) };
            out.push((name.into(), json!({ "t": "f", "m": mode, "c": content })));
        }
    }

    fn state(&mut self) -> Value {
        let ws = self.ws.clone();
        let state = ws.read();
        let mut out = Map::new();
        out.insert("skills".into(), state.key("skills").clone());
        if !state.key("newBotOff").is_null() {
            out.insert("newBotOff".into(), state.key("newBotOff").clone());
        }
        let bots: Vec<Value> = state
            .bots()
            .iter()
            .map(|bot| {
                let row = serde_json::to_value(bot).unwrap_or(Value::Null);
                let mut kept = Map::new();
                kept.insert("id".into(), json!(bot.id));
                for key in ["skillsOff", "mcpOff", "mcpExposure", "learnedSkills", "catalogSkills", "bundle", "sources"] {
                    if let Some(value) = row.get(key) {
                        kept.insert(key.into(), value.clone());
                    }
                }
                Value::Object(kept)
            })
            .collect();
        out.insert("bots".into(), Value::Array(bots));
        let servers: Vec<Value> = state
            .key("mcpServers")
            .as_array()
            .map(|list| list.iter().map(|server| json!([server.at("name"), server.at("type")])).collect())
            .unwrap_or_default();
        out.insert("servers".into(), Value::Array(servers));
        drop(state);
        self.clean(&Value::Object(out))
    }

    fn decode(&mut self, value: &Value) -> Value {
        match value {
            Value::Array(list) => Value::Array(list.iter().map(|item| self.decode(item)).collect()),
            Value::Object(map) => {
                if let Some(id) = map.get("$bot") {
                    return serde_json::to_value(self.ws.read().bot(id.as_str().unwrap_or_default())).unwrap_or(Value::Null);
                }
                if let Some(spec) = map.get("$new") {
                    let bot: Bot = serde_json::from_value(spec.clone()).expect("a bot");
                    let row = serde_json::to_value(&bot).unwrap_or(Value::Null);
                    self.made.retain(|held| held.id != bot.id);
                    self.made.push(bot);
                    return row;
                }
                if let Some(list) = map.get("$set") {
                    return self.decode(list);
                }
                if let Some(path) = map.get("$folder") {
                    let wanted = self.with_paths(path);
                    let state = self.ws.read();
                    let skills = state.key("skills");
                    let found = skills
                        .list("folders")
                        .iter()
                        .chain(skills.list("plugins"))
                        .find(|folder| folder.get("path") == Some(&wanted))
                        .and_then(|folder| folder.get("id").cloned());
                    return found.unwrap_or_else(|| json!("<none>"));
                }
                if let Some(measure) = map.get("$measure") {
                    return measure.clone();
                }
                if map.len() == 1 && map.contains_key("$files") {
                    return map["$files"].clone();
                }
                Value::Object(map.iter().map(|(key, item)| (key.clone(), self.decode(item))).collect())
            }
            _ => value.clone(),
        }
    }

    fn bot(&self, args: &[Value]) -> Bot {
        let id = args.first().and_then(|bot| bot.text("id")).unwrap_or_default();
        self.ws.read().bot(id).cloned().unwrap_or_else(|| panic!("no bot {id}"))
    }

    fn files_of(args: &Value) -> Vec<(String, Vec<u8>)> {
        args.as_object()
            .map(|map| map.iter().map(|(path, text)| (path.clone(), text.as_str().unwrap_or_default().as_bytes().to_vec())).collect())
            .unwrap_or_default()
    }

    /// One call of `ws.integrations`, as the generator names it.
    fn call(&mut self, name: &str, args: &[Value]) -> bk_base::Result<Value> {
        let keeper = self.keeper.clone();
        let null = Value::Null;
        let at = |index: usize| args.get(index).unwrap_or(&null);
        match name {
            "skills" => Ok(Value::Array(keeper.skills())),
            "folders" => Ok(keeper.folders()),
            "readSkill" => keeper.read_skill(at(0)),
            "saveSkill" => keeper.save_skill(at(0)),
            "removeSkill" => keeper.remove_skill(at(0)),
            "removeFolder" => keeper.remove_folder(at(0)),
            "setSkillEnabled" => keeper.set_skill_enabled(at(0), at(1).as_bool().unwrap_or(false)),
            "addFromFolder" => match keeper.add_from_folder(at(0).as_str().unwrap_or(""), at(1).get("bots").unwrap_or(&null))? {
                Added::Skills(value) => Ok(value),
                Added::Plugin(_) => {
                    Err(bk_base::Error::new("This folder is a plugin, which can run commands on this computer. It is not added as a folder of skills."))
                }
            },
            "importSkillFolders" => {
                let paths: Vec<PathBuf> = at(0).as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(PathBuf::from)).collect()).unwrap_or_default();
                let replace: Vec<String> = at(1).as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                let standalone: HashSet<PathBuf> =
                    at(3).as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(PathBuf::from)).collect()).unwrap_or_default();
                let bots = args.get(4).filter(|bots| !bots.is_null());
                keeper.import_skill_folders(&paths, &replace, at(2).as_bool().unwrap_or(true), &standalone, bots)
            }
            "setBotIntegrations" => {
                keeper.set_bot_integrations(at(0), at(1))?;
                Ok(Value::Null)
            }
            "skillsFor" => {
                let bot = self.bot(args);
                // A turn asks for a folder that is missing to be made and leaves it out; the keeper makes it, and the next turn has it.
                Integrations::skills_for(&*keeper, &self.ws.read(), &bot, false);
                keeper.wait_idle();
                keeper.rescan();
                Ok(Integrations::skills_for(&*keeper, &self.ws.read(), &bot, at(1).at("member").as_bool().unwrap_or(false)))
            }
            "effectiveSkills" => {
                let id = self.bot(args).id;
                Ok(Value::Array(keeper.effective_skills(&self.ws.read(), &id)))
            }
            "installBotSkills" => keeper.install_bot_skills(&self.bot(args)).map(|()| Value::Null),
            "removeBotSkills" => keeper.remove_bot_skills(&self.bot(args)).map(|()| Value::Null),
            "installLearnedSkills" => keeper.install_learned_skills(&self.bot(args).id).map(|()| Value::Null),
            "saveLearnedSkill" => {
                let id = self.bot(args).id;
                keeper.save_learned_skill(&id, at(1)).map(|previous| previous.unwrap_or(Value::Null))
            }
            "updateLearnedSkillMeasure" => {
                let id = self.bot(args).id;
                let next = at(2).clone();
                keeper.update_learned_skill_measure(&id, at(1).as_str().unwrap_or(""), at(3).as_i64().unwrap_or(0), &move |_| next.clone())
            }
            "removeLearnedSkill" => {
                let id = self.bot(args).id;
                keeper.remove_learned_skill(&id, at(1).as_str().unwrap_or("")).map(|gone| gone.unwrap_or(Value::Null))
            }
            "checkBotCatalogSkill" => {
                let skills = bk_skills::skills_state(&self.ws.read());
                keeper
                    .check_bot_catalog_skill(&skills, &serde_json::to_value(self.bot(args)).unwrap_or(Value::Null), &Self::files_of(at(1)), at(2))
                    .map(|()| Value::Null)
            }
            "installBotCatalogSkill" => {
                let executable: HashSet<String> =
                    at(2).as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                keeper.install_bot_catalog_skill(&self.bot(args).id, &Self::files_of(at(1)), &executable, at(3)).map(|()| Value::Null)
            }
            "removeBotCatalogSkill" => keeper.remove_bot_catalog_skill(&self.bot(args).id, at(1).as_str().unwrap_or("")).map(|()| Value::Null),
            "copyBotCatalog" => keeper.copy_catalog_skills(&self.bot(args), &self.bot(&args[1..])).map(|()| Value::Null),
            "removeBotCatalogSkills" => keeper.remove_bot_catalog_skills(&self.bot(args)).map(|()| Value::Null),
            "initializeBots" => {
                let mut bots: Vec<Bot> = at(0).as_array().into_iter().flatten().filter_map(|row| serde_json::from_value(row.clone()).ok()).collect();
                let result = keeper.initialize_bots(&mut bots).map(Value::Array);
                for bot in bots {
                    if let Some(held) = self.made.iter_mut().find(|held| held.id == bot.id) {
                        *held = bot;
                    }
                }
                result
            }
            "scriptCommands" => Ok(Value::Array(keeper.script_commands())),
            "readScriptCommand" => keeper.read_script_command(at(0)),
            "runnableScript" => Ok(keeper.runnable_script(at(0).as_str().unwrap_or("")).unwrap_or(Value::Null)),
            "saveScriptCommand" => keeper.save_script_command(at(0)),
            "adoptBotSources" => {
                keeper.adopt_bot_sources();
                Ok(Value::Null)
            }
            other => panic!("the generator names a call that the test does not know: {other}"),
        }
    }

    fn diff(&mut self, after: Vec<(String, Value)>) -> Value {
        let mut set = Map::new();
        for (name, entry) in &after {
            let was = self.before.iter().find(|(held, _)| held == name).map(|(_, entry)| entry);
            if was.map(js::stringify) != Some(js::stringify(entry)) {
                set.insert(name.clone(), entry.clone());
            }
        }
        let gone: Vec<Value> = self.before.iter().filter(|(name, _)| !after.iter().any(|(held, _)| held == name)).map(|(name, _)| json!(name)).collect();
        self.before = after;
        json!({ "set": set, "gone": gone })
    }

    fn setup(&mut self, step: &Value) {
        let step = self.with_paths(&expand(step));
        if let Some(action) = step.text("fs") {
            let path = PathBuf::from(step.text("path").unwrap_or_default());
            match action {
                "write" => {
                    fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
                    fs::write(&path, step.text("text").unwrap_or_default()).expect("a file");
                    if let Some(mode) = step.get("mode").and_then(Value::as_u64) {
                        fs::set_permissions(&path, fs::Permissions::from_mode(mode as u32)).expect("a mode");
                    }
                }
                "mkdir" => fs::create_dir_all(&path).expect("a folder"),
                "link" => {
                    fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
                    let _ = fs::remove_dir_all(&path);
                    let _ = fs::remove_file(&path);
                    symlink(step.text("target").unwrap_or_default(), &path).expect("a link");
                }
                "rm" => {
                    if fs::symlink_metadata(&path).is_ok_and(|info| info.is_dir()) {
                        let _ = fs::remove_dir_all(&path);
                    } else {
                        let _ = fs::remove_file(&path);
                    }
                }
                "chmod" => {
                    // (A path that is not there is let go, as the generator does.)
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(step.get("mode").and_then(Value::as_u64).unwrap_or(0o644) as u32));
                }
                other => panic!("an unknown file step: {other}"),
            }
        } else if let Some(id) = step.text("setBot") {
            let mut state = self.ws.write();
            if let Some(bot) = state.bot_mut(id) {
                for (key, value) in step.at("fields").as_object().into_iter().flatten() {
                    if value.is_null() {
                        bot.extra.shift_remove(key);
                    } else {
                        bot.extra.insert(key.clone(), value.clone());
                    }
                }
            }
        } else if let Some(id) = step.text("adopt") {
            let bot = self.made.iter().find(|bot| bot.id == id).cloned().expect("a bot that was initialized");
            self.ws.write().bots_mut().push(bot);
        } else if let Some(fields) = step.get("setState").and_then(Value::as_object) {
            let mut state = self.ws.write();
            for (key, value) in fields {
                if value.is_null() {
                    state.remove_key(key);
                } else {
                    *state.key_mut(key) = value.clone();
                }
            }
        }
    }

    async fn run(&mut self, step: &Value) -> Value {
        let step = self.with_paths(&expand(step));
        let args: Vec<Value> = step.list("args").iter().map(|arg| self.decode(arg)).collect();
        let quiet = step.yes("quiet");
        let name = step.text("call").unwrap_or_default().to_owned();
        // (Files were changed by the step before without the keeper's knowing; a host that does that tells it.)
        self.keeper.rescan();
        let outcome = self.call(&name, &args);
        // The switches of linked folders that a read could only ask to have written are written now, by the keeper's own thread.
        self.keeper.wait_idle();
        let mut result = match outcome {
            Ok(value) => json!({ "ok": if quiet { Value::Null } else { self.clean(&value) } }),
            Err(error) => {
                let text = self.places(error.message());
                json!({ "error": strip_ids(&text) })
            }
        };
        if step.yes("show") {
            // (A bot that was put in the workspace is the workspace's own, which later calls go on changing.)
            let state = self.ws.read();
            let made: Vec<Value> = self.made.iter().map(|bot| serde_json::to_value(state.bot(&bot.id).unwrap_or(bot)).unwrap_or(Value::Null)).collect();
            drop(state);
            let made = self.clean(&Value::Array(made));
            result.as_object_mut().expect("an object").insert("made".into(), made);
        }
        result
    }
}

/// "@@repeat:<unit>:<times>" stands for the unit written that many times.
fn expand(value: &Value) -> Value {
    match value {
        Value::String(text) => match text.strip_prefix("@@repeat:") {
            Some(rest) => {
                let (rest, after) = rest.split_once('|').unwrap_or((rest, ""));
                let (unit, times) = rest.rsplit_once(':').expect("a count");
                Value::from(format!("{}{after}", unit.repeat(times.parse().expect("a number"))))
            }
            None => value.clone(),
        },
        Value::Array(list) => Value::Array(list.iter().map(expand).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect()),
        _ => value.clone(),
    }
}

fn strip_ids(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut at = 0;
    while at < text.len() {
        if is_uuid_at(&bytes[at..]) && text.is_char_boundary(at + 36) {
            out.push_str("<id>");
            at += 36;
        } else {
            let next = text[at..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&text[at..at + next]);
            at += next;
        }
    }
    out
}

/// A removal that fails names its path twice in some versions of Node.js 24 and once in others: `EACCES, Permission denied: p 'p'`.
fn one_path(text: &str) -> String {
    let mut out = text.to_owned();
    let mut from = 0;
    while let Some(at) = out[from..].find("Permission denied: ").map(|at| from + at + "Permission denied: ".len()) {
        let path = out[at..].split(['\'', '"', ' ']).next().unwrap_or("").to_owned();
        if !path.is_empty() && out[at + path.len()..].starts_with(&format!(" '{path}'")) {
            out.replace_range(at..=at + path.len(), "");
        }
        from = at;
    }
    out
}

fn same(what: &str, actual: &Value, expected: &Value) {
    let (actual, expected) = (js::stringify(actual), one_path(&js::stringify(expected)));
    if actual != expected {
        let at = actual.bytes().zip(expected.bytes()).position(|(a, b)| a != b).unwrap_or(actual.len().min(expected.len()));
        let from = at.saturating_sub(80);
        let show = |text: &str| text.get(from..(at + 200).min(text.len())).unwrap_or("").to_owned();
        panic!("{what}\n  differs at byte {at}\n  rust: …{}\n  node: …{}", show(&actual), show(&expected));
    }
}

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/scenarios.json");
    serde_json::from_str(&fs::read_to_string(&path).expect("the golden file")).expect("JSON")
}

/// The answer as the generator keeps it: a long one is its length and the hash of its text.
fn kept(result: &Value) -> Value {
    let text = js::stringify(result);
    if js::len(&text) > 3000 { json!({ "len": js::len(&text), "sha": sha256_hex(text.as_bytes()) }) } else { result.clone() }
}

async fn replay(name: &str) {
    let golden = golden();
    let scenario =
        golden.as_array().expect("a list").iter().find(|scenario| scenario.text("name") == Some(name)).unwrap_or_else(|| panic!("no scenario {name}"));
    let mut host = Host::new(scenario.get("reachable").and_then(Value::as_bool).unwrap_or(true));
    for (index, step) in scenario.list("steps").iter().enumerate() {
        let here = format!("{name}, step {index} ({})", step.text("call").unwrap_or("setup"));
        if step.get("call").is_none() {
            host.setup(step);
            continue;
        }
        let result = host.run(step).await;
        let after = host.files();
        let files = host.diff(after);
        // `skillsFor` and `effectiveSkills` cannot refuse in Rust (they answer a plain value): where the JavaScript throws, the Rust logs and leaves
        // that folder out. The files and the state must still be the same.
        let degrades = matches!(step.text("call"), Some("skillsFor" | "effectiveSkills")) && step.at("result").get("error").is_some();
        if !degrades {
            // (With SKILLS_DUMP=<file>, a long answer that differs is written there whole, to be set beside the generator's SKILLS_FULL.)
            if js::stringify(&kept(&result)) != js::stringify(step.at("result"))
                && let Some(file) = std::env::var_os("SKILLS_DUMP")
            {
                let _ = fs::write(file, js::stringify(&result));
            }
            same(&format!("{here}: the answer {}", js::stringify(step.at("args"))), &kept(&result), step.at("result"));
        }
        same(&format!("{here}: the files"), &files, step.at("files"));
        let state = host.state();
        let text = js::stringify(&state);
        if host.last_state.as_deref() != Some(text.as_str()) {
            same(&format!("{here}: the state"), &state, step.get("state").unwrap_or(&Value::Null));
        } else {
            assert!(
                step.get("state").is_none(),
                "{here}: the state did not change, but the generator kept one: {}\n  rust: {text}",
                js::stringify(step.at("state"))
            );
        }
        host.last_state = Some(text);
    }
}

#[tokio::test]
async fn shared_skills_are_kept_as_the_javascript_keeps_them() {
    replay("shared-skills").await;
}

#[tokio::test]
async fn linked_folders_and_added_folders_are_kept_as_the_javascript_keeps_them() {
    replay("shared-folders").await;
}

#[tokio::test]
async fn imports_and_refusals_are_as_the_javascript_has_them() {
    replay("import").await;
}

#[tokio::test]
async fn script_commands_are_kept_as_the_javascript_keeps_them() {
    replay("script-commands").await;
}

#[tokio::test]
async fn a_bots_own_skills_are_kept_as_the_javascript_keeps_them() {
    replay("bot-skills").await;
}

#[tokio::test]
async fn learned_skills_are_kept_as_the_javascript_keeps_them() {
    replay("learned-skills").await;
}

#[tokio::test]
async fn marketplace_skills_of_a_bot_are_kept_as_the_javascript_keeps_them() {
    replay("catalog-skills").await;
}

#[tokio::test]
async fn new_bots_get_the_switches_the_javascript_gives_them() {
    replay("new-bots").await;
}

#[tokio::test]
async fn sources_that_bots_listed_are_adopted_as_the_javascript_adopts_them() {
    replay("bot-sources").await;
}

#[tokio::test]
async fn the_state_of_new_bots_and_folders_with_scopes_is_as_the_javascript_keeps_it() {
    replay("scopes-of-new-bots").await;
}

#[tokio::test]
async fn dropping_the_first_of_two_folders_switches_to_the_copy_that_shows() {
    replay("scopes-of-two-folders").await;
}

#[tokio::test]
async fn a_header_that_says_command_does_not_make_a_script_command() {
    replay("headers-that-say-command").await;
}

#[tokio::test]
async fn the_command_line_skill_is_left_out_where_there_is_no_command() {
    replay("without-the-command-line").await;
}

#[tokio::test]
async fn failures_half_way_leave_what_the_javascript_leaves() {
    replay("failures-half-way").await;
}
