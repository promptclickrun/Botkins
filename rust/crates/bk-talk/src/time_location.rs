//! The owner's time zones and where they are, per turn. Follows desktop/time-location.mjs.
//!
//! - `settings.timezones = { home, work }`: IANA names of at most 64 characters, or null.
//! - Each owner message may carry `tz`, a name the host has checked.
//! - Which zone counts: the turn's `tz`, else the owner's home zone, else this computer's.
//! - A turn tells its model the zone and the local time in a line outside the cached system prompt
//!   (so travelling or a clock tick never breaks prompt caching).
//! - Where the person is: stated in the chat, shared in a message, a fresh read of their phone
//!   (interactive owner turns only), the last place seen, the home address, else nowhere. Every
//!   answer says which source it used, and a precise location is never kept.

use std::future::Future;

use bk_base::{Error, Json, Map, Result, Value, js, json::truthy, refuse};
use jiff::{
    Timestamp,
    tz::{Offset, TimeZone},
};

use crate::{
    rx::pattern,
    util::{Fields, finite},
    zone_names::{ACCEPTED, GROUPS, ZONES},
};

/// The longest time zone name that is kept.
pub const MAX_TIMEZONE_LENGTH: usize = 64;

/// The place of each kind of location, in the order they are looked for.
pub const LOCATION_SOURCES: [&str; 6] = ["stated_in_chat", "message_location", "phone_read", "last_seen", "home_address", "none"];

/// Static owner-only guidance placed in the cached system prompt prefix (never holds dynamic values).
pub const LOCATION_GUIDANCE: &str = "\n\n## Location and time zones\nNever treat a turn's time zone as a precise location. When location matters, call `resolve_location` (stated in chat, message location, fresh phone read in interactive chats, last seen, home address) and state which source was used. Never save precise location (coordinates, addresses, live location) to memory, bank, wiki, or cards.";

pattern!(TIMEZONE_CONTROL, r"[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]");
pattern!(OFFSET_ZONE, r"^[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?$");

/// A zone Intl accepts, as something to read offsets from.
#[derive(Clone, Debug)]
enum Zone {
    Named { tz: TimeZone, key: String },
    Fixed(i32),
}

fn zone_of(name: &str) -> Option<Zone> {
    if OFFSET_ZONE.is_match(name) {
        let sign = if name.starts_with('-') { -1 } else { 1 };
        let digits: String = name[1..].chars().filter(char::is_ascii_digit).collect();
        let hours: i32 = digits[..2].parse().ok()?;
        let minutes: i32 = digits.get(2..4).map_or(Some(0), |minutes| minutes.parse().ok())?;
        return Some(Zone::Fixed(sign * (hours * 3600 + minutes * 60)));
    }
    let lower = name.to_lowercase();
    let known = ACCEPTED.iter().find(|known| known.to_lowercase() == lower)?;
    Some(Zone::Named { tz: bk_base::time::zone(known)?, key: lower })
}

/// Whether Intl would take this as a time zone.
fn is_zone(name: &str) -> bool {
    OFFSET_ZONE.is_match(name) || ACCEPTED.iter().any(|known| known.eq_ignore_ascii_case(name))
}

/// Validates and trims an IANA time zone string (at most 64 characters, no control or invisible
/// characters, one that Intl takes). Returns the trimmed string, or nothing if it is invalid.
pub fn normalize_time_zone(value: &str) -> Option<String> {
    let trimmed = js::trim(value);
    if trimmed.is_empty() || js::len(trimmed) > MAX_TIMEZONE_LENGTH || TIMEZONE_CONTROL.is_match(trimmed) || !is_zone(trimmed) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn normalize_value(value: &Value) -> Option<String> {
    normalize_time_zone(value.as_str()?)
}

/// This computer's time zone (falling back to UTC).
pub fn host_local_zone() -> String {
    normalize_time_zone(&bk_base::time::local_zone()).unwrap_or_else(|| "UTC".into())
}

const INVALID_ZONE: &str = "use an IANA time zone such as America/Chicago.";

/// Validates an optional IANA time zone input. Null and "" are no zone; anything else that is not
/// one refuses in plain words.
pub fn validate_time_zone_input(value: &Value, label: &str) -> Result<Option<String>> {
    if value.is_null() || value.as_str() == Some("") {
        return Ok(None);
    }
    match normalize_value(value) {
        Some(zone) => Ok(Some(zone)),
        None => refuse!("Invalid {label}: {INVALID_ZONE}"),
    }
}

/// `settings.timezones`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TimeZones {
    /// The home place.
    pub home: Option<String>,
    /// The work place.
    pub work: Option<String>,
}

impl TimeZones {
    /// The place as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        Fields::new().put("home", self.home.clone().map_or(Value::Null, Value::from)).put("work", self.work.clone().map_or(Value::Null, Value::from)).value()
    }
}

/// Validates and merges `settings.timezones = { home, work }` against the current value. Only `home`
/// and `work` are accepted; an invalid zone, or one with control characters, is refused. `value` is
/// `None` when the setting is not given, which keeps the current one.
pub fn timezones_field(value: Option<&Value>, current: &Value) -> Result<TimeZones> {
    let base = TimeZones { home: normalize_value(current.at("home")), work: normalize_value(current.at("work")) };
    let Some(value) = value else { return Ok(base) };
    if value.is_null() {
        return Ok(TimeZones::default());
    }
    let Some(fields) = value.as_object() else { refuse!("Invalid timezones setting.") };
    if let Some(unknown) = fields.keys().find(|key| !matches!(key.as_str(), "home" | "work")) {
        refuse!("Unknown timezones field: {unknown}");
    }
    let pick = |key: &str, label: &str, kept: Option<String>| -> Result<Option<String>> {
        if fields.contains_key(key) { validate_time_zone_input(fields.at(key), label) } else { Ok(kept) }
    };
    Ok(TimeZones { home: pick("home", "home time zone", base.home.clone())?, work: pick("work", "work time zone", base.work.clone())? })
}

/// Which zone a turn is in, and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resolved {
    /// The time zone.
    pub zone: String,
    /// "client", "home" or "host".
    pub source: &'static str,
    /// The home place.
    pub home: Option<String>,
    /// The work place.
    pub work: Option<String>,
}

impl Resolved {
    /// The result as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        let text = |value: &Option<String>| value.clone().map_or(Value::Null, Value::from);
        Fields::new().put("zone", self.zone.clone()).put("source", self.source).put("home", text(&self.home)).put("work", text(&self.work)).value()
    }
}

fn fallback_zone(host_zone: Option<&str>) -> String {
    host_zone.and_then(normalize_time_zone).unwrap_or_else(host_local_zone)
}

/// Resolves the active IANA time zone: the turn's `tz` when valid ("client"), else the owner's
/// `settings.timezones.home` ("home"), else this computer's ("host"). `work` is kept apart.
pub fn resolve_time_zone(message_tz: &Value, settings: &Value, host_zone: Option<&str>) -> Resolved {
    let zones = settings.at("timezones");
    let (home, work) = (normalize_value(zones.at("home")), normalize_value(zones.at("work")));
    if let Some(zone) = normalize_value(message_tz) {
        return Resolved { zone, source: "client", home, work };
    }
    if let Some(zone) = home.clone() {
        return Resolved { zone, source: "home", home, work };
    }
    Resolved { zone: fallback_zone(host_zone), source: "host", home, work }
}

/// The owner's zone for proactive checks and nightly upkeep: `settings.timezones.home` when set,
/// else this computer's.
pub fn resolve_owner_host_time_zone(settings: &Value, host_zone: Option<&str>) -> Resolved {
    resolve_time_zone(&Value::Null, settings, host_zone)
}

const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// `GMT-3:30`: how a zone without a name of its own is written.
fn offset_name(seconds: i32) -> String {
    let sign = if seconds < 0 { '-' } else { '+' };
    let seconds = seconds.abs();
    let (hours, minutes, rest) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    let mut name = format!("GMT{sign}{hours}");
    if minutes != 0 || rest != 0 {
        name.push_str(&format!(":{minutes:02}"));
    }
    if rest != 0 {
        name.push_str(&format!(":{rest:02}"));
    }
    name
}

fn zone_name(zone: &Zone, offset: i32) -> String {
    if let Zone::Named { key, .. } = zone
        && let Ok(at) = ZONES.binary_search_by(|(name, _)| (*name).cmp(key.as_str()))
        && let Some((_, name)) = GROUPS[ZONES[at].1].iter().find(|(seconds, _)| *seconds == offset)
    {
        return (*name).to_owned();
    }
    offset_name(offset)
}

/// What `Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "short",
/// day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })` writes for a
/// moment: "Mon, Dec 21, 2026, 2:41 PM CST". Nothing for a moment before year 1 or after year 9999.
pub fn local_time_text(zone: &str, ms: i64) -> Option<String> {
    let zone = zone_of(zone)?;
    let at = Timestamp::from_millisecond(ms).ok()?;
    let tz = match &zone {
        Zone::Named { tz, .. } => tz.clone(),
        Zone::Fixed(seconds) => TimeZone::fixed(Offset::from_seconds(*seconds).ok()?),
    };
    let local = at.to_zoned(tz.clone());
    let offset = tz.to_offset(at).seconds();
    if local.year() < 1 {
        return None;
    }
    let hour = local.hour();
    let clock = if hour % 12 == 0 { 12 } else { hour % 12 };
    Some(format!(
        "{}, {} {}, {}, {clock}:{:02} {} {}",
        WEEKDAYS[usize::try_from(local.weekday().to_monday_zero_offset()).ok()?],
        MONTHS[usize::try_from(local.month() - 1).ok()?],
        local.day(),
        local.year(),
        local.minute(),
        if hour < 12 { "AM" } else { "PM" },
        zone_name(&zone, offset),
    ))
}

/// The line that tells a model the zone, and what time it is there, for an owner's turn:
/// `[Time zone: America/Chicago (source: client); local time: Mon, Dec 21, 2026, 2:41 PM CST; home: …]`.
pub fn format_turn_time_zone_metadata(message_tz: &Value, settings: &Value, host_zone: Option<&str>, now: i64) -> String {
    let resolved = resolve_time_zone(message_tz, settings, host_zone);
    let mut parts = vec![format!("Time zone: {} (source: {})", resolved.zone, resolved.source)];
    // The zone is kept even when the time can't be written.
    if let Some(local) = local_time_text(&resolved.zone, now) {
        parts.push(format!("local time: {local}"));
    }
    if let Some(home) = resolved.home.as_deref().filter(|home| *home != resolved.zone) {
        parts.push(format!("home: {home}"));
    }
    if let Some(work) = resolved.work.as_deref().filter(|work| *work != resolved.zone) {
        parts.push(format!("work: {work}"));
    }
    format!("[{}]", parts.join("; "))
}

pattern!(HOME_ADDRESS_LINE, i, r"^(?:home\s+address|street\s+address|my\s+address)\s*[:=]\s*(.+)$");
pattern!(LIST_MARK, r"^\s*[-*•]\s*");

/// Reads an explicitly written `Home address:` line from the owner's own USER.md, on demand. Used
/// only as the last step of [`resolve_location`]; never put in prompts or memory.
pub fn extract_home_address_from_user_md(raw: &str) -> Option<String> {
    if js::trim(raw).is_empty() {
        return None;
    }
    for raw_line in crate::util::split_lines(raw) {
        let line = js::trim(&LIST_MARK.replace(raw_line, "")).to_owned();
        if let Some(found) = HOME_ADDRESS_LINE.captures(&line) {
            let value = js::trim(&found[1]);
            if !value.is_empty() && js::len(value) <= 240 {
                return Some(value.to_owned());
            }
        }
    }
    None
}

fn trimmed_label(value: &Value) -> Option<String> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// The place someone named in the chat, when they did.
pub fn clean_stated_location(value: &Value) -> Option<Value> {
    let label = match value {
        Value::String(_) => trimmed_label(value),
        Value::Object(_) => labelled(value, "label", "text"),
        _ => None,
    }?;
    Some(Fields::new().put("label", label).value())
}

/// The first of two text fields that is text, trimmed, when it has words.
fn labelled(value: &Value, first: &str, second: &str) -> Option<String> {
    let field = if value.at(first).is_string() {
        first
    } else if value.at(second).is_string() {
        second
    } else {
        return None;
    };
    trimmed_label(value.at(field))
}

fn clean_message_location(value: &Value) -> Option<Value> {
    if value.is_string() {
        return trimmed_label(value).map(|label| Fields::new().put("label", label).value());
    }
    if !value.is_object() {
        return None;
    }
    let mut out = Map::new();
    for key in ["label", "name", "city", "region", "country", "address", "street", "postalCode"] {
        if let Some(text) = trimmed_label(value.at(key)) {
            out.insert(key.into(), text.into());
        }
    }
    let pick = |keys: &[&str]| keys.iter().find_map(|key| finite(value.at(key)).map(|number| (number, value.at(key).clone())));
    if let (Some((lat, lat_value)), Some((lon, lon_value))) = (pick(&["latitude", "lat"]), pick(&["longitude", "lon", "lng"]))
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lon)
    {
        out.insert("latitude".into(), lat_value);
        out.insert("longitude".into(), lon_value);
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn clean_last_seen(value: &Value) -> Option<Value> {
    if value.is_string() {
        return trimmed_label(value).map(|label| Fields::new().put("label", label).value());
    }
    if !value.is_object() {
        return None;
    }
    let label = labelled(value, "label", "location")?;
    Some(
        Fields::new()
            .put("label", label)
            .maybe("event", value.text("event").filter(|event| matches!(*event, "enter" | "exit")))
            .maybe("at", finite(value.at("at")).map(|_| value.at("at").clone()))
            .value(),
    )
}

/// What is known when the person's location is asked for.
#[derive(Clone, Debug)]
pub struct LocationContext {
    /// Whether the chat is private to the turn's person. A shared chat gets no location.
    pub private_chat: bool,
    /// Something the person said: text, or `{ label }` / `{ text }`.
    pub stated_in_chat: Value,
    /// A location shared in the message.
    pub message_location: Value,
    /// An interactive turn of the owner, which may read the phone.
    pub interactive: bool,
    /// False when the person's settings forbid reading the phone.
    pub allow_phone_read: bool,
    /// The last place seen: `{ label, event, at }`. Never coordinates.
    pub last_seen: Value,
    /// The owner's home address, read from their profile on demand.
    pub home_address: Value,
}

impl Default for LocationContext {
    fn default() -> Self {
        Self {
            private_chat: false,
            stated_in_chat: Value::Null,
            message_location: Value::Null,
            interactive: false,
            allow_phone_read: true,
            last_seen: Value::Null,
            home_address: Value::Null,
        }
    }
}

fn found(source: &str, location: Value, sensitive: bool, skipped: Option<&str>, note: &str) -> Value {
    Fields::new()
        .put("found", true)
        .put("source", source)
        .put("location", location)
        .put("sensitive", sensitive)
        .put("ephemeral", true)
        .maybe("phoneReadSkipped", skipped)
        .put("note", note)
        .value()
}

/// Where the person is, in this order: what they stated in the chat, a location shared in the
/// message, a fresh read of their phone (`read_phone`, interactive owner turns only, never in
/// routines, proactive checks or unattended runs), the last place seen, their home address, else
/// nowhere. Steps 4 and 5 are the owner's; the caller leaves them out of a member's turn. A chat that
/// is not private to the turn's person gets nothing at once. Every answer says which `source` it used
/// and that a precise location is not to be kept.
pub async fn resolve_location<F, Fut>(ctx: &LocationContext, read_phone: Option<F>) -> Value
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = std::result::Result<Value, Error>>,
{
    if !ctx.private_chat {
        return Fields::new()
            .put("found", false)
            .put("source", "none")
            .put("location", Value::Null)
            .put("sensitive", false)
            .put("ephemeral", true)
            .put("note", "Location is not accessible in shared or channel chats.")
            .value();
    }
    if let Some(stated) = clean_stated_location(&ctx.stated_in_chat) {
        return Fields::new()
            .put("found", true)
            .put("source", "stated_in_chat")
            .put("location", stated)
            .put("sensitive", false)
            .put("ephemeral", true)
            .put("note", "Resolved from what the person stated in this chat (source: stated_in_chat).")
            .value();
    }
    if let Some(shared) = clean_message_location(&ctx.message_location) {
        let precise = shared.truthy("address") || shared.truthy("street") || (shared.has("latitude") && shared.has("longitude"));
        return found(
            "message_location",
            shared,
            precise,
            None,
            "Resolved from a location shared in the message (source: message_location). Do not store precise location in memory or prompts.",
        );
    }
    let mut skipped = None;
    match read_phone {
        Some(read) if ctx.interactive && ctx.allow_phone_read => match read().await {
            Ok(reading) => {
                if let Some(cleaned) = clean_message_location(&reading) {
                    return found(
                        "phone_read",
                        cleaned,
                        true,
                        None,
                        "Resolved from a fresh phone location read (source: phone_read). State this source and never save coordinates or street addresses to memory, bank, wiki, or cards.",
                    );
                }
            }
            Err(_) => skipped = Some("unavailable"),
        },
        _ if !ctx.interactive => skipped = Some("unattended"),
        _ => {}
    }
    if let Some(seen) = clean_last_seen(&ctx.last_seen) {
        return found("last_seen", seen, false, skipped, "Resolved from the last seen place on file (source: last_seen).");
    }
    if let Some(address) = trimmed_label(&ctx.home_address) {
        let location = Fields::new().put("address", address).value();
        return found(
            "home_address",
            location,
            true,
            skipped,
            "Resolved from the owner's home address (source: home_address). State this source and never store the street address in memory, bank, wiki, or cards.",
        );
    }
    Fields::new()
        .put("found", false)
        .put("source", "none")
        .put("location", Value::Null)
        .put("sensitive", false)
        .put("ephemeral", true)
        .maybe("phoneReadSkipped", skipped)
        .put("note", "No location source was available (source: none). Do not infer a precise location from a time zone.")
        .value()
}

pattern!(LOCATION_TOOL, r"(?:^|__|_)(?:resolve_location|phone_location)$");
pattern!(PHONE_LOCATION_TOOL, r"(?:^|__)phone_location$");

/// Whether a tool resolves or reads location (`resolve_location`, `phone_location`).
pub fn is_location_tool_name(name: &str) -> bool {
    LOCATION_TOOL.is_match(js::trim(name))
}

fn parse_loose(raw: &Value) -> Value {
    match raw {
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        other => other.clone(),
    }
}

/// What is kept of a location tool's input: only how exact it was asked to be (`detail`), never free
/// text or an address. For any other tool the input is returned as it is.
pub fn redact_location_step_input(name: &str, raw: Option<&Value>) -> Value {
    if !is_location_tool_name(name) {
        return raw.cloned().unwrap_or(Value::Null);
    }
    let Some(raw) = raw.filter(|raw| !raw.is_null() && raw.as_str() != Some("")) else { return "".into() };
    let parsed = parse_loose(raw);
    match parsed.text("detail").filter(|detail| matches!(*detail, "exact" | "city")) {
        Some(detail) => js::stringify(&Fields::new().put("detail", detail).value()).into(),
        None => "{}".into(),
    }
}

/// What is kept of a location tool's output: only `{ found, source, granularity, status }` — never
/// coordinates, a street address, a city or a raw location. Works on fresh results and on saved steps.
/// For any other tool the output is returned as it is.
pub fn redact_location_step_output(name: &str, raw: Option<&Value>, status_hint: &str) -> Value {
    if !is_location_tool_name(name) {
        return raw.cloned().unwrap_or(Value::Null);
    }
    let unavailable = if status_hint == "error" { "error" } else { "unavailable" };
    let write = |found: bool, source: &str, granularity: &str, status: &str| -> Value {
        js::stringify(&Fields::new().put("found", found).put("source", source).put("granularity", granularity).put("status", status).value()).into()
    };
    let Some(raw) = raw.filter(|raw| !raw.is_null() && raw.as_str() != Some("")) else { return write(false, "none", "none", unavailable) };
    let phone = PHONE_LOCATION_TOOL.is_match(name);
    let parsed = parse_loose(raw);
    if !parsed.is_object() {
        return write(false, if phone { "phone_read" } else { "none" }, "none", if status_hint == "error" { "error" } else { "redacted" });
    }
    let source = parsed.text("source").filter(|source| LOCATION_SOURCES.contains(source)).unwrap_or(if phone { "phone_read" } else { "none" });
    let loc =
        if truthy(parsed.at("location")) && (parsed.at("location").is_object() || parsed.at("location").is_array()) { parsed.at("location") } else { &parsed };
    let has = |keys: &[&str]| keys.iter().any(|key| truthy(loc.at(key)));
    let exact = has(&["address", "street"]) || ["latitude", "longitude", "lat", "lon", "lng"].iter().any(|key| loc.has(key));
    let city = has(&["city", "region", "country"]);
    let place = has(&["label", "name"]);
    let found_here = parsed.flag("found").unwrap_or(exact || city || place);
    let granularity = match parsed.text("granularity").filter(|granularity| matches!(*granularity, "none" | "place" | "city" | "exact")) {
        Some(given) => given,
        None if !found_here => "none",
        None if exact => "exact",
        None if city => "city",
        None => "place",
    };
    let status = match parsed.text("status").filter(|status| matches!(*status, "ok" | "unavailable" | "error")) {
        Some(given) => given,
        None if found_here => "ok",
        None => unavailable,
    };
    write(found_here, source, granularity, status)
}
