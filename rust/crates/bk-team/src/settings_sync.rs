//! The checks and merges of settings that the computer, the window and the phone share.
//!
//! Follows mobile/link-host/settings-sync.mjs: the chat display, the carousel and chip orders, the
//! saved Usage views, the menu layout and appearance as each side keeps them, and the downloadable
//! faces a bot refers to.

use std::sync::LazyLock;

use bk_base::{Error, Map, Result, Value, js, json::number};
use regex::Regex;

use crate::dynamic::{D, INHERITED_NAMES};

/// Capability for settings sync.
pub const SYNC_SETTINGS_CAP: &str = "sync-settings-v1";
/// Capability for the computer-use model.
pub const COMPUTER_USE_MODEL_CAP: &str = "computer-use-model-v1";
/// Capability for avatar generation.
pub const AVATAR_MODEL_CAP: &str = "avatar-generation-v2";
/// Capability for work in chat.
pub const WORK_IN_CHAT_CAP: &str = "work-in-chat-v1";
/// Independent Settings › Chat visibility switches (`showThinking`, `tools`, alongside `updates`).
pub const CHAT_DISPLAY_SWITCHES_CAP: &str = "chat-display-switches-v1";
/// Thinking styles a person can pick.
pub const THINKING_STYLES: [&str; 5] = ["bands", "peek", "crew", "juggle", "melt"];
/// The styles before these. A saved one becomes Bands; one an older app sends is accepted and left alone.
pub const OLD_THINKING_STYLES: [&str; 3] = ["coast", "current", "orbit"];

/// Whether a call needs the computer to have avatar generation (v2).
pub fn requires_avatar_capability(method: &str, args: &[Value]) -> bool {
    let first = D(args.first());
    (method == "setModel" && first.is_str("avatar")) || (method == "avatars.generate" && first.has_own_key("refine"))
}

fn patches_computer_use(method: &str, args: &[Value], key: &str) -> bool {
    method == "setPreferences" && D(args.first()).has_own_key(key)
}

/// Whether a call needs the computer to have the computer-use model setting.
pub fn requires_computer_use_model_capability(method: &str, args: &[Value]) -> bool {
    let first = D(args.first());
    (method == "setModel" && first.is_str("computerUse"))
        || (method == "models" && first.g("computerUse").is_true())
        || patches_computer_use(method, args, "realtimeComputerUse")
}

/// Whether a call changes the computer-use settings.
pub fn is_computer_use_settings_call(method: &str, args: &[Value]) -> bool {
    requires_computer_use_model_capability(method, args) || patches_computer_use(method, args, "computerUse")
}

/// Choices for how chat steps show.
pub const CHAT_STEPS: [&str; 3] = ["open", "folded", "failed"];
/// Choices for how chat thinking shows.
pub const CHAT_THINKING: [&str; 3] = ["open", "folded", "hidden"];
/// Choices for where the completion shows.
pub const CHAT_COMPLETION_POSITIONS: [&str; 2] = ["latest", "beginning"];
/// Choices for what tapping a bot does.
pub const CHAT_BOT_TAPS: [&str; 3] = ["main", "latest", "new"];
/// What the usage line under each reply shows.
pub const CHAT_USAGE_LINES: [&str; 2] = ["tokens", "cost"];
/// What sending a message while a reply is running does by default.
pub const CHAT_BUSY_DELIVERIES: [&str; 3] = ["steer", "queue", "interrupt"];
/// Settings › Chat › Work in chat: off, lines (the default) or full.
pub const CHAT_WORK: [&str; 3] = ["off", "lines", "full"];

/// The pair of Steps and Thinking that an older device reads for each Work in chat choice.
fn work_pair(work: &str) -> (&'static str, &'static str) {
    match work {
        "off" => ("folded", "hidden"),
        "lines" => ("folded", "folded"),
        _ => ("open", "open"),
    }
}

/// The chat display as it starts.
pub fn default_chat_display() -> Map {
    let Value::Object(fields) = bk_base::json!({
        // Quiet turns: one folded line per turn; Open, the live island, is a choice.
        "steps": "folded",
        "thinking": "folded",
        "updates": true,
        "foldFinishedSteps": true,
        "completionPosition": "beginning",
        "botTap": "main",
        "busyDelivery": "steer",
        "richCards": true,
        "markdown": true,
        "highlight": true,
        "wrapCode": false,
        "timestamps": false,
        "realtimeReactions": true,
        // The faint usage line under each finished reply: off by default; "tokens" or "cost".
        "usageLine": false,
        "usageLineShows": "cost",
    }) else {
        return Map::new();
    };
    fields
}

fn in_list(list: &[&str], value: &Value) -> bool {
    value.as_str().is_some_and(|text| list.contains(&text))
}

/// A saved record without a completion position nobody chose. Records are saved whole, so "latest" without
/// `completionPicked` was the old default: without it, the record takes today's.
pub fn chosen_chat_display(record: &Map) -> Map {
    let mut chosen = record.clone();
    if chosen.get("completionPicked") != Some(&Value::Bool(true)) {
        chosen.shift_remove("completionPosition");
    }
    chosen
}

/// Checks and merges a partial `settings.chatDisplay` patch into `current`.
pub fn chat_display_field(value: Option<&Value>, current: Option<&Value>) -> Result<Value> {
    let mut base = default_chat_display();
    if let Some(held) = D(current).obj() {
        base.extend(chosen_chat_display(held));
    }
    let value = D(value);
    if value.nullish() {
        return Ok(Value::Object(base));
    }
    let Some(given) = value.obj() else {
        return Err(Error::new("Invalid chat display setting"));
    };
    let mut next = base;
    for (key, entry) in given {
        match key.as_str() {
            "steps" => {
                let normalized = if entry.as_str() == Some("show") { &Value::from("open") } else { entry };
                if !in_list(&CHAT_STEPS, normalized) {
                    return Err(Error::new("Choose open, folded, or failed for steps"));
                }
                next.insert("steps".into(), normalized.clone());
            }
            "thinking" => {
                let normalized = match entry.as_str() {
                    Some("show") => Value::from("open"),
                    Some("hide") => Value::from("hidden"),
                    _ => entry.clone(),
                };
                if !in_list(&CHAT_THINKING, &normalized) {
                    return Err(Error::new("Choose open, folded, or hidden for thinking"));
                }
                next.insert("thinking".into(), normalized);
            }
            "completionPosition" => {
                if !in_list(&CHAT_COMPLETION_POSITIONS, entry) {
                    return Err(Error::new("Choose latest or beginning"));
                }
                next.insert(key.clone(), entry.clone());
                // Naming it is choosing it, from an older app too.
                next.insert("completionPicked".into(), true.into());
            }
            "botTap" => {
                if !in_list(&CHAT_BOT_TAPS, entry) {
                    return Err(Error::new("Choose main, latest, or new"));
                }
                next.insert(key.clone(), entry.clone());
            }
            "busyDelivery" => {
                if !in_list(&CHAT_BUSY_DELIVERIES, entry) {
                    return Err(Error::new("Choose steer, queue, or interrupt"));
                }
                next.insert(key.clone(), entry.clone());
            }
            "usageLineShows" => {
                if !in_list(&CHAT_USAGE_LINES, entry) {
                    return Err(Error::new("Choose tokens or cost for the usage line"));
                }
                next.insert(key.clone(), entry.clone());
            }
            "work" => {
                if !in_list(&CHAT_WORK, entry) {
                    return Err(Error::new("Choose off, lines, or full for work in chat"));
                }
            }
            "updates" | "showThinking" | "tools" | "foldFinishedSteps" | "completionPicked" | "richCards" | "markdown" | "highlight" | "wrapCode"
            | "timestamps" | "realtimeReactions" | "usageLine" => {
                if !entry.is_boolean() {
                    return Err(Error::new(format!("Choose on or off for {key}")));
                }
                next.insert(key.clone(), entry.clone());
            }
            _ => return Err(Error::new(format!("Unknown chat display setting: {key}"))),
        }
    }
    // Work in chat and the independent Thinking / Tool calls switches stay in sync with the legacy
    // pair an older device reads; a legacy pair sent alone by an older device clears `work` if it no
    // longer matches and updates explicit `showThinking` when `thinking` was changed.
    let sent_work = value.g("work").str().filter(|work| CHAT_WORK.contains(work));
    let has_switch = value.g("showThinking").0.is_some_and(Value::is_boolean) || value.g("tools").0.is_some_and(Value::is_boolean);
    let legacy_pair_sent = (value.g("steps").defined() || value.g("thinking").defined()) && sent_work.is_none() && !has_switch;
    if let Some(work) = sent_work {
        let (steps, thinking) = work_pair(work);
        next.insert("work".into(), work.into());
        next.insert("steps".into(), steps.into());
        next.insert("thinking".into(), thinking.into());
    }
    if let Some(show) = D(next.get("showThinking")).0.and_then(Value::as_bool) {
        let work = D(next.get("work"));
        let thinking = if !show {
            Value::from("hidden")
        } else if work.is_str("full") {
            "open".into()
        } else if work.truthy() || D(next.get("thinking")).is_str("hidden") {
            "folded".into()
        } else {
            next.get("thinking").cloned().unwrap_or(Value::Null)
        };
        next.insert("thinking".into(), thinking);
    }
    if let Some(tools) = D(next.get("tools")).0.and_then(Value::as_bool) {
        // Off folds the steps an older device reads; back on restores what Work in chat says.
        if !tools {
            next.insert("steps".into(), "folded".into());
        } else if let Some(work) = D(next.get("work")).str().filter(|work| CHAT_WORK.contains(work)) {
            next.insert("steps".into(), work_pair(work).0.into());
        }
    }
    if legacy_pair_sent {
        if let Some(work) = next.get("work") {
            let matches = work.as_str().filter(|work| CHAT_WORK.contains(work)).is_some_and(|work| {
                let (steps, thinking) = work_pair(work);
                D(next.get("steps")).is_str(steps) && D(next.get("thinking")).is_str(thinking)
            });
            if !matches {
                next.shift_remove("work");
            }
        }
        if value.g("thinking").defined() && D(next.get("showThinking")).0.is_some_and(Value::is_boolean) {
            let shown = !D(next.get("thinking")).is_str("hidden");
            next.insert("showThinking".into(), shown.into());
        }
    } else if sent_work.is_none() && !has_switch && next.get("work").is_some_and(|work| !in_list(&CHAT_WORK, work)) {
        next.shift_remove("work");
    }
    Ok(Value::Object(next))
}

/// Reads a saved `chatDisplay` record without refusing it: only what is valid is kept.
pub fn clean_chat_display(value: Option<&Value>) -> Option<Value> {
    let value = D(value);
    value.obj()?;
    let mut out = Map::new();
    if value.g("steps").defined() {
        let steps = if value.g("steps").is_str("show") { "open" } else { value.g("steps").str().unwrap_or("") };
        if CHAT_STEPS.contains(&steps) {
            out.insert("steps".into(), steps.into());
        }
    }
    if value.g("thinking").defined() {
        let thinking = match value.g("thinking").str() {
            Some("show") => "open",
            Some("hide") => "hidden",
            other => other.unwrap_or(""),
        };
        if CHAT_THINKING.contains(&thinking) {
            out.insert("thinking".into(), thinking.into());
        }
    }
    for (key, list) in [
        ("completionPosition", &CHAT_COMPLETION_POSITIONS[..]),
        ("botTap", &CHAT_BOT_TAPS[..]),
        ("busyDelivery", &CHAT_BUSY_DELIVERIES[..]),
        ("usageLineShows", &CHAT_USAGE_LINES[..]),
        ("work", &CHAT_WORK[..]),
    ] {
        if let Some(choice) = value.g(key).str().filter(|choice| list.contains(choice)) {
            out.insert(key.to_owned(), choice.into());
        }
    }
    for key in [
        "updates",
        "showThinking",
        "tools",
        "foldFinishedSteps",
        "completionPicked",
        "richCards",
        "markdown",
        "highlight",
        "wrapCode",
        "timestamps",
        "usageLine",
        "realtimeReactions",
    ] {
        if value.g(key).0.is_some_and(Value::is_boolean) {
            out.insert(key.to_owned(), value.g(key).0.cloned().unwrap_or(Value::Null));
        }
    }
    if out.is_empty() { None } else { Some(Value::Object(out)) }
}

const MAX_CAROUSEL_ENTRIES: usize = 400;
const MAX_CAROUSEL_ID_LEN: usize = 350;

fn plain_id(item: &Value, limit: usize) -> bool {
    item.as_str().is_some_and(|text| !text.is_empty() && js::len(text) <= limit && !text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'))
}

/// Checks a carousel order (bot ids, or `hostId::botId` refs for a unified one).
pub fn carousel_order_field(value: Option<&Value>) -> Result<Vec<Value>> {
    let value = D(value);
    if value.nullish() {
        return Ok(Vec::new());
    }
    let Some(items) = value.arr().filter(|items| items.len() <= MAX_CAROUSEL_ENTRIES) else {
        return Err(Error::new("Invalid carousel order"));
    };
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        if !plain_id(item, MAX_CAROUSEL_ID_LEN) {
            return Err(Error::new("Invalid bot id in carousel order"));
        }
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    Ok(out)
}

/// A carousel order as read from anywhere: never refused, drops what isn't an id.
pub fn clean_carousel_order(value: Option<&Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for item in D(value).list() {
        if plain_id(item, MAX_CAROUSEL_ID_LEN) && !out.contains(item) {
            out.push(item.clone());
            if out.len() >= MAX_CAROUSEL_ENTRIES {
                break;
            }
        }
    }
    out
}

/// Most usage views that are kept.
pub const MAX_USAGE_VIEWS: usize = 30;
const USAGE_TABS: [&str; 7] = ["overview", "context", "harnesses", "models", "bots", "activity", "limits"];
const USAGE_MAX_MS: f64 = 90.0 * 86_400_000.0;

static USAGE_VIEW_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("a fixed pattern"));
static USAGE_HARNESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").expect("a fixed pattern"));

/// Checks the list of saved Usage views; refuses one that isn't right with a sentence.
pub fn usage_views_field(value: Option<&Value>) -> Result<Vec<Value>> {
    let value = D(value);
    if value.nullish() {
        return Ok(Vec::new());
    }
    let Some(views) = value.arr().filter(|views| views.len() <= MAX_USAGE_VIEWS) else {
        return Err(Error::new(format!("Keep {MAX_USAGE_VIEWS} saved usage views at most.")));
    };
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for view in views {
        let view = D::of(view);
        if view.obj().is_none() {
            return Err(Error::new("A saved usage view isn't right."));
        }
        let id = view.g("id").str().filter(|id| USAGE_VIEW_ID.is_match(id));
        let name: String = view
            .g("name")
            .str()
            .map(|name| js::head(js::trim(&name.chars().filter(|c| *c > '\u{1f}' && *c != '\u{7f}').collect::<String>()), 60).to_owned())
            .unwrap_or_default();
        let Some(id) = id.filter(|id| !seen.contains(id)) else {
            return Err(Error::new("A saved usage view needs its own id."));
        };
        if name.is_empty() {
            return Err(Error::new("Give the view a name."));
        }
        seen.push(id);
        let tab = view.g("tab").str().filter(|tab| USAGE_TABS.contains(tab)).unwrap_or("overview");
        let harness = view.g("harness").str().filter(|harness| USAGE_HARNESS.is_match(harness));
        let range = view.g("range");
        let finite = |key: &str| range.g(key).0.and_then(Value::as_f64).filter(|number| number.is_finite());
        let range = if range.g("days").0.and_then(Value::as_f64).is_some_and(|days| [1.0, 7.0, 30.0, 90.0].contains(&days)) {
            bk_base::json!({ "days": range.g("days").0.cloned().unwrap_or(Value::Null) })
        } else if let Some(last) = finite("last").filter(|last| *last >= 5.0 * 60_000.0 && *last <= USAGE_MAX_MS) {
            bk_base::json!({ "last": number(js::round(last)) })
        } else if let (Some(from), Some(to)) = (finite("from"), finite("to"))
            && to > from
            && to - from <= USAGE_MAX_MS + 3_600_000.0
        {
            bk_base::json!({ "from": number(from.floor()), "to": number(to.floor()) })
        } else {
            return Err(Error::new("Choose a range for the view."));
        };
        let mut entry = Map::new();
        entry.insert("id".into(), id.into());
        entry.insert("name".into(), name.into());
        entry.insert("tab".into(), tab.into());
        if let Some(harness) = harness {
            entry.insert("harness".into(), harness.into());
        }
        entry.insert("range".into(), range);
        out.push(Value::Object(entry));
    }
    Ok(out)
}

const MAX_CHIP_ENTRIES: usize = 120;
const MAX_CHIP_LEN: usize = 400;

/// Checks the Threads chip order (`settings.chatChipOrder`): "all", "unread", "running", "archived"
/// or "section:<id>", leftmost first. Duplicates are dropped.
pub fn chat_chip_order_field(value: Option<&Value>) -> Result<Vec<Value>> {
    let value = D(value);
    if value.nullish() {
        return Ok(Vec::new());
    }
    let Some(items) = value.arr().filter(|items| items.len() <= MAX_CHIP_ENTRIES) else {
        return Err(Error::new("Invalid chip order"));
    };
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        if !plain_id(item, MAX_CHIP_LEN) {
            return Err(Error::new("Invalid chip in chip order"));
        }
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    Ok(out)
}

/// The chip order as read from anywhere: never refused, drops what isn't a chip value.
pub fn clean_chat_chip_order(value: Option<&Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for item in D(value).list() {
        if plain_id(item, MAX_CHIP_LEN) && !out.contains(item) {
            out.push(item.clone());
            if out.len() >= MAX_CHIP_ENTRIES {
                break;
            }
        }
    }
    out
}

/// The cross-host reference of a bot: `<serverId>::<rawBotId>`, so the window and the phone agree on it.
pub fn canonical_bot_ref(server_id: Option<&str>, raw_bot_id: &str) -> String {
    match server_id.filter(|id| !id.is_empty()) {
        _ if raw_bot_id.is_empty() => String::new(),
        Some(server) => format!("{server}::{raw_bot_id}"),
        None => raw_bot_id.to_owned(),
    }
}

/// Puts `items` in the order of `saved` (raw ids or `serverId::rawBotId` refs); what it doesn't name keeps its place at the end.
pub fn apply_canonical_carousel_order<T>(items: Vec<T>, saved: &[Value], ref_of: impl Fn(&T) -> Vec<String>, keep_first: bool) -> Vec<T> {
    if saved.is_empty() || items.len() < 2 {
        return items;
    }
    let rank_of = |item: &T| {
        ref_of(item)
            .iter()
            .filter_map(|reference| saved.iter().position(|entry| entry.as_str() == Some(reference)))
            .min()
            .map_or(f64::INFINITY, |rank| rank as f64)
    };
    let sort = |mut items: Vec<T>| {
        items.sort_by(|a, b| (rank_of(a) - rank_of(b)).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal));
        items
    };
    if keep_first {
        let mut items = items.into_iter();
        let first = items.next();
        let mut out: Vec<T> = first.into_iter().collect();
        out.extend(sort(items.collect()));
        out
    } else {
        sort(items)
    }
}

const PLACES: [(&str, &str); 10] = [
    ("Chats", "chats"),
    ("Work", "work"),
    ("Spaces", "spaces"),
    ("Market", "market"),
    ("Projects", "projects"),
    ("Tasks", "tasks"),
    ("Routines", "routines"),
    ("Activity", "activity"),
    ("Wiki", "wiki"),
    ("Usage", "usage"),
];
const MOBILE_PINNABLE: [&str; 4] = ["chats", "spaces", "work", "market"];
const MOBILE_BAR_MAX: usize = 3;

fn to_mobile_place(place: &Value) -> Option<&'static str> {
    PLACES.iter().find(|(desktop, _)| place.as_str() == Some(desktop)).map(|(_, mobile)| *mobile)
}

fn to_desktop_place(place: &Value) -> Option<&'static str> {
    PLACES.iter().find(|(_, mobile)| place.as_str() == Some(mobile)).map(|(desktop, _)| *desktop)
}

fn push_new(list: &mut Vec<Value>, item: Value) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// The phone's `{ bar, allOrder }` from the desktop's `settings.sidebar` (`{ order, hidden }`).
/// Places only the phone has (models, tools, skills, settings) keep their relative order after the shared ones.
pub fn sidebar_to_mobile_menu(sidebar: Option<&Value>, current: Option<&Value>) -> Option<Value> {
    let sidebar = D(sidebar);
    let order = sidebar.g("order").arr()?;
    let hidden = sidebar.g("hidden").list();
    let mut mapped: Vec<Value> = Vec::new();
    for place in order {
        if let Some(mobile) = to_mobile_place(place) {
            push_new(&mut mapped, mobile.into());
        }
    }
    // Pinned phone tabs are the pinnable places that are not hidden on the desktop sidebar, in its order, at most three.
    let bar: Vec<Value> = mapped
        .iter()
        .filter(|id| {
            id.as_str().is_some_and(|id| MOBILE_PINNABLE.contains(&id))
                && !to_desktop_place(id).is_some_and(|desktop| hidden.iter().any(|hidden| hidden.as_str() == Some(desktop)))
        })
        .take(MOBILE_BAR_MAX)
        .cloned()
        .collect();
    let mut all_order = mapped.clone();
    for id in D(current).g("allOrder").list() {
        if to_desktop_place(id).is_none() && !mapped.contains(id) {
            all_order.push(id.clone());
        }
    }
    Some(bk_base::json!({ "bar": bar, "allOrder": all_order }))
}

const DEFAULT_SIDEBAR_ORDER: [&str; 12] = ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
const DEFAULT_SIDEBAR_HIDDEN: [&str; 9] = ["Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];

/// The desktop's `settings.sidebar` (`{ order, hidden }`) after a change of the phone's `{ bar, allOrder }`.
/// Places only the desktop has (Home, Today) stay in front; the four pinnable places follow the bar.
pub fn mobile_menu_to_sidebar(mobile: Option<&Value>, current: Option<&Value>) -> Value {
    let strings = |items: &[&str]| items.iter().map(|item| Value::from(*item)).collect::<Vec<_>>();
    let current = D(current);
    let current_order: Vec<Value> = current.g("order").arr().map(<[Value]>::to_vec).unwrap_or_else(|| strings(&DEFAULT_SIDEBAR_ORDER));
    let current_hidden: Vec<Value> = current.g("hidden").arr().map(<[Value]>::to_vec).unwrap_or_else(|| strings(&DEFAULT_SIDEBAR_HIDDEN));
    let (bar, all_order) = (D(mobile).g("bar").list(), D(mobile).g("allOrder").list());
    let mut ordered: Vec<Value> = Vec::new();
    for place in &current_order {
        if to_mobile_place(place).is_none() {
            push_new(&mut ordered, place.clone());
        }
    }
    for id in bar.iter().chain(all_order) {
        if let Some(desktop) = to_desktop_place(id) {
            push_new(&mut ordered, desktop.into());
        }
    }
    for place in &current_order {
        push_new(&mut ordered, place.clone());
    }
    // The four pinnable places are hidden unless the phone pins them.
    let mut next_hidden: Vec<Value> = unique_values(&current_hidden);
    for mobile_id in MOBILE_PINNABLE {
        let Some(desktop) = PLACES.iter().find(|(_, mobile)| *mobile == mobile_id).map(|(desktop, _)| Value::from(*desktop)) else {
            continue;
        };
        if bar.iter().any(|id| id.as_str() == Some(mobile_id)) {
            next_hidden.retain(|place| *place != desktop);
        } else {
            push_new(&mut next_hidden, desktop);
        }
    }
    let mut hidden: Vec<Value> = current_order.iter().filter(|place| next_hidden.contains(place)).cloned().collect();
    hidden.extend(next_hidden.iter().filter(|place| !current_order.contains(place)).cloned());
    bk_base::json!({ "order": ordered, "hidden": hidden })
}

fn unique_values(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for item in items {
        push_new(&mut out, item.clone());
    }
    out
}

/// The desktop's text size as the phone's point size. The desktop's "default" is one step over the
/// scale as drawn, as the phone's default is 17 over a scale drawn at 16.
pub fn desktop_text_size_to_mobile(size: Option<&Value>) -> i64 {
    match D(size).str() {
        Some("small") => 14,
        Some("large") => 18,
        Some("larger") => 20,
        _ => 17,
    }
}

/// The phone's point size as the desktop's text size.
pub fn mobile_text_size_to_desktop(size: Option<&Value>) -> &'static str {
    match D(size).0.and_then(Value::as_f64).filter(|size| size.is_finite()) {
        None => "default",
        Some(size) if size <= 15.0 => "small",
        Some(size) if size <= 17.0 => "default",
        Some(size) if size <= 18.0 => "large",
        Some(_) => "larger",
    }
}

static HEX_COLOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^#[0-9a-f]{6}$").expect("a fixed pattern"));

/// The phone's preferences from the host's `settings.appearance`: only the synced fields.
/// Animations are left out on purpose: each device keeps its own, so a phone can save battery.
pub fn host_appearance_to_mobile_prefs(appearance: Option<&Value>) -> Option<Value> {
    let appearance = D(appearance);
    if !appearance.truthy() || !appearance.object_like() {
        return None;
    }
    let mut patch = Map::new();
    if let Some(theme) = appearance.g("theme").str().filter(|theme| ["system", "light", "dark"].contains(theme)) {
        patch.insert("mode".into(), theme.into());
    }
    if let Some(color) = appearance.g("colorTheme").str().filter(|color| !color.is_empty()) {
        patch.insert("lightTheme".into(), color.into());
        patch.insert("darkTheme".into(), appearance.g("darkColorTheme").str().filter(|dark| !dark.is_empty()).unwrap_or(color).into());
        patch.insert("themePicked".into(), (appearance.g("themePicked").is_true() || color != "botkins").into());
    }
    if let Some(backdrop) = appearance.g("backdrop").str().filter(|backdrop| ["clean", "mesh", "botkins", "grid"].contains(backdrop)) {
        patch.insert("backdrop".into(), backdrop.into());
    }
    // An older computer still holds an old style: the phone keeps its own pick.
    if let Some(style) = appearance.g("thinkingStyle").str().filter(|style| THINKING_STYLES.contains(style)) {
        patch.insert("thinkingStyle".into(), style.into());
    }
    if let Some(font) = appearance.g("font").str().filter(|font| !font.is_empty()) {
        patch.insert("font".into(), font.into());
        patch.insert("fontPicked".into(), (appearance.g("fontPicked").is_true() || font != "botkins").into());
    }
    // `in` finds the names every object has, too: those make no size (a function is not written) but still count as picked.
    if let Some(size) = appearance.g("textSize").str().filter(|size| ["small", "default", "large", "larger"].contains(size) || INHERITED_NAMES.contains(size)) {
        if ["small", "default", "large", "larger"].contains(&size) {
            patch.insert("textSize".into(), desktop_text_size_to_mobile(appearance.g("textSize").0).into());
        } else if size == "__proto__" {
            patch.insert("textSize".into(), Value::Object(Map::new()));
        }
        // Any size but the default is the person's own pick, so the phone keeps it over its default.
        patch.insert("textSizePicked".into(), (size != "default").into());
    }
    if let Some(messages) = appearance.g("agentMessages").str().filter(|messages| ["canvas", "bubbles"].contains(messages)) {
        patch.insert("agentMessages".into(), messages.into());
    }
    if let Some(bubble) = appearance.g("agentBubble").str().filter(|bubble| *bubble == "theme" || HEX_COLOR.is_match(bubble)) {
        patch.insert("agentBubbleColor".into(), if bubble == "theme" { "theme".to_owned() } else { bubble.to_lowercase() }.into());
    }
    if patch.is_empty() { None } else { Some(Value::Object(patch)) }
}

/// The host's `settings.appearance` patch from a patch of the phone's preferences, or nothing when it has no synced field.
pub fn mobile_prefs_to_host_appearance(patch: Option<&Value>, current_mobile: Option<&Value>) -> Option<Value> {
    let (patch, current) = (D(patch), D(current_mobile));
    if !patch.truthy() || !patch.object_like() {
        return None;
    }
    let mut out = Map::new();
    if patch.g("mode").defined() {
        out.insert("theme".into(), patch.g("mode").0.cloned().unwrap_or(Value::Null));
    }
    if patch.g("lightTheme").defined() || patch.g("darkTheme").defined() {
        let pick = |key: &str| if patch.g(key).nullish() { current.g(key) } else { patch.g(key) };
        let (light, dark) = (pick("lightTheme"), pick("darkTheme"));
        if let Some(light) = light.str().filter(|light| !light.is_empty()) {
            out.insert("colorTheme".into(), light.into());
        }
        if let (Some(light), Some(dark)) = (light.str(), dark.str()) {
            out.insert("darkColorTheme".into(), if dark == light { Value::Null } else { dark.into() });
        }
    }
    if patch.g("backdrop").defined() {
        out.insert("backdrop".into(), patch.g("backdrop").0.cloned().unwrap_or(Value::Null));
    }
    if let Some(style) = patch.g("thinkingStyle").str().filter(|style| THINKING_STYLES.contains(style)) {
        out.insert("thinkingStyle".into(), style.into());
    }
    if patch.g("font").defined() {
        out.insert("font".into(), patch.g("font").0.cloned().unwrap_or(Value::Null));
    }
    if patch.g("textSize").defined() {
        out.insert("textSize".into(), mobile_text_size_to_desktop(patch.g("textSize").0).into());
    }
    if patch.g("agentMessages").defined() {
        out.insert("agentMessages".into(), patch.g("agentMessages").0.cloned().unwrap_or(Value::Null));
    }
    if patch.g("agentBubbleColor").defined() {
        out.insert("agentBubble".into(), patch.g("agentBubbleColor").0.cloned().unwrap_or(Value::Null));
    }
    if out.is_empty() { None } else { Some(Value::Object(out)) }
}

static FACE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^face-[0-9a-f]{64}$").expect("a fixed pattern"));

/// Whether a value is the id of a downloadable face.
pub fn is_face_id(value: Option<&Value>) -> bool {
    D(value).str().is_some_and(|id| FACE_ID.is_match(id))
}

/// The downloadable `face-<sha256>` ids that `bots` refer to and that are not installed yet.
pub fn missing_downloaded_face_ids(bots: Option<&Value>, installed: &dyn Fn(&str) -> bool) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    for bot in D(bots).list() {
        let head = D::of(bot).g("look").g("head");
        if let Some(id) = head.str().filter(|_| is_face_id(head.0))
            && !installed(id)
            && !missing.iter().any(|seen| seen == id)
        {
            missing.push(id.to_owned());
        }
    }
    missing
}
