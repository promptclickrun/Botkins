//! What a pass is: a unit of upkeep that is run on a cadence, at a quiet moment, or when asked
//! (`registerPass` of `upkeep.mjs`).

use std::sync::Arc;

use std::{future::Future, pin::Pin};

use bk_base::{Error, Result, Value};
use bk_state::{Bot, State};
use tokio_util::sync::CancellationToken;

use crate::{runner::Upkeep, staging::promote::Outcome};

/// A future that borrows from the pass or its context.
pub type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// When a pass runs by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cadence {
    QuietMoment,
    Hourly,
    Daily,
    Nightly,
    /// Only when something asks for it (a debounce, a hand).
    Other(&'static str),
}

impl Cadence {
    /// As the JavaScript names it.
    pub fn name(self) -> &'static str {
        match self {
            Self::QuietMoment => "quiet-moment",
            Self::Hourly => "hourly",
            Self::Daily => "daily",
            Self::Nightly => "nightly",
            Self::Other(name) => name,
        }
    }
}

/// What a pass is told when it runs.
pub struct Ctx {
    pub upkeep: Arc<Upkeep>,
    pub pass_id: String,
    pub bot_id: Option<String>,
    pub chat_id: Option<String>,
    pub run_id: String,
    pub window: String,
    pub scopes: Vec<&'static str>,
    pub primary_scope: String,
    /// The model, as the settings hold a choice, or none when the pass doesn't use one.
    pub model: Option<Value>,
    pub now: i64,
    pub last_run_at: i64,
    pub time_zone: String,
    pub trigger: String,
    pub force: bool,
    /// The learning epoch the run started in: a run of an older one never writes.
    pub epoch: i64,
    pub cancel: CancellationToken,
    pub(crate) cost: parking_lot::Mutex<f64>,
}

impl Ctx {
    /// A model call requested by an existing check, outside the scheduled pass queue.
    /// It still belongs to the current learning epoch and the runner's cancellation policy.
    pub fn for_call(upkeep: &Arc<Upkeep>, pass_id: &str, bot_id: Option<&str>, model: Option<Value>, cancel: CancellationToken) -> Self {
        let time_zone = upkeep.workspace().map(|ws| upkeep.time_zone(&ws.read())).unwrap_or_else(|_| bk_base::time::local_zone());
        Self {
            upkeep: upkeep.clone(),
            pass_id: pass_id.to_owned(),
            bot_id: bot_id.map(str::to_owned),
            chat_id: None,
            run_id: bk_base::uuid(),
            window: String::new(),
            scopes: if bot_id.is_some() { vec!["bot"] } else { vec!["global"] },
            primary_scope: bot_id.unwrap_or("global").to_owned(),
            model,
            now: upkeep.now(),
            last_run_at: 0,
            time_zone,
            trigger: "check".into(),
            force: false,
            epoch: upkeep.links.policy.epoch(),
            cancel,
            cost: parking_lot::Mutex::new(0.0),
        }
    }

    /// Whether the pass may still send a prompt: it was not stopped and the switches are still on.
    pub fn can_send(&self) -> bool {
        !self.cancel.is_cancelled() && self.upkeep.allowed(self.epoch, self.bot_id.as_deref(), &self.pass_id)
    }

    /// What the pass has spent so far, at list price.
    pub fn cost(&self) -> f64 {
        *self.cost.lock()
    }

    pub(crate) fn add_cost(&self, usd: f64) {
        *self.cost.lock() += usd;
    }

    /// Fails when the pass was stopped or switched off.
    pub fn check(&self) -> Result<()> {
        if self.can_send() { Ok(()) } else { Err(Error::new("Upkeep cancelled.")) }
    }
}

impl Ctx {
    /// Asks the model of this pass in a session of its own, as an auxiliary job of the workspace. Fails when the pass was stopped.
    pub async fn ask_model(&self, ask: crate::runner::ModelAsk) -> Result<crate::runner::Answer> {
        self.check()?;
        let ws = self.upkeep.workspace()?;
        let answer = ws.work.auxiliary(&self.cancel, self.upkeep.run_pass_model(self, ask)).await?;
        self.check()?;
        Ok(answer)
    }
}

/// A pass.
pub trait Pass: Send + Sync {
    fn id(&self) -> &str;
    /// "bot", "owner" or both.
    fn scopes(&self) -> &[&'static str];
    fn cadence(&self) -> Cadence;
    /// Whether it asks a model. A pass that doesn't is given none.
    fn uses_model(&self) -> bool {
        true
    }
    /// The model it asks for, when it names one.
    fn model(&self) -> Option<Value> {
        None
    }
    /// Which bots it works for.
    fn bot_filter(&self, _state: &State, _bot: &Bot) -> bool {
        true
    }
    /// Pure and local: whether there is anything to do. Never asks a model.
    fn due<'a>(&'a self, _ctx: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async { Ok(true) })
    }
    /// Does the work and gives the change set to stage, or nothing.
    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>>;
    /// Housekeeping after a promote. A failure here never undoes it.
    fn on_promoted<'a>(&'a self, _ctx: &'a Ctx, _promoted: &'a Outcome, _change_set: &'a Value) -> Fut<'a, Result<()>> {
        Box::pin(async { Ok(()) })
    }
}

/// What `due` is told.
pub struct DueCtx<'a> {
    pub upkeep: &'a Arc<Upkeep>,
    pub bot_id: Option<&'a str>,
    pub chat_id: Option<&'a str>,
    pub now: i64,
    pub time_zone: &'a str,
    pub trigger: &'a str,
    pub last_run_at: i64,
}
