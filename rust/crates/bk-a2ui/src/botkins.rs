//! What each Botkins-catalog component may hold, field by field. Follows `validateBotkinsFields` in
//! `a2ui.mjs`; the order of the checks and every sentence are the JavaScript's, so the same bad card
//! gives the same answer.

use bk_base::js;
use serde_json::Value;

use crate::avatar::{AVATAR_EXPRESSIONS, normalize_avatar_state};
use crate::consts::{A2UI_BANNER_SEGMENT_TONES, A2UI_BANNER_TONES, A2UI_COLLAPSIBLE_VARIANTS, A2UI_HERO_TONES, A2UI_HERO_VARIANTS, TONE_VALUES};
use crate::util::{Map, Result, bail, integer, keys, show};
use crate::validate::{validate_action, validate_action_confirm, validate_child_list, validate_dynamic, validate_nutrition_rows};

/// The component being checked and where it sits in the message.
struct Part<'a> {
    comp: &'a Map,
    kind: &'a str,
    at: &'a str,
}

fn is_tone(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|tone| TONE_VALUES.contains(&tone))
}

fn one_of(value: &Value, list: &[&str]) -> bool {
    value.as_str().is_some_and(|text| list.contains(&text))
}

fn non_blank(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !js::trim(text).is_empty())
}

fn pointer(value: &Value) -> bool {
    value.as_str().is_some_and(|text| text.starts_with('/'))
}

fn is_binding(value: &Value) -> bool {
    value.as_object().is_some_and(|fields| fields.contains_key("@path") || fields.contains_key("@call"))
}

fn number_between(value: Option<&Value>, low: f64, high: f64) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| number >= low && number <= high)
}

impl Part<'_> {
    fn text(&self, key: &str) -> Result<()> {
        self.dynamic(key, "string")
    }

    fn dynamic(&self, key: &str, kind: &str) -> Result<()> {
        match self.comp.get(key) {
            Some(value) => validate_dynamic(value, kind, &format!("{}.{key}", self.at)),
            None => Ok(()),
        }
    }

    fn required(&self, key: &str) -> Result<&Value> {
        match self.comp.get(key) {
            Some(value) => Ok(value),
            None => bail!("{} ({}) requires \"{key}\".", self.at, self.kind),
        }
    }

    /// A field that, when set, is one of the words.
    fn word(&self, key: &str, list: &[&str]) -> Result<()> {
        if let Some(value) = self.comp.get(key)
            && !one_of(value, list)
        {
            bail!("{} ({}) invalid {key} \"{}\".", self.at, self.kind, js::string(value));
        }
        Ok(())
    }

    fn component_id(&self, key: &str) -> Result<()> {
        if let Some(value) = self.comp.get(key)
            && !non_blank(value)
        {
            bail!("{} ({}) {key} must be a non-empty component ID.", self.at, self.kind);
        }
        Ok(())
    }

    fn json_pointer(&self, key: &str) -> Result<()> {
        if let Some(value) = self.comp.get(key)
            && !pointer(value)
        {
            bail!("{} ({}) {key} must be a JSON Pointer starting with \"/\".", self.at, self.kind);
        }
        Ok(())
    }

    fn action(&self, key: &str) -> Result<()> {
        match self.comp.get(key) {
            Some(action) => validate_action(action, &format!("{}.{key}", self.at)),
            None => Ok(()),
        }
    }

    fn confirm(&self) -> Result<()> {
        match self.comp.get("confirm") {
            Some(confirm) => validate_action_confirm(confirm, self.at),
            None => Ok(()),
        }
    }
}

/// Checks the fields of one Botkins component, stopping at the first problem.
pub(crate) fn validate_botkins_fields(comp: &Map, at: &str) -> Result<()> {
    let kind = comp.get("component").and_then(Value::as_str).unwrap_or("");
    let part = Part { comp, kind, at };
    if kind != "HeroArtifact"
        && kind != "Banner"
        && let Some(tone) = comp.get("tone")
        && !is_tone(Some(tone))
    {
        bail!("{at} ({kind}) invalid tone \"{}\".", js::string(tone));
    }
    match kind {
        "BotAvatar" => bot_avatar(&part),
        "Badge" => {
            part.required("label")?;
            part.text("label")?;
            part.text("icon")
        }
        "StatusBadge" => {
            part.required("label")?;
            part.text("label")?;
            part.dynamic("pulse", "boolean")
        }
        "Metric" => {
            part.required("label")?;
            part.required("value")?;
            part.text("label")?;
            part.text("value")?;
            part.text("note")?;
            part.text("delta")
        }
        "Progress" => {
            part.required("label")?;
            part.required("value")?;
            part.required("max")?;
            part.text("label")?;
            part.dynamic("value", "number")?;
            part.dynamic("max", "number")?;
            part.text("valueLabel")?;
            part.text("note")
        }
        "Chart" => {
            if !matches!(comp.get("kind").and_then(Value::as_str), Some("bar" | "line")) {
                bail!("{at} (Chart) requires kind \"bar\" or \"line\".");
            }
            part.text("title")?;
            part.text("unit")?;
            part.dynamic("labels", "any")?;
            part.dynamic("series", "any")?;
            part.dynamic("items", "any")?;
            if !comp.contains_key("items") && !comp.contains_key("series") {
                bail!("{at} (Chart) requires either \"items\" or \"series\".");
            }
            Ok(())
        }
        "Table" => {
            part.text("title")?;
            part.required("columns")?;
            part.required("rows")?;
            part.dynamic("columns", "any")?;
            part.dynamic("rows", "any")?;
            part.text("emptyText")
        }
        "TaskCard" => {
            part.required("title")?;
            part.text("title")?;
            part.text("summary")?;
            part.text("status")?;
            part.word("priority", &["low", "normal", "high", "urgent"])?;
            part.text("botName")?;
            part.text("due")?;
            part.component_id("child")?;
            if let Some(action) = comp.get("action") {
                validate_action(action, at)?;
            }
            part.text("actionLabel")
        }
        "NutritionFacts" => nutrition_facts(&part),
        "ApprovalCard" => {
            part.required("title")?;
            part.text("title")?;
            part.text("summary")?;
            part.word("status", &["pending", "approved", "rejected"])?;
            part.word("risk", &["low", "medium", "high"])?;
            part.text("approveLabel")?;
            part.text("rejectLabel")?;
            part.action("approveAction")?;
            part.action("rejectAction")?;
            part.component_id("child")
        }
        "ScheduleStrip" => {
            part.text("title")?;
            part.required("items")?;
            part.dynamic("items", "array")?;
            part.text("activeId")?;
            part.action("action")
        }
        "Checklist" => {
            part.text("title")?;
            part.required("items")?;
            part.dynamic("items", "array")?;
            part.dynamic("showCount", "boolean")?;
            part.action("action")
        }
        "ActionRow" => action_row(&part),
        "PipelineStepper" => {
            part.text("title")?;
            part.text("subtitle")?;
            part.required("steps")?;
            part.dynamic("steps", "array")?;
            part.word("orientation", &["horizontal", "vertical"])
        }
        "TriageList" => {
            part.text("title")?;
            part.required("items")?;
            part.dynamic("items", "array")?;
            part.json_pointer("draftPathPrefix")
        }
        "ControlGrid" => {
            part.text("title")?;
            if let Some(columns) = comp.get("columns")
                && !integer(Some(columns)).is_some_and(|columns| (1.0..=3.0).contains(&columns))
            {
                bail!("{at} (ControlGrid) columns must be an integer between 1 and 3.");
            }
            part.dynamic("scenes", "array")?;
            part.text("activeScene")?;
            part.required("tiles")?;
            part.dynamic("tiles", "array")
        }
        "CompareCards" => {
            part.text("title")?;
            part.required("options")?;
            part.dynamic("options", "array")?;
            part.text("selected")?;
            part.json_pointer("labelPath")?;
            part.action("action")
        }
        "SlotGrid" => {
            part.text("title")?;
            part.required("days")?;
            part.dynamic("days", "array")?;
            part.text("selected")?;
            part.json_pointer("labelPath")?;
            part.action("action")
        }
        "CardDeck" => card_deck(&part),
        "HeroArtifact" => hero_artifact(&part),
        "OptionList" => option_list(&part),
        "Collapsible" => collapsible(&part),
        "Banner" => banner(&part),
        "QuestionCard" => question_card(&part),
        _ => Ok(()),
    }
}

fn bot_avatar(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    part.required("name")?;
    part.text("name")?;
    part.text("botId")?;
    part.text("role")?;
    part.word("status", &["idle", "working", "online", "offline", "error"])?;
    for key in ["expression", "state"] {
        if let Some(value) = comp.get(key) {
            validate_dynamic(value, "string", &format!("{at}.{key}"))?;
            if let Some(text) = value.as_str()
                && normalize_avatar_state(value).is_none()
            {
                bail!("{at} (BotAvatar) invalid {key} \"{text}\". Expected one of: {}.", AVATAR_EXPRESSIONS.join(", "));
            }
        }
    }
    part.dynamic("animated", "boolean")?;
    part.action("action")?;
    part.word("size", &["sm", "md", "lg"])
}

fn nutrition_facts(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    for key in ["title", "subtitle", "servings", "servingSize", "footnote"] {
        part.text(key)?;
    }
    let calories = part.required("calories")?;
    if !calories.is_number() {
        validate_dynamic(calories, "string", &format!("{at}.calories"))?;
    }
    let nutrients = part.required("nutrients")?;
    validate_nutrition_rows(nutrients, &format!("{at}.nutrients"))?;
    if let Some(vitamins) = comp.get("vitamins") {
        validate_nutrition_rows(vitamins, &format!("{at}.vitamins"))?;
    }
    Ok(())
}

fn action_row(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    part.text("icon")?;
    part.required("title")?;
    part.text("title")?;
    part.text("subtitle")?;
    part.text("badge")?;
    if let Some(tone) = comp.get("badgeTone")
        && !is_tone(Some(tone))
    {
        bail!("{at} (ActionRow) invalid badgeTone \"{}\".", js::string(tone));
    }
    if let Some(status) = comp.get("status") {
        validate_dynamic(status, "string", &format!("{at}.status"))?;
        if let Some(text) = status.as_str()
            && !["pending", "confirmed", "dismissed"].contains(&text)
        {
            bail!("{at} (ActionRow) invalid status \"{text}\".");
        }
    }
    let Some(actions) = comp.get("actions") else { return Ok(()) };
    let Some(actions) = actions.as_array().filter(|actions| actions.len() <= 8) else {
        bail!("{at} (ActionRow) actions must be an array of up to 8 items.");
    };
    for (index, act) in actions.iter().enumerate() {
        let here = format!("{at}.actions[{index}]");
        let Value::Object(act) = act else { bail!("{here} must be an object.") };
        for key in keys(act) {
            if !["id", "label", "labelTemplate", "variant", "tone", "nextStatus", "action", "confirm"].contains(&key.as_str()) {
                bail!("{here} has unknown property \"{key}\".");
            }
        }
        if act.get("id").is_some_and(|id| !non_blank(id)) {
            bail!("{here}.id must be a non-empty string.");
        }
        if !act.contains_key("label") && !act.contains_key("labelTemplate") {
            bail!("{here} requires \"label\" or \"labelTemplate\".");
        }
        for key in ["label", "labelTemplate"] {
            if let Some(value) = act.get(key) {
                validate_dynamic(value, "string", &format!("{here}.{key}"))?;
            }
        }
        if let Some(variant) = act.get("variant")
            && !one_of(variant, &["default", "primary", "borderless"])
        {
            bail!("{here} invalid variant \"{}\".", js::string(variant));
        }
        if let Some(tone) = act.get("tone")
            && !is_tone(Some(tone))
        {
            bail!("{here} invalid tone \"{}\".", js::string(tone));
        }
        if let Some(next) = act.get("nextStatus")
            && !one_of(next, &["pending", "confirmed", "dismissed"])
        {
            bail!("{here} invalid nextStatus \"{}\".", js::string(next));
        }
        if let Some(action) = act.get("action") {
            validate_action(action, &format!("{here}.action"))?;
        }
        if let Some(confirm) = act.get("confirm") {
            validate_action_confirm(confirm, &here)?;
        }
    }
    Ok(())
}

fn card_deck(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    for key in ["title", "subtitle"] {
        part.text(key)?;
    }
    part.dynamic("activeIndex", "number")?;
    part.json_pointer("completedPath")?;
    part.dynamic("autoAdvance", "boolean")?;
    part.dynamic("allowSkip", "boolean")?;
    part.text("skipLabel")?;
    part.text("completeTitle")?;
    part.text("completeSubtitle")?;
    part.action("completeAction")?;
    part.text("completeActionLabel")?;
    part.confirm()?;
    let Some(steps) = comp.get("steps").and_then(Value::as_array).filter(|steps| !steps.is_empty()) else {
        bail!("{at} (CardDeck) requires non-empty \"steps\" array.");
    };
    if steps.len() > 12 {
        bail!("{at} (CardDeck) allows at most 12 steps.");
    }
    let mut seen: Vec<&str> = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let here = format!("{at}.steps[{index}]");
        let Value::Object(step) = step else { bail!("{here} must be an object.") };
        for key in keys(step) {
            if !["id", "label", "icon", "subtitle", "status", "skippable", "child"].contains(&key.as_str()) {
                bail!("{here} has unknown property \"{key}\".");
            }
        }
        let Some(id) = step.get("id").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty()) else {
            bail!("{here} requires non-empty string \"id\".");
        };
        if seen.contains(&id) {
            bail!("{here} duplicate step id \"{id}\".");
        }
        seen.push(id);
        let Some(label) = step.get("label") else { bail!("{here} requires \"label\".") };
        validate_dynamic(label, "string", &format!("{here}.label"))?;
        for key in ["icon", "subtitle", "status"] {
            if let Some(value) = step.get(key) {
                validate_dynamic(value, "string", &format!("{here}.{key}"))?;
            }
        }
        if let Some(skippable) = step.get("skippable") {
            validate_dynamic(skippable, "boolean", &format!("{here}.skippable"))?;
        }
        if !step.get("child").is_some_and(non_blank) {
            bail!("{here} requires non-empty component ID \"child\".");
        }
    }
    Ok(())
}

fn hero_artifact(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    if !comp.get("variant").is_some_and(|variant| one_of(variant, A2UI_HERO_VARIANTS)) {
        bail!("{at} (HeroArtifact) invalid variant \"{}\". Expected one of: {}.", show(comp.get("variant")), A2UI_HERO_VARIANTS.join(", "));
    }
    if let Some(tone) = comp.get("tone")
        && !one_of(tone, A2UI_HERO_TONES)
    {
        bail!("{at} (HeroArtifact) invalid tone \"{}\". Expected one of: {}.", js::string(tone), A2UI_HERO_TONES.join(", "));
    }
    for key in ["eyebrow", "meta", "title", "subtitle", "value", "delta", "badge"] {
        part.text(key)?;
    }
    if let Some(tone) = comp.get("badgeTone")
        && !is_tone(Some(tone))
    {
        bail!("{at} (HeroArtifact) invalid badgeTone \"{}\".", js::string(tone));
    }
    part.text("icon")?;
    part.dynamic("additions", "number")?;
    part.dynamic("deletions", "number")?;
    part.dynamic("items", "array")
}

fn option_list(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    if comp.get("presentation").is_some_and(|presentation| !one_of(presentation, &["inline", "sheet"])) {
        bail!("{at} (OptionList) presentation must be \"inline\" or \"sheet\".");
    }
    part.text("title")?;
    part.text("subtitle")?;
    part.component_id("trigger")?;
    part.text("triggerLabel")?;
    part.text("triggerLabelTemplate")?;
    if comp.get("triggerVariant").is_some_and(|variant| !one_of(variant, &["button", "row"])) {
        bail!("{at} (OptionList) triggerVariant must be \"button\" or \"row\".");
    }
    part.text("confirmLabel")?;
    part.text("confirmLabelTemplate")?;
    part.required("options")?;
    part.dynamic("options", "array")?;
    part.text("selected")?;
    part.json_pointer("labelPath")?;
    part.dynamic("completeStep", "boolean")?;
    part.confirm()?;
    part.action("action")
}

fn collapsible(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    part.required("label")?;
    part.text("label")?;
    part.text("expandedLabel")?;
    part.dynamic("defaultOpen", "boolean")?;
    part.json_pointer("openPath")?;
    if let Some(variant) = comp.get("variant")
        && !one_of(variant, A2UI_COLLAPSIBLE_VARIANTS)
    {
        bail!("{at} (Collapsible) invalid variant \"{}\". Expected one of: {}.", js::string(variant), A2UI_COLLAPSIBLE_VARIANTS.join(", "));
    }
    if !comp.contains_key("child") && !comp.contains_key("children") {
        bail!("{at} (Collapsible) requires \"child\" or \"children\".");
    }
    part.component_id("child")?;
    if let Some(children) = comp.get("children") {
        validate_child_list(children, &format!("{at}.children"))?;
    }
    Ok(())
}

fn banner(part: &Part) -> Result<()> {
    let Part { comp, at, .. } = part;
    if let Some(tone) = comp.get("tone")
        && !one_of(tone, A2UI_BANNER_TONES)
    {
        bail!("{at} (Banner) invalid tone \"{}\". Expected one of: {}.", js::string(tone), A2UI_BANNER_TONES.join(", "));
    }
    part.text("heroValue")?;
    part.text("heroSubtitle")?;
    if let Some(stats) = comp.get("stats") {
        match stats {
            _ if is_binding(stats) => validate_dynamic(stats, "any", &format!("{at}.stats"))?,
            Value::Array(stats) => {
                if stats.len() > 3 {
                    bail!("{at} (Banner) stats allows at most 3 items.");
                }
                for (index, stat) in stats.iter().enumerate() {
                    let here = format!("{at}.stats[{index}]");
                    let Value::Object(stat) = stat else { bail!("{here} must be an object.") };
                    for key in keys(stat) {
                        if key != "value" && key != "label" {
                            bail!("{here} has unknown property \"{key}\".");
                        }
                    }
                    let Some(value) = stat.get("value") else { bail!("{here} requires \"value\".") };
                    let Some(label) = stat.get("label") else { bail!("{here} requires \"label\".") };
                    validate_dynamic(value, "string", &format!("{here}.value"))?;
                    validate_dynamic(label, "string", &format!("{here}.label"))?;
                }
            }
            _ => bail!("{at} (Banner) stats must be an array (max 3) or dynamic binding."),
        }
    }
    if let Some(segments) = comp.get("segments") {
        match segments {
            _ if is_binding(segments) => validate_dynamic(segments, "any", &format!("{at}.segments"))?,
            Value::Array(segments) => {
                if segments.len() > 32 {
                    bail!("{at} (Banner) segments allows at most 32 items.");
                }
                for (index, segment) in segments.iter().enumerate() {
                    let here = format!("{at}.segments[{index}]");
                    let Value::Object(segment) = segment else { bail!("{here} must be an object.") };
                    for key in keys(segment) {
                        if !["startPct", "widthPct", "tone", "label"].contains(&key.as_str()) {
                            bail!("{here} has unknown property \"{key}\".");
                        }
                    }
                    if !number_between(segment.get("startPct"), 0.0, 100.0) {
                        bail!("{here}.startPct must be a finite number between 0 and 100.");
                    }
                    if !number_between(segment.get("widthPct"), 0.0, 100.0) {
                        bail!("{here}.widthPct must be a finite number between 0 and 100.");
                    }
                    if !segment.get("tone").is_some_and(|tone| one_of(tone, A2UI_BANNER_SEGMENT_TONES)) {
                        bail!("{here}.tone invalid \"{}\". Expected one of: {}.", show(segment.get("tone")), A2UI_BANNER_SEGMENT_TONES.join(", "));
                    }
                    if let Some(label) = segment.get("label") {
                        validate_dynamic(label, "string", &format!("{here}.label"))?;
                    }
                }
            }
            _ => bail!("{at} (Banner) segments must be an array or dynamic binding."),
        }
    }
    part.dynamic("axisLabels", "stringList")
}

fn question_card(part: &Part) -> Result<()> {
    let at = part.at;
    let questions = part.required("questions")?;
    match questions {
        _ if is_binding(questions) => validate_dynamic(questions, "any", &format!("{at}.questions"))?,
        Value::Array(questions) => {
            if questions.is_empty() || questions.len() > 12 {
                bail!("{at} (QuestionCard) questions must contain 1 to 12 items.");
            }
            let mut seen: Vec<&str> = Vec::new();
            for (index, question) in questions.iter().enumerate() {
                question_item(question, &format!("{at}.questions[{index}]"), &mut seen)?;
            }
        }
        _ => bail!("{at} (QuestionCard) questions must be an array (1-12 items) or dynamic binding."),
    }
    part.dynamic("activeIndex", "number")?;
    part.json_pointer("answersPath")?;
    part.text("status")?;
    part.dynamic("allowSkip", "boolean")?;
    part.dynamic("allowDismiss", "boolean")?;
    for key in ["backLabel", "skipLabel", "continueLabel", "submitLabel", "submittedTitle", "submittedSubtitle"] {
        part.text(key)?;
    }
    part.action("submitAction")?;
    part.action("dismissAction")?;
    part.confirm()
}

fn question_item<'a>(question: &'a Value, here: &str, seen: &mut Vec<&'a str>) -> Result<()> {
    let Value::Object(question) = question else { bail!("{here} must be an object.") };
    for key in keys(question) {
        if !["id", "prompt", "description", "options", "allowCustom", "customPlaceholder", "skippable"].contains(&key.as_str()) {
            bail!("{here} has unknown property \"{key}\".");
        }
    }
    let Some(id) = question.get("id").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty()) else {
        bail!("{here}.id must be a non-empty string.");
    };
    if seen.contains(&id) {
        bail!("{here}.id \"{id}\" is duplicated.");
    }
    seen.push(id);
    let Some(prompt) = question.get("prompt") else { bail!("{here} requires \"prompt\".") };
    validate_dynamic(prompt, "string", &format!("{here}.prompt"))?;
    if let Some(description) = question.get("description") {
        validate_dynamic(description, "string", &format!("{here}.description"))?;
    }
    if question.get("allowCustom").is_some_and(|value| !value.is_boolean()) {
        bail!("{here}.allowCustom must be a boolean.");
    }
    if let Some(placeholder) = question.get("customPlaceholder") {
        validate_dynamic(placeholder, "string", &format!("{here}.customPlaceholder"))?;
    }
    if question.get("skippable").is_some_and(|value| !value.is_boolean()) {
        bail!("{here}.skippable must be a boolean.");
    }
    let Some(options) = question.get("options").and_then(Value::as_array).filter(|options| (1..=9).contains(&options.len())) else {
        bail!("{here}.options must be an array of 1 to 9 options.");
    };
    let mut seen_options: Vec<&str> = Vec::new();
    for (index, option) in options.iter().enumerate() {
        let at = format!("{here}.options[{index}]");
        let Value::Object(option) = option else { bail!("{at} must be an object.") };
        for key in keys(option) {
            if !["id", "label", "description", "badge"].contains(&key.as_str()) {
                bail!("{at} has unknown property \"{key}\".");
            }
        }
        let Some(id) = option.get("id").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty()) else {
            bail!("{at}.id must be a non-empty string.");
        };
        if seen_options.contains(&id) {
            bail!("{at}.id \"{id}\" is duplicated.");
        }
        seen_options.push(id);
        let Some(label) = option.get("label") else { bail!("{at} requires \"label\".") };
        validate_dynamic(label, "string", &format!("{at}.label"))?;
        for key in ["description", "badge"] {
            if let Some(value) = option.get(key) {
                validate_dynamic(value, "string", &format!("{at}.{key}"))?;
            }
        }
    }
    Ok(())
}
