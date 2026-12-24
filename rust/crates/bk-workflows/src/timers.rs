//! When schedule triggers fire: one timer for the soonest of them, and none when there is none.
//!
//! JavaScript looks at every workflow every few seconds (`tick`). Here a task sleeps until the soonest `nextAt`, in steps of at
//! most five minutes so a computer that slept wakes up to the right time, and then does what `tick` does.

use std::{collections::HashSet, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Value, now_ms};
use bk_state::Docs;

use crate::{
    collab::{Around, Board, Decisions, ExternalWork, Github, ModelCatalog, NotifyChannels, Secrets, TaskBoard},
    engine::{Start, Workflows},
    parts::format_local_parts,
};

/// The longest a timer sleeps at a time.
const LONGEST_SLEEP: Duration = Duration::from_secs(300);

impl Workflows {
    /// Puts in the GitHub part, which another crate owns.
    pub fn set_github(&self, github: Arc<dyn Github>) {
        self.around.write().github = github;
    }

    pub fn set_external(&self, external: Arc<dyn ExternalWork>) {
        self.around.write().external = external;
    }

    pub fn set_channels(&self, channels: Arc<dyn NotifyChannels>) {
        self.around.write().channels = channels;
    }

    pub fn set_models(&self, models: Arc<dyn ModelCatalog>) {
        self.around.write().models = models;
    }

    pub fn set_secrets(&self, secrets: Arc<dyn Secrets>) {
        self.around.write().secrets = secrets;
    }

    pub fn set_decisions(&self, decisions: Arc<dyn Decisions>) {
        self.around.write().decisions = decisions;
    }

    pub fn set_board(&self, board: Arc<dyn Board>) {
        self.around.write().board = board;
    }

    pub fn set_tasks(&self, tasks: Arc<dyn TaskBoard>) {
        self.around.write().tasks = tasks;
    }

    /// Everything workflows asks of the host, in one go.
    pub fn set_around(&self, around: Around) {
        *self.around.write() = around;
    }

    /// How long until a schedule trigger is due: nothing when no workflow has one.
    fn next_delay(&self, now: i64) -> Option<Duration> {
        let ws = self.ws().ok()?;
        let state = ws.read();
        let mut soonest: Option<i64> = None;
        for workflow in state.docs(Docs::Workflows).iter().filter(|workflow| workflow.truthy("enabled")) {
            for node in workflow.list("nodes") {
                if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("schedule") || !node.at("config").truthy("cron") {
                    continue;
                }
                // A trigger that has no time yet is given one by the next tick, at once.
                let at = node.at("config").at("nextAt").as_f64().map_or(now, |at| at as i64);
                soonest = Some(soonest.map_or(at, |soonest| soonest.min(at)));
            }
        }
        soonest.map(|at| Duration::from_millis((at - now).max(0) as u64).min(LONGEST_SLEEP))
    }

    /// Sets the timer again, after workflows changed.
    pub(crate) fn rearm(&self) {
        let Some(this) = self.me.upgrade() else { return };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let mut timers = self.timers.lock();
        if let Some(old) = timers.schedule.take() {
            old.abort();
        }
        if self.next_delay(now_ms()).is_none() {
            return;
        }
        let weak = Arc::downgrade(&this);
        drop(this);
        timers.schedule = Some(runtime.spawn(async move {
            loop {
                let Some(this) = weak.upgrade() else { return };
                let Ok(ws) = this.ws() else { return };
                if ws.closing().is_cancelled() {
                    return;
                }
                let Some(delay) = this.next_delay(now_ms()) else { return };
                drop(ws);
                drop(this);
                tokio::time::sleep(delay).await;
                let Some(this) = weak.upgrade() else { return };
                this.tick(now_ms());
            }
        }));
    }

    /// Starts the runs of schedule triggers that are due. Missed occurrences become one run, and a workflow that has an open run
    /// waits for it.
    pub fn tick(self: &Arc<Self>, now: i64) {
        self.recover_external();
        let Ok(ws) = self.ws() else { return };
        let mut open: HashSet<String> = ws
            .read()
            .docs(Docs::WorkflowRuns)
            .iter()
            .filter(|run| matches!(run.text("status"), Some("running" | "waiting_approval")))
            .filter_map(|run| run.text("workflowId").map(str::to_owned))
            .collect();
        let mut starts: Vec<(Value, Value, Value)> = Vec::new();
        {
            let mut state = ws.write();
            for workflow in state.docs_mut(Docs::Workflows).iter_mut() {
                if !workflow.truthy("enabled") {
                    continue;
                }
                let id = workflow.text("id").unwrap_or_default().to_owned();
                let count = workflow.list("nodes").len();
                for index in 0..count {
                    let node = &workflow.at("nodes").as_array().map(|nodes| nodes[index].clone()).unwrap_or(Value::Null);
                    if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("schedule") || !node.at("config").truthy("cron") {
                        continue;
                    }
                    let zone = match node.at("config").at("timezone") {
                        zone if bk_base::json::truthy(zone) => zone.clone(),
                        _ => Value::from(bk_routines::cadence::local_zone()),
                    };
                    let cron = node.at("config").at("cron").clone();
                    let due = match node.at("config").at("nextAt").as_f64() {
                        None => {
                            if let Ok(next) = bk_routines::cron::next_time(&cron, &zone, now) {
                                set_next(workflow, index, next);
                            }
                            continue;
                        }
                        Some(at) => at <= now as f64,
                    };
                    if !due {
                        continue;
                    }
                    // Past now first, so several missed occurrences are one run.
                    if let Ok(next) = bk_routines::cron::next_time(&cron, &zone, now) {
                        set_next(workflow, index, next);
                    }
                    if open.contains(&id) {
                        continue;
                    }
                    let payload = format_local_parts(now, zone.as_str());
                    let trigger = workflow.at("nodes").at_index(index).clone();
                    open.insert(id.clone());
                    starts.push((workflow.clone(), trigger, payload));
                }
            }
        }
        for (workflow, trigger, payload) in starts {
            let _ = self.start_run(&workflow, &trigger, &payload, Start::default());
        }
        self.rearm();
    }
}

fn set_next(workflow: &mut Value, index: usize, next: i64) {
    if let Some(config) = workflow.get_mut("nodes").and_then(|nodes| nodes.get_mut(index)).and_then(|node| node.get_mut("config")) {
        config.put("nextAt", next);
    }
}

trait AtIndex {
    fn at_index(&self, index: usize) -> &Value;
}

impl AtIndex for Value {
    fn at_index(&self, index: usize) -> &Value {
        self.get(index).unwrap_or(&Value::Null)
    }
}
