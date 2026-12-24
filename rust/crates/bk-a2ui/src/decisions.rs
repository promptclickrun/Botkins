//! Which cards are waiting for a person: where an unbound control keeps its answer, what an action has
//! already sent, and the decisions a surface still asks for. Follows `a2ui.mjs` from `a2uiAnswerField`
//! to `pendingA2uiDecisions`.

use std::collections::HashSet;
use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::{Value, json};

use crate::consts::{FORBIDDEN_KEYS, is_card_deck_step_resolved};
use crate::data::get_data_at_pointer;
use crate::dynamic::{Ctx, resolve_dynamic_number, resolve_dynamic_string, resolve_dynamic_value};
use crate::labels::{ActionInfo, interpolate_a2ui_template, is_destructive_a2ui_action};
use crate::summary::{has_unsupported_a2ui_component, summarize_a2ui_surface};
use crate::util::{Prop, entries, js_regex, object};

/// Where an answer is kept, and what it is now.
#[derive(Clone, Debug, PartialEq)]
pub struct AnswerField {
    pub path: String,
    pub value: Option<Value>,
}

fn strip_trailing_slash(text: &str) -> &str {
    text.strip_suffix('/').unwrap_or(text)
}

/// The JSON Pointer a control keeps its answer at: the one it is bound to, or one made from its id and
/// the list item it is in. A List can draw the same component in many scopes.
///
/// A key made of a long id and scope is cut in 120-unit pieces so every property fits the model's
/// 128-character limit. Pieces are cut at 120 UTF-16 units like the JavaScript. Where that would split a
/// character outside the Basic Multilingual Plane in two, which a Rust string cannot hold, the whole
/// character goes to the next piece instead.
pub fn a2ui_answer_field(comp: &Value, field: &str, data: &Value, ctx: &Ctx) -> AnswerField {
    let initial: Option<&Value> =
        if field == "selected" { comp.prop("selected").filter(|value| !value.is_null()).or_else(|| comp.prop("selectedId")) } else { comp.prop(field) };
    let binding = if field == "answers" { comp.prop("answersPath") } else { initial.and_then(|initial| initial.prop("@path")) };
    let scope = ctx.scope();
    if let Some(Value::String(binding)) = binding {
        let path = if binding.starts_with('/') { binding.clone() } else { format!("{}/{binding}", strip_trailing_slash(scope)) };
        let value = get_data_at_pointer(data, &Value::String(path.clone()), "").cloned();
        return AnswerField { path, value };
    }
    let id = comp.prop("id").cloned().unwrap_or(Value::Null);
    let whole = js::stringify(&Value::Array(vec![id, Value::String(scope.to_owned())]));
    let key = unit_chunks(&whole, 120).iter().map(|part| format!("k{}", part.replace('~', "~0").replace('/', "~1"))).collect::<Vec<_>>().join("/");
    let path = format!("/_botkinsAnswers/{key}/{field}");
    let value = get_data_at_pointer(data, &Value::String(path.clone()), "").filter(|value| !value.is_null()).cloned().or_else(|| initial.cloned());
    AnswerField { path, value }
}

/// `text` in pieces of at most `limit` UTF-16 units, never splitting a character.
fn unit_chunks(text: &str, limit: usize) -> Vec<String> {
    let mut pieces = Vec::new();
    let mut piece = String::new();
    let mut units = 0;
    for ch in text.chars() {
        if units + ch.len_utf16() > limit {
            pieces.push(std::mem::take(&mut piece));
            units = 0;
        }
        piece.push(ch);
        units += ch.len_utf16();
    }
    if !piece.is_empty() {
        pieces.push(piece);
    }
    pieces
}

/// What an action has already sent from this control, if anything: its receipt.
///
/// An action whose event name is not text is treated as having none, where the JavaScript would fail.
pub fn a2ui_action_receipt<'a>(surface: &'a Value, source: &str, action: Option<&Value>, ctx: &Ctx) -> Option<&'a Value> {
    let name = action
        .and_then(|action| action.prop("event"))
        .and_then(|event| event.prop("name"))
        .and_then(Value::as_str)
        .map(js::trim)
        .filter(|name| !name.is_empty())?;
    let acted = surface.prop("acted").and_then(Value::as_object)?;
    let surface_id = surface.prop("surfaceId").map(js::string).unwrap_or_else(|| "undefined".into());
    let prefix = format!("{surface_id}:{source}:{name}");
    let at = ctx.item_index.map_or_else(|| "0".to_owned(), js::number);
    let key = js::head(&format!("{prefix}:{at}"), 128).to_owned();
    acted.get(&key).filter(|found| !found.is_null()).or_else(|| if ctx.item_index.is_none() { acted.get(&prefix) } else { None })
}

fn trimmed_lower(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).map(|text| js::trim(text).to_lowercase()).unwrap_or_default()
}

/// What a decision-bearing component (an approval or an action row) says it is: pending, or how it
/// was settled.
pub fn resolve_decision_status(surface: &Value, comp: &Value, data: &Value, ctx: &Ctx) -> Value {
    let said = resolve_dynamic_string(comp.prop("status"), data, ctx);
    let status = if said.is_empty() { "pending".to_owned() } else { said };
    let bound = comp.prop("status").and_then(|status| status.prop("@path")).is_some_and(truthy_value);
    let component = comp.prop("component").and_then(Value::as_str);
    if status == "pending" && component == Some("ActionRow") && !bound {
        // A choice such as Keep has no event receipt. Read its scoped data-only answer.
        if let Some(saved) = a2ui_answer_field(comp, "status", data, ctx).value
            && matches!(saved.as_str(), Some("confirmed" | "dismissed"))
        {
            return saved;
        }
    }
    if status != "pending" || surface.prop("acted").is_none_or(|acted| !truthy_value(acted)) {
        return Value::String(status);
    }
    let id = comp.prop("id").map(js::string).unwrap_or_else(|| "undefined".into());
    if component == Some("ApprovalCard") {
        if a2ui_action_receipt(surface, &format!("{id}:approve"), comp.prop("approveAction"), ctx).is_some_and(truthy_value) {
            return Value::String("approved".into());
        }
        if a2ui_action_receipt(surface, &format!("{id}:reject"), comp.prop("rejectAction"), ctx).is_some_and(truthy_value) {
            return Value::String("rejected".into());
        }
    } else if let Some(Value::Array(actions)) = comp.prop("actions")
        && !bound
    {
        for (at, action) in actions.iter().enumerate() {
            if !truthy_value(action) {
                continue;
            }
            let key = match action.prop("id") {
                Some(found) if !found.is_null() => js::string(found),
                _ => at.to_string(),
            };
            if a2ui_action_receipt(surface, &format!("{id}:{key}"), action.prop("action"), ctx).is_some_and(truthy_value) {
                if let Some(next) = action.prop("nextStatus").filter(|next| !next.is_null()) {
                    return next.clone();
                }
                let dismiss = action.prop("action").and_then(|action| action.prop("event")).and_then(|event| event.prop("name")).and_then(Value::as_str)
                    == Some("dismiss");
                return Value::String(if dismiss { "dismissed" } else { "confirmed" }.into());
            }
        }
    }
    Value::String(status)
}

fn truthy_value(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Where a question card is: its step, answers and status, and whether it was sent or dismissed.
#[derive(Clone, Debug, PartialEq)]
pub struct QuestionCardState {
    pub step_path: String,
    pub answers_path: String,
    pub status_path: String,
    pub active_index: f64,
    pub answers: Value,
    pub has_answers: bool,
    pub status: String,
}

impl QuestionCardState {
    pub fn to_value(&self) -> Value {
        json!({
            "stepPath": self.step_path,
            "answersPath": self.answers_path,
            "statusPath": self.status_path,
            "activeIndex": bk_base::json::number(self.active_index),
            "answers": self.answers,
            "hasAnswers": self.has_answers,
            "status": self.status,
        })
    }
}

/// The state of a QuestionCard: submitted or dismissed from the receipts, else what its data says.
pub fn resolve_question_card_state(surface: &Value, comp: &Value, data: &Value, ctx: &Ctx) -> QuestionCardState {
    let step = a2ui_answer_field(comp, "activeIndex", data, ctx);
    let draft = a2ui_answer_field(comp, "answers", data, ctx);
    let status = a2ui_answer_field(comp, "status", data, ctx);
    let default_submit = json!({ "event": { "name": "question_card.submit" } });
    let submit = comp.prop("submitAction").filter(|action| !action.is_null()).unwrap_or(&default_submit);
    let id = comp.prop("id").map(js::string).unwrap_or_else(|| "undefined".into());
    let sent = a2ui_action_receipt(surface, &id, Some(submit), ctx).or_else(|| a2ui_action_receipt(surface, &format!("{id}:submit"), Some(submit), ctx));
    let dismissed = a2ui_action_receipt(surface, &id, comp.prop("dismissAction"), ctx);
    let raw: Option<&Value> = sent.and_then(|sent| sent.prop("answers")).filter(|answers| !answers.is_null()).or(draft.value.as_ref());
    let mut answers: Vec<(String, Value)> = Vec::new();
    if let Some(Value::Object(fields)) = raw {
        for (key, answer) in entries(fields) {
            if !answer.is_object() || FORBIDDEN_KEYS.contains(&key.as_str()) {
                continue;
            }
            if let Some(option) = answer.prop("optionId").and_then(Value::as_str).map(js::trim).filter(|option| !option.is_empty()) {
                answers.push((key.clone(), json!({ "optionId": option })));
            } else if let Some(custom) = answer.prop("customText").and_then(Value::as_str).filter(|custom| !custom.is_empty()) {
                answers.push((key.clone(), json!({ "customText": custom })));
            }
        }
    }
    let lowered = js::trim(&resolve_dynamic_string(status.value.as_ref(), data, ctx)).to_lowercase();
    let state = if sent.is_some_and(truthy_value) {
        "submitted".to_owned()
    } else if dismissed.is_some_and(truthy_value) {
        "dismissed".to_owned()
    } else if lowered.is_empty() {
        "pending".to_owned()
    } else {
        lowered
    };
    QuestionCardState {
        step_path: step.path,
        answers_path: draft.path.clone(),
        status_path: status.path,
        active_index: resolve_dynamic_number(step.value.as_ref(), data, ctx).trunc(),
        answers: object(answers),
        has_answers: raw.is_some_and(Value::is_object),
        status: state,
    }
}

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| js_regex($source));
    };
}

pattern!(APPROVAL_EVENT, r"^(?:approve|reject|deny)(?:$|[._:-])");
pattern!(ANSWER_EVENT, r"^(?:submit|answer|accept|decline|choose|select|respond|yes|no)(?:$|[._:-])");
pattern!(UTILITY_EVENT, r"^(?:open|view|copy|refresh|track|show|preview|navigate|mark[._-]read)(?:$|[._:-])");
pattern!(ACKNOWLEDGEMENT, r"^(?:ok(?:ay)?|got it|understood|noted|thanks|thank you|ack|acknowledged?|dismiss|close|sounds good|👍)[.!\s]*$");
pattern!(ACK_NAME, r"^(?:ack|acknowledged?|dismiss|got_it)[._:-]");
pattern!(CONFIRM_NAME, r"^(?:confirm|dispatch)$");
pattern!(SAVE_NAME, r"^(?:save|send|apply)$");

/// The patterns are written for lower case; JavaScript's `i` flag folds only ASCII letters here.
fn like(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(&text.to_ascii_lowercase())
}

fn acknowledgement(text: &str) -> bool {
    like(&ACKNOWLEDGEMENT, js::trim(text))
}

fn workflow_action(surface: &Value) -> bool {
    matches!(surface.prop("workflow").and_then(|workflow| workflow.prop("onAction")).and_then(Value::as_str), Some("resume" | "trigger"))
}

/// A legacy FYI encoded as a one-option quiz should not acquire a Send button. Only a pure
/// acknowledgment collapses, never a workflow, custom answer or consent.
pub fn is_a2ui_acknowledgement(surface: &Value, card: &Value, data: &Value, ctx: &Ctx) -> bool {
    let submit = trimmed_lower(card.prop("submitAction").and_then(|action| action.prop("event")).and_then(|event| event.prop("name")));
    let prompt =
        surface.prop("dispatch").and_then(|dispatch| dispatch.prop("prompt")).and_then(Value::as_str).is_some_and(|prompt| !js::trim(prompt).is_empty());
    let submit_info = ActionInfo { action: card.prop("submitAction").cloned().unwrap_or(Value::Null), ..ActionInfo::default() };
    if workflow_action(surface)
        || prompt
        || card.prop("confirm").is_some_and(truthy_value)
        || like(&APPROVAL_EVENT, &submit)
        || submit == "dispatch"
        || is_destructive_a2ui_action(&submit_info)
    {
        return false;
    }
    let Some(Value::Array(questions)) = resolve_dynamic_value(card.prop("questions"), data, ctx) else { return false };
    !questions.is_empty()
        && questions.iter().all(|question| {
            question.prop("allowCustom") != Some(&Value::Bool(true))
                && matches!(question.prop("options"), Some(Value::Array(options)) if !options.is_empty()
                    && options.iter().all(|option| acknowledgement(&resolve_dynamic_string(option.prop("label"), data, ctx))))
        })
}

fn step_resolved(step: &Value, completed: Option<&Value>, model: &Value, ctx: &Ctx) -> bool {
    let status = js::trim(&resolve_dynamic_string(step.prop("status"), model, ctx)).to_owned();
    // A bound status can reopen a step. A static "pending" yields to the saved completion.
    if !status.is_empty() && step.prop("status").and_then(|status| status.prop("@path")).is_some_and(Value::is_string) {
        return is_card_deck_step_resolved(&Value::String(status));
    }
    if is_card_deck_step_resolved(&Value::String(status)) {
        return true;
    }
    let id = step.prop("id");
    match completed {
        Some(Value::Array(done)) => id.is_some_and(|id| done.contains(id)),
        Some(Value::Object(done)) => {
            id.and_then(Value::as_str).and_then(|id| done.get(id)).is_some_and(|saved| saved == &Value::Bool(true) || is_card_deck_step_resolved(saved))
        }
        _ => false,
    }
}

/// A decision a surface is waiting on.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    /// "approval", "question", "form" or "action".
    pub kind: &'static str,
    pub id: Value,
    pub scope_path: String,
    pub shared: bool,
    pub dispatch: bool,
}

impl Decision {
    pub fn to_value(&self) -> Value {
        json!({ "kind": self.kind, "id": self.id, "scopePath": self.scope_path, "shared": self.shared, "dispatch": self.dispatch })
    }
}

struct Scope {
    ctx: Ctx,
    seen: HashSet<String>,
    buttons: Vec<Value>,
    form: bool,
    preference: bool,
}

/// How a component id is held as a key; ids that are not text keep their type.
pub(crate) fn id_key(id: &Value) -> String {
    match id {
        Value::String(text) => format!("s:{text}"),
        other => format!("j:{}", js::stringify(other)),
    }
}

struct Walk<'a> {
    surface: &'a Value,
    data: &'a Value,
    components: Vec<(String, &'a Value)>,
    checkout: bool,
    fallback: Option<Vec<Value>>,
    decisions: Vec<Decision>,
    scopes: Vec<(String, Scope)>,
}

type Choice = (String, Option<Value>);

impl<'a> Walk<'a> {
    fn component(&self, id: Option<&Value>) -> Option<&'a Value> {
        let key = id_key(id?);
        self.components.iter().rev().find(|(held, _)| *held == key).map(|(_, comp)| *comp)
    }

    fn pending(&mut self, ctx: &Ctx, kind: &'static str, id: Value, choices: Vec<Choice>) {
        let (mut actionable, mut shared, mut dispatch) = (false, false, false);
        for (source, action) in &choices {
            let name = trimmed_lower(action.as_ref().and_then(|action| action.prop("event")).and_then(|event| event.prop("name")));
            if name.is_empty() || name == "noop" || name == "dismiss" || (!self.checkout && name.starts_with("payment_")) {
                continue;
            }
            let has_prompt = self.surface.prop("dispatch").and_then(|dispatch| dispatch.prop("prompt")).is_some_and(truthy_value)
                || action
                    .as_ref()
                    .and_then(|action| action.prop("event"))
                    .and_then(|event| event.prop("context"))
                    .and_then(|context| context.prop("prompt"))
                    .is_some_and(truthy_value);
            if name == "dispatch" && !has_prompt {
                continue;
            }
            if a2ui_action_receipt(self.surface, source, action.as_ref(), ctx).is_some_and(truthy_value) {
                return;
            }
            if let Some(fallback) = &self.fallback {
                // The JavaScript compares the action by identity; two equal descriptors count as one here.
                let exposed = fallback.iter().any(|shown| {
                    shown.prop("componentId").and_then(Value::as_str) == Some(source.as_str())
                        && shown.prop("scopePath").and_then(Value::as_str) == Some(ctx.scope())
                        && shown.prop("action") == action.as_ref()
                });
                if !exposed {
                    continue;
                }
            }
            if name == "dispatch" {
                dispatch = true;
            } else if self.surface.prop("allowMembers") == Some(&Value::Bool(true)) && !self.checkout {
                shared = true;
            }
            actionable = true;
        }
        if actionable {
            self.decisions.push(Decision { kind, id, scope_path: ctx.scope().to_owned(), shared, dispatch });
        }
    }

    fn scope(&mut self, ctx: &Ctx) -> usize {
        let key = ctx.scope().to_owned();
        match self.scopes.iter().position(|(held, _)| *held == key) {
            Some(at) => at,
            None => {
                self.scopes.push((key, Scope { ctx: ctx.clone(), seen: HashSet::new(), buttons: Vec::new(), form: false, preference: false }));
                self.scopes.len() - 1
            }
        }
    }

    /// Whether a control is an optional shortcut rather than a request.
    fn optional(&self, control: &Value, ctx: &Ctx) -> bool {
        let label = |value: Option<&Value>| js::trim(&resolve_dynamic_string(value, self.data, ctx)).to_owned();
        let name = trimmed_lower(control.prop("action").and_then(|action| action.prop("event")).and_then(|event| event.prop("name")));
        if name.is_empty() || matches!(name.as_str(), "noop" | "dismiss" | "open_frame" | "goal_letter_mark_read") {
            return true;
        }
        if workflow_action(self.surface)
            || name == "dispatch"
            || like(&APPROVAL_EVENT, &name)
            || like(&ANSWER_EVENT, &name)
            || is_destructive_a2ui_action(&ActionInfo::of(control))
        {
            return false;
        }
        let text = match control.prop("labelTemplate") {
            Some(template) => js::trim(&interpolate_a2ui_template(Some(&Value::String(label(Some(template)))), self.data, ctx)).to_owned(),
            None => {
                let own = control.prop("label").filter(|own| !own.is_null());
                let fallback = self.component(control.prop("child")).and_then(|child| child.prop("text"));
                label(own.or(fallback))
            }
        };
        like(&UTILITY_EVENT, &name) || acknowledgement(&text) || acknowledgement(&name) || ACK_NAME.is_match(&name)
    }

    fn visit(&mut self, id: Option<&Value>, ctx: &Ctx, depth: usize) {
        let Some(comp) = self.component(id) else { return };
        if depth > 24 {
            return;
        }
        let at = self.scope(ctx);
        let key = id.map(id_key).unwrap_or_default();
        if !self.scopes[at].1.seen.insert(key) {
            return;
        }
        let id_value = id.cloned().unwrap_or(Value::Null);
        let id_text = id.map(js::string).unwrap_or_default();
        let kind = comp.prop("component").and_then(Value::as_str).unwrap_or("");
        let data = self.data;

        if kind == "CardDeck"
            && let Some(Value::Array(steps)) = comp.prop("steps").filter(|steps| steps.as_array().is_some_and(|steps| !steps.is_empty()))
        {
            let completed = comp.prop("completedPath").and_then(|path| get_data_at_pointer(data, path, ctx.scope()));
            let open: Vec<&Value> = steps.iter().filter(|step| !step_resolved(step, completed, data, ctx)).collect();
            for step in &open {
                self.visit(step.prop("child"), ctx, depth + 1);
            }
            let finish = json!({ "action": comp.prop("completeAction").cloned().unwrap_or(Value::Null), "label": comp.prop("completeActionLabel").cloned().unwrap_or(Value::Null), "confirm": comp.prop("confirm").cloned().unwrap_or(Value::Null) });
            if open.is_empty() && !self.optional(&finish, ctx) {
                self.pending(ctx, "form", id_value, vec![(format!("{id_text}:complete"), comp.prop("completeAction").cloned())]);
            }
            return;
        }
        // A modal or sheet trigger is local navigation, not a request to open a second sheet.
        if kind == "Modal" || (kind == "OptionList" && comp.prop("presentation").and_then(Value::as_str) == Some("sheet")) {
            return;
        }
        if (kind == "ApprovalCard" || kind == "ActionRow") && resolve_decision_status(self.surface, comp, data, ctx).as_str() != Some("pending") {
            return;
        }
        self.visit(comp.prop("child"), ctx, depth + 1);
        if let Some(Value::Array(tabs)) = comp.prop("tabs") {
            for tab in tabs {
                self.visit(tab.prop("child"), ctx, depth + 1);
            }
        }
        match comp.prop("children") {
            Some(Value::Array(children)) => {
                for child in children {
                    self.visit(Some(child), ctx, depth + 1);
                }
            }
            Some(template @ Value::Object(_)) if template.prop("componentId").is_some_and(truthy_value) => {
                let path = template.prop("path");
                if let Some(Value::Array(items)) = path.and_then(|path| get_data_at_pointer(data, path, ctx.scope())) {
                    let text = path.and_then(Value::as_str).unwrap_or("");
                    let base = if text.starts_with('/') { strip_trailing_slash(text).to_owned() } else { format!("{}/{text}", ctx.scope()) };
                    for index in 0..items.len().min(50) {
                        let item = Ctx { scope_path: Some(format!("{base}/{index}")), item_index: Some(index as f64), theme_mode: None };
                        self.visit(template.prop("componentId"), &item, depth + 1);
                    }
                }
            }
            _ => {}
        }
        if self.checkout {
            let action_name = comp.prop("action").and_then(|action| action.prop("event")).and_then(|event| event.prop("name")).and_then(Value::as_str);
            if kind == "Button" && (id_text == "payment_wallet" || id_text == "payment_review") && action_name == Some(id_text.as_str()) {
                self.scopes[at].1.buttons.push(comp.clone());
            }
            return;
        }
        if matches!(kind, "TextField" | "ChoicePicker" | "DateTimeInput") {
            self.scopes[at].1.form = true;
        }
        if kind == "CheckBox" || kind == "Slider" {
            self.scopes[at].1.preference = true;
        }
        if kind == "Button" && !self.optional(comp, ctx) {
            self.scopes[at].1.buttons.push(comp.clone());
        }
        if kind == "ApprovalCard" {
            self.pending(
                ctx,
                "approval",
                id_value.clone(),
                vec![(format!("{id_text}:approve"), comp.prop("approveAction").cloned()), (format!("{id_text}:reject"), comp.prop("rejectAction").cloned())],
            );
        }
        if kind == "QuestionCard" {
            if resolve_question_card_state(self.surface, comp, data, ctx).status != "pending" {
                return;
            }
            let Some(Value::Array(questions)) = resolve_dynamic_value(comp.prop("questions"), data, ctx) else { return };
            let label = |value: Option<&Value>| !js::trim(&resolve_dynamic_string(value, data, ctx)).is_empty();
            let visible = questions.iter().take(12).any(|question| {
                label(question.prop("prompt"))
                    && matches!(question.prop("options"), Some(Value::Array(options)) if options.iter().take(9).any(|option| label(option.prop("label"))))
            });
            if !visible || is_a2ui_acknowledgement(self.surface, comp, data, ctx) {
                return;
            }
            let submit =
                comp.prop("submitAction").filter(|action| !action.is_null()).cloned().unwrap_or_else(|| json!({ "event": { "name": "question_card.submit" } }));
            self.pending(ctx, "question", id_value.clone(), vec![(id_text.clone(), Some(submit))]);
        }
        if kind == "ActionRow"
            && let Some(Value::Array(actions)) = comp.prop("actions")
        {
            let mut choices: Vec<Choice> = Vec::new();
            for (index, action) in actions.iter().enumerate() {
                if !truthy_value(action) || self.optional(action, ctx) {
                    continue;
                }
                let key = match action.prop("id") {
                    Some(found) if !found.is_null() => js::string(found),
                    _ => index.to_string(),
                };
                choices.push((format!("{id_text}:{key}"), action.prop("action").cloned()));
            }
            self.pending(ctx, "action", id_value, choices);
        }
    }
}

/// The decisions a surface is waiting on, from what the card draws now (not every component it holds:
/// an update can leave old buttons behind). Repeated fields and receipts belong to their own row.
pub fn pending_a2ui_decisions(surface: &Value, data: Option<&Value>) -> Vec<Decision> {
    let data = data.unwrap_or_else(|| surface.prop("dataModel").unwrap_or(&Value::Null));
    if surface.prop("deleted").is_some_and(truthy_value) {
        return Vec::new();
    }
    if let Some(state) = surface.prop("state").filter(|state| truthy_value(state))
        && state.as_str() != Some("open")
    {
        return Vec::new();
    }
    if let Some(plan) = surface.prop("hostPlan").filter(|plan| truthy_value(plan))
        && plan.prop("status").and_then(Value::as_str) != Some("draft")
    {
        return Vec::new();
    }
    let components: Vec<(String, &Value)> = match surface.prop("components") {
        Some(Value::Array(list)) => list.iter().map(|comp| (comp.prop("id").map(id_key).unwrap_or_else(|| "u".to_owned()), comp)).collect(),
        _ => Vec::new(),
    };
    let checkout = surface.prop("surfaceId").and_then(Value::as_str).is_some_and(|id| id.starts_with("payment_approval_"));
    if checkout && surface.prop("hostPayment") == Some(&Value::Bool(false)) {
        return Vec::new();
    }
    // A newer catalog can force the renderer into its summary view. In that case only
    // actions actually exposed by the summary may open a sheet. A link is not a submit.
    let fallback = if surface.prop("catalogId").is_some_and(truthy_value) && has_unsupported_a2ui_component(surface) {
        let mut shown = surface.clone();
        if let Value::Object(fields) = &mut shown {
            fields.insert("dataModel".into(), data.clone());
        }
        Some(summarize_a2ui_surface(&shown, None).actions)
    } else {
        None
    };
    let mut walk = Walk { surface, data, components, checkout, fallback, decisions: Vec::new(), scopes: Vec::new() };
    walk.visit(Some(&Value::String("root".into())), &Ctx { scope_path: Some(String::new()), ..Ctx::default() }, 0);
    let scopes = std::mem::take(&mut walk.scopes);
    for (_, Scope { ctx, form, preference, buttons, .. }) in scopes {
        if buttons.is_empty() {
            continue;
        }
        // Standalone shortcuts remain usable inline. Only submission and decision controls
        // should interrupt the conversation. Group alternative buttons as one answer.
        let name_of = |button: &Value| {
            button
                .prop("action")
                .and_then(|action| action.prop("event"))
                .and_then(|event| event.prop("name"))
                .and_then(Value::as_str)
                .map(|name| js::trim(name).to_owned())
                .unwrap_or_default()
        };
        let approval = checkout || buttons.iter().any(|button| like(&APPROVAL_EVENT, &name_of(button)));
        let answers: Vec<&Value> = if checkout {
            buttons.iter().collect()
        } else {
            buttons
                .iter()
                .filter(|button| {
                    let name = name_of(button);
                    if walk.surface.prop("hostPlan").is_some_and(truthy_value) {
                        return name == "plan_accept" || name == "plan_change";
                    }
                    like(&APPROVAL_EVENT, &name)
                        || like(&ANSWER_EVENT, &name)
                        || like(&CONFIRM_NAME, &name)
                        || workflow_action(walk.surface)
                        || (preference && like(&SAVE_NAME, &name))
                })
                .collect()
        };
        // A "request changes" alternative settles the same form as Approve or Deny.
        // Navigation, dismissal and refresh actions were excluded before grouping.
        let choices: Vec<&Value> = if form { buttons.iter().collect() } else { answers };
        let kind = if approval {
            "approval"
        } else if form || preference {
            "form"
        } else {
            "action"
        };
        let choices: Vec<Choice> =
            choices.into_iter().map(|button| (button.prop("id").map(js::string).unwrap_or_default(), button.prop("action").cloned())).collect();
        walk.pending(&ctx, kind, Value::String("root".into()), choices);
    }
    walk.decisions
}
