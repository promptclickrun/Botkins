//! A bot's Proactive agent as both apps show it ("proactive-team-v1"): the setup steps, their words and what they
//! save, and the words of an alert's actions.
//!
//! Follows `link/proactive-words.mjs`. The phone app and the app on the computer both read that file, so the
//! steps and the words are the same in both. Plain logic, no screen code.

use bk_base::{Json, Map, Value, json};
use bk_team::proactive_rules::proactive_eligible;

use crate::settings::OWNER;

pub const PROACTIVE_TEAM: &str = "proactive-team-v1";
pub const PROACTIVE_TRACES: &str = "proactive-traces-v1";
pub const BACKGROUND_SYNC: &str = "background-sync-v1";

/// The setup steps, in order.
pub const WIZARD_STEPS: [&str; 4] = ["people", "notify", "matters", "often"];

/// The title of a setup step.
pub fn wizard_title(step: &str, bot: &str) -> Option<String> {
    Some(match step {
        "people" => format!("Who should {bot} look out for?"),
        "notify" => "Who gets notified?".into(),
        "matters" => "What matters most?".into(),
        "often" => "How often".into(),
        _ => return None,
    })
}

/// The one short line under a setup step's title.
pub fn wizard_note(step: &str) -> Option<&'static str> {
    Some(match step {
        "people" => "Each person gets their own alerts. Nobody sees another person's.",
        "notify" => "With this off, alerts still arrive, quietly.",
        "matters" => "One line in your own words helps the most.",
        "often" => "More often uses more of the bot's model plan.",
        _ => return None,
    })
}

pub const WIZARD_RULES: &str = "In your own words";
pub const WIZARD_RULES_PLACEHOLDER: &str = "Anything from my manager, the same day";
pub const WIZARD_LOOK_AROUND: &str = "Look around";
pub const WIZARD_LOOK_AROUND_NOTE: &str = "Your bot can research interests on the web and check allowed sources. Choose Never to turn off those lookups.";
pub const WIZARD_EVERY: &str = "Check for changes";
pub const WIZARD_CAP: &str = "Preferred alerts per day";
pub const WIZARD_SET_UP: &str = "Set up";
pub const WIZARD_NEXT: &str = "Next";
pub const WIZARD_BACK: &str = "Back";
pub const WIZARD_FINISH: &str = "Turn on";
pub const WIZARD_NEEDS_ONE: &str = "Choose at least one person.";
pub const WIZARD_WAITING: &str = "Set up to turn it on. Nothing runs until then.";

/// The editor's title for the bot's rules file, and the line under it.
pub const PREFERENCES_TITLE: &str = "What to tell you about";
pub const PREFERENCES_HELP: &str =
    "Under \"Never tell me about\", one topic per line: an alert about it is never sent. A thumbs-down on one alert changes nothing here.";

/// An alert's actions, and what it says once the person chose.
pub const ALERT_TAKE: &str = "Take care of it";
pub const ALERT_LATER: &str = "Not Now";
pub const ALERT_TAKEN: &str = "Taking care of it";
pub const ALERT_HELD: &str = "Not now. Back in a day if it still matters.";
pub const ALERT_WHY: &str = "Why this appeared";
pub const ALERT_WHY_HIDE: &str = "Hide details";
pub const ALERT_WHY_EMPTY: &str = "No trace recorded for this card.";

/// What woke a check, in words.
pub fn trace_reason(key: &str) -> Option<&'static str> {
    Some(match key {
        "signals" => "Something changed",
        "sweep" => "Look around",
        "check" => "Check now",
        "context" => "Personal context changed",
        "review" => "Planned follow-up",
        _ => return None,
    })
}

/// How a check ended, in words.
pub fn trace_outcome(key: &str) -> Option<&'static str> {
    Some(match key {
        "alerted" => "Alert sent",
        "silent" => "Nothing to say",
        "silenced" => "Blocked by never list",
        "held" => "Held for review",
        "deferred" => "Deferred",
        "failed" => "Run failed",
        _ => return None,
    })
}

/// Why an alert was filtered, in words.
pub fn trace_filter_reason(key: &str) -> Option<&'static str> {
    Some(match key {
        "unsupported_evidence" => "The sources didn't support every claim.",
        "secondary_only" => "Not confirmed against primary source",
        "unverified" => "Some citations are missing or incomplete.",
        "failed" => "Verification failed",
        "no_action_due" => "No verified change or action due",
        "pending_unrechecked" => "Pending record not rechecked",
        "missing_primary_evidence" => "No primary source evidence in this run",
        "verifier_unavailable" => "The citation check couldn't finish.",
        "mismatched_primary_evidence" => "Verification evidence did not match this run",
        "not_gentle_question" => "Fact-free verification question dropped",
        "unverified_lead" => "Unverified lead without a secondary source",
        "no_primary_source" => "No primary source configured for this domain",
        "missing_text" => "Missing headline, reason, or next step",
        "missing_refs" => "No matching evidence in this run",
        "invalid_method" => "Unsupported suggestion type",
        "muted" => "Muted by feedback",
        "duplicate" => "Duplicate of recent alert",
        "below_rank" => "Ranked below selected candidate",
        "rule_match" | "model_match" => "Matched never list",
        "silence_check_failed" => "Never list check failed",
        "run_failed" => "Run failed",
        _ => return None,
    })
}

fn usual_watch() -> Vec<Value> {
    ["runs", "tasks", "requests", "context"].iter().map(|item| Value::from(*item)).collect()
}

fn is_finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// The people the first step lists. The owner is shown everyone whose role sees the bot, the owner first. A member
/// is shown only themselves: nobody adds another person but the owner. `viewer` is who is looking:
/// `{ id, name?, manages }` with id "owner" or a member's id.
pub fn wizard_people(team: &Value, bot_id: &str, viewer: &Value, owner_name: &str) -> Value {
    if viewer.at("id").as_str() != Some(OWNER) {
        let name = if bk_base::json::truthy(viewer.at("name")) { viewer.at("name").clone() } else { "You".into() };
        return json!([{"id": viewer.at("id"), "name": name, "you": true}]);
    }
    let eligible = proactive_eligible(Some(team), Some(&bot_id.into()), Some(&owner_name.into()));
    let people = eligible.as_array().into_iter().flatten().map(|person| {
        let mut out = person.as_object().cloned().unwrap_or_default();
        out.insert("you".into(), (person.at("id").as_str() == Some(OWNER)).into());
        Value::Object(out)
    });
    Value::Array(people.collect())
}

/// What the steps start from: the bot's settings as they are, or the usual ones. The person running the steps is
/// ticked unless they were taken out before; everyone else is ticked only if the bot already looks out for them. A
/// member never has look-around or the tasks watch.
pub fn wizard_start(entry: &Value, viewer: &Value, people: &Value) -> Value {
    let held = if entry.at("people").is_object() { entry.at("people").clone() } else { json!({}) };
    let owner = viewer.at("id").as_str() == Some(OWNER);
    let watch: Vec<Value> = if entry.at("watch").is_array() { entry.list("watch").to_vec() } else { usual_watch() };
    let mut listed = Map::new();
    for person in people.as_array().into_iter().flatten() {
        let id = person.at("id").as_str().unwrap_or_default();
        let mine = held.at(id);
        let on = if bk_base::json::truthy(mine) { mine.yes("on") } else { person.at("id") == viewer.at("id") };
        listed.insert(id.to_owned(), json!({"on": on, "notify": !mine.no("notify")}));
    }
    let watch = if owner { watch } else { watch.into_iter().filter(|item| item.as_str() != Some("tasks")).collect() };
    let number = |key: &str, usual: i64| is_finite(entry.at(key)).map_or_else(|| Value::from(usual), |_| entry.at(key).clone());
    json!({
        "people": listed,
        "watch": watch,
        "instructions": entry.text("instructions").unwrap_or_default(),
        "sweepHours": if owner { number("sweepHours", 3) } else { 0.into() },
        "every": number("every", 30),
        "maxPerDay": number("maxPerDay", 6),
    })
}

/// Whether the steps can be finished: someone is ticked.
pub fn wizard_ready(draft: &Value) -> bool {
    draft.object("people").into_iter().flatten().any(|(_, person)| person.truthy("on"))
}

/// What finishing the steps saves, as one change (`setBotProactive`): the bot is set up and on, each ticked person is
/// on with their notify choice, and a person who was unticked is taken out. A member's change names only themselves
/// and leaves look-around and the owner's pause alone. `entry` is the bot's settings before.
pub fn wizard_patch(draft: &Value, entry: &Value, viewer: &Value) -> Value {
    let held = if entry.at("people").is_object() { entry.at("people").clone() } else { json!({}) };
    let owner = viewer.at("id").as_str() == Some(OWNER);
    let mut people = Map::new();
    for (id, person) in draft.object("people").into_iter().flatten() {
        if !owner && Some(id.as_str()) != viewer.at("id").as_str() {
            continue;
        }
        if person.truthy("on") {
            people.insert(id.clone(), json!({"on": true, "notify": !person.no("notify")}));
        } else if bk_base::json::truthy(held.at(id)) {
            people.insert(id.clone(), Value::Null);
        }
    }
    let mut out = Map::new();
    out.insert("setUp".into(), true.into());
    if owner || entry.at("pausedBy").as_str() != Some(OWNER) {
        out.insert("enabled".into(), true.into());
    }
    out.insert("people".into(), Value::Object(people));
    let watch: Vec<Value> = draft.list("watch").iter().filter(|item| owner || item.as_str() != Some("tasks")).cloned().collect();
    out.insert("watch".into(), watch.into());
    out.insert("instructions".into(), bk_base::js::trim(draft.text("instructions").unwrap_or_default()).into());
    out.insert("every".into(), draft.at("every").clone());
    out.insert("maxPerDay".into(), draft.at("maxPerDay").clone());
    if owner {
        out.insert("sweepHours".into(), draft.at("sweepHours").clone());
    }
    Value::Object(out)
}

/// Where a bot's agent stands for the person looking: "setup" (its setup steps are not finished, so nothing runs),
/// "paused" (the computer's switch is off), "off" (the bot's switch is off), "out" (the bot doesn't look out for this
/// person), "mine-off" (their own alerts are off) or "on".
pub fn proactive_standing(part: &Value, entry: &Value, viewer_id: &str) -> &'static str {
    if !entry.is_object() || !entry.yes("setUp") {
        return "setup";
    }
    if !entry.yes("enabled") {
        return "off";
    }
    if !part.yes("enabled") {
        return "paused";
    }
    let mine = if entry.at("people").is_object() { entry.at("people").at(viewer_id) } else { &Value::Null };
    if !bk_base::json::truthy(mine) {
        return "out";
    }
    if mine.truthy("on") { "on" } else { "mine-off" }
}

/// One line under a person's name on the bot's Proactive page.
pub fn person_line(person: &Value) -> &'static str {
    if !person.truthy("on") {
        "Off"
    } else if person.no("notify") {
        "On · not notified"
    } else {
        "On · notified"
    }
}
