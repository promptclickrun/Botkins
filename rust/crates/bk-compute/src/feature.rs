//! Commands and their leases as a feature of the workspace (`bk-core`).
//!
//! [`install`] opens the leases of the data folder, tells the engine where a session's commands are
//! supervised (`Workspace.runSession`'s `execution`), and answers `hostResources`, the page of Settings
//! that shows what runs and what waits. The workspace decides; the harness enforces: the spec only
//! carries the folder and who the session works for, and the harness opens the same leases itself.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{BoxFuture, Compute as ComputeTrait, Feature, Registry, Workspace};
use bk_state::{Chat, State};
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use crate::host::{Compute, Options, key};

/// The commands of the workspace.
pub struct ComputeFeature {
    compute: Arc<Compute>,
    shutdown: CancellationToken,
    sampler: parking_lot::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl ComputeFeature {
    /// The leases.
    pub fn leases(&self) -> &Arc<Compute> {
        &self.compute
    }

    /// Stops what a run started: its leases are cancelled, and the commands under them end. Safe for a run that has none.
    pub fn cancel_run(&self, run: &str) {
        self.compute.cancel_run(run);
    }

    /// Whether the tool of a run is a command that has a lease: the watchdog leaves it to run quietly.
    pub fn owns(&self, run: &str, tool: &str) -> bool {
        self.compute.owns(run, tool)
    }

    /// Says that the host is busy with its turns, so that heavy work leaves them room.
    pub fn pressure(&self, busy: bool) {
        self.compute.pressure(busy);
    }
}

impl ComputeTrait for ComputeFeature {
    fn cancel_run(&self, run: &str) {
        self.compute.cancel_run(run);
    }

    fn owns(&self, run: &str, tool: &str) -> bool {
        self.compute.owns(run, tool)
    }

    fn runs(&self, chat: &str, tool: &str) -> BoxFuture<bool> {
        let (compute, chat, tool) = (self.compute.clone(), chat.to_owned(), tool.to_owned());
        Box::pin(async move { compute.runs(&chat, &tool).await })
    }

    fn stop_tool(&self, chat: &str, tool: &str) -> BoxFuture<bool> {
        let (compute, chat, tool) = (self.compute.clone(), chat.to_owned(), tool.to_owned());
        Box::pin(async move { compute.stop_tool(&chat, &tool).await })
    }

    fn execution(&self, _state: &State, chat: &Chat, bot: &str, run: Option<&str>, interactive: bool) -> Option<Value> {
        let mut execution = json!({"dir": self.compute.dir().to_string_lossy(), "bot": bot});
        if let Some(run) = run {
            execution.put("run", run);
        }
        if let Some(project) = &chat.project_id {
            execution.put("project", project.as_str());
        }
        execution.put("chat", chat.id.as_str());
        execution.put("interactive", interactive);
        Some(execution)
    }
}

impl Feature for ComputeFeature {
    fn start(&self, ws: &Arc<Workspace>) {
        let mut sampler = self.sampler.lock();
        if sampler.is_some() || self.shutdown.is_cancelled() {
            return;
        }
        let compute = self.compute.clone();
        *sampler = Some(tokio::spawn(sample_delay(ws.work.clone(), self.shutdown.clone(), move |busy| compute.pressure(busy))));
    }

    /// Holds the leases through the cleanup of what is still running, then closes them.
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let compute = self.compute.clone();
        self.shutdown.cancel();
        let sampler = self.sampler.lock().take();
        Box::pin(async move {
            if let Some(job) = sampler {
                let _ = job.await;
            }
            compute.close()
        })
    }
}

/// AgentWork's delay signal for the command budget. On a multi-thread runtime the event-loop
/// utilization of a single JS thread has no equivalent. A late wake measures scheduling delay.
/// Sample only while the workspace has work, and never wake to refresh a negative signal.
async fn sample_delay(work: Arc<bk_core::work::Work>, stop: CancellationToken, report: impl Fn(bool)) {
    const SAMPLE: Duration = Duration::from_millis(500);
    const HOLD: Duration = Duration::from_secs(2);
    let mut activity = work.activity();
    let mut reported = None;
    let mut until = Instant::now();
    loop {
        let active = *activity.borrow_and_update();
        if !active {
            if reported.take().is_some() {
                work.set_delayed(false);
                report(false);
            }
            until = Instant::now();
        }
        let start = Instant::now();
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            changed = activity.changed() => {
                if changed.is_err() { break; }
                continue;
            }
            _ = tokio::time::sleep(SAMPLE), if active => {}
        }
        let now = Instant::now();
        let gap = now - start;
        if gap > HOLD {
            until = now; // a sleeping computer must not look overloaded
        } else if gap > SAMPLE + Duration::from_millis(100) {
            until = now + HOLD;
        }
        let delayed = now < until;
        if delayed != reported.is_some() || reported.is_some_and(|at| now - at >= HOLD) {
            work.set_delayed(delayed);
            report(delayed);
            reported = delayed.then_some(now);
        }
    }
    if reported.is_some() {
        work.set_delayed(false);
        report(false);
    }
}

/// What the page of resources shows: the leases, with the bot's name by each job (`hostResources`).
async fn resources(ws: &Arc<Workspace>, compute: &Arc<Compute>) -> Result<Value> {
    compute.recover().await;
    let mut view = compute.view();
    let names: HashMap<String, String> = ws.read().bots().iter().filter_map(|bot| key(&bot.id).map(|id| (id, bot.name.clone()))).collect();
    for job in view.list_mut("jobs") {
        let name = job.text("bot").and_then(|bot| names.get(bot)).cloned();
        if let (Some(name), Some(job)) = (name, job.as_object_mut()) {
            job.put("botName", name);
        }
    }
    Ok(view)
}

/// Puts the commands in the host. `options` says how the computer is measured and where the helper programs are.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Result<Arc<ComputeFeature>> {
    let compute = Compute::open(ws.dir(), options)?;
    let feature = Arc::new(ComputeFeature { compute: compute.clone(), shutdown: CancellationToken::new(), sampler: Default::default() });
    ws.put_compute(feature.clone());
    ws.add_feature(feature.clone());
    registry.call("hostResources", move |call| {
        let compute = compute.clone();
        async move { resources(&call.ws, &compute).await }
    });
    Ok(feature)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_core::work::{Lane, Work};
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn delay_changes_only_command_pressure_and_sampling_stops_with_the_last_reply() {
        let work = Arc::new(Work::default());
        work.configure(2);
        let stop = CancellationToken::new();
        let changes = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let log = changes.clone();
        let job = tokio::spawn(sample_delay(work.clone(), stop.clone(), move |value| log.lock().push(value)));
        tokio::task::yield_now().await;
        advance(Duration::from_secs(60)).await;
        tokio::task::yield_now().await;
        assert!(changes.lock().is_empty());
        let place = work.acquire(Lane::Turn, false, "first", &stop, || panic!("unexpected wait")).await.unwrap();
        tokio::task::yield_now().await;
        advance(Duration::from_millis(750)).await;
        tokio::task::yield_now().await;
        assert_eq!(changes.lock().as_slice(), [true]);
        assert_eq!(work.status().at("limit"), 2);
        let other = work.acquire(Lane::Turn, false, "second", &stop, || panic!("pressure must not block a reply")).await.unwrap();
        drop(place);
        tokio::task::yield_now().await;
        assert_eq!(changes.lock().as_slice(), [true]);
        drop(other);
        tokio::task::yield_now().await;
        assert_eq!(changes.lock().as_slice(), [true, false]);
        assert!(work.status().at("signal").is_null());
        advance(Duration::from_secs(60)).await;
        stop.cancel();
        job.await.unwrap();
        assert_eq!(changes.lock().as_slice(), [true, false]);
    }
}
