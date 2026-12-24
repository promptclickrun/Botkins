//! Who may change what of a bot's Proactive agent ("proactive-team-v1"). Follows mobile/link-host/proactive-rules.mjs.
//!
//! A bot looks out for several people. What they share (how often it checks, the cap, what it watches, its
//! rules, look-around, `setUp`, the bot's switch) is the bot's. `people` holds each person's own entry:
//! `{ on, notify }`.
//!
//! - The owner changes anything, and adds or takes out anyone whose role sees the bot.
//! - A member changes only their own entry. They add themselves only when their role manages the bot.
//! - A member whose role manages the bot may also finish the setup steps and change what the people share,
//!   but never look-around (it reads the computer's own accounts), the tasks watch (tasks are the owner's),
//!   or turn the bot off or resume one the owner paused.
//! - A member whose role doesn't see the bot may do nothing.
//!
//! Nobody is told of another person's alerts: an entry has no field for that, and the app refuses one.

use bk_base::{Map, Result, Value, js, json, refuse};

use crate::dynamic::{D, find_id, keys_of, put_defined, strict_equals};

/// The owner's person id.
pub const OWNER: &str = "owner";
/// The capability that says a computer understands active hours.
pub const PROACTIVE_HOURS: &str = "proactive-active-hours-v1";
/// What a bot's people share, as a patch may name it.
pub const SHARED_FIELDS: [&str; 9] = ["enabled", "setUp", "every", "sweepHours", "maxPerDay", "activeHours", "deliver", "watch", "instructions"];

/// Active hours that are off, as a bot starts.
pub fn default_active_hours() -> Value {
    json!({ "enabled": false, "from": "07:00", "to": "22:00" })
}

/// The source hints a bot may be given: nothing for automatic (`null` or "auto"), else up to 64 texts of 1 to
/// 200 characters. Old apps' `[]` (caution) and lists stay as they were; there is no list of topics.
pub fn normalize_record_types(value: Option<&Value>) -> Result<Option<Vec<String>>> {
    let value = D(value);
    if value.nullish() || value.is_str("auto") {
        return Ok(None);
    }
    let items = value.arr().filter(|items| items.len() <= 64);
    let bad = |item: &Value| item.as_str().is_none_or(|text| js::trim(text).is_empty() || js::len(text) > 200 || text.chars().any(|c| c <= '\u{1f}'));
    let Some(items) = items.filter(|items| !items.iter().any(bad)) else {
        refuse!("Use up to 64 source hints of 1 to 200 characters each.");
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let text = js::trim(item.as_str().unwrap_or_default());
        if !out.iter().any(|seen| seen == text) {
            out.push(text.to_owned());
        }
    }
    Ok(Some(out))
}

fn plain(value: D) -> bool {
    value.truthy() && value.obj().is_some()
}

/// `^([01]\d|2[0-3]):[0-5]\d$`
fn is_clock(time: D) -> bool {
    let Some(text) = time.str() else {
        return false;
    };
    let digits: Vec<char> = text.chars().collect();
    let [h1, h2, ':', m1, m2] = digits[..] else {
        return false;
    };
    let hour = matches!(h1, '0' | '1') && h2.is_ascii_digit() || h1 == '2' && matches!(h2, '0'..='3');
    hour && matches!(m1, '0'..='5') && m2.is_ascii_digit()
}

/// A window of active hours, checked. It is one setting: an omitted day list means every opening day,
/// overnight included.
pub fn active_hours_field(value: Option<&Value>) -> Result<Value> {
    let value = D(value);
    if !plain(value)
        || !(value.g("enabled").is_true() || value.g("enabled").is_false())
        || keys_of(value).iter().any(|key| !["enabled", "from", "to", "days"].contains(&key.as_str()))
    {
        refuse!("Choose active hours with a start and end time.");
    }
    let (from, to, days) = (value.g("from"), value.g("to"), value.g("days"));
    if !is_clock(from) || !is_clock(to) || from == to {
        refuse!("Use different HH:MM times for active hours.");
    }
    let mut kept: Option<Vec<i64>> = None;
    if days.defined() {
        let listed = days.arr().filter(|list| !list.is_empty() && list.len() <= 7);
        let whole: Option<Vec<i64>> = listed.and_then(|list| list.iter().map(|day| js::integer(day).filter(|day| (0..=6).contains(day))).collect());
        let Some(whole) = whole else {
            refuse!("Choose at least one day for active hours (0 for Sunday through 6 for Saturday).");
        };
        let mut sorted = whole;
        sorted.sort_unstable();
        sorted.dedup();
        kept = Some(sorted);
    }
    let mut out = Map::new();
    out.insert("enabled".into(), value.g("enabled").0.cloned().unwrap_or(Value::Null));
    out.insert("from".into(), from.0.cloned().unwrap_or(Value::Null));
    out.insert("to".into(), to.0.cloned().unwrap_or(Value::Null));
    if let Some(days) = kept {
        out.insert("days".into(), days.into());
    }
    Ok(Value::Object(out))
}

fn role_of<'a>(team: D<'a>, member_id: D) -> Option<&'a Value> {
    let member = find_id(team.g("members"), member_id)?;
    let group = find_id(team.g("groups"), D::of(member).g("groupId"));
    find_id(team.g("roles"), D(group).g("roleId"))
}

fn may(role: Option<&Value>, scope: &str, action: &str) -> bool {
    D(role).g("perms").g(scope).includes_str(action)
}

/// Whether a bot may look out for a person: the owner always, a member while their role sees the bot.
pub fn proactive_sees(team: Option<&Value>, person: Option<&Value>, bot_id: Option<&Value>) -> bool {
    if D(person).is_str(OWNER) {
        return true;
    }
    let role = role_of(D(team), D(person));
    let bots = D(role).g("bots");
    may(role, "agents", "view") && (bots.is_str("all") || bot_id.is_some_and(|id| bots.includes(id)))
}

/// Whether a person may set a bot's agent up and change what its people share: the owner, or a member whose
/// role manages the bot.
pub fn proactive_manages(team: Option<&Value>, person: Option<&Value>, bot_id: Option<&Value>) -> bool {
    D(person).is_str(OWNER) || (may(role_of(D(team), D(person)), "agents", "manage") && proactive_sees(team, person, bot_id))
}

/// Whether a person may take an alert's offer: it starts a turn with the bot, which is chatting.
pub fn proactive_chats(team: Option<&Value>, person: Option<&Value>) -> bool {
    D(person).is_str(OWNER) || may(role_of(D(team), D(person)), "agents", "chat")
}

/// The people a bot may look out for, for a checklist: the owner first, then each member whose role sees the bot.
pub fn proactive_eligible(team: Option<&Value>, bot_id: Option<&Value>, owner_name: Option<&Value>) -> Value {
    let team_d = D(team);
    let named = D(find_id(team_d.g("people"), D(Some(&Value::from(OWNER))))).g("name");
    let owner = [named, D(owner_name), D(Some(&Value::from("Owner")))]
        .into_iter()
        .find(|name| name.truthy())
        .and_then(|name| name.0)
        .cloned()
        .unwrap_or_else(|| "Owner".into());
    let mut people = vec![json!({ "id": OWNER, "name": owner })];
    for member in team_d.g("members").list() {
        let member = D::of(member);
        if proactive_sees(team, member.g("id").0, bot_id) {
            let mut entry = Map::new();
            put_defined(&mut entry, "id", member.g("id"));
            put_defined(&mut entry, "name", member.g("name"));
            people.push(Value::Object(entry));
        }
    }
    Value::Array(people)
}

/// The change to apply, as the JavaScript answers it, and what it takes out.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    /// The fields to set.
    pub set: Map,
    /// Fields the change removes from the bot's entry (the JavaScript sets them to `undefined`).
    pub cleared: Vec<&'static str>,
}

/// What `proactive_patch` needs to know of the change and its surroundings.
#[derive(Clone, Copy, Default)]
pub struct Asked<'a> {
    /// The patch to apply.
    pub patch: Option<&'a Value>,
    /// The bot's entry as it is, or as it would start (`proactive_start`).
    pub start: Option<&'a Value>,
    /// "owner" or a member's id.
    pub by: Option<&'a Value>,
    /// The team document.
    pub team: Option<&'a Value>,
    /// Id of this bot.
    pub bot_id: Option<&'a Value>,
}

/// Checks a change to a bot's Proactive agent for the person who makes it, and answers the change to apply
/// as a copy: a member's `watch` keeps the tasks watch as the owner set it. Refuses in the words the person is shown.
pub fn proactive_patch(asked: &Asked) -> Result<Change> {
    let Asked { patch, start, by, team, bot_id } = *asked;
    let (patch_d, start_d, by_d, team_d) = (D(patch), D(start), D(by), D(team));
    if !plain(patch_d) {
        refuse!("Invalid Proactive agent setting");
    }
    let member = !by_d.is_str(OWNER);
    if member && !proactive_sees(team, by, bot_id) {
        refuse!("Your team role can't see this bot.");
    }
    let mut shared = patch_d.obj().cloned().unwrap_or_default();
    let people = shared.shift_remove("people");
    if shared.contains_key("pausedBy") {
        refuse!("Unknown Proactive agent setting: pausedBy");
    }
    let keep_people = matches!(people, Some(Value::Object(_)));
    let people_d = D(people.as_ref());
    let named: Option<&Map> = match people_d.0 {
        None => None,
        Some(Value::Object(fields)) => Some(fields),
        Some(_) => refuse!("Choose who this bot looks out for."),
    };
    let had = if plain(start_d.g("people")) { start_d.g("people") } else { D::undefined() };
    let mut cleared = Vec::new();
    if member {
        let manages = proactive_manages(team, by, bot_id);
        if !shared.is_empty() {
            let field = |key: &str| D(shared.get(key));
            if !manages {
                refuse!("Your team role can't change this bot's Proactive settings. You can turn your own alerts on or off.");
            }
            if field("enabled").is_true() && start_d.g("pausedBy").is_str(OWNER) {
                refuse!("The owner paused this bot's Proactive agent.");
            }
            if field("enabled").is_false() || field("setUp").is_false() {
                refuse!("Only the owner can turn this bot's Proactive agent off. Turn your own alerts off instead.");
            }
            let usual = if start_d.g("sweepHours").nullish() { D(Some(&Value::from(0))) } else { start_d.g("sweepHours") };
            if field("sweepHours").defined() && !strict_equals(field("sweepHours"), usual) {
                refuse!("Only the owner can turn on look-around: it reads the computer's own tools and accounts.");
            }
            if field("deliver").is_str("feed") && !may(role_of(team_d, by_d), "today", "view") {
                refuse!("Your team role doesn't include Today, so alerts can't go to your Feed.");
            }
            if let Some(watch) = field("watch").arr() {
                let tasks = match start_d.g("watch").0 {
                    Some(Value::Array(items)) => items.iter().any(|item| item.as_str() == Some("tasks")),
                    Some(Value::String(text)) => text.contains("tasks"),
                    _ => false,
                };
                let mut kept: Vec<Value> = watch.iter().filter(|item| item.as_str() != Some("tasks")).cloned().collect();
                if tasks {
                    kept.push("tasks".into());
                }
                shared.insert("watch".into(), Value::Array(kept));
            }
        }
        for (id, entry) in named.into_iter().flatten() {
            if by_d.str() != Some(id.as_str()) {
                refuse!("You can change only your own alerts.");
            }
            if !entry.is_null() && !had.g(id).truthy() && !manages {
                refuse!("Your team role can't add you. Ask the owner to add you.");
            }
        }
    } else {
        match D(shared.get("enabled")) {
            enabled if enabled.is_false() => {
                shared.insert("pausedBy".into(), OWNER.into());
            }
            enabled if enabled.is_true() => cleared.push("pausedBy"),
            _ => {}
        }
        for (id, entry) in named.into_iter().flatten() {
            if id == OWNER || entry.is_null() {
                continue;
            }
            let Some(who) = find_id(team_d.g("members"), D(Some(&Value::from(id.as_str())))) else {
                refuse!("That person is not on the team.");
            };
            if !proactive_sees(team, Some(&Value::from(id.as_str())), bot_id) {
                let name = D::of(who).g("name");
                let name = if name.nullish() { String::new() } else { js::trim(&js::string(name.0.unwrap_or(&Value::Null))).to_owned() };
                refuse!("{}'s team role can't see this bot. Change their role in Team settings first.", if name.is_empty() { "That person" } else { &name });
            }
        }
    }
    if let Some(people) = people.filter(|_| keep_people) {
        shared.insert("people".into(), people);
    }
    shared.retain(|key, _| !cleared.contains(&key.as_str()));
    Ok(Change { set: shared, cleared })
}

/// The settings a bot starts from when `by` is the first to change it: one a member sets up never looks
/// around, and tasks are the owner's.
pub fn proactive_start(usual: Option<&Value>, by: Option<&Value>) -> Value {
    let usual = D(usual);
    let mut out = usual.obj().cloned().unwrap_or_default();
    if !D(by).is_str(OWNER) {
        out.insert("sweepHours".into(), 0.into());
        let watch: Vec<Value> = usual.g("watch").list().iter().filter(|item| item.as_str() != Some("tasks")).cloned().collect();
        out.insert("watch".into(), Value::Array(watch));
    }
    Value::Object(out)
}
