//! Replays what the JavaScript answered for the pure parts of projects, jobs and the coordinator
//! (tests/generate.mjs writes tests/golden/pure.json).

use std::path::PathBuf;

use bk_base::{Json, Value, json};
use bk_projects::{
    coordinator::card_text,
    git::{parse_merge_tree, parse_numstat, parse_status},
    identity::project_prompt_options,
    jobs::{
        branch_for, catch_up_prompt, github_repo_of, is_branch_rule_refusal, merge_method_flag, parse_config, parse_merged_prs, parse_pr_view,
        parse_pull_request_checks, pull_request_number_of, pull_request_url_of, title_of, topic_of,
    },
    others::GhRan,
    project_folders::{changed_folders, repository_name},
    projects::migrate_project,
    prs::pull_request_url,
};

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/pure.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// A recorded project as this system has its folders. The answers are recorded on a Mac or on Linux, where `/a` is a
/// folder of its own. On Windows `path.resolve` puts it on the drive it runs on; an answer recorded there has its drive.
fn on_this_system(mut project: Value) -> Value {
    if cfg!(windows) {
        let drive: String = std::env::current_dir().expect("a folder").to_string_lossy().chars().take(2).collect();
        let here = |value: &mut Value| {
            if let Some(folder) = value.as_str().filter(|folder| folder.starts_with('/')) {
                *value = format!("{drive}{}", folder.replace('/', "\\")).into();
            }
        };
        if let Value::Object(fields) = &mut project {
            if let Some(folder) = fields.get_mut("folder") {
                here(folder);
            }
            if let Some(Value::Array(folders)) = fields.get_mut("folders") {
                folders.iter_mut().for_each(here);
            }
        }
    }
    project
}

/// A text argument as `String(value ?? "")` makes it.
fn said(value: &Value) -> String {
    value.as_str().map(str::to_owned).unwrap_or_default()
}

fn pairs(list: &[bk_projects::git::Numstat]) -> Value {
    Value::Array(list.iter().map(|file| json!({ "path": file.path, "added": file.added, "removed": file.removed })).collect())
}

/// What Rust answers for one recorded call: a value, nothing (`undefined`), or an error's message.
fn answer(name: &str, args: &[Value], now: i64) -> Result<Option<Value>, String> {
    let arg = |index: usize| args.get(index).unwrap_or(&Value::Null);
    let some = |value: Value| Ok(Some(value));
    let option = |value: Option<String>| Ok(Some(value.map_or(Value::Null, Value::from)));
    match name {
        "topicOf" => some(topic_of(&said(arg(0))).into()),
        "branchFor" => some(branch_for(&said(arg(0)), args.get(1).and_then(Value::as_str).unwrap_or("botkins/{topic}")).into()),
        "parseConfig" => {
            let config = parse_config(arg(0).as_str());
            let mut out = json!({ "setup": config.setup, "branch": config.branch, "file": config.file, "hash": config.hash });
            if let Some(error) = config.error {
                bk_base::JsonMut::put(&mut out, "error", error);
            }
            some(out)
        }
        "parseMergeTree" => some(parse_merge_tree(arg(0).as_i64().unwrap_or(-1), &said(arg(1))).map_or(Value::Null, |files| json!(files))),
        "parseNumstat" => some(pairs(&parse_numstat(&said(arg(0)), true))),
        "githubRepoOf" => option(github_repo_of(&said(arg(0)))),
        "pullRequestUrlOf" => option(pull_request_url_of(&said(arg(0)))),
        "pullRequestNumberOf" => option(pull_request_number_of(&said(arg(0)))),
        "mergeMethodFlag" => some(merge_method_flag(arg(0)).into()),
        "isBranchRuleRefusal" => some(is_branch_rule_refusal(&said(arg(0))).into()),
        "parseMergedPrs" => some(Value::Array(parse_merged_prs(&said(arg(0))))),
        "parsePrView" => some(parse_pr_view(&said(arg(0))).unwrap_or(Value::Null)),
        "parsePullRequestChecks" => {
            let res = arg(0);
            some(parse_pull_request_checks(&GhRan {
                code: res.at("code").as_i64().unwrap_or(-1),
                stdout: said(res.at("stdout")),
                stderr: said(res.at("stderr")),
            }))
        }
        "titleOf" => some(title_of(&said(arg(0))).into()),
        "catchUpPrompt" => {
            let conflicts: Vec<String> = arg(1).as_array().map(|list| list.iter().map(said).collect()).unwrap_or_default();
            some(catch_up_prompt(arg(0), &conflicts).into())
        }
        "parseStatus" => some(parse_status(&said(arg(0)))),
        "migrateProject" => {
            let mut project = arg(0).clone();
            migrate_project(&mut project, now);
            some(project)
        }
        "repositoryName" => repository_name(arg(0)).map(|name| Some(name.into())).map_err(|error| error.to_string()),
        "changedFolders" => {
            let folders: Vec<Value> = arg(0).as_array().cloned().unwrap_or_default();
            changed_folders(&folders, arg(1), arg(2)).map(|list| Some(Value::Array(list))).map_err(|error| error.to_string())
        }
        "pullRequestUrl" => {
            some(pull_request_url(arg(0)).map_or(Value::Null, |found| json!({ "repository": found.repository, "number": found.number, "url": found.url })))
        }
        "projectPromptOptions" => project_prompt_options(Some(arg(0))).map(Some).map_err(|error| error.to_string()),
        "cardText" => some(card_text(arg(0), &|id| format!("bot:{id}")).into()),
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn the_pure_parts_answer_as_the_javascript_did() {
    let raw = golden();
    let now = raw.at("now").as_i64().expect("now");
    let cases = raw.at("cases").as_array().expect("cases");
    let mut wrong = Vec::new();
    for case in cases {
        let name = case.text("fn").unwrap_or_default();
        let args = case.at("args").as_array().cloned().unwrap_or_default();
        let expected: Result<Option<Value>, String> = match case.text("error") {
            Some(error) => Err(error.to_owned()),
            None => Ok(case.as_object().and_then(|map| map.get("ok")).cloned()),
        };
        let expected = if name == "migrateProject" { expected.map(|project| project.map(on_this_system)) } else { expected };
        let got = answer(name, &args, now);
        if got != expected {
            wrong.push(format!("{name}({}):\n  js:   {expected:?}\n  rust: {got:?}", serde_json::to_string(&args).unwrap_or_default()));
        }
    }
    assert!(wrong.is_empty(), "{} of {} cases differ:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
}
