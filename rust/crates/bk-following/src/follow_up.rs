//! The private reference records and the rules that change them: a matter (a watch, or an outcome without one), what was delivered
//! for it, and the person's answers. Follows `improvement/follow-up.mjs`.
//!
//! The job of a matter points at the existing schedule and its projection points TO a goal. Neither a goal nor a shared board row gets
//! a back-reference.

use std::sync::LazyLock;

use bk_base::{
    Error, Json, JsonMut, Map, Result, Value, js,
    json::{json, truthy, whole},
};
use regex::Regex;

use crate::{
    contract::{COMMAND, COMPACT, Context, FOLLOWING_ROW, ID, RESOLUTION_RECORD, REVISION, TIME, access, authorized, authorized_work},
    schema::{Field, Schema, boolean, choice, field, list, literal, null, optional, strict, tagged, union},
};

fn refuse(message: &str) -> Error {
    Error::new(message)
}

fn id() -> Schema {
    ID.clone()
}

fn compact() -> Schema {
    COMPACT.clone()
}

fn resolution() -> Schema {
    RESOLUTION_RECORD.clone()
}

fn same_log(m: &Value) -> bool {
    let matter_id = m.at("matterId");
    if m.at("resolution").is_object() && m.at("resolution").at("matterId") != matter_id {
        return false;
    }
    let Some(log) = m.at("resolutionJournal").as_array() else { return true };
    let ids: Vec<&Value> = log.iter().map(|entry| entry.at("response").at("resolutionId")).collect();
    log.iter().all(|entry| entry.at("response").at("matterId") == matter_id)
        && ids.iter().enumerate().all(|(at, one)| !ids[..at].contains(one))
        && log.last().map_or(&Value::Null, |entry| entry.at("response")) == m.at("resolution")
}

fn outcome_fields() -> Vec<Field> {
    let mut fields = vec![field("version", literal(1)), field("hostId", id()), field("person", literal("owner")), field("botId", id())];
    fields.extend([
        field("matterId", id()),
        field("revision", REVISION.clone()),
        field("lastDeliveryId", id().nullable()),
        field("resolution", resolution().nullable()),
        optional("lastDeliveryOrigin", strict(vec![field("deliveryId", id()), field("botId", id())])),
        optional("resolutionJournal", list(strict(vec![field("botId", id()), field("response", resolution())]))),
    ]);
    fields
}

/// What the person and the bot settled about one event, whether or not a watch was ever made for it.
pub static OPERATIONAL_MATTER: LazyLock<Schema> = LazyLock::new(|| strict(outcome_fields()).refine(same_log));

fn ended(state: &str) -> bool {
    matches!(state, "handled" | "stopped")
}

/// A watch: an outcome, the source it follows, what to check next, and when.
pub static PRIVATE_MATTER: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = outcome_fields();
    fields.extend([
        field("sourceId", id()),
        field("evidenceKey", id()),
        field("eventKey", id()),
        field("sourceRevision", id()),
        field("title", compact()),
        field("next", compact()),
        field("state", choice(&["pending", "waiting", "snoozed", "handled", "stopped"])),
        field("checkPending", boolean()),
        field("job", strict(vec![field("jobId", id()), field("nextCheckAt", TIME.clone().nullable())])),
        optional("projection", strict(vec![field("projectionId", id()), field("visibility", literal("private")), optional("goalId", id())])),
    ]);
    strict(fields).refine(same_log).refine(|m| {
        let next = m.at("job").at("nextCheckAt");
        if ended(m.text("state").unwrap_or_default()) { next.is_null() && !m.yes("checkPending") } else { !next.is_null() }
    })
});

/// A message delivered to the person.
fn delivered_fields() -> Vec<Field> {
    vec![
        field("version", literal(1)),
        field("hostId", id()),
        field("person", literal("owner")),
        field("botId", id()),
        field("deliveryId", id()),
        field("matterId", id()),
        field("at", TIME.clone()),
        field("status", literal("delivered")),
        field("sourceRevision", id()),
        field("fact", compact()),
        field("action", compact()),
        field("reAlertWhen", compact()),
        optional("reminderId", id()),
    ]
}

/// Either kind of matter.
static OUTCOME_SOURCE: LazyLock<Schema> = LazyLock::new(|| union(vec![OPERATIONAL_MATTER.clone(), PRIVATE_MATTER.clone()]));

/// An alert the person received: what was said, and about which revision of the source.
pub static DELIVERED: LazyLock<Schema> = LazyLock::new(|| strict(delivered_fields()));

fn answers(r: &Value, d: &Value) -> bool {
    r.at("matterId") == d.at("matterId") && r.at("deliveryId") == d.at("deliveryId") && r.at("sourceRevision") == d.at("sourceRevision")
}

/// A delivery with the answer to it, and the answer to the one before.
pub static COMPACT_RECORD: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = delivered_fields();
    fields.extend([field("resolution", resolution().nullable()), field("priorResolution", resolution().nullable())]);
    strict(fields).refine(|d| {
        let (answer, prior) = (d.at("resolution"), d.at("priorResolution"));
        (answer.is_null() || (answers(answer, d) && answer.whole("at") >= d.whole("at")))
            && (prior.is_null() || (answer.is_null() && prior.at("matterId") == d.at("matterId") && !answers(prior, d) && prior.whole("at") <= d.whole("at")))
    })
});

/// `JSON.stringify([hostId, person, evidenceKey, eventKey])`: the identity of the underlying event. Neither a new copy, a new revision,
/// a new assignee nor a goal creates a second watch.
pub fn matter_key(m: &Value) -> String {
    js::stringify(&json!([m.at("hostId"), m.at("person"), m.at("evidenceKey"), m.at("eventKey")]))
}

fn local_key(m: &Value, value: &Value) -> String {
    js::stringify(&json!([m.at("hostId"), m.at("person"), value]))
}

/// The key of an exact send retry: not a semantic veto. An agreed occurrence has its own stable reminder id.
pub fn delivery_key(d: &Value) -> String {
    js::stringify(&json!([d.at("hostId"), d.at("person"), d.at("matterId"), d.at("sourceRevision"), d.at("reminderId")]))
}

fn all_different(keys: Vec<String>) -> bool {
    let mut seen = std::collections::HashSet::with_capacity(keys.len());
    keys.into_iter().all(|key| seen.insert(key))
}

fn distinct_watches(rows: &Value) -> bool {
    let rows = rows.as_array().map_or(&[][..], Vec::as_slice);
    let projections: Vec<String> = rows.iter().filter(|m| m.has("projection")).map(|m| local_key(m, m.at("projection").at("projectionId"))).collect();
    all_different(rows.iter().map(matter_key).collect())
        && all_different(rows.iter().map(|m| local_key(m, m.at("matterId"))).collect())
        && all_different(rows.iter().map(|m| local_key(m, m.at("job").at("jobId"))).collect())
        && all_different(projections)
}

/// `z.array(privateMatter)` that also refuses two watches of one event, id, job or projection.
pub static WATCHES: LazyLock<Schema> = LazyLock::new(|| list(PRIVATE_MATTER.clone()).refine(distinct_watches));

fn parse_all(schema: &Schema, rows: &[Value]) -> Result<Vec<Value>> {
    let parsed = schema.parse(&Value::Array(rows.to_vec())).map_err(|issues| refuse(&issues.message()))?;
    Ok(parsed.as_array().cloned().unwrap_or_default())
}

/// The watches that are due at `now`: one row per independent existing schedule (`due`). Checking never authorizes a send or overrides
/// explicit silence rules.
pub fn due(rows: &[Value], now: i64) -> Result<Vec<Value>> {
    Ok(parse_all(&WATCHES, rows)?.into_iter().filter(|m| m.at("job").whole("nextCheckAt").is_some_and(|at| at <= now)).collect())
}

/// A short subject of a watch, for a title that was a whole sentence (`followUpSubject`).
pub fn follow_up_subject(title: &str) -> String {
    const SPACE: &str = r"[\t\n\x0B\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";
    static LEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^(?i-u:got it|okay|sure|noted)[,.:!]+{SPACE}+")).expect("a pattern"));
    static CUT: LazyLock<Regex> = LazyLock::new(|| {
        let tail = "['\u{2019}](?i-u:ll)";
        Regex::new(&format!("{SPACE}+(?:(?i-u:within)|(?i-u:and i){tail}|(?i-u:so i){tail}){SPACE}+|[.!?;]{SPACE}+")).expect("a pattern")
    });
    let stripped = LEAD.replace(title, "");
    let trimmed = js::trim(&stripped);
    let subject = if trimmed.is_empty() { title } else { trimmed };
    let lead = CUT.split(subject).next().unwrap_or(subject);
    let lead_len = js::len(lead);
    if (16..=60).contains(&lead_len) {
        return lead.to_owned();
    }
    let length = js::len(subject);
    if length <= 60 {
        return subject.to_owned();
    }
    // `lastIndexOf(" ", 60)`: the last space at or before unit 60.
    let end = subject_last_space(subject, 60);
    let cut = match end {
        Some(end) if end >= 16 => end,
        _ => 60,
    };
    js::head(subject, cut).to_owned()
}

fn subject_last_space(text: &str, from: usize) -> Option<usize> {
    let mut units = 0;
    let mut last = None;
    for c in text.chars() {
        if units > from {
            break;
        }
        if c == ' ' {
            last = Some(units);
        }
        units += c.len_utf16();
    }
    last
}

/// The rows the owner's devices see: the watches of this host the context may see, with no evidence, journal or source keys.
pub fn following_rows(rows: &[Value], ctx: &Context) -> Result<Vec<Value>> {
    let Some(host) = ctx.host_id.as_deref() else { return Ok(Vec::new()) };
    if !authorized(ctx, host, None) {
        return Ok(Vec::new());
    }
    let mine: Vec<Value> = rows.iter().filter(|m| m.text("hostId") == Some(host)).cloned().collect();
    let mut out = Vec::new();
    for m in parse_all(&WATCHES, &mine)? {
        let next = m.at("job").at("nextCheckAt");
        if !authorized(ctx, host, m.text("botId")) || !m.has("projection") || next.is_null() {
            continue;
        }
        let projection = m.at("projection");
        let mut row = json!({"matterId": m.at("matterId"), "revision": m.at("revision"), "botId": m.at("botId"), "title": follow_up_subject(m.text("title").unwrap_or_default()),
            "next": m.at("next"), "state": m.at("state"), "checkPending": m.at("checkPending"), "projectionId": projection.at("projectionId"), "nextCheckAt": next});
        if let Some(goal) = projection.filled("goalId") {
            row.put("goalId", goal);
        }
        out.push(FOLLOWING_ROW.parse(&row).map_err(|issues| refuse(&issues.message()))?);
    }
    Ok(out)
}

fn require_active(m: &Value, expected: &Value) -> Result<()> {
    if m.whole("revision") != whole(expected) {
        return Err(refuse("Revision conflict"));
    }
    if m.at("job").at("nextCheckAt").is_null() {
        return Err(refuse("Terminal watch"));
    }
    Ok(())
}

/// A later delivery belongs to its sender, not to the sender of an earlier alert.
pub fn sender(m: &Value) -> String {
    let origin = m.at("lastDeliveryOrigin");
    if origin.has("deliveryId") && origin.at("deliveryId") == m.at("lastDeliveryId") { origin.text("botId") } else { m.text("botId") }
        .unwrap_or_default()
        .to_owned()
}

/// A matter's answers in the order they were made, each with the bot it was a reply to. A matter from before the journal can
/// seed its one known answer.
pub fn journal(m: &Value) -> Vec<Value> {
    if let Some(log) = m.at("resolutionJournal").as_array() {
        return log.clone();
    }
    if truthy(m.at("resolution")) { vec![json!({"botId": sender(m), "response": m.at("resolution")})] } else { Vec::new() }
}

/// The matter after an edit of the owner's, one revision on (`editMatter`).
pub fn edit_matter(input: &Value, request: &Value, ctx: &Context) -> Result<Value> {
    let mut m = PRIVATE_MATTER.parse(input).map_err(|issues| refuse(&issues.message()))?;
    let op = COMMAND.parse(request).map_err(|issues| refuse(&issues.message()))?;
    let unavailable = || refuse("Private matter unavailable");
    if !authorized(ctx, m.text("hostId").unwrap_or_default(), m.text("botId"))
        || access(ctx, &op) != "ok"
        || !op.has("matterId")
        || op.at("matterId") != m.at("matterId")
    {
        return Err(unavailable());
    }
    require_active(&m, op.at("expectedRevision"))?;
    match op.text("type").unwrap_or_default() {
        "reassign" => {
            // Both assignments have passed owner checks. The sender of an older snapshot's reply is pinned before the assignee changes.
            if truthy(m.at("resolution")) && !m.has("resolutionJournal") {
                let log = journal(&m);
                m.put("resolutionJournal", Value::Array(log));
            }
            if truthy(m.at("lastDeliveryId")) {
                let origin = json!({"deliveryId": m.at("lastDeliveryId"), "botId": sender(&m)});
                m.put("lastDeliveryOrigin", origin);
            }
            m.put("botId", op.at("botId").clone());
        }
        "snooze" => {
            m.put("state", "snoozed");
            m.object_mut("job").insert("nextCheckAt".into(), op.at("nextCheckAt").clone());
        }
        kind @ ("handle" | "stop") => {
            m.put("state", if kind == "stop" { "stopped" } else { "handled" });
            m.put("checkPending", false);
            m.object_mut("job").insert("nextCheckAt".into(), Value::Null);
        }
        "linkGoal" => {
            let goal = op.at("goalId");
            let known = goal.as_str().is_none_or(|goal| ctx.goal_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == goal)));
            if !m.has("projection") || !known {
                return Err(refuse("Goal unavailable"));
            }
            match goal.as_str() {
                Some(goal) => m.object_mut("projection").insert("goalId".into(), goal.into()),
                None => m.object_mut("projection").shift_remove("goalId"),
            };
        }
        _ => {}
    }
    bump(&m)
}

/// The matter a revision on, checked again.
fn bump(m: &Value) -> Result<Value> {
    let mut next = m.clone();
    next.put("revision", Value::from(whole(m.at("revision")).unwrap_or_default() + 1));
    PRIVATE_MATTER.parse(&next).map_err(|issues| refuse(&issues.message()))
}

static CHECK: LazyLock<Schema> = LazyLock::new(|| {
    tagged(
        "kind",
        vec![
            ("partial", strict(vec![field("kind", literal("partial")), field("nextCheckAt", TIME.clone())])),
            ("verified", strict(vec![field("kind", literal("verified")), field("sourceRevision", id()), field("nextCheckAt", TIME.clone())])),
            ("resolved", strict(vec![field("kind", literal("resolved")), field("sourceRevision", id()), field("nextCheckAt", null())])),
        ],
    )
});

/// The matter after a check that started from `snapshot`, while `current` is what it is now. A concurrent stop, reassignment or snooze
/// wins over a late result (`afterCheck`).
pub fn after_check(snapshot: &Value, result: &Value, current: &Value) -> Result<Value> {
    let checked = PRIVATE_MATTER.parse(snapshot).map_err(|issues| refuse(&issues.message()))?;
    let mut m = PRIVATE_MATTER.parse(current).map_err(|issues| refuse(&issues.message()))?;
    if checked.at("hostId") != m.at("hostId") || checked.at("matterId") != m.at("matterId") || checked.at("job").at("jobId") != m.at("job").at("jobId") {
        return Err(refuse("Job mismatch"));
    }
    require_active(&m, checked.at("revision"))?;
    let seen = CHECK.parse(result).map_err(|issues| refuse(&issues.message()))?;
    let kind = seen.text("kind").unwrap_or_default();
    m.put("checkPending", kind == "partial");
    m.put(
        "state",
        match kind {
            "partial" => "pending",
            "resolved" => "handled",
            _ => "waiting",
        },
    );
    if kind != "partial" {
        m.put("sourceRevision", seen.at("sourceRevision").clone());
    }
    m.object_mut("job").insert("nextCheckAt".into(), seen.at("nextCheckAt").clone());
    bump(&m)
}

/// The matter after the person's answer to an alert (`resolveDelivery`). `writer` is the live work scope and the revision observed
/// before a wait, for a writer that is optimistic; the answer and the journal are committed together under one compare-and-set.
pub fn resolve_delivery(input: &Value, original: &Value, response: &Value, writer: Option<(&Context, i64)>) -> Result<Value> {
    let parse = |schema: &Schema, value: &Value| schema.parse(value).map_err(|issues| refuse(&issues.message()));
    let m = if input.has("job") { parse(&PRIVATE_MATTER, input)? } else { parse(&OPERATIONAL_MATTER, input)? };
    let d = parse(&DELIVERED, original)?;
    let r = parse(&RESOLUTION_RECORD, response)?;
    let (host, bot) = (m.text("hostId").unwrap_or_default(), m.text("botId").unwrap_or_default());
    if let Some((ctx, _)) = writer
        && (!authorized_work(ctx, host, bot) || !authorized_work(ctx, d.text("hostId").unwrap_or_default(), d.text("botId").unwrap_or_default()))
    {
        return Err(refuse("Private matter unavailable"));
    }
    if m.at("hostId") != d.at("hostId") || m.at("matterId") != d.at("matterId") || !answers(&r, &d) || r.whole("at") < d.whole("at") {
        return Err(refuse("Unmatched response"));
    }
    let log = journal(&m);
    if let Some(prior) = log.iter().find(|entry| entry.at("response").at("resolutionId") == r.at("resolutionId")) {
        if prior.at("botId") != d.at("botId") || prior.at("response") != &r {
            return Err(refuse("Resolution ID conflict"));
        }
        return Ok(m);
    }
    if m.at("lastDeliveryId") != d.at("deliveryId") {
        return Err(refuse("Superseded delivery"));
    }
    if sender(&m) != d.text("botId").unwrap_or_default() {
        return Err(refuse("Unmatched sender"));
    }
    if let Some((_, expected)) = writer
        && Some(expected) != m.whole("revision")
    {
        return Err(refuse("Revision conflict"));
    }
    if m.at("resolution").is_object() && r.whole("at") < m.at("resolution").whole("at") {
        return Err(refuse("Stale response"));
    }
    let mut next = m.clone();
    next.put("revision", parse(&REVISION, &Value::from(whole(m.at("revision")).unwrap_or_default() + 1))?);
    next.put("resolution", r.clone());
    let mut full = log;
    full.push(json!({"botId": d.at("botId"), "response": r}));
    next.put("resolutionJournal", Value::Array(full));
    Ok(next)
}

/// The newest correction to this exact delivery, or the answer to an earlier one for comparison only.
fn context_record(d: &Value, m: Option<&Value>) -> Result<Value> {
    let history = m.map(journal).unwrap_or_default();
    let mut prior = Value::Null;
    for entry in history.iter().rev() {
        if entry.at("botId") != d.at("botId") {
            continue;
        }
        let response = entry.at("response");
        if answers(response, d) {
            if response.whole("at") >= d.whole("at") {
                return compact_record(d, response, &Value::Null);
            }
        } else if response.whole("at") <= d.whole("at") && prior.is_null() {
            prior = response.clone();
        }
    }
    compact_record(d, &Value::Null, &prior)
}

fn compact_record(d: &Value, resolution: &Value, prior: &Value) -> Result<Value> {
    let mut record = d.clone();
    record.put("resolution", resolution.clone());
    record.put("priorResolution", prior.clone());
    COMPACT_RECORD.parse(&record).map_err(|issues| refuse(&issues.message()))
}

fn cmp_deliveries(a: &Value, b: &Value) -> std::cmp::Ordering {
    let (x, y) = (a.whole("at").unwrap_or_default(), b.whole("at").unwrap_or_default());
    y.cmp(&x).then_with(|| a.text("deliveryId").unwrap_or_default().encode_utf16().cmp(b.text("deliveryId").unwrap_or_default().encode_utf16()))
}

/// Order of "current": newest first, then by delivery id.
pub fn newest_first(a: &Value, b: &Value) -> std::cmp::Ordering {
    cmp_deliveries(a, b)
}

/// The deliveries of a bot, newest first, each with its latest answer (`recommendationContext`): `{ recent, matching }`. The caller
/// says how many are measured; that never limits matching, retention or the agent's judgment.
pub fn recommendation_context(ctx: &Context, bot_id: &str, rows: &[Value], matters: &[Value], limit: &Value, matter_id: Option<&str>) -> Result<Value> {
    let host = ctx.host_id.as_deref().unwrap_or_default();
    if !authorized_work(ctx, host, bot_id) {
        return Ok(json!({"recent": [], "matching": null}));
    }
    let limit = REVISION.parse(limit).map_err(|issues| refuse(&issues.message()))?;
    let limit = whole(&limit).unwrap_or_default().max(0) as usize;
    let mut outcomes: Map = Map::new();
    for row in matters {
        let Some(m) = OUTCOME_SOURCE.safe(row) else { continue };
        if m.text("hostId") != Some(host) || m.text("botId") != Some(bot_id) {
            continue;
        }
        let key = m.text("matterId").unwrap_or_default().to_owned();
        let newer = outcomes.get(&key).and_then(|held| held.whole("revision")).unwrap_or(-1);
        if m.whole("revision").unwrap_or_default() > newer {
            outcomes.insert(key, m);
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut records = Vec::new();
    for row in rows {
        let Some(d) = DELIVERED.safe(row) else { continue };
        if d.text("hostId") != Some(host) || d.text("botId") != Some(bot_id) || !seen.insert(d.text("deliveryId").unwrap_or_default().to_owned()) {
            continue;
        }
        records.push(context_record(&d, outcomes.get(d.text("matterId").unwrap_or_default()))?);
    }
    records.sort_by(cmp_deliveries);
    let matching = matter_id.and_then(|id| records.iter().find(|r| r.text("matterId") == Some(id)).cloned()).unwrap_or(Value::Null);
    records.truncate(limit);
    Ok(json!({"recent": records, "matching": matching}))
}
