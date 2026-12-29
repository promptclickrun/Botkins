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
    with_projects(root, Default::default())
}

fn with_projects(root: &Path, others: bk_projects::others::Others) -> anyhow::Result<(Arc<Workspace>, Installed)> {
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
            others,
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

/// Cross the real board, project coordinator, worktree and launch boundaries.
/// Only the slow setup command and inference are replaced.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stage_uses_the_latest_instructions_after_approved_worktree_setup() -> anyhow::Result<()> {
    use bk_core::{BoxFuture, Engine, Sent};
    use bk_projects::others::{Others, SetupRan, Supervisor};
    use std::{process::Command, sync::Mutex, time::Duration};
    use tokio::sync::Notify;

    #[derive(Default)]
    struct Controlled {
        entered: Notify,
        release: Arc<Notify>,
        commands: Mutex<Vec<String>>,
        prompts: Mutex<Vec<String>>,
    }

    impl Supervisor for Controlled {
        fn run(&self, command: &str, _: &Path, _: &[(String, String)], _: &bk_base::Map) -> Option<BoxFuture<bk_base::Result<SetupRan>>> {
            self.commands.lock().unwrap().push(command.to_owned());
            let hold = command == "first";
            if hold {
                self.entered.notify_one()
            }
            let release = self.release.clone();
            Some(Box::pin(async move {
                if hold {
                    release.notified().await
                }
                Ok(SetupRan::default())
            }))
        }
    }

    impl Engine for Controlled {
        fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: bk_base::Map) -> bk_base::Result<Sent> {
            assert_eq!(options.text("pipelineStageId"), Some("build"));
            let state = ws.read();
            let task = state.doc(Docs::Tasks, options.text("taskId").unwrap()).unwrap();
            assert_eq!(task.text("threadChatId"), Some(chat));
            assert_eq!(task.text("status"), Some("working"));
            self.prompts.lock().unwrap().push(text.to_owned());
            Ok(Sent::default())
        }
    }

    for stop in [false, true] {
        let dir = tempfile::tempdir()?;
        let checkout = dir.path().join("project");
        std::fs::create_dir_all(checkout.join(".botkins"))?;
        std::fs::write(checkout.join(".botkins/worktrees.json"), r#"{"setup":["first","second"]}"#)?;
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["add", "-A"],
            &["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "test"],
        ] {
            assert!(Command::new("git").current_dir(&checkout).args(args).status()?.success())
        }
        let controlled = Arc::new(Controlled::default());
        let (ws, installed) = with_projects(dir.path(), Others { supervisor: controlled.clone(), ..Default::default() })?;
        ws.put_engine(controlled.clone());
        ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Default::default() });
        let project = call(&ws, "createProject", vec![json!({"name":"Demo","folder":checkout.to_string_lossy()})]).await?;
        let setup = call(&ws, "projectJobSetup", vec![project.clone()]).await?;
        call(&ws, "approveJobSetup", vec![project.clone(), Value::Null, setup["hash"].clone()]).await?;
        call(&ws, "saveTask", vec![json!({"title":"Draft a release","botId":"pip","pipelineId":bk_tasks::pipeline_rules::SOFTWARE_PIPELINE_ID})]).await?;
        let id = {
            let mut state = ws.write();
            let task = &mut state.docs_mut(Docs::Tasks)[0];
            task["stageId"] = "build".into();
            task["status"] = "ready".into();
            task["projectId"] = project;
            task["id"].as_str().unwrap().to_owned()
        };
        call(&ws, "startTask", vec![id.clone().into()]).await?;
        tokio::time::timeout(Duration::from_secs(5), controlled.entered.notified()).await?;
        for _ in 0..3 {
            installed.tasks.tick();
        }
        assert!(controlled.prompts.lock().unwrap().is_empty());
        if stop {
            ws.write().docs_mut(Docs::Tasks)[0]["stoppedAt"] = bk_base::now_ms().into();
        } else {
            installed.tasks.interject(&id, &"Draft only, please".into(), &"person".into(), &"correction".into()).await?;
        }
        controlled.release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), async {
            while installed.tasks.is_starting(&id) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;
        assert_eq!(controlled.commands.lock().unwrap().len(), if stop { 1 } else { 2 });
        let prompts = controlled.prompts.lock().unwrap();
        assert_eq!(prompts.len(), usize::from(!stop));
        if !stop {
            assert_eq!(prompts[0].matches("Draft only, please").count(), 1);
        }
    }
    Ok(())
}
