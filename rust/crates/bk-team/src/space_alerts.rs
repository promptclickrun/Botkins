//! Alerts about spaces: who is told, and the words.
//!
//! Follows mobile/link-host/space-alerts.mjs ("spaces-v1", "Notifications"). The app says what happened
//! with one host-side call; this module picks who is told and writes the words.
//!
//! - A note from another person goes right away to everyone who can open the space and has not set
//!   "Notify me" to Off.
//! - A change another person made goes right away to those who chose "Every change", at most once in ten
//!   minutes for each space and person.
//! - Once a day, from 8:00 until noon in this computer's time zone, a person is told what changed in their
//!   spaces since they last opened them (or since the last such alert), in one alert.
//!
//! Nobody is told of their own change, of a space they are looking at now, or of a space their device is not
//! shown. Nothing a person wrote is kept here. The JavaScript runs [`SpaceAlerts::daily`] from its own
//! interval; here the wirer calls it every [`EVERY_MS`] milliseconds, and once at the start.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Map, Value, js, json::number, now_ms, time::in_zone};
use regex::Regex;

use crate::{
    dynamic::{D, string_of},
    spaces::{Spaces, SpacesHost},
    views::OWNER,
};

/// "Every change": at most one alert for each space and person in this long.
pub const THROTTLE_MS: i64 = 10 * 60_000;
/// The once-a-day alert is sent from this hour until [`UNTIL`], in the computer's time zone.
pub const HOUR: u32 = 8;
/// A computer that wakes after this hour waits for the next day.
pub const UNTIL: u32 = 12;
/// How often the day's alert is looked for.
pub const EVERY_MS: i64 = 5 * 60_000;
const TEXT: usize = 180;
const LABEL: usize = 80;
/// How many names a line lists before "and 2 more".
const NAMES: usize = 2;

static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("the pattern is valid"));

fn first(name: &str) -> String {
    js::trim(name).split(js::is_space).next().filter(|word| !word.is_empty()).unwrap_or("Someone").to_owned()
}

fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// One line of what a person wrote, with no Markdown marks, cut for a banner.
pub fn line(text: &str, max: usize) -> String {
    let found = text.split('\n').map(js::trim).find(|part| !part.is_empty()).unwrap_or("");
    // A heading mark: one to six "#" and then white space.
    let hashes = found.bytes().take_while(|byte| *byte == b'#').count();
    let found = match found[hashes..].chars().next() {
        Some(c) if (1..=6).contains(&hashes) && js::is_space(c) => js::trim_start(&found[hashes..]),
        _ => found,
    };
    let found: String = found.chars().filter(|c| !matches!(c, '*' | '_' | '`' | '~')).collect();
    let plain = LINK.replace_all(&found, "$1");
    js::ellipsis(&plain, max)
}

/// "Signups", "Signups and Runway", "Signups, Runway and 2 more".
fn listed(names: &[String], total: usize) -> String {
    let shown = &names[..names.len().min(NAMES)];
    if total > shown.len() {
        return format!("{} and {} more", shown.join(", "), total - shown.len());
    }
    match shown {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// A space's name as this person reads it: another person's built-in space says whose it is ("Maya's Today").
pub fn space_name(space: &Value) -> String {
    let space = D::of(space);
    let by = space.g("by").g("name");
    if space.g("builtin").truthy() && !space.g("mine").truthy() && by.truthy() {
        format!("{}'s {}", first(&string_of(by)), string_of(space.g("name")))
    } else {
        string_of(space.g("name"))
    }
}

/// What the app says happened: a note or a change, cut to its shape.
#[derive(Clone, Debug, PartialEq)]
pub struct SpaceEvent {
    /// The space.
    pub space_id: String,
    /// Who did it.
    pub by: String,
    /// "note" or "change".
    pub kind: &'static str,
    /// The panel it was in.
    pub panel_id: Option<String>,
    /// What was written (notes).
    pub text: Option<String>,
    /// What changed (changes).
    pub label: Option<String>,
}

impl SpaceEvent {
    /// As the JavaScript's object, fields in its order.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("spaceId".into(), self.space_id.as_str().into());
        out.insert("by".into(), self.by.as_str().into());
        out.insert("kind".into(), self.kind.into());
        for (name, value) in [("panelId", &self.panel_id), ("text", &self.text), ("label", &self.label)] {
            if let Some(value) = value {
                out.insert(name.into(), value.as_str().into());
            }
        }
        Value::Object(out)
    }
}

/// What the app may say happened, cut to its shape, or nothing.
pub fn clean_space_event(event: &Value) -> Option<SpaceEvent> {
    let text = |value: D, max: usize| value.str().filter(|text| !text.is_empty() && js::len(text) <= max && !text.contains('\0')).map(str::to_owned);
    let event = D::of(event);
    if !event.object_like() {
        return None;
    }
    let space_id = text(event.g("spaceId"), 200)?;
    let by = text(event.g("by"), 200)?;
    let kind = ["note", "change"].into_iter().find(|kind| event.g("kind").is_str(kind))?;
    let panel_id = text(event.g("panelId"), 200);
    let written = event.g("text").str().filter(|text| !js::trim(text).is_empty()).map(|text| js::head(text, 4_000).to_owned());
    let label = event.g("label").str().filter(|text| !js::trim(text).is_empty()).map(|label| js::head(&js::one_line(label), LABEL).to_owned());
    Some(SpaceEvent { space_id, by, kind, panel_id, text: written, label })
}

fn alert(title: String, message: String) -> Value {
    bk_base::json!({ "t": title, "m": message })
}

/// A note or a change, as an alert for one person. With `previews` off, what was written stays out of it:
/// the title still says who and where.
pub fn event_alert(event: &SpaceEvent, space: &Value, by_name: &str, panel_title: Option<&str>, previews: bool) -> Value {
    let title = js::head(&format!("{} in {}", first(by_name), space_name(space)), 80).to_owned();
    if event.kind == "note" {
        let said = if previews { Some(line(event.text.as_deref().unwrap_or(""), TEXT)).filter(|said| !said.is_empty()) } else { None };
        return alert(title, said.unwrap_or_else(|| "Wrote a note.".to_owned()));
    }
    let label = event.label.as_deref().filter(|label| !label.is_empty()).map(|label| {
        let mut chars = label.chars();
        chars.next().map(|c| c.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default()
    });
    let message = match (previews, label, panel_title.filter(|title| !title.is_empty())) {
        (true, Some(label), _) if !label.is_empty() => label,
        (true, _, Some(title)) => format!("Changed {}", line(title, 80)),
        _ => "Changed a panel.".to_owned(),
    };
    alert(title, message)
}

/// One space that changed, for the once-a-day alert.
#[derive(Clone, Debug, PartialEq)]
pub struct News {
    /// The space, as a person is sent it.
    pub space: Value,
    /// The titles of what changed in it.
    pub titles: Vec<String>,
    /// How many things changed (can be more than there are titles).
    pub total: usize,
    /// Whether they are cards (Feed, Ideas, Goals) and not panels.
    pub cards: bool,
}

/// The once-a-day alert for one person, or nothing when no space changed. One space: its name, and "3 panels
/// changed overnight: Signups, Runway and 1 more." Several: "Spaces", and "Launch and Money changed overnight."
pub fn digest_alert(news: &[News], previews: bool) -> Option<Value> {
    let [one] = news else {
        if news.is_empty() {
            return None;
        }
        let message = if previews {
            format!("{} changed overnight.", listed(&news.iter().map(|one| space_name(&one.space)).collect::<Vec<_>>(), news.len()))
        } else {
            format!("{} changed overnight.", count(news.len(), "space", "spaces"))
        };
        return Some(alert("Spaces".to_owned(), message));
    };
    let what = if one.cards { count(one.total, "card", "cards") } else { count(one.total, "panel", "panels") };
    let named: Vec<String> = one.titles.iter().map(|title| line(title, 40)).filter(|title| !title.is_empty()).collect();
    let tail = if previews && !named.is_empty() { format!(": {}.", listed(&named, one.total)) } else { ".".to_owned() };
    Some(alert(js::head(&space_name(&one.space), 80).to_owned(), format!("{what} changed overnight{tail}")))
}

/// What this module needs from the host it runs in, beside the spaces themselves.
pub trait AlertsHost: SpacesHost {
    /// The paired devices, each `{ memberId?, … }`.
    fn devices(&self) -> Vec<Value>;
    /// The spaces that device is shown, as `SpaceSummary[]` (an owner device with Admin mode off is shown fewer). They are
    /// made from `spaces`, which the caller holds locked: asking for that lock again would wait for ever.
    fn shown(&self, spaces: &Spaces, device: &Value) -> Vec<Value>;
    /// A panel's or a card's title.
    fn title(&self, item_id: &str) -> Option<String>;
    /// The bot a panel or card belongs to, when the host tells.
    fn item_bot(&self, _item_id: &str) -> Option<String> {
        None
    }
    /// Whether the host tells which bot a panel or card belongs to ([`AlertsHost::item_bot`]).
    fn knows_item_bots(&self) -> bool {
        false
    }
    /// Whether that device's notifications are on, and its "Spaces" choice (and per-bot filter) allows it.
    fn wants(&self, device: &Value, bot_id: Option<&str>) -> bool;
    /// Whether that device shows what was written.
    fn previews(&self, device: &Value) -> bool;
    /// Sends one sealed alert. Answers whether it went.
    fn send(&mut self, device: &Value, content: Value) -> bool;
    /// The day of a time in this computer's own time zone, as "2026-11-21", and its hour.
    fn local_day(&self, time: i64) -> (String, u32) {
        let at = in_zone(time, None);
        (format!("{:04}-{:02}-{:02}", at.year(), at.month(), at.day()), u32::try_from(at.hour()).unwrap_or(0))
    }
}

/// What was sent lately, so "Every change" does not repeat itself.
#[derive(Debug, Default)]
pub struct SpaceAlerts {
    /// "person:space" → when an "Every change" alert last went.
    last: HashMap<String, i64>,
}

fn person_of(device: &Value) -> String {
    let id = D::of(device).g("memberId");
    if id.nullish() { OWNER.to_owned() } else { string_of(id) }
}

impl SpaceAlerts {
    /// The app says a person wrote a note or changed a panel. Answers how many alerts were sent. Nothing goes
    /// to the person who did it, to someone looking at the space now, to someone whose "Notify me" does not
    /// ask for it, or to a device that is not shown the space.
    pub fn event<H: AlertsHost>(&mut self, spaces: &Spaces, host: &mut H, input: &Value) -> usize {
        let Some(event) = clean_space_event(input) else { return 0 };
        if !spaces.on(host) {
            return 0;
        }
        let looking: Vec<String> = spaces
            .here()
            .get(&event.space_id)
            .map(|people| people.iter().filter_map(|one| D::of(one).g("id").str().map(str::to_owned)).collect())
            .unwrap_or_default();
        let by_name = host.names().get(&event.by).cloned().unwrap_or_default();
        let panel_title = event.panel_id.as_deref().and_then(|panel| host.title(panel));
        let panel_bot = event.panel_id.as_deref().filter(|_| host.knows_item_bots()).and_then(|panel| host.item_bot(panel));
        let now = now_ms();
        let mut told: Vec<String> = Vec::new();
        let mut sent = 0;
        for device in host.devices() {
            let person = person_of(&device);
            if person == event.by || looking.contains(&person) || !host.wants(&device, panel_bot.as_deref()) {
                continue;
            }
            let shown = host.shown(spaces, &device);
            let Some(space) = shown.iter().find(|one| D::of(one).g("id").is_str(&event.space_id)) else { continue };
            let notify = D::of(space).g("notify");
            if notify.is_str("off") || (event.kind == "change" && !notify.is_str("all")) {
                continue;
            }
            let key = format!("{person}:{}", event.space_id);
            // One alert in ten minutes for each space and person; a person's several phones each get that one.
            if event.kind == "change" && !told.contains(&key) && now - self.last.get(&key).copied().unwrap_or(0) < THROTTLE_MS {
                continue;
            }
            if !told.contains(&key) {
                told.push(key);
            }
            let mut content = event_alert(&event, space, &by_name, panel_title.as_deref(), host.previews(&device));
            if let Some(fields) = content.as_object_mut() {
                fields.insert("k".into(), "space".into());
                fields.insert("s".into(), event.space_id.as_str().into());
                if let Some(panel) = &event.panel_id {
                    fields.insert("p".into(), panel.as_str().into());
                }
            }
            if host.send(&device, content) {
                sent += 1;
            }
        }
        if event.kind == "change" {
            for key in told {
                self.last.insert(key, now);
            }
        }
        sent
    }

    /// The once-a-day alert, when its time has come: from 8:00 until noon in this computer's time zone, once
    /// for each day. What it tells of is what changed since each person last opened a space, or since the
    /// last such alert. Answers how many alerts were sent.
    pub fn daily<H: AlertsHost>(&mut self, spaces: &Spaces, host: &mut H) -> usize {
        if !spaces.on(host) {
            return 0;
        }
        let now = now_ms();
        let (day, hour) = host.local_day(now);
        let team = host.team();
        let before = D::of(&team).g("spaceDigest");
        // The first look only notes the time. Without it, the first morning would tell everyone that every
        // space they never opened "changed overnight".
        if !before.truthy() {
            self.mark(host, &team, "", now);
            return 0;
        }
        if !(HOUR..UNTIL).contains(&hour) || before.g("day").is_str(&day) {
            return 0;
        }
        let Some(_) = host.records() else { return 0 };
        let since = crate::dynamic::number_or_zero(before.g("at"));
        let here = spaces.here();
        let mut by_person: HashMap<String, Vec<(Value, Vec<Value>)>> = HashMap::new();
        let mut sent = 0;
        for device in host.devices() {
            let person = person_of(&device);
            if !host.wants(&device, None) {
                continue;
            }
            if !by_person.contains_key(&person) {
                by_person.insert(person.clone(), spaces.news(host, &person, since));
            }
            let shown: Vec<Value> = host.shown(spaces, &device).iter().filter_map(|space| D::of(space).g("id").0.cloned()).collect();
            let mut news: Vec<News> = Vec::new();
            for (space, items) in &by_person[&person] {
                let id = D::of(space).g("id");
                let looking = id.str().and_then(|id| here.get(id)).is_some_and(|people| people.iter().any(|one| D::of(one).g("id").is_str(&person)));
                if !id.0.is_some_and(|id| shown.contains(id)) || looking {
                    continue;
                }
                let kept: Vec<&Value> = if host.knows_item_bots() {
                    items.iter().filter(|item| host.wants(&device, item.as_str().and_then(|item| host.item_bot(item)).as_deref())).collect()
                } else {
                    items.iter().collect()
                };
                let titles: Vec<String> =
                    kept.iter().filter_map(|item| item.as_str().and_then(|item| host.title(item))).filter(|title| !title.is_empty()).collect();
                let builtin = D::of(space).g("builtin");
                if kept.is_empty() {
                    continue;
                }
                news.push(News { space: space.clone(), titles, total: kept.len(), cards: builtin.truthy() && !builtin.is_str("today") });
            }
            let Some(mut content) = digest_alert(&news, host.previews(&device)) else { continue };
            // One space: a tap opens it. Several: the list of spaces.
            if let Some(fields) = content.as_object_mut() {
                fields.insert("k".into(), "space".into());
                if let [only] = news.as_slice() {
                    fields.insert("s".into(), D::of(&only.space).g("id").0.cloned().unwrap_or(Value::Null));
                }
            }
            if host.send(&device, content) {
                sent += 1;
            }
        }
        // The day is marked whether or not anything was sent: tomorrow's alert tells of what changes from now.
        let team = host.team();
        self.mark(host, &team, &day, now);
        sent
    }

    fn mark<H: AlertsHost>(&self, host: &mut H, team: &Value, day: &str, at: i64) {
        let mut out = team.as_object().cloned().unwrap_or_default();
        out.insert("spaceDigest".into(), bk_base::json!({ "day": day, "at": number(at as f64) }));
        host.set_team(Value::Object(out));
    }
}
