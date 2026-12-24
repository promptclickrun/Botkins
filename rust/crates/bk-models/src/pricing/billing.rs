//! Who pays for a turn (`pricing/index.mjs`: Billing) and what the gateway really used (`SpeedLedger`).

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex, MutexGuard, PoisonError},
};

use super::{pricer::speed_of, table::Speed};
use crate::{model_ids::bare, util::normal};

/// Billing kinds of a turn. Totals of different kinds are never added into one spend.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Billing {
    Plan,
    Api,
    Credits,
    Local,
    /// No provider is named, so nobody can say who paid.
    Unknown,
}

/// Every kind, in the order the reports list them (the JavaScript `BILLING`).
pub const BILLING: [Billing; 5] = [Billing::Plan, Billing::Api, Billing::Credits, Billing::Local, Billing::Unknown];

impl Billing {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Api => "api",
            Self::Credits => "credits",
            Self::Local => "local",
            Self::Unknown => "unknown",
        }
    }
}

/// What a provider knows about how it is paid.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProviderBilling {
    /// Claude Code or Codex is signed in with an API key rather than a plan.
    pub metered: bool,
    /// A key provider's endpoint is this computer or the private network (Ollama, llama.cpp).
    pub local: bool,
}

static HINTS: LazyLock<Mutex<HashMap<String, ProviderBilling>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn hints() -> MutexGuard<'static, HashMap<String, ProviderBilling>> {
    HINTS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Says how a provider is paid, for the turns of any harness that runs its models. Each provider
/// sets its own when it reads its sign-in or settings. A hint with neither flag clears it.
pub fn set_provider_billing(provider: &str, hint: ProviderBilling) {
    if hint.metered || hint.local {
        hints().insert(provider.to_owned(), hint);
    } else {
        hints().remove(provider);
    }
}

/// What decides the billing kind of a turn.
#[derive(Clone, Copy, Debug, Default)]
pub struct BillingFacts<'a> {
    /// The model's provider id (`run.model.provider`): "claude", "codex", "copilot", "openrouter", ...
    pub provider: Option<&'a str>,
    /// The provider program says it is on a key, not a plan.
    pub metered: bool,
    /// The model runs on this computer or the private network.
    pub local: bool,
    /// The Copilot runtime reported AI credits for the request.
    pub credits: bool,
}

/// The billing kind of a turn, from who ran it and on what. A plan turn stays "plan" whichever
/// harness runs it, the Copilot one through the gateway included. Without a provider nobody can say
/// who paid: "unknown", never "api", which would show it as spend.
pub fn billing_of(facts: BillingFacts) -> Billing {
    let hint = facts.provider.and_then(|provider| hints().get(provider).copied());
    if facts.local || hint.is_some_and(|hint| hint.local) {
        return Billing::Local;
    }
    let metered = facts.metered || hint.is_some_and(|hint| hint.metered);
    let plan = matches!(facts.provider, Some("codex" | "claude"));
    // Credits are only GitHub's for its own models; a plan's request the runtime sent on is the plan's.
    if facts.provider == Some("copilot") || (facts.credits && !plan) {
        return Billing::Credits;
    }
    if plan {
        return if metered { Billing::Api } else { Billing::Plan };
    }
    if facts.provider.is_some_and(|provider| !provider.is_empty()) { Billing::Api } else { Billing::Unknown }
}

/// One request the gateway saw.
#[derive(Clone, Debug, Default)]
pub struct Seen<'a> {
    pub provider: &'a str,
    /// The model as sent.
    pub model: &'a str,
    pub session: Option<&'a str>,
    pub speed: Option<&'a str>,
    /// The model that really answered.
    pub resolved: Option<&'a str>,
}

#[derive(Clone, Debug)]
struct Entry {
    provider: String,
    model: String,
    session: Option<String>,
    speed: Option<Speed>,
    resolved: Option<String>,
    at: i64,
}

/// What the ledger knows of a request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Used {
    pub speed: Option<Speed>,
    pub model: Option<String>,
}

/// What the gateway learned about a plan's requests that the harness can't see: the model a plan
/// really ran (Claude Code's message names it, where the harness sent `opus`) and the speed tier it
/// really got (the ChatGPT plan sends again at standard speed when it refuses a tier). Kept briefly,
/// by provider, model and the session the request named.
#[derive(Debug)]
pub struct SpeedLedger {
    keep_ms: i64,
    max: i64,
    entries: Vec<Entry>,
}

impl Default for SpeedLedger {
    /// Half an hour, at most 400 requests.
    fn default() -> Self {
        Self::new(30 * 60_000, 400)
    }
}

impl SpeedLedger {
    pub fn new(keep_ms: i64, max: i64) -> Self {
        Self { keep_ms, max, entries: Vec::new() }
    }

    /// How many requests it holds.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Notes one request, `now` being its time.
    pub fn record(&mut self, seen: &Seen, now: i64) {
        self.entries.retain(|entry| now - entry.at < self.keep_ms);
        // `slice(-(max - 1))`: with a maximum of one that is `slice(-0)`, which keeps everything.
        let start = 1 - self.max;
        let from = if start < 0 { self.entries.len().saturating_sub(start.unsigned_abs() as usize) } else { (start as usize).min(self.entries.len()) };
        self.entries.drain(..from);
        self.entries.push(Entry {
            provider: seen.provider.to_owned(),
            model: bare(&normal(seen.model)),
            session: seen.session.filter(|session| !session.is_empty()).map(str::to_owned),
            speed: seen.speed.and_then(speed_of),
            resolved: seen.resolved.filter(|resolved| !resolved.is_empty()).map(str::to_owned),
            at: now,
        });
    }

    /// The latest request of this provider and model since `since`, matching the session when both
    /// name one; nothing when the gateway saw none.
    pub fn used(&self, provider: &str, model: &str, session: Option<&str>, since: i64) -> Option<Used> {
        let name = bare(&normal(model));
        for entry in self.entries.iter().rev() {
            if entry.at < since {
                break;
            }
            if entry.provider != provider || entry.model != name {
                continue;
            }
            if let (Some(own), Some(asked)) = (&entry.session, session.filter(|session| !session.is_empty()))
                && own != asked
            {
                continue;
            }
            return Some(Used { speed: entry.speed, model: entry.resolved.clone() });
        }
        None
    }
}

static LEDGER: LazyLock<Mutex<SpeedLedger>> = LazyLock::new(|| Mutex::new(SpeedLedger::default()));

/// The one ledger the gateway writes and the run recorder reads.
pub fn speed_ledger() -> MutexGuard<'static, SpeedLedger> {
    LEDGER.lock().unwrap_or_else(PoisonError::into_inner)
}
