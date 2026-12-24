//! The commands of `desktop/cli/commands/learning.mjs`.

use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{self, field, get, items, show, yes},
    output::{Exit, Result, usage},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/learning.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("learning", Node::group("Whether agents learn as you go: status, on, off, updates, agent", vec![
                ("status", Node::leaf("Say whether agents learn as you go and whether learning updates show", "botkins learning status", status)),
                ("on", Node::leaf("Let agents learn from your corrections and what works", "botkins learning on", on)),
                ("off", Node::leaf("Stop automatic learning; history stays reviewable", "botkins learning off", off)),
                ("updates", Node::leaf("Show learning updates in the Feed, or keep them quiet in history", "botkins learning updates <on|off>", updates)),
                ("agent", Node::leaf("Turn learning on or off for one agent; the computer's switch still wins", "botkins learning agent <bot-id> <on|off>", agent)),
            ])
                .details("Agents learn from your corrections and what works, then quietly improve after chats. This may use more of your AI plan. Updates are quiet unless you turn them on; turning updates on never turns learning on. Off stops collection, reviews and pending writes; explicit memory requests, tracking and reminders still work.")),
    ]
}

fn consent(state: Option<&Value>) -> String {
    match jsv::string(state) {
        Some("unset") => "not answered yet".to_owned(),
        Some("skipped") => "skipped at setup".to_owned(),
        Some("yes") => "yes".to_owned(),
        Some("no") => "no".to_owned(),
        Some("legacy") => "kept from before".to_owned(),
        _ => show(state),
    }
}

/// Why this computer has no learning settings to change.
fn unavailable(view: &Value) -> String {
    field(get(view, "recovery"), "message")
        .filter(|message| !message.is_null())
        .map_or_else(|| "Learning settings aren't available on this computer yet.".to_owned(), js::string)
}

fn words(view: &Value) -> String {
    if !yes(get(view, "available")) {
        return unavailable(view);
    }
    let on = if yes(get(view, "on")) { "on" } else { "off" };
    let updates = if yes(get(view, "showUpdates")) { "on" } else { "off" };
    let mut lines = vec![format!("Learn as you go: {on} ({})", consent(field(get(view, "consent"), "state"))), format!("Show learning updates: {updates}")];
    for agent in items(get(view, "agents")) {
        let state = if yes(get(agent, "learning")) {
            "learning"
        } else if yes(get(agent, "on")) {
            "off on this computer"
        } else {
            "off for this agent"
        };
        lines.push(format!("  {}: {state}", show(get(agent, "id"))));
    }
    lines.join("\n")
}

/// One change against the revision just read, so a change made meanwhile on another device is never overwritten.
fn change(context: &mut Context, fields: Value) -> Result<i32> {
    let view = context.call("learning.status", [])?;
    if !yes(get(&view, "available")) {
        return Err(usage(unavailable(&view)));
    }
    let mut args = Map::new();
    args.insert("requestId".into(), json!(format!("cli-{}", bk_base::uuid())));
    if let Some(revision) = get(&view, "revision") {
        args.insert("expectedRevision".into(), revision.clone());
    }
    args.extend(fields.as_object().cloned().unwrap_or_default());
    let result = context.call("learning.set", [Value::Object(args)])?;
    if jsv::string(get(&result, "reason")) == Some("conflict") {
        return Err(usage("Learning changed on another device just now. Run the command again."));
    }
    let answer = get(&result, "view").filter(|view| !view.is_null()).unwrap_or(&result);
    let said = words(answer);
    context.print(&result, said);
    Ok(Exit::OK)
}

fn status(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins learning status` takes no words."));
    }
    let view = context.call("learning.status", [])?;
    let said = words(&view);
    context.print(&view, said);
    Ok(Exit::OK)
}

fn learn(context: &mut Context, on: bool) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage(format!("`botkins learning {}` takes no words.", if on { "on" } else { "off" })));
    }
    change(context, json!({"learn": on}))
}

fn on(context: &mut Context) -> Result<i32> {
    learn(context, true)
}

fn off(context: &mut Context) -> Result<i32> {
    learn(context, false)
}

fn switch(word: &str) -> Option<bool> {
    match word {
        "on" => Some(true),
        "off" => Some(false),
        _ => None,
    }
}

fn updates(context: &mut Context) -> Result<i32> {
    let value = context.args.first().and_then(|word| switch(word));
    match value {
        Some(show_updates) if context.args.len() == 1 => change(context, json!({"showUpdates": show_updates})),
        _ => Err(usage("Choose botkins learning updates on or off.")),
    }
}

fn agent(context: &mut Context) -> Result<i32> {
    let value = context.args.get(1).and_then(|word| switch(word));
    match value {
        Some(on) if context.args.len() == 2 => {
            let bot = context.args[0].clone();
            change(context, json!({"agent": {"botId": bot, "on": on}}))
        }
        _ => Err(usage("Name the agent's id, then on or off.")),
    }
}
