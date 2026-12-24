//! The commands of `desktop/cli/commands/feedback.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::read_all,
    jsv::{get, show},
    output::{CliError, Exit, Result, usage},
    shared::read_text,
};
use bk_base::json;

/// The commands of `cli/commands/feedback.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("feedback", Node::leaf("Report a bug or ask for a feature: opens a public issue on GitHub", "botkins feedback <title> (--text <details> | --file <path>) [--feature] [--no-diagnostics]", feedback)
                .options(vec![Opt::text("text", "details", "What happened, or what you'd like"), Opt::text("file", "path", "Read the details from this file. \"-\" reads standard input"), Opt::flag("feature", "A feature request (without it, a bug report)"), Opt::flag("no-diagnostics", "Leave out the app analytics for diagnostics: the version, the OS, the Object ID and the Device ID")])
                .details("The issue is public. It holds the title and the details. You agree to include app analytics for diagnostics unless you add --no-diagnostics: the app's version, the OS, and the random Object ID and Device ID (`botkins ids`). Nothing else. Leave out names, chats and anything private.")),
    ]
}

fn feedback(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the title in quotes."));
    }
    let text = context.opt("text").map(str::to_owned);
    let file = context.opt("file").map(str::to_owned);
    let diagnostics = !context.flag("no-diagnostics");
    if text.is_none() == file.is_none() {
        return Err(usage("Give the details with --text or --file, one of them."));
    }
    let body = match (text, file) {
        (Some(text), _) => text,
        (None, file) => {
            let path = file.unwrap_or_default();
            if path == "-" { read_all(context)? } else { read_text(&path).map_err(|why| CliError::new(format!("The file {path} can't be read: {why}")))? }
        }
    };
    let kind = if context.flag("feature") { "feature" } else { "bug" };
    let title = context.args[0].clone();
    let answer = context.call("feedback.send", [json!({"kind": kind, "title": title, "body": body, "diagnostics": diagnostics})])?;
    if !context.json && answer.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'number')"));
    }
    let said = format!("Opened issue #{}: {}", show(get(&answer, "number")), show(get(&answer, "url")));
    context.print(&answer, said);
    Ok(Exit::OK)
}
