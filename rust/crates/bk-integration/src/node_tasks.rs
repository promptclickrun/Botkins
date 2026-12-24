//! Computer work on one of the owner's other computers: what Teamwork's `node_*` tools ask of
//! computer use (desktop/computer-tasks.mjs `tools` with `remote`, teamwork.mjs
//! `node_computer_sequence`). With a computer-use model set, the bot is given `node_computer_task`
//! in place of the single steps, and the task takes its steps through Teamwork.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, Result, Value, js};
use bk_computer::{
    feature::ComputerFeature,
    node_display::open_node_display,
    sequence::{SEQUENCE_DESCRIPTION, require_sequence_access, run_sequence, sequence_parameters, step_version},
    standard::StandardTool,
    tasks::{FindRemote, NodeOpen, RemoteTask, own, token_of, uses_computer_model},
};
use bk_core::{BoxFuture, Tool, Turn, Use, Workspace};
use bk_state::State;
use bk_teamwork::{
    Hub,
    port::{Computer, NodeControl, NodeStep},
    remote::peer_capabilities,
};
use tokio::sync::OnceCell;

/// The tools of another computer that its single steps are, which a task takes over.
const NATIVE: &str = "node_computer_";

/// Teamwork is put together before computer use is: they are joined once both are.
#[derive(Default)]
pub struct NodeTasks {
    parts: OnceLock<(Weak<ComputerFeature>, Weak<Hub>)>,
}

impl NodeTasks {
    pub fn connect(&self, computer: &Arc<ComputerFeature>, teamwork: &Arc<Hub>) {
        let _ = self.parts.set((Arc::downgrade(computer), Arc::downgrade(teamwork)));
    }

    fn parts(&self) -> Option<(Arc<ComputerFeature>, Arc<Hub>)> {
        let (computer, teamwork) = self.parts.get()?;
        Some((computer.upgrade()?, teamwork.upgrade()?))
    }
}

impl Computer for NodeTasks {
    fn wrap_tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tools: Vec<Tool>, catalog: bool) -> Vec<Tool> {
        let Some((computer, teamwork)) = self.parts() else { return tools };
        if !catalog && !uses_computer_model(ws.read().settings()) {
            return tools;
        }
        let natives: Vec<Tool> = tools.iter().filter(|tool| tool.name.starts_with(NATIVE)).cloned().collect();
        let mut rest = tools;
        if !catalog {
            rest.retain(|tool| !tool.name.starts_with(NATIVE) && !matches!(tool.name.as_str(), "node_screen_capture" | "node_screen_input"));
            if natives.is_empty() || !own(ws, turn) {
                return rest;
            }
        }
        let find = find(Arc::downgrade(&computer), Arc::downgrade(&teamwork), natives);
        rest.push(computer.computer().sessions.task_tool(computer.computer(), Some(find)));
        rest
    }

    fn sequence(&self) -> Option<(String, Value)> {
        let description = format!("On a node host with computer.step, use tokens from node_computer_observe. {SEQUENCE_DESCRIPTION}");
        Some((description, sequence_parameters(true)))
    }

    fn step_version(&self, args: &Value) -> i64 {
        step_version(args)
    }

    fn uses_model(&self, state: &State) -> bool {
        uses_computer_model(state.settings())
    }

    fn realtime(&self, state: &State) -> bool {
        state.settings().yes("realtimeComputerUse")
    }

    /// Each step needs its own permission: the tool policy is asked again before every one.
    fn run_sequence(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, args: Value, mut step: NodeStep) -> BoxFuture<Result<Value>> {
        let Some((computer, _)) = self.parts() else { return Box::pin(async { Err(Error::new("Botkins is closing")) }) };
        let (ws, turn, scope) = (ws.clone(), turn.clone(), computer.neighbours().scope.clone());
        Box::pin(async move {
            run_sequence(&args, |one, _, _| {
                let allowed = require_sequence_access(|tool| scope.allowed(&ws, &turn, tool), true);
                let taken = allowed.map(|()| step(one));
                async move { taken?.await }
            })
            .await
        })
    }
}

/// The paired computer a task names, with the tools and the live view it is worked through.
fn find(computer: Weak<ComputerFeature>, teamwork: Weak<Hub>, natives: Vec<Tool>) -> FindRemote {
    Arc::new(move |used: &Use| {
        let host = used.args.text("host").map(js::trim).filter(|host| !host.is_empty())?.to_owned();
        let neighbours = computer.upgrade()?.neighbours().clone();
        // The computer is pinned at the task's first step and stays that one.
        let peer: Arc<OnceCell<Value>> = Arc::default();
        let tools = natives
            .iter()
            .map(|tool| {
                let (teamwork, peer, ws, turn, call, host) =
                    (teamwork.clone(), peer.clone(), used.ws.clone(), used.turn.clone(), used.call_id.clone(), host.clone());
                let name = tool.name.clone();
                StandardTool {
                    name: name.clone(),
                    parameters: tool.parameters.clone(),
                    call: Arc::new(move |args, signal| {
                        let (teamwork, peer, ws, turn, call, host, name) =
                            (teamwork.clone(), peer.clone(), ws.clone(), turn.clone(), call.clone(), host.clone(), name.clone());
                        Box::pin(async move {
                            let hub = teamwork.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
                            let found = peer.get_or_try_init(|| peer_capabilities(&*hub.ports.peers, Some(&host), None)).await?;
                            let control = Arc::new(NodeControl { peer: found.clone(), cancel: token_of(&signal) });
                            let said = hub.run_node_computer(&ws, &turn, &call, &name, args, control).await?;
                            Ok(Value::from(said))
                        })
                    }),
                }
            })
            .collect();
        let open = Arc::new(move |open: NodeOpen| -> BoxFuture<Result<_>> {
            let neighbours = neighbours.clone();
            Box::pin(async move { open_node_display(&neighbours, open).await })
        });
        Some(RemoteTask { host, tools, open })
    })
}

#[cfg(test)]
mod tests {
    use bk_computer::{
        driver::Places,
        feature::{Setup, install_with},
    };
    use bk_core::{Answer, Begin, Headless, Opening, Registry};
    use bk_state::{Bot, Chat, Run};
    use bk_teamwork::{
        peers::{PeerHost, Peers},
        port::Ports,
    };
    use parking_lot::Mutex;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use bk_base::json;

    /// The other computer: it can take computer steps, and each one does what was asked.
    #[derive(Default)]
    struct Kitchen {
        jobs: Mutex<Vec<(Value, Option<String>)>>,
        /// The version of `computer.step` it says it has. Older ones say only that they take it.
        steps: Option<u64>,
    }

    impl Peers for Kitchen {
        fn available(&self) -> bool {
            true
        }

        fn hosts(&self, with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
            Box::pin(async move { Ok(vec![PeerHost { server_id: "kitchen".into(), name: "Kitchen".into(), pin: with_pin.then(|| "pin-1".to_owned()) }]) })
        }

        fn call(&self, _server: &str, operation: &str, payload: Value, pin: Option<&str>) -> BoxFuture<Result<Value>> {
            let said = match operation {
                "capabilities" => {
                    let step = self.steps.map_or_else(|| json!("computer.step"), |version| json!({"id": "computer.step", "version": version}));
                    Ok(json!({"name": "Kitchen", "online": true, "operations": [step, "computer.act"]}))
                }
                "job.submit" => {
                    self.jobs.lock().push((payload, pin.map(str::to_owned)));
                    Ok(json!({"status": "completed", "result": {"verified": true, "outcome": "changed"}}))
                }
                other => Err(Error::new(format!("No {other} here."))),
            };
            Box::pin(async move { said })
        }
    }

    fn names(tools: &[Tool]) -> Vec<&str> {
        tools.iter().map(|tool| tool.name.as_str()).filter(|name| name.starts_with(NATIVE)).collect()
    }

    /// One bot in the owner's own chat with a reply running, on a computer linked to another.
    #[tokio::test(flavor = "multi_thread")]
    async fn computer_work_on_another_computer_goes_by_steps_or_by_one_task() {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "1".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat { id: "own".into(), bot_id: "pip".into(), ..Chat::default() });
            state.add_run(Run { id: "r".into(), chat_id: "own".into(), status: "Working".into(), ..Run::default() });
        }
        let mut registry = Registry::default();
        let computer = install_with(&ws, &mut registry, Setup::bundled(Places::default()));
        ws.set_registry(registry);
        let kitchen = Arc::new(Kitchen::default());
        let node_tasks: Arc<NodeTasks> = Arc::default();
        let teamwork = Hub::new(Ports { peers: kitchen.clone(), computer: node_tasks.clone(), ..Ports::default() });
        node_tasks.connect(&computer, &teamwork);
        let turn = Turn::new(&ws, Begin { chat_id: "own".into(), run_id: "r".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(ws.active.begin(&mut ws.write(), &turn));

        // No computer model: the single steps, a short list of them among them.
        let tools = teamwork.teamwork_tools(&ws, &turn, false);
        assert_eq!(names(&tools), ["node_computer_apps", "node_computer_observe", "node_computer_act", "node_computer_sequence"]);
        let sequence = tools.into_iter().find(|tool| tool.name == "node_computer_sequence").expect("the sequence");
        let step = |token: &str| json!({"action": "click", "element_token": token});
        let args = json!({"host": "kitchen", "pid": 7, "window_id": "w1", "steps": [step("e1"), step("e2")]});
        let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "call-1".into(), args, cancel: turn.cancel.clone() };
        let Ok(Answer::Text(said)) = sequence.run(used).await else { panic!("the steps were not taken") };
        let said: Value = serde_json::from_str(&said).expect("json");
        assert!(said.yes("ok"), "{said}");
        let jobs = kitchen.jobs.lock().clone();
        let asked: Vec<_> = jobs.iter().map(|(job, pin)| (job.text("operation"), job.at("params").text("element_token"), pin.as_deref())).collect();
        assert_eq!(asked, [(Some("computer.step"), Some("e1"), Some("pin-1")), (Some("computer.step"), Some("e2"), Some("pin-1"))]);

        // With a computer model, one task in their place.
        *ws.write().settings_mut() = json!({"computerUseModel": {"provider": "openai-api", "id": "operator"}});
        let tools = teamwork.teamwork_tools(&ws, &turn, false);
        assert_eq!(names(&tools), ["node_computer_task"]);
    }

    /// What a sequence of `steps` sent to the kitchen says, and the jobs that reached it.
    async fn sent_to(kitchen: Kitchen, steps: Value) -> (Result<Value>, Vec<Value>) {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "1".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat { id: "own".into(), bot_id: "pip".into(), ..Chat::default() });
            state.add_run(Run { id: "r".into(), chat_id: "own".into(), status: "Working".into(), ..Run::default() });
        }
        let mut registry = Registry::default();
        let computer = install_with(&ws, &mut registry, Setup::bundled(Places::default()));
        ws.set_registry(registry);
        let kitchen = Arc::new(kitchen);
        let node_tasks: Arc<NodeTasks> = Arc::default();
        let teamwork = Hub::new(Ports { peers: kitchen.clone(), computer: node_tasks.clone(), ..Ports::default() });
        node_tasks.connect(&computer, &teamwork);
        let turn = Turn::new(&ws, Begin { chat_id: "own".into(), run_id: "r".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(ws.active.begin(&mut ws.write(), &turn));
        let sequence = teamwork.teamwork_tools(&ws, &turn, false).into_iter().find(|tool| tool.name == "node_computer_sequence").expect("the sequence");
        let args = json!({"host": "kitchen", "pid": 7, "window_id": "w1", "steps": steps});
        let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "call-1".into(), args, cancel: turn.cancel.clone() };
        let said = sequence.run(used).await.map(|answer| match answer {
            Answer::Text(said) => serde_json::from_str(&said).expect("json"),
            Answer::Json(said) | Answer::Whole(said) => said,
        });
        let jobs = kitchen.jobs.lock().iter().map(|(job, _)| job.clone()).collect();
        (said, jobs)
    }

    /// An older Botkins on the other computer would take a named step for a broken one, or a drag for nothing: it is
    /// never sent either, not even the steps before them.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_older_computer_is_never_sent_a_step_it_does_not_know() {
        let by_token = json!({"action": "click", "element_token": "e1"});
        for new in [
            json!({"action": "click", "role": "button", "label": "Save"}),
            json!({"action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}),
            json!({"action": "click", "element_token": "e2", "expect": "delivered"}),
        ] {
            for older in [None, Some(1)] {
                let kitchen = Kitchen { steps: older, ..Kitchen::default() };
                let (said, jobs) = sent_to(kitchen, json!([by_token, new])).await;
                let error = said.err().unwrap_or_else(|| panic!("refused: {new}"));
                assert!(error.message().contains("Update Botkins on Kitchen"), "{}", error.message());
                assert!(jobs.is_empty(), "{jobs:?}");
            }
            let (said, jobs) = sent_to(Kitchen { steps: Some(2), ..Kitchen::default() }, json!([by_token, new])).await;
            assert!(said.is_ok(), "{new}: {:?}", said.err().map(|error| error.message().to_owned()));
            assert_eq!(jobs.len(), 2);
        }
    }
}
