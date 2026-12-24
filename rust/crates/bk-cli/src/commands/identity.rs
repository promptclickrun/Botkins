//! The commands of `desktop/cli/commands/identity.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{get, show_or, yes},
    output::{Exit, Result, usage},
    text::shown_text,
};
use bk_base::{Map, Value, json};

/// The commands of `cli/commands/identity.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("identity", Node::group("Who this command line sends as, when it is an agent and not you", vec![
                ("set", Node::leaf("Send from here as this agent, under this name", "botkins identity set <name> [--role <text>] [--about <text>] [--source <text>] [--emoji <emoji>]", set)
                    .options(vec![Opt::text("role", "text", "What the agent is for, in a few words (80 characters at most)"), Opt::text("about", "text", "A line about the agent, for the bot it writes to (240 characters at most)"), Opt::text("source", "text", "Where the agent lives, like Muse (40 characters at most)"), Opt::text("emoji", "emoji", "One emoji to show beside its name")])
                    .details("The name is 60 characters at most, in one line, with no [ or ] in it: brackets are how a message says who sent it. The rest are one line each too. A field you name changes, one you give as \"\" is taken away, and one you leave out stays as it was, so a rename keeps the role and the rest. The id stays the one this host already has, or a new one is made here the first time.")),
                ("clear", Node::leaf("Take the agent identity away, so messages go out as you again", "botkins identity clear", clear)
                    .details("The name and the rest go. The id stays on this host, so setting an identity again later is the same agent coming back, not a new one. Messages already sent keep the name they went out under.")),
            ]).runs("botkins identity", show_identity)
                .details("One identity for this host. While it is set, every message `botkins chat` sends, to a bot here or on another of your computers, says an agent sent it and names it, instead of looking like your own words. `--no-identity` on `botkins chat` sends one message as you. A message from an agent never runs a script command: one is refused, and --no-identity is how you run it yourself. The id is made here the first time an identity is set and stays through a rename and a clear, so the same agent is the same agent later. It is not a bot of this workspace and holds no bot, chat or computer id.")),
    ]
}

/// The identity as a person reads it, or what it means that there is none.
fn words(identity: Option<&Value>) -> String {
    let Some(identity) = identity.filter(|identity| yes(Some(identity))) else {
        return [
            "No agent identity is set here, so a message sent from this command line goes out as you.",
            "",
            "If an agent outside Botkins sends from here, give it a name of its own:",
            "  botkins identity set <name> [--role <text>] [--about <text>] [--source <text>] [--emoji <emoji>]",
        ]
        .join("\n");
    };
    let text = |key: &str| shown_text(&show_or(get(identity, key), ""));
    let name = text("name");
    let emoji = if yes(get(identity, "emoji")) { format!("{} ", text("emoji")) } else { String::new() };
    let mut lines = vec![format!("Agent identity: {emoji}{name}")];
    for (key, label) in [("role", "Role"), ("about", "About"), ("source", "Source")] {
        if yes(get(identity, key)) {
            lines.push(format!("{label}: {}", text(key)));
        }
    }
    lines.push(format!("Id: {}", text("agentId")));
    lines.push(String::new());
    lines.push(format!("A message sent from this command line says it came from {name}, an agent, and not from you. `botkins chat --no-identity` sends one as you, and `botkins identity clear` takes the identity away."));
    lines.join("\n")
}

fn no_words(context: &Context, command: &str) -> Result<()> {
    if context.args.is_empty() {
        return Ok(());
    }
    let has = if command == "botkins identity" { ". It has: set, clear." } else { "." };
    Err(usage(format!("`{command}` takes no words{has}")))
}

fn printed(context: &mut Context, answer: &Value) -> Result<i32> {
    let said = words(get(answer, "identity"));
    context.print(answer, said);
    Ok(Exit::OK)
}

fn show_identity(context: &mut Context) -> Result<i32> {
    no_words(context, "botkins identity")?;
    let answer = context.call("identity.get", [])?;
    printed(context, &answer)
}

fn set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the agent's name, in quotes if it is more than one word."));
    }
    let mut fields = Map::new();
    fields.insert("name".into(), json!(context.args[0]));
    for field in ["role", "about", "source", "emoji"] {
        if let Some(value) = context.opt(field) {
            fields.insert(field.into(), json!(value));
        }
    }
    let answer = context.call("identity.set", [Value::Object(fields)])?;
    printed(context, &answer)
}

fn clear(context: &mut Context) -> Result<i32> {
    no_words(context, "botkins identity clear")?;
    let answer = context.call("identity.clear", [])?;
    context.print(&answer, "The agent identity is cleared. A message sent from this command line goes out as you again. The id stays on this host, so setting one later is the same agent.");
    Ok(Exit::OK)
}
