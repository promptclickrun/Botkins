//! Moving a turn to a backup model when its own model can't answer, and remembering which models can't
//! (`providers/failover.mjs`). This file only decides and keeps the ledger.
//!
//! - Two kinds of trouble count. A quota or rate limit ("quota") holds that model for up to 6 hours by default. A
//!   sign-in that expired, was revoked or is gone ("signed_out") holds the whole provider for 24 hours, and for 30
//!   days when it happens again with no good turn or sign-in in between. A rate limit is never read as a sign-out.
//! - The ledger is a small JSON file written atomically, read again on start, so a restart doesn't send the next turn
//!   straight back into a provider that just ran out.
//! - A backup is used only when one is set, when it isn't held itself, and when it can do what this turn uses.
//! - The backup gets only the thinking level and fast mode its own catalog entry offers.
//!
//! The clock is an argument of every call that needs it: `now` in ms.

use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Error, Json, Map, Result, Value, js, json::number, json::truthy, time};
use indexmap::IndexMap;
use regex::Regex;

use crate::{
    content_filter::is_content_filter_error,
    util::{ascii_lower, ascii_regex, finite},
};

/// The id of this kind of failover.
pub const MODEL_FAILOVER: &str = "model-failover-v1";
const HOUR: i64 = 60 * 60 * 1000;
/// How long a quota holds a model.
pub const QUOTA_HOLD_MS: i64 = 6 * HOUR;
// A Claude rejection can apply to a single request. Without a reported reset give the endpoint a short rest, not a
// six-hour outage across all of the person's chats.
const CLAUDE_BACKOFF_MS: i64 = 60_000;
/// How long a sign-out holds a provider.
pub const SIGNED_OUT_HOLD_MS: i64 = 24 * HOUR;
/// How long a repeated sign-out holds it.
pub const SIGNED_OUT_STRETCH_MS: i64 = 30 * 24 * HOUR;
/// A sign-out entry is remembered this long after it ends, to tell a repeat from a first one.
const FORGET_AFTER_MS: i64 = SIGNED_OUT_STRETCH_MS;
const MAX_ENTRIES: usize = 200;

// ── What went wrong ─────────────────────────────────────────────────────────────────────────────

// All the patterns are written in lower case and tried on lower-cased text (see `ascii_regex`).
const WORD: &str = "(?-u:\\b)";

static QUOTA_WORDS: LazyLock<Regex> = LazyLock::new(|| {
    ascii_regex(
        &[
            format!("{WORD}429{WORD}"),
            format!("rate[-_ ]?limit(?:ed|s)?{WORD}"),
            "too many requests".to_owned(),
            "insufficient[-_ ]quota".to_owned(),
            "quota (?:exceeded|exhausted|reached)".to_owned(),
            "exceeded (?:your|the) (?:current )?(?:quota|usage|limit|rate)".to_owned(),
            "usage limit".to_owned(),
            "(?:you(?:'ve| have)|has) (?:hit|reached) (?:your|the|its) (?:usage |rate |weekly |monthly |daily |session )?limit".to_owned(),
            "out of (?:credits|premium requests)".to_owned(),
            "premium (?:request|model) (?:quota|limit|allowance)".to_owned(),
            "resource[-_ ]exhausted".to_owned(),
        ]
        .join("|"),
    )
});
static QUOTA_CODES: LazyLock<Regex> = LazyLock::new(|| {
    ascii_regex("^(?:rate_limit(?:_error|_exceeded)?|insufficient_quota|quota_exceeded|resource_exhausted|too_many_requests|usage_limit(?:_reached)?)$")
});

static SIGNED_OUT_WORDS: LazyLock<Regex> = LazyLock::new(|| {
    ascii_regex(
        &[
            format!("{WORD}401{WORD}"),
            "unauthori[sz]ed".to_owned(),
            "authentication[_ ](?:error|failed|required)".to_owned(),
            "not (?:signed|logged) in".to_owned(),
            "isn't signed in".to_owned(),
            "sign(?:ed)? (?:in|out) (?:again|first)".to_owned(),
            "please run /login".to_owned(),
            "invalid (?:api[-_ ]?key|x-api-key|token|credentials|bearer)".to_owned(),
            "(?:token|session|credentials?|sign[- ]in|oauth token|refresh token) (?:has |have )?(?:expired|been revoked|was revoked|is revoked|is no longer valid)".to_owned(),
            "revoked".to_owned(),
            "signed out".to_owned(),
        ]
        .join("|"),
    )
});
static SIGNED_OUT_CODES: LazyLock<Regex> =
    LazyLock::new(|| ascii_regex("^(?:authentication_error|unauthorized|invalid_api_key|token_expired|auth_expired|not_authenticated|signed_out|needs-auth)$"));
static CLAUDE_BILLING_WORDS: LazyLock<Regex> =
    LazyLock::new(|| ascii_regex("billing_error|credits_required|out of (?:extra usage|credits)|credit balance is too low|extra usage (?:limit|is disabled)"));
static ABORT_CODES: LazyLock<Regex> = LazyLock::new(|| ascii_regex("^(?:abort(?:ed)?|stopped|cancell?ed)$"));
static ABORT_WORDS: LazyLock<Regex> = LazyLock::new(|| ascii_regex(&format!("{WORD}(?:aborted|was stopped|cancell?ed by the user){WORD}")));
static TOO_LARGE_CODES: LazyLock<Regex> = LazyLock::new(|| ascii_regex("request_too_large|payload_too_large|entity_too_large"));
static TOO_LARGE_WORDS: LazyLock<Regex> =
    LazyLock::new(|| ascii_regex("request entity too large|payload too large|content too large|request_too_large|the request is too large"));
static IMAGE: LazyLock<Regex> = LazyLock::new(|| ascii_regex("\\.(?:png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$"));

fn found(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(&ascii_lower(text))
}

/// What an error says of itself: its status (NaN when it has none), its codes and its words.
struct Fields {
    status: f64,
    codes: Vec<String>,
    text: String,
}

fn fields_of(error: &Value) -> Fields {
    let data = error.at("data");
    // `a ?? b ?? ...`: the first that is not null.
    let first = |values: &[&Value]| values.iter().copied().find(|value| !value.is_null()).map(js::to_number).unwrap_or(f64::NAN);
    let status = first(&[error.at("status"), error.at("statusCode"), data.at("status"), data.at("statusCode")]);
    let codes = [
        error.at("code"),
        error.at("type"),
        data.at("code"),
        data.at("type"),
        data.at("errorType"),
        data.at("errorCode"),
        data.at("providerErrorCode"),
        data.at("providerErrorType"),
    ]
    .iter()
    .filter_map(|value| value.as_str().map(str::to_owned))
    .collect();
    let nested = if data.at("error").is_string() { data.at("error") } else { data.at("error").at("message") };
    let own = if error.is_string() { error } else { &Value::Null };
    let text = [error.at("message"), data.at("message"), nested, own]
        .iter()
        .filter_map(|value| value.as_str().filter(|text| !text.is_empty()))
        .collect::<Vec<_>>()
        .join(" \n ");
    Fields { status, codes, text }
}

/// What kind of hold an error earns: "quota", "signed_out", or none for anything else. A content filter is never
/// either, and a rate limit is always "quota", whatever else its words say.
pub fn hold_kind_of(error: &Value, provider: Option<&str>) -> Option<&'static str> {
    if !truthy(error) || is_content_filter_error(error) {
        return None;
    }
    let Fields { status, codes, text } = fields_of(error);
    // A charge for extra usage can be refused while the Claude subscription has room. Gateways sometimes forward only
    // the text of that failure, including "usage limit".
    if provider == Some("claude")
        && (status == 402.0 || codes.iter().any(|code| code == "billing_error" || code == "credits_required") || found(&CLAUDE_BILLING_WORDS, &text))
    {
        return None;
    }
    if status == 429.0 || codes.iter().any(|code| found(&QUOTA_CODES, code)) || found(&QUOTA_WORDS, &text) {
        return Some("quota");
    }
    if status == 401.0 || codes.iter().any(|code| found(&SIGNED_OUT_CODES, code)) || found(&SIGNED_OUT_WORDS, &text) {
        return Some("signed_out");
    }
    None
}

// ── The ledger ──────────────────────────────────────────────────────────────────────────────────

/// `String(value ?? "")` of a field of a choice.
fn named(choice: &Value, key: &str) -> String {
    let value = choice.at(key);
    if value.is_null() { String::new() } else { js::string(value) }
}

/// The ledger key: a quota holds one model of a provider, a sign-out the whole provider.
pub fn hold_key(kind: &str, choice: &Value) -> String {
    if kind == "signed_out" {
        format!("provider:{}", named(choice, "provider"))
    } else {
        format!("model:{}/{}", named(choice, "provider"), named(choice, "model"))
    }
}

fn valid_entry(entry: &Value) -> bool {
    entry.is_object()
        && matches!(entry.text("kind"), Some("quota" | "signed_out"))
        && entry.at("key").is_string()
        && finite(entry.at("since")).is_some()
        && finite(entry.at("until")).is_some()
        && entry.at("provider").is_string()
}

fn until_of(entry: &Value) -> f64 {
    entry.number("until").unwrap_or(0.0)
}

fn since_of(entry: &Value) -> f64 {
    entry.number("since").unwrap_or(0.0)
}

/// The holds on this computer, kept in one file. Nothing here fails on a damaged file: it starts empty and writes a
/// good one the next time something changes.
pub struct ModelHolds {
    file: Option<PathBuf>,
    entries: IndexMap<String, Value>,
    on_change: Option<Box<dyn Fn() + Send + Sync>>,
}

impl ModelHolds {
    /// Opens the ledger in `file` (none keeps it in memory only). `on_change` hears of each write.
    pub fn open(file: Option<&Path>, now: i64, on_change: Option<Box<dyn Fn() + Send + Sync>>) -> Self {
        let mut holds = Self { file: file.map(Path::to_owned), entries: IndexMap::new(), on_change };
        holds.load(now);
        holds
    }

    /// Reads the file again.
    pub fn load(&mut self, now: i64) {
        self.entries.clear();
        let Some(file) = self.file.clone().filter(|file| file.exists()) else { return };
        if let Some(saved) = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
            for mut entry in saved.list("holds").iter().filter(|entry| valid_entry(entry)).cloned() {
                // Older versions persisted six hours for every Claude 429, including billing errors.
                if entry.text("provider") == Some("claude") && entry.text("kind") == Some("quota") && !truthy(entry.at("resetAt")) {
                    let until = until_of(&entry).min(since_of(&entry) + CLAUDE_BACKOFF_MS as f64);
                    if let Some(map) = entry.as_object_mut() {
                        map.insert("until".into(), number(until));
                    }
                }
                if let Some(key) = entry.text("key").map(str::to_owned) {
                    self.entries.insert(key, entry);
                }
            }
        }
        self.prune(now);
    }

    fn save(&self) -> Result<()> {
        let Some(file) = &self.file else { return Ok(()) };
        if let Some(folder) = file.parent().filter(|folder| !folder.as_os_str().is_empty()) {
            std::fs::create_dir_all(folder)?;
        }
        let mut document = Map::new();
        document.insert("version".into(), 1.into());
        document.insert("holds".into(), Value::Array(self.entries.values().cloned().collect()));
        let text = format!("{}\n", js::stringify_indented(&Value::Object(document), 2));
        crate::pricing::atomic::write_atomic(file, text.as_bytes())?;
        if let Some(changed) = &self.on_change {
            changed();
        }
        Ok(())
    }

    /// How many holds the ledger keeps, over or not.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether the ledger keeps none.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Drops what is over, and the oldest past the limit. True when something went.
    fn prune(&mut self, now: i64) -> bool {
        let before = self.entries.len();
        let now = now as f64;
        self.entries
            .retain(|_, entry| if entry.text("kind") == Some("quota") { until_of(entry) > now } else { until_of(entry) + FORGET_AFTER_MS as f64 > now });
        let mut changed = self.entries.len() != before;
        while self.entries.len() > MAX_ENTRIES {
            let Some(oldest) = self.entries.iter().min_by(|a, b| since_of(a.1).total_cmp(&since_of(b.1))).map(|(key, _)| key.clone()) else { break };
            self.entries.shift_remove(&oldest);
            changed = true;
        }
        changed
    }

    /// Records that `choice` failed with a hold of `kind`. A sign-out holds 24 hours, or 30 days when the provider
    /// was signed out before and nothing worked since. Gives the entry, or none for a kind or choice that can't be held.
    pub fn record(&mut self, kind: &str, choice: &Value, reason: Option<&str>, reset_at: Option<f64>, now: i64) -> Result<Option<Value>> {
        if !matches!(kind, "quota" | "signed_out") || !truthy(choice.at("provider")) {
            return Ok(None);
        }
        self.prune(now);
        let key = hold_key(kind, choice);
        let before = self.entries.get(&key);
        let strikes = before.and_then(|entry| entry.number("strikes")).unwrap_or(0.0) + 1.0;
        let mut entry = Map::new();
        entry.insert("kind".into(), kind.into());
        entry.insert("key".into(), key.clone().into());
        entry.insert("provider".into(), choice.at("provider").clone());
        if kind == "quota" {
            if let Some(model) = choice.get("model") {
                entry.insert("model".into(), model.clone());
            }
            entry.insert("since".into(), now.into());
            entry.insert("until".into(), (now + QUOTA_HOLD_MS).into());
            entry.insert("strikes".into(), number(strikes));
            if choice.text("provider") == Some("claude") {
                match reset_at.filter(|at| at.is_finite() && *at > now as f64) {
                    Some(at) => {
                        entry.insert("until".into(), number(at));
                        entry.insert("resetAt".into(), number(at));
                    }
                    None => {
                        entry.insert("until".into(), (now + CLAUDE_BACKOFF_MS).into());
                    }
                }
            }
        } else {
            let repeat = before.is_some();
            entry.insert("since".into(), now.into());
            entry.insert("until".into(), (now + if repeat { SIGNED_OUT_STRETCH_MS } else { SIGNED_OUT_HOLD_MS }).into());
            entry.insert("strikes".into(), number(strikes));
            if repeat {
                entry.insert("stretched".into(), true.into());
            }
        }
        if let Some(reason) = reason.filter(|reason| !reason.is_empty()) {
            entry.insert("reason".into(), js::head(reason, 300).into());
        }
        let entry = Value::Object(entry);
        self.entries.insert(key, entry.clone());
        self.save()?;
        Ok(Some(entry))
    }

    /// The active hold on `choice`, its provider's sign-out first, or none.
    pub fn held_for(&self, choice: &Value, now: i64) -> Option<Value> {
        if !truthy(choice.at("provider")) {
            return None;
        }
        [hold_key("signed_out", choice), hold_key("quota", choice)]
            .iter()
            .find_map(|key| self.entries.get(key).filter(|entry| until_of(entry) > now as f64).cloned())
    }

    /// Every active hold, soonest to end first.
    pub fn list(&mut self, now: i64) -> Result<Vec<Value>> {
        if self.prune(now) {
            self.save()?;
        }
        let mut held: Vec<Value> = self.entries.values().filter(|entry| until_of(entry) > now as f64).cloned().collect();
        held.sort_by(|a, b| until_of(a).total_cmp(&until_of(b)));
        Ok(held)
    }

    /// A turn on `choice` went well: its model's quota hold and its provider's sign-out are over.
    pub fn succeeded(&mut self, choice: &Value) -> Result<bool> {
        if !truthy(choice.at("provider")) {
            return Ok(false);
        }
        let mut changed = false;
        for key in [hold_key("signed_out", choice), hold_key("quota", choice)] {
            changed |= self.entries.shift_remove(&key).is_some();
        }
        if changed {
            self.save()?;
        }
        Ok(changed)
    }

    /// The person signed in to `provider` again: its sign-out hold, and the memory of it, are gone.
    pub fn signed_in(&mut self, provider: &str) -> Result<bool> {
        if self.entries.shift_remove(&format!("provider:{provider}")).is_none() {
            return Ok(false);
        }
        self.save()?;
        Ok(true)
    }

    /// Clears active quota holds for `provider` (for example after redeeming a banked reset), leaving sign-out holds
    /// and other providers' holds intact.
    pub fn clear_provider_quota(&mut self, provider: &str) -> Result<bool> {
        if provider.is_empty() {
            return Ok(false);
        }
        let before = self.entries.len();
        self.entries.retain(|_, entry| !(entry.text("kind") == Some("quota") && entry.text("provider") == Some(provider)));
        let changed = self.entries.len() != before;
        if changed {
            self.save()?;
        }
        Ok(changed)
    }

    /// Clears one hold by its key (Settings, the phone, `botkins models holds --clear`).
    pub fn clear(&mut self, key: &str, now: i64) -> Result<Vec<Value>> {
        if self.entries.shift_remove(key).is_none() {
            return Err(Error::new(format!("There is no hold {key}.")));
        }
        self.save()?;
        self.list(now)
    }
}

// ── Recent health ───────────────────────────────────────────────────────────────────────────────

/// How many recent outcomes a model keeps.
pub const HEALTH_WINDOW: usize = 20;
/// How long an outcome counts.
pub const HEALTH_MAX_AGE_MS: i64 = 30 * 60 * 1000;
/// A model is unhealthy at this error rate or more, over at least `HEALTH_MIN_SAMPLES` recent outcomes.
pub const HEALTH_ERROR_RATE: f64 = 0.5;
/// The fewest outcomes that can say a model is unhealthy.
pub const HEALTH_MIN_SAMPLES: usize = 3;

/// Whether a failed turn or leg says something about its model's health. A stop, a content filter, a request too
/// large to send and a turn that was superseded say nothing about the model, so they never count.
pub fn health_failure(error: &Value) -> bool {
    if !truthy(error) || is_content_filter_error(error) || is_request_too_large(error) {
        return false;
    }
    let Fields { codes, text, .. } = fields_of(error);
    if codes.iter().any(|code| found(&ABORT_CODES, code)) {
        return false;
    }
    !found(&ABORT_WORDS, &text)
}

/// Whether an error says the request was too large to send (HTTP 413, a request_too_large code, or the words).
pub fn is_request_too_large(error: &Value) -> bool {
    if !truthy(error) {
        return false;
    }
    let data = error.at("data");
    let status = [error.at("status"), error.at("statusCode"), data.at("status"), data.at("statusCode")].into_iter().find(|value| !value.is_null());
    if status.is_some_and(|status| js::string(status) == "413") {
        return true;
    }
    let code = [error.at("code"), error.at("type"), data.at("code"), data.at("errorType")]
        .into_iter()
        .find(|value| !value.is_null())
        .map(js::string)
        .unwrap_or_default();
    if found(&TOO_LARGE_CODES, &code) {
        return true;
    }
    let text = [error.at("message"), data.at("message"), data.at("error")].iter().filter_map(|value| value.as_str()).collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return false;
    }
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| ascii_regex(&format!("{WORD}413{WORD}")));
    NUMBER.is_match(&text) || found(&TOO_LARGE_WORDS, &text)
}

/// What the recent outcomes of a model say.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HealthStats {
    pub samples: usize,
    pub failures: usize,
    pub rate: f64,
}

/// Why a model is unhealthy.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Unhealthy {
    /// The failure rate, to two decimals.
    pub rate: f64,
    pub samples: usize,
}

impl Unhealthy {
    /// As the JavaScript gives it: `{ reason: "error-rate", rate, samples }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("reason".into(), "error-rate".into());
        out.insert("rate".into(), number(self.rate));
        out.insert("samples".into(), self.samples.into());
        Value::Object(out)
    }
}

/// How `ModelHealth` judges.
#[derive(Clone, Copy, Debug)]
pub struct HealthRules {
    pub window: usize,
    pub max_age_ms: i64,
    pub error_rate: f64,
    pub min_samples: usize,
}

impl Default for HealthRules {
    fn default() -> Self {
        Self { window: HEALTH_WINDOW, max_age_ms: HEALTH_MAX_AGE_MS, error_rate: HEALTH_ERROR_RATE, min_samples: HEALTH_MIN_SAMPLES }
    }
}

/// Recent outcomes per model (`provider/model`), in memory only: a sliding window of the last turns and router legs
/// that ran on it, none older than the age limit. It sits beside [`ModelHolds`]: a hold says a model can't answer at
/// all (quota, sign-out); health says it has been failing lately (errors, timeouts, broken replies). Botkins Router
/// reads `unhealthy` before it issues a plan.
#[derive(Debug, Default)]
pub struct ModelHealth {
    rules: HealthRules,
    outcomes: IndexMap<String, Vec<(i64, bool)>>,
}

impl ModelHealth {
    pub fn new(rules: HealthRules) -> Self {
        Self { rules, outcomes: IndexMap::new() }
    }

    fn key(choice: &Value) -> Option<String> {
        (truthy(choice.at("provider")) && truthy(choice.at("model")))
            .then(|| format!("{}/{}", js::string(choice.at("provider")), js::string(choice.at("model"))))
    }

    /// How many models have outcomes kept.
    pub fn models(&self) -> usize {
        self.outcomes.len()
    }

    /// Records one outcome of a turn or leg on `choice`: `ok` for a good answer, not for a failure.
    pub fn record(&mut self, choice: &Value, ok: bool, now: i64) {
        let Some(key) = Self::key(choice) else { return };
        let list = self.outcomes.entry(key).or_default();
        list.push((now, ok));
        if list.len() > self.rules.window {
            list.drain(..list.len() - self.rules.window);
        }
        if self.outcomes.len() > MAX_ENTRIES {
            self.outcomes.shift_remove_index(0);
        }
    }

    /// The samples, failures and failure rate over the recent window (rate 0 with no samples).
    pub fn stats(&self, choice: &Value, now: i64) -> HealthStats {
        let since = now - self.rules.max_age_ms;
        let recent: Vec<&(i64, bool)> =
            Self::key(choice).and_then(|key| self.outcomes.get(&key)).map(|list| list.iter().filter(|(at, _)| *at >= since).collect()).unwrap_or_default();
        let failures = recent.iter().filter(|(_, ok)| !ok).count();
        HealthStats { samples: recent.len(), failures, rate: if recent.is_empty() { 0.0 } else { failures as f64 / recent.len() as f64 } }
    }

    /// Why `choice` is unhealthy, or none when it is fine or too new to say.
    pub fn unhealthy(&self, choice: &Value, now: i64) -> Option<Unhealthy> {
        let stats = self.stats(choice, now);
        (stats.samples >= self.rules.min_samples && stats.rate >= self.rules.error_rate)
            .then(|| Unhealthy { rate: js::round(stats.rate * 100.0) / 100.0, samples: stats.samples })
    }
}

// ── The backup ──────────────────────────────────────────────────────────────────────────────────

/// Same model on the same provider.
pub fn same_choice(a: &Value, b: &Value) -> bool {
    // `(a.provider ?? "") === (b.provider ?? "")`: a provider that is not a text is not the same as its text.
    let provider = |choice: &Value| if choice.at("provider").is_null() { Value::String(String::new()) } else { choice.at("provider").clone() };
    truthy(a) && truthy(b) && a.get("model") == b.get("model") && provider(a) == provider(b)
}

/// The first of `values` that is not null.
fn either<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if first.is_null() { second } else { first }
}

/// The backup's selection: its model, provider and source, with only the thinking level and fast mode that its own
/// catalog entry offers. The first model's own levels are never carried over unchecked.
pub fn normalize_backup(backup: &Value, offered: &Value, reasoning_effort: &Value, fast_mode: &Value) -> Value {
    let want_effort = either(backup.at("reasoningEffort"), reasoning_effort);
    let want_fast = either(backup.at("fastMode"), fast_mode);
    let mut out = Map::new();
    if let Some(model) = backup.get("model") {
        out.insert("model".into(), model.clone());
    }
    for key in ["provider", "source"] {
        let value = either(offered.at(key), backup.at(key));
        if truthy(value) {
            out.insert(key.into(), value.clone());
        }
    }
    if truthy(want_effort) && offered.at("efforts").as_array().is_some_and(|list| list.iter().any(|each| each == want_effort)) {
        out.insert("reasoningEffort".into(), want_effort.clone());
    }
    if truthy(want_fast) && want_fast.as_str() != Some("off") && truthy(offered.at("fastModes").at(&js::string(want_fast))) {
        out.insert("fastMode".into(), want_fast.clone());
    }
    Value::Object(out)
}

/// Whether a turn's attachments hold a picture.
pub fn has_images(attachments: &Value) -> bool {
    attachments.as_array().is_some_and(|list| {
        list.iter().any(|each| {
            if !truthy(each) || each.text("kind") == Some("directory") {
                return false;
            }
            let kind = js::string(either(either(each.at("mime"), each.at("type")), &Value::String(String::new())));
            let path = js::string(either(either(each.at("path"), each.at("name")), &Value::String(String::new())));
            kind.starts_with("image/") || found(&IMAGE, &path)
        })
    })
}

/// What a turn really uses.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Needs {
    pub tools: bool,
    pub browser: bool,
    pub computer: bool,
    pub mcp_servers: Vec<Value>,
    pub files: bool,
    pub images: bool,
}

impl Needs {
    /// As the JavaScript gives it: `{ tools, browser, computer, mcpServers, files, images }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("tools".into(), self.tools.into());
        out.insert("browser".into(), self.browser.into());
        out.insert("computer".into(), self.computer.into());
        out.insert("mcpServers".into(), Value::Array(self.mcp_servers.clone()));
        out.insert("files".into(), self.files.into());
        out.insert("images".into(), self.images.into());
        Value::Object(out)
    }

    /// What the JavaScript reads from a needs object it is given.
    pub fn from_json(needs: &Value) -> Self {
        Self {
            tools: truthy(needs.at("tools")),
            browser: truthy(needs.at("browser")),
            computer: truthy(needs.at("computer")),
            mcp_servers: needs.list("mcpServers").to_vec(),
            files: truthy(needs.at("files")),
            images: truthy(needs.at("images")),
        }
    }
}

/// What the turn really uses, from what it is offered: `tools` (the turn's own tool names, or tools with a `name`),
/// `mcpServers` (names of the servers it has), `files` (a folder to work in; on unless said otherwise), `images`.
pub fn turn_needs(tools: &[Value], mcp_servers: &[Value], files: Option<&Value>, images: &Value) -> Needs {
    let names: Vec<String> =
        tools.iter().map(|tool| if tool.is_string() { tool } else { tool.at("name") }).filter(|name| truthy(name)).map(js::string).collect();
    let mut unique: Vec<Value> = Vec::new();
    for server in mcp_servers {
        if !unique.contains(server) {
            unique.push(server.clone());
        }
    }
    Needs {
        tools: !names.is_empty() || !mcp_servers.is_empty(),
        browser: names.iter().any(|name| name.starts_with("browser_")),
        computer: names.iter().any(|name| name.starts_with("computer_")),
        mcp_servers: unique,
        files: files.is_none_or(truthy),
        images: truthy(images),
    }
}

/// Whether the backup can do what the turn uses.
#[derive(Clone, Debug, PartialEq)]
pub struct Parity {
    pub ok: bool,
    pub missing: Vec<String>,
    /// Why not, in a sentence.
    pub message: Option<String>,
}

impl Parity {
    /// As the JavaScript gives it: `{ ok, missing }`, and `message` when the backup can't stand in.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("ok".into(), self.ok.into());
        out.insert("missing".into(), Value::Array(self.missing.iter().cloned().map(Value::String).collect()));
        if let Some(message) = &self.message {
            out.insert("message".into(), message.clone().into());
        }
        Value::Object(out)
    }
}

fn join_words(words: &[String]) -> String {
    match words.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => words.join(""),
    }
}

/// Whether `offered` (the backup's catalog entry) on `runner` (the provider that runs it) can do what `needs` says the
/// turn uses. Only what the turn uses is compared: tools it isn't given don't count. A capability a provider doesn't
/// state is taken as there; one it states as missing refuses.
pub fn capability_parity(needs: &Needs, offered: &Value, runner: &Value) -> Parity {
    let caps = runner.at("capabilities");
    let lacks = |value: &Value| value == &Value::Bool(false);
    let name = {
        let named = either(offered.at("name"), offered.at("id"));
        if named.is_null() { "The backup model".to_owned() } else { js::string(named) }
    };
    let mut missing: Vec<String> = Vec::new();
    if !truthy(offered.at("available")) {
        missing.push("it isn't available in your account".into());
    }
    if needs.tools && lacks(offered.at("tools")) {
        missing.push("tool calls".into());
    }
    if needs.files && lacks(caps.at("files")) {
        missing.push("this chat's files".into());
    }
    if !needs.mcp_servers.is_empty() && (lacks(caps.at("mcp")) || lacks(offered.at("tools"))) {
        missing.push(format!("the MCP servers {}", needs.mcp_servers.iter().map(js::string).collect::<Vec<_>>().join(", ")));
    }
    if needs.browser && (lacks(caps.at("tools")) || lacks(offered.at("tools"))) {
        missing.push("browser control".into());
    }
    if needs.computer && (lacks(caps.at("tools")) || lacks(offered.at("tools"))) {
        missing.push("computer control".into());
    }
    if needs.images && lacks(offered.at("vision")) {
        missing.push("pictures".into());
    }
    if missing.is_empty() {
        return Parity { ok: true, missing, message: None };
    }
    let message = format!("{name} can't stand in: this turn needs {}.", join_words(&missing));
    Parity { ok: false, missing, message: Some(message) }
}

/// When a hold ends, in words for a chat line ("in 6 hours", "on Dec 12"). The date is in `time_zone` (this computer's
/// when none is given).
pub fn hold_ends(until: f64, now: i64, time_zone: Option<&str>) -> String {
    let left = until - now as f64;
    if left <= 0.0 {
        return "now".into();
    }
    if left <= CLAUDE_BACKOFF_MS as f64 {
        return "within a minute".into();
    }
    let hours = js::round(left / HOUR as f64);
    if hours < 1.0 {
        return "within the hour".into();
    }
    if hours < 48.0 {
        return format!("in {} hour{}", js::number(hours), if hours == 1.0 { "" } else { "s" });
    }
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let day = time::in_zone(until.trunc() as i64, time_zone);
    format!("on {} {}", MONTHS[(day.month() as usize).saturating_sub(1).min(11)], day.day())
}
