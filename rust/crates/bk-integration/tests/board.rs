//! The workspace call boundary shared by local and paired clients. All data is in a fresh folder.
#![cfg(feature = "workspace")]

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Headless, Opening, Registry, Workspace};
use bk_integration::{
    board::{self, Bindings, Installed},
    workflow_tasks::WorkflowTasks,
};
use bk_projects::{
    browse::Folders,
    notes::{Facts, Where, Writer},
    prs::PullRequests,
};
use bk_state::{Bot, Docs};
use bk_teamwork::teamwork::scoped_session_id;
use bk_workflows::collab::TaskBoard;
use std::{path::Path, sync::Arc};
use tokio_util::sync::CancellationToken;

fn open(root: &Path) -> anyhow::Result<(Arc<Workspace>, Installed)> {
    let ws = Workspace::open(Opening {
        dir: root.join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })?;
    let mut registry = Registry::default();
    let installed = board::install(
        &ws,
        &mut registry,
        Bindings {
            others: Default::default(),
            links: Default::default(),
            ports: Default::default(),
            folders: Folders::new(root.to_owned(), "linux", Some(Vec::new())),
            pull_requests: PullRequests::new(None, Some(Vec::new())),
            approve: Arc::new(|_, _, _, _, _| panic!("unexpected workflow approval")),
            router_ready: |_| false,
        },
    );
    ws.set_registry(registry);
    Ok((ws, installed))
}

async fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> bk_base::Result<Value> {
    ws.call(Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_and_board_share_a_single_task_across_restart() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let (project, todo, task) = {
        let (ws, installed) = open(dir.path())?;
        let project = call(&ws, "createProject", vec![json!({"name":"Launch"})]).await?;
        let todo = call(&ws, "addTodo", vec![project.clone(), "Prepare".into()]).await?;
        let task = {
            let state = ws.read();
            let [task] = state.docs(Docs::Tasks) else { panic!("one task for the new project to-do") };
            assert_eq!(task["todoId"], todo);
            assert_eq!(task["projectId"], project);
            task["id"].clone()
        };
        call(&ws, "updateTodo", vec![project.clone(), todo.clone(), json!({"text":"Prepare release","done":true})]).await?;
        assert!(call(&ws, "moveTask", vec![task.clone(), "working".into()]).await.is_err());
        assert_eq!(ws.read().docs(Docs::Tasks)[0]["status"], "done");
        assert_eq!(ws.read().docs(Docs::Tasks)[0]["title"], "Prepare release");
        let facts = Facts::new(&ws.read(), None);
        installed.projects.notes.add(
            &ws,
            &facts,
            &json!({"kind":"decision","text":"Invite the team"}),
            &Writer::owner(),
            &Where { watched: true, ..Default::default() },
            facts.task(&task),
            facts.project(&project),
        )?;
        ws.store().flush().await?;
        (project, todo, task)
    };
    {
        let (ws, installed) = open(dir.path())?;
        assert_eq!(ws.read().docs(Docs::Tasks).len(), 1);
        let notes = call(&ws, "taskNotes", vec![task.clone()]).await?;
        assert_eq!(notes[0]["text"], "Invite the team");
        call(&ws, "moveTask", vec![task.clone(), "later".into()]).await?;
        assert_eq!(ws.read().docs(Docs::Projects)[0]["todos"][0]["done"], false);
        call(&ws, "updateTodo", vec![project.clone(), todo, json!({"done":true})]).await?;
        let target = scoped_session_id("task", task.as_str().unwrap(), "helper");
        let keep = scoped_session_id("task", "unrelated", "helper");
        *ws.write().key_mut("scopedHelpers") = json!({(target.clone()):{},(keep.clone()):{}});
        call(&ws, "deleteTask", vec![task]).await?;
        assert!(ws.read().key("scopedHelpers").get(&target).is_none());
        assert!(ws.read().key("scopedHelpers").get(&keep).is_some());
        assert!(ws.read().docs(Docs::Projects)[0].list("todos").is_empty());
        assert!(installed.tasks.links.jobs.start_chat(&["absent".into()], project.as_str().unwrap()).is_err());
        ws.write().bots_mut().push(Bot { id: "fixture".into(), name: "Helper".into(), ..Default::default() });
        let chat = installed.tasks.links.jobs.start_chat(&["fixture".into()], project.as_str().unwrap())?;
        assert_eq!(ws.read().chat(&chat).unwrap().project_id.as_deref(), project.as_str());
        ws.store().flush().await?;
    }
    let (ws, _) = open(dir.path())?;
    assert!(ws.read().docs(Docs::Tasks).is_empty());
    assert!(ws.read().docs(Docs::Projects)[0].list("todos").is_empty());
    Ok(())
}

/// A workflow's step moves a task as nobody a gate waits on: what refuses the gate's decision is what the step is told.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_workflow_move_that_a_gate_refuses_is_refused() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let (ws, installed) = open(dir.path())?;
    call(&ws, "saveTask", vec![json!({"title":"Report"})]).await?;
    let id = {
        let pipeline = bk_tasks::pipeline_rules::builtin_pipelines()[0].clone();
        let mut state = ws.write();
        let task = &mut state.docs_mut(Docs::Tasks)[0];
        task["pipelineId"] = pipeline["id"].clone();
        task["stageId"] = pipeline["stages"][0]["id"].clone();
        task["status"] = "review".into();
        task["gate"] = json!({"kind":"owner","reason":"work","waitingOn":[{"kind":"person","id":"owner"}]});
        task["id"].as_str().unwrap_or_default().to_owned()
    };
    let board = WorkflowTasks::new(&ws, &installed.tasks, &installed.projects);
    let refused = board.move_to(&ws, &id, "done", "", &Value::Null).await.expect_err("a gate only its own people decide");
    assert_eq!(refused.message(), "Only the owner or someone this gate waits on can decide it.");
    assert_eq!(ws.read().docs(Docs::Tasks)[0]["status"], "review");
    Ok(())
}
