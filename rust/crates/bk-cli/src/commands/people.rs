//! The commands of `desktop/cli/commands/people.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::confirm,
    output::{CliError, Exit, Result, usage},
};

/// The commands of `cli/commands/people.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("people", Node::group("Manage your owner-scoped people and groups graph", vec![
                ("list", Node::leaf("List people and groups ordered by closeness", "botkins people list [--kind <person|group|all>] [--query <text>]", people_list)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)"), Opt::text("query", "text", "Filter by name, alias, relation, or fact")])),
                ("show", Node::leaf("Show a person or group page with entry IDs", "botkins people show <slug> [--kind <person|group>]", people_show)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)")])),
                ("search", Node::leaf("Search people and groups by name, alias, relation, or facts", "botkins people search <query> [--kind <person|group|all>] [--limit <n>]", people_search)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)"), Opt::text("limit", "n", "Maximum results (up to 50)")])),
                ("save", Node::leaf("Add or update a person or group and optionally add or supersede a fact", "botkins people save [--name <name>] [--slug <slug>] [--kind <person|group>] [--aliases <a,b>] [--relation <rel>] [--summary <text>] [--fact <text>] [--replaces <id-or-text>] [--child]", people_save)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)"), Opt::text("slug", "slug", "Existing or desired slug"), Opt::text("name", "name", "Display name"), Opt::text("aliases", "a,b", "Comma-separated aliases or nicknames"), Opt::text("relation", "rel", "Relationship to you"), Opt::text("summary", "text", "One-line summary (up to 80 chars)"), Opt::text("fact", "text", "Fact sentence to record"), Opt::text("replaces", "id-or-text", "Existing entry id or substring being superseded"), Opt::flag("child", "Mark person as a child (name and relation only in prompt INDEX)")])),
                ("merge", Node::leaf("Merge a duplicate person or group page into a canonical slug", "botkins people merge <source-slug> <target-slug> [--kind <person|group>]", people_merge)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)")])),
                ("forget", Node::leaf("Forget a single person or group fact by entry ID", "botkins people forget <entry-id> [--yes]", people_forget)
                    .options(vec![Opt::flag("yes", "Don't ask first")])),
                ("delete", Node::leaf("Delete a person or group page from the index and prompts", "botkins people delete <slug> [--kind <person|group>] [--yes]", people_delete)
                    .options(vec![Opt::text("kind", "person|group", "Filter or target kind (person or group)"), Opt::flag("yes", "Don't ask first")])),
                ("explain", Node::leaf("Explain why bots believe a person or group fact", "botkins people explain [--id <entry-id>] [--query <text>]", people_explain)
                    .options(vec![Opt::text("id", "entry-id", "Specific entry ID (ppl_* or grp_*)"), Opt::text("query", "text", "Search phrase to explain")])),
            ])),
    ]
}

// The JavaScript of these commands calls `context.call` and `context.out`, which the context does not have: each of them
// ends, after its own checks (and its question, for the two that ask one), with the TypeError "context.call is not a function".
// The same is done here until it is mended in both.
fn undone() -> CliError {
    CliError::new("context.call is not a function")
}

fn people_list(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("botkins people list [--kind <person|group|all>] [--query <text>]"));
    }
    Err(undone())
}

fn people_show(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("botkins people show <slug> [--kind <person|group>]"));
    }
    Err(undone())
}

fn people_search(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("botkins people search <query> [--kind <person|group|all>] [--limit <n>]"));
    }
    Err(undone())
}

fn people_save(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("botkins people save --name <name> [options]"));
    }
    Err(undone())
}

fn people_merge(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("botkins people merge <source-slug> <target-slug> [--kind <person|group>]"));
    }
    Err(undone())
}

fn people_forget(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("botkins people forget <entry-id> [--yes]"));
    }
    let id = crate::text::shown_text(&context.args[0]);
    if !confirm(context, &format!("Forget fact {id}?"))? {
        return Ok(Exit::FAILED);
    }
    Err(undone())
}

fn people_delete(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("botkins people delete <slug> [--kind <person|group>] [--yes]"));
    }
    let slug = crate::text::shown_text(&context.args[0]);
    let kind = crate::text::shown_text(context.opt("kind").unwrap_or("person"));
    if !confirm(context, &format!("Delete {kind} {slug} from your people graph and prompts?"))? {
        return Ok(Exit::FAILED);
    }
    Err(undone())
}

fn people_explain(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("botkins people explain [--id <entry-id>] [--query <text>]"));
    }
    Err(undone())
}
