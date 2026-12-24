//! Replays every recorded call of a paired device against a made-up computer: what ran, with which arguments, or what refused it.

mod common;

use std::sync::{Mutex, MutexGuard};

use bk_base::{Error, Map, Result, Value, js};
use bk_methods::context::Context;
use bk_methods::device_call::{Backend, FOR_A_PERSON, Step, Target, device_call};
use bk_methods::folders::{AllowedFolder, FolderGate};

struct Folders<'a>(&'a Value);

impl FolderGate for Folders<'_> {
    fn home(&self) -> String {
        self.0["home"].as_str().unwrap_or_default().to_owned()
    }

    fn platform(&self) -> &str {
        self.0["platform"].as_str().unwrap_or_default()
    }

    async fn allowed(&self, path: &Value) -> Result<AllowedFolder> {
        match path.as_str() {
            Some(path) if path.starts_with("/home/u") && !path.contains("/.") => Ok(AllowedFolder {
                path: path.to_owned(),
                root_name: self.0["root"]["name"].as_str().unwrap_or_default().to_owned(),
                root_path: self.0["root"]["path"].as_str().unwrap_or_default().to_owned(),
            }),
            _ => Err(Error::new("That folder can't be chosen.")),
        }
    }
}

/// The made-up computer, kept as the JavaScript's fake keeps it, and everything a call did to it.
struct Computer<'a> {
    world: &'a Value,
    chats: Mutex<Value>,
    trace: Mutex<Vec<Value>>,
}

impl Computer<'_> {
    fn chats(&self) -> MutexGuard<'_, Value> {
        self.chats.lock().expect("chats")
    }

    fn trace(&self) -> MutexGuard<'_, Vec<Value>> {
        self.trace.lock().expect("trace")
    }

    fn find(&self, list: &str, id: &Value) -> Option<Value> {
        self.world[list].as_array()?.iter().find(|item| item.get("id") == Some(id)).cloned()
    }
}

impl Backend for Computer<'_> {
    fn state(&self) -> Value {
        let mut state = Map::new();
        for key in ["bots", "projects", "tasks"] {
            state.insert(key.into(), self.world[key].clone());
        }
        state.insert("chats".into(), self.chats().clone());
        state.insert("skills".into(), self.world["skills"].clone());
        state.insert("team".into(), self.world["team"].clone());
        Value::Object(state)
    }

    fn team(&self) -> Option<Value> {
        Some(self.world["team"].clone())
    }

    fn answered_chat(&self, request_id: &Value) -> Option<Value> {
        self.find("interactions", request_id)?.get("chatId").cloned()
    }

    fn workflows(&self) -> Option<Vec<Value>> {
        self.world["workflows"].as_array().cloned()
    }

    fn workflow_runs(&self) -> Option<Value> {
        Some(self.world["runs"].clone())
    }

    fn workflow_run(&self, id: &Value) -> Option<Value> {
        self.find("runs", id)
    }

    fn server(&self, id: &Value) -> Option<Value> {
        self.find("servers", id)
    }

    fn task(&self, id: &Value) -> Option<Value> {
        self.find("tasks", id)
    }

    fn bundle_for_bot(&self, bot_id: &Value, _member_id: &str) -> Option<Value> {
        self.find("bots", bot_id)?;
        self.world["bundles"].get(bot_id.as_str()?).cloned()
    }

    async fn run(&self, step: Step) -> Result<Value> {
        let op = match &step.target {
            Target::Handler(name) => format!("h:{name}"),
            Target::Workspace(op) => (*op).to_owned(),
        };
        let answer = match &step.target {
            Target::Handler(name) if name == "createGroupChat" => Value::from("c2"),
            Target::Handler(name) => serde_json::json!({ "ok": name }),
            Target::Workspace(op) => serde_json::json!({ "ok": workspace_answer(op) }),
        };
        let mut entry = vec![Value::from(op)];
        entry.extend(step.args);
        self.trace().push(Value::Array(entry));
        Ok(answer)
    }

    fn created_by(&self, chat_id: &str, member_id: &str) {
        if let Some(chat) = self.chats().as_array_mut().and_then(|chats| chats.iter_mut().find(|chat| chat["id"] == chat_id)) {
            chat["createdBy"] = Value::from(member_id);
        }
    }

    fn stamp_receipt(&self, chat_id: &Value, request_id: &Value, member: &Value) {
        let mut chats = self.chats();
        let Some(chat) = chats.as_array_mut().and_then(|chats| chats.iter_mut().find(|chat| chat.get("id") == Some(chat_id))) else { return };
        if let Some(receipt) =
            chat["messages"].as_array_mut().and_then(|messages| messages.iter_mut().find(|item| item["answer"].get("requestId") == Some(request_id)))
        {
            receipt["author"] = member.clone();
        }
    }

    fn save(&self) {
        self.trace().push(Value::Array(vec![Value::from("save")]));
    }
}

/// What the JavaScript's fake answers a workspace call with, by the call's own short name.
fn workspace_answer(op: &str) -> &'static str {
    match op {
        "workflows.runManual" => "run",
        "workflows.retryRun" => "retry",
        "workflows.replayLastGithubEvent" => "replay",
        "workflows.create" => "create",
        "workflows.update" => "update",
        "tasks.save" => "save",
        "tasks.move" => "move",
        "forkChat" => "fork",
        "createChat" => "create",
        "createTopicChannel" => "channel",
        "mentions.candidates" => "mentions",
        "panels.routines.createWithModel" => "c",
        "panels.routines.updateWithModel" => "u",
        "panels.routines.duplicate" => "d",
        other => panic!("no answer for {other}"),
    }
}

#[tokio::test]
async fn every_recorded_call_of_a_device_runs_as_the_javascript_ran_it() {
    let golden = common::read("device.json");
    let world = &golden["world"];
    let names: Vec<&str> = golden["names"].as_array().expect("a list").iter().filter_map(Value::as_str).collect();
    let folders = Folders(&world["folders"]);
    let (mut seen, mut wrong) = (0, Vec::new());
    for case in golden["cases"].as_array().expect("a list") {
        let (method, args) = (case[0].as_str().expect("a name"), case[1].as_array().expect("arguments"));
        let mut previous = Value::Null;
        // A call made by only some of the contexts says which, by their place in the list.
        let which: Vec<usize> = match case.get(3).and_then(Value::as_array) {
            Some(only) => only.iter().filter_map(Value::as_u64).map(|at| at as usize).collect(),
            None => (0..names.len()).collect(),
        };
        for (at, context) in which.iter().enumerate() {
            let name = &names[*context];
            // An answer the same as the one before it, in another context, is written as 0.
            let expected = if case[2][at] == 0 { previous.clone() } else { case[2][at].clone() };
            previous = expected.clone();
            let who = &golden["contexts"][name];
            let principal = who.get("principal");
            let context = Context {
                principal,
                device_kind: who["deviceKind"].as_str(),
                gadget: who["gadget"].as_bool().unwrap_or(false),
                browser: who["browser"].as_bool().unwrap_or(false),
                resume_device: who["resumeDevice"].as_str(),
                ..Default::default()
            };
            let computer = Computer { world, chats: Mutex::new(world["chats"].clone()), trace: Mutex::new(Vec::new()) };
            let got = device_call(&computer, &folders, method, args, &context).await;
            let trace = Value::Array(std::mem::take(&mut *computer.trace()));
            let mut line = Map::new();
            line.insert("t".into(), trace);
            match &got {
                Ok(value) => line.insert("r".into(), value.clone()),
                Err(error) => line.insert("e".into(), Value::from(error.message())),
            };
            // Only the chats the call changed.
            let before = world["chats"].as_array().into_iter().flatten();
            let changed: Vec<Value> =
                computer.chats().as_array().into_iter().flatten().zip(before).filter(|(now, was)| now != was).map(|(now, _)| now.clone()).collect();
            if !changed.is_empty() {
                line.insert("c".into(), Value::Array(changed));
            }
            let (actual, wanted) = (js::stringify(&Value::Object(line)), js::stringify(&expected));
            seen += 1;
            if actual != wanted {
                wrong.push(format!("{method} as {name} with {}:\n  got    {actual}\n  wanted {wanted}", js::stringify(&Value::Array(args.clone()))));
            }
        }
    }
    assert!(seen > 1000, "only {seen} cases");
    let shown: Vec<_> = wrong.iter().take(25).cloned().collect();
    assert!(wrong.is_empty(), "{} of {seen} calls differ:\n{}", wrong.len(), shown.join("\n"));
}

#[test]
fn the_calls_made_as_a_person_are_the_javascripts() {
    let golden = common::read("lists.json");
    let wanted = golden["forAPerson"].as_object().expect("an object");
    let ours: Map = FOR_A_PERSON.iter().map(|(name, count)| ((*name).to_owned(), Value::from(*count))).collect();
    assert_eq!(ours.len(), wanted.len());
    for (name, count) in wanted {
        assert_eq!(ours.get(name), Some(count), "{name}");
    }
}
