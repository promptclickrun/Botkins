//! A card as plain text and a list of actions: for notifications, for cards a client can't draw, and
//! for "rich cards off". Follows `a2ui.mjs` from `hasUnsupportedA2uiComponent` to `summarizeA2uiSurface`.

use std::collections::HashSet;

use bk_base::js;
use bk_base::json::number;
use serde_json::Value;

use crate::consts::{A2UI_BASIC_CATALOG_ID, A2UI_BASIC_COMPONENTS, A2UI_BOTKINS_CATALOG_ID, A2UI_BOTKINS_COMPONENTS, is_card_deck_step_resolved};
use crate::data::get_data_at_pointer;
use crate::decisions::{a2ui_action_receipt, a2ui_answer_field, id_key, resolve_decision_status, resolve_question_card_state};
use crate::dynamic::{Ctx, coerce_bool, resolve_dynamic_number, resolve_dynamic_string, resolve_dynamic_value};
use crate::labels::{interpolate_a2ui_template, normalize_a2ui_table, resolve_nutrition_facts};
use crate::surface_urls::SurfaceUrls;
use crate::util::{Map, Prop};

/// The text lines of a card, the actions a person can take, and the first twenty lines joined.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Summary {
    pub lines: Vec<String>,
    /// Each action as the JavaScript describes it: `componentId`, `label`, `variant`, `action`,
    /// `scopePath`, and when set `title`, `tone`, `confirm`, `itemIndex`.
    pub actions: Vec<Value>,
    pub text: String,
}

impl Summary {
    pub fn to_value(&self) -> Value {
        serde_json::json!({ "lines": self.lines, "actions": self.actions, "text": self.text })
    }
}

/// Whether a surface uses any component or catalog a client doesn't draw natively.
pub fn has_unsupported_a2ui_component(surface: &Value) -> bool {
    let Some(Value::Array(components)) = surface.prop("components") else { return false };
    let default_catalog = match surface.prop("catalogId") {
        Some(Value::String(id)) if !id.is_empty() => id.as_str(),
        _ => A2UI_BASIC_CATALOG_ID,
    };
    for comp in components {
        let catalog = match comp.prop("@catalogId") {
            Some(Value::String(id)) if !id.is_empty() => id.as_str(),
            Some(other) if bk_base::json::truthy(other) => "",
            _ => default_catalog,
        };
        let kind = comp.prop("component").and_then(Value::as_str).unwrap_or("");
        if catalog == A2UI_BASIC_CATALOG_ID && A2UI_BASIC_COMPONENTS.contains(&kind) {
            continue;
        }
        if catalog == A2UI_BOTKINS_CATALOG_ID && (A2UI_BOTKINS_COMPONENTS.contains(&kind) || A2UI_BASIC_COMPONENTS.contains(&kind)) {
            continue;
        }
        return true;
    }
    false
}

fn truthy(value: Option<&Value>) -> bool {
    value.is_some_and(bk_base::json::truthy)
}

/// A list the way `Array.prototype.join(", ")` writes it.
fn joined(items: &[Value]) -> String {
    items.iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect::<Vec<_>>().join(", ")
}

/// `String(value)` for a value that may be missing or null, which JavaScript writes as nothing here.
fn plain(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(other) => js::string(other),
    }
}

fn strip_slash(text: &str) -> &str {
    text.strip_suffix('/').unwrap_or(text)
}

struct Summarizer<'a> {
    surface: &'a Value,
    by_id: Vec<(String, &'a Value)>,
    data: &'a Value,
    lines: Vec<String>,
    actions: Vec<Value>,
    seen: HashSet<String>,
    urls: &'a mut SurfaceUrls,
}

/// A text a component says (trimmed), when the field is set at all.
impl<'a> Summarizer<'a> {
    fn find(&self, id: Option<&Value>) -> Option<&'a Value> {
        let key = id_key(id?);
        self.by_id.iter().rev().find(|(held, _)| *held == key).map(|(_, comp)| *comp)
    }

    fn text(&self, value: Option<&Value>, ctx: &Ctx) -> String {
        js::trim(&resolve_dynamic_string(value, self.data, ctx)).to_owned()
    }

    /// Trimmed text of a field, or "" when it is absent.
    fn defined(&self, comp: &Value, key: &str, ctx: &Ctx) -> String {
        match comp.prop(key) {
            Some(value) => self.text(Some(value), ctx),
            None => String::new(),
        }
    }

    /// Trimmed text of a field, or "" when it is falsy.
    fn set(&self, comp: &Value, key: &str, ctx: &Ctx) -> String {
        if truthy(comp.prop(key)) { self.text(comp.prop(key), ctx) } else { String::new() }
    }

    fn label_of(&self, id: Option<&Value>, ctx: &Ctx, depth: usize) -> String {
        let Some(comp) = self.find(id) else { return String::new() };
        if depth > 200 {
            return String::new();
        }
        match comp.prop("component").and_then(Value::as_str) {
            Some("Text") => return self.text(comp.prop("text"), ctx),
            Some("Icon") => return comp.prop("name").and_then(Value::as_str).unwrap_or("Action").to_owned(),
            Some("Row" | "Column") => {
                if let Some(Value::Array(children)) = comp.prop("children") {
                    let parts: Vec<String> =
                        children.iter().map(|child| self.label_of(Some(child), ctx, depth + 1)).filter(|label| !label.is_empty()).collect();
                    return js::trim(&parts.join(" ")).to_owned();
                }
            }
            _ => {}
        }
        match comp.prop("@accessibility").and_then(|a11y| a11y.prop("label")) {
            Some(label) if bk_base::json::truthy(label) => self.text(Some(label), ctx),
            _ => String::new(),
        }
    }

    fn push_action(&mut self, ctx: &Ctx, fields: Vec<(&str, Option<Value>)>) {
        let mut action = Map::new();
        for (key, value) in fields {
            if let Some(value) = value {
                action.insert(key.to_owned(), value);
            }
        }
        action.insert("scopePath".into(), Value::String(ctx.scope().to_owned()));
        if let Some(index) = ctx.item_index {
            action.insert("itemIndex".into(), number(index));
        }
        self.actions.push(Value::Object(action));
    }

    fn children_of_template(&mut self, template: &Value, ctx: &Ctx, depth: usize) {
        let Some(path) = template.prop("path").and_then(Value::as_str) else { return };
        let Some(Value::Array(items)) = get_data_at_pointer(self.data, &Value::String(path.to_owned()), ctx.scope()) else { return };
        let base = if path.starts_with('/') { strip_slash(path).to_owned() } else { format!("{}/{path}", strip_slash(ctx.scope())) };
        for index in 0..items.len().min(50) {
            let item = Ctx { scope_path: Some(format!("{base}/{index}")), item_index: Some(index as f64), theme_mode: None };
            self.visit(template.prop("componentId"), &item, depth + 1);
        }
    }

    fn visit(&mut self, id: Option<&Value>, ctx: &Ctx, depth: usize) {
        let Some(id) = id.filter(|id| bk_base::json::truthy(id)) else { return };
        if depth > 20 {
            return;
        }
        if !self.seen.insert(format!("{}@{}", js::string(id), ctx.scope())) {
            return;
        }
        let Some(original) = self.find(Some(id)) else { return };
        let catalog_id = match original.prop("@catalogId") {
            Some(found) if bk_base::json::truthy(found) => Some(found),
            _ => self.surface.prop("catalogId"),
        };
        let catalog = match self.surface.prop("inlineCatalogs") {
            Some(Value::Array(catalogs)) => catalogs.iter().find(|catalog| catalog.prop("catalogId") == catalog_id && catalog_id.is_some()),
            _ => None,
        };
        let resolved;
        let comp: &Value = match catalog {
            Some(catalog) => {
                resolved = self.urls.properties(original, catalog, self.data, ctx);
                &resolved
            }
            None => original,
        };
        self.summarize(comp, ctx, depth);
    }

    #[allow(clippy::too_many_lines)]
    fn summarize(&mut self, c: &Value, ctx: &Ctx, depth: usize) {
        let data = self.data;
        let kind = c.prop("component").and_then(Value::as_str).unwrap_or("");
        let id_text = c.prop("id").map(js::string).unwrap_or_else(|| "undefined".to_owned());
        match kind {
            "Text" => {
                let line = self.text(c.prop("text"), ctx);
                if !line.is_empty() {
                    self.lines.push(line);
                }
            }
            "Image" => {
                let description = self.set(c, "description", ctx);
                if !description.is_empty() {
                    self.lines.push(format!("[Image: {description}]"));
                }
            }
            "Video" => self.lines.push("[Video]".into()),
            "AudioPlayer" => {
                let description = self.set(c, "description", ctx);
                self.lines.push(if description.is_empty() { "[Audio]".into() } else { format!("[Audio: {description}]") });
            }
            "Button" => {
                let templated = match c.prop("labelTemplate") {
                    Some(template) => {
                        js::trim(&interpolate_a2ui_template(Some(&Value::String(resolve_dynamic_string(Some(template), data, ctx))), data, ctx)).to_owned()
                    }
                    None => String::new(),
                };
                let event_name =
                    c.prop("action").and_then(|action| action.prop("event")).and_then(|event| event.prop("name")).filter(|name| bk_base::json::truthy(name));
                let call_name = c
                    .prop("action")
                    .and_then(|action| action.prop("functionCall"))
                    .and_then(|call| call.prop("@call"))
                    .filter(|name| bk_base::json::truthy(name));
                let from_child = self.label_of(c.prop("child"), ctx, 0);
                let label = if !templated.is_empty() {
                    Value::String(templated)
                } else if !from_child.is_empty() {
                    Value::String(from_child)
                } else {
                    event_name.or(call_name).cloned().unwrap_or_else(|| Value::String("Action".into()))
                };
                if a2ui_action_receipt(self.surface, &id_text, c.prop("action"), ctx).is_some_and(bk_base::json::truthy) {
                    self.lines.push(format!("{} [Sent]", js::string(&label)));
                    return;
                }
                let variant = match c.prop("variant") {
                    Some(variant) if bk_base::json::truthy(variant) => variant.clone(),
                    _ => Value::String("default".into()),
                };
                let tone = c.prop("tone").filter(|tone| tone.is_string()).cloned();
                self.push_action(
                    ctx,
                    vec![
                        ("componentId", c.prop("id").cloned()),
                        ("label", Some(label.clone())),
                        ("title", Some(label)),
                        ("variant", Some(variant)),
                        ("tone", tone),
                        ("confirm", c.prop("confirm").cloned()),
                        ("action", c.prop("action").cloned()),
                    ],
                );
            }
            "TextField" | "CheckBox" | "ChoicePicker" | "Slider" | "DateTimeInput" => {
                let label = if truthy(c.prop("label")) { Value::String(self.text(c.prop("label"), ctx)) } else { c.prop("id").cloned().unwrap_or(Value::Null) };
                let initial = if kind == "ChoicePicker" { a2ui_answer_field(c, "value", data, ctx).value } else { c.prop("value").cloned() };
                let value = resolve_dynamic_value(initial.as_ref(), data, ctx);
                let formatted = match &value {
                    Some(Value::Array(items)) => joined(items),
                    other => plain(other.as_ref()),
                };
                let label = if label.is_null() && c.prop("id").is_none() { "undefined".to_owned() } else { js::string(&label) };
                self.lines.push(if formatted.is_empty() { label } else { format!("{label}: {formatted}") });
            }
            "BotAvatar" => {
                let name = self.text(c.prop("name"), ctx);
                let role = self.set(c, "role", ctx);
                if !name.is_empty() {
                    self.lines.push(if role.is_empty() { name } else { format!("{name} — {role}") });
                }
            }
            "Badge" | "StatusBadge" => {
                let label = self.text(c.prop("label"), ctx);
                if !label.is_empty() {
                    self.lines.push(format!("[{label}]"));
                }
            }
            "Metric" => {
                let label = self.text(c.prop("label"), ctx);
                let value = self.text(c.prop("value"), ctx);
                let delta = self.set(c, "delta", ctx);
                self.lines.push(format!("{label}: {value}{}", if delta.is_empty() { String::new() } else { format!(" ({delta})") }));
            }
            "Progress" => {
                let label = self.text(c.prop("label"), ctx);
                let value = resolve_dynamic_number(c.prop("value"), data, ctx);
                let max = resolve_dynamic_number(c.prop("max"), data, ctx);
                let max = if max == 0.0 { 100.0 } else { max };
                let value_label = self.defined(c, "valueLabel", ctx);
                self.lines.push(if value_label.is_empty() {
                    format!("{label}: {}/{}", js::number(value), js::number(max))
                } else {
                    format!("{label}: {value_label}")
                });
            }
            "Chart" => {
                let title = if truthy(c.prop("title")) { self.text(c.prop("title"), ctx) } else { "Chart".to_owned() };
                self.lines.push(format!("[{} chart: {title}]", if c.prop("kind").and_then(Value::as_str) == Some("line") { "Line" } else { "Bar" }));
            }
            "Table" => {
                let title = self.set(c, "title", ctx);
                let columns = resolve_dynamic_value(c.prop("columns"), data, ctx).unwrap_or(Value::Null);
                let rows = resolve_dynamic_value(c.prop("rows"), data, ctx).unwrap_or(Value::Null);
                let table = normalize_a2ui_table(&columns, &rows);
                if !title.is_empty() {
                    self.lines.push(title);
                }
                if !table.columns.is_empty() || !table.rows.is_empty() {
                    self.lines.push(format!("{} ({} rows)", table.columns.join(" | "), table.rows.len()));
                }
            }
            "TaskCard" => {
                let title = self.text(c.prop("title"), ctx);
                let summary = self.set(c, "summary", ctx);
                if !title.is_empty() {
                    self.lines.push(if summary.is_empty() { title } else { format!("{title} — {summary}") });
                }
                if truthy(c.prop("action")) {
                    let label = if truthy(c.prop("actionLabel")) { self.text(c.prop("actionLabel"), ctx) } else { "Open task".to_owned() };
                    self.push_action(
                        ctx,
                        vec![
                            ("componentId", c.prop("id").cloned()),
                            ("label", Some(label.into())),
                            ("variant", Some("primary".into())),
                            ("action", c.prop("action").cloned()),
                        ],
                    );
                }
                if truthy(c.prop("child")) {
                    self.visit(c.prop("child"), ctx, depth + 1);
                }
            }
            "NutritionFacts" => {
                let facts = resolve_nutrition_facts(c, data, ctx);
                self.lines.push(if facts.subtitle.is_empty() { facts.title.clone() } else { format!("{}: {}", facts.title, facts.subtitle) });
                if !facts.servings.is_empty() {
                    self.lines.push(facts.servings.clone());
                }
                if !facts.serving_size.is_empty() {
                    self.lines.push(format!("Serving size: {}", facts.serving_size));
                }
                if !facts.calories.is_empty() {
                    self.lines.push(format!("Calories: {}", facts.calories));
                }
                for row in facts.nutrients.iter().chain(&facts.vitamins) {
                    let amount = if row.amount.is_empty() { String::new() } else { format!(" {}", row.amount) };
                    let daily = if row.daily_value.is_empty() { String::new() } else { format!(" ({} DV)", row.daily_value) };
                    self.lines.push(format!("{}{}{amount}{daily}", "  ".repeat(row.indent.max(0) as usize), row.name));
                }
            }
            "ApprovalCard" => {
                let title = self.text(c.prop("title"), ctx);
                let summary = self.set(c, "summary", ctx);
                if !title.is_empty() {
                    self.lines.push(if summary.is_empty() { title } else { format!("{title} — {summary}") });
                }
                let status = resolve_decision_status(self.surface, c, data, ctx);
                let pending = status.as_str() == Some("pending");
                if !pending {
                    self.lines.push(js::string(&status));
                }
                if pending && truthy(c.prop("approveAction")) {
                    let label = if truthy(c.prop("approveLabel")) { self.text(c.prop("approveLabel"), ctx) } else { "Approve".to_owned() };
                    self.push_action(
                        ctx,
                        vec![
                            ("componentId", Some(format!("{id_text}:approve").into())),
                            ("label", Some(label.into())),
                            ("variant", Some("primary".into())),
                            ("action", c.prop("approveAction").cloned()),
                        ],
                    );
                }
                if pending && truthy(c.prop("rejectAction")) {
                    let label = if truthy(c.prop("rejectLabel")) { self.text(c.prop("rejectLabel"), ctx) } else { "Reject".to_owned() };
                    self.push_action(
                        ctx,
                        vec![
                            ("componentId", Some(format!("{id_text}:reject").into())),
                            ("label", Some(label.into())),
                            ("variant", Some("default".into())),
                            ("action", c.prop("rejectAction").cloned()),
                        ],
                    );
                }
                if truthy(c.prop("child")) {
                    self.visit(c.prop("child"), ctx, depth + 1);
                }
            }
            "ScheduleStrip" => {
                let heading = self.defined(c, "title", ctx);
                if !heading.is_empty() {
                    self.lines.push(heading);
                }
                if let Some(Value::Array(items)) = resolve_dynamic_value(c.prop("items"), data, ctx) {
                    for item in items.iter().take(12).filter(|item| item.is_object()) {
                        let time = self.text(item.prop("time"), ctx);
                        let title = self.text(item.prop("title"), ctx);
                        let duration = self.defined(item, "duration", ctx);
                        if !title.is_empty() {
                            let time = if time.is_empty() { String::new() } else { format!("{time} ") };
                            let duration = if duration.is_empty() { String::new() } else { format!(" ({duration})") };
                            self.lines.push(format!("{time}{title}{duration}"));
                        }
                    }
                }
            }
            "Checklist" => {
                let heading = self.defined(c, "title", ctx);
                let list: Vec<Value> = match resolve_dynamic_value(c.prop("items"), data, ctx) {
                    Some(Value::Array(items)) => items.into_iter().filter(Value::is_object).collect(),
                    _ => Vec::new(),
                };
                let is_done = |item: &Value| coerce_bool(resolve_dynamic_value(item.prop("done"), data, ctx).as_ref());
                let done_count = list.iter().filter(|item| is_done(item)).count();
                if !heading.is_empty() {
                    self.lines.push(format!("{heading} ({done_count}/{})", list.len()));
                }
                for item in list.iter().take(12) {
                    let label = self.text(item.prop("label"), ctx);
                    if !label.is_empty() {
                        self.lines.push(format!("[{}] {label}", if is_done(item) { "x" } else { " " }));
                    }
                }
            }
            "ActionRow" => {
                let title = self.text(c.prop("title"), ctx);
                let subtitle = self.defined(c, "subtitle", ctx);
                let status = resolve_decision_status(self.surface, c, data, ctx);
                if !title.is_empty() {
                    let subtitle = if subtitle.is_empty() { String::new() } else { format!(" ({subtitle})") };
                    let shown = if truthy(Some(&status)) && status.as_str() != Some("pending") { format!(" [{}]", js::string(&status)) } else { String::new() };
                    self.lines.push(format!("{title}{subtitle}{shown}"));
                }
                if status.as_str() == Some("pending")
                    && let Some(Value::Array(actions)) = c.prop("actions")
                {
                    for (index, act) in actions.iter().enumerate() {
                        if !act.is_object() || !truthy(act.prop("action")) {
                            continue;
                        }
                        let label = match act.prop("labelTemplate") {
                            Some(template) => {
                                js::trim(&interpolate_a2ui_template(Some(&Value::String(resolve_dynamic_string(Some(template), data, ctx))), data, ctx))
                                    .to_owned()
                            }
                            None => self.text(act.prop("label"), ctx),
                        };
                        let key = match act.prop("id") {
                            Some(found) if bk_base::json::truthy(found) => js::string(found),
                            _ => index.to_string(),
                        };
                        let name = act
                            .prop("action")
                            .and_then(|action| action.prop("event"))
                            .and_then(|event| event.prop("name"))
                            .filter(|name| bk_base::json::truthy(name));
                        let label: Value = if label.is_empty() { name.cloned().unwrap_or_else(|| "Action".into()) } else { label.into() };
                        let variant = match act.prop("variant") {
                            Some(variant) if bk_base::json::truthy(variant) => variant.clone(),
                            _ => Value::String("default".into()),
                        };
                        self.push_action(
                            ctx,
                            vec![
                                ("componentId", Some(format!("{id_text}:{key}").into())),
                                ("label", Some(label)),
                                ("title", Some(title.clone().into())),
                                ("variant", Some(variant)),
                                ("tone", act.prop("tone").filter(|tone| tone.is_string()).cloned()),
                                ("confirm", act.prop("confirm").cloned()),
                                ("action", act.prop("action").cloned()),
                            ],
                        );
                    }
                }
            }
            "PipelineStepper" => {
                let heading = self.defined(c, "title", ctx);
                if !heading.is_empty() {
                    self.lines.push(heading);
                }
                if let Some(Value::Array(steps)) = resolve_dynamic_value(c.prop("steps"), data, ctx) {
                    let parts: Vec<String> = steps
                        .iter()
                        .filter(|step| step.is_object())
                        .map(|step| {
                            let status = match step.prop("status") {
                                Some(status) if bk_base::json::truthy(status) => js::string(status),
                                _ => "idle".to_owned(),
                            };
                            format!("{}: {status}", self.text(step.prop("label"), ctx))
                        })
                        .collect();
                    if !parts.is_empty() {
                        self.lines.push(parts.join(" -> "));
                    }
                }
            }
            "TriageList" => {
                let heading = self.defined(c, "title", ctx);
                if !heading.is_empty() {
                    self.lines.push(heading);
                }
                if let Some(Value::Array(items)) = resolve_dynamic_value(c.prop("items"), data, ctx) {
                    for item in items.iter().take(12).filter(|item| item.is_object()) {
                        let title = self.text(item.prop("title"), ctx);
                        let subtitle = self.defined(item, "subtitle", ctx);
                        if !title.is_empty() {
                            self.lines.push(if subtitle.is_empty() { title } else { format!("{title}: {subtitle}") });
                        }
                    }
                }
            }
            "ControlGrid" => {
                let heading = self.defined(c, "title", ctx);
                if !heading.is_empty() {
                    self.lines.push(heading);
                }
                if let Some(Value::Array(tiles)) = resolve_dynamic_value(c.prop("tiles"), data, ctx) {
                    for tile in tiles.iter().take(16).filter(|tile| tile.is_object()) {
                        let label = self.text(tile.prop("label"), ctx);
                        let value = resolve_dynamic_value(tile.prop("value"), data, ctx);
                        let unit = self.defined(tile, "unit", ctx);
                        if !label.is_empty() {
                            self.lines.push(format!("{label}: {}{unit}", plain(value.as_ref())));
                        }
                    }
                }
            }
            "CompareCards" => {
                let heading = self.defined(c, "title", ctx);
                if !heading.is_empty() {
                    self.lines.push(heading);
                }
                let selected = self.text(a2ui_answer_field(c, "selected", data, ctx).value.as_ref(), ctx);
                if let Some(Value::Array(options)) = resolve_dynamic_value(c.prop("options"), data, ctx) {
                    for option in options.iter().take(8).filter(|option| option.is_object()) {
                        let title = self.text(option.prop("title"), ctx);
                        let price = self.defined(option, "price", ctx);
                        let chosen = !selected.is_empty()
                            && (option.prop("value").and_then(Value::as_str) == Some(selected.as_str())
                                || option.prop("id").and_then(Value::as_str) == Some(selected.as_str()));
                        if !title.is_empty() {
                            let price = if price.is_empty() { String::new() } else { format!(" ({price})") };
                            self.lines.push(format!("{}{title}{price}", if chosen { "* " } else { "" }));
                        }
                    }
                }
            }
            "SlotGrid" => {
                let heading = self.defined(c, "title", ctx);
                let selected = self.text(a2ui_answer_field(c, "selected", data, ctx).value.as_ref(), ctx);
                if !heading.is_empty() {
                    self.lines.push(if selected.is_empty() { heading } else { format!("{heading} (Selected: {selected})") });
                }
                if let Some(Value::Array(days)) = resolve_dynamic_value(c.prop("days"), data, ctx) {
                    for day in days.iter().take(7).filter(|day| day.is_object()) {
                        let label = self.text(day.prop("label"), ctx);
                        let slots: Vec<String> = match day.prop("slots") {
                            Some(Value::Array(slots)) => slots
                                .iter()
                                .filter(|slot| slot.is_object())
                                .map(|slot| self.text(slot.prop("label"), ctx))
                                .filter(|label| !label.is_empty())
                                .collect(),
                            _ => Vec::new(),
                        };
                        if !label.is_empty() {
                            self.lines.push(format!("{label}: {}", slots.join(", ")));
                        }
                    }
                }
            }
            "CardDeck" => self.card_deck(c, ctx, depth, &id_text),
            "HeroArtifact" => {
                let mut parts: Vec<String> = Vec::new();
                let eyebrow = self.defined(c, "eyebrow", ctx);
                let title = self.defined(c, "title", ctx);
                let value = self.defined(c, "value", ctx);
                let badge = self.defined(c, "badge", ctx);
                let meta = self.defined(c, "meta", ctx);
                for part in [eyebrow, title, value] {
                    if !part.is_empty() {
                        parts.push(part);
                    }
                }
                if !badge.is_empty() {
                    parts.push(format!("[{badge}]"));
                }
                if !meta.is_empty() {
                    parts.push(format!("({meta})"));
                }
                if !parts.is_empty() {
                    self.lines.push(parts.join(" "));
                }
                let subtitle = self.defined(c, "subtitle", ctx);
                if !subtitle.is_empty() {
                    self.lines.push(subtitle);
                }
            }
            "OptionList" => self.option_list(c, ctx, depth, &id_text),
            "Collapsible" => {
                let label = self.text(c.prop("label"), ctx);
                if !label.is_empty() {
                    self.lines.push(label);
                }
                if c.prop("child").is_some_and(Value::is_string) {
                    self.visit(c.prop("child"), ctx, depth + 1);
                }
                match c.prop("children") {
                    Some(Value::Array(children)) => {
                        for child in children {
                            self.visit(Some(child), ctx, depth + 1);
                        }
                    }
                    Some(template @ Value::Object(_)) => self.children_of_template(template, ctx, depth),
                    _ => {}
                }
            }
            "Banner" => {
                let hero = self.defined(c, "heroValue", ctx);
                let subtitle = self.defined(c, "heroSubtitle", ctx);
                if !hero.is_empty() || !subtitle.is_empty() {
                    self.lines.push([hero, subtitle].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" · "));
                }
                if let Some(Value::Array(stats)) =
                    resolve_dynamic_value(c.prop("stats"), data, ctx).filter(|stats| stats.as_array().is_some_and(|stats| !stats.is_empty()))
                {
                    let parts: Vec<String> = stats
                        .iter()
                        .take(3)
                        .map(|stat| {
                            if !stat.is_object() {
                                return String::new();
                            }
                            [self.text(stat.prop("value"), ctx), self.text(stat.prop("label"), ctx)]
                                .into_iter()
                                .filter(|part| !part.is_empty())
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .filter(|part| !part.is_empty())
                        .collect();
                    if !parts.is_empty() {
                        self.lines.push(parts.join(" · "));
                    }
                }
                if let Some(Value::Array(segments)) =
                    resolve_dynamic_value(c.prop("segments"), data, ctx).filter(|segments| segments.as_array().is_some_and(|segments| !segments.is_empty()))
                {
                    let labels: Vec<String> = segments
                        .iter()
                        .map(
                            |segment| {
                                if segment.is_object() && segment.prop("label").is_some() { self.text(segment.prop("label"), ctx) } else { String::new() }
                            },
                        )
                        .filter(|label| !label.is_empty())
                        .take(6)
                        .collect();
                    if !labels.is_empty() {
                        self.lines.push(labels.join(" · "));
                    }
                }
            }
            "QuestionCard" => self.question_card(c, ctx, &id_text),
            "Card" => self.visit(c.prop("child"), ctx, depth + 1),
            "Row" | "Column" | "List" => match c.prop("children") {
                Some(Value::Array(children)) => {
                    for child in children {
                        self.visit(Some(child), ctx, depth + 1);
                    }
                }
                Some(template @ Value::Object(_)) => self.children_of_template(template, ctx, depth),
                _ => {}
            },
            "Tabs" => {
                if let Some(Value::Array(tabs)) = c.prop("tabs") {
                    for tab in tabs {
                        let title = self.text(tab.prop("title"), ctx);
                        if !title.is_empty() {
                            self.lines.push(title);
                        }
                        self.visit(tab.prop("child"), ctx, depth + 1);
                    }
                }
            }
            "Modal" => {
                self.visit(c.prop("trigger"), ctx, depth + 1);
                self.visit(c.prop("content"), ctx, depth + 1);
            }
            _ => {
                // Generic fallback for unknown custom catalog components so they never crash and remain usable.
                let label = [self.defined(c, "title", ctx), self.defined(c, "label", ctx), self.defined(c, "text", ctx), {
                    match c.prop("@accessibility").and_then(|a11y| a11y.prop("label")) {
                        Some(label) if bk_base::json::truthy(label) => self.text(Some(label), ctx),
                        _ => String::new(),
                    }
                }]
                .into_iter()
                .find(|label| !label.is_empty())
                .unwrap_or_default();
                if !label.is_empty() {
                    self.lines.push(label.clone());
                }
                if truthy(c.prop("action")) {
                    let event_name = c
                        .prop("action")
                        .and_then(|action| action.prop("event"))
                        .and_then(|event| event.prop("name"))
                        .filter(|name| bk_base::json::truthy(name));
                    let call_name = c
                        .prop("action")
                        .and_then(|action| action.prop("functionCall"))
                        .and_then(|call| call.prop("@call"))
                        .filter(|name| bk_base::json::truthy(name));
                    let shown: Value = if label.is_empty() {
                        event_name.or(call_name).cloned().unwrap_or_else(|| c.prop("component").cloned().unwrap_or(Value::Null))
                    } else {
                        label.into()
                    };
                    self.push_action(
                        ctx,
                        vec![
                            ("componentId", c.prop("id").cloned()),
                            ("label", Some(shown)),
                            ("variant", Some("default".into())),
                            ("action", c.prop("action").cloned()),
                        ],
                    );
                }
                if c.prop("child").is_some_and(Value::is_string) {
                    self.visit(c.prop("child"), ctx, depth + 1);
                }
                if let Some(Value::Array(children)) = c.prop("children") {
                    for child in children.iter().filter(|child| child.is_string()) {
                        self.visit(Some(child), ctx, depth + 1);
                    }
                }
            }
        }
    }

    fn card_deck(&mut self, c: &Value, ctx: &Ctx, depth: usize, id_text: &str) {
        let data = self.data;
        let heading = self.defined(c, "title", ctx);
        let subtitle = self.defined(c, "subtitle", ctx);
        if !heading.is_empty() {
            self.lines.push(if subtitle.is_empty() { heading.clone() } else { format!("{heading}: {subtitle}") });
        }
        let completed = match c.prop("completedPath") {
            Some(path @ Value::String(_)) => get_data_at_pointer(data, path, ctx.scope()),
            _ => None,
        };
        let (mut total, mut resolved_count) = (0usize, 0usize);
        if let Some(Value::Array(steps)) = c.prop("steps") {
            for (index, step) in steps.iter().enumerate() {
                if !step.is_object() {
                    continue;
                }
                total += 1;
                let label = self.text(step.prop("label"), ctx);
                let map_status = match completed {
                    Some(Value::Object(done)) => match step.prop("id").and_then(Value::as_str).and_then(|id| done.get(id)) {
                        Some(Value::String(text)) => js::trim(text).to_owned(),
                        Some(Value::Bool(true)) => "done".to_owned(),
                        _ => String::new(),
                    },
                    Some(Value::Array(done)) if step.prop("id").is_some_and(|id| done.contains(id)) => "done".to_owned(),
                    _ => String::new(),
                };
                let bound = step.prop("status").and_then(|status| status.prop("@path")).is_some_and(Value::is_string);
                let raw = self.defined(step, "status", ctx);
                let status = if bound {
                    if raw.is_empty() { map_status } else { raw }
                } else if map_status.is_empty() || is_card_deck_step_resolved(&Value::String(raw.clone())) {
                    raw
                } else {
                    map_status
                };
                let resolved = is_card_deck_step_resolved(&Value::String(status));
                if resolved {
                    resolved_count += 1;
                }
                if !label.is_empty() {
                    self.lines.push(format!("{}. [{}] {label}", index + 1, if resolved { "x" } else { " " }));
                }
                if step.prop("child").is_some_and(Value::is_string) {
                    self.visit(step.prop("child"), ctx, depth + 1);
                }
            }
        }
        if truthy(c.prop("completeAction")) && total > 0 && resolved_count == total {
            let complete = if truthy(c.prop("completeActionLabel")) { self.text(c.prop("completeActionLabel"), ctx) } else { "Finish".to_owned() };
            let label = if complete.is_empty() { "Finish".to_owned() } else { complete.clone() };
            let title = [heading.as_str(), complete.as_str(), "Finish"].into_iter().find(|text| !text.is_empty()).unwrap_or("Finish").to_owned();
            self.push_action(
                ctx,
                vec![
                    ("componentId", Some(format!("{id_text}:complete").into())),
                    ("label", Some(label.into())),
                    ("title", Some(title.into())),
                    ("variant", Some("primary".into())),
                    ("tone", c.prop("tone").filter(|tone| tone.is_string()).cloned()),
                    ("confirm", c.prop("confirm").cloned()),
                    ("action", c.prop("completeAction").cloned()),
                ],
            );
        }
    }

    fn option_list(&mut self, c: &Value, ctx: &Ctx, depth: usize, _id_text: &str) {
        let data = self.data;
        let heading = self.defined(c, "title", ctx);
        let selected = self.text(a2ui_answer_field(c, "selected", data, ctx).value.as_ref(), ctx);
        if !heading.is_empty() {
            self.lines.push(if selected.is_empty() { heading.clone() } else { format!("{heading} (Selected: {selected})") });
        }
        if let Some(Value::Array(options)) = resolve_dynamic_value(c.prop("options"), data, ctx) {
            for option in options.iter().take(12).filter(|option| option.is_object()) {
                let title = self.text(option.prop("title").filter(|title| !title.is_null()).or(option.prop("label")), ctx);
                let badge = if option.prop("badge").is_some() {
                    self.defined(option, "badge", ctx)
                } else if option.prop("chip").is_some() {
                    self.defined(option, "chip", ctx)
                } else {
                    String::new()
                };
                let id = match option.prop("id") {
                    Some(found) if !found.is_null() => js::string(found),
                    _ => String::new(),
                };
                let value = if option.prop("value").is_some() { self.defined(option, "value", ctx) } else { id.clone() };
                let chosen = !selected.is_empty() && (value == selected || id == selected);
                if !title.is_empty() {
                    let badge = if badge.is_empty() { String::new() } else { format!(" ({badge})") };
                    self.lines.push(format!("{}{title}{badge}", if chosen { "* " } else { "" }));
                }
            }
        }
        if c.prop("trigger").is_some_and(Value::is_string) {
            self.visit(c.prop("trigger"), ctx, depth + 1);
        }
        if truthy(c.prop("action")) {
            let confirm = if c.prop("confirmLabelTemplate").is_some() {
                js::trim(&interpolate_a2ui_template(Some(&Value::String(resolve_dynamic_string(c.prop("confirmLabelTemplate"), data, ctx))), data, ctx))
                    .to_owned()
            } else if c.prop("confirmLabel").is_some() {
                self.defined(c, "confirmLabel", ctx)
            } else if c.prop("triggerLabel").is_some() {
                self.defined(c, "triggerLabel", ctx)
            } else {
                "Confirm".to_owned()
            };
            let label = if confirm.is_empty() { "Confirm".to_owned() } else { confirm.clone() };
            let title = [heading.as_str(), confirm.as_str(), "OptionList"].into_iter().find(|text| !text.is_empty()).unwrap_or("OptionList").to_owned();
            self.push_action(
                ctx,
                vec![
                    ("componentId", c.prop("id").cloned()),
                    ("label", Some(label.into())),
                    ("title", Some(title.into())),
                    ("variant", Some("primary".into())),
                    ("tone", c.prop("tone").filter(|tone| tone.is_string()).cloned()),
                    ("confirm", c.prop("confirm").cloned()),
                    ("action", c.prop("action").cloned()),
                ],
            );
        }
    }

    fn question_card(&mut self, c: &Value, ctx: &Ctx, id_text: &str) {
        let data = self.data;
        let questions: Vec<Value> = match resolve_dynamic_value(c.prop("questions"), data, ctx) {
            Some(Value::Array(questions)) => questions.into_iter().filter(Value::is_object).take(12).collect(),
            _ => Vec::new(),
        };
        let state = resolve_question_card_state(self.surface, c, data, ctx);
        if state.status == "dismissed" {
            self.lines.push("Dismissed".into());
            return;
        }
        if state.status == "submitted" {
            let title = if c.prop("submittedTitle").is_some() { self.defined(c, "submittedTitle", ctx) } else { "Answers sent".to_owned() };
            if !title.is_empty() {
                self.lines.push(title);
            }
            if state.has_answers {
                for question in &questions {
                    let answer = question.prop("id").map(js::string).and_then(|id| state.answers.get(&id)).cloned();
                    let option_id = answer.as_ref().and_then(|answer| answer.prop("optionId"));
                    let option = match question.prop("options") {
                        Some(Value::Array(options)) => options.iter().find(|option| option.prop("id") == option_id),
                        _ => None,
                    };
                    let label = resolve_dynamic_string(option.and_then(|option| option.prop("label")), data, ctx);
                    let custom = answer
                        .as_ref()
                        .and_then(|answer| answer.prop("customText"))
                        .and_then(Value::as_str)
                        .map(|text| js::trim(text).to_owned())
                        .filter(|text| !text.is_empty());
                    let shown = if !label.is_empty() { label } else { custom.unwrap_or_else(|| "Skipped".to_owned()) };
                    self.lines.push(format!("{}: {shown}", resolve_dynamic_string(question.prop("prompt"), data, ctx)));
                }
            }
        } else if !questions.is_empty() {
            for (index, question) in questions.iter().enumerate() {
                let prompt = self.defined(question, "prompt", ctx);
                let labels: Vec<String> = match question.prop("options") {
                    Some(Value::Array(options)) => options
                        .iter()
                        .filter(|option| option.is_object())
                        .take(9)
                        .map(|option| self.text(option.prop("label"), ctx))
                        .filter(|label| !label.is_empty())
                        .collect(),
                    _ => Vec::new(),
                };
                if !prompt.is_empty() {
                    let prefix = if questions.len() > 1 { format!("{}/{} ", index + 1, questions.len()) } else { String::new() };
                    self.lines.push(if labels.is_empty() { format!("{prefix}{prompt}") } else { format!("{prefix}{prompt} ({})", labels.join(", ")) });
                }
            }
        }
        if truthy(c.prop("submitAction")) && state.status != "submitted" {
            let label = if c.prop("submitLabel").is_some() { self.defined(c, "submitLabel", ctx) } else { "Send".to_owned() };
            self.push_action(
                ctx,
                vec![
                    ("componentId", Some(format!("{id_text}:submit").into())),
                    ("label", Some(label.into())),
                    ("variant", Some("primary".into())),
                    ("action", c.prop("submitAction").cloned()),
                ],
            );
        }
    }
}

/// A short plain-text account of a surface and the actions it offers, for `message.text`, "rich cards
/// off" and cards in a catalog a client doesn't know. `urls` is the render's link checks, if it has any.
pub fn summarize_a2ui_surface(surface: &Value, urls: Option<&mut SurfaceUrls>) -> Summary {
    let components = match surface.prop("components") {
        Some(Value::Array(components)) if !surface.prop("deleted").is_some_and(bk_base::json::truthy) => components,
        _ => return Summary::default(),
    };
    let mut fresh = SurfaceUrls::new(surface.prop("surfaceId").map(js::string).unwrap_or_default(), None, None);
    let urls = match urls {
        Some(urls) => urls,
        None => &mut fresh,
    };
    let empty = Value::Object(Map::new());
    let data = surface.prop("dataModel").filter(|model| bk_base::json::truthy(model)).unwrap_or(&empty);
    let by_id = components.iter().map(|comp| (comp.prop("id").map(id_key).unwrap_or_else(|| "u".to_owned()), comp)).collect();
    let mut summarizer = Summarizer { surface, by_id, data, lines: Vec::new(), actions: Vec::new(), seen: HashSet::new(), urls };
    summarizer.visit(Some(&Value::String("root".into())), &Ctx::default(), 0);
    let text = summarizer.lines.iter().take(20).cloned().collect::<Vec<_>>().join("\n");
    Summary { lines: summarizer.lines, actions: summarizer.actions, text }
}
