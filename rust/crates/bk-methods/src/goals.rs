//! Goal workspace, progress log, Goal Briefing Letter and owner-only lead calls ("goal-workspaces-v1").
//! It follows `goalArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, len, nullish, obj, plain, refusal, s, text, whole, yes};
use crate::checks::re;
use crate::methods::GOAL_METHODS;

static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));
static LETTER_DATE: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"));

/// An id: a text with something in it, up to 160 characters trimmed, on one line. Returns it trimmed.
pub(crate) fn req_id(value: A, label: &str) -> Result<String> {
    let fine = text(value).filter(|value| !js::trim(value).is_empty() && len(js::trim(value)) <= 160 && !BREAK.is_match(value));
    match fine {
        Some(value) => Ok(js::trim(value).to_owned()),
        None => Err(refusal(&format!("Choose a {label}."))),
    }
}

/// An id that may be left out, `null` or empty.
fn opt_id(value: A, label: &str) -> Result<Option<String>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    req_id(value, label).map(Some)
}

fn id_value(id: Option<String>) -> Option<Value> {
    id.map(Value::String)
}

fn limit_field(raw: A, key: &str, high: f64, out: &mut Map) -> Result<()> {
    if let Some(value) = g(raw, key) {
        if !whole(Some(value), 1.0, high) {
            return Err(refusal(&format!("{key} must be 1 to {high}.")));
        }
        out.insert(key.into(), value.clone());
    }
    Ok(())
}

/// The goal calls, cut to their shapes, or nothing when `method` is not one.
pub fn goal_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !GOAL_METHODS.contains(&method) {
        return Ok(None);
    }
    Ok(Some(match method {
        "goalCreate" => {
            let data = arg(args, 0);
            if !plain(data) {
                return Err(refusal("Give the goal details."));
            }
            let title = text(g(data, "title")).filter(|title| !js::trim(title).is_empty() && len(js::trim(title)) <= 200 && !title.contains('\0'));
            let Some(title) = title else { return Err(refusal("Give the goal a title (up to 200 characters).")) };
            let mut out = Map::new();
            out.insert("title".into(), s(js::trim(title)));
            if let Some(body) = g(data, "body") {
                if !body.as_str().is_some_and(|body| len(body) <= 4000 && !body.contains('\0')) {
                    return Err(refusal("Goal notes must be up to 4,000 characters."));
                }
                out.insert("body".into(), body.clone());
            }
            if let Some(category) = g(data, "category") {
                let Some(category) = category.as_str().filter(|category| len(category) <= 80 && !BREAK.is_match(category)) else {
                    return Err(refusal("Goal category must be up to 80 characters."));
                };
                out.insert("category".into(), s(js::trim(category)));
            }
            for (key, label) in [("botId", "bot"), ("spaceId", "space"), ("parentGoalId", "parent goal")] {
                if let Some(value) = g(data, key)
                    && let Some(id) = id_value(opt_id(Some(value), label)?)
                {
                    out.insert(key.into(), id);
                }
            }
            if let Some(not_today) = g(data, "notToday") {
                out.insert("notToday".into(), Value::Bool(yes(Some(not_today))));
            }
            if let Some(links) = g(data, "links") {
                let Some(links) = links.as_array().filter(|links| links.len() <= 20) else { return Err(refusal("A goal may carry up to 20 links.")) };
                let kept = links.iter().filter_map(|link| {
                    let url = text(g(Some(link), "url")).filter(|url| len(url) <= 2000 && !url.contains('\0'))?;
                    let label = text(g(Some(link), "label")).map_or("", |label| js::head(label, 120));
                    Some(obj([("label", s(label)), ("url", s(url))]))
                });
                out.insert("links".into(), Value::Array(kept.collect()));
            }
            if let Some(routines) = g(data, "linkedRoutineIds") {
                let Some(routines) = routines.as_array().filter(|routines| routines.len() <= 20) else {
                    return Err(refusal("A goal may link up to 20 routines."));
                };
                let ids = routines.iter().map(|id| req_id(Some(id), "routine").map(Value::String)).collect::<Result<Vec<_>>>()?;
                out.insert("linkedRoutineIds".into(), Value::Array(ids));
            }
            vec![Value::Object(out)]
        }
        "goalRead" => {
            let goal = Value::String(req_id(arg(args, 0), "goal")?);
            let raw = arg(args, 1);
            if nullish(raw) {
                return Ok(Some(vec![goal]));
            }
            if !plain(raw) {
                return Err(refusal("Invalid goal read options."));
            }
            let mut out = Map::new();
            limit_field(raw, "progressLimit", 200.0, &mut out)?;
            // `briefsLimit` is the older spelling of `briefLimit`.
            let brief = g(raw, "briefLimit").or_else(|| g(raw, "briefsLimit"));
            if let Some(brief) = brief {
                if !whole(Some(brief), 1.0, 20.0) {
                    return Err(refusal("briefLimit must be 1 to 20."));
                }
                out.insert("briefLimit".into(), brief.clone());
            }
            if let Some(content) = g(raw, "includeBriefContent").or_else(|| g(raw, "includeBriefText")) {
                out.insert("includeBriefContent".into(), Value::Bool(yes(Some(content))));
            }
            if let Some(archived) = g(raw, "includeArchivedBriefs") {
                out.insert("includeArchivedBriefs".into(), Value::Bool(yes(Some(archived))));
            }
            limit_field(raw, "notesLimit", 200.0, &mut out)?;
            if let Some(content) = g(raw, "includeNoteContent") {
                out.insert("includeNoteContent".into(), Value::Bool(yes(Some(content))));
            }
            limit_field(raw, "filesLimit", 200.0, &mut out)?;
            vec![goal, Value::Object(out)]
        }
        "goalProgressAdd" => {
            let goal = Value::String(req_id(arg(args, 0), "goal")?);
            let wrapped = text(arg(args, 1)).map(|words| obj([("text", s(words))]));
            let raw = wrapped.as_ref().or_else(|| arg(args, 1));
            if !plain(raw) {
                return Err(refusal("Give a progress update."));
            }
            let words = text(g(raw, "text")).filter(|words| !js::trim(words).is_empty() && len(words) <= 4000 && !words.contains('\0'));
            let Some(words) = words else { return Err(refusal("Progress text must be 1 to 4,000 characters.")) };
            let mut out = Map::new();
            out.insert("text".into(), s(js::trim(words)));
            if let Some(tags) = g(raw, "tags") {
                let Some(tags) = tags.as_array().filter(|tags| tags.len() <= 20) else { return Err(refusal("Up to 20 tags are allowed.")) };
                let kept = tags.iter().filter_map(|tag| text(Some(tag)).filter(|tag| !js::trim(tag).is_empty() && len(tag) <= 60).map(|tag| s(js::trim(tag))));
                out.insert("tags".into(), Value::Array(kept.collect()));
            }
            if let Some(evidence) = g(raw, "evidence") {
                // `typeof null` is "object": the JavaScript then fails reading a field of null, with this V8 sentence.
                if evidence.is_null() {
                    return Err(refusal("Cannot read properties of null (reading 'chatId')"));
                }
                if evidence.is_object() {
                    let mut kept = Map::new();
                    for (key, limit) in [("chatId", 160), ("msgId", 160), ("quote", 500)] {
                        if let Some(value) = g(Some(evidence), key).filter(|value| value.as_str().is_some_and(|value| len(value) <= limit)) {
                            kept.insert(key.into(), value.clone());
                        }
                    }
                    out.insert("evidence".into(), Value::Object(kept));
                }
            }
            vec![goal, Value::Object(out)]
        }
        "goalDocSave" => {
            let goal = Value::String(req_id(arg(args, 0), "goal")?);
            if !text(arg(args, 1)).is_some_and(|doc| !doc.contains('\0') && doc.len() <= 16 * 1024) {
                return Err(refusal("GOAL.md must be up to 16 KiB."));
            }
            vec![goal, args[1].clone()]
        }
        "goalNoteSave" => {
            let goal = Value::String(req_id(arg(args, 0), "goal")?);
            let path = text(arg(args, 1))
                .filter(|path| !js::trim(path).is_empty() && len(path) <= 200 && !path.contains('\0') && !path.contains("..") && !path.starts_with('/'));
            let Some(path) = path else { return Err(refusal("Choose a valid note path.")) };
            if !text(arg(args, 2)).is_some_and(|note| !note.contains('\0') && note.len() <= 256 * 1024) {
                return Err(refusal("A goal note must be up to 256 KiB."));
            }
            vec![goal, s(js::trim(path)), args[2].clone()]
        }
        "goalLetterRead" => {
            let goal = Value::String(req_id(arg(args, 0), "goal")?);
            if !text(arg(args, 1)).is_some_and(|date| LETTER_DATE.is_match(date)) {
                return Err(refusal("Choose a letter date (YYYY-MM-DD)."));
            }
            let read = arg(args, 2).is_none_or(|read| read == &Value::Bool(true));
            vec![goal, args[1].clone(), Value::Bool(read)]
        }
        "goalLeads" => {
            let bot = id_value(opt_id(arg(args, 0), "bot")?).unwrap_or(Value::Null);
            vec![bot, Value::Bool(yes(arg(args, 1)))]
        }
        "goalLeadRespond" => {
            let bot = req_id(arg(args, 0), "bot")?;
            let lead = req_id(arg(args, 1), "lead")?;
            let decision = text(arg(args, 2)).filter(|decision| matches!(*decision, "convert" | "dismiss"));
            let Some(decision) = decision else { return Err(refusal("Choose convert or dismiss.")) };
            let opts = arg(args, 3).filter(|opts| plain(Some(opts)));
            let mut kept = Map::new();
            if let Some(title) = text(g(opts, "title")).filter(|title| !js::trim(title).is_empty() && len(title) <= 200) {
                kept.insert("title".into(), s(js::trim(title)));
            }
            if let Some(body) = g(opts, "body").filter(|body| body.as_str().is_some_and(|body| len(body) <= 4000)) {
                kept.insert("body".into(), body.clone());
            }
            if let Some(category) = text(g(opts, "category")).filter(|category| len(category) <= 80) {
                kept.insert("category".into(), s(js::trim(category)));
            }
            if let Some(parent) = text(g(opts, "parentGoalId")).filter(|parent| !js::trim(parent).is_empty()) {
                kept.insert("parentGoalId".into(), Value::String(req_id(Some(&s(parent)), "parent goal")?));
            }
            vec![Value::String(bot), Value::String(lead), s(decision), Value::Object(kept)]
        }
        _ => return Ok(None),
    }))
}
