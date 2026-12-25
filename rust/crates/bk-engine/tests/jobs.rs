//! Commands in the background: each is known for as long as it runs, also when its turn is over and after a restart, and how
//! it ended is what the person is told.

mod common;

use std::{collections::HashSet, path::Path, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{BACKGROUND_JOBS, BoxFuture, Compute};
use common::{Host, Scripted, cut_off, open_with, says, start};
use parking_lot::Mutex;

/// The computer's own ledger of commands: `(chat, call)` of each that runs.
#[derive(Default)]
struct Ledger {
    runs: Mutex<HashSet<(String, String)>>,
    /// Stopping one does nothing.
    stuck: Mutex<bool>,
}

struct Port(Arc<Ledger>);

impl Compute for Port {
    fn runs(&self, chat: &str, tool: &str) -> BoxFuture<bool> {
        let runs = self.0.runs.lock().contains(&(chat.to_owned(), tool.to_owned()));
        Box::pin(async move { runs })
    }
    fn stop_tool(&self, chat: &str, tool: &str) -> BoxFuture<bool> {
        let gone = !*self.0.stuck.lock() && self.0.runs.lock().remove(&(chat.to_owned(), tool.to_owned()));
        Box::pin(async move { gone })
    }
}

/// A host that asks after its commands, as one that is started does.
struct Run {
    host: Host,
    ledger: Arc<Ledger>,
}

impl Run {
    fn on(host: Host) -> Self {
        let ledger = Arc::new(Ledger::default());
        host.ws.put_compute(Arc::new(Port(ledger.clone())));
        for feature in host.ws.every_feature() {
            feature.start(&host.ws);
        }
        Self { host, ledger }
    }

    /// A turn of chat "c" that leaves these commands running and ends.
    async fn leaves(folder: &Path, ids: &'static [&'static str]) -> Self {
        let run = Self::on(start(folder, &["c", "other"], move |_, _| {
            let events = ids.iter().flat_map(|id| {
                let input = json!({"command": format!("npm run {id}"), "description": format!("Start {id}"), "background": true});
                [
                    ("tool.execution_start", json!({"toolCallId": id, "toolName": "shell", "arguments": input})),
                    ("job.left_running", json!({"toolCallId": id})),
                    ("tool.execution_complete", json!({"toolCallId": id, "success": true, "result": {"content": "It is on."}})),
                ]
            });
            says("They are on.").after(events.collect())
        }));
        for id in ids {
            run.engine_says(id, json!({"running": true}));
        }
        run.host.send("c", "Turn them on");
        run.host.quiet().await;
        run
    }

    fn engine_says(&self, id: &str, how: Value) {
        self.host.harness.jobs.lock().insert(id.into(), how);
    }

    /// `(status, detail)` of a command.
    fn job(&self, id: &str) -> (String, Option<String>) {
        let state = self.host.ws.read();
        let jobs: Vec<&Value> = state.runs().iter().flat_map(|run| run.extra.list(BACKGROUND_JOBS)).filter(|job| job.text("id") == Some(id)).collect();
        assert_eq!(jobs.len(), 1, "one record of {id}");
        assert_eq!(jobs[0].text("status") == Some("Running"), !jobs[0].has("finished"), "{}", jobs[0]);
        (jobs[0].text("status").unwrap().to_owned(), jobs[0].text("detail").map(str::to_owned))
    }

    async fn becomes(&self, id: &str, status: &str, detail: Option<&str>) {
        self.host.until(&format!("{id} is {status}"), |_| self.job(id).0 == status).await;
        assert_eq!(self.job(id).1.as_deref(), detail, "{id}");
    }

    async fn stop(&self, chat: &str, id: &str) -> bk_base::Result<()> {
        self.host.engine.stop_helper(&self.host.ws, chat, id).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_runs_on_after_its_reply_and_says_how_it_ended() {
    let folder = tempfile::tempdir().unwrap();
    let run = Run::leaves(folder.path(), &["serve", "test", "build", "killed"]).await;
    {
        let state = run.host.ws.read();
        let turn = &state.runs()[0];
        assert_eq!((turn.status.as_str(), turn.extra.list(BACKGROUND_JOBS).len()), ("Completed", 4));
        let job = &turn.extra.list(BACKGROUND_JOBS)[0];
        assert_eq!((job.text("command"), job.text("session")), (Some("npm run serve"), Some("c")), "{job}");
        // It counts from its call's start, and it isn't part of what the apps get of a turn.
        assert_eq!(job.whole("started"), turn.steps.get(0).and_then(|step| step.started));
        assert!(!run.host.engine.run_shown(&run.host.ws, turn).has(BACKGROUND_JOBS));
    }
    run.engine_says("test", json!({"exit": 1, "at": 5}));
    run.engine_says("build", json!({"exit": 0, "at": 6}));
    run.engine_says("killed", json!({"signal": "SIGKILL"}));
    run.becomes("test", "Failed", Some("Ended with exit code 1.")).await;
    run.becomes("build", "Done", None).await;
    run.becomes("killed", "Failed", Some("Ended by SIGKILL.")).await;
    assert_eq!(run.job("serve"), ("Running".into(), None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_person_stops_a_command_whose_turn_is_over() {
    let folder = tempfile::tempdir().unwrap();
    let run = Run::leaves(folder.path(), &["serve", "test"]).await;
    // One that doesn't end isn't told as stopped.
    run.ledger.runs.lock().insert(("c".into(), "serve".into()));
    *run.ledger.stuck.lock() = true;
    assert_eq!(run.stop("c", "serve").await.unwrap_err().message(), "That command is still running. Try again in a moment.");
    assert_eq!(run.job("serve").0, "Running");
    *run.ledger.stuck.lock() = false;
    assert!(run.stop("other", "serve").await.is_err(), "it is another chat's");
    run.stop("c", "serve").await.unwrap();
    assert_eq!(run.job("serve"), ("Stopped".into(), Some("Stopped by you".into())));
    assert_eq!(run.stop("c", "serve").await.unwrap_err().message(), "That command already finished.");
    assert_eq!(run.job("test").0, "Running", "the other goes on");
}

/// The engine that started them is gone with the host. The computer's ledger still knows the one that goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn after_a_restart_only_what_still_runs_is_told_as_running() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let first = Run::leaves(folder.path(), &["serve", "test"]).await;
    // Older than a moment: the engine has had its time to know them.
    first.host.ws.write().change_runs(|_| true, |run| run.extra.list_mut(BACKGROUND_JOBS).iter_mut().for_each(|job| job["started"] = 1.into()));
    first.host.ws.store().flush().await.unwrap();
    cut_off(&first.host, after.path());

    let host = open_with(after.path(), &Scripted::new(|_, _| says("Hello.")), |_, _| {});
    let ledger = Arc::new(Ledger::default());
    ledger.runs.lock().insert(("c".into(), "serve".into()));
    host.ws.put_compute(Arc::new(Port(ledger.clone())));
    for feature in host.ws.every_feature() {
        feature.start(&host.ws);
    }
    let second = Run { host, ledger };
    second.becomes("test", "Done", Some("It ended while Botkins wasn't watching, so its result isn't known.")).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(second.job("serve"), ("Running".into(), None));
    second.stop("c", "serve").await.unwrap();
    assert_eq!(second.job("serve").0, "Stopped");
    assert!(second.ledger.runs.lock().is_empty());
}

/// Nothing is asked of anybody while no command runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_command_nobody_is_asked() {
    let folder = tempfile::tempdir().unwrap();
    let run = Run::on(start(folder.path(), &["c"], |_, _| says("Hello.")));
    run.host.send("c", "Hello");
    run.host.quiet().await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(run.host.harness.called(bk_proto::session::call::JOBS).is_empty());
}
