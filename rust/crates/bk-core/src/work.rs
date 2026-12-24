//! How much runs at once.
//!
//! There is no limit until the person sets one ("Replies at once"). Then turns wait for a place, in
//! the order they came. What people start always finds room: work that starts on its own leaves a
//! quarter of the places free. Helpers, routing and small jobs have places of their own, so a turn
//! can wait on its own children.
//!
//! Follows desktop/desktop/agent-work.mjs and host-capacity.mjs.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Lane {
    Turn,
    /// A teammate or a subagent of a turn.
    Helper,
    Router,
    /// Titles, workflow steps, upkeep.
    Auxiliary,
}

impl Lane {
    const ALL: [Self; 4] = [Self::Turn, Self::Helper, Self::Router, Self::Auxiliary];

    fn name(self) -> &'static str {
        match self {
            Self::Turn => "turn",
            Self::Helper => "helper",
            Self::Router => "router",
            Self::Auxiliary => "auxiliary",
        }
    }

    /// How many may run when `turns` turns may.
    fn places(self, turns: usize) -> usize {
        match self {
            Self::Turn => turns,
            Self::Helper => turns.div_ceil(2).max(2),
            Self::Router | Self::Auxiliary => turns.div_ceil(2).min(2),
        }
    }
}

#[derive(Clone, Debug)]
struct Slot {
    id: u64,
    lane: Lane,
    /// Started by a routine, a task or a workflow, not by a person.
    background: bool,
    run: String,
}

struct Waiting {
    slot: Slot,
    go: oneshot::Sender<()>,
}

#[derive(Default)]
struct Inner {
    active: Option<tokio::sync::watch::Sender<bool>>,
    delayed: bool,
    /// Nothing means no limit.
    limit: Option<usize>,
    running: Vec<Slot>,
    waiting: Vec<Waiting>,
    closed: bool,
    last: u64,
}

const STOPPED: &str = "Work stopped before it started.";
const MOST_WAITING: usize = 128;

#[derive(Default)]
pub struct Work(Mutex<Inner>);

/// A place that is free again when this is dropped.
pub struct Place {
    work: Arc<Work>,
    id: u64,
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut inner = self.work.0.lock();
        inner.running.retain(|slot| slot.id != self.id);
        inner.waiting.retain(|waiting| waiting.slot.id != self.id);
        inner.fill();
        inner.publish_activity();
    }
}

/// How many of `turns` places work that starts on its own may take.
fn automation(turns: usize) -> usize {
    turns.saturating_sub((turns / 4).max(1)).max(1)
}

impl Inner {
    fn publish_activity(&self) {
        if let Some(active) = &self.active {
            let busy = !self.running.is_empty() || !self.waiting.is_empty();
            active.send_if_modified(|value| {
                if *value == busy {
                    return false;
                }
                *value = busy;
                true
            });
        }
    }

    fn fill(&mut self) {
        let Some(limit) = self.limit else {
            for waiting in std::mem::take(&mut self.waiting) {
                self.running.push(waiting.slot);
                let _ = waiting.go.send(());
            }
            return;
        };
        if self.closed || self.waiting.is_empty() {
            return;
        }
        let mut used = Lane::ALL.map(|lane| self.running.iter().filter(|slot| slot.lane == lane).count());
        let mut automatic = self.running.iter().filter(|slot| slot.background).count();
        let mut runs: HashSet<String> = self.running.iter().filter(|slot| slot.lane == Lane::Helper).map(|slot| slot.run.clone()).collect();
        // In the order they came, but another chat takes the next helper before one takes a second.
        for spare in [false, true] {
            let mut at = 0;
            while at < self.waiting.len() {
                let slot = &self.waiting[at].slot;
                let lane = slot.lane as usize;
                let full = used[lane] >= slot.lane.places(limit) || (slot.background && automatic >= automation(limit));
                if full || (slot.lane == Lane::Helper && !spare && runs.contains(&slot.run)) {
                    at += 1;
                    continue;
                }
                let Waiting { slot, go } = self.waiting.remove(at);
                used[lane] += 1;
                automatic += usize::from(slot.background);
                if slot.lane == Lane::Helper {
                    runs.insert(slot.run.clone());
                }
                self.running.push(slot);
                let _ = go.send(());
            }
        }
    }
}

impl Work {
    /// The sampler sleeps without a timer when no place is held or awaited.
    pub fn activity(&self) -> tokio::sync::watch::Receiver<bool> {
        let mut inner = self.0.lock();
        let active = !inner.running.is_empty() || !inner.waiting.is_empty();
        inner.active.get_or_insert_with(|| tokio::sync::watch::channel(active).0).subscribe()
    }

    /// Informational only. Heavy command admission is separate from the person's reply limit.
    pub fn set_delayed(&self, delayed: bool) {
        self.0.lock().delayed = delayed;
    }

    /// Sets the person's limit. 0 is none, and at least two turns can always run.
    pub fn configure(&self, turns: usize) {
        let mut inner = self.0.lock();
        inner.limit = (turns > 0).then(|| turns.max(2));
        inner.fill();
    }

    /// Asks for a place. It is there at once when there is no limit. Otherwise it gives the place
    /// and what tells when it is free.
    fn ask(self: &Arc<Self>, lane: Lane, background: bool, run: &str) -> Result<(Place, Option<oneshot::Receiver<()>>)> {
        let mut inner = self.0.lock();
        if inner.closed {
            refuse!("{STOPPED}");
        }
        inner.last += 1;
        let slot = Slot { id: inner.last, lane, background, run: run.to_owned() };
        let place = Place { work: self.clone(), id: slot.id };
        if inner.limit.is_none() {
            inner.running.push(slot);
            inner.publish_activity();
            return Ok((place, None));
        }
        // A burst of automation must not fill the queue for people or for work others wait on.
        if inner.waiting.iter().filter(|waiting| waiting.slot.lane == lane && waiting.slot.background == background).count() >= MOST_WAITING {
            drop(inner);
            refuse!("The host has too much work waiting. Try again after some turns finish.");
        }
        let id = slot.id;
        let (go, free) = oneshot::channel();
        inner.waiting.push(Waiting { slot, go });
        inner.fill();
        inner.publish_activity();
        let waits = inner.waiting.iter().any(|waiting| waiting.slot.id == id);
        Ok((place, waits.then_some(free)))
    }

    /// Waits for a place. `waiting` is called once when there is none yet.
    pub async fn acquire(self: &Arc<Self>, lane: Lane, background: bool, run: &str, cancel: &CancellationToken, waiting: impl FnOnce()) -> Result<Place> {
        if cancel.is_cancelled() {
            refuse!("{STOPPED}");
        }
        let (place, free) = self.ask(lane, background, run)?;
        let Some(free) = free else { return Ok(place) };
        waiting();
        tokio::select! {
            free = free => free.map(|()| place).map_err(|_| Error::new(STOPPED)),
            () = cancel.cancelled() => Err(Error::new(STOPPED)),
        }
    }

    /// Does a small job that is no turn, when it has a place.
    pub async fn auxiliary<T>(self: &Arc<Self>, cancel: &CancellationToken, job: impl Future<Output = Result<T>>) -> Result<T> {
        let _place = self.acquire(Lane::Auxiliary, false, "", cancel, || {}).await?;
        job.await
    }

    pub fn close(&self) {
        let mut inner = self.0.lock();
        inner.closed = true;
        inner.waiting.clear();
        inner.running.clear();
        inner.publish_activity();
    }

    pub fn status(&self) -> Value {
        let inner = self.0.lock();
        let limits: Map = Lane::ALL.iter().map(|lane| (lane.name().to_owned(), json!(inner.limit.map(|turns| lane.places(turns))))).collect();
        json!({"pressured": false, "signal": inner.delayed.then_some("main thread"), "limit": inner.limit, "limits": limits, "running": inner.running.len(), "waiting": inner.waiting.len()})
    }
}

/// 0 is no limit, and a limit is at least 2: a turn can wait on another turn.
const MOST_REPLIES: i64 = 9999;
const REPLIES_ENV: &str = "BOTKINS_REPLIES_MAX";

fn is_reply_limit(value: i64) -> bool {
    value == 0 || (2..=MOST_REPLIES).contains(&value)
}

/// "Replies at once" as it is saved: 0, a whole number in range, or null to clear it.
pub fn reply_limit_field(value: &Value) -> Result<Value> {
    if value.is_null() || bk_base::json::whole(value).is_some_and(is_reply_limit) {
        return Ok(value.clone());
    }
    refuse!("Choose 0 (no limit) or 2 to {MOST_REPLIES} replies at once.")
}

/// A limit from the environment: 0, "unlimited" or "none" for no limit, or a number cut to its range.
pub fn limit_from_env(raw: Option<&str>, min: i64, max: i64) -> Option<i64> {
    let raw = js::trim(raw?).to_lowercase();
    if raw == "unlimited" || raw == "none" {
        return Some(0);
    }
    let digits = raw.strip_prefix('-').unwrap_or(&raw);
    if digits.is_empty() || digits.len() > 6 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let count: i64 = raw.parse().ok()?;
    Some(if count <= 0 { 0 } else { count.clamp(min, max) })
}

/// The limit in force, and what it would be without the person's setting.
pub fn reply_limits(settings: &Value, env: Option<&str>) -> Value {
    let fallback = limit_from_env(env, 2, MOST_REPLIES).unwrap_or(0);
    let saved = settings.whole("repliesMax").filter(|count| is_reply_limit(*count));
    json!({"repliesMax": saved.unwrap_or(fallback), "defaults": {"repliesMax": fallback}})
}

/// The name of the environment's own limit.
pub fn replies_env() -> Option<String> {
    std::env::var(REPLIES_ENV).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn soon(waits: impl Future<Output = Result<Place>>) -> Option<Result<Place>> {
        tokio::time::timeout(std::time::Duration::from_millis(20), waits).await.ok()
    }

    #[tokio::test]
    async fn without_a_limit_everything_starts_at_once() {
        let work = Arc::new(Work::default());
        let cancel = CancellationToken::new();
        let mut places = Vec::new();
        for _ in 0..200 {
            places.push(work.acquire(Lane::Turn, true, "", &cancel, || panic!("it does not wait")).await.unwrap());
        }
        assert_eq!(work.status().whole("running"), Some(200));
        drop(places);
        assert_eq!(
            work.status(),
            json!({"pressured": false, "signal": null, "limit": null, "limits": {"turn": null, "helper": null, "router": null, "auxiliary": null}, "running": 0, "waiting": 0})
        );
    }

    #[tokio::test]
    async fn work_that_starts_on_its_own_leaves_room_for_people() {
        let work = Arc::new(Work::default());
        work.configure(4);
        let cancel = CancellationToken::new();
        let turn = |background| work.acquire(Lane::Turn, background, "", &cancel, || {});
        let mut held = Vec::new();
        for _ in 0..3 {
            held.push(turn(true).await.unwrap());
        }
        assert!(soon(turn(true)).await.is_none(), "a fourth automatic turn waits");
        held.push(turn(false).await.unwrap());
        assert!(soon(turn(false)).await.is_none(), "all four places are taken");
        let next = turn(false);
        tokio::pin!(next);
        assert!(futures_poll(&mut next).await, "it waits");
        held.pop();
        assert!(next.await.is_ok(), "and has the place that is freed");
        assert_eq!(work.status().at("limits"), &json!({"turn": 4, "helper": 2, "router": 2, "auxiliary": 2}));
    }

    async fn futures_poll<T>(waits: &mut (impl Future<Output = T> + Unpin)) -> bool {
        tokio::time::timeout(std::time::Duration::from_millis(5), waits).await.is_err()
    }

    #[tokio::test]
    async fn another_chat_takes_the_next_helper_first() {
        let work = Arc::new(Work::default());
        work.configure(2);
        let cancel = CancellationToken::new();
        let one = work.acquire(Lane::Helper, false, "a", &cancel, || {}).await.unwrap();
        let two = work.acquire(Lane::Helper, false, "a", &cancel, || {}).await.unwrap();
        let (order, mut came) = tokio::sync::mpsc::unbounded_channel();
        for run in ["a", "b"] {
            let (work, cancel, order) = (work.clone(), cancel.clone(), order.clone());
            tokio::spawn(async move {
                let place = work.acquire(Lane::Helper, false, run, &cancel, || {}).await;
                order.send((run, place)).unwrap();
            });
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        drop(one);
        let first = came.recv().await.unwrap();
        assert_eq!(first.0, "b");
        drop(two);
        assert_eq!(came.recv().await.unwrap().0, "a");
    }

    #[tokio::test]
    async fn a_stopped_wait_says_so() {
        let work = Arc::new(Work::default());
        work.configure(2);
        let cancel = CancellationToken::new();
        let _held = work.acquire(Lane::Auxiliary, false, "", &cancel, || {}).await.unwrap();
        let stop = CancellationToken::new();
        let waits = work.acquire(Lane::Auxiliary, false, "", &stop, || {});
        tokio::pin!(waits);
        assert!(futures_poll(&mut waits).await);
        stop.cancel();
        assert_eq!(waits.await.err().unwrap().message(), STOPPED);
        assert_eq!(work.status().whole("waiting"), Some(0));
    }

    #[test]
    fn a_limit_is_none_or_at_least_two() {
        for (value, good) in [
            (json!(null), true),
            (json!(0), true),
            (json!(1), false),
            (json!(2), true),
            (json!(9999), true),
            (json!(10000), false),
            (json!("4"), false),
            (json!(2.5), false),
        ] {
            assert_eq!(reply_limit_field(&value).is_ok(), good, "{value}");
        }
        for (raw, limit) in [(" unlimited ", Some(0)), ("NONE", Some(0)), ("-3", Some(0)), ("1", Some(2)), ("12", Some(12)), ("1234567", None), ("x", None)] {
            assert_eq!(limit_from_env(Some(raw), 2, 9999), limit, "{raw}");
        }
        assert_eq!(reply_limits(&json!({"repliesMax": 1}), Some("5")), json!({"repliesMax": 5, "defaults": {"repliesMax": 5}}));
        assert_eq!(reply_limits(&json!({"repliesMax": 3}), None), json!({"repliesMax": 3, "defaults": {"repliesMax": 0}}));
    }
}
