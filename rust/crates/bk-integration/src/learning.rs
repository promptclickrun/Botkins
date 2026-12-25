//! What learning asks of upkeep, answered by the runner of `bk-upkeep` (`ws.upkeep` as `hill-climber.mjs` uses it).
//!
//! The runner is built from the features that stand on learning (its policy and its hill climber), and
//! learning is given this before the runner exists. So the runner is joined afterwards with
//! [`LearningUpkeep::connect`], and only a `Weak` of it is kept. Until then, and after the runner is
//! gone, nothing is locked, nothing is promoted and nothing is shown.
//!
//! This holds no store, ledger or lock of its own: the locks are the runner's (shared with its passes), a
//! change is staged and promoted by its staging, and an undo is found in its ledger.

use std::{
    any::Any,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_learning::links::{ChangeSet, PromoteOptions, Promoted, Upkeep as Asked};
use bk_upkeep::{
    runner::Upkeep,
    staging::{
        ledger::read_ledger,
        promote::{Outcome, Promote},
        validate::AddedLines,
    },
};

/// How many runs of the ledger the learning view shows (`view(botId, { limit: 25 })`).
const VIEW_RUNS: usize = 25;
const UNAVAILABLE: &str = "Upkeep isn't available on this host yet.";

/// Learning's `Upkeep`, over the runner of upkeep.
pub struct LearningUpkeep {
    upkeep: OnceLock<Weak<Upkeep>>,
}

impl LearningUpkeep {
    /// Joined to nothing: [`LearningUpkeep::connect`] gives it the runner once that is built.
    #[allow(clippy::new_ret_no_self)]
    pub fn new() -> Arc<Self> {
        Arc::new(Self { upkeep: OnceLock::new() })
    }

    /// Joins the runner. Only a `Weak` is kept, because the runner holds learning's links. The first one stays.
    pub fn connect(&self, upkeep: &Arc<Upkeep>) {
        if self.upkeep.set(Arc::downgrade(upkeep)).is_err() {
            tracing::error!("learning's upkeep was joined to a runner already");
        }
    }

    fn runner(&self) -> Option<Arc<Upkeep>> {
        self.upkeep.get().and_then(Weak::upgrade)
    }
}

/// The change set as the runner stages it: `hill-climber.mjs` makes it a bot-scoped `replace` of each file.
fn change_set_value(set: &ChangeSet) -> Value {
    let targets: Vec<Value> = set
        .targets
        .iter()
        .map(|target| {
            let mut out = json!({"path": target.path.as_str(), "op": "replace", "content": target.content.as_str()});
            if let Some(summary) = &target.summary {
                out.put("summary", summary.as_str());
            }
            if let Some((created, hash)) = &target.base {
                out.put("created", *created);
                out.put("baseHash", hash.as_deref().map_or(Value::Null, Value::from));
            }
            out
        })
        .collect();
    json!({
        "passId": set.pass_id.as_str(),
        "scopes": ["bot"],
        "botId": set.bot_id.as_str(),
        "runId": set.run_id.as_str(),
        "model": set.model.as_deref().map_or(Value::Null, Value::from),
        "cost": set.cost,
        "summary": set.summary.as_str(),
        "targets": targets,
    })
}

fn promoted(outcome: Outcome) -> Promoted {
    Promoted { ok: outcome.ok, status: outcome.status, promote_id: outcome.promote_id, reason: outcome.reason }
}

/// Runs this off the caller's thread, which may hold the state.
fn detached(work: impl FnOnce() + Send + 'static) {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn_blocking(work);
        }
        Err(_) => {
            std::thread::spawn(work);
        }
    }
}

impl Asked for LearningUpkeep {
    /// The runner's lock, so a retro and a pass of the same bot never run together.
    fn lock(&self, scopes: Vec<String>) -> BoxFuture<Box<dyn Any + Send>> {
        let runner = self.runner();
        Box::pin(async move {
            let Some(runner) = runner else {
                tracing::warn!("learning took an upkeep lock before upkeep was joined");
                return Box::new(()) as Box<dyn Any + Send>;
            };
            Box::new(runner.lock(&scopes).await) as Box<dyn Any + Send>
        })
    }

    fn stage_and_promote(&self, _ws: &Arc<Workspace>, set: ChangeSet, options: PromoteOptions) -> BoxFuture<Result<Promoted>> {
        let runner = self.runner();
        Box::pin(async move {
            let Some(runner) = runner else { return Err(Error::new(UNAVAILABLE)) };
            let value = change_set_value(&set);
            let PromoteOptions { lock_already_held, reject_on_stale_target, now, added_lines_by_bot } = options;
            let has_lines = added_lines_by_bot.is_some();
            let lines = move |bot: &str, file: Option<(&str, &str)>| -> Vec<String> {
                added_lines_by_bot.as_ref().map_or_else(Vec::new, |lines| lines(bot, file.map(|(file, _)| file), file.map_or("", |(_, before)| before)))
            };
            let promote = Promote {
                now: (now > 0).then_some(now),
                added_lines: has_lines.then_some(&lines as &AddedLines),
                reject_on_stale: reject_on_stale_target,
                fault: None,
            };
            let outcome = runner.stage_and_promote(&value, &promote, lock_already_held).await?;
            Ok(promoted(outcome))
        })
    }

    /// Reads the ledger of the bot, which needs neither the runner nor the state.
    fn last_undone(&self, ws: &Workspace, bot: &str, path: &str) -> Option<String> {
        let rows = read_ledger(ws.dir(), bot, 0, true).ok()?;
        rows.iter()
            .find(|row| {
                row.text("status") == Some("undone")
                    && row.text("passId") == Some("hill-climber")
                    && row.list("targets").iter().any(|target| target.text("path") == Some(path))
            })
            .and_then(|row| row.text("promoteId").map(str::to_owned))
    }

    /// Asks the runner for the state itself, so the caller must not hold it.
    fn view(&self, _ws: &Workspace, bot: &str) -> Option<Value> {
        self.runner()?.view(Some(bot), VIEW_RUNS).ok()
    }

    /// Called by the policy with the state held, and the runner tells the apps when it stops what runs.
    fn cancel_reviews(&self) {
        if let Some(runner) = self.runner() {
            detached(move || runner.cancel_reviews());
        }
    }
}

/// What upkeep's change of a learned skill reaches outside upkeep (`announceHill` of `upkeep-staging.mjs`): the bot's
/// folder of learned skills is written again and the menus that list skills are made anew. The sessions are let go by
/// upkeep's own neighbours. `bk_upkeep::adapters::Parts::learned` runs it off the thread that holds the state.
pub fn learned_skills_changed(skills: &Arc<bk_skills::SkillKeeper>, engine: &Arc<bk_engine::TurnEngine>) -> Arc<dyn Fn(&str) + Send + Sync> {
    let (skills, engine) = (Arc::downgrade(skills), Arc::downgrade(engine));
    Arc::new(move |bot| {
        if let Some(skills) = skills.upgrade()
            && let Err(failed) = skills.install_learned_skills(bot)
        {
            tracing::warn!("The learned skills of {bot} were not written: {failed}");
        }
        if let Some(engine) = engine.upgrade() {
            engine.clear_menus();
        }
    })
}

#[cfg(test)]
mod tests {
    use std::{fs, time::Duration};

    use bk_core::{Headless, Opening};
    use bk_memory::memory::MEMORY_MAX;
    use bk_state::Bot;
    use bk_upkeep::{
        links::{Links, Policy},
        passes::{Cadence, Ctx, Fut, Pass},
        runner::{Options, RunOptions},
    };
    use sha2::{Digest, Sha256};
    use tokio::sync::Notify;
    use tokio_util::sync::CancellationToken;

    use super::*;

    const BOT: &str = "bot_abcd1234";
    const NOW: i64 = 1_800_000_000_000;

    struct World {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        upkeep: Arc<Upkeep>,
        learning: Arc<LearningUpkeep>,
    }

    fn world(links: Links) -> World {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.write().bots_mut().push(Bot { id: BOT.into(), name: "Ada".into(), ..Bot::default() });
        let options = Options { battery: Some(Arc::new(|| false)), timer: false, ..Options::default() };
        let upkeep = Upkeep::new(&ws, links, options);
        let learning = LearningUpkeep::new();
        learning.connect(&upkeep);
        World { _dir: dir, ws, upkeep, learning }
    }

    fn memory_path() -> String {
        format!("memory/{BOT}/MEMORY.md")
    }

    fn change(content: &str, base: Option<(bool, Option<String>)>) -> ChangeSet {
        ChangeSet {
            pass_id: "hill-climber".into(),
            bot_id: BOT.into(),
            run_id: format!("hill-climber-{}", content.len()),
            model: Some("m".into()),
            cost: 0.01,
            summary: "Hill Climber quick retro (1 file)".into(),
            targets: vec![bk_learning::links::Target { path: memory_path(), content: content.into(), summary: Some("A line".into()), base }],
        }
    }

    fn options(held: bool) -> PromoteOptions {
        PromoteOptions { lock_already_held: held, reject_on_stale_target: true, now: NOW, added_lines_by_bot: None }
    }

    fn live(w: &World) -> String {
        fs::read_to_string(w.ws.dir().join(memory_path())).unwrap_or_default()
    }

    fn sha256(text: &str) -> String {
        Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
    }

    struct Closed;
    impl Policy for Closed {
        fn enabled(&self) -> bool {
            true
        }
        fn allows(&self, _state: &bk_state::State, _bot: &str) -> bool {
            false
        }
    }

    /// A pass that runs until it is stopped.
    struct Waits(Arc<Notify>);
    impl Pass for Waits {
        fn id(&self) -> &str {
            "waits"
        }
        fn scopes(&self) -> &[&'static str] {
            &["bot"]
        }
        fn cadence(&self) -> Cadence {
            Cadence::Other("test")
        }
        fn uses_model(&self) -> bool {
            false
        }
        fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
            Box::pin(async move {
                self.0.notify_one();
                ctx.cancel.cancelled().await;
                Ok(None)
            })
        }
    }

    #[tokio::test]
    async fn a_change_is_promoted_shown_and_found_when_undone() {
        let w = world(Links::default());
        let path = memory_path();
        assert_eq!(w.learning.last_undone(&w.ws, BOT, &path), None);

        let done = w.learning.stage_and_promote(&w.ws, change("- Tea\n", Some((true, None))), options(false)).await.expect("promoted");
        assert!(done.ok, "{done:?}");
        assert_eq!(done.status, "promoted");
        let promote_id = done.promote_id.clone().expect("a promote id");
        assert_eq!(live(&w), "- Tea\n");

        let view = w.learning.view(&w.ws, BOT).expect("a view");
        assert_eq!(view.at("running"), &Value::Bool(false));
        assert_eq!(view.at("onBattery"), &Value::Bool(false));
        let runs = view.list("runs");
        assert_eq!(runs.len(), 1, "{view}");
        assert_eq!(runs[0].text("passId"), Some("hill-climber"));
        assert_eq!(runs[0].text("promoteId"), Some(promote_id.as_str()));
        assert_eq!(runs[0].at("canUndo"), &Value::Bool(true));
        assert!(view.at("passes").is_array() && view.at("dailySpendUsd").is_number());

        w.upkeep.undo(&Value::from(promote_id.as_str()), None).await.expect("undone");
        assert_eq!(live(&w), "");
        let undone = w.learning.last_undone(&w.ws, BOT, &path).expect("the undo is found");
        assert_ne!(undone, promote_id);
        assert_eq!(w.learning.last_undone(&w.ws, BOT, &format!("memory/{BOT}/alignment/lessons/other.json")), None);
        // The ledger is read from disk: the caller may hold the state.
        let _state = w.ws.read();
        assert_eq!(w.learning.last_undone(&w.ws, BOT, &path), Some(undone));
    }

    #[tokio::test]
    async fn the_lock_is_the_runners_and_a_held_lock_is_not_taken_twice() {
        let w = world(Links::default());
        let scope = vec![format!("bot:{BOT}")];
        let guard = w.learning.lock(scope.clone()).await;

        let mut second = Box::pin(w.learning.lock(scope.clone()));
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut second).await.is_err(), "the bot's lock is taken");
        // The caller holds the lock, so staging must not wait for it again.
        let done = tokio::time::timeout(Duration::from_secs(10), w.learning.stage_and_promote(&w.ws, change("- Held\n", None), options(true)))
            .await
            .expect("no wait for its own lock")
            .expect("promoted");
        assert_eq!(done.status, "promoted", "{done:?}");

        drop(guard);
        // Release the second owner too, before exercising the independent upkeep pass.
        drop(tokio::time::timeout(Duration::from_secs(10), second).await.expect("let go"));

        // A pass of the same bot waits for that lock too.
        let started = Arc::new(Notify::new());
        w.upkeep.register_pass(Arc::new(Waits(started.clone()))).expect("registered");
        let guard = tokio::time::timeout(Duration::from_secs(10), w.learning.lock(scope)).await.expect("both owners released the scope");
        let upkeep = w.upkeep.clone();
        let run = tokio::spawn(async move { upkeep.run_pass("waits", RunOptions { bot_id: Some(BOT.into()), force: true, ..RunOptions::default() }).await });
        assert!(tokio::time::timeout(Duration::from_millis(100), started.notified()).await.is_err(), "the pass waits for the lock");
        drop(guard);
        tokio::time::timeout(Duration::from_secs(10), started.notified()).await.expect("the pass runs once the lock is let go");
        w.upkeep.stop(Some(BOT));
        let ran = run.await.expect("joined").expect("ran");
        assert_eq!(ran.text("status"), Some("stopped"), "{ran}");
    }

    #[tokio::test]
    async fn a_target_that_went_stale_while_waiting_for_the_lock_is_rejected() {
        let w = Arc::new(world(Links::default()));
        let path = w.ws.dir().join(memory_path());
        fs::create_dir_all(path.parent().expect("a folder")).expect("folder");
        fs::write(&path, "- Old\n").expect("a live file");

        let guard = w.learning.lock(vec![format!("bot:{BOT}")]).await;
        let (me, base) = (w.clone(), sha256("- Old\n"));
        let waiting = tokio::spawn(async move { me.learning.stage_and_promote(&me.ws, change("- New\n", Some((false, Some(base)))), options(false)).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished(), "promoting waits for the lock");
        fs::write(&path, "- Edited meanwhile\n").expect("an edit under the lock");
        drop(guard);

        let rejected = tokio::time::timeout(Duration::from_secs(10), waiting).await.expect("finished").expect("joined").expect("answered");
        assert!(!rejected.ok, "{rejected:?}");
        assert_eq!(rejected.status, "rejected");
        assert_eq!(rejected.reason.as_deref(), Some("stale-target"));
        assert_eq!(live(&w), "- Edited meanwhile\n", "nothing was written over it");
        let rows = read_ledger(w.ws.dir(), BOT, 0, false).expect("a ledger");
        assert_eq!(rows[0].text("status"), Some("rejected"));
    }

    #[tokio::test]
    async fn a_refusal_is_an_answer_and_writes_nothing() {
        let closed = world(Links { policy: Arc::new(Closed), ..Links::default() });
        let stopped = closed.learning.stage_and_promote(&closed.ws, change("- Tea\n", None), options(false)).await.expect("answered");
        assert!(!stopped.ok);
        assert_eq!(stopped.status, "stopped");
        assert_eq!(live(&closed), "");

        let w = world(Links::default());
        let long = "x".repeat(MEMORY_MAX + 1);
        let refused = w.learning.stage_and_promote(&w.ws, change(&long, None), options(false)).await.expect("answered");
        assert!(!refused.ok, "{refused:?}");
        assert_eq!(refused.status, "rejected");
        assert!(refused.reason.is_some() && refused.promote_id.is_none());
        assert_eq!(live(&w), "");
    }

    #[tokio::test]
    async fn the_lines_a_review_may_take_back_are_asked_for_by_the_bot() {
        let w = world(Links::default());
        let path = w.ws.dir().join(memory_path());
        fs::create_dir_all(path.parent().expect("a folder")).expect("folder");
        fs::write(&path, "- Keep this line\n- Tea party notes\n").expect("a live file");

        let refused = w.learning.stage_and_promote(&w.ws, change("- Keep this line\n", None), options(false)).await.expect("answered");
        assert_eq!(refused.status, "rejected", "{refused:?}");
        assert_eq!(refused.reason.as_deref(), Some("memory-unattended:cannot-remove-lines:1"));
        assert_eq!(live(&w), "- Keep this line\n- Tea party notes\n");

        let asked = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let seen = asked.clone();
        let lines: bk_learning::links::AddedLines = Arc::new(move |bot, file, before| {
            seen.lock().push(format!("{bot}|{file:?}|{before}"));
            vec!["Tea party notes".into()]
        });
        let options = PromoteOptions { added_lines_by_bot: Some(lines), ..options(false) };
        let done = w.learning.stage_and_promote(&w.ws, change("- Keep this line\n", None), options).await.expect("answered");
        assert_eq!(done.status, "promoted", "{done:?}");
        assert_eq!(live(&w), "- Keep this line\n");
        // Once while the state is free, to have the files ready, and once with it: what counts is what it says then.
        assert_eq!(*asked.lock(), vec![format!("{BOT}|None|"); 2]);
    }

    #[tokio::test]
    async fn a_failure_is_an_error_and_a_missing_runner_is_not_a_crash() {
        let w = world(Links::default());
        let mut bad = change("- Tea\n", None);
        bad.targets[0].path = "../outside.md".into();
        assert!(w.learning.stage_and_promote(&w.ws, bad, options(false)).await.is_err(), "a path outside the data folder is refused");
        let mut nobody = change("- Tea\n", None);
        nobody.bot_id = String::new();
        assert!(w.learning.stage_and_promote(&w.ws, nobody, options(false)).await.is_err());
        assert_eq!(live(&w), "");

        let alone = LearningUpkeep::new();
        let error = alone.stage_and_promote(&w.ws, change("- Tea\n", None), options(false)).await.expect_err("no runner");
        assert!(error.to_string().contains("isn't available"), "{error}");
        drop(tokio::time::timeout(Duration::from_secs(1), alone.lock(vec![format!("bot:{BOT}")])).await.expect("no lock to wait for"));
        assert!(alone.view(&w.ws, BOT).is_none());
        alone.cancel_reviews();

        let World { _dir, ws, upkeep, learning } = world(Links::default());
        drop(upkeep);
        assert!(learning.stage_and_promote(&ws, change("- Tea\n", None), options(false)).await.is_err(), "the runner is gone");
        assert!(learning.view(&ws, BOT).is_none());

        // The first runner stays.
        let other = world(Links::default());
        w.learning.connect(&other.upkeep);
        assert!(w.learning.view(&w.ws, BOT).is_some());
    }

    #[tokio::test]
    async fn cancelling_reviews_stops_a_run_even_when_the_state_is_held() {
        let w = world(Links::default());
        let started = Arc::new(Notify::new());
        w.upkeep.register_pass(Arc::new(Waits(started.clone()))).expect("registered");
        let upkeep = w.upkeep.clone();
        let run = tokio::spawn(async move { upkeep.run_pass("waits", RunOptions { bot_id: Some(BOT.into()), force: true, ..RunOptions::default() }).await });
        tokio::time::timeout(Duration::from_secs(10), started.notified()).await.expect("the pass started");
        assert_eq!(w.learning.view(&w.ws, BOT).expect("a view").at("running"), &Value::Bool(true));

        {
            // As the policy does it: with the state held, where the apps must not be told.
            let _state = w.ws.read();
            w.learning.cancel_reviews();
        }
        let ran = tokio::time::timeout(Duration::from_secs(10), run).await.expect("stopped").expect("joined").expect("ran");
        assert_eq!(ran.text("status"), Some("stopped"), "{ran}");
        assert_eq!(w.learning.view(&w.ws, BOT).expect("a view").at("running"), &Value::Bool(false));
    }
}
