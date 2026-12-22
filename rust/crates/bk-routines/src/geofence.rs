//! Geofence transitions: the check of what the phone sends, the match with a trigger's filters, and the
//! router that dedupes them and passes them to routines, workflows and the proactive helper.
//!
//! Follows desktop/desktop/geofences.mjs.

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use indexmap::IndexMap;

use crate::{cadence::MAX_GEOFENCE_LABEL, location::is_precise_location_text};

/// How long a repeat of the same transition is ignored, by the time the computer got it.
pub const DEBOUNCE_MS: i64 = 60_000;
/// How old a transition may be when it arrives.
pub const MAX_AGE_MS: i64 = 10 * 60_000;
/// How far ahead of this computer's clock a transition may be.
pub const MAX_FUTURE_MS: i64 = 2 * 60_000;
/// The latest time JavaScript can hold.
const MAX_TIMESTAMP_MS: f64 = 8.64e15;
/// How many places and transitions the router remembers.
const REMEMBERED: usize = 100;

/// Whether the character is one JavaScript's `CONTROL_RE` finds: control, zero-width and bidirectional marks.
fn is_control(ch: char) -> bool {
    matches!(ch, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// A transition from a paired owner phone, checked: only `label`, `event` and `at`, never coordinates.
pub fn validate_payload(raw: &Value) -> Result<Value> {
    let Some(object) = raw.as_object() else { refuse!("Invalid geofence event.") };
    if let Some(key) = object.keys().find(|key| !matches!(key.as_str(), "label" | "event" | "at")) {
        refuse!("Geofence events accept only label, event, and at (unexpected field: {key}).");
    }
    let Some(label) = raw.at("label").as_str() else { refuse!("Geofence event needs a place label.") };
    let label = js::trim(label);
    if label.is_empty() || js::len(label) > MAX_GEOFENCE_LABEL || label.chars().any(is_control) {
        refuse!("Geofence place label must be 1 to {MAX_GEOFENCE_LABEL} plain characters.");
    }
    if is_precise_location_text(label) {
        refuse!("Geofence place label cannot contain coordinates or a street address.");
    }
    let event = match raw.at("event").as_str() {
        Some(event @ ("enter" | "exit")) => event,
        _ => refuse!("Geofence event must be enter or exit."),
    };
    let at = match raw.at("at") {
        Value::Number(number) => number.as_f64().filter(|at| at.is_finite() && *at > 0.0 && *at <= MAX_TIMESTAMP_MS),
        _ => None,
    };
    let Some(at) = at else { refuse!("Geofence event needs a valid timestamp.") };
    Ok(json!({"label": label, "event": event, "at": js::round(at) as i64}))
}

/// Whether a trigger's place filter takes the label: no filter or "*" takes every place, else the same name in any case.
pub fn label_matches(filter: &Value, label: &Value) -> bool {
    let filter = filter.as_str().map(js::trim).unwrap_or("");
    if filter.is_empty() || filter == "*" {
        return true;
    }
    let label = if label.is_null() { String::new() } else { js::string(label) };
    filter.to_lowercase() == js::trim(&label).to_lowercase()
}

/// Whether a trigger's event filter ("enter", "exit", "both" or none) takes the event.
pub fn event_matches(filter: &Value, event: &Value) -> bool {
    let event = event.as_str().unwrap_or("");
    match filter {
        Value::Null | Value::Bool(false) => matches!(event, "enter" | "exit"),
        Value::String(text) if text.is_empty() => matches!(event, "enter" | "exit"),
        Value::String(text) if text == "both" => matches!(event, "enter" | "exit"),
        Value::String(text) => text == event,
        _ => false,
    }
}

/// Who a checked transition goes to once it passes the router.
#[async_trait]
pub trait Destinations: Send + Sync {
    /// Starts the routines that watch this transition; the ids of those that started.
    async fn routines(&self, event: &Value) -> Vec<String>;
    /// Starts the workflows that watch it (the workflows crate's); what each result says.
    async fn workflows(&self, event: &Value) -> Vec<Value>;
    /// Tells the proactive helper; what it did.
    async fn proactive(&self, event: &Value) -> Value;
}

/// What the router remembers of a transition it passed on.
struct Seen {
    at: i64,
    received_at: i64,
}

/// Who sent the transition and when the computer got it.
#[derive(Default, Clone)]
pub struct Meta {
    /// Set when a member, not the owner, sent it.
    pub member_id: Option<String>,
    /// The kind of device: only "phone" may send.
    pub kind: Option<String>,
    /// The time of receipt, if not now.
    pub now: Option<i64>,
}

/// The router: one per computer, and it only keeps what it needs to dedupe in memory.
pub struct GeofenceRouter {
    debounce: i64,
    max_age: i64,
    max_future: i64,
    recent: IndexMap<String, Seen>,
    latest_by_place: IndexMap<String, i64>,
    last_seen: Option<Value>,
}

impl Default for GeofenceRouter {
    fn default() -> Self {
        Self::new(DEBOUNCE_MS, MAX_AGE_MS, MAX_FUTURE_MS)
    }
}

impl GeofenceRouter {
    /// A router with the given debounce, age and future limits (a limit of 0 turns its check off).
    pub fn new(debounce_ms: i64, max_age_ms: i64, max_future_ms: i64) -> Self {
        Self {
            debounce: debounce_ms.max(0),
            max_age: max_age_ms.max(0),
            max_future: max_future_ms.max(0),
            recent: IndexMap::new(),
            latest_by_place: IndexMap::new(),
            last_seen: None,
        }
    }

    /// The last transition seen, `{label, event, at}`, for the owner only; kept in memory and never written down.
    pub fn last_seen(&self) -> Option<Value> {
        self.last_seen.clone()
    }

    /// Forgets the last transition and what it deduped by.
    pub fn clear(&mut self) {
        self.recent.clear();
        self.latest_by_place.clear();
        self.last_seen = None;
    }

    /// The check that comes before routing: `Err` when the sender may not send, `Ok(Some(answer))` when the
    /// transition is stale or repeated, `Ok(None)` when it should be routed (and then it is remembered).
    pub fn admit(&mut self, raw: &Value, meta: &Meta, now: i64) -> Result<Option<Value>> {
        if meta.member_id.as_deref().is_some_and(|id| !id.is_empty()) {
            return Err(Error::new("Only the computer's owner can send geofence events."));
        }
        if meta.kind.as_deref() != Some("phone") {
            return Err(Error::new("Geofence events can only come from an enrolled owner phone."));
        }
        let payload = validate_payload(raw)?;
        let received_at = meta.now.unwrap_or(now);
        let at = payload.whole("at").unwrap_or(0);
        let ignored = |reason: &str, stale: bool| {
            let mut answer = json!({"ok": true, "deduped": true});
            if stale {
                answer["stale"] = true.into();
                answer["reason"] = reason.into();
            }
            answer["event"] = payload.clone();
            answer["routines"] = json!([]);
            answer["workflows"] = json!([]);
            answer["proactive"] = json!({"delivered": false, "reason": reason});
            Ok(Some(answer))
        };
        if self.max_age > 0 && received_at - at > self.max_age {
            return ignored("stale", true);
        }
        if self.max_future > 0 && at - received_at > self.max_future {
            return ignored("future-timestamp", true);
        }
        let place = payload.text("label").unwrap_or("").to_lowercase();
        if self.latest_by_place.get(&place).is_some_and(|latest| at < *latest) {
            return ignored("out-of-order", true);
        }
        let key = format!("{place}:{}", payload.text("event").unwrap_or(""));
        // By the time the computer got it, never by the phone's own clock, so a phone cannot reset the limit.
        if self.recent.get(&key).is_some_and(|prev| prev.at == at || (self.debounce > 0 && received_at - prev.received_at < self.debounce)) {
            return ignored("deduped", false);
        }
        // `insert` on an existing key keeps its place in the order, as JavaScript's `Map.set` does.
        self.recent.insert(key, Seen { at, received_at });
        self.latest_by_place.insert(place, at);
        for map in [&mut self.recent as &mut dyn Evict, &mut self.latest_by_place] {
            map.evict_oldest(REMEMBERED);
        }
        self.last_seen = Some(json!({"label": payload.at("label"), "event": payload.at("event"), "at": at}));
        Ok(None)
    }
}

/// Drops the oldest entry of a map that grew past its limit.
trait Evict {
    fn evict_oldest(&mut self, limit: usize);
}

impl<V> Evict for IndexMap<String, V> {
    fn evict_oldest(&mut self, limit: usize) {
        if self.len() > limit {
            self.shift_remove_index(0);
        }
    }
}

/// Checks a transition, dedupes it and passes it on. The router's lock is held only for the check.
pub async fn receive(router: &parking_lot::Mutex<GeofenceRouter>, destinations: &dyn Destinations, raw: &Value, meta: &Meta, now: i64) -> Result<Value> {
    let admitted = router.lock().admit(raw, meta, now)?;
    if let Some(answer) = admitted {
        return Ok(answer);
    }
    let payload = validate_payload(raw)?;
    let mut routed = payload.clone();
    routed["receivedAt"] = meta.now.unwrap_or(now).into();
    let routines = destinations.routines(&routed).await;
    let workflows = destinations.workflows(&routed).await;
    let proactive = destinations.proactive(&routed).await;
    Ok(json!({"ok": true, "deduped": false, "event": payload, "routines": routines, "workflows": workflows, "proactive": proactive}))
}
