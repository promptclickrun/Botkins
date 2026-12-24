//! Who may open a space and what they may do with it, and each person's own list of spaces.
//!
//! Follows mobile/link-host/team.mjs ("spaces-v1", docs/spaces.md). A space is a named page of
//! panels. Its content is the app's; who may open it and each person's view of the list are kept in
//! the team. A space with no entry is private. One function decides for the link host, the window
//! and the app: [`space_can`].

use std::collections::{HashMap, HashSet};

use bk_base::{Map, Value, json::number};

use crate::{
    dynamic::{D, number_or_zero, property, put_defined, string_of},
    lookups::{Lookups, lookup},
    roles::{allows, visible_d},
    views::OWNER,
};

/// How a space can be shared.
pub const SPACE_ACCESS: [&str; 4] = ["private", "members", "team", "link"];
/// The most people a space is shared with, and the most spaces a person has.
pub const SPACE_LIMITS: (usize, usize) = (60, 60);
pub(crate) const BUILTINS: [&str; 4] = ["today", "feed", "ideas", "goals"];
const GONE_SPACE: &str = "This space no longer exists.";
const GONE_PANEL: &str = "This panel no longer exists.";
const GONE_CARD: &str = "This item no longer exists.";
const LOOK_ONLY: &str = "You can look at this space, not change it.";
const MAKER_ONLY: &str = "Only the person who made this space can do that.";

/// Who made a space: the member named on it, else the owner.
pub fn maker_of(space: &Value) -> Value {
    maker_d(D::of(space))
}

pub(crate) fn maker_d(space: D) -> Value {
    if space.g("createdBy").truthy() { space.g("createdBy").0.cloned().unwrap_or(Value::Null) } else { OWNER.into() }
}

/// One person's access to a space the team shares with them.
#[derive(Clone, Debug, PartialEq)]
pub struct Grant {
    /// Id of the person.
    pub id: String,
    /// "view" or "edit".
    pub can: &'static str,
}

/// How a space is shared, with nothing missing.
#[derive(Clone, Debug, PartialEq)]
pub struct Share {
    /// Kind of access.
    pub access: &'static str,
    /// The grants of the space.
    pub grants: Vec<Grant>,
    /// What the team can do in the space.
    pub team_can: &'static str,
    /// The link's id, salt and key, while the space is out by link.
    pub share: Option<Value>,
}

/// How a space is shared: private unless the team says otherwise.
pub fn space_share(team: &Value, space_id: &str) -> Share {
    share_d(D::of(team), D::of(&Value::from(space_id)))
}

pub(crate) fn share_d(team: D, space_id: D) -> Share {
    let spaces = team.g("spaces");
    let entry = if spaces.truthy() && spaces.has_own(space_id) { spaces.by(space_id) } else { D::undefined() };
    share_of_entry(entry)
}

/// The sharing an entry says, read as the team reads one.
pub(crate) fn share_of_entry(entry: D) -> Share {
    let access = SPACE_ACCESS.iter().copied().find(|access| entry.g("access").is_str(access)).unwrap_or("private");
    let grants: Vec<Grant> = entry
        .g("grants")
        .list()
        .iter()
        .filter_map(|grant| {
            let grant = D::of(grant);
            grant.g("id").str().map(|id| Grant { id: id.to_owned(), can: if grant.g("can").is_str("edit") { "edit" } else { "view" } })
        })
        .collect();
    Share {
        access,
        grants: if access == "members" { grants } else { Vec::new() },
        team_can: if entry.g("teamCan").is_str("edit") { "edit" } else { "view" },
        share: if entry.g("share").truthy() { entry.g("share").0.cloned() } else { None },
    }
}

/// What a person may do with a space: "own" (its maker, and the host's owner for every space),
/// "edit", "view", or nothing when the space does not exist for them. A member's role applies on
/// top. `plain` asks what the owner would have as any other person (Admin mode off).
pub fn space_can(team: &Value, space: Option<&Value>, person: &str, plain: bool) -> Option<&'static str> {
    can_d(D::of(team), D(space), person, plain)
}

pub(crate) fn can_d(team: D, space: D, person: &str, plain: bool) -> Option<&'static str> {
    if !space.truthy() || person.is_empty() {
        return None;
    }
    if (person == OWNER && !plain) || maker_d(space).as_str() == Some(person) {
        return Some("own");
    }
    let share = share_d(team, space.g("id"));
    match share.access {
        "members" => share.grants.iter().find(|grant| grant.id == person).map(|grant| grant.can),
        "team" | "link" => Some(share.team_can),
        _ => None,
    }
}

fn acts(can: Option<&str>) -> bool {
    matches!(can, Some("own" | "edit"))
}

fn rank(can: &str) -> u8 {
    match can {
        "view" => 1,
        "edit" => 2,
        _ => 0,
    }
}

/// Whether going from one sharing to another lets anyone open or change more than before. Narrowing never does.
pub fn widens_share(before: &Share, after: &Share) -> bool {
    if after.access == "link" && before.access != "link" {
        return true;
    }
    let everyone = |share: &Share| if share.access == "team" || share.access == "link" { rank(share.team_can) } else { 0 };
    let of = |share: &Share, id: &str| {
        let own = if share.access == "members" { share.grants.iter().find(|grant| grant.id == id).map_or(0, |grant| rank(grant.can)) } else { 0 };
        everyone(share).max(own)
    };
    if everyone(after) > everyone(before) {
        return true;
    }
    after.grants.iter().any(|grant| of(after, &grant.id) > of(before, &grant.id))
}

/// A person's own view of the list of spaces: order, pins, when they last opened each, and "Notify me".
#[derive(Clone, Debug, PartialEq)]
pub struct SpacesView {
    /// Order of the spaces.
    pub order: Vec<String>,
    /// Pinned spaces, when set.
    pub pinned: Option<Vec<String>>,
    /// Order of the pinned spaces, when set.
    pub pin_order: Option<Vec<String>>,
    /// When each space was last seen.
    pub seen: Map,
    /// When each item was last seen.
    pub seen_items: Map,
    /// Notification choices per space.
    pub notify: Map,
}

impl SpacesView {
    /// As it is saved in the team.
    pub fn to_value(&self) -> Value {
        let strings = |list: &Vec<String>| Value::Array(list.iter().map(|id| Value::from(id.as_str())).collect());
        let mut out = Map::new();
        out.insert("order".into(), strings(&self.order));
        out.insert("pinned".into(), self.pinned.as_ref().map_or(Value::Null, strings));
        out.insert("pinOrder".into(), self.pin_order.as_ref().map_or(Value::Null, strings));
        out.insert("seen".into(), Value::Object(self.seen.clone()));
        out.insert("seenItems".into(), Value::Object(self.seen_items.clone()));
        out.insert("notify".into(), Value::Object(self.notify.clone()));
        Value::Object(out)
    }
}

/// A person's own view of the list of spaces.
pub fn spaces_view_of(team: &Value, person: &str) -> SpacesView {
    let held = D::of(team).g("views").by(D::of(&Value::from(person))).g("spaces");
    let strings = |value: D| value.arr().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect::<Vec<_>>());
    let map = |value: D| match value.0 {
        Some(Value::Object(fields)) => fields.clone(),
        _ => Map::new(),
    };
    SpacesView {
        order: strings(held.g("order")).unwrap_or_default(),
        pinned: strings(held.g("pinned")),
        pin_order: strings(held.g("pinOrder")),
        seen: map(held.g("seen")),
        seen_items: map(held.g("seenItems")),
        notify: map(held.g("notify")),
    }
}

fn lookup_time(map: &Map, key: D) -> f64 {
    number_or_zero(D(map.get(&property(key))))
}

/// When a person last saw one item of a space (a panel or card they opened), or when they last
/// opened the space, whichever is later.
pub fn item_seen_at(view: &SpacesView, space_id: &str, item_id: Option<&Value>) -> f64 {
    lookup_time(&view.seen, D::of(&Value::from(space_id))).max(lookup_time(&view.seen_items, D(item_id)))
}

/// For `spaces.read`: when the person opened each of the space's panels and cards on its own,
/// since they last opened the whole space (item id → time). Only the items of that answer are named.
pub fn seen_items_of(view: &SpacesView, answer: &Value) -> Map {
    let answer = D::of(answer);
    let since = lookup_time(&view.seen, answer.g("id"));
    let mut out = Map::new();
    for item in answer.g("panels").list().iter().chain(answer.g("cards").list()) {
        if let Some(id) = D::of(item).g("id").str() {
            let at = number_or_zero(D(view.seen_items.get(id)));
            if at > since {
                out.insert(id.to_owned(), view.seen_items.get(id).map_or(Value::Null, |value| number(number_or_zero(D::of(value)))));
            }
        }
    }
    out
}

/// Answers a link's address from its share, or nothing while links are off.
pub type LinkOf<'a> = &'a dyn Fn(&Value) -> Option<String>;

/// What goes with the app's list of spaces to make one person's view of it.
#[derive(Default)]
pub struct SpaceContext<'a> {
    /// A member's role (none for the owner).
    pub role: Option<&'a Value>,
    /// Person id → name.
    pub names: Option<&'a HashMap<String, String>>,
    /// Space id → the people looking now, each `{ id, panelId? }`.
    pub here: Option<&'a HashMap<String, Vec<Value>>>,
    /// A link's address, or nothing while links are off.
    pub link_of: Option<LinkOf<'a>>,
    /// The ids of spaces whose link is still being taken back.
    pub leaving: Option<&'a HashSet<String>>,
    /// An owner device with Admin mode off is sent only the spaces the owner is part of.
    pub part_only: bool,
    /// This computer's id, for a pin that names it.
    pub server_id: Option<&'a str>,
}

/// What a space's maker and the owner are told of its link: its address while it is out; "leaving"
/// while a copy is still being taken back from the relay; "off" while the space is shared by link
/// and links are off.
fn link_fields(share: &Share, context: &SpaceContext, space_id: &str, out: &mut Map) {
    let link = match (&share.share, context.link_of) {
        (Some(share), Some(link_of)) => link_of(share),
        _ => None,
    };
    if let Some(link) = &link {
        out.insert("link".into(), link.as_str().into());
    }
    if context.leaving.is_some_and(|leaving| leaving.contains(space_id)) {
        out.insert("linkState".into(), "leaving".into());
    } else if (share.access == "link" || share.share.is_some()) && link.is_none() && context.link_of.is_some() {
        out.insert("linkState".into(), "off".into());
    }
}

fn name_in(context: &SpaceContext, id: &str) -> String {
    context.names.and_then(|names| names.get(id)).cloned().unwrap_or_else(|| if id == OWNER { "Owner".to_owned() } else { String::new() })
}

/// The `spaces` part for one person: the spaces they can open, pinned first, as `SpaceSummary[]`.
/// `records` is the app's list (`SpaceRecord & { items }`), which is never sent as it is.
pub fn space_view(team: &Value, records: &[Value], person: &str, context: &SpaceContext) -> Vec<Value> {
    let team = D::of(team);
    let role = if person == OWNER { None } else { context.role };
    if person != OWNER && !allows(D(role).g("perms"), "today", "view") {
        return Vec::new();
    }
    let view = spaces_view_of(team.0.unwrap_or(&Value::Null), person);
    let sees = |bot_id: D| person == OWNER || !bot_id.truthy() || visible_d(D(role), bot_id);
    let person_value = Value::from(person);
    let open: Vec<(&Value, &'static str)> = records
        .iter()
        .filter(|space| D::of(space).g("id").str().is_some())
        .filter_map(|space| can_d(team, D::of(space), person, false).map(|can| (space, can)))
        .filter(|(space, _)| !context.part_only || can_d(team, D::of(space), person, true).is_some())
        .collect();
    // A person who never arranged their list starts with their own four built-in spaces pinned.
    let pinned: Vec<String> = view.pinned.clone().unwrap_or_else(|| {
        BUILTINS
            .iter()
            .filter_map(|kind| {
                open.iter()
                    .find(|(space, _)| D::of(space).g("builtin").is_str(kind) && maker_d(D::of(space)) == person_value)
                    .and_then(|(space, _)| D::of(space).g("id").str().map(str::to_owned))
            })
            .collect()
    });
    let mut place: HashMap<&str, usize> = HashMap::new();
    for (index, id) in pinned.iter().chain(view.order.iter()).enumerate() {
        place.entry(id.as_str()).or_insert(index);
    }
    let pin_rank_of = |space: D, mine: bool| -> Option<usize> {
        let order = view.pin_order.as_ref().filter(|order| !order.is_empty())?;
        if mine && let Some(builtin) = space.g("builtin").str().filter(|builtin| BUILTINS.contains(builtin)) {
            let wanted = format!("builtin:{builtin}");
            if let Some(index) = order.iter().position(|key| *key == wanted) {
                return Some(index);
            }
        }
        let id = space.g("id").str().unwrap_or_default();
        if let Some(server) = context.server_id.filter(|server| !server.is_empty()) {
            let wanted = format!("host:{server}:{id}");
            if let Some(index) = order.iter().position(|key| *key == wanted) {
                return Some(index);
            }
        }
        order.iter().position(|key| key == id)
    };
    let mut summaries: Vec<(Value, bool, Option<usize>)> = Vec::new();
    for (record, can) in open {
        let space = D::of(record);
        let space_id = space.g("id").str().unwrap_or_default();
        let share = share_d(team, space.g("id"));
        let maker = maker_d(space);
        let mine = maker == person_value;
        let items: Vec<&Value> = space.g("items").list().iter().filter(|item| sees(D::of(item).g("botId"))).collect();
        let apps: Option<Vec<Value>> = space.g("apps").arr().map(|apps| {
            apps.iter()
                .filter(|app| sees(D::of(app).g("botId")) && (!D::of(app).g("hidden").truthy() || acts(Some(can))))
                .map(|app| {
                    let app = D::of(app);
                    let mut out = Map::new();
                    for key in ["id", "title", "key", "kind"] {
                        put_defined(&mut out, key, app.g(key));
                    }
                    if app.g("hidden").truthy() {
                        out.insert("hidden".into(), true.into());
                    }
                    let changed = number_or_zero(app.g("updatedAt")) > item_seen_at(&view, space_id, app.g("id").0) && app.g("by").0 != Some(&person_value);
                    out.insert("changed".into(), changed.into());
                    Value::Object(out)
                })
                .collect()
        });
        // The title of a standalone Space is itself the app's title.
        if space.g("standalone").truthy() && apps.as_ref().is_none_or(|apps| apps.is_empty()) && (space.g("apps").has_len() || can != "own") {
            continue;
        }
        let picked = share.access == "members" && share.grants.iter().any(|grant| grant.id == person);
        // "Once a day" for a space the person made or was picked for; off for one shared with everyone, and for a member's as the owner sees it.
        let notify = match view.notify.get(space_id).and_then(Value::as_str).filter(|mode| ["off", "daily", "all"].contains(mode)) {
            Some(mode) => mode,
            None if mine || picked => "daily",
            None => "off",
        };
        let is_pinned = pinned.iter().any(|id| id == space_id);
        let pin_rank = if is_pinned { pin_rank_of(space, mine) } else { None };
        let mut out = Map::new();
        put_defined(&mut out, "id", space.g("id"));
        put_defined(&mut out, "name", space.g("name"));
        if let Some(apps) = apps {
            out.insert("apps".into(), Value::Array(apps));
        }
        if space.g("standalone").truthy() {
            out.insert("standalone".into(), true.into());
            if can == "own" {
                out.insert("external".into(), share.share.is_some().into());
            }
        }
        if let Some(builtin) = space.g("builtin").str().filter(|builtin| BUILTINS.contains(builtin)) {
            out.insert("builtin".into(), builtin.into());
        }
        let maker_text = match &maker {
            Value::String(text) => text.clone(),
            other => bk_base::js::string(other),
        };
        out.insert("by".into(), bk_base::json!({ "id": maker, "name": name_in(context, &maker_text) }));
        out.insert("mine".into(), mine.into());
        out.insert("access".into(), share.access.into());
        out.insert("can".into(), can.into());
        if share.access == "members" {
            out.insert(
                "people".into(),
                Value::Array(
                    share.grants.iter().map(|grant| bk_base::json!({ "id": grant.id, "name": name_in(context, &grant.id), "can": grant.can })).collect(),
                ),
            );
        }
        if share.access == "team" || share.access == "link" {
            out.insert("teamCan".into(), share.team_can.into());
        }
        if can == "own" {
            link_fields(&share, context, space_id, &mut out);
        }
        if person == OWNER && space.g("projectId").truthy() {
            put_defined(&mut out, "projectId", space.g("projectId"));
        }
        out.insert("count".into(), items.len().into());
        // A person's own tick or note is not news to them. An item the person opened since its change is not news either.
        let changed = items
            .iter()
            .filter(|item| {
                number_or_zero(D::of(item).g("updatedAt")) > item_seen_at(&view, space_id, D::of(item).g("id").0)
                    && D::of(item).g("by").0 != Some(&person_value)
            })
            .count();
        out.insert("changed".into(), changed.min(99).into());
        out.insert("pinned".into(), is_pinned.into());
        if let Some(rank) = pin_rank {
            out.insert("pinRank".into(), rank.into());
        }
        out.insert("notify".into(), notify.into());
        let here: Vec<Value> = context
            .here
            .and_then(|here| here.get(space_id))
            .map(Vec::as_slice)
            .unwrap_or(&[])
            .iter()
            .filter(|one| D::of(one).g("id").str() != Some(person))
            .map(|one| {
                let one = D::of(one);
                let mut entry = Map::new();
                put_defined(&mut entry, "id", one.g("id"));
                let id = one.g("id").str().map_or_else(|| string_of(one.g("id")), str::to_owned);
                entry.insert("name".into(), name_in(context, &id).into());
                if one.g("panelId").truthy() {
                    put_defined(&mut entry, "panelId", one.g("panelId"));
                }
                Value::Object(entry)
            })
            .collect();
        out.insert("here".into(), Value::Array(here));
        out.insert("rev".into(), number(number_or_zero(space.g("rev"))));
        out.insert("updatedAt".into(), number(number_or_zero(space.g("updatedAt"))));
        summaries.push((Value::Object(out), is_pinned, place.get(space_id).copied()));
    }
    // Pinned first, then by the person's own order; those with no place keep their order at the end.
    summaries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.2.unwrap_or(usize::MAX).cmp(&b.2.unwrap_or(usize::MAX))));
    summaries.into_iter().map(|(summary, _, _)| summary).collect()
}

/// For the once-a-day alert: what changed in each space a person can open and wants to hear of
/// (their "Notify me" is not Off), since they last opened it or `since` (the last such alert),
/// whichever is later. Their own changes, and what their role's bots can't show, are left out.
/// Answers `{ space, items }` for each, in the person's order.
pub fn space_news(team: &Value, records: &[Value], person: &str, context: &SpaceContext, since: f64) -> Vec<(Value, Vec<Value>)> {
    let role = if person == OWNER { None } else { context.role };
    let view = spaces_view_of(team, person);
    let sees = |bot_id: D| person == OWNER || !bot_id.truthy() || visible_d(D(role), bot_id);
    let since = if since.is_nan() { 0.0 } else { since };
    let person_value = Value::from(person);
    space_view(team, records, person, context)
        .into_iter()
        .filter_map(|space| {
            if D::of(&space).g("notify").is_str("off") {
                return None;
            }
            let id = D::of(&space).g("id");
            // The last record with that id, as the JavaScript's map keeps it.
            let record = records.iter().rev().find(|record| D::of(record).g("id") == id);
            let space_id = id.str().unwrap_or_default();
            let items: Vec<Value> = D(record)
                .g("items")
                .list()
                .iter()
                .filter(|item| {
                    let item = D::of(item);
                    sees(item.g("botId"))
                        && number_or_zero(item.g("updatedAt")) > item_seen_at(&view, space_id, item.g("id").0).max(since)
                        && item.g("by").0 != Some(&person_value)
                })
                .filter_map(|item| D::of(item).g("id").0.cloned())
                .collect();
            if items.is_empty() { None } else { Some((space, items)) }
        })
        .collect()
}

/// A panel as a device is sent it (`PanelView`): never who wrote it last on the host. For a member
/// also without its project; without its chats unless they are in them; and without its routine's
/// prompt unless they may change the space.
pub fn panel_view(panel: &Value, member: bool, in_chat: &dyn Fn(&Value) -> bool, may_change: bool) -> Value {
    let panel = D::of(panel);
    let rest = crate::dynamic::spread_without(panel, &["lastWriter"]);
    if !member {
        return Value::Object(rest);
    }
    let rest_value = Value::Object(rest.clone());
    let rest_d = D::of(&rest_value);
    let mut shown = crate::dynamic::spread_without(rest_d, &["projectId", "chatId", "refreshChatId", "routine"]);
    for key in ["chatId", "refreshChatId"] {
        let value = rest_d.g(key);
        if value.truthy() && value.0.is_some_and(in_chat) {
            put_defined(&mut shown, key, value);
        }
    }
    let routine = rest_d.g("routine");
    let routine = if routine.truthy() && !may_change {
        Value::Object(crate::dynamic::spread_without(routine, &["prompt"]))
    } else {
        routine.0.filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null)
    };
    shown.insert("routine".into(), routine);
    Value::Object(shown)
}

/// The panel a custom view belongs to: the one with an `html` block of that frame. Blocks only: never a search of what people wrote.
pub fn panel_of_frame<'a>(panels: &'a Value, frame: Option<&Value>) -> Option<&'a Value> {
    D::of(panels)
        .list()
        .iter()
        .find(|panel| D::of(panel).g("blocks").list().iter().any(|block| D::of(block).g("type").is_str("html") && D::of(block).g("frame") == D(frame)))
}

/// What the space of a call lets a member do, on top of their role (docs/spaces.md, "Who can do
/// what"). A space, panel or card the member cannot open answers as an unknown id does.
pub(crate) fn space_rule(team: D, role: D, me: &str, method: &str, args: &[Value], lookups: &dyn Lookups) -> &'static str {
    let arg = |index: usize| D(args.get(index));
    let may = |action: &str| allows(role.g("perms"), "today", action);
    let can_in = |space: D| can_d(team, space, me, false);
    let space_of = |id: D| if id.str().is_some() { lookup(lookups, "space", id) } else { D::undefined() };
    let panel_of = |id: D| {
        let panel = if id.str().is_some() { lookup(lookups, "panel", id) } else { D::undefined() };
        if panel.truthy() && visible_d(role, panel.g("botId")) { panel } else { D::undefined() }
    };
    // View-only members never see hidden panels.
    let panel_visible = |panel: D, space: D| {
        if !panel.truthy() {
            return false;
        }
        let can = can_in(space);
        can.is_some() && (can != Some("view") || !panel.g("hidden").truthy())
    };
    let change = |space: D, gone: &'static str| match can_in(space) {
        None => gone,
        Some(can) if acts(Some(can)) => "",
        Some(_) => LOOK_ONLY,
    };
    let own = |space: D| match can_in(space) {
        None => GONE_SPACE,
        Some("own") => "",
        Some(_) => MAKER_ONLY,
    };
    let card_of = |id: D| if id.str().is_some() { lookup(lookups, "card", id) } else { D::undefined() };
    match method {
        "spaces.read" | "link.spaces.seen" | "link.spaces.notify" => {
            if can_in(space_of(arg(0))).is_some() {
                ""
            } else {
                GONE_SPACE
            }
        }
        "link.spaces.here" => {
            if arg(0).nullish() || can_in(space_of(arg(0))).is_some() {
                ""
            } else {
                GONE_SPACE
            }
        }
        "spaces.rename" | "spaces.remove" => own(space_of(arg(0))),
        "spaces.newPanel" => {
            // Projects are the owner's, a new panel's project too.
            if !arg(0).g("projectId").nullish() {
                return "Only the owner can do that.";
            }
            if !allows(role.g("perms"), "agents", "chat") {
                return "Your team role can't do that.";
            }
            if arg(0).g("refresh").truthy() && !may("manage") {
                return "Your team role can't do that.";
            }
            change(space_of(arg(0).g("spaceId")), GONE_SPACE)
        }
        "spaces.ask" => {
            if !allows(role.g("perms"), "agents", "chat") {
                return "Your team role can't do that.";
            }
            let space = space_of(arg(0).g("spaceId"));
            if arg(0).g("panelId").defined() && panel_of(arg(0).g("panelId")).g("spaceId") != space.g("id") {
                return GONE_PANEL;
            }
            change(space, GONE_SPACE)
        }
        "spaces.movePanel" => {
            let panel = panel_of(arg(0));
            let from = if panel.truthy() { space_of(panel.g("spaceId")) } else { D::undefined() };
            let leaving = can_in(from);
            let Some(leaving) = leaving else {
                return GONE_PANEL;
            };
            if arg(1).g("standalone").truthy() && (leaving != "own" || arg(1).g("spaceId") != from.g("id") || !visible_d(role, panel.g("botId"))) {
                return MAKER_ONLY;
            }
            if leaving != "own" && panel.g("createdBy").0 != Some(&Value::from(me)) {
                return MAKER_ONLY;
            }
            change(space_of(arg(1).g("spaceId")), GONE_SPACE)
        }
        "spaces.dbQuery" | "spaces.versions" | "spaces.exportSnapshot" => {
            let panel = panel_of(arg(0));
            if panel.truthy() && panel_visible(panel, space_of(panel.g("spaceId"))) { "" } else { GONE_PANEL }
        }
        "spaces.dbExec" | "spaces.rollback" | "spaces.patchState" | "spaces.note" | "spaces.removeNote" | "changePanel" | "routine" | "refreshPanel" => {
            let panel = panel_of(arg(0));
            if !panel.truthy() || !panel_visible(panel, space_of(panel.g("spaceId"))) {
                return GONE_PANEL;
            }
            change(space_of(panel.g("spaceId")), GONE_PANEL)
        }
        "boardAct" => {
            let card = card_of(arg(0));
            if card.truthy() && visible_d(role, card.g("botId")) { change(space_of(card.g("spaceId")), GONE_CARD) } else { GONE_CARD }
        }
        "goalCreate" => {
            let data = arg(0);
            if data.g("botId").truthy() && !visible_d(role, data.g("botId")) {
                return "That bot isn't available to your team role.";
            }
            if data.g("parentGoalId").truthy() {
                let parent = lookup(lookups, "card", data.g("parentGoalId"));
                if !parent.truthy() || !visible_d(role, parent.g("botId")) {
                    return GONE_CARD;
                }
                return change(space_of(parent.g("spaceId")), GONE_CARD);
            }
            if data.g("spaceId").truthy() {
                return change(space_of(data.g("spaceId")), GONE_SPACE);
            }
            ""
        }
        "goalRead" => {
            let card = card_of(arg(0));
            if !card.truthy() || !visible_d(role, card.g("botId")) {
                return GONE_CARD;
            }
            if can_in(space_of(card.g("spaceId"))).is_some() { "" } else { GONE_CARD }
        }
        "goalProgressAdd" | "goalDocSave" | "goalNoteSave" | "goalLetterRead" => {
            let card = card_of(arg(0));
            if card.truthy() && visible_d(role, card.g("botId")) { change(space_of(card.g("spaceId")), GONE_CARD) } else { GONE_CARD }
        }
        "link.spaces.share" => {
            let space = space_of(arg(0));
            let refusal = own(space);
            if !refusal.is_empty() {
                return refusal;
            }
            let after = share_of_entry(arg(1));
            let before = share_d(team, space.g("id"));
            if space.g("standalone").truthy() && (arg(1).g("external").defined() || arg(1).g("access").is_str("link")) {
                if arg(1).g("external").is_false() || before.share.is_some() {
                    return "";
                }
                if !may("manage") {
                    return "Your team role can't do that.";
                }
                return if team.g("linkSharing").is_true() { "" } else { "The owner hasn't turned on sharing by link for members." };
            }
            if !widens_share(&before, &after) {
                return "";
            }
            if !may("manage") {
                return "Your team role can't do that.";
            }
            if after.access == "link" && !team.g("linkSharing").is_true() { "The owner hasn't turned on sharing by link for members." } else { "" }
        }
        "link.spaces.newLink" => {
            let refusal = own(space_of(arg(0)));
            if !refusal.is_empty() {
                refusal
            } else if team.g("linkSharing").is_true() {
                ""
            } else {
                "The owner hasn't turned on sharing by link for members."
            }
        }
        _ => "",
    }
}

/// A copy of a share entry for a space, with nothing but what the team keeps.
pub fn share_entry(share: &Share) -> Value {
    let mut out = Map::new();
    out.insert("access".into(), share.access.into());
    out.insert("grants".into(), Value::Array(share.grants.iter().map(|grant| bk_base::json!({ "id": grant.id, "can": grant.can })).collect()));
    out.insert("teamCan".into(), share.team_can.into());
    if let Some(link) = &share.share {
        out.insert("share".into(), link.clone());
    }
    Value::Object(out)
}
