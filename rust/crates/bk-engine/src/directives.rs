//! The tools and skills a message names, "/tool:web_search" or "/deploy", anywhere in it.
//!
//! Follows desktop/desktop/providers/inline-directives.mjs.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use regex::Regex;

/// One that was found, and where.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Named {
    pub name: String,
    pub command: String,
    start: usize,
    end: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Directives {
    pub tools: Vec<Named>,
    /// Whether a tool is named that isn't there.
    pub missing: bool,
    pub skills: Vec<Named>,
}

const OPENS: &str = "([{";
const PUNCTUATION: &str = ".,!?;:)]}";

/// The "/name" words of a text: where each begins and ends, without the space before it.
fn words(text: &str) -> impl Iterator<Item = (usize, usize)> {
    let mut before: Option<char> = None;
    let mut found = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        let opens = before.is_none_or(|before| js::is_space(before) || OPENS.contains(before));
        before = Some(c);
        if c != '/' || !opens {
            continue;
        }
        let mut end = at + 1;
        while let Some((next, c)) = chars.next_if(|(_, c)| !js::is_space(*c) && *c != '/') {
            end = next + c.len_utf8();
            before = Some(c);
        }
        if end > at + 1 {
            found.push((at, end));
        }
    }
    found.into_iter()
}

/// Whether a text may name a command, a skill or a tool. A path ("/tmp/notes") doesn't.
pub(crate) fn has_candidate(text: &str) -> bool {
    words(text).any(|(at, end)| {
        let after = text[end..].chars().next();
        after != Some('/') || text[at + 1..end].chars().skip(1).any(|c| PUNCTUATION.contains(c))
    })
}

/// Code, blanked out: nothing in it is a directive. Every other character keeps its place.
fn without_code(text: &str) -> String {
    static FENCED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").expect("a fixed pattern"));
    static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`[^`\n]+`").expect("a fixed pattern"));
    let blank = |found: &regex::Captures| " ".repeat(found[0].len());
    INLINE.replace_all(&FENCED.replace_all(text, blank), blank).into_owned()
}

/// Finds every tool and every known skill that a text names.
pub(crate) fn scan(text: &str, choices: &[Value]) -> Directives {
    let masked = without_code(text);
    let tool = |word: &str| choices.iter().rev().find(|choice| choice.text("kind") == Some("Tool") && choice.text("command") == Some(word));
    let named = |name: &str, word: &str| name.strip_prefix('/').unwrap_or(name).to_lowercase() == word;
    let skill = |word: &str| {
        let word = word.to_lowercase();
        choices.iter().filter(|choice| choice.text("kind") == Some("Skill")).find(|choice| {
            choice.text("command").is_some_and(|command| named(command, &word)) || choice.texts("aliases").into_iter().any(|alias| named(alias, &word))
        })
    };
    let mut found = Directives::default();
    for (start, whole) in words(&masked) {
        // The start of a path.
        if masked[whole..].starts_with('/') {
            continue;
        }
        let raw = &masked[start + 1..whole];
        let trimmed = raw.trim_end_matches(|c| PUNCTUATION.contains(c));
        let shorter = Some(trimmed).filter(|word| !word.is_empty() && *word != raw);
        let look = |find: &dyn Fn(&str) -> Option<Value>| {
            find(raw).map(|choice| (choice, whole)).or_else(|| shorter.and_then(|word| find(word).map(|choice| (choice, start + 1 + word.len()))))
        };
        let own = |(choice, end): (Value, usize)| Named {
            name: choice.text("name").unwrap_or_default().to_owned(),
            command: choice.text("command").unwrap_or_default().to_owned(),
            start,
            end,
        };
        if raw.starts_with("tool:") {
            match look(&|word| tool(word).cloned()) {
                Some(hit) => found.tools.push(own(hit)),
                None => found.missing = true,
            }
        } else if let Some(hit) = look(&|word| skill(word).cloned()) {
            found.skills.push(own(hit));
        }
    }
    found
}

fn distinct<'a>(all: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut kept = Vec::new();
    for one in all {
        if !kept.contains(&one) {
            kept.push(one);
        }
    }
    kept
}

impl Directives {
    /// The skills by their commands, each once.
    pub fn skill_names(&self) -> Vec<&str> {
        distinct(self.skills.iter().map(|skill| skill.command.as_str()))
    }

    /// Whether the text begins with a skill, and names nothing else.
    pub fn is_one_skill(&self) -> bool {
        self.tools.is_empty() && self.skills.len() == 1 && self.skills[0].start == 0
    }

    pub fn starts_with_skill(&self) -> bool {
        self.skills.first().is_some_and(|skill| skill.start == 0)
    }

    /// The prompt that says which tools and skills the person chose.
    pub fn prompt(&self, text: &str) -> String {
        let one = |tool: &str| {
            format!(
                "The person chose the tool `{tool}` from the menu. Call that exact tool for this request, not a different tool. Ask for any missing required input."
            )
        };
        if let ([tool], []) = (self.tools.as_slice(), self.skills.as_slice())
            && tool.start == 0
        {
            return format!("{}\n\n{}", one(&tool.name), js::trim_start(&text[tool.end..]));
        }
        // The names read naturally where they are.
        let mut cleaned = text.to_owned();
        for tool in self.tools.iter().rev() {
            cleaned.replace_range(tool.start..tool.end, &format!("`{}`", tool.name));
        }
        let quoted = |names: &[&str]| names.iter().map(|name| format!("`{name}`")).collect::<Vec<_>>().join(", ");
        let mut lines = Vec::new();
        match distinct(self.tools.iter().map(|tool| tool.name.as_str())).as_slice() {
            [] => {}
            [tool] => lines.push(one(tool)),
            tools => lines.push(format!(
                "The person chose these tools from the menu: {}. Call those exact tools for this request, not different tools. Ask for any missing required input.",
                quoted(tools)
            )),
        }
        match self.skill_names().as_slice() {
            [] => {}
            [skill] => lines.push(format!(
                "The person invoked the skill `{skill}` in this message. Call skill_read for it and follow its instructions (including any subcommand arguments after /{skill})."
            )),
            skills => lines.push(format!(
                "The person invoked these skills in this message: {}. Call skill_read for each of them and follow their instructions (including any subcommand arguments after each /skill).",
                quoted(skills)
            )),
        }
        if lines.is_empty() { cleaned } else { format!("{}\n\n{cleaned}", lines.join("\n\n")) }
    }
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    fn choices() -> Vec<Value> {
        vec![
            json!({"name": "web_search", "command": "tool:web_search", "kind": "Tool"}),
            json!({"name": "read", "command": "tool:read", "kind": "Tool"}),
            json!({"name": "Deploy", "command": "deploy", "kind": "Skill", "aliases": ["ship"]}),
            json!({"name": "Review", "command": "review", "kind": "Skill"}),
        ]
    }

    #[test]
    fn paths_and_links_name_nothing() {
        for text in ["see /tmp/notes and https://x.y/z", "a/b", "no slash", "/", "and / or"] {
            assert!(!has_candidate(text), "{text}");
        }
        for text in ["/deploy", "please (/deploy) now", "/deploy.", "use /tool:read, then", "/a.b/c"] {
            assert!(has_candidate(text), "{text}");
        }
        assert_eq!(scan("in /deploy/now and `/deploy` and ```\n/review\n```", &choices()), Directives::default());
    }

    #[test]
    fn a_tool_at_the_start_is_called_for_the_rest() {
        let found = scan("/tool:web_search  rust news", &choices());
        assert_eq!(
            found.prompt("/tool:web_search  rust news"),
            "The person chose the tool `web_search` from the menu. Call that exact tool for this request, not a different tool. Ask for any missing required input.\n\nrust news"
        );
        assert!(scan("/tool:gone", &choices()).missing);
    }

    #[test]
    fn several_in_one_message_are_all_said() {
        let text = "First /tool:read, then /tool:web_search. Then /ship prod and /REVIEW!";
        let found = scan(text, &choices());
        assert_eq!((found.tools.len(), found.skill_names()), (2, vec!["deploy", "review"]));
        assert_eq!(
            found.prompt(text),
            "The person chose these tools from the menu: `read`, `web_search`. Call those exact tools for this request, not different tools. Ask for any missing required input.\n\n\
             The person invoked these skills in this message: `deploy`, `review`. Call skill_read for each of them and follow their instructions (including any subcommand arguments after each /skill).\n\n\
             First `read`, then `web_search`. Then /ship prod and /REVIEW!"
        );
        assert!(scan("/deploy to prod", &choices()).is_one_skill());
        assert!(!scan("run /deploy", &choices()).is_one_skill());
    }
}
