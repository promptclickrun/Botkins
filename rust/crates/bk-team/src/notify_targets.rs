//! Who a routine's notifications go to ("routine-notify-targets-v1"). Follows mobile/link-host/notify-targets.mjs.
//!
//! People are "owner" and each team member's id; devices are "host" (the computer's own app) and each paired
//! device that is not a gadget or a browser. Host notifications, remote push, routine checks and the bot's
//! tools all use these functions, so they agree on who may be picked, in what order rules win, and that a
//! target that is no longer allowed is dropped and never replaced by "everyone".

use std::collections::HashSet;

use bk_base::{Map, Result, Value, js, refuse};

use crate::dynamic::{D, INHERITED_NAMES, find_id, items_of, string_of};

/// The owner's person id.
pub const OWNER: &str = "owner";
/// The computer's own app as a device id.
pub const HOST_DEVICE_ID: &str = "host";
/// The capability that says a computer understands notification targets.
pub const ROUTINE_NOTIFY_TARGETS: &str = "routine-notify-targets-v1";
/// Most people or devices a list may name.
pub const MAX_NOTIFY_TARGET_IDS: usize = 50;
/// The longest note sent with a routine's notification.
pub const MAX_NOTIFY_MESSAGE: usize = 240;

/// Which devices may notify, when the device itself doesn't say.
#[derive(Clone, Copy, Default)]
pub enum Push<'a> {
    /// Push is not set up: no device can notify.
    #[default]
    Off,
    /// An object with a truthy field for each device id that can.
    Map(&'a Value),
    /// The ids of the devices that can.
    Set(&'a HashSet<String>),
    /// A question asked per device id.
    Ask(&'a dyn Fn(&str) -> bool),
}

/// What the callers know about the host: the team, the paired devices, the bot and how the computer runs.
#[derive(Clone, Copy, Default)]
pub struct Context<'a> {
    /// The team document.
    pub team: Option<&'a Value>,
    /// The device list.
    pub devices: Option<&'a Value>,
    /// Id of this bot.
    pub bot_id: Option<&'a Value>,
    /// `{ name, platform, headless, canNotify, profileLinked }` of the computer.
    pub host: Option<&'a Value>,
    /// Which people have push turned on.
    pub push_enabled: Push<'a>,
    /// Person profiles.
    pub profiles: Option<&'a Value>,
    /// Name of the owner.
    pub owner_name: Option<&'a Value>,
    /// Whether the computer has no desktop app to notify.
    pub host_headless: bool,
}

/// A text on one line: control characters become spaces, then trimmed and cut to `max` units.
fn clean_one_line(value: D, max: usize) -> String {
    let Some(text) = value.str() else {
        return String::new();
    };
    let spaced: String = text.chars().map(|c| if c <= '\u{1f}' || c == '\u{7f}' { ' ' } else { c }).collect();
    js::head(js::trim(&spaced), max).to_owned()
}

/// Whether a member's role currently lets them see `bot_id`. Removed members see none.
pub fn member_sees_bot(member_id: Option<&Value>, team: Option<&Value>, bot_id: Option<&Value>) -> bool {
    let (member_id, team, bot_id) = (D(member_id), D(team), D(bot_id));
    if !member_id.truthy() || member_id.is_str(OWNER) {
        return true;
    }
    let Some(member) = find_id(team.g("members"), member_id) else {
        return false;
    };
    if !bot_id.truthy() {
        return true;
    }
    let member = D::of(member);
    let group = find_id(team.g("groups"), member.g("groupId"));
    let role = find_id(team.g("roles"), D(group).g("roleId"));
    let bots = D(role).g("bots");
    bots.is_str("all") || bots.arr().is_some() && bots.includes(bot_id.0.unwrap_or(&Value::Null))
}

/// Whether a person id can currently be told about `bot_id`.
pub fn is_eligible_person(person_id: Option<&Value>, team: Option<&Value>, bot_id: Option<&Value>) -> bool {
    D(person_id).is_str(OWNER) || member_sees_bot(person_id, team, bot_id)
}

/// Gadgets and browser extensions can't receive push notifications.
pub fn is_notifiable_device(device: Option<&Value>) -> bool {
    let device = D(device);
    device.g("id").str().is_some_and(|id| !id.is_empty()) && !device.g("kind").is_str("gadget") && !device.g("kind").is_str("browser")
}

/// The person a device belongs to: its `memberId`, else the owner.
pub fn owner_of_device(device: Option<&Value>) -> &str {
    D(device).g("memberId").str().filter(|member| !member.is_empty()).unwrap_or(OWNER)
}

fn device_can_notify(device: D, push: Push) -> bool {
    if let Some(Value::Bool(can)) = device.g("canNotify").0 {
        return *can;
    }
    let id = device.g("id").str().unwrap_or_default();
    match push {
        Push::Off => false,
        Push::Ask(ask) => ask(id),
        Push::Set(set) => set.contains(id),
        Push::Map(map) => D(Some(map)).g(id).truthy() || (D(Some(map)).obj().is_some() && !D(Some(map)).has_own_key(id) && INHERITED_NAMES.contains(&id)),
    }
}

fn has_linked_profile(person_id: &Value, team: D, profiles: D, host: D) -> bool {
    if person_id.as_str() == Some(OWNER) {
        return host.g("profileLinked").is_true()
            || profiles.g("owner").truthy()
            || profiles.list().iter().any(|entry| D::of(entry).g("personId").is_str(OWNER) || D::of(entry).g("owner").is_true());
    }
    let key = js::string(person_id);
    let member = find_id(team.g("members"), D(Some(person_id)));
    D(member).g("profileId").truthy()
        || profiles.g("members").g(&key).truthy()
        || profiles.g(&key).truthy()
        || profiles.list().iter().any(|entry| D::of(entry).g("personId") == D(Some(person_id)) || D::of(entry).g("memberId") == D(Some(person_id)))
}

/// A paired device as people see it.
#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    /// Device id.
    pub id: String,
    /// Device name.
    pub name: String,
    /// Device kind, as the host stored it.
    pub kind: Value,
    /// Device platform, as the host stored it.
    pub platform: Value,
    /// Whether the device can show a notification.
    pub can_notify: bool,
}

impl Device {
    fn to_value(&self) -> Value {
        bk_base::json!({ "id": self.id, "name": self.name, "kind": self.kind, "platform": self.platform, "canNotify": self.can_notify })
    }
}

/// A person who may be a target, with their devices when the asker may see them.
#[derive(Clone, Debug, PartialEq)]
pub struct Person {
    /// Person id.
    pub id: Value,
    /// Person name.
    pub name: String,
    /// Role of the person.
    pub role: &'static str,
    /// Whether the person has a linked profile.
    pub profile_linked: bool,
    /// Devices of the person, when they are listed.
    pub devices: Option<Vec<Device>>,
}

impl Person {
    fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), self.id.clone());
        out.insert("name".into(), self.name.clone().into());
        out.insert("role".into(), self.role.into());
        if self.profile_linked {
            out.insert("profileLinked".into(), true.into());
        }
        if let Some(devices) = &self.devices {
            out.insert("devices".into(), Value::Array(devices.iter().map(Device::to_value).collect()));
        }
        Value::Object(out)
    }
}

/// `{ people }` as the tools show it.
pub fn people_value(people: &[Person]) -> Value {
    bk_base::json!({ "people": people.iter().map(Person::to_value).collect::<Vec<_>>() })
}

/// The people and devices `actor` may see and target for the bot. The owner sees every eligible person, the
/// computer itself (unless headless) and every paired device. A member sees every eligible person and only
/// their own devices: never "host" and never another person's device ids. Keys, tokens and profile ids stay out.
pub fn discover_notify_targets(context: &Context, actor: Option<&Value>) -> Vec<Person> {
    let actor = D(actor);
    let is_owner = !actor.truthy() || actor.is_str(OWNER);
    let host = D(context.host);
    let team = D(context.team);
    let host_headless = host.g("headless").is_true();
    let host_name = Some(clean_one_line(host.g("name"), 80)).filter(|name| !name.is_empty()).unwrap_or_else(|| "This computer".to_owned());
    let host_can_notify = !host_headless && !host.g("canNotify").is_false();
    let owner_display = [clean_one_line(D(context.owner_name), 80), clean_one_line(D(find_id(team.g("people"), D(Some(&Value::from(OWNER))))).g("name"), 80)]
        .into_iter()
        .find(|name| !name.is_empty())
        .unwrap_or_else(|| "Owner".to_owned());

    let notifiable: Vec<&Value> = D(context.devices).list().iter().filter(|device| is_notifiable_device(Some(device))).collect();
    let devices_for = |person: Option<&Value>| -> Vec<Device> {
        notifiable
            .iter()
            .filter(|device| person == Some(&Value::from(owner_of_device(Some(device)))))
            .map(|device| {
                let device = D::of(device);
                Device {
                    id: device.g("id").str().unwrap_or_default().to_owned(),
                    name: Some(clean_one_line(device.g("name"), 80)).filter(|name| !name.is_empty()).unwrap_or_else(|| "Device".to_owned()),
                    kind: device.g("kind").0.filter(|kind| !kind.is_null()).cloned().unwrap_or_else(|| "phone".into()),
                    platform: device.g("platform").0.filter(|platform| !platform.is_null()).cloned().unwrap_or_else(|| "ios".into()),
                    can_notify: device_can_notify(device, context.push_enabled),
                }
            })
            .collect()
    };

    let mut owner_devices = Vec::new();
    if !host_headless {
        owner_devices.push(Device {
            id: HOST_DEVICE_ID.into(),
            name: host_name,
            kind: "desktop".into(),
            platform: host.g("platform").0.filter(|platform| !platform.is_null()).cloned().unwrap_or_else(|| "desktop".into()),
            can_notify: host_can_notify,
        });
    }
    owner_devices.extend(devices_for(Some(&Value::from(OWNER))));
    let mut people = vec![Person {
        id: OWNER.into(),
        name: owner_display,
        role: "owner",
        profile_linked: has_linked_profile(&Value::from(OWNER), team, D(context.profiles), host),
        devices: is_owner.then_some(owner_devices),
    }];
    for member in team.g("members").list() {
        let member = D::of(member);
        let Some(id) = member.g("id").0.filter(|_| member.g("id").truthy()) else {
            continue;
        };
        if !member_sees_bot(Some(id), context.team, context.bot_id) {
            continue;
        }
        let linked = has_linked_profile(id, team, D(context.profiles), host);
        let shown = is_owner || member.g("id") == actor;
        people.push(Person {
            id: id.clone(),
            name: Some(clean_one_line(member.g("name"), 80)).filter(|name| !name.is_empty()).unwrap_or_else(|| "Member".to_owned()),
            role: "member",
            profile_linked: linked,
            devices: shown.then(|| devices_for(Some(id))),
        });
    }
    people
}

fn clean_id_array(value: D, label: &str) -> Result<Vec<String>> {
    let Some(raw) = value.0 else {
        return Ok(Vec::new());
    };
    let Value::Array(raw) = raw else {
        refuse!("{label} must be an array of IDs.");
    };
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        let Some(text) = item.as_str() else {
            refuse!("Each entry in {label} must be a string.");
        };
        let text = js::trim(text);
        if !text.is_empty() && !out.iter().any(|seen| seen == text) {
            out.push(text.to_owned());
        }
    }
    if out.len() > MAX_NOTIFY_TARGET_IDS {
        refuse!("Too many {label} (maximum {MAX_NOTIFY_TARGET_IDS}).");
    }
    Ok(out)
}

/// What `validate_notify_targets` found.
#[derive(Clone, Debug, PartialEq)]
pub struct Validated {
    /// `{ people?, devices? }`, or nothing when both lists were empty.
    pub targets: Option<Value>,
    /// Whether nothing is left to notify.
    pub empty: bool,
    /// Warnings for the person to read.
    pub warnings: Vec<String>,
}

impl Validated {
    /// As the tools answer: `{ targets, empty, warnings }`.
    pub fn to_value(&self) -> Value {
        bk_base::json!({ "targets": self.targets.clone().unwrap_or(Value::Null), "empty": self.empty, "warnings": self.warnings })
    }
}

fn last_person<'a>(people: &'a [Person], id: &Value) -> Option<&'a Person> {
    people.iter().rev().find(|person| person.id == *id)
}

/// Checks `{ people?, devices? }` against the asker's reach and the bot's access, and returns the canonical
/// ids. `resolve_names` is for the bot's tools, which may name a person or device in any case when exactly one
/// matches; calls from other apps need ids.
pub fn validate_notify_targets(raw: Option<&Value>, context: &Context, resolve_names: bool, actor: Option<&Value>) -> Result<Validated> {
    let raw = D(raw);
    if raw.obj().is_none() {
        refuse!("notifyTargets must be an object with people and/or devices arrays.");
    }
    let raw_people = clean_id_array(raw.g("people"), "people")?;
    let raw_devices = clean_id_array(raw.g("devices"), "devices")?;
    if raw_people.is_empty() && raw_devices.is_empty() {
        return Ok(Validated { targets: None, empty: true, warnings: Vec::new() });
    }
    let actor_value = actor.cloned().unwrap_or_else(|| OWNER.into());
    let actor = Some(&actor_value);
    let is_owner = !D(actor).truthy() || D(actor).is_str(OWNER);
    let people = discover_notify_targets(context, actor);
    let mut visible: Vec<(Device, Value, String)> = Vec::new();
    for person in &people {
        for device in person.devices.iter().flatten() {
            visible.push((device.clone(), person.id.clone(), person.name.clone()));
        }
    }
    let visible_by_id = |id: &str| visible.iter().rev().find(|(device, ..)| device.id == id);
    let team = D(context.team);

    let mut resolved_people: Vec<Value> = Vec::new();
    for token in &raw_people {
        let mut matched = last_person(&people, &Value::from(token.as_str()));
        if matched.is_none() && resolve_names {
            let needle = token.to_lowercase();
            let matches: Vec<&Person> = people.iter().filter(|person| person.name.to_lowercase() == needle).collect();
            if matches.len() == 1 {
                matched = Some(matches[0]);
            } else if matches.len() > 1 {
                let list = matches.iter().map(|person| format!("{} ({})", person.name, js::string(&person.id))).collect::<Vec<_>>().join(", ");
                refuse!("Ambiguous person name \"{token}\". Use a canonical ID instead: {list}.");
            }
        }
        let Some(matched) = matched else {
            if let Some(member) = find_id(team.g("members"), D(Some(&Value::from(token.as_str())))) {
                let member = D::of(member);
                let who = if member.g("name").truthy() { string_of(member.g("name")) } else { string_of(member.g("id")) };
                refuse!("{who} doesn't have access to this bot.");
            }
            refuse!("Unknown or ineligible notification target person: \"{token}\".");
        };
        if !resolved_people.contains(&matched.id) {
            resolved_people.push(matched.id.clone());
        }
    }

    let mut resolved_devices: Vec<String> = Vec::new();
    for token in &raw_devices {
        let mut matched = visible_by_id(token);
        if matched.is_none() && resolve_names {
            let needle = token.to_lowercase();
            let matches: Vec<_> = visible.iter().filter(|(device, ..)| device.name.to_lowercase() == needle).collect();
            if matches.len() == 1 {
                matched = Some(matches[0]);
            } else if matches.len() > 1 {
                let list = matches.iter().map(|(device, _, name)| format!("{} ({}, {})", device.name, name, device.id)).collect::<Vec<_>>().join(", ");
                refuse!("Ambiguous device name \"{token}\". Use a canonical ID instead: {list}.");
            }
        }
        let Some((device, ..)) = matched else {
            if token == HOST_DEVICE_ID {
                if !is_owner {
                    refuse!("You can only target your own devices or team members.");
                }
                if D(context.host).g("headless").is_true() {
                    refuse!("This host is headless and cannot receive desktop notifications.");
                }
            }
            let raw_device = D(context.devices).list().iter().rev().find(|device| D::of(device).g("id").truthy() && D::of(device).g("id").str() == Some(token));
            if let Some(raw_device) = raw_device {
                let raw_device = D::of(raw_device);
                if raw_device.g("kind").is_str("gadget") || raw_device.g("kind").is_str("browser") {
                    let name = if raw_device.g("name").truthy() { string_of(raw_device.g("name")) } else { token.clone() };
                    refuse!("\"{name}\" is a {} and cannot receive routine push notifications.", string_of(raw_device.g("kind")));
                }
                let owner = owner_of_device(raw_device.0);
                if !is_owner && Some(&Value::from(owner)) != actor {
                    refuse!("You can only target your own devices or team members.");
                }
                if !is_eligible_person(Some(&Value::from(owner)), context.team, context.bot_id) {
                    refuse!("That device's owner doesn't have access to this bot.");
                }
            }
            refuse!("Unknown or ineligible notification target device: \"{token}\".");
        };
        if !resolved_devices.contains(&device.id) {
            resolved_devices.push(device.id.clone());
        }
    }

    let mut warnings = Vec::new();
    for id in &resolved_people {
        let Some(devices) = last_person(&people, id).and_then(|person| person.devices.as_ref().map(|devices| (person, devices))) else {
            continue;
        };
        if devices.1.is_empty() {
            warnings.push(format!("{} has no paired devices that can receive notifications.", devices.0.name));
        } else if devices.1.iter().all(|device| !device.can_notify) {
            warnings.push(format!("{} currently has routine notifications disabled or push unregistered on all devices.", devices.0.name));
        }
    }
    for id in &resolved_devices {
        if let Some((device, ..)) = visible_by_id(id)
            && !device.can_notify
        {
            warnings.push(format!("{} currently has routine notifications disabled or push unregistered.", device.name));
        }
    }
    let mut targets = Map::new();
    if !resolved_people.is_empty() {
        targets.insert("people".into(), resolved_people.into());
    }
    if !resolved_devices.is_empty() {
        targets.insert("devices".into(), resolved_devices.into());
    }
    Ok(Validated { targets: Some(Value::Object(targets)), empty: false, warnings })
}

/// What `routine_notify` asks for, checked: `{ mode, people?, devices?, message? }` and what to warn about.
#[derive(Clone, Debug, PartialEq)]
pub struct RunOverride {
    /// The cleaned override.
    pub override_: Value,
    /// Warnings for the person to read.
    pub warnings: Vec<String>,
}

impl RunOverride {
    /// As the tool answers: `{ override, warnings }`.
    pub fn to_value(&self) -> Value {
        bk_base::json!({ "override": self.override_, "warnings": self.warnings })
    }
}

/// Checks the input of the `routine_notify` tool and builds a run's `notifyTargets`.
pub fn normalize_run_notify_targets(input: Option<&Value>, context: &Context, resolve_names: bool, actor: Option<&Value>) -> Result<RunOverride> {
    let input = D(input);
    if !input.truthy() || input.obj().is_none() {
        refuse!("routine_notify expects an object with mode.");
    }
    let mode = input.g("mode").str().filter(|mode| matches!(*mode, "only" | "none" | "default"));
    let Some(mode) = mode else {
        refuse!("mode must be \"only\", \"none\", or \"default\".");
    };
    if mode != "only" {
        return Ok(RunOverride { override_: bk_base::json!({ "mode": mode }), warnings: Vec::new() });
    }
    let mut asked = Map::new();
    for key in ["people", "devices"] {
        if let Some(value) = input.g(key).0 {
            asked.insert(key.into(), value.clone());
        }
    }
    let found = validate_notify_targets(Some(&Value::Object(asked)), context, resolve_names, actor)?;
    let Some(targets) = found.targets.filter(|_| !found.empty) else {
        refuse!("Specify at least one person or device when mode is \"only\".");
    };
    let message = clean_one_line(input.g("message"), MAX_NOTIFY_MESSAGE);
    let mut out = Map::new();
    out.insert("mode".into(), "only".into());
    for key in ["people", "devices"] {
        if let Some(list) = targets.get(key) {
            out.insert(key.into(), list.clone());
        }
    }
    if !message.is_empty() {
        out.insert("message".into(), message.into());
    }
    Ok(RunOverride { override_: Value::Object(out), warnings: found.warnings })
}

/// Who a set of explicit targets reaches now.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reach {
    /// Whether the computer's own app is told.
    pub host: bool,
    /// The paired devices, in the order they were found.
    pub device_ids: Vec<String>,
}

fn notifiable_by_id(devices: Option<&Value>) -> Vec<(&str, &Value)> {
    let mut by_id: Vec<(&str, &Value)> = Vec::new();
    for device in D(devices).list() {
        if !is_notifiable_device(Some(device)) {
            continue;
        }
        let id = D::of(device).g("id").str().unwrap_or_default();
        match by_id.iter_mut().find(|(held, _)| *held == id) {
            Some(slot) => slot.1 = device,
            None => by_id.push((id, device)),
        }
    }
    by_id
}

/// Expands explicit `{ people?, devices? }` against the live team, the bot's access and the paired devices.
/// A removed or no longer allowed target is ignored; nothing falls back to everyone.
pub fn expand_explicit_targets(targets: Option<&Value>, context: &Context) -> Reach {
    let by_id = notifiable_by_id(context.devices);
    let mut reach = Reach::default();
    let mut add = |id: &str| {
        if !reach.device_ids.iter().any(|held| held == id) {
            reach.device_ids.push(id.to_owned());
        }
    };
    let mut host = false;
    for person in &items_of(D(targets).g("people")) {
        if !is_eligible_person(Some(person), context.team, context.bot_id) {
            continue;
        }
        if person.as_str() == Some(OWNER) && !context.host_headless {
            host = true;
        }
        for (id, device) in &by_id {
            if Some(&Value::from(owner_of_device(Some(device)))) == Some(person) {
                add(id);
            }
        }
    }
    for device_id in &items_of(D(targets).g("devices")) {
        if device_id.as_str() == Some(HOST_DEVICE_ID) {
            host = host || !context.host_headless;
            continue;
        }
        let Some((id, device)) = by_id.iter().find(|(id, _)| device_id.as_str() == Some(*id)) else {
            continue;
        };
        if !is_eligible_person(Some(&Value::from(owner_of_device(Some(device)))), context.team, context.bot_id) {
            continue;
        }
        add(id);
    }
    reach.host = host;
    reach
}

/// What delivery should do for one run of a routine.
#[derive(Clone, Debug, PartialEq)]
pub struct Routing {
    /// Whether explicit targets (or silence) replace the usual rules.
    pub explicit: bool,
    /// Whether the reply is silent.
    pub silent: bool,
    /// The computer's own app, or `None` when the usual rules apply.
    pub host: Option<bool>,
    /// The paired devices, or `None` when the usual rules apply. Empty means nobody.
    pub device_ids: Option<Vec<String>>,
    /// The reply text, when it is not silent.
    pub message: Option<String>,
}

impl Routing {
    fn silent() -> Self {
        Self { explicit: true, silent: true, host: Some(false), device_ids: Some(Vec::new()), message: None }
    }

    fn usual() -> Self {
        Self { explicit: false, silent: false, host: None, device_ids: None, message: None }
    }

    fn of(reach: Reach, message: Option<String>) -> Self {
        Self { explicit: true, silent: false, host: Some(reach.host), device_ids: Some(reach.device_ids), message }
    }

    /// As the host reads it, with the devices as a list.
    pub fn to_value(&self) -> Value {
        bk_base::json!({
            "explicit": self.explicit,
            "silent": self.silent,
            "host": self.host.map_or(Value::Null, Value::Bool),
            "deviceIds": self.device_ids.as_ref().map_or(Value::Null, |ids| ids.clone().into()),
            "message": self.message.clone().map_or(Value::Null, Value::from),
        })
    }
}

/// The one rule for who hears about a run, used by host notifications and remote push alike. A run that
/// isn't a routine's, a panel refresh and a routine for everyone follow the usual rules; a stopped, working,
/// temporary, muted or empty run is silent; the run's own targets win over the routine's saved ones.
pub fn resolve_routine_targets(run: Option<&Value>, chat: Option<&Value>, entry: Option<&Value>, context: &Context) -> Routing {
    let (run, chat) = (D(run), D(chat));
    if !run.truthy()
        || !chat.truthy()
        || chat.g("temporary").truthy()
        || run.g("status").is_str("Stopped")
        || run.g("status").is_str("Working")
        || run.g("notify").is_false()
    {
        return Routing::silent();
    }
    let scheduled = !run.g("scheduleId").nullish() || run.g("trigger").is_str("scheduled");
    if !scheduled {
        return Routing::usual();
    }
    if run.g("status").is_str("Completed") && run.g("noOutput").is_true() {
        return Routing::silent();
    }
    let schedule = if !D(entry).nullish() {
        D(entry)
    } else if !run.g("scheduleId").nullish() {
        D(find_id(chat.g("schedules"), run.g("scheduleId")))
    } else {
        D::undefined()
    };
    if schedule.g("deliver").g("to").is_str("none") {
        return Routing::silent();
    }
    if run.g("panelId").truthy() {
        return Routing::usual();
    }
    let effective = if D(context.bot_id).nullish() { chat.g("botId").0 } else { context.bot_id };
    let context = Context { bot_id: effective, ..*context };
    let over = run.g("notifyTargets");
    if over.g("mode").is_str("none") {
        return Routing::silent();
    }
    if over.g("mode").is_str("only") {
        let message = Some(clean_one_line(over.g("message"), MAX_NOTIFY_MESSAGE)).filter(|message| !message.is_empty());
        return Routing::of(expand_explicit_targets(over.0, &context), message);
    }
    if schedule.g("notify").is_false() {
        return Routing::silent();
    }
    let saved = schedule.g("notifyTargets");
    if saved.truthy() && (saved.g("people").len().unwrap_or(0) > 0 || saved.g("devices").len().unwrap_or(0) > 0) {
        return Routing::of(expand_explicit_targets(saved.0, &context), None);
    }
    Routing::usual()
}

/// How many saved ids are no longer allowed or paired.
pub fn count_removed_targets(notify_targets: Option<&Value>, context: &Context) -> usize {
    let targets = D(notify_targets);
    if !targets.truthy() {
        return 0;
    }
    let host_headless = D(context.host).g("headless").is_true();
    let by_id = notifiable_by_id(context.devices);
    let mut removed = 0;
    for person in &items_of(targets.g("people")) {
        if !is_eligible_person(Some(person), context.team, context.bot_id) {
            removed += 1;
        }
    }
    for device_id in &items_of(targets.g("devices")) {
        if device_id.as_str() == Some(HOST_DEVICE_ID) {
            if host_headless {
                removed += 1;
            }
            continue;
        }
        let found = by_id.iter().find(|(id, _)| device_id.as_str() == Some(*id));
        if found.is_none_or(|(_, device)| !is_eligible_person(Some(&Value::from(owner_of_device(Some(device)))), context.team, context.bot_id)) {
            removed += 1;
        }
    }
    removed
}

/// A short line for a routine's or a run's notification settings: "Quiet", "Everyone", names, or two names
/// and how many more. `notify` is the routine's own switch.
pub fn summarize_notify_targets(notify_targets: Option<&Value>, context: &Context, actor: Option<&Value>, notify: Option<&Value>) -> String {
    let targets = D(notify_targets);
    let notify_off = D(notify).is_false();
    if targets.g("mode").is_str("none") || (notify_off && !targets.g("mode").is_str("only")) {
        return "Quiet".into();
    }
    if !targets.truthy() || targets.g("mode").is_str("default") {
        return "Everyone".into();
    }
    let (people_ids, device_ids) = (items_of(targets.g("people")), items_of(targets.g("devices")));
    if !targets.g("people").has_len() && !targets.g("devices").has_len() {
        return if notify_off { "Quiet" } else { "Everyone" }.into();
    }
    let people = discover_notify_targets(&Context { push_enabled: Push::Off, profiles: None, host_headless: false, ..*context }, actor);
    let mut labels: Vec<String> = Vec::new();
    let mut removed = 0;
    for person_id in &people_ids {
        match last_person(&people, person_id) {
            Some(person) => labels.push(person.name.clone()),
            None => removed += 1,
        }
    }
    for device_id in &device_ids {
        let found = device_id.as_str().and_then(|id| people.iter().flat_map(|person| person.devices.iter().flatten()).rfind(|device| device.id == id));
        match found {
            Some(device) => labels.push(device.name.clone()),
            None => removed += 1,
        }
    }
    if removed > 0 {
        labels.push(if removed == 1 { "1 removed target".to_owned() } else { format!("{removed} removed targets") });
    }
    match labels.len() {
        0 => "Quiet".into(),
        1..=3 => labels.join(", "),
        count => format!("{}, {} +{}", labels[0], labels[1], count - 2),
    }
}
