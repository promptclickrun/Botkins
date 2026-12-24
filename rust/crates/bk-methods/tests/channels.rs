//! A channel's calls are cut to their shape as `channelWorkArgs` of link/methods.mjs cuts them
//! (`bk-projects/tests/channels.mjs` writes the vectors).

use bk_base::{Json, Value};

#[test]
fn every_call_is_cut_as_the_javascript_cuts_it() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("golden/channel-args.json")).expect("golden vectors");
    let mut wrong = Vec::new();
    for case in &cases {
        let method = case.text("method").expect("a method");
        let answer = bk_methods::projects::channel_work_args(method, case.list("args"));
        let same = match (&answer, case.text("error")) {
            (Ok(Some(args)), None) => case.at("ok").as_array() == Some(args),
            (Ok(None), None) => case.at("ok").is_null(),
            (Err(error), Some(said)) => error.message() == said,
            _ => false,
        };
        if !same {
            wrong.push(format!("{case}\n  Rust: {answer:?}"));
        }
    }
    assert!(wrong.is_empty(), "{} of {} differ:\n{}", wrong.len(), cases.len(), wrong.iter().take(20).cloned().collect::<Vec<_>>().join("\n"));
}
