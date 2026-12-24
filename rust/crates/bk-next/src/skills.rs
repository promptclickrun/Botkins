//! The skills a session switches on, and the tool that reads one (`providers/skills.mjs`).
//!
//! The engine has no skills of Botkins' kind, so the bot's instructions list the skills it has (a name
//! and a line each) and `skill_read` on the bridge returns one skill's instructions. Which skills a
//! bot has is what Settings › Skills and the bot's own switches say. A skill's header is read for its
//! name, description, hint and `options` (subcommands for the menu).

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use bk_base::js;
use bk_proto::session::{Spec, ToolCard};
use serde_json::{Value, json};

use crate::{
    inventory::locale_compare,
    jsre::js_re,
    skill_format::{clean_hint as clean_text_hint, header_command_options},
};

const MAX_TEXT: usize = 60_000;
const MAX_FILES: usize = 60;
const MAX_SKILL_TEXT: usize = 60_000;

/// One skill: where it is and what it says of itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub hint: Option<String>,
    /// Subcommands for the menu, cleaned: `[{ name, description, hint?, options? }]`.
    pub options: Vec<Value>,
}

/// What a header says: its fields by lower-cased key, and the text under it.
fn header(source: &str) -> (Vec<(String, String)>, String) {
    let Some(found) = js_re!(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?").captures(source) else { return (Vec::new(), source.to_owned()) };
    let lines: Vec<&str> = js_re!(r"\r?\n").split(&found[1]).collect();
    let mut fields = Vec::new();
    let mut at = 0;
    while at < lines.len() {
        let Some(field) = js_re!(r"^([A-Za-z][\w-]*):\s*(.*)$").captures(lines[at]) else {
            at += 1;
            continue;
        };
        let mut value = js::trim(&field[2]).to_owned();
        if js_re!(r"^[>|][+-]?$").is_match(&value) {
            // A folded or literal block: the indented lines that follow.
            let mut block = Vec::new();
            while at + 1 < lines.len() && js_re!(r"^(\s+|$)").is_match(lines[at + 1]) {
                at += 1;
                block.push(js::trim(lines[at]).to_owned());
            }
            value = js::trim(&block.join(if value.starts_with('>') { " " } else { "\n" })).to_owned();
        } else if let Some(unquoted) =
            js_re!(r#"^(["'])([\s\S]*)(["'])$"#).captures(&value).filter(|quoted| quoted[1] == quoted[3]).map(|quoted| quoted[2].to_owned())
        {
            value = unquoted;
        }
        fields.push((field[1].to_lowercase(), value));
        at += 1;
    }
    (fields, source[found.get(0).map_or(0, |whole| whole.end())..].to_owned())
}

/// A hint as the menu shows it: control characters and the marks that turn text around become spaces.
fn clean_hint(value: &str) -> String {
    clean_text_hint(&Value::from(value))
}

/// The subcommands of a header: the `options` key, as a list under it or on its line.
fn header_options(source: &str) -> Vec<Value> {
    let Some(found) = js_re!(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?").captures(source) else { return Vec::new() };
    let lines: Vec<String> = js_re!(r"\r?\n").split(&found[1]).map(str::to_owned).collect();
    header_command_options(&lines)
}

/// The skills under a folder: every folder holding a SKILL.md, up to four levels down. Hidden folders
/// and `node_modules` are skipped; a skill that says it is a script command is never a model's.
pub fn skills_in(folder: &Path, standalone: &[PathBuf]) -> Vec<Skill> {
    fn walk(dir: &Path, depth: usize, standalone: &[PathBuf], names: &mut HashSet<String>, found: &mut Vec<Skill>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            if found.len() >= 1000 {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Ok(text) = fs::read(path.join("SKILL.md")) {
                let text = String::from_utf8_lossy(&text).into_owned();
                let text = js::head(&text, MAX_SKILL_TEXT);
                let (fields, _) = header(text);
                let field = |key: &str| fields.iter().find(|(name, _)| name == key).map(|(_, value)| value.as_str());
                let skill_name = js::trim(field("name").filter(|value| !value.is_empty()).unwrap_or(&name)).to_owned();
                let command = fields.iter().find(|(key, _)| key == "command").map(|(_, value)| value.to_lowercase());
                if !skill_name.is_empty() && names.insert(skill_name.clone()) {
                    let hint = field("argument-hint").map(clean_hint).filter(|hint| !hint.is_empty());
                    // Whether it is a script command is read from the header the way the app does.
                    if command.as_deref() != Some("script") {
                        found.push(Skill {
                            name: skill_name,
                            description: js::head(js::trim(field("description").unwrap_or_default()), 600).to_owned(),
                            path: path.clone(),
                            hint,
                            options: header_options(text),
                        });
                    }
                }
                // Each imported skill has its own top-level folder.
                if standalone.contains(&path) {
                    continue;
                }
            }
            if depth < 4 {
                walk(&path, depth + 1, standalone, names, found);
            }
        }
    }
    let mut found = Vec::new();
    walk(folder, 1, standalone, &mut HashSet::new(), &mut found);
    found
}

/// The skills a spec switches on, each name once, by name.
pub fn enabled_skills(spec: &Spec) -> Vec<Skill> {
    let strings = |key: &str| -> Vec<String> {
        spec.skills.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
    };
    let off: HashSet<String> = strings("disabled").into_iter().collect();
    let standalone: Vec<PathBuf> = strings("standalone").into_iter().map(PathBuf::from).collect();
    let plugins = spec.plugins.iter().map(|folder| Path::new(folder).join("skills")).filter(|folder| folder.exists());
    let mut seen = HashSet::new();
    let mut list = Vec::new();
    for folder in strings("directories").into_iter().map(PathBuf::from).chain(plugins) {
        for skill in skills_in(&folder, &standalone) {
            if seen.contains(&skill.name) || off.contains(&skill.name) {
                continue;
            }
            seen.insert(skill.name.clone());
            list.push(skill);
        }
    }
    list.sort_by(|a, b| locale_compare(&a.name, &b.name));
    list
}

/// What a session needs of its skills: the lines for the system prompt ("" with none) and the
/// `skill_read` tool.
#[derive(Clone, Debug)]
pub struct Support {
    pub list: Vec<Skill>,
    pub instructions: String,
    pub tools: Vec<ToolCard>,
}

pub fn support(spec: &Spec) -> Support {
    let list = enabled_skills(spec);
    let Some(first) = list.first() else { return Support { list, instructions: String::new(), tools: Vec::new() } };
    let lines: Vec<String> = list.iter().map(|skill| format!("- {}: {}", skill.name, js::one_line(&skill.description))).collect();
    let instructions = format!(
        "\n\nYou have skills: written instructions for particular kinds of work. Before you do work that a skill covers, call the skill_read tool with the skill's name and follow what it returns. A slash and a skill's name anywhere in a message (such as /{}) asks for that skill; if a message names multiple skills, call skill_read for each.\nYour skills:\n{}",
        first.name,
        lines.join("\n")
    );
    let card = ToolCard {
        name: "skill_read".into(),
        description: "Read one of your skills before doing the work it covers. Returns the skill's instructions, its folder, and the files that come with it."
            .into(),
        parameters: json!({"type": "object", "properties": {"name": {"type": "string", "description": "The skill's name, as listed in your instructions."}}, "required": ["name"], "additionalProperties": false}),
        family: Some("plugins".into()),
        ..ToolCard::default()
    };
    Support { list, instructions, tools: vec![card] }
}

/// The files that come with a skill (scripts, references), as paths inside its folder.
fn files_of(folder: &Path) -> Vec<String> {
    fn walk(dir: &Path, depth: usize, root: &Path, out: &mut Vec<String>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            if out.len() >= MAX_FILES {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                if depth < 3 {
                    walk(&path, depth + 1, root, out);
                }
            } else if path.is_file() && !(dir == root && name == "SKILL.md") {
                out.push(path.strip_prefix(root).unwrap_or(&path).to_string_lossy().into_owned());
            }
        }
    }
    let mut out = Vec::new();
    walk(folder, 1, folder, &mut out);
    out
}

/// `skill_read`: the skill's instructions (without its header), its folder and its files. Fails with
/// what to fix, in the JavaScript's words.
pub fn read(list: &[Skill], name: &Value) -> Result<String, String> {
    let given = match name {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => js::string(other),
    };
    let wanted = js::trim(&given).trim_start_matches('/').to_lowercase();
    let Some(skill) = list.iter().find(|skill| skill.name.to_lowercase() == wanted) else {
        let names: Vec<&str> = list.iter().map(|skill| skill.name.as_str()).collect();
        return Err(format!("You have no skill named {}. Your skills: {}.", js::quoted(&given), names.join(", ")));
    };
    let text = fs::read_to_string(skill.path.join("SKILL.md")).map_err(|error| error.to_string())?;
    if !skill.path.is_dir() {
        return Err("This skill's folder is missing.".into());
    }
    let body = js_re!(r"^---\r?\n[\s\S]*?\r?\n---\r?\n?").replace(&text, "").into_owned();
    let instructions = js::head(js::trim(&body), MAX_TEXT);
    Ok(js::stringify(&json!({"name": skill.name, "instructions": instructions, "folder": skill.path.to_string_lossy(), "files": files_of(&skill.path)})))
}

/// The skills as entries of the `/` menu (`skillChoices`).
pub fn choices(list: &[Skill]) -> Vec<Value> {
    list.iter()
        .map(|skill| {
            let mut choice = json!({"name": skill.name, "description": skill.description, "kind": "Skill", "source": "Botkins"});
            if let Some(fields) = choice.as_object_mut() {
                if let Some(hint) = &skill.hint {
                    fields.insert("hint".into(), json!(hint));
                }
                if !skill.options.is_empty() {
                    fields.insert("options".into(), Value::Array(skill.options.clone()));
                }
            }
            choice
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> tempfile::TempDir {
        let folder = tempfile::tempdir().expect("a folder");
        let write = |path: &str, text: &str| {
            let file = folder.path().join(path);
            fs::create_dir_all(file.parent().expect("a parent")).expect("folders");
            fs::write(file, text).expect("a file");
        };
        write("zeta/SKILL.md", "---\nname: zeta\ndescription: \"Does the zeta work\"\nargument-hint: <what>\n---\nZeta body.\n");
        write("zeta/scripts/run.sh", "echo");
        write("alpha/SKILL.md", "---\nname: alpha\ndescription: >\n  Folded\n  words\n---\nAlpha body.");
        write("nested/deep/beta/SKILL.md", "---\ndescription: No name, so the folder's\n---\nBeta.");
        write("cmd/SKILL.md", "---\nname: cmd\ndescription: A script\ncommand: script\n---\n");
        write(".hidden/SKILL.md", "---\nname: hidden\n---\n");
        folder
    }

    fn spec(folder: &Path, disabled: &[&str]) -> Spec {
        serde_json::from_value(json!({"sessionId": "s", "skills": {"directories": [folder], "disabled": disabled}})).expect("a spec")
    }

    #[test]
    fn a_bot_has_the_skills_its_switches_say_and_reads_them_one_at_a_time() {
        let folder = folder();
        let names = |disabled: &[&str]| enabled_skills(&spec(folder.path(), disabled)).into_iter().map(|skill| skill.name).collect::<Vec<_>>();
        assert_eq!(names(&[]), ["alpha", "beta", "zeta"]);
        assert_eq!(names(&["alpha"]), ["beta", "zeta"]);
        let support = support(&spec(folder.path(), &[]));
        assert!(support.instructions.contains("(such as /alpha)"));
        assert!(
            support.instructions.contains("- alpha: Folded words\n- beta: No name, so the folder's\n- zeta: Does the zeta work"),
            "{}",
            support.instructions
        );
        assert_eq!(support.tools.len(), 1);
        let zeta = read(&support.list, &json!("/Zeta")).expect("a skill");
        let zeta: Value = serde_json::from_str(&zeta).expect("json");
        assert_eq!(zeta["instructions"], "Zeta body.");
        assert_eq!(zeta["files"], json!([Path::new("scripts").join("run.sh")]));
        assert_eq!(read(&support.list, &json!("nope")), Err("You have no skill named \"nope\". Your skills: alpha, beta, zeta.".into()));
        assert_eq!(choices(&support.list)[2]["hint"], "<what>");
        assert!(super::support(&spec(folder.path(), &["alpha", "beta", "zeta"])).tools.is_empty());
    }
}
