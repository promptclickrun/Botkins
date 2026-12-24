//! The run a background question leaves in the usage (`run-model.mjs`, and `recordRun` of `upkeep.mjs`):
//! the model that answered it, whose it is, the harness it ran in and the tokens it used. Usage reads who
//! paid from the provider, so it is the one that served the run. The run counts its requests as they come
//! and is saved once, whether the question was answered, failed or was cut off by Botkins closing.

use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{Heard, Reply, Served};
use bk_models::{
    pricing::{BillingFacts, billing_of},
    usage::run_api_cost,
};
use bk_state::{Doc, Run};
use parking_lot::Mutex;

use super::Upkeep;
use crate::failure::{error_value, failure_words, upkeep_failure};

/// `normalizeRunModel`: "provider/model", an object, or a bare id.
pub fn normalize_run_model(raw: &Value, fallback: &str) -> Value {
    if let Some(text) = raw.as_str() {
        let at = text.find('/');
        return match at {
            Some(at) if at > 0 && at < text.len() - 1 => json!({"provider": &text[..at], "model": &text[at + 1..]}),
            _ => json!({"model": if text.is_empty() { fallback } else { text }}),
        };
    }
    if raw.is_object() {
        let id = ["model", "id"].iter().find_map(|key| raw.filled(key)).unwrap_or(fallback);
        let mut out = json!({"model": id});
        // Botkins Router answers nothing itself: a run it never resolved for has no provider.
        if let Some(provider) = raw.filled("provider").filter(|provider| *provider != "botkins-router") {
            out.put("provider", provider);
        }
        if let Some(harness) = raw.filled("harness") {
            out.put("harness", harness);
        }
        return out;
    }
    json!({"model": fallback})
}

/// The model of a run that a session is opened for (`servedRunModel`): the one that really runs (the
/// router's pick, or another when that one is on hold), and the harness it runs in.
pub fn served_run_model(served: &Served) -> Value {
    let mut model = normalize_run_model(&served.choice, "");
    if let Some(harness) = served.harness.as_deref().filter(|harness| !harness.is_empty()) {
        model.put("harness", harness);
    }
    model
}

/// What a background run is recorded as.
pub struct Label<'a> {
    pub id: String,
    pub bot_id: Option<&'a str>,
    /// What did the work: a pass of upkeep, or "memory-import".
    pub upkeep: &'a str,
    pub title: String,
}

/// How a run's question failed.
pub struct Failure<'a> {
    pub error: &'a Error,
    /// Somebody stopped it, or Botkins closed.
    pub stopped: bool,
    /// The session could not be opened.
    pub setup: bool,
}

/// A background run while its model is asked.
pub struct BackgroundRun {
    upkeep: Weak<Upkeep>,
    run: Mutex<Run>,
    /// Whether the prompt went out.
    sent: AtomicBool,
    /// Whether the session told what a request used.
    told: AtomicBool,
    /// The question is over, so nothing more is counted.
    over: AtomicBool,
}

impl Upkeep {
    /// The record of a question to `model` (as [`normalize_run_model`] gives one), asked at `time`.
    pub fn background_run(self: &Arc<Self>, label: Label<'_>, model: Value, time: i64) -> Arc<BackgroundRun> {
        let billing = billing_of(BillingFacts { provider: model.text("provider"), ..BillingFacts::default() }).as_str();
        let mut usage = json!({});
        if let Some(id) = model.filled("model") {
            usage.put("model", id);
        }
        for key in ["input", "output", "cacheRead", "cacheWrite"] {
            usage.put(key, 0);
        }
        usage.put("billing", billing);
        let run = json!({
            "id": label.id,
            "botId": label.bot_id,
            "upkeep": label.upkeep,
            "title": label.title,
            "trigger": "upkeep",
            "model": model,
            "time": time,
            "status": "Running",
            "usage": usage,
        });
        Arc::new(BackgroundRun {
            upkeep: Arc::downgrade(self),
            run: Mutex::new(Run::from_map(run.as_object().cloned().unwrap_or_default())),
            sent: AtomicBool::new(false),
            told: AtomicBool::new(false),
            over: AtomicBool::new(false),
        })
    }

    /// Ends the runs whose prompt went out and that nothing has saved (`close()`): the workspace saves
    /// for the last time right after this, before the stopped sessions settle.
    pub(super) fn save_cut_off_runs(&self) {
        let sent = std::mem::take(&mut *self.sent.lock());
        let closing = Error::new("Botkins is closing.");
        for run in sent {
            // A full disk must not keep the workspace from closing.
            if let Err(error) = run.finish(Some(Failure { error: &closing, stopped: true, setup: false })) {
                tracing::warn!("Upkeep could not save a run: {error}");
            }
        }
    }
}

struct Listener(Arc<BackgroundRun>);

impl Heard for Listener {
    fn sending(&self) {
        self.0.sent.store(true, Ordering::SeqCst);
        if let Some(upkeep) = self.0.upkeep.upgrade() {
            upkeep.sent.lock().push(self.0.clone());
        }
    }

    fn usage(&self, data: &Value, agent: Option<&str>) {
        self.0.count(data, agent);
    }
}

impl BackgroundRun {
    /// What [`bk_core::Ask::heard`] is given, so that the run knows the question went out and what it used.
    pub fn listener(self: &Arc<Self>) -> Arc<dyn Heard> {
        Arc::new(Listener(self.clone()))
    }

    /// Whether the prompt went out: from there on it may cost.
    pub fn was_sent(&self) -> bool {
        self.sent.load(Ordering::SeqCst)
    }

    /// The question is over. Counts what only the reply told, and nothing its session says from now on.
    pub fn answered(&self, reply: Option<&Reply>) {
        if let Some(reply) = reply.filter(|_| !self.told.load(Ordering::SeqCst)) {
            for usage in &reply.usage {
                self.count(usage, None);
            }
        }
        self.over.store(true, Ordering::SeqCst);
    }

    /// Adds one `assistant.usage` of the run's own session, priced and billed (`recordRunUsage`).
    fn count(&self, data: &Value, agent: Option<&str>) {
        if self.over.load(Ordering::SeqCst) || !data.is_object() {
            return;
        }
        self.told.store(true, Ordering::SeqCst);
        let mut held = self.run.lock();
        let run = &mut *held;
        let mut data = data.clone();
        let named = run.model.as_ref().map_or(Value::Null, |model| model.at("model").clone());
        if !data.truthy("model") && bk_base::json::truthy(&named) {
            data.put("model", named);
        }
        if data.truthy("model") {
            let id = data.at("model").clone();
            for part in [&mut run.usage, &mut run.model].into_iter().flatten() {
                if !part.truthy("model") {
                    part.insert("model".into(), id.clone());
                }
            }
        }
        // Its own session, so a plan's speed is never read from another chat's request.
        bk_talk::canvas::record_canvas(run, None, None, "assistant.usage", &data, agent);
        // A close ends and saves the run first. What its session still reports belongs to it.
        if run.finished.is_some()
            && let Some(ws) = self.upkeep.upgrade().and_then(|upkeep| upkeep.workspace().ok())
            && let Some(saved) = ws.write().run_mut(&run.id)
        {
            *saved = run.clone();
        }
    }

    /// Finishes the run and saves it where Usage reads it, `failure` ending it as failed or stopped.
    /// Gives its API price. Only the first call counts: a close can end a run before its own reply or
    /// error arrives.
    pub fn finish(self: &Arc<Self>, failure: Option<Failure<'_>>) -> Result<f64> {
        let Some(upkeep) = self.upkeep.upgrade() else { return Err(Error::new("The workspace is closed.")) };
        upkeep.sent.lock().retain(|run| !Arc::ptr_eq(run, self));
        let mut run = self.run.lock();
        if run.finished.is_some() {
            return Ok(run_api_cost(&run).unwrap_or(0.0));
        }
        match failure {
            None => run.status = "Done".into(),
            Some(Failure { error, stopped, setup }) => {
                let reason = if stopped { "cancelled" } else { upkeep_failure(&error_value(error), setup) };
                run.ending = Some(if stopped { "stopped" } else { "failed" }.into());
                run.status = if stopped { "Stopped" } else { "Failed" }.into();
                run.extra.insert("reason".into(), reason.into());
                run.detail = Some(failure_words(reason).unwrap_or_default().to_owned());
            }
        }
        let at = upkeep.now();
        run.finished = Some(at);
        let cost = run_api_cost(&run).unwrap_or(0.0);
        // Spend first: the day's spend also counts saved runs.
        if cost > 0.0 {
            upkeep.record_spend(run.bot_id.as_deref(), cost, at)?;
        }
        upkeep.workspace()?.write().add_run(run.clone());
        Ok(cost)
    }

    /// Why the run ended, when it failed.
    pub fn reason(&self) -> Option<String> {
        self.run.lock().extra.text("reason").map(str::to_owned)
    }

    /// The run as it is now.
    pub fn view(&self) -> Value {
        serde_json::to_value(&*self.run.lock()).unwrap_or(Value::Null)
    }
}
