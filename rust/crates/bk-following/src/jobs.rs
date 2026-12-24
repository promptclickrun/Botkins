//! The scheduler of the private checks: which watch is due, what one check decides, and the one commit that takes the decision, the
//! receipt of an alert and its post together. Follows `improvement/follow-up-jobs.mjs`.
//!
//! It owns no timer, chat projection, learning consent or unsolicited review gate. The host's schedule clock calls [`FollowUpJobs::schedules`]
//! and [`FollowUpJobs::dispatch`].

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, LazyLock},
};

use bk_base::{
    Error, Json, Result, Value,
    json::{json, truthy},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    contract::{COMPACT, Context, ID, TIME, authorized, authorized_work, sha256_hex},
    follow_up::{DELIVERED, PRIVATE_MATTER, WATCHES, after_check, delivery_key, journal},
    matters::{Agreed, Change},
    schema::{Schema, field, list, literal, optional, strict, unknown},
};

const RETRY_MS: i64 = 5 * 60_000;

/// A future that borrows nothing.
pub type Fut<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// What the scheduler runs on: the immutable private state, and the one place it commits.
pub trait Store: Send + Sync {
    /// The state as it is now. It is the same object until the next commit.
    fn snapshot(&self) -> Arc<Value>;
    /// Calls `change` with a draft of the snapshot, a way to stage a delivery and the agreed reminders, under the same hold as edits and
    /// replies: `change` must not ask the host for anything else. Gives whether anything was committed.
    fn transact(&self, change: Change) -> Result<bool>;
    /// The agreed occurrence of a reminder for a watch (its matter and job id).
    fn agreed(&self, matter_id: &str, job_id: &str) -> Option<Value>;
}

/// What the person's own rules about what they never want to hear say about an alert.
pub trait Exclusions: Send + Sync {
    /// The person's written rules for this bot, to see that they did not change while the check ran.
    fn preferences(&self, _bot_id: &str) -> Option<String> {
        None
    }
    /// Nothing when the alert may go out, else why not (`{ stage }`).
    fn silence(&self, bot_id: &str, candidate: &Value, cancel: &CancellationToken) -> Fut<Option<Value>>;
}

/// One watch that is due.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    pub matter_id: String,
    pub bot_id: String,
    pub next_at: i64,
    pub revision: i64,
}

/// What one check is asked: the watch, and the exact evidence it was started from.
#[derive(Clone, Debug, PartialEq)]
pub struct Check {
    pub host_id: String,
    pub person: String,
    pub matter_id: String,
    pub bot_id: String,
    pub job_id: String,
    pub next_check_at: i64,
    pub check_id: String,
    pub source_id: String,
    pub evidence_key: String,
    pub event_key: String,
    pub source_revision: String,
    /// Set when an agreed reminder is due with this check.
    pub reminder_id: Option<String>,
}

type Context_ = Arc<dyn Fn() -> Option<Context> + Send + Sync>;
type Checker = Arc<dyn Fn(Check, CancellationToken) -> Fut<Result<Value>> + Send + Sync>;
type Silencer = Arc<dyn Fn() -> Option<Arc<dyn Exclusions>> + Send + Sync>;

/// What the scheduler needs of the host.
pub struct Options {
    pub host_id: String,
    pub store: Arc<dyn Store>,
    /// The context of the owner's private work, or nothing while Following up is off or the host closes.
    pub context: Context_,
    /// One check of one watch. Fails for anything unreadable or changed: the job stays pending.
    pub check: Checker,
    /// Whether the host is open for work.
    pub open: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The person's rules about what they never want to hear, now.
    pub exclusions: Silencer,
    pub now: fn() -> i64,
}

struct Ticket {
    revision: i64,
    source_revision: Option<String>,
    cancel: CancellationToken,
}

struct Index {
    state: Arc<Value>,
    rows: Vec<Value>,
    by_id: HashMap<String, usize>,
    records: Vec<Value>,
    sent: HashSet<String>,
}

impl Index {
    fn matter(&self, matter_id: &str) -> Option<&Value> {
        self.by_id.get(matter_id).map(|at| &self.rows[*at])
    }
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.text(key).unwrap_or_default()
}

fn zod(issues: crate::schema::Issues) -> Error {
    Error::new(issues.message())
}

fn distinct_deliveries(rows: &[Value]) -> bool {
    let keys: HashSet<String> = rows.iter().map(delivery_key).collect();
    let ids: HashSet<&str> = rows.iter().map(|d| text(d, "deliveryId")).collect();
    keys.len() == rows.len() && ids.len() == rows.len()
}

static LEDGER: LazyLock<Schema> = LazyLock::new(|| list(DELIVERED.clone()).all(distinct_deliveries));
/// What a check answers: the observation, and the alert if there is one. Neither a rewrite nor a model-supplied ID can mint a new send or
/// recipient.
static RESULT: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("observation", unknown()),
        optional("alert", strict(vec![field("fact", COMPACT.clone()), field("action", COMPACT.clone()), field("reAlertWhen", COMPACT.clone())])),
    ])
});
static AGREEMENT: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("hostId", ID.clone()),
        field("person", literal("owner")),
        field("matterId", ID.clone()),
        field("jobId", ID.clone()),
        field("reminderId", ID.clone()),
        field("at", TIME.clone()),
    ])
});

fn can_read(ctx: Option<&Context>, host_id: &str, bot_id: &str) -> bool {
    ctx.is_some_and(|ctx| authorized_work(ctx, host_id, bot_id) && (!ctx.has_device || authorized(ctx, host_id, Some(bot_id))))
}

fn pending(m: &Value, now: i64) -> Result<Value> {
    after_check(m, &json!({"kind": "partial", "nextCheckAt": now + RETRY_MS}), m)
}

/// What a result says: the watch after it, and the alert to send when the result is a decision.
fn observed(m: &Value, raw: &Value, now: i64) -> Result<(Value, Option<Value>)> {
    let parsed = RESULT.parse(raw).map_err(zod)?;
    let next = after_check(m, parsed.at("observation"), m)?;
    if next.at("job").whole("nextCheckAt").is_some_and(|at| at <= now) {
        return Ok((pending(m, now)?, None));
    }
    let alert = if truthy(next.at("checkPending")) { None } else { parsed.get("alert").cloned() };
    Ok((next, alert))
}

fn source_of<'a>(state: &'a Value, m: &Value) -> Option<&'a Value> {
    state.list("sources").iter().find(|s| s.at("sourceId") == m.at("sourceId") && s.at("matterId") == m.at("matterId"))
}

/// A reminder also communicated this exact revision. Index the ordinary retry key in memory only: keep the actual run and occurrence
/// intact for replies.
fn retry_keys(d: &Value) -> Vec<String> {
    let key = delivery_key(d);
    if truthy(d.at("reminderId")) {
        let mut plain = d.clone();
        bk_base::JsonMut::drop_field(&mut plain, "reminderId");
        vec![key, delivery_key(&plain)]
    } else {
        vec![key]
    }
}

fn newest_first(a: &Value, b: &Value) -> std::cmp::Ordering {
    crate::follow_up::newest_first(a, b)
}

/// The deterministic delivery ID is the staging key. A chat post may already have a run ID: keep that exact ID for reply reconciliation,
/// never a scheduler attempt.
fn stage_delivery(draft: &mut Value, stage: &mut dyn FnMut(&Value) -> Option<String>, next: &mut Value, receipt: &Value) -> Result<Option<Value>> {
    let key = delivery_key(receipt);
    if draft.list("deliveries").iter().any(|d| retry_keys(d).contains(&key)) {
        return Ok(Some(next.clone()));
    }
    if truthy(receipt.at("reminderId"))
        && draft.list("deliveries").iter().any(|d| d.at("matterId") == next.at("matterId") && d.at("reminderId") == receipt.at("reminderId"))
    {
        return Ok(None);
    }
    let Some(delivery_id) = stage(receipt).filter(|id| ID.is(&Value::from(id.as_str()))) else { return Ok(None) };
    if draft.list("deliveries").iter().any(|d| text(d, "deliveryId") == delivery_id) {
        return Ok(None);
    }
    let mut row = receipt.clone();
    bk_base::JsonMut::put(&mut row, "deliveryId", delivery_id.clone());
    let rows = bk_base::JsonMut::list_mut(draft, "deliveries");
    rows.insert(0, row);
    rows.sort_by(newest_first);
    // Preserve the sender of a response from before the journal existed.
    if truthy(next.at("resolution")) && !next.has("resolutionJournal") {
        let log = journal(next);
        bk_base::JsonMut::put(next, "resolutionJournal", Value::Array(log));
    }
    let mut row = next.clone();
    bk_base::JsonMut::put(&mut row, "lastDeliveryId", delivery_id.clone());
    bk_base::JsonMut::put(&mut row, "lastDeliveryOrigin", json!({"deliveryId": delivery_id, "botId": receipt.at("botId")}));
    PRIVATE_MATTER.parse(&row).map(Some).map_err(zod)
}

/// One due watch that was taken to be checked. It counts as running until this is dropped, however the check ends.
pub struct Claim {
    jobs: Arc<FollowUpJobs>,
    entry: Entry,
    matter: Value,
    now: i64,
    ticket: Arc<Ticket>,
}

impl Claim {
    /// Checks the watch and commits what was decided. Nothing is committed when the watch, its evidence or the right to read it changed.
    pub async fn check(self) -> Result<()> {
        self.jobs.run(&self.entry, self.matter.clone(), self.now, &self.ticket).await
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut running = self.jobs.running.lock();
        // A watch that was let go and taken again has another ticket by now: that one stays.
        if running.get(&self.entry.matter_id).is_some_and(|held| Arc::ptr_eq(held, &self.ticket)) {
            running.remove(&self.entry.matter_id);
        }
    }
}

/// The scheduler. The host supplies a current private work context, a read-only source check and, optionally, the agreed occurrence from
/// the existing reminder schedule.
pub struct FollowUpJobs {
    host_id: String,
    options: Options,
    running: Mutex<HashMap<String, Arc<Ticket>>>,
    cache: Mutex<Option<Arc<Index>>>,
}

impl FollowUpJobs {
    /// A scheduler for one host. Refuses a host id the store could not hold.
    pub fn new(options: Options) -> Result<Arc<Self>> {
        let host_id = ID.parse(&Value::from(options.host_id.as_str())).map_err(zod)?;
        Ok(Arc::new(Self { host_id: host_id.as_str().unwrap_or_default().to_owned(), options, running: Mutex::new(HashMap::new()), cache: Mutex::new(None) }))
    }

    /// Lets go of every check that is running and forgets the index. The host stops, or Following up goes off.
    pub fn close(&self) {
        for (_, active) in self.running.lock().drain() {
            active.cancel.cancel();
        }
        *self.cache.lock() = None;
    }

    fn context(&self) -> Option<Context> {
        (self.options.context)()
    }

    /// Idle ticks reuse the same index. A change replaces the snapshot, including a concurrent edit from a phone. Unsupported ledgers must
    /// not start empty.
    fn index(&self) -> Result<Arc<Index>> {
        let state = self.options.store.snapshot();
        if let Some(held) = &*self.cache.lock()
            && Arc::ptr_eq(&held.state, &state)
        {
            return Ok(held.clone());
        }
        if state.at("version").as_f64() != Some(1.0) || text(&state, "hostId") != self.host_id {
            return Err(Error::new("Unknown private state"));
        }
        let rows = WATCHES.parse(state.at("matters")).map_err(zod)?.as_array().cloned().unwrap_or_default();
        let records = LEDGER.parse(state.at("deliveries")).map_err(zod)?.as_array().cloned().unwrap_or_default();
        if rows.iter().any(|m| text(m, "hostId") != self.host_id) || records.iter().any(|d| text(d, "hostId") != self.host_id) {
            return Err(Error::new("Wrong private host"));
        }
        let by_id = rows.iter().enumerate().map(|(at, m)| (text(m, "matterId").to_owned(), at)).collect();
        let sent = records.iter().flat_map(retry_keys).collect();
        let held = Arc::new(Index { state, rows, by_id, records, sent });
        *self.cache.lock() = Some(held.clone());
        Ok(held)
    }

    /// What this bot was told, for a context that may act for it.
    pub fn deliveries(&self, ctx: &Context, bot_id: &str) -> Result<Vec<Value>> {
        if !can_read(Some(ctx), &self.host_id, bot_id) || !can_read(self.context().as_ref(), &self.host_id, bot_id) {
            return Ok(Vec::new());
        }
        Ok(self.index()?.records.iter().filter(|d| text(d, "botId") == bot_id).cloned().collect())
    }

    /// Whether there is anything to do: some watch has a next check and the owner may read it.
    pub fn next_at(&self) -> Result<Option<i64>> {
        let ctx = self.context();
        if !ctx.as_ref().and_then(|ctx| ctx.owner_bot_ids.as_ref()).is_some_and(|ids| ids.iter().any(|bot| can_read(ctx.as_ref(), &self.host_id, bot))) {
            return Ok(None);
        }
        let index = self.index()?;
        Ok(index
            .rows
            .iter()
            .filter(|m| can_read(ctx.as_ref(), text(m, "hostId"), text(m, "botId")))
            .filter(|m| !self.running.lock().contains_key(text(m, "matterId")))
            .filter_map(|m| m.at("job").whole("nextCheckAt"))
            .min())
    }

    /// The watches that have a next check and are not being checked. An obsolete check is let go, even when its read ignores
    /// cancellation.
    pub fn schedules(&self) -> Result<Vec<Entry>> {
        let ctx = self.context();
        if !ctx.as_ref().and_then(|ctx| ctx.owner_bot_ids.as_ref()).is_some_and(|ids| ids.iter().any(|bot| can_read(ctx.as_ref(), &self.host_id, bot))) {
            self.close();
            return Ok(Vec::new());
        }
        let index = self.index()?;
        // A source can refresh without an edit to its matter. Release either kind of obsolete ticket.
        let mut running = self.running.lock();
        let stale: Vec<String> = running
            .iter()
            .filter(|(matter_id, active)| match index.matter(matter_id) {
                None => true,
                Some(m) => {
                    active.revision != m.whole("revision").unwrap_or_default()
                        || !can_read(ctx.as_ref(), text(m, "hostId"), text(m, "botId"))
                        || active.source_revision.as_deref() != source_of(&index.state, m).and_then(|s| s.text("sourceRevision"))
                }
            })
            .map(|(matter_id, _)| matter_id.clone())
            .collect();
        for matter_id in stale {
            if let Some(active) = running.remove(&matter_id) {
                active.cancel.cancel();
            }
        }
        Ok(index
            .rows
            .iter()
            .filter_map(|m| {
                let at = m.at("job").whole("nextCheckAt")?;
                (!running.contains_key(text(m, "matterId")) && can_read(ctx.as_ref(), text(m, "hostId"), text(m, "botId"))).then(|| Entry {
                    id: text(m.at("job"), "jobId").to_owned(),
                    matter_id: text(m, "matterId").to_owned(),
                    bot_id: text(m, "botId").to_owned(),
                    next_at: at,
                    revision: m.whole("revision").unwrap_or_default(),
                })
            })
            .collect())
    }

    fn current(&self, entry: &Entry, m: Option<&Value>, ctx: Option<&Context>) -> bool {
        (self.options.open)()
            && m.is_some_and(|m| {
                text(m, "hostId") == self.host_id
                    && text(m, "person") == "owner"
                    && text(m, "matterId") == entry.matter_id
                    && text(m, "botId") == entry.bot_id
                    && m.whole("revision") == Some(entry.revision)
                    && text(m.at("job"), "jobId") == entry.id
                    && m.at("job").whole("nextCheckAt") == Some(entry.next_at)
                    && can_read(ctx, text(m, "hostId"), text(m, "botId"))
            })
    }

    fn occurrence(&self, m: &Value, agreed: Agreed) -> Option<Value> {
        let given = agreed(text(m, "matterId"), text(m.at("job"), "jobId"))?;
        let parsed = AGREEMENT.safe(&given)?;
        (parsed.at("hostId") == m.at("hostId") && parsed.at("matterId") == m.at("matterId") && parsed.at("jobId") == m.at("job").at("jobId")).then_some(parsed)
    }

    /// Takes one due watch, if it is still the one that was due and nothing is checking it. No waiting: whoever takes several has them all
    /// marked as running before the first check starts.
    pub fn claim(self: &Arc<Self>, entry: Entry, now: i64) -> Result<Option<Claim>> {
        if !can_read(self.context().as_ref(), &self.host_id, &entry.bot_id) {
            return Ok(None);
        }
        let index = self.index()?;
        let Some(m) = index.matter(&entry.matter_id) else { return Ok(None) };
        let ctx = self.context();
        let mut running = self.running.lock();
        if running.contains_key(&entry.matter_id) || entry.next_at > now || !self.current(&entry, Some(m), ctx.as_ref()) {
            return Ok(None);
        }
        let ticket = Arc::new(Ticket {
            revision: m.whole("revision").unwrap_or_default(),
            source_revision: source_of(&index.state, m).and_then(|s| s.text("sourceRevision")).map(str::to_owned),
            cancel: CancellationToken::new(),
        });
        running.insert(entry.matter_id.clone(), ticket.clone());
        Ok(Some(Claim { jobs: self.clone(), matter: m.clone(), entry, now, ticket }))
    }

    async fn run(self: &Arc<Self>, entry: &Entry, m: Value, now: i64, ticket: &Arc<Ticket>) -> Result<()> {
        let signal = ticket.cancel.clone();
        let (host_id, person, matter_id, bot_id) =
            (text(&m, "hostId").to_owned(), text(&m, "person").to_owned(), text(&m, "matterId").to_owned(), text(&m, "botId").to_owned());
        let job_id = text(m.at("job"), "jobId").to_owned();
        let next_check_at = entry.next_at;
        let check_id = sha256_hex(&bk_base::js::stringify(&json!([host_id, person, matter_id, job_id, next_check_at])));
        let records = self.index()?.records.clone();
        let occurrence = self.occurrence(&m, &|matter_id, job_id| self.options.store.agreed(matter_id, job_id));
        let spent =
            occurrence.as_ref().is_some_and(|o| records.iter().any(|d| d.at("matterId") == m.at("matterId") && d.at("reminderId") == o.at("reminderId")));
        let reminder_id = occurrence.as_ref().filter(|o| !spent && o.whole("at").is_some_and(|at| at <= now)).map(|o| text(o, "reminderId").to_owned());
        let clock = || (self.options.now)().max(now);
        let live = || -> bool {
            if signal.is_cancelled() || !can_read(self.context().as_ref(), &host_id, &bot_id) {
                return false;
            }
            let Ok(latest) = self.index() else { return false };
            self.current(entry, latest.matter(&matter_id), self.context().as_ref())
                && source_of(&latest.state, &m).and_then(|s| s.text("sourceRevision")) == ticket.source_revision.as_deref()
        };
        let checked = {
            // Do not pass a former assignee's reply journal or goal to the source.
            let input = Check {
                host_id: host_id.clone(),
                person: person.clone(),
                matter_id: matter_id.clone(),
                bot_id: bot_id.clone(),
                job_id: job_id.clone(),
                next_check_at,
                check_id,
                source_id: text(&m, "sourceId").to_owned(),
                evidence_key: text(&m, "evidenceKey").to_owned(),
                event_key: text(&m, "eventKey").to_owned(),
                source_revision: ticket.source_revision.clone().unwrap_or_default(),
                reminder_id: reminder_id.clone(),
            };
            let result = if ticket.source_revision.is_some() && ID.is(&Value::from(input.source_revision.as_str())) {
                match (self.options.check)(input, signal.clone()).await {
                    Ok(raw) => observed(&m, &raw, clock()),
                    Err(error) => Err(error),
                }
            } else {
                Err(Error::new("Unknown source"))
            };
            match result {
                Ok(checked) => checked,
                Err(_) => (pending(&m, clock())?, None),
            }
        };
        if !live() {
            return Ok(());
        }
        let (mut next, alert) = checked;
        let mut receipt: Option<Value> = None;
        if let Some(alert) = alert {
            let key = delivery_key(
                &json!({"hostId": host_id, "person": person, "matterId": matter_id, "sourceRevision": next.at("sourceRevision"), "reminderId": reminder_id}),
            );
            if !self.index()?.sent.contains(&key) {
                let exclusions = (self.options.exclusions)();
                let rules = exclusions.as_ref().and_then(|held| held.preferences(&bot_id));
                // No rules to ask is no answer, which is never permission.
                let silence = match &exclusions {
                    Some(held) => Some(
                        held.silence(
                            &bot_id,
                            &json!({"title": m.at("title"), "why": alert.at("fact"), "next": alert.at("action"), "rationale": alert.at("reAlertWhen")}),
                            &signal,
                        )
                        .await,
                    ),
                    None => None,
                };
                let same = match ((self.options.exclusions)(), &exclusions) {
                    (Some(now_held), Some(held)) => Arc::ptr_eq(&now_held, held),
                    (None, None) => true,
                    _ => false,
                };
                if !live() || !same || exclusions.as_ref().and_then(|held| held.preferences(&bot_id)) != rules {
                    return Ok(());
                }
                match &silence {
                    Some(None) => {
                        let mut row = json!({
                            "version": 1, "hostId": host_id, "person": person, "matterId": matter_id, "botId": bot_id, "at": clock(), "status": "delivered",
                            "deliveryId": sha256_hex(&key), "sourceRevision": next.at("sourceRevision"),
                        });
                        for name in ["fact", "action", "reAlertWhen"] {
                            bk_base::JsonMut::put(&mut row, name, alert.at(name).clone());
                        }
                        if let Some(id) = &reminder_id {
                            bk_base::JsonMut::put(&mut row, "reminderId", id.clone());
                        }
                        receipt = Some(DELIVERED.parse(&row).map_err(zod)?);
                    }
                    Some(Some(blocked)) if matches!(blocked.text("stage"), Some("term" | "model")) => {}
                    _ => next = pending(&m, clock())?,
                }
            }
        }
        let (m_ref, entry_ref) = (&m, entry);
        // Inside the commit the host is held: ask it what the commit needs first.
        let ctx = self.context();
        self.options.store.transact(&mut |draft, stage, reminders| {
            let Some(index) = draft.list("matters").iter().position(|row| row.at("matterId") == m_ref.at("matterId")) else { return false };
            let current = draft.list("matters")[index].clone();
            let source = source_of(draft, m_ref).cloned();
            if signal.is_cancelled()
                || draft.at("version").as_f64() != Some(1.0)
                || text(draft, "hostId") != host_id
                || !self.current(entry_ref, Some(&current), ctx.as_ref())
                || source.as_ref().and_then(|s| s.text("sourceRevision")) != ticket.source_revision.as_deref()
            {
                return false;
            }
            let agreed = self.occurrence(&current, reminders);
            if agreed.as_ref().map(|a| a.at("reminderId")) != occurrence.as_ref().map(|o| o.at("reminderId"))
                || agreed.as_ref().map(|a| a.at("at")) != occurrence.as_ref().map(|o| o.at("at"))
            {
                return false;
            }
            let mut next = next.clone();
            // An intervening automatic check may run earlier, but must not skip the agreed time.
            if let Some(agreed) = agreed.as_ref().filter(|a| !spent && a.whole("at").is_some_and(|at| at > now))
                && let Some(held) = next.at("job").whole("nextCheckAt")
            {
                let mut job = next.at("job").clone();
                bk_base::JsonMut::put(&mut job, "nextCheckAt", held.min(agreed.whole("at").unwrap_or(held)));
                bk_base::JsonMut::put(&mut next, "job", job);
            }
            let row = match &receipt {
                Some(receipt) => match stage_delivery(draft, stage, &mut next, receipt) {
                    Ok(Some(row)) => row,
                    _ => return false,
                },
                None => next,
            };
            if source.is_some() && !truthy(row.at("checkPending")) && source.as_ref().and_then(|s| s.text("sourceRevision")) != row.text("sourceRevision") {
                for s in bk_base::JsonMut::list_mut(draft, "sources") {
                    if s.at("sourceId") == m_ref.at("sourceId") && s.at("matterId") == m_ref.at("matterId") {
                        bk_base::JsonMut::put(s, "sourceRevision", row.at("sourceRevision").clone());
                        bk_base::JsonMut::put(s, "at", clock());
                    }
                }
            }
            bk_base::JsonMut::list_mut(draft, "matters")[index] = row;
            true
        })?;
        Ok(())
    }
}
