//! Derive compact guidance only from the definitions this turn may already
//! inspect. Never expand the entire catalog or use an index entry as authority.
use bk_base::{Json, Value, json};
use sha2::{Digest, Sha256};

use crate::{scope::is_tool_verified_read_only, search::full_tool_definition};

// These are budgets for optional model context, never limits on tool answers.
const DEFINITION_BYTES: usize = 2304;

/// A producer can supply its own example. Refuse an invalid example or any
/// constraint this small checker doesn't understand. Full schemas stay available.
fn example_fits(schema: &Value, args: &Value) -> bool {
    let (Some(args), Some(properties)) = (args.as_object(), schema.at("properties").as_object()) else { return false };
    if schema.as_object().is_none_or(|s| {
        s.keys().any(|k| !matches!(k.as_str(), "type" | "properties" | "required" | "oneOf" | "additionalProperties" | "description" | "title" | "$schema"))
    }) {
        return false;
    }
    let has_all = |required: &Value| -> Option<bool> {
        let mut fits = true;
        for field in required.as_array()? {
            let key = field.as_str()?;
            properties.get(key)?;
            fits &= args.contains_key(key);
        }
        Some(fits)
    };
    if schema.get("required").is_some_and(|fields| has_all(fields) != Some(true)) {
        return false;
    }
    // A day and a pair of explicit dates are alternatives. Only support
    // required-key branches, and validate *every* branch before choosing.
    if let Some(one) = schema.get("oneOf") {
        let Some(branches) = one.as_array() else { return false };
        let mut matches = 0;
        for branch in branches {
            if branch.as_object().is_none_or(|fields| fields.len() != 1) {
                return false;
            }
            let Some(accepted) = has_all(branch.at("required")) else { return false };
            matches += usize::from(accepted);
        }
        if matches != 1 {
            return false;
        }
    }
    args.iter().all(|(key, value)| {
        let Some(field) = properties.get(key) else { return false };
        if field.as_object().is_none_or(|s| {
            s.keys().any(|k| {
                !matches!(k.as_str(), "type" | "enum" | "const" | "minimum" | "maximum" | "minLength" | "maxLength" | "description" | "title" | "default")
            })
        }) {
            return false;
        }
        if field.get("enum").is_some_and(|_| !field.list("enum").contains(value)) || field.get("const").is_some_and(|v| v != value) {
            return false;
        }
        match field.text("type") {
            Some("string") => value.as_str().is_some_and(|v| {
                let len = v.chars().count() as u64;
                len >= field.at("minLength").as_u64().unwrap_or(0) && len <= field.at("maxLength").as_u64().unwrap_or(u64::MAX)
            }),
            Some("boolean") => value.is_boolean(),
            Some(ty @ ("integer" | "number")) => value.as_f64().is_some_and(|v| {
                (ty != "integer" || v.fract() == 0.)
                    && v >= field.at("minimum").as_f64().unwrap_or(f64::NEG_INFINITY)
                    && v <= field.at("maximum").as_f64().unwrap_or(f64::INFINITY)
            }),
            _ => false,
        }
    })
}

fn compact(tool: &Value) -> Option<Value> {
    let full = full_tool_definition(tool);
    let schema = full.at("parameters");
    let name = tool.filled("name")?;
    if schema.text("type") != Some("object") || !schema.at("properties").is_object() {
        return None;
    }
    let output = tool.get("outputSchema").filter(|s| s.is_object());
    let hash = Sha256::digest(serde_json::to_vec(&(name, schema, output)).ok()?);
    let read = is_tool_verified_read_only(Some(name), Some(tool), None);
    let mut details = json!({"version":1,"schema":format!("{:016x}",u64::from_be_bytes(hash[..8].try_into().ok()?)),"parameters":schema,
        "effect":if read {"read"} else {"may change state"}});
    if let Some(result) = output {
        details["result"] = result.clone();
    }
    for key in ["units", "pagination", "completeness", "errors"] {
        if let Some(value) = tool.get(key) {
            details[key] = value.clone();
        }
    }
    if let Some(example) = full.list("input_examples").iter().find(|e| example_fits(schema, e)) {
        details["example"] = example.clone();
    } else if example_fits(schema, &json!({})) && read {
        details["example"] = json!({});
    }
    // Never truncate a definition into an invalid example. When expansion
    // would be expensive the ordinary tool_get path still works.
    if serde_json::to_vec(&details).ok()?.len() > DEFINITION_BYTES {
        details.as_object_mut()?.shift_remove("example")?;
        if serde_json::to_vec(&details).ok()?.len() > DEFINITION_BYTES {
            return None;
        }
    }
    Some(details)
}

pub(crate) fn enrich(results: &mut [Value], allowed: &[Value]) {
    for hit in results.iter_mut().take(2) {
        if let Some(tool) = allowed.iter().find(|tool| tool.at("name") == hit.at("name"))
            && let Some(details) = compact(tool)
        {
            hit["definition"] = details;
        }
    }
}

// Keep the prompt experiment narrow. A tied or ambiguous source gets no
// hint. In particular, a list of calendars does not list appointments.
fn confidence(name: &str, words: &[&str]) -> u8 {
    let has = |choices: &[&str]| words.iter().any(|w| choices.contains(w));
    if has(&["create", "add", "schedule", "move", "delete", "send", "book", "cancel", "invite", "remove", "rename", "change", "edit"])
        || has(&["don't", "don’t", "never", "no", "not", "without", "pas", "sans", "nicht", "kein", "ohne"])
        || has(&["write", "example", "mock", "sample", "hypothetical"])
    {
        return 0;
    }
    if words.contains(&name) {
        return 100;
    }
    let name = name.to_lowercase();
    let parts: Vec<_> = name.split(['_', '-', '.']).collect();
    let includes = |choices: &[&str]| parts.iter().any(|w| choices.contains(w));
    if includes(&["calendar", "calendars"])
        && includes(&["events", "appointments", "agenda"])
        && has(&["calendar", "calendars", "calendario", "calendrier", "kalender", "agenda"])
        && has(&["today", "tomorrow", "tonight", "week", "hoy", "mañana", "demain", "aujourd’hui", "heute", "morgen"])
    {
        return 90;
    }
    if includes(&["wiki"]) && includes(&["search"]) && has(&["wiki"]) && has(&["search", "find", "look"]) {
        return 90;
    }
    if includes(&["mail", "email"]) && includes(&["search"]) && has(&["mail", "email", "inbox"]) && has(&["search", "find"]) {
        return 90;
    }
    0
}

pub(crate) fn suggest<'a>(query: &str, catalog: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    if query.len() > 1024 {
        return None;
    }
    let normalized = query.to_lowercase();
    let words: Vec<_> = normalized.split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '’' | '\'')).filter(|s| !s.is_empty()).collect();
    let (mut best, mut second, mut pick) = (0u8, 0u8, None);
    for name in catalog {
        let score = confidence(name, &words);
        if score > best {
            (best, second, pick) = (score, best, Some(name));
        } else {
            second = second.max(score);
        }
    }
    if best >= 90 && best - second >= 10 { pick } else { None }
}

pub(crate) fn hint(tool: &Value) -> Option<Value> {
    let details = compact(tool)?;
    if details.at("effect") != "read" {
        return None;
    }
    Some(json!({"name":tool.at("name"),"definition":details}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn calendar() -> Value {
        json!({"name":"phone_calendar_events","family":"phone","readOnly":true,
        "parameters":{"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"},"view":{"type":"string","enum":["agenda","details"]}},"required":["from","to"]},
        "inputExamples":[{"view":"wrong","from":"a","to":"b"},{"from":"2026-06-01","to":"2026-06-02"}],
        "outputSchema":{"type":"object","properties":{"events":{"type":"array"}}},"units":"local dates"})
    }
    #[test]
    fn two_definitions_from_the_current_catalog_only() {
        let mut known = calendar();
        let mut hits = vec![json!({"name":"unavailable"}), json!({"name":"phone_calendar_events"}), json!({"name":"phone_calendar_events"})];
        enrich(&mut hits, &[known.clone()]);
        assert!(hits[0].get("definition").is_none() && hits[2].get("definition").is_none());
        let def = &hits[1]["definition"];
        assert_eq!(def["example"], known["inputExamples"][1]);
        assert_eq!(def["result"], known["outputSchema"]);
        assert_eq!(def["effect"], "read");
        assert_eq!(def["units"], "local dates");
        let old = def["schema"].clone();
        known["parameters"]["required"] = json!(["from", "to", "view"]);
        known.as_object_mut().unwrap().remove("outputSchema");
        let new = compact(&known).unwrap();
        assert_ne!(new["schema"], old);
        assert!(new.get("example").is_none() && new.get("result").is_none());
        known["parameters"]["description"] = "x".repeat(5000).into();
        assert!(compact(&known).is_none());
    }

    #[test]
    fn conditional_inputs_keep_one_valid_example_and_reject_ambiguous_or_unknown_constraints() {
        let mut tool = calendar();
        tool["parameters"]["required"] = json!([]);
        tool["parameters"]["properties"]["day"] = json!({"type":"string","enum":["today","tomorrow"]});
        tool["parameters"]["oneOf"] = json!([{"required":["day"]},{"required":["from","to"]}]);
        tool["inputExamples"] = json!([{}, {"day":"yesterday"}, {"day":"tomorrow","from":"a","to":"b"}, {"day":"tomorrow","view":"agenda"}]);
        assert_eq!(compact(&tool).unwrap()["example"], tool["inputExamples"][3]);
        assert_eq!(hint(&tool).unwrap()["definition"]["example"], tool["inputExamples"][3]);
        tool["parameters"]["oneOf"][1]["not"] = json!({"required":["day"]});
        assert!(compact(&tool).unwrap().get("example").is_none());
        tool["parameters"]["oneOf"][1] = json!({"required":"bad"});
        assert!(compact(&tool).unwrap().get("example").is_none());
        tool["parameters"]["oneOf"] = json!([]);
        assert!(compact(&tool).unwrap().get("example").is_none());
        tool["parameters"].as_object_mut().unwrap().shift_remove("oneOf");
        tool["parameters"]["required"] = json!("unknown");
        assert!(compact(&tool).unwrap().get("example").is_none());
    }

    #[test]
    fn a_large_optional_example_does_not_drop_a_small_authorized_definition() {
        let mut tool = calendar();
        tool["inputExamples"] = json!([{"from":"a".repeat(DEFINITION_BYTES),"to":"b"}]);
        let guide = compact(&tool).unwrap();
        assert!(guide.get("example").is_none());
        assert_eq!(guide["parameters"], tool["parameters"]);
        assert_eq!(guide["result"], tool["outputSchema"]);
    }
    #[test]
    fn only_unique_high_confidence_matches_are_hinted() {
        let names = ["phone_calendar_list", "phone_calendar_events", "calendar_create_event", "wiki_search", "mail_search"];
        for prompt in ["What is on my calendar tomorrow?", "Mi calendario mañana", "Mon calendrier demain", "Mein Kalender morgen"] {
            assert_eq!(suggest(prompt, names.into_iter()), Some("phone_calendar_events"));
        }
        for prompt in [
            "hi",
            "Don’t check my calendar tomorrow",
            "No mires mi calendario mañana",
            "Write a mock calendar for tomorrow",
            "Write a calendar app",
            "Add to my calendar tomorrow",
            "Explain time zones",
            "Read a file",
            "Search the wiki and find my email",
        ] {
            assert_eq!(suggest(prompt, names.into_iter()), None);
        }
        let mut many: Vec<_> = (0..5000).map(|i| format!("connector_{i}_events")).collect();
        many.extend(names.map(str::to_owned));
        assert_eq!(suggest("calendar tomorrow", many.iter().map(String::as_str)), Some("phone_calendar_events"));
        many.push("other__calendar_events".into());
        assert_eq!(suggest("calendar tomorrow", many.iter().map(String::as_str)), None);
        assert!(hint(&calendar()).is_some());
        assert!(hint(&json!({"name":"mail_send","family":"mac","parameters":{"type":"object","properties":{}}})).is_none());
    }
}
