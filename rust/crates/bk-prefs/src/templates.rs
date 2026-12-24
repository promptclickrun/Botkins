//! Bot templates the person saves or receives (desktop/templates.mjs). A template is a bot's setup
//! without its history: name, role, about text, instructions, look and any portable bundled skills
//! and routines.

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::rules::text_field;
use bk_state::{Doc, State};
use regex::Regex;

use crate::{
    fields::{instructions_field, summary_field},
    looks::clean_look,
    template_bundle::{current_bot_bundle, stored_bundle, template_bundle, template_file_bundle, template_requires},
    util::{given, integer},
};

/// The format a template file is written in.
pub const FORMAT: &str = "botkins.bot-template";
/// An imported file may have been written before the app was renamed.
pub const FORMATS: [&str; 2] = [FORMAT, "commander.bot-template"];
/// The most a template file holds.
pub const MAX_FILE: usize = 256 * 1024;
/// The most templates a person keeps.
pub const MAX_TEMPLATES: usize = 200;

fn checked_fields(data: &Value, bundle: Option<Value>, requires: Option<Value>) -> Result<Map> {
    if !data.is_object() {
        refuse!("This isn't a bot template.");
    }
    let look = clean_look(data.at("look"));
    let mut out = Map::new();
    out.insert("name".into(), text_field(data.at("name"), 48, "template name")?.into());
    out.insert("role".into(), text_field(data.at("role"), 90, "role")?.into());
    out.insert("summary".into(), if data.truthy("summary") { summary_field(data.at("summary"))?.into() } else { Value::from("") });
    out.insert("instructions".into(), instructions_field(data.at("instructions"))?.into());
    for (key, value) in [("look", look), ("bundle", bundle), ("requires", requires)] {
        if let Some(value) = value {
            out.insert(key.into(), value);
        }
    }
    Ok(out)
}

/// Checks a template's fields. The look keeps its eyes and custom colors. A look the app can't draw
/// is dropped rather than failing the template, and so is `avatar`, the silhouette an earlier
/// version saved.
pub fn template_fields(data: &Value) -> Result<Map> {
    // A format version 3 template (a marketplace's `templates`) keeps its `requires` and its routines' `active`.
    let wants = given(data, "requires");
    let v3 = integer(data.at("version")) == Some(3) || wants.is_some();
    let bundle = template_bundle(given(data, "bundle"), v3)?;
    let requires = match wants {
        Some(wants) if v3 => Some(template_requires(wants)?),
        _ => None,
    };
    checked_fields(data, bundle, requires)
}

/// The file someone else can import.
pub fn template_file(template: &Value) -> Result<Value> {
    let bundle = template_bundle(given(template, "bundle"), false)?;
    let mut out = json!({"format": FORMAT, "version": if bundle.is_some() { 2 } else { 1 }, "name": template.at("name"), "role": template.at("role")});
    if template.truthy("summary") {
        out.put("summary", template.at("summary").clone());
    }
    out.put("instructions", template.at("instructions").clone());
    if template.truthy("look") {
        out.put("look", template.at("look").clone());
    }
    if let Some(bundle) = bundle {
        out.put("bundle", bundle);
    }
    Ok(out)
}

/// Reads a shared template file's text, refusing anything that isn't one. `versions` are the format
/// versions taken: a marketplace's `agents` takes 1 and 2, its `templates` takes 3.
pub fn parse_template_file(text: &str, versions: &[i64]) -> Result<Map> {
    if text.len() > MAX_FILE {
        refuse!("That file is too large to be a bot template.");
    }
    let Ok(data) = serde_json::from_str::<Value>(text) else { refuse!("That file isn't a bot template. Templates are .json files exported from Botkins.") };
    if !data.at("format").as_str().is_some_and(|format| FORMATS.contains(&format)) {
        refuse!("That file isn't a Botkins bot template.");
    }
    let bundle = template_file_bundle(&data, versions)?;
    let requires = match given(&data, "requires") {
        Some(wants) if integer(data.at("version")) == Some(3) => Some(template_requires(wants)?),
        _ => None,
    };
    checked_fields(&data, bundle, requires)
}

/// The versions a template file may have.
pub const ALL_VERSIONS: [i64; 3] = [1, 2, 3];

/// The saved templates.
pub fn all(state: &State) -> &[Value] {
    state.key("templates").as_array().map_or(&[], Vec::as_slice)
}

/// A saved template, or the sentence that says it is gone.
pub fn get<'a>(state: &'a State, id: &str) -> Result<&'a Value> {
    match all(state).iter().find(|template| template.text("id") == Some(id)) {
        Some(template) => Ok(template),
        None => refuse!("This template no longer exists."),
    }
}

/// Saves a template at the front of the list and gives its id.
pub fn add(state: &mut State, fields: Map, source: &str, from: Option<&str>, id: String, now: i64) -> Result<String> {
    if all(state).len() >= MAX_TEMPLATES {
        refuse!("You have 200 templates. Delete some before adding more.");
    }
    let mut template = Map::new();
    template.insert("id".into(), id.clone().into());
    template.extend(fields);
    template.insert("source".into(), source.into());
    if let Some(from) = from.filter(|from| !from.is_empty()) {
        template.insert("from".into(), from.into());
    }
    template.insert("createdAt".into(), now.into());
    let held = state.key_mut("templates");
    if !held.is_array() {
        *held = Value::Array(Vec::new());
    }
    held.list_mut_front(Value::Object(template));
    Ok(id)
}

trait Front {
    fn list_mut_front(&mut self, value: Value);
}

impl Front for Value {
    fn list_mut_front(&mut self, value: Value) {
        if let Some(list) = self.as_array_mut() {
            list.insert(0, value);
        }
    }
}

/// A bot's setup as the fields of a template, under `name` when one is given.
pub fn fields_from_bot(state: &State, bot_id: &str, name: Option<&Value>) -> Result<Map> {
    let bot = bk_core::rules::bot(state, bot_id)?;
    let named = match name {
        Some(Value::String(name)) => Some(js::trim(name).to_owned()).filter(|name| !name.is_empty()),
        Some(Value::Null) | None => None,
        Some(_) => refuse!("name?.trim is not a function"),
    };
    let mut data = bot.to_map();
    data.insert("name".into(), named.unwrap_or_else(|| bot.name.clone()).into());
    data.shift_remove("bundle");
    if let Some(bundle) = current_bot_bundle(bot, state.chats(), "owner")? {
        data.insert("bundle".into(), bundle);
    }
    template_fields(&Value::Object(data))
}

/// Saves a bot's setup as a template.
pub fn save_from_bot(state: &mut State, bot_id: &str, name: Option<&Value>, id: String, now: i64) -> Result<String> {
    let fields = fields_from_bot(state, bot_id, name)?;
    add(state, fields, "saved", None, id, now)
}

/// Renames a saved template.
pub fn rename(state: &mut State, id: &str, name: &Value) -> Result<()> {
    get(state, id)?;
    let name = text_field(name, 48, "template name")?;
    if let Some(template) = state.key_mut("templates").as_array_mut().and_then(|list| list.iter_mut().find(|template| template.text("id") == Some(id))) {
        template.put("name", name);
    }
    Ok(())
}

/// Deletes a saved template.
pub fn remove(state: &mut State, id: &str) -> Result<()> {
    get(state, id)?;
    if let Some(list) = state.key_mut("templates").as_array_mut() {
        list.retain(|template| template.text("id") != Some(id));
    }
    Ok(())
}

static UNSAFE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[\\/:*?"<>|\x00-\x1f]+"#).unwrap_or_else(|_| unreachable!("a fixed pattern")));

/// A template, or a bot as a template, as the text of its file, with a name to save it under:
/// `{name, text}`. For a window that can't show a save dialog (a phone, another computer).
pub fn export_text(state: &State, template_id: Option<&Value>, bot_id: Option<&Value>) -> Result<Value> {
    let fields = match template_id.filter(|id| bk_base::json::truthy(id)) {
        Some(id) => get(state, &js::string(id))?.clone(),
        None => Value::Object(fields_from_bot(state, &js::string(bot_id.unwrap_or(&Value::Null)), None)?),
    };
    let spaced = UNSAFE_NAME.replace_all(fields.text("name").unwrap_or_default(), " ");
    let words: Vec<&str> = spaced.split(js::is_space).filter(|word| !word.is_empty()).collect();
    let name = if words.is_empty() { "Bot template".to_owned() } else { words.join(" ") };
    let text = js::stringify_indented(&template_file(&fields)?, 2) + "\n";
    Ok(json!({"name": format!("{name}.json"), "text": text}))
}

/// Imports a template from the text of a file someone shared: `{name?, text}`. Its instructions are
/// someone else's words, so the person reviews them before creating a bot.
pub fn import_text(state: &mut State, input: &Value, id: String, now: i64) -> Result<String> {
    let Some(text) = input.text("text").filter(|text| !js::trim(text).is_empty()) else { refuse!("That file is empty.") };
    if text.len() > MAX_FILE {
        refuse!("That file is too large to be a bot template.");
    }
    let from = input.text("name").map(js::trim).filter(|name| !name.is_empty()).map(|name| {
        let last = name.rsplit(['\\', '/']).next().unwrap_or_default();
        js::head(last, 120).to_owned()
    });
    let mut fields = parse_template_file(text, &ALL_VERSIONS)?;
    let requires = fields.shift_remove("requires");
    let bundle = fields.shift_remove("bundle");
    // What a version 3 template requires resolves only against the marketplace that lists it.
    if requires.is_some() {
        refuse!("This template needs skills, packs or plugins from its marketplace. Add it from Marketplace › Bots instead.");
    }
    if let Some(kept) = stored_bundle(bundle) {
        fields.insert("bundle".into(), kept);
    }
    add(state, fields, "imported", from.as_deref(), id, now)
}
