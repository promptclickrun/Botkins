//! A monitor of the runtime that knows the difference between a busy runtime and a computer that
//! slept (perf-monitor.mjs).
//!
//! JavaScript samples the event loop's timer delay every 100 ms and rolls it once a minute into
//! one bucket of a 60-entry ring. Here the sample is how late the heartbeat ([`crate::beat`]) came
//! (so `p50`, `p99` and `max` are the lateness beyond the beat, not the beat plus its lateness).
//! When a minute lands 2 s or more late, the heartbeat says why: if the runtime's own clock was
//! late for less than half of that, the computer was paused (laptop lid, SIGSTOP, VM suspend) and
//! the minute is not counted as a stall. `elu` is the share of the minute the beat spent late.
//!
//! `health()` is a JSON summary that always serializes to 8 KiB or less: when it is too big, the
//! oldest minute buckets go first, then detail fields in a fixed order (`SHED_ORDER`).

use std::{sync::Arc, time::Duration};

use bk_base::{Map, Value, js, json::number};
use parking_lot::Mutex;
use serde_json::json;

use crate::beat::{Beat, Listening, Tick};

pub const MAX_HEALTH_BYTES: usize = 8192;
pub const STALL_MS: f64 = 1000.0;
pub const SLEEP_CHECK_MS: f64 = 2000.0;
const RING: usize = 60;
const RECENT: usize = 20;
/// Detail fields dropped, in this order, once every minute bucket is gone.
pub const SHED_ORDER: [&str; 5] = ["recentStalls", "recentSleeps", "elu", "lastTick", "window"];

fn ms(value: f64) -> f64 {
    if value.is_finite() { (value * 10.0).round() / 10.0 } else { 0.0 }
}

/// What the heartbeat saw in one minute, in milliseconds.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Minute {
    pub p50: f64,
    pub p99: f64,
    pub max: f64,
}

#[derive(Clone, Debug, PartialEq)]
struct Bucket {
    t: i64,
    p50: f64,
    p99: f64,
    max: f64,
    stalls: u64,
    slept_ms: Option<i64>,
}

/// The ring of minutes and the totals: everything `health()` says, with no clock of its own.
#[derive(Debug)]
pub struct PerfCore {
    started: i64,
    last_tick: i64,
    buckets: Vec<Bucket>,
    recent_stalls: Vec<(i64, i64)>,
    recent_sleeps: Vec<(i64, i64, i64)>,
    stalls: u64,
    sleeps: u64,
    slept_ms: i64,
    elu: f64,
}

fn push<T>(list: &mut Vec<T>, item: T) {
    list.push(item);
    if list.len() > RECENT {
        list.remove(0);
    }
}

impl PerfCore {
    pub fn new(now: i64) -> Self {
        Self {
            started: now,
            last_tick: now,
            buckets: Vec::new(),
            recent_stalls: Vec::new(),
            recent_sleeps: Vec::new(),
            stalls: 0,
            sleeps: 0,
            slept_ms: 0,
            elu: 0.0,
        }
    }

    /// Rolls one bucket. `interval_ms` is how long a minute should be, `worked_ms` how long the
    /// runtime was late in the time since the last roll, and `elu` the share of that time.
    pub fn tick(&mut self, at: i64, interval_ms: i64, minute: Minute, worked_ms: f64, elu: f64) {
        let actual = at - self.last_tick;
        let late_ms = (actual - interval_ms).max(0) as f64;
        self.elu = elu;
        let max = ms(minute.max);
        let sleep = late_ms >= SLEEP_CHECK_MS && worked_ms < late_ms / 2.0;
        let (mut stalls, mut stall_ms) = (0, 0.0);
        if !sleep {
            stall_ms = late_ms.max(max);
            if stall_ms >= STALL_MS {
                stalls = 1;
            }
        }
        self.buckets.push(Bucket {
            t: at,
            p50: ms(minute.p50),
            p99: ms(minute.p99),
            max: if sleep { 0.0 } else { max },
            stalls,
            slept_ms: sleep.then(|| js::round(late_ms) as i64),
        });
        if self.buckets.len() > RING {
            self.buckets.remove(0);
        }
        if sleep {
            self.sleeps += 1;
            self.slept_ms += js::round(late_ms) as i64;
            push(&mut self.recent_sleeps, (at, js::round(late_ms) as i64, js::round(worked_ms) as i64));
        } else if stalls > 0 {
            self.stalls += 1;
            push(&mut self.recent_stalls, (at, js::round(stall_ms) as i64));
        }
        self.last_tick = at;
    }

    pub fn last_tick(&self) -> i64 {
        self.last_tick
    }

    /// A summary whose JSON is at most `max_bytes` long.
    pub fn health(&self, now: i64, max_bytes: usize) -> Value {
        let window_stalls: u64 = self.buckets.iter().map(|bucket| bucket.stalls).sum();
        let counted: Vec<&Bucket> = self.buckets.iter().filter(|bucket| bucket.slept_ms.is_none_or(|slept| slept == 0)).collect();
        let most = |pick: fn(&Bucket) -> f64| counted.iter().map(|bucket| pick(bucket)).fold(0.0, f64::max);
        let bucket_json = |bucket: &Bucket| {
            let mut out = json!({"t": bucket.t, "p50": number(bucket.p50), "p99": number(bucket.p99), "max": number(bucket.max), "stalls": bucket.stalls});
            if let Some(slept) = bucket.slept_ms.filter(|slept| *slept != 0) {
                out["sleptMs"] = json!(slept);
            }
            out
        };
        let out = json!({
            "ok": window_stalls == 0,
            "uptimeS": js::round((now - self.started) as f64 / 1000.0) as i64,
            "stallMs": number(STALL_MS),
            "stalls": self.stalls,
            "sleeps": self.sleeps,
            "sleptMs": self.slept_ms,
            "window": {"minutes": self.buckets.len(), "stalls": window_stalls, "p50": number(most(|b| b.p50)), "p99": number(most(|b| b.p99)), "max": number(most(|b| b.max))},
            "lastTick": self.last_tick,
            "elu": number((self.elu * 1000.0).round() / 1000.0),
            "recentStalls": self.recent_stalls.iter().map(|(t, ms)| json!({"t": t, "ms": ms})).collect::<Vec<_>>(),
            "recentSleeps": self.recent_sleeps.iter().map(|(t, ms, worked)| json!({"t": t, "ms": ms, "workedMs": worked})).collect::<Vec<_>>(),
            "buckets": self.buckets.iter().map(bucket_json).collect::<Vec<_>>(),
        });
        shed(out, max_bytes)
    }
}

/// Drops the oldest buckets, then the fields of `SHED_ORDER`, until the JSON is no longer than `max_bytes`.
pub fn shed(mut out: Value, max_bytes: usize) -> Value {
    let size = |out: &Value| js::len(&js::stringify(out));
    if size(&out) <= max_bytes {
        return out;
    }
    out["truncated"] = Value::Bool(true);
    while size(&out) > max_bytes {
        match out.get_mut("buckets").and_then(Value::as_array_mut) {
            Some(buckets) if !buckets.is_empty() => {
                buckets.remove(0);
            }
            _ => break,
        }
    }
    if size(&out) <= max_bytes {
        return out;
    }
    if let Some(fields) = out.as_object_mut() {
        fields.shift_remove("buckets");
    }
    for field in SHED_ORDER {
        if size(&out) <= max_bytes {
            return out;
        }
        if let Some(fields) = out.as_object_mut() {
            fields.shift_remove(field);
        }
    }
    if size(&out) <= max_bytes {
        return out;
    }
    let mut small = Map::new();
    small.insert("ok".into(), out.get("ok").cloned().unwrap_or(Value::Null));
    small.insert("truncated".into(), Value::Bool(true));
    Value::Object(small)
}

#[derive(Default)]
struct Samples {
    lates: Vec<f64>,
    worked_ms: f64,
}

/// The monitor on the heartbeat. It lives while it is started.
pub struct PerfMonitor {
    core: Mutex<PerfCore>,
    samples: Mutex<Samples>,
    interval: Duration,
    listening: Mutex<Option<Listening>>,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let at = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[at.clamp(1, sorted.len()) - 1]
}

impl PerfMonitor {
    pub fn new(interval: Duration) -> Arc<Self> {
        Arc::new(Self {
            core: Mutex::new(PerfCore::new(bk_base::now_ms())),
            samples: Mutex::new(Samples::default()),
            interval,
            listening: Mutex::new(None),
            timer: Mutex::new(None),
        })
    }

    /// Rolls a bucket from what the heartbeat saw since the last one.
    pub fn roll(&self) {
        let mut samples = self.samples.lock();
        let mut sorted: Vec<f64> = std::mem::take(&mut samples.lates);
        sorted.sort_by(f64::total_cmp);
        let worked = std::mem::take(&mut samples.worked_ms);
        drop(samples);
        let interval_ms = i64::try_from(self.interval.as_millis()).unwrap_or(i64::MAX);
        let minute = Minute { p50: percentile(&sorted, 50.0), p99: percentile(&sorted, 99.0), max: sorted.last().copied().unwrap_or(0.0) };
        let busy: f64 = sorted.iter().sum();
        let elu = (busy / self.interval.as_secs_f64() / 1000.0).clamp(0.0, 1.0);
        let at = bk_base::now_ms();
        let mut core = self.core.lock();
        core.tick(at, interval_ms, minute, worked, elu);
    }

    /// Starts watching. Does nothing when it already does.
    pub fn start(self: &Arc<Self>, beat: &Beat) {
        if self.listening.lock().is_some() {
            return;
        }
        let this = self.clone();
        *self.listening.lock() = Some(beat.listen(move |tick: Tick| {
            let mut samples = this.samples.lock();
            let late = tick.late.as_secs_f64() * 1000.0;
            samples.lates.push(late);
            samples.worked_ms = samples.worked_ms.max(late);
        }));
        let this = self.clone();
        let every = self.interval;
        *self.timer.lock() = Some(tokio::spawn(async move {
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                this.roll();
            }
        }));
    }

    pub fn stop(&self) {
        self.listening.lock().take();
        if let Some(timer) = self.timer.lock().take() {
            timer.abort();
        }
    }

    pub fn health(&self) -> Value {
        self.core.lock().health(bk_base::now_ms(), MAX_HEALTH_BYTES)
    }
}

impl Drop for PerfMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}
