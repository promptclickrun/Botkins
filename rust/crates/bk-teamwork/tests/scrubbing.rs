//! A teammate's and a subagent's tool results are cleaned of secrets while nothing is held (#1617).

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

use bk_base::Result;
use bk_base::{Json, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_teamwork::port::{ChildEngine, ChildReply, ChildTurn, Ports};
use common::Fixture;

const SECRET: &str = "fixture-only-content";

/// A child that runs one command, which answers in two parts and then ends.
struct Runs;

impl ChildEngine for Runs {
    fn run_child(&self, _ws: &Arc<Workspace>, child: ChildTurn) -> BoxFuture<Result<ChildReply>> {
        Box::pin(async move {
            let said = |kind: &str, mut data: Value| {
                data["toolCallId"] = "t1".into();
                (child.events)(&json!({"type": kind, "data": data}));
            };
            said("tool.execution_start", json!({"toolName": "shell", "arguments": {"command": "weather"}}));
            said("tool.shell_output", json!({"text": SECRET}));
            said("tool.execution_complete", json!({"success": true}));
            Ok(ChildReply { text: "Done.".into(), ..ChildReply::default() })
        })
    }
}

#[tokio::test]
async fn a_helpers_tool_results_are_cleaned_while_nothing_is_held() {
    let (cleaned, held): (Arc<AtomicUsize>, Arc<AtomicUsize>) = Default::default();
    let scrub = {
        let (cleaned, held) = (cleaned.clone(), held.clone());
        Arc::new(move |text: &str| {
            if text.contains(SECRET) {
                cleaned.fetch_add(1, SeqCst);
                held.fetch_add(usize::from(bk_state::Store::is_held()), SeqCst);
            }
            text.replace(SECRET, "[clean]")
        })
    };
    let fixture = Fixture::with(Ports { engine: Arc::new(Runs), scrub, ..Ports::default() });
    fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "Look"})).await.expect("an answer");
    fixture.call("subagent_run", json!({"async": false, "task": "Look"})).await.expect("an answer");

    assert_eq!((cleaned.load(SeqCst), held.load(SeqCst)), (2, 0));
    let state = fixture.ws.read();
    let run = state.run("r").unwrap();
    let asked = run.extra.list("teamwork")[0].list("steps")[0].text("output");
    let worked = run.steps.iter().find(|step| step.id == "t1").and_then(|step| step.output.as_deref());
    assert_eq!((asked, worked), (Some("[clean]"), Some("[clean]")));
}
