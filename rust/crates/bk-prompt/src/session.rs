//! The session's tool inventory and rules (JS `session-prompt.mjs` and `shell.mjs`, non-legacy path).

use crate::PromptInput;
use crate::harness::{Options, Parts, botkins_harness_prompt};

/// What the system prompt says the harness shell tool is for (JS `SHELL_SNIPPET`).
pub const SHELL_SNIPPET: &str = "Run a shell command (git, builds, tests, package managers, scripts)";

/// Botkins' own shell rules (JS `SHELL_GUIDELINES`).
pub const SHELL_GUIDELINES: [&str; 3] = [
    "Set bash's workdir to run a command in another folder. Don't start a command with `cd <dir> &&`.",
    "Give bash a short description of what the command does, in a few plain words, such as \"Run the tests\". The person sees it in the chat's Activity.",
    "Use read, grep, find and ls to read, search and list files, not cat, grep, rg, find or ls in bash.",
];

/// One tool as the model sees it in the prompt: name, summary and guidelines.
struct FileTool {
    name: String,
    summary: String,
    guidelines: Vec<String>,
}

fn tool(name: &'static str, summary: &str, guidelines: &[&str]) -> FileTool {
    FileTool { name: name.to_owned(), summary: summary.to_string(), guidelines: guidelines.iter().map(|g| g.to_string()).collect() }
}

/// JS `FILE_TOOLS`: the engine's file and shell tools, with the engine's tool names (shell for
/// bash, glob for find).
fn file_tools_all() -> Vec<FileTool> {
    let shell_rules: Vec<String> =
        SHELL_GUIDELINES.iter().map(|rule| rule.replace("bash", "shell").replacen("grep, find and ls", "grep and glob", 1)).collect();
    vec![
        tool("read", "Read file contents", &["Use read to examine files instead of cat or sed."]),
        FileTool { name: "shell".to_owned(), summary: SHELL_SNIPPET.to_string(), guidelines: shell_rules },
        tool(
            "edit",
            "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
            &[
                "Use edit for targeted changes. Batch changes to one file in a single call.",
                "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
            ],
        ),
        tool("write", "Create or overwrite files", &["Use write only for new files or complete rewrites."]),
        tool("grep", "Search file contents for patterns (respects .gitignore)", &[]),
        tool("glob", "Find files by glob pattern (respects .gitignore)", &[]),
    ]
}

/// JS `PATCH_TOOL`: GPT models get it in place of `edit` and `write`.
fn patch_tool() -> FileTool {
    tool(
        "patch",
        "Edit, create or delete files with one patch in the engine's patch format",
        &[
            "Use patch for edits, new files and deletions of small text files. Batch related text changes in one patch. Never patch archives, binaries or files over 2 MiB, even to delete them. For authorized cleanup use a targeted filesystem operation without reading the file.",
        ],
    )
}

/// JS `usesPatch`: a model id with "gpt-" that is not gpt-4 or an open-weight "oss" model.
pub fn uses_patch(model_id: &str) -> bool {
    let id = model_id.to_lowercase();
    id.contains("gpt-") && !id.contains("oss") && !id.contains("gpt-4")
}

/// JS `fileTools`: the engine's file and shell tools this model gets.
fn file_tools(model_id: &str) -> Vec<FileTool> {
    let all = file_tools_all();
    if !uses_patch(model_id) {
        return all;
    }
    all.into_iter()
        .filter_map(|t| match t.name.as_str() {
            "edit" => Some(patch_tool()),
            "write" => None,
            _ => Some(t),
        })
        .collect()
}

/// JS `toolsBlock`.
fn tools_block(files: bool, bridge_tools: &[String], prefix: &str, tools: &[FileTool]) -> String {
    let mut lines: Vec<String> = if files { tools.iter().map(|t| format!("- {}: {}", t.name, t.summary)).collect() } else { Vec::new() };
    // A compact name index, stable across changes in discovery order. JS sorts by UTF-16 code unit.
    let mut names: Vec<&String> = bridge_tools.iter().filter(|n| !n.is_empty()).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !names.is_empty() {
        lines.push(format!("Available tools: {}", names.iter().map(|n| format!("{prefix}{n}")).collect::<Vec<_>>().join(", ")));
    }
    format!("<tools>\n{}\n\nAdditional tools may be available.\n</tools>", if lines.is_empty() { "(none)".to_string() } else { lines.join("\n") })
}

/// JS `rulesBlock`: tool guidelines in inventory order, then the two shared closing rules, each once.
fn rules_block(files: bool, tools: &[FileTool]) -> String {
    let mut rules: Vec<&str> = Vec::new();
    let closing = ["Be concise in your responses", "Show file paths clearly when working with files"];
    let from_tools = if files { tools.iter().flat_map(|t| t.guidelines.iter().map(String::as_str)).collect::<Vec<_>>() } else { Vec::new() };
    for rule in from_tools.into_iter().chain(closing) {
        if !rules.contains(&rule) {
            rules.push(rule);
        }
    }
    format!("<rules>\n{}\n</rules>", rules.iter().map(|r| format!("- {r}")).collect::<Vec<_>>().join("\n"))
}

const CODE_MODE_RULE: &str = "\n\nCode Mode is available. Use `execute` to combine Botkins lookups, filter large results locally and return only what you need. Use search() inside the program for exact paths. Call file and shell tools directly.";

/// JS `sessionPrompt(spec, { model, instructions, bridgeTools, toolPrefix, project, codeMode })`
/// with `legacy = false`.
pub fn session_prompt(input: &PromptInput) -> String {
    render(input, file_tools(&input.model), CODE_MODE_RULE)
}

/// A native session describes only the exact tools implemented by its router.
/// The external engine's patch format and shell arguments do not apply here.
pub fn native_session_prompt(input: &PromptInput, tools: &[(&str, &str)]) -> String {
    let available = tools.iter().map(|(name, summary)| FileTool { name: (*name).to_owned(), summary: (*summary).to_owned(), guidelines: Vec::new() }).collect();
    if !input.code_mode {
        return render(input, available, "");
    }
    // The tools that the router leaves beside `execute`.
    let direct: Vec<&str> =
        tools.iter().map(|(name, _)| *name).filter(|name| input.profile_tools.as_ref().is_none_or(|set| set.iter().any(|n| n == name))).collect();
    let when = if direct.is_empty() {
        "For every tool action call only `execute`.".to_owned()
    } else {
        format!(
            "Whenever you are about to make two or more tool calls, make them in one `execute` program. Also use it to filter a large result, and for every tool other than {names}. Call those directly only when a single call is the whole step.",
            names = direct.join(", ")
        )
    };
    let mut rule = format!(
        "\n\nCode Mode is on. {when} Inside its JavaScript body use search('keyword').items for signatures, await tools.NAME({{...}}) using the names above, group independent reads with Promise.all and return only the needed fields. Answer directly when no tools are needed."
    );
    if input.bridge_tools.iter().any(|name| name == "tool_call") {
        rule.push_str(" Discover deferred names with tools.botkins_tool_search({query}) and tools.botkins_tool_get({name}). Call them as tools.botkins_NAME({...}) like the others, or up to 10 at once with tools.botkins_tool_call({calls:[{name, args}, ...]}), whose .results each have .ok and a decoded .result. Respect scope and report errors.");
    }
    render(input, available, &rule)
}

fn render(input: &PromptInput, available: Vec<FileTool>, code_mode_rule: &str) -> String {
    let files = !input.sources_only;
    let tools: Vec<FileTool> = match &input.profile_tools {
        Some(set) => available.into_iter().filter(|t| set.iter().any(|n| n == &t.name)).collect(),
        None => available,
    };
    let tools_text = tools_block(files, &input.bridge_tools, &input.tool_prefix, &tools);
    let rules_text = rules_block(files, &tools) + if input.code_mode { code_mode_rule } else { "" };
    let cwd = format!("<cwd>\n{}\n</cwd>", input.folder.replace('\\', "/"));
    botkins_harness_prompt(
        &Parts { tools: &tools_text, rules: &rules_text, cwd: &cwd, project: &input.project },
        &input.instructions,
        &Options {
            model: &input.model,
            transport: input.transport.as_deref(),
            coding: input.coding,
            sources_only: input.sources_only,
            unattended: input.unattended,
            autonomous: input.autonomous,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_mode_names_the_direct_tools_this_bot_has_and_asks_for_a_program_from_two_calls() {
        let tools = [("read", "Read"), ("shell", "Run")];
        let prompt = |profile: Option<Vec<String>>| {
            let input =
                PromptInput { model: "m".into(), code_mode: true, profile_tools: profile, bridge_tools: vec!["tool_call".into()], ..Default::default() };
            native_session_prompt(&input, &tools)
        };
        let both = prompt(None);
        assert!(both.contains("two or more tool calls, make them in one `execute` program"));
        assert!(both.contains("every tool other than read, shell."));
        assert!(prompt(Some(vec!["read".into()])).contains("every tool other than read."));
        let none = prompt(Some(Vec::new()));
        assert!(none.contains("For every tool action call only `execute`.") && !none.contains("other than"));
        assert_eq!(prompt(None), both, "the same permissions keep the same prompt");
    }
}
