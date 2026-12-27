//! A teammate's and a subagent's tool results are cleaned of secrets while nothing is held (#1617), and none of them is
//! kept once the people of the chat changed.

mod common;

use std::sync::{
    Arc, OnceLock, Weak,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{BoxFuture, Turn, Workspace};
use bk_teamwork::port::{ChildEngine, ChildReply, ChildTurn, Ports};
use common::Fixture;

const SECRET: &str = "fixture-only-content";
const REPLY: &str = "fixture-reply";

/// A child that runs a command, which ends with a secret, starts another, and replies.
struct Runs;

impl ChildEngine for Runs {
    fn run_child(&self, _ws: &Arc<Workspace>, child: ChildTurn) -> BoxFuture<Result<ChildReply>> {
        Box::pin(async move {
            let said = |kind: &str, id: &str, mut data: Value| {
                data["toolCallId"] = id.into();
                (child.events)(&json!({"type": kind, "data": data}));
            };
            said("tool.execution_start", "t1", json!({"toolName": "shell", "arguments": {"command": "weather"}}));
            said("tool.execution_complete", "t1", json!({"success": true, "result": {"content": SECRET}}));
            said("tool.execution_start", "t2", json!({"toolName": "shell", "arguments": {"command": "date"}}));
            Ok(ChildReply { text: REPLY.into(), ..ChildReply::default() })
        })
    }
}

/// Both ways a bot has a helper.
fn helpers() -> [(&'static str, Value); 2] {
    [("ask_teammate", json!({"teammate": "Scout", "message": "Look"})), ("subagent_run", json!({"async": false, "task": "Look"}))]
}

fn fixture(scrub: impl Fn(&str) + Send + Sync + 'static) -> Fixture {
    let scrub = Arc::new(move |text: &str| {
        scrub(text);
        text.replace(SECRET, "[clean]")
    });
    Fixture::with(Ports { engine: Arc::new(Runs), scrub, ..Ports::default() })
}

/// The steps of the helper, wherever its kind keeps them: `(id, output)`.
fn steps(fixture: &Fixture, tool: &str) -> Vec<(String, Option<String>)> {
    let state = fixture.ws.read();
    let run = state.run("r").unwrap();
    if tool == "subagent_run" {
        return run.steps.iter().filter(|step| step.id.starts_with('t')).map(|step| (step.id.clone(), step.output.clone())).collect();
    }
    let steps = run.extra.list("teamwork")[0].list("steps");
    steps.iter().map(|step| (step.text("id").unwrap().to_owned(), step.text("output").map(str::to_owned))).collect()
}

/// Everything about the run and its chat that is on disk.
async fn saved(fixture: &Fixture) -> String {
    let store = fixture.ws.store();
    store.flush().await.unwrap();
    let rows = |sql| format!("{:?}", store.query(sql, &[]).unwrap());
    rows("SELECT data FROM runs") + &rows("SELECT output, data FROM run_steps") + &rows("SELECT data FROM chats")
}

#[tokio::test]
async fn a_helpers_tool_results_are_cleaned_while_nothing_is_held() {
    for (tool, args) in helpers() {
        let (cleaned, held): (Arc<AtomicUsize>, Arc<AtomicUsize>) = Default::default();
        let fixture = {
            let (cleaned, held) = (cleaned.clone(), held.clone());
            fixture(move |text| {
                if text.contains(SECRET) {
                    cleaned.fetch_add(1, SeqCst);
                    held.fetch_add(usize::from(bk_state::Store::is_held()), SeqCst);
                }
            })
        };
        fixture.call(tool, args).await.expect("an answer");

        assert_eq!((cleaned.load(SeqCst), held.load(SeqCst)), (1, 0), "{tool}");
        assert_eq!(steps(&fixture, tool), [("t1".into(), Some("[clean]".into())), ("t2".into(), None)], "{tool}");
        assert!(!saved(&fixture).await.contains(SECRET), "{tool}");
    }
}

/// What the parent turn is told while a helper's words are cleaned: at which of them, and whether the people of its chat
/// changed or it was only stopped.
#[tokio::test]
async fn nothing_of_a_helper_lands_once_the_chats_people_changed() {
    for (tool, args) in helpers() {
        for (at, discard) in [(SECRET, true), (SECRET, false), (REPLY, true)] {
            let parent: Arc<OnceLock<Weak<Turn>>> = Arc::default();
            let fixture = {
                let parent = parent.clone();
                fixture(move |text| {
                    if text.contains(at) {
                        let parent = parent.get().and_then(Weak::upgrade).unwrap();
                        let mut state = parent.state();
                        if discard {
                            state.more.put("discardPrivateOutput", true);
                        } else {
                            state.stopped = true;
                        }
                    }
                })
            };
            parent.set(Arc::downgrade(&fixture.turn)).unwrap();
            let _ = fixture.call(tool, args.clone()).await;

            let case = format!("{tool}, at {at}, discard {discard}");
            let steps = steps(&fixture, tool);
            let saved = saved(&fixture).await;
            if at == SECRET && discard {
                assert_eq!(steps, [("t1".into(), None)], "{case}");
                assert!(!saved.contains("[clean]") && !saved.contains(SECRET), "{case}: {saved}");
            } else {
                assert_eq!(steps[0], ("t1".into(), Some("[clean]".into())), "{case}");
                assert!(saved.contains("[clean]"), "{case}");
            }
            if discard {
                assert!(!saved.contains(REPLY), "{case}: {saved}");
            }
        }
    }
}
