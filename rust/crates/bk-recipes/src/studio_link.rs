//! Links that open a recipe in Card Studio (`recipe-link.mjs`): `botkins://recipe/import#<base64url>`
//! carries a recipe's file, `botkins://recipe/design#<base64url>` a request to design one. Only a
//! notification crosses the event channel; the main window claims the pending link once.

use std::sync::LazyLock;

use base64::Engine as _;
use bk_a2ui::surface::{ApplyMeta, ApplyOptions, apply_a2ui_messages};
use bk_base::{Json, Result, Value, js, refuse};
use regex::Regex;
use serde_json::json;

use crate::{
    recipe::{ExpandOptions, LIMITS, expand_recipe_to_a2ui_messages, parse_recipe_json_strict},
    util::js_regex,
};

static LINK: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^botkins://recipe/(?:import|design)(?:#|$)", false));
static STUDIO: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^botkins://recipe/(import|design)#([A-Za-z0-9_-]+)$", false));

/// The first of the command line's arguments that is a Studio link.
pub fn recipe_link_from(argv: &[String]) -> Option<&str> {
    argv.iter().map(String::as_str).find(|value| LINK.is_match(value))
}

fn invalid() -> bk_base::Error {
    bk_base::Error::new("Invalid Studio link. Open the original .recipe.json file instead.")
}

/// What a Studio link holds, drawn: `{ raw, surface, title, id }`, and for a design request the
/// `prompt` too.
pub fn studio_link(url: &str) -> Result<Value> {
    let limit = LIMITS.max_recipe_bytes;
    if js::len(url) > 4 * limit.div_ceil(3) + 32 {
        return Err(invalid());
    }
    let Some(found) = STUDIO.captures(url) else { return Err(invalid()) };
    let (kind, payload) = (&found[1], &found[2]);
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).map_err(|_| invalid())?;
    if bytes.len() > limit || base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes) != payload {
        return Err(invalid());
    }
    let text = String::from_utf8(bytes).map_err(|_| bk_base::Error::new("The encoded data was not valid for encoding utf-8"))?;
    let raw = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if kind == "import" {
        return studio_preview(raw);
    }
    let Ok(value) = parse_recipe_json_strict(raw) else { return Err(invalid()) };
    let prompt = value.text("prompt").filter(|prompt| !js::trim(prompt).is_empty());
    let recipe = value.get("recipe").filter(|recipe| recipe.is_object());
    let (Some(prompt), Some(recipe)) = (prompt, recipe) else { return Err(invalid()) };
    if value.as_object().is_none_or(|fields| fields.len() != 2) {
        return Err(invalid());
    }
    let mut preview = studio_preview(&js::stringify(recipe))?;
    if let Some(fields) = preview.as_object_mut() {
        fields.insert("prompt".into(), json!(prompt));
    }
    Ok(preview)
}

/// A recipe's file drawn from its own sample data in a card of its own. No remote host receives a
/// draft until its owner chooses to check it there.
pub fn studio_preview(raw: &str) -> Result<Value> {
    let value = match parse_recipe_json_strict(raw) {
        Ok(value) if bk_base::json::truthy(&value) => value,
        _ => refuse!("Invalid recipe JSON."),
    };
    let options = ExpandOptions { surface_id: "studio-preview".into(), ..ExpandOptions::default() };
    let expanded = expand_recipe_to_a2ui_messages(&value, value.get("sampleData").unwrap_or(&Value::Null), &options)?;
    let applied = apply_a2ui_messages(&[], &Value::Array(expanded.messages), &ApplyMeta::default(), &ApplyOptions::default())?;
    let Some((_, surface)) = applied.surfaces.into_iter().find(|(id, _)| *id == expanded.surface_id) else { refuse!("Could not preview this recipe.") };
    Ok(json!({ "raw": raw, "surface": surface, "title": value.get("title"), "id": value.get("id") }))
}
