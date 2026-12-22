//! Looking at GitHub for the triggers that have no push: one timer that exists only while a trigger waits for GitHub.
//!
//! Follows `tick` (the GitHub part), `pollGithubTrigger`, `pollGithubTriggerRepo`, `pollAllEnabledGithubTriggers` and `persistGithubCursor`
//! of desktop/desktop/workflows.mjs. JavaScript wakes up every few seconds to ask each trigger whether it is due; here the timer sleeps until
//! the soonest trigger is due, and there is none while no enabled workflow has a GitHub trigger with repositories (ENERGY.md).

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Result, Value, time};
use bk_core::Workspace;

use crate::{
    events::normalize_github_repos,
    feature::GithubFeature,
    jsx::number_or_zero,
    ledger::{self, serialize_github_cursor},
    poll::{Batch, diff_batch},
};

/// The default time between looks at a trigger.
const DEFAULT_POLL_MINUTES: f64 = 5.0;

/// A trigger that polls: its workflow, its node and the key both make.
struct Due {
    workflow: Value,
    node: Value,
    key: String,
    /// When it is next due, in milliseconds.
    at: i64,
}

/// How long a trigger waits between looks: `Math.max(1, Number(config.pollMinutes) || 5)` minutes.
fn interval_ms(config: &Value) -> i64 {
    let minutes = number_or_zero(config.at("pollMinutes"));
    let minutes = if minutes == 0.0 { DEFAULT_POLL_MINUTES } else { minutes };
    (minutes.max(1.0) * 60_000.0) as i64
}

/// Looks now at every trigger that has repositories.
pub(crate) fn poll_all(feature: &GithubFeature) {
    let Some(me) = feature.me.upgrade() else { return };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let now = time::now_ms();
    for due in me.triggers() {
        if me.inner.lock().polling.contains(&due.key) {
            continue;
        }
        me.inner.lock().last_poll.insert(due.key.clone(), now);
        let me = me.clone();
        runtime.spawn(async move {
            me.poll_trigger(&due.workflow, &due.node, &due.key).await;
            me.reschedule();
        });
    }
}

/// Takes a trigger out of the set of those being looked at when the look ends, however it ends.
struct Looking<'a> {
    feature: &'a GithubFeature,
    key: String,
}

impl Drop for Looking<'_> {
    fn drop(&mut self) {
        self.feature.inner.lock().polling.remove(&self.key);
    }
}

impl GithubFeature {
    /// The enabled triggers that have repositories, with when each is due.
    fn triggers(&self) -> Vec<Due> {
        let mut out = Vec::new();
        for workflow in self.all_workflows() {
            if !workflow.truthy("enabled") {
                continue;
            }
            for node in workflow.list("nodes") {
                if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("github") || normalize_github_repos(node.at("config")).is_empty() {
                    continue;
                }
                let key = ledger::trigger_key(workflow.text("id").unwrap_or_default(), node.text("id").unwrap_or_default());
                let last = self.inner.lock().last_poll.get(&key).copied().unwrap_or(0);
                out.push(Due { workflow: workflow.clone(), node: node.clone(), key, at: last + interval_ms(node.at("config")) });
            }
        }
        out
    }

    /// Sets the timer to the soonest trigger that is due, or takes it away when no trigger polls. Call it whenever what is watched changes.
    pub fn reschedule(&self) {
        let Some(me) = self.me.upgrade() else { return };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        if let Some(old) = self.inner.lock().timer.take() {
            old.abort();
        }
        let polling = self.inner.lock().polling.clone();
        let soonest = me.triggers().into_iter().filter(|due| !polling.contains(&due.key)).map(|due| due.at).min();
        let Some(at) = soonest else { return };
        let wait = Duration::from_millis((at - time::now_ms()).max(0) as u64);
        let weak = Arc::downgrade(&me);
        // The lock is held while the timer is put in place: its task takes the lock first thing, so that it never ends before it is there.
        let mut inner = self.inner.lock();
        inner.timer = Some(runtime.spawn(async move {
            tokio::time::sleep(wait).await;
            let Some(me) = weak.upgrade() else { return };
            // This task is over once it has started the looks: the timer is made again below, not stopped by itself.
            me.inner.lock().timer = None;
            me.poll_due();
            me.reschedule();
        }));
    }

    /// Looks now at one trigger, as when its time has come: the next look is then an interval away, a failed one included.
    pub async fn poll_once(&self, workflow_id: &str, node_id: &str) -> Result<()> {
        let workflow = self
            .all_workflows()
            .into_iter()
            .find(|workflow| workflow.text("id") == Some(workflow_id))
            .ok_or_else(|| bk_base::Error::new("Workflow not found."))?;
        let node = workflow
            .list("nodes")
            .iter()
            .find(|node| node.text("id") == Some(node_id) && node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("github"))
            .cloned()
            .ok_or_else(|| bk_base::Error::new("GitHub trigger node no longer exists on this workflow."))?;
        let key = ledger::trigger_key(workflow_id, node_id);
        self.inner.lock().last_poll.insert(key.clone(), time::now_ms());
        self.poll_trigger(&workflow, &node, &key).await;
        self.reschedule();
        Ok(())
    }

    /// When each trigger that polls is next due, as `(workflow:node, milliseconds since 1970)`.
    pub fn schedule(&self) -> Vec<(String, i64)> {
        self.triggers().into_iter().map(|due| (due.key, due.at)).collect()
    }

    /// Whether a timer waits for the next look. None does when no enabled workflow has a GitHub trigger with repositories.
    pub fn is_scheduled(&self) -> bool {
        self.inner.lock().timer.is_some()
    }

    /// Starts the looks at every trigger whose time has come.
    fn poll_due(self: &Arc<Self>) {
        let now = time::now_ms();
        for due in self.triggers() {
            if due.at > now || self.inner.lock().polling.contains(&due.key) {
                continue;
            }
            self.inner.lock().last_poll.insert(due.key.clone(), now);
            let me = self.clone();
            tokio::spawn(async move {
                me.poll_trigger(&due.workflow, &due.node, &due.key).await;
                me.reschedule();
            });
        }
    }

    /// Looks at the repositories of a trigger one after the other, and fires what changed. A failure is quiet: the next look tries again.
    pub(crate) async fn poll_trigger(&self, workflow: &Value, node: &Value, key: &str) {
        if !self.inner.lock().polling.insert(key.to_owned()) {
            return;
        }
        let _looking = Looking { feature: self, key: key.to_owned() };
        for repo in normalize_github_repos(node.at("config")) {
            let cursor_key = format!("{key}:{}", repo.to_lowercase());
            if self.poll_repo(workflow, node, &cursor_key, &repo).await.is_err() {
                return;
            }
        }
    }

    /// One repository of a trigger: the first look only remembers what is there; the next ones fire what changed.
    async fn poll_repo(&self, workflow: &Value, node: &Value, cursor_key: &str, repo: &str) -> Result<()> {
        let poller = self.parts.read().poller.clone();
        let raw = poller.poll(repo, node.at("config")).await?;
        let batch = Batch::from_raw(&raw);
        let before = self.inner.lock().cursors.get(cursor_key).cloned();
        let now = time::now_ms();
        let (cursor, emissions) = diff_batch(node.at("config"), &batch, before, now);
        for emission in &emissions {
            self.fire_github_event(workflow, node, repo, &emission.event, &emission.item, &emission.opts)?;
        }
        self.persist_cursor(cursor_key, cursor, now)
    }

    fn persist_cursor(&self, cursor_key: &str, mut cursor: ledger::Cursor, now: i64) -> Result<()> {
        let ws: Arc<Workspace> = self.ws()?;
        cursor.last_poll_at = now as f64;
        let stored = serialize_github_cursor(&cursor, now);
        {
            let mut state = ws.write();
            ledger::ensure_github_workflow_stores(&mut state);
            if let Some(map) = state.key_mut(ledger::CURSORS).as_object_mut() {
                map.insert(cursor_key.to_owned(), stored);
            }
        }
        self.inner.lock().cursors.insert(cursor_key.to_owned(), cursor);
        Ok(())
    }
}
