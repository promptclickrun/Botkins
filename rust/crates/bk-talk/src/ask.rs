//! Rich questions: the question request every harness sends, the card's view of it, the check of an
//! answer and the words the bot gets back. Follows desktop/ask.mjs. The tool's definition is not
//! here, only its words ([`ASK_PERSON_DESCRIPTION`]) and its schema ([`ask_person_parameters`]).
//!
//! Every rich field is optional: a plain request (a question, its choices, whether a typed answer is
//! allowed) makes exactly the view it always made. Two or more `questions` make a stepper; the
//! answer is then `answers`, keyed by each question's id.

use std::collections::HashSet;

use bk_base::{Json, Map, Result, Value, js, json::json, refuse};
use url::Url;

use crate::{
    rx::pattern,
    util::{Fields, clean_str, is_plain, or},
};

const TITLE: usize = 2000;
const TEXT: usize = 4000;
const LABEL: usize = 200;
const DESCRIPTION: usize = 1000;
const CELL: usize = 300;
const OPTIONS: usize = 12;
const QUESTIONS: usize = 12;
const SECTIONS: usize = 12;
const ROWS: usize = 50;
const COLUMNS: usize = 8;
const LINKS: usize = 8;
const ANSWER: usize = 32000;

pattern!(
    SECRET,
    i,
    r"\b(password|passwd|passcode|passphrase|secret|token|api ?key|access ?key|private ?key|pin|otp|2fa|mfa|one ?time ?code|verification ?code)s?\b"
);

/// What `SECRET.test(value)` does: the value is read as the text `String(value)` gives.
pub(crate) fn secret_looking(value: &Value) -> bool {
    SECRET.is_match(&js::string(value))
}

/// Whether the card asks for something secret, so its answer is kept out of the chat.
pub fn private_question(view: &Value) -> bool {
    secret_looking(view.at("title")) || view.list("questions").iter().any(|question| secret_looking(question.at("prompt")))
}

fn clean_option(option: &Value) -> Option<Map> {
    match option {
        Value::String(_) => clean_str(option, LABEL).map(|label| Fields::new().put("label", label).end()),
        Value::Object(_) => {
            let label = clean_str(option.at("label"), LABEL)?;
            let description = clean_str(option.at("description"), DESCRIPTION);
            let badge = clean_str(option.at("badge"), 40);
            Some(
                Fields::new()
                    .put("label", label)
                    .maybe("description", description)
                    .maybe("recommended", option.yes("recommended").then_some(true))
                    .maybe("badge", badge)
                    .end(),
            )
        }
        _ => None,
    }
}

/// Options with a label each, no label twice, at most twelve. Plain strings are options too.
pub fn clean_options(list: &Value) -> Vec<Map> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for option in list.as_array().into_iter().flatten() {
        let Some(clean) = clean_option(option) else { continue };
        let label = clean.text("label").unwrap_or_default().to_owned();
        if !seen.insert(label) {
            continue;
        }
        out.push(clean);
        if out.len() == OPTIONS {
            break;
        }
    }
    out
}

fn clean_section(section: &Value) -> Option<Map> {
    if !is_plain(section) {
        return None;
    }
    let heading = clean_str(section.at("heading"), LABEL);
    let text = clean_str(section.at("text"), TEXT);
    let mut table = None;
    let given = section.at("table");
    if is_plain(given) && given.at("columns").is_array() {
        let columns: Vec<String> =
            given.list("columns").iter().take(COLUMNS).map(|column| js::head(&js::string(or(column, &Value::from(""))), LABEL).to_owned()).collect();
        let rows: Vec<Value> = if given.at("rows").is_array() {
            given
                .list("rows")
                .iter()
                .filter_map(Value::as_array)
                .take(ROWS)
                .map(|row| {
                    Value::from(
                        columns
                            .iter()
                            .enumerate()
                            .map(|(i, _)| row.get(i).filter(|cell| !cell.is_null()).map_or(String::new(), |cell| js::head(&js::string(cell), CELL).to_owned()))
                            .collect::<Vec<_>>(),
                    )
                })
                .collect()
        } else {
            Vec::new()
        };
        if !columns.is_empty() && !rows.is_empty() {
            table = Some(Fields::new().put("columns", columns).put("rows", rows).value());
        }
    }
    let heading = heading?;
    if text.is_none() && table.is_none() {
        return None;
    }
    Some(Fields::new().put("heading", heading).maybe("text", text).maybe("table", table).end())
}

fn clean_link(link: &Value) -> Option<Map> {
    if !is_plain(link) {
        return None;
    }
    let url = Url::parse(link.text("url")?).ok()?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    let host = || {
        let name = url.host_str().unwrap_or_default();
        match url.port() {
            Some(port) => format!("{name}:{port}"),
            None => name.to_owned(),
        }
    };
    let label = clean_str(link.at("label"), LABEL).unwrap_or_else(host);
    Some(Fields::new().put("label", label).put("url", url.as_str()).end())
}

fn cleaned(value: &Value, clean: fn(&Value) -> Option<Map>, max: usize) -> Vec<Map> {
    value.as_array().into_iter().flatten().filter_map(clean).take(max).collect()
}

fn clean_questions(value: &Value) -> Vec<Map> {
    let mut ids = HashSet::new();
    let mut out = Vec::new();
    for question in value.as_array().into_iter().flatten() {
        if !is_plain(question) {
            continue;
        }
        let Some(prompt) = clean_str(or(question.at("prompt"), question.at("question")), TITLE) else { continue };
        let own = clean_str(question.at("id"), LABEL).unwrap_or_else(|| prompt.clone());
        let mut id = own.clone();
        let mut n = 2;
        while ids.contains(&id) {
            id = format!("{own} ({n})");
            n += 1;
        }
        ids.insert(id.clone());
        let options = clean_options(or(question.at("options"), question.at("choices")));
        let header = clean_str(question.at("header"), 60);
        let description = clean_str(question.at("description"), DESCRIPTION);
        let fields = Fields::new()
            .put("id", id)
            .put("prompt", prompt)
            .maybe("header", header)
            .maybe("description", description)
            .put("options", options.iter().cloned().map(Value::Object).collect::<Vec<_>>())
            .put("allowCustom", !question.no("allowCustom") || options.is_empty())
            .maybe("skippable", question.yes("skippable").then_some(true))
            .maybe("multiSelect", (question.yes("multiSelect") && options.len() > 1).then_some(true));
        out.push(fields.end());
        if out.len() == QUESTIONS {
            break;
        }
    }
    out
}

/// The rich fields a view may carry, cleaned (also used for a question restored from the workspace file).
fn rich_fields(source: &Value) -> Map {
    let summary = clean_str(source.at("summary"), TEXT);
    let context = cleaned(source.at("context"), clean_section, SECTIONS);
    let links = cleaned(source.at("links"), clean_link, LINKS);
    let default_if_skipped = clean_str(source.at("defaultIfSkipped"), DESCRIPTION);
    let topic = clean_str(or(source.at("topic"), source.at("header")), 60);
    let objects = |list: Vec<Map>| Value::Array(list.into_iter().map(Value::Object).collect());
    Fields::new()
        .maybe("topic", topic)
        .maybe("summary", summary)
        .maybe("context", (!context.is_empty()).then(|| objects(context)))
        .maybe("links", (!links.is_empty()).then(|| objects(links)))
        .maybe("defaultIfSkipped", default_if_skipped)
        .end()
}

fn objects(list: &[Map]) -> Value {
    Value::Array(list.iter().cloned().map(Value::Object).collect())
}

/// The card's view of a question request. A plain request gives `{ kind, title, choices, freeform }`
/// and nothing else.
pub fn question_view(request: &Value) -> Value {
    let questions = clean_questions(request.at("questions"));
    let rich = rich_fields(request);
    if questions.len() > 1 {
        let title = clean_str(request.at("question"), TITLE).unwrap_or_else(|| {
            let joined = questions.iter().map(|q| js::string(or(q.at("header"), q.at("prompt")))).collect::<Vec<_>>().join(" · ");
            js::head(&joined, TITLE).to_owned()
        });
        // An older phone sees a question with a typed answer; what it sends is read as one answer to all of them.
        let mut view = Fields::new()
            .put("kind", "question")
            .put("title", title)
            .put("choices", Vec::<Value>::new())
            .put("freeform", true)
            .put("questions", objects(&questions))
            .end();
        view.extend(rich);
        return Value::Object(view);
    }
    let one = questions.first();
    let options = one.map_or_else(
        || clean_options(or(request.at("options"), request.at("choices"))),
        |one| one.list("options").iter().filter_map(Value::as_object).cloned().collect(),
    );
    let freeform = one.map_or_else(|| !request.no("allowFreeform") || options.is_empty(), |one| one.at("allowCustom") == &Value::Bool(true));
    let multi = one.map_or_else(|| request.yes("multiSelect"), |one| one.yes("multiSelect")) && options.len() > 1;
    let title = match one {
        Some(one) => one.text("prompt").unwrap_or_default().to_owned(),
        None => match request.at("question") {
            Value::String(text) => text.clone(),
            other => js::string(or(other, &Value::from(""))),
        },
    };
    let detailed = options.iter().any(|option| option.has("description") || option.has("recommended") || option.has("badge"));
    let mut view = Fields::new()
        .put("kind", "question")
        .put("title", title)
        .put("choices", options.iter().map(|option| option.at("label").clone()).collect::<Vec<_>>())
        .put("freeform", freeform || options.is_empty())
        .maybe("options", detailed.then(|| objects(&options)))
        .maybe("multiSelect", multi.then_some(true))
        .end();
    view.extend(rich);
    if let Some(header) = one.and_then(|one| one.filled("header")).filter(|_| !view.truthy("topic")) {
        view.insert("topic".into(), header.into());
    }
    if let Some(description) = one.and_then(|one| one.filled("description")).filter(|_| !view.truthy("summary")) {
        view.insert("summary".into(), description.into());
    }
    Value::Object(view)
}

/// A detached question read back from the workspace file: its plain fields as they were, its rich
/// ones cleaned again.
pub fn restored_question(view: &Value) -> Value {
    const TAKEN: [&str; 8] = ["summary", "context", "links", "defaultIfSkipped", "topic", "options", "questions", "multiSelect"];
    let mut out: Map = view
        .as_object()
        .map(|map| map.iter().filter(|(key, _)| !TAKEN.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect())
        .unwrap_or_default();
    let options = clean_options(view.at("options"));
    let questions = clean_questions(view.at("questions"));
    if !options.is_empty() {
        out.insert("options".into(), objects(&options));
    }
    if questions.len() > 1 {
        out.insert("questions".into(), objects(&questions));
    }
    if view.yes("multiSelect") {
        out.insert("multiSelect".into(), true.into());
    }
    let mut source = Map::new();
    for key in ["summary", "context", "links", "defaultIfSkipped", "topic"] {
        if view.has(key) {
            source.insert(key.into(), view.at(key).clone());
        }
    }
    out.extend(rich_fields(&Value::Object(source)));
    Value::Object(out)
}

/// Whether a picked answer is one of the options, or several joined by ", " when more than one may be picked.
fn fits_options(labels: &[&str], multi: bool, value: &str) -> bool {
    labels.contains(&value) || (multi && value.split(", ").all(|part| labels.contains(&part)))
}

const CHOOSE: &str = "Choose an answer or enter a response.";

/// Checks an answer to a question card and returns it as the bot should get it. Refuses with a
/// sentence for the person.
pub fn check_question_answer(view: &Value, answer: &Value) -> Result<Value> {
    if answer.text("action") == Some("cancel") {
        return Ok(answer.clone());
    }
    if answer.text("action") != Some("answer") {
        refuse!("{CHOOSE}");
    }
    if !view.list("questions").is_empty() && answer.has("answers") {
        let Some(given) = answer.at("answers").as_object().filter(|_| is_plain(answer.at("answers"))) else { refuse!("{CHOOSE}") };
        let known: HashSet<&str> = view.list("questions").iter().filter_map(|q| q.text("id")).collect();
        if given.keys().any(|key| !known.contains(key.as_str())) {
            refuse!("That answer is for a question this card doesn't ask.");
        }
        let mut answers = Map::new();
        for q in view.list("questions") {
            let id = q.text("id").unwrap_or_default();
            let value = given.at(id);
            if value.is_null() || value.as_str().is_some_and(|text| js::trim(text).is_empty()) {
                if !q.yes("skippable") {
                    refuse!("Answer \"{}\" before you send.", js::string(or(q.at("header"), q.at("prompt"))));
                }
                continue;
            }
            let Some(text) = value.as_str().filter(|text| js::len(text) <= ANSWER) else { refuse!("{CHOOSE}") };
            if !q.truthy("allowCustom") {
                let labels: Vec<&str> = q.list("options").iter().filter_map(|option| option.text("label")).collect();
                if !fits_options(&labels, q.truthy("multiSelect"), text) {
                    refuse!("{CHOOSE}");
                }
            }
            answers.insert(id.to_owned(), value.clone());
        }
        let text = answers_text(view, &Value::Object(answers.clone()));
        return Ok(Fields::new().put("action", "answer").put("answers", Value::Object(answers)).put("value", text).value());
    }
    let Some(value) = answer.text("value").filter(|value| !js::trim(value).is_empty() && js::len(value) <= ANSWER) else { refuse!("{CHOOSE}") };
    if !view.truthy("freeform") {
        let labels: Vec<&str> = view.texts("choices");
        if !fits_options(&labels, view.truthy("multiSelect"), value) {
            refuse!("{CHOOSE}");
        }
    }
    Ok(answer.clone())
}

/// What the bot reads for a card of several questions: each question and its answer, or that it was skipped.
pub fn answers_text(view: &Value, answers: &Value) -> String {
    let skipped = if view.truthy("defaultIfSkipped") {
        format!("(skipped: use your default, {})", js::string(view.at("defaultIfSkipped")))
    } else {
        "(skipped)".to_owned()
    };
    view.list("questions")
        .iter()
        .map(|q| {
            let id = js::string(q.at("id"));
            let answer = if answers.has(&id) { js::string(answers.at(&id)) } else { skipped.clone() };
            format!("Q: {}\nA: {answer}", js::string(q.at("prompt")))
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The receipt of a card of several questions: each answer quoted under its short name. A
/// secret-looking one isn't.
pub fn answers_receipt(view: &Value, answers: &Value) -> String {
    view.list("questions")
        .iter()
        .map(|q| {
            // A question without a header or a prompt is `undefined` in the JavaScript's text.
            let name = match or(q.at("header"), q.at("prompt")) {
                Value::Null => "undefined".to_owned(),
                named => js::string(named),
            };
            let id = js::string(q.at("id"));
            if !answers.has(&id) {
                return format!("{name}: Skipped");
            }
            let said = if secret_looking(q.at("prompt")) { "Answered".to_owned() } else { js::string(answers.at(&id)) };
            format!("{name}: {said}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn option_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "label": { "type": "string", "description": "The choice, short. This exact text is the answer when it is picked." },
            "description": { "type": "string", "description": "One line on what this choice means or costs." },
            "recommended": { "type": "boolean", "description": "True on the one choice you recommend." }
        },
        "required": ["label"],
        "additionalProperties": false
    })
}

fn section_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "heading": { "type": "string" },
            "text": { "type": "string", "description": "Plain text." },
            "table": {
                "type": "object",
                "properties": {
                    "columns": { "type": "array", "items": { "type": "string" } },
                    "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } }
                },
                "required": ["columns", "rows"],
                "additionalProperties": false
            }
        },
        "required": ["heading"],
        "additionalProperties": false
    })
}

/// What the `ask_person` tool tells the model about itself.
pub const ASK_PERSON_DESCRIPTION: &str = "Ask the person a question or let them choose an option on a chat card. Wait for their answer. Give a one-paragraph `summary`, optional folded `context` sections (text or a small table) and `links`. Describe each option and mark your recommendation. Typed answers are allowed unless allowCustom is false. For 2 to 12 related decisions, pass `questions` to get all answers at once, keyed by question. Late answers arrive as new messages.";

/// The JSON schema of the `ask_person` tool's arguments.
pub fn ask_person_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "question": { "type": "string", "description": "The question, one sentence. With `questions`, a short title for the whole card." },
            "topic": { "type": "string", "description": "Two to four words on what it is about, shown under the title." },
            "summary": { "type": "string", "description": "One short paragraph: what you found and why you are asking." },
            "options": { "type": "array", "items": option_schema(), "maxItems": OPTIONS },
            "allowCustom": { "type": "boolean", "description": "Whether the person may type their own answer. Default true." },
            "multiSelect": { "type": "boolean", "description": "Whether more than one option may be picked; the answer joins them with \", \"." },
            "context": { "type": "array", "items": section_schema(), "maxItems": SECTIONS, "description": "Background, folded under Show context." },
            "links": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": { "label": { "type": "string" }, "url": { "type": "string" } },
                    "required": ["url"],
                    "additionalProperties": false
                },
                "maxItems": LINKS
            },
            "questions": {
                "type": "array",
                "minItems": 2,
                "maxItems": QUESTIONS,
                "description": "Several questions on one card, asked in order.",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "A short key for this answer. Default: the prompt." },
                        "prompt": { "type": "string" },
                        "header": { "type": "string", "description": "One or two words naming it, for the stepper and the receipt." },
                        "description": { "type": "string" },
                        "options": { "type": "array", "items": option_schema(), "maxItems": OPTIONS },
                        "allowCustom": { "type": "boolean" },
                        "skippable": { "type": "boolean", "description": "Whether the person may skip it." },
                        "multiSelect": { "type": "boolean" }
                    },
                    "required": ["prompt"],
                    "additionalProperties": false
                }
            },
            "defaultIfSkipped": { "type": "string", "description": "What you will do for a skipped question, shown on the card." }
        },
        "additionalProperties": false
    })
}
