//! The custom agents a person already has for GitHub Copilot: `<Copilot home>/agents/*.agent.md`.
//! Follows `desktop/desktop/providers/copilot/agents.mjs`.
//!
//! A file is YAML front matter (name, description, model, tools, …) and then the agent's prompt.
//! Botkins offers each one as a bot. It only reads these files.

use std::{collections::HashMap, path::Path};

use bk_base::{Json, Map, Value, js, json};

use crate::opencode_server::locale_compare;

const MAX_FILE: u64 = 256 * 1024;
const MAX_AGENTS: usize = 200;

const WORDS: [(&str, &str); 23] = [
    ("ai", "AI"),
    ("api", "API"),
    ("aws", "AWS"),
    ("cd", "CD"),
    ("ci", "CI"),
    ("css", "CSS"),
    ("db", "DB"),
    ("devops", "DevOps"),
    ("gcp", "GCP"),
    ("html", "HTML"),
    ("ios", "iOS"),
    ("js", "JS"),
    ("ml", "ML"),
    ("pr", "PR"),
    ("qa", "QA"),
    ("sdk", "SDK"),
    ("seo", "SEO"),
    ("sql", "SQL"),
    ("sre", "SRE"),
    ("ts", "TS"),
    ("ui", "UI"),
    ("ux", "UX"),
    ("", ""),
];

fn unquote(value: &str) -> &str {
    ['"', '\''].into_iter().find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote)).unwrap_or(value)
}

/// A field's name and what stands after its colon: letters, digits, `_` and `-`, a letter first.
fn field(line: &str) -> Option<(String, &str)> {
    let (name, value) = line.split_once(':')?;
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    (name.starts_with(|c: char| c.is_ascii_alphabetic()) && name.chars().all(word)).then(|| (name.to_ascii_lowercase(), js::trim(value)))
}

/// An item of a list, without its dash.
fn item(line: &str) -> Option<&str> {
    line.strip_prefix('-').filter(|rest| rest.is_empty() || rest.starts_with(js::is_space)).map(js::trim)
}

/// Whether a value starts a folded or literal block: `>` or `|`, a sign, a number.
fn is_block(value: &str) -> bool {
    let Some(rest) = value.strip_prefix(['>', '|']) else { return false };
    rest.strip_prefix(['+', '-']).unwrap_or(rest).chars().all(|c| c.is_ascii_digit())
}

/// The front matter's fields: text, a list of texts, or `{}` for a nested block that isn't read.
fn front_matter(text: &str) -> HashMap<String, Value> {
    let lines: Vec<&str> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let mut meta = HashMap::new();
    let mut at = 0;
    while at < lines.len() {
        let line = lines[at];
        at += 1;
        let Some((key, value)) = field(line) else { continue };
        let value = if value.starts_with('#') { "" } else { value };
        let mut indented = || {
            let from = at;
            while at < lines.len() && (js::trim(lines[at]).is_empty() || lines[at].starts_with(js::is_space)) {
                at += 1;
            }
            &lines[from..at]
        };
        let found = if is_block(value) {
            let block: Vec<&str> = indented().iter().map(|line| js::trim(line)).collect();
            json!(js::trim(&block.join(if value.starts_with('>') { " " } else { "\n" })))
        } else if value.is_empty() {
            let block: Vec<&str> = indented().iter().map(|line| js::trim(line)).filter(|line| !line.is_empty() && !line.starts_with('#')).collect();
            match block.iter().map(|line| item(line)).collect::<Option<Vec<&str>>>() {
                Some(items) if !items.is_empty() => items.into_iter().map(unquote).filter(|item| !item.is_empty()).map(Value::from).collect(),
                _ if block.is_empty() => json!(""),
                _ => json!({}),
            }
        } else if let Some(list) = value.strip_prefix('[').and_then(|list| list.strip_suffix(']')) {
            list.split(',').map(|item| unquote(js::trim(item))).filter(|item| !item.is_empty()).map(Value::from).collect()
        } else {
            json!(unquote(value))
        };
        meta.insert(key, found);
    }
    meta
}

/// The front matter and the prompt of a file. One without front matter is all prompt.
fn parse(source: &str) -> (HashMap<String, Value>, String) {
    let plain = source.strip_prefix('\u{feff}').unwrap_or(source);
    let inner = plain.strip_prefix("---\n").or_else(|| plain.strip_prefix("---\r\n"));
    if let Some(inner) = inner {
        let mut from = 0;
        while let Some(found) = inner[from..].find("\n---") {
            let end = from + found;
            let after = &inner[end + 4..];
            let rest = after.trim_start_matches([' ', '\t']);
            if rest.is_empty() || rest.starts_with('\n') || rest.starts_with("\r\n") {
                let head = &inner[..end];
                return (front_matter(head.strip_suffix('\r').unwrap_or(head)), js::trim(rest).to_owned());
            }
            from = end + 4;
        }
    }
    (HashMap::new(), js::trim(source).to_owned())
}

/// "backend-development" is "Backend Development". A name that already reads as a title is kept.
fn title_of(name: &str) -> String {
    if name.chars().any(|c| c.is_ascii_uppercase() || c == ' ') {
        return js::trim(name).to_owned();
    }
    let word = |word: &str| {
        if let Some((_, known)) = WORDS.iter().find(|(plain, _)| *plain == word) {
            return (*known).to_owned();
        }
        let mut letters = word.chars();
        letters.next().map_or_else(String::new, |first| first.to_uppercase().chain(letters).collect())
    };
    name.split(['-', '_', '.']).filter(|part| !part.is_empty()).map(word).collect::<Vec<_>>().join(" ")
}

/// Whether the agent names its own tools or MCP servers, which a bot doesn't take over.
fn own_tools(meta: &HashMap<String, Value>) -> bool {
    let all = match meta.get("tools") {
        None | Some(Value::Null) => true,
        Some(Value::String(tools)) => tools.is_empty() || tools == "*",
        Some(Value::Array(tools)) => tools.iter().any(|tool| tool == "*"),
        Some(_) => false,
    };
    !all || meta.get("mcp-servers").is_some_and(|servers| !servers.is_null() && servers != "")
}

/// The agents of a folder, by title: `{ name, title, description, instructions, model?, file, ownTools }`. `model`
/// is what the file says. A file that can't be read, or has neither a prompt nor a description, is left out.
pub fn read_agents(folder: &Path) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(folder) else { return Vec::new() };
    let mut names: Vec<String> = entries.flatten().filter_map(|entry| entry.file_name().into_string().ok()).collect();
    names.retain(|name| !name.starts_with('.') && name.to_lowercase().ends_with(".md"));
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut seen = Vec::new();
    let mut agents: Vec<Value> = Vec::new();
    for file in names {
        if agents.len() >= MAX_AGENTS {
            break;
        }
        let path = folder.join(&file);
        if !std::fs::metadata(&path).is_ok_and(|info| info.is_file() && info.len() <= MAX_FILE) {
            continue;
        }
        let Ok(source) = std::fs::read(&path) else { continue };
        let (meta, prompt) = parse(&String::from_utf8_lossy(&source));
        let text = |key: &str| meta.get(key).and_then(Value::as_str).map(js::trim).unwrap_or_default().to_owned();
        let lower = file.to_lowercase();
        let named = lower.ends_with(".agent.md");
        let (own, description) = (text("name"), text("description"));
        // A plain Markdown file counts only when it says that it is an agent: README.md is none.
        if !named && own.is_empty() && description.is_empty() {
            continue;
        }
        let bare = &file[..file.len() - if named { ".agent.md".len() } else { ".md".len() }];
        let name = if own.is_empty() { bare.to_owned() } else { own };
        let instructions = if prompt.is_empty() { description.clone() } else { prompt };
        // A name of only separators has no title to show.
        let title = Some(title_of(&name)).filter(|title| !title.is_empty()).unwrap_or_else(|| js::trim(&name).to_owned());
        let key = name.to_lowercase();
        if name.is_empty() || title.is_empty() || instructions.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let mut agent = Map::new();
        agent.insert("name".into(), name.into());
        agent.insert("title".into(), title.into());
        agent.insert("description".into(), description.into());
        agent.insert("instructions".into(), instructions.into());
        let model = text("model");
        if !model.is_empty() {
            agent.insert("model".into(), model.into());
        }
        agent.insert("file".into(), path.to_string_lossy().into());
        agent.insert("ownTools".into(), own_tools(&meta).into());
        agents.push(Value::Object(agent));
    }
    agents.sort_by(|a, b| locale_compare(a.text("title").unwrap_or_default(), b.text("title").unwrap_or_default()));
    agents
}

/// The model of a catalog that a file means: it gives an id or a name that is shown.
pub fn match_model<'a>(catalog: &'a [Value], wanted: &str) -> Option<&'a Value> {
    let plain = |value: &str| {
        let lower = value.to_lowercase();
        let end = lower.trim_end_matches(js::is_space);
        // "(Preview)" at the end is no part of a name.
        let bare = end.strip_suffix(')').and_then(|open| open.rfind('(').filter(|at| !open[at + 1..].contains(')')).map(|at| &open[..at])).unwrap_or(&lower);
        let mut out = String::new();
        for c in js::trim_end(bare).chars() {
            if js::is_space(c) || c == '_' {
                if !out.ends_with('\u{0}') {
                    out.push('\u{0}');
                }
            } else {
                out.push(c);
            }
        }
        js::trim(&out.replace('\u{0}', "-")).to_owned()
    };
    let target = plain(wanted);
    let usable = || catalog.iter().filter(|model| model.truthy("available"));
    let by = |key: &str| usable().find(|model| plain(model.text(key).unwrap_or_default()) == target);
    by("id").or_else(|| by("name"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_agents_when_they_say_so() {
        let folder = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| std::fs::write(folder.path().join(name), text).unwrap();
        write(
            "backend-development.agent.md",
            "---\nname: backend-development\ndescription: Backend work.\nmodel: Claude Sonnet 4.5 (Preview)\ntools: ['*']\n---\n\nYou build it.\n",
        );
        write(
            "reviewer.agent.md",
            "---\ndescription: >\n  Reviews a change for bugs\n  and missed cases.\ntools:\n  - read\n  - search\n---\nReview the diff.\n",
        );
        write("huge.agent.md", &format!("---\nname: huge\n---\n{}", "x".repeat(300_000)));
        write("README.md", "# Notes\n\nNot an agent.");
        write("ios_ui.md", "---\r\nname: \"ios_ui\"\r\nmcp-servers:\r\n  one:\r\n    command: x\r\n---  \r\nDraw.");
        write("-.agent.md", "Only a prompt.");
        let agents = read_agents(folder.path());
        let titles: Vec<&str> = agents.iter().map(|agent| agent.text("title").unwrap()).collect();
        assert_eq!(titles, ["-", "Backend Development", "iOS UI", "Reviewer"]);
        assert_eq!((agents[1].text("model"), agents[1].at("ownTools")), (Some("Claude Sonnet 4.5 (Preview)"), &json!(false)));
        assert_eq!(agents[3].text("description"), Some("Reviews a change for bugs and missed cases."));
        assert_eq!((agents[3].at("ownTools"), agents[2].at("ownTools")), (&json!(true), &json!(true)));
        assert!(read_agents(&folder.path().join("none")).is_empty());
    }

    #[test]
    fn a_model_is_found_by_its_id_or_the_name_that_is_shown() {
        let catalog = [json!({"id": "old", "name": "Claude Sonnet 4.5"}), json!({"id": "claude-sonnet-4.5", "name": "Claude Sonnet 4.5", "available": true})];
        let id = |wanted| match_model(&catalog, wanted).and_then(|model| model.text("id"));
        assert_eq!(id("claude-sonnet-4.5"), Some("claude-sonnet-4.5"));
        assert_eq!(id("Claude Sonnet  4.5 (Preview)"), Some("claude-sonnet-4.5"));
        assert_eq!((id("not-a-model"), id("old")), (None, None));
    }
}
