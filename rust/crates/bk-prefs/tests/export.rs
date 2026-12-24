//! Replays what the JavaScript answered for a bot as a portable file (tests/generate.mjs writes
//! tests/golden/export.json).

mod common;

use bk_base::{Json, Map, Value, json};
use bk_core::Workspace;
use bk_prefs::bot_export::{self, AgentHost, ExportOptions};
use bk_state::{Chat, Doc};
use common::{Fresh, Given, replay};

type Answer = Result<Option<Value>, String>;

fn shown<T>(result: bk_base::Result<T>, make: impl FnOnce(T) -> Value) -> Answer {
    result.map(|value| Some(make(value))).map_err(|error| error.to_string())
}

/// What the file reaches beyond the state, as the fake workspace of the generator has it.
struct Host {
    memory: Value,
    vault: Vec<(String, String)>,
}

impl AgentHost for Host {
    fn roots(&self, _ws: &Workspace) -> Vec<String> {
        vec!["/nonexistent-botkins-dir".into(), "/home/tester".into()]
    }

    fn tool_policy(&self, _ws: &Workspace, _bot: &str) -> (Map, Map) {
        let families = json!({"browser": "off", "files": "deferred"}).as_object().cloned().unwrap_or_default();
        let tools = json!({"wiki_read": "always"}).as_object().cloned().unwrap_or_default();
        (families, tools)
    }

    fn memory(&self, _ws: &Workspace, bot: &str) -> String {
        self.memory.text(bot).unwrap_or_default().to_owned()
    }

    fn vault_secrets(&self, _ws: &Workspace) -> Vec<(String, String)> {
        self.vault.clone()
    }
}

/// A workspace with what a made-up state holds.
fn world(input: &Value) -> Fresh {
    let world = Fresh::new().with_bots(input.list("bots"));
    {
        let mut state = world.ws.write();
        for chat in input.list("chats") {
            let mut map = chat.as_object().cloned().unwrap_or_default();
            map.shift_remove("messages");
            state.add_chat(Chat::from_map(map));
        }
        for key in ["settings", "mcpServers", "projects"] {
            if let Some(held) = input.as_object().and_then(|map| map.get(key)) {
                *state.key_mut(key) = held.clone();
            }
        }
    }
    world
}

fn options(given: &Value, now: i64) -> ExportOptions {
    let mut out = ExportOptions { now, ..ExportOptions::default() };
    out.memory = given.yes("memory");
    out.routines = given.yes("routines");
    out.scripts = given.yes("scripts");
    if let Some(on) = given.as_object().and_then(|map| map.get("userProfile")).and_then(Value::as_bool) {
        out.user_profile = on;
    }
    if let Some(format) = given.text("format") {
        out.format = format.to_owned();
    }
    out
}

fn answer(name: &str, args: &Given, now: i64) -> Answer {
    match name {
        "agentSlug" => Ok(Some(Value::from(bot_export::agent_slug(args.val(0))))),
        "scrubValue" => {
            let roots: Vec<String> = args.val(1).as_array().into_iter().flatten().filter_map(|root| root.as_str().map(str::to_owned)).collect();
            let mut notes = Vec::new();
            let out = bot_export::scrub_value(args.val(0), &roots, &mut notes, "");
            let notes: Vec<Value> = notes.into_iter().map(|(field, kind)| json!({"field": field, "kind": kind})).collect();
            Ok(Some(json!({"out": out, "notes": notes})))
        }
        "parseAgentFile" => match args.opt(0).and_then(Value::as_str) {
            // A text that isn't text never reaches the parser in Rust: the JavaScript's answer is the same refusal.
            None => Err("That file is empty.".into()),
            Some(text) => shown(bot_export::parse_agent_file(text), |parsed| json!({"template": parsed.template, "agent": parsed.agent})),
        },
        "freeName" => {
            let world = world(args.val(0));
            let state = world.ws.read();
            shown(bot_export::free_name(&state, args.text(1)), Value::from)
        }
        "previewAgent" | "previewView" => {
            let world = world(args.val(0));
            let state = world.ws.read();
            let preview = bot_export::preview_agent(&state, args.text(1), args.opt(2));
            if name == "previewView" { shown(preview, |preview| bot_export::preview_view(&preview)) } else { shown(preview, |preview| preview) }
        }
        "exportAgent" => {
            let input = args.val(0);
            let world = world(input);
            let host = Host {
                memory: input.at("memory").clone(),
                vault: input
                    .list("vault")
                    .iter()
                    .map(|entry| (entry.text("secret").unwrap_or_default().to_owned(), entry.text("label").unwrap_or_default().to_owned()))
                    .collect(),
            };
            let state = world.ws.read();
            shown(bot_export::export_agent(&world.ws, &state, &host, args.text(1), &options(args.val(2), now)), |file| file)
        }
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn a_bot_as_a_file_answers_as_the_javascript_did() {
    let count = replay("export", answer);
    assert!(count > 150);
}
