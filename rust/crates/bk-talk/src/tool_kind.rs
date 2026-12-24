//! What kind of work a tool call is, from the tool's name alone ("command", "read", "edit", …), or
//! nothing for bookkeeping that says nothing about the work. Follows desktop/tool-kind.mjs.
//!
//! The names are the harnesses' built-in tools (Copilot's, and Claude's as it spells them,
//! lowercased: WebFetch is webfetch); never arguments.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;

use crate::rx::re;

static KINDS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"^(bash|powershell|shell|terminal|run_command|exec|write_bash|write_powershell|read_bash|read_powershell)$", "command"),
        (r"^(view|read|read_file|cat|open_file)$", "read"),
        (r"^(create|write|write_file|create_file)$", "write"),
        (r"^(edit|str_replace|str_replace_editor|apply_patch|patch|multi_edit|multiedit|notebookedit|notebook_edit|insert)$", "edit"),
        (r"^(grep|glob|search|search_files|find|rg|ls|list_dir|list_directory)$", "search-files"),
        (r"^(web_search|websearch|search_web|bing_search|google_search)$", "web"),
        (r"^(web_fetch|webfetch|fetch|fetch_url|browse|browser_[a-z_]+)$", "web-page"),
        (r"^(ask_user|ask_person|ask)$", "ask"),
        (r"^(task|subagent|run_subagent|delegate)$", "helper"),
        (r"^(sql|update_todo|todo|todo_write|todowrite|manage_todo_list|update_plan)$", "plan"),
        (r"^(skill|read_skill|use_skill)$", "skill"),
        (r"^render_card$", "card"),
        (r"^today_", "panel"),
    ]
    .into_iter()
    .map(|(pattern, kind)| (re(pattern), kind))
    .collect()
});

static QUIET: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(report_intent|think|thinking|task_complete|read_agent|list_agents|tool_search|tool_get|toolsearch|tool_call)$"));
static LOOKUP: LazyLock<Regex> = LazyLock::new(|| re(r"^(tool_search|tool_get|toolsearch)$"));

/// Whether a tool only looks up other tools.
pub fn is_lookup_tool(name: &str) -> bool {
    LOOKUP.is_match(&js::trim(name).to_lowercase())
}

/// How a tool counts in a summary, or nothing for bookkeeping.
pub fn tool_kind(name: &str) -> Option<&'static str> {
    let name = js::trim(name).to_lowercase();
    if name.is_empty() || QUIET.is_match(&name) {
        return None;
    }
    Some(KINDS.iter().find(|(pattern, _)| pattern.is_match(&name)).map_or("tool", |(_, kind)| kind))
}
