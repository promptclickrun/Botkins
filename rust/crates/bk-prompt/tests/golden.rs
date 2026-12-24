//! Golden tests: the prompt must be byte-identical to what the JavaScript host builds.
//! The fixtures are written by `fixtures/generate.mjs`, which runs the real JavaScript.

use std::fs;
use std::path::Path;

use bk_prompt::{PromptInput, project_context, session_prompt};
use serde::Deserialize;

const ROOT_MARKER: &str = "{{ROOT}}";

/// The prompts repeat most of their text: each distinct part is kept once, and a case says which
/// parts it is made of, in order, with a blank line between them.
#[derive(Deserialize)]
struct Prompts {
    parts: Vec<String>,
    cases: Vec<PromptCase>,
}

#[derive(Deserialize)]
struct PromptCase {
    name: String,
    input: Input,
    output: Vec<usize>,
}

#[derive(Deserialize)]
struct Input {
    model: String,
    transport: Option<String>,
    folder: String,
    instructions: String,
    bridge_tools: Vec<String>,
    tool_prefix: String,
    project: String,
    coding: Option<bool>,
    sources_only: bool,
    unattended: bool,
    autonomous: bool,
    code_mode: bool,
    profile_tools: Option<Vec<String>>,
}

impl From<Input> for PromptInput {
    fn from(i: Input) -> Self {
        PromptInput {
            model: i.model,
            transport: i.transport,
            folder: i.folder,
            instructions: i.instructions,
            bridge_tools: i.bridge_tools,
            tool_prefix: i.tool_prefix,
            project: i.project,
            coding: i.coding,
            sources_only: i.sources_only,
            unattended: i.unattended,
            autonomous: i.autonomous,
            code_mode: i.code_mode,
            profile_tools: i.profile_tools,
        }
    }
}

#[derive(Deserialize)]
struct ContextCase {
    name: String,
    tree: std::collections::BTreeMap<String, String>,
    cwd: String,
    coding: bool,
    output: String,
}

fn fixture(name: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name);
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

/// A readable description of where two strings first differ.
fn first_difference(expected: &str, actual: &str) -> String {
    let at = expected.bytes().zip(actual.bytes()).position(|(a, b)| a != b).unwrap_or(expected.len().min(actual.len()));
    let line = expected[..at.min(expected.len())].matches('\n').count() + 1;
    let around = |s: &str| {
        let start = (0..=at.saturating_sub(40)).rev().find(|i| s.is_char_boundary(*i)).unwrap_or(0);
        let end = (at + 60..=s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
        s.get(start..end.min(s.len())).unwrap_or("").to_string()
    };
    format!(
        "first difference at byte {at} (line {line}); lengths expected {} actual {}\n  expected: {:?}\n  actual:   {:?}",
        expected.len(),
        actual.len(),
        around(expected),
        around(actual)
    )
}

#[test]
fn session_prompts_match_the_javascript() {
    let Prompts { parts, cases } = serde_json::from_str(&fixture("prompts.json")).expect("prompts.json parses");
    assert!(cases.len() >= 150, "the matrix must have at least 150 cases, found {}", cases.len());
    let mut failures = Vec::new();
    let total = cases.len();
    for case in cases {
        let expected = case.output.iter().map(|part| parts[*part].as_str()).collect::<Vec<_>>().join("\n\n");
        let actual = session_prompt(&case.input.into());
        if actual != expected {
            failures.push(format!("case {:?}: {}", case.name, first_difference(&expected, &actual)));
        }
    }
    assert!(failures.is_empty(), "{} of {total} prompt cases differ:\n{}", failures.len(), failures.join("\n"));
    println!("{total} prompt cases match");
}

/// The recorded answers name each file as a Mac does. On Windows the JavaScript joins them with `\`.
fn on_this_system(output: &str) -> String {
    let mut parts = output.split(ROOT_MARKER);
    let mut out = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let (path, rest) = part.split_at(part.find('"').unwrap_or(0));
        out.push_str(ROOT_MARKER);
        out.push_str(&path.replace('/', std::path::MAIN_SEPARATOR_STR));
        out.push_str(rest);
    }
    out
}

#[test]
fn project_contexts_match_the_javascript() {
    let cases: Vec<ContextCase> = serde_json::from_str(&fixture("project-context.json")).expect("project-context.json parses");
    assert!(!cases.is_empty());
    let mut failures = Vec::new();
    let total = cases.len();
    for case in cases {
        let dir = tempfile::TempDir::new().expect("temp dir");
        let root = dir.path().to_string_lossy().into_owned();
        for (rel, text) in &case.tree {
            let file = dir.path().join(rel);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text.replace(ROOT_MARKER, &root)).unwrap();
        }
        let folder = if case.cwd == "." { root.clone() } else { format!("{root}/{}", case.cwd) };
        fs::create_dir_all(&folder).unwrap();
        let actual = project_context(Path::new(&folder), case.coding).replace(&root, ROOT_MARKER);
        let expected = on_this_system(&case.output);
        if actual != expected {
            failures.push(format!("case {:?}: {}", case.name, first_difference(&expected, &actual)));
        }
    }
    assert!(failures.is_empty(), "{} of {total} project-context cases differ:\n{}", failures.len(), failures.join("\n"));
    println!("{total} project-context cases match");
}

#[test]
fn project_context_is_empty_without_coding_or_folder() {
    assert_eq!(project_context(Path::new(""), true), "");
    let dir = tempfile::TempDir::new().unwrap();
    fs::write(dir.path().join("AGENTS.md"), "x").unwrap();
    assert_eq!(project_context(dir.path(), false), "");
    assert!(project_context(dir.path(), true).contains("<project_instructions path="));
}
