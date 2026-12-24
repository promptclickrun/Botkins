//! `plugin-runtime.mjs` against what Node answers: headers, hook answers and whole sessions in temp folders.

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use bk_base::json::{Json, number};
use bk_base::{Map, Value, js, json};
use bk_plugins::runtime::{self as rt, HookRunner, Launcher, SessionContext};
use bk_plugins::util::cmp_utf16;
use common::{expand_deep, golden, line_kept, same, shrink};

fn run(result: bk_base::Result<String>) -> Value {
    match result {
        Ok(text) => json!({ "ok": shrink(Value::String(text)) }),
        Err(error) => json!({ "error": error.message() }),
    }
}

fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

#[test]
fn names_and_secret_fields() {
    let golden = golden("runtime");
    for case in golden.list("serverName") {
        let (id, name) = (text_of(case.at("id")), text_of(case.at("name")));
        same("server name", &Value::from(rt::plugin_server_name(&id, &name)), case.at("out").at("ok"));
    }
    for case in golden.list("secretField") {
        let field = if case.has("undef") { &Value::Null } else { case.at("field") };
        assert_eq!(rt::secret_field(field), case.at("out").as_bool().unwrap(), "{case}");
    }
    let constants = golden.at("constants");
    assert_eq!(rt::MIN_SECRET_LENGTH as u64, constants.at("minSecret").as_u64().unwrap());
    assert_eq!(u64::from(rt::STOP_BLOCKS), constants.at("stopBlocks").as_u64().unwrap());
    assert_eq!(u64::from(rt::TURN_STOP_BLOCKS), constants.at("turnStopBlocks").as_u64().unwrap());
}

#[test]
fn headers_are_written_again_as_node_writes_them() {
    let golden = golden("runtime");
    for case in golden.list("plain") {
        let source = expand_deep(case.at("source"));
        let got = rt::plain_header_file(source.as_str().unwrap(), case.text("kind").unwrap());
        same(&format!("{case}"), &run(got), case.at("out"));
    }
    for case in golden.list("plainAgent") {
        let source = expand_deep(case.at("source"));
        same(&format!("{case}"), &json!({ "ok": shrink(Value::String(rt::plain_agent_file(source.as_str().unwrap()))) }), case.at("out"));
    }
    assert_eq!(rt::plain_header_file("x", "other").unwrap_err().message(), golden.at("plainOther")[0].text("error").unwrap());
}

#[test]
fn what_a_hook_answers_is_read_and_merged_as_node_does() {
    let golden = golden("runtime");
    for case in golden.list("parse") {
        let raw = expand_deep(case.at("raw"));
        let secrets: Vec<String> = case.list("secrets").iter().map(|secret| secret.as_str().unwrap().to_owned()).collect();
        let got = rt::parse_hook_output(raw.as_str(), case.text("event").unwrap(), &secrets);
        let got = got.map_or(Value::Null, Value::Object);
        same(&format!("{case}"), &json!({ "ok": shrink(got) }), case.at("out"));
    }
    for steps in golden.as_object().unwrap()["merge"].as_array().unwrap() {
        let mut current = Map::new();
        for step in steps.as_array().unwrap() {
            let given = expand_deep(step.at("given"));
            let given = if step.at("given").has("undef") { None } else { given.as_object().cloned() };
            current = rt::merge_hook_output(&current, given.as_ref());
            same("merge", &shrink(Value::Object(current.clone())), step.at("current"));
        }
    }
    for case in golden.list("expand") {
        let (body, args) = (expand_deep(case.at("body")), expand_deep(case.at("args")));
        same(&format!("{case}"), &run(rt::expand_plugin_command(body.as_str().unwrap(), args.as_str().unwrap())), case.at("out"));
    }
}

struct Scripted {
    answers: Mutex<HashMap<String, Vec<Option<String>>>>,
    calls: Mutex<Vec<Value>>,
}

#[async_trait]
impl HookRunner for Scripted {
    async fn run(&self, command: &str, input: &Value, cwd: &Path, env: &[(String, String)], timeout_ms: f64) -> Option<String> {
        let mut sorted: Vec<&(String, String)> = env.iter().collect();
        sorted.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
        let env: Map = sorted.into_iter().map(|(key, value)| (key.clone(), Value::String(value.clone()))).collect();
        self.calls
            .lock()
            .unwrap()
            .push(json!({ "command": command, "input": input, "cwd": cwd.to_string_lossy(), "env": env, "timeoutMs": number(timeout_ms) }));
        let mut answers = self.answers.lock().unwrap();
        let list = answers.get_mut(command)?;
        if list.len() > 1 { list.remove(0) } else { list.first().cloned().flatten() }
    }
}

fn put(root: &Path, path: &str, content: &Value) {
    let full = root.join(path);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    if let Some(link) = content.get("link").and_then(Value::as_str) {
        let target = link.strip_prefix('@').map_or_else(|| PathBuf::from(link), |rest| root.join(rest));
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &full).unwrap();
        #[cfg(not(unix))]
        let _ = target;
    } else if let Some(text) = content.get("exec").and_then(Value::as_str) {
        std::fs::write(&full, text).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&full, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    } else {
        std::fs::write(&full, content.as_str().unwrap()).unwrap();
    }
}

fn walk(base: &Path, at: &str, out: &mut Map) {
    let mut names: Vec<String> = std::fs::read_dir(base.join(at)).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort_by(|a, b| cmp_utf16(a, b));
    for name in names {
        let path = if at.is_empty() { name.clone() } else { format!("{at}/{name}") };
        let info = std::fs::symlink_metadata(base.join(&path)).unwrap();
        if info.is_dir() {
            walk(base, &path, out);
        } else if info.is_file() {
            let text = String::from_utf8_lossy(&std::fs::read(base.join(&path)).unwrap()).into_owned();
            #[cfg(unix)]
            let exec = std::os::unix::fs::PermissionsExt::mode(&info.permissions()) & 0o111 != 0;
            #[cfg(not(unix))]
            let exec = false;
            out.insert(path, json!({ "text": line_kept(&text), "exec": exec }));
        }
    }
}

fn prompt_value(prompt: &rt::Prompt) -> Value {
    let mut value = json!({ "name": prompt.name, "description": prompt.description, "body": prompt.body });
    if let Some(hint) = &prompt.hint {
        value["hint"] = json!(hint);
    }
    if let Some(manual) = prompt.manual {
        value["manual"] = json!(manual);
    }
    if let Some(tools) = &prompt.tools {
        value["tools"] = json!(tools);
    }
    value
}

fn prompt_list(list: &[(String, rt::Prompt)]) -> Value {
    Value::Array(list.iter().map(|(key, prompt)| json!([key, prompt_value(prompt)])).collect())
}

#[cfg_attr(windows, ignore = "recorded on a Mac: modes, links and digests of Unix paths")]
#[tokio::test]
async fn whole_sessions_are_built_as_node_builds_them() {
    let golden = golden("runtime");
    for case in golden.list("sessions") {
        let name = case.text("name").unwrap();
        let root_path = PathBuf::from("/tmp/bk-plugins-golden").join(name);
        let _ = std::fs::remove_dir_all(&root_path);
        std::fs::create_dir_all(&root_path).unwrap();
        let temp = Root(root_path.clone());
        let root = root_path.to_string_lossy().into_owned();
        let spec = case.at("spec");
        for (path, content) in spec.at("files").as_object().unwrap() {
            put(&temp.0.as_path().join("plugins"), path, &expand_deep(content));
        }
        let mut limits: HashMap<String, usize> = HashMap::new();
        let plugins: Vec<Value> = spec
            .list("plugins")
            .iter()
            .map(|plugin| {
                let mut plugin = expand_deep(plugin);
                if let Some(folder) = plugin.get("folder").and_then(Value::as_str).and_then(|folder| folder.strip_prefix('@')).map(str::to_owned) {
                    plugin["folder"] = json!(temp.0.as_path().join("plugins").join(folder).to_string_lossy());
                }
                if let Some(limit) = plugin.get("intactAfter").and_then(Value::as_u64) {
                    limits.insert(js::string(plugin.at("id")), limit as usize);
                    plugin.as_object_mut().unwrap().remove("intactAfter");
                }
                plugin
            })
            .collect();
        let answers: HashMap<String, Vec<Option<String>>> = spec
            .at("answers")
            .as_object()
            .unwrap()
            .iter()
            .map(|(command, answer)| {
                let list = match answer {
                    Value::Array(items) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect(),
                    other => vec![other.as_str().map(str::to_owned)],
                };
                (command.clone(), list)
            })
            .collect();
        let runner = Arc::new(Scripted { answers: Mutex::new(answers), calls: Mutex::new(Vec::new()) });
        let notes = Arc::new(Mutex::new(Vec::<String>::new()));
        let counters: Arc<HashMap<String, (usize, AtomicUsize)>> = Arc::new(limits.into_iter().map(|(id, limit)| (id, (limit, AtomicUsize::new(0)))).collect());
        let settings = spec.at("context");
        let stops = spec.at("sharedStops").as_bool().unwrap_or(false).then(rt::new_stops);
        let node_notes = notes.clone();
        let context = SessionContext {
            dir: temp.0.as_path().join("work"),
            chat_id: settings.get("chatId").map(|value| text_of(&expand_deep(value))).unwrap_or_default(),
            bot_id: settings.get("botId").map(|value| text_of(&expand_deep(value))).unwrap_or_default(),
            core_hill_climber: settings.at("coreHillClimber") == &Value::Bool(true),
            collect_prompts: truthy(settings.at("collectPrompts")),
            skills_only: settings.at("skillsOnly") == &Value::Bool(true),
            note: Some(Arc::new(move |line: &str| node_notes.lock().unwrap().push(line.to_owned()))),
            stops: stops.clone(),
            intact: Some(Arc::new(move |id: &str| counters.get(id).is_none_or(|(limit, seen)| seen.fetch_add(1, Ordering::SeqCst) < *limit))),
            launcher: Launcher { command: "<launcher>".into(), args: vec![] },
            node_dir: Some(PathBuf::from("<node>")),
            runner: runner.clone(),
        };
        let session = rt::plugin_session(&Value::Array(plugins), &context).unwrap_or_else(|error| panic!("{name}: {}", error.message()));
        let expected = case.at("result");

        let mut servers = Map::new();
        for (key, server) in &session.mcp_servers {
            let mut server = server.clone();
            if server.at("type") == "stdio" {
                let spec = server["args"].as_array().unwrap().last().unwrap().as_str().unwrap().to_owned();
                let decoded = bk_plugins::launcher::decode_spec(&spec).unwrap();
                server["args"] = json!([{ "command": decoded.command, "args": decoded.args, "envKeys": decoded.env_keys }]);
            }
            servers.insert(key.clone(), server);
        }
        let mut trees: Vec<Value> = Vec::new();
        for dir in &session.directories {
            let mut tree = Map::new();
            walk(dir, "", &mut tree);
            trees.push(Value::Object(tree));
        }
        let mut handlers: Vec<Value> = Vec::new();
        for step in spec.list("hooks") {
            let handler = step.text("handler").unwrap();
            let out = if session.hooks.names().contains(&handler) {
                session.hooks.call(handler, &expand_deep(step.at("input"))).await.unwrap_or(Value::Null)
            } else {
                json!("no handler")
            };
            let mut with = step.clone();
            with["out"] = out;
            handlers.push(with);
        }
        let mut result = json!({
            "directories": session.directories.iter().map(|dir| dir.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            "trees": trees,
            "mcpServers": servers,
            "serverOrigins": session.server_origins,
            "ids": session.ids,
            "handlerNames": session.hooks.names(),
        });
        if let Some(prompts) = &session.prompts {
            result["prompts"] = json!({ "commands": prompt_list(&prompts.commands), "agents": prompt_list(&prompts.agents) });
        }
        result["handlers"] = Value::Array(handlers);
        if let Some(stops) = &stops {
            result["stopsTotal"] = json!(stops.lock().unwrap().total);
        }
        let data = temp.0.as_path().join("work/.botkins-plugin-data");
        let mut folders: Vec<String> =
            std::fs::read_dir(&data).map(|list| list.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
        folders.sort_by(|a, b| cmp_utf16(a, b));
        result["dataFolders"] = json!(folders);
        let seen = |value: &Value| -> Value { serde_json::from_str(&js::stringify(value).replace(root.as_str(), "<root>")).unwrap() };
        same(&format!("{name}: result"), &seen(&result), &expected_without_missing(expected));
        same(&format!("{name}: calls"), &seen(&Value::Array(runner.calls.lock().unwrap().clone())), case.at("calls"));
        same(&format!("{name}: notes"), &json!(notes.lock().unwrap().clone()), case.at("notes"));
    }
}

fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// The golden's result as it is: the keys that JavaScript left out are not in it either.
fn expected_without_missing(expected: &Value) -> Value {
    expected.clone()
}

/// A folder with a fixed name (it is in the name of a projection), removed after the case.
struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
