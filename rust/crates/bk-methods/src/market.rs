//! The marketplace, app and image calls: agent templates, Pi packages, Composio apps, MCP App views,
//! the apps catalog and its accounts, marketplace version 2, signed recipes, Claude artifacts, image
//! generation and the continuity upkeep inspector. Each is cut to its shape; the computer checks every
//! value again. It follows `marketArgs` and its neighbours in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, boolean, g, is_integer, json_len, len, nullish, number, obj, plain, refusal, s, text, whole, yes};
use crate::checks::{clean, plugin_text, re};
use crate::methods::{
    AGENT_METHODS, CLAUDE_ARTIFACT_METHODS, COMPOSIO_METHODS, IMAGE_METHODS, MARKET_V2_METHODS, MCP_APP_METHODS, PI_PACKAGE_METHODS, RECIPE_MARKET_METHODS,
    UPKEEP_METHODS, plugin_limits,
};
use crate::plugins::{plugin_bots, unique};

static APP_SLUG: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9_]{1,64}$"));
static CARD_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{1,80}$"));
static PI_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$"));
static PI_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9][0-9A-Za-z.+-]*$"));
static APPROVAL_ID: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[0-9a-f-]{8,64}$"));
static ACCOUNT_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9a-f-]{36}$"));
static CATALOG_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,47}$"));
static KEY_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9_-]{1,40}$"));
static COMMIT: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-f0-9]{40}$"));
static RECIPE_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,31}/[a-z0-9][a-z0-9-]{0,47}$"));
static RECIPE_SEMVER: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,32})?$"));
static REVIEW_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"^rvw_[A-Za-z0-9_-]{8,120}$"));
static UPKEEP_BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));

/// `CARD_ID.test(value ?? "")`: the pattern is tested on the text JavaScript makes of anything.
fn card_id(value: A) -> bool {
    CARD_ID.is_match(&value.filter(|value| !value.is_null()).map_or_else(String::new, js::string))
}

/// A text that fits the pattern.
fn fits(pattern: &Regex, value: A) -> bool {
    text(value).is_some_and(|value| pattern.is_match(value))
}

/// Copies the fields of `given` the way `{ ...(x !== undefined && { k: x }) }` does.
fn copy_present(out: &mut Map, given: A, keys: &[&str]) {
    for key in keys {
        if let Some(value) = g(given, key) {
            out.insert((*key).to_owned(), value.clone());
        }
    }
}

/// The arguments of an agent template call, a Pi package call or a Composio call, or nothing when `method` is not one.
pub fn market_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !AGENT_METHODS.contains(&method) && !PI_PACKAGE_METHODS.contains(&method) && !COMPOSIO_METHODS.contains(&method) {
        return Ok(None);
    }
    let first = arg(args, 0);
    Ok(Some(match method {
        "piPackages.list" => Vec::new(),
        "piPackages.setEnabled" | "piPackages.remove" => {
            if !text(first).is_some_and(|name| len(name) <= 214 && PI_NAME.is_match(name)) {
                return Err(refusal("Choose an installed Pi package."));
            }
            if !text(arg(args, 1)).is_some_and(|version| len(version) <= 256 && PI_VERSION.is_match(version)) {
                return Err(refusal("Name the exact installed version."));
            }
            if method == "piPackages.remove" {
                return Ok(Some(vec![args[0].clone(), args[1].clone()]));
            }
            let Some(on) = boolean(arg(args, 2)) else { return Err(refusal("Choose on or off.")) };
            vec![args[0].clone(), args[1].clone(), Value::Bool(on)]
        }
        "agents.browse" => {
            let query = if plain(first) { first } else { None };
            if let Some(words) = g(query, "query")
                && words.as_str().is_none_or(|words| len(words) > plugin_limits::QUERY)
            {
                return Err(refusal("That search is too long."));
            }
            for key in ["category", "marketplace"] {
                if g(query, key).is_some() && !plugin_text(g(query, key), plugin_limits::ID) {
                    return Err(refusal("That list can't be shown."));
                }
            }
            let words = text(g(query, "query")).map_or("", js::trim);
            let mut out = Map::new();
            if !words.is_empty() {
                out.insert("query".into(), s(words));
            }
            copy_present(&mut out, query, &["category", "marketplace"]);
            vec![Value::Object(out)]
        }
        "agents.template" => {
            if !plugin_text(first, plugin_limits::ID) {
                return Err(refusal("That template can't be found."));
            }
            if number(arg(args, 1)) == Some(2.0) { vec![args[0].clone(), Value::from(2)] } else { vec![args[0].clone()] }
        }
        // `{ fresh: true }`: the person asked for the list again, so the computer asks the server now.
        "composio.catalog" => {
            if plain(first) && yes(g(first, "fresh")) {
                vec![obj([("fresh", Value::Bool(true))])]
            } else {
                Vec::new()
            }
        }
        "composio.connected" => Vec::new(),
        "composio.accounts" => {
            let slugs = first.and_then(Value::as_array).filter(|slugs| slugs.len() <= 50 && slugs.iter().all(|slug| fits(&APP_SLUG, Some(slug))));
            let Some(slugs) = slugs else { return Err(refusal("Those apps can't be found.")) };
            vec![Value::Array(unique(slugs))]
        }
        "composio.connect" => {
            if !fits(&APP_SLUG, first) {
                return Err(refusal("That app can't be found."));
            }
            vec![args[0].clone()]
        }
        "composio.removeAccount" => {
            if !fits(&APP_SLUG, first) || !plugin_text(arg(args, 1), 200) {
                return Err(refusal("That account can't be found."));
            }
            vec![args[0].clone(), args[1].clone()]
        }
        "composio.cardOpen" | "composio.cardCheck" | "composio.cardDismiss" => {
            if !card_id(first) || !card_id(arg(args, 1)) {
                return Err(refusal("That card can't be found."));
            }
            vec![first.cloned().unwrap_or(Value::Null), arg(args, 1).cloned().unwrap_or(Value::Null)]
        }
        _ => return Ok(None),
    }))
}

/// The arguments of a call from an MCP App's view, cut to its shape, or nothing when `method` is not one.
pub fn mcp_app_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !MCP_APP_METHODS.contains(&method) {
        return Ok(None);
    }
    if !card_id(arg(args, 0)) || !card_id(arg(args, 1)) {
        return Err(refusal("That view can't be found."));
    }
    // `undefined` in a list is written as null when the call is sent on.
    let (chat_id, card) = (args[0].clone(), args[1].clone());
    Ok(Some(match method {
        "mcpApps.view" => vec![chat_id, card, obj([("html", Value::Bool(plain(arg(args, 2)) && yes(g(arg(args, 2), "html"))))])],
        "mcpApps.callTool" => {
            let name = arg(args, 2);
            if !text(name).is_some_and(|name| !name.is_empty() && len(name) <= 128) {
                return Err(refusal("Name the tool."));
            }
            let empty = Value::Object(Map::new());
            let input = arg(args, 3).unwrap_or(&empty);
            if !input.is_object() || json_len(input) > 200_000 {
                return Err(refusal("Those arguments can't be sent."));
            }
            let options = arg(args, 4);
            let approval = if plain(options) { text(g(options, "approvalId")).map(js::trim).filter(|id| APPROVAL_ID.is_match(id)) } else { None };
            let mut flags = Map::new();
            flags.insert("approved".into(), Value::Bool(plain(options) && yes(g(options, "approved"))));
            if let Some(approval) = approval {
                flags.insert("approvalId".into(), s(approval));
            }
            vec![chat_id, card, args[2].clone(), input.clone(), Value::Object(flags)]
        }
        "mcpApps.readResource" => {
            if !text(arg(args, 2)).is_some_and(|resource| !resource.is_empty() && len(resource) <= 2048) {
                return Err(refusal("That resource can't be read."));
            }
            vec![chat_id, card, args[2].clone()]
        }
        _ => return Ok(None),
    }))
}

/// The arguments of a direct apps catalog call, cut to its shape, or nothing when `method` is not one. A
/// key is a string a person typed; a saved credential's reference is refused here.
pub fn catalog_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if method == "mcpCatalog.list" {
        return Ok(Some(Vec::new()));
    }
    if method == "mcpCatalog.removeAccount" {
        if !fits(&ACCOUNT_ID, arg(args, 0)) {
            return Err(refusal("Choose an account."));
        }
        return Ok(Some(vec![args[0].clone()]));
    }
    if method == "mcpCatalog.addMail" {
        let (mail, password, options) = (arg(args, 0), arg(args, 1), arg(args, 2));
        if !plain(mail) {
            return Err(refusal("Enter the mail account's settings."));
        }
        let mut out = Map::new();
        for key in ["provider", "email", "username", "imap", "smtp", "label", "serverId"] {
            let Some(value) = g(mail, key).filter(|value| !value.is_null()) else { continue };
            if value.as_str().is_none_or(|value| len(value) > 300) {
                return Err(refusal("Check the mail account's settings."));
            }
            out.insert(key.into(), value.clone());
        }
        for key in ["starttls", "organize", "send"] {
            if let Some(value) = g(mail, key) {
                out.insert(key.into(), Value::Bool(yes(Some(value))));
            }
        }
        if let Some(bots) = g(mail, "bots") {
            out.insert("bots".into(), plugin_bots(Some(bots))?);
        }
        if !nullish(password) && text(password).is_none_or(|password| len(password) > 4000) {
            return Err(refusal("Type the password itself: a saved credential can't be used there."));
        }
        let shared = plain(options) && yes(g(options, "shared"));
        return Ok(Some(vec![Value::Object(out), if nullish(password) { Value::Null } else { args[1].clone() }, obj([("shared", Value::Bool(shared))])]));
    }
    if method != "mcpCatalog.add" {
        return Ok(None);
    }
    let (id, options) = (arg(args, 0), arg(args, 1));
    if !text(id).is_some_and(|id| CATALOG_ID.is_match(id)) {
        return Err(refusal("Choose an app from the catalog."));
    }
    let given = if plain(options) { options } else { None };
    let mut out = Map::new();
    if let Some(bots) = g(given, "bots") {
        out.insert("bots".into(), plugin_bots(Some(bots))?);
    }
    if let Some(keys) = g(given, "keys") {
        let Some(map) = keys.as_object().filter(|map| map.len() <= 8) else { return Err(refusal("Invalid keys.")) };
        for (name, value) in map {
            if !KEY_NAME.is_match(name) {
                return Err(refusal("Invalid keys."));
            }
            if value.as_str().is_none_or(|value| len(value) > 8000) {
                return Err(refusal("Type the key itself: a saved credential can't be used there."));
            }
        }
        out.insert("keys".into(), keys.clone());
    }
    if let Some(confirm) = g(given, "confirm") {
        if confirm.as_str().is_none_or(|confirm| len(confirm) > 400) {
            return Err(refusal("Confirm the command again."));
        }
        out.insert("confirm".into(), confirm.clone());
    }
    if let Some(shared) = g(given, "shared") {
        out.insert("shared".into(), Value::Bool(yes(Some(shared))));
    }
    if let Some(label) = g(given, "label") {
        if label.as_str().is_none_or(|label| len(label) > 60) {
            return Err(refusal("Name the account in up to 60 characters."));
        }
        out.insert("label".into(), label.clone());
    }
    Ok(Some(vec![args[0].clone(), Value::Object(out)]))
}

/// The calls of "marketplace-v2-v1", cut to their shape: a listing id, or a review's token and the choices made in it.
pub fn market_v2_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !MARKET_V2_METHODS.contains(&method) {
        return Ok(None);
    }
    if method == "market.catalog" {
        return Ok(Some(Vec::new()));
    }
    let first = arg(args, 0);
    if !plugin_text(first, plugin_limits::ID) {
        return Err(refusal("Choose a listing from the marketplace."));
    }
    if !method.ends_with("Install") {
        return Ok(Some(vec![args[0].clone()]));
    }
    let given = if plain(arg(args, 1)) { arg(args, 1) } else { None };
    let names = |value: &Value, what: &str| -> Result<Value> {
        let fine = value.as_array().is_some_and(|items| items.len() <= plugin_limits::BOTS && items.iter().all(|item| plugin_text(Some(item), 200)));
        if fine { Ok(value.clone()) } else { Err(refusal(&format!("Choose the {what}."))) }
    };
    let mut out = Map::new();
    if let Some(bots) = g(given, "bots") {
        out.insert("bots".into(), if bots.as_str() == Some("all") { s("all") } else { names(bots, "bots")? });
    }
    if let Some(replace) = g(given, "replace") {
        out.insert("replace".into(), names(replace, "skills to replace")?);
    }
    if let Some(routines) = g(given, "routines") {
        out.insert("routines".into(), names(routines, "routines to keep")?);
    }
    if let Some(commit) = g(given, "commit") {
        if !commit.as_str().is_some_and(|commit| COMMIT.is_match(commit)) {
            return Err(refusal("Review it again."));
        }
        out.insert("commit".into(), commit.clone());
    }
    if let Some(name) = g(given, "name") {
        if !plugin_text(Some(name), 48) {
            return Err(refusal("Give the bot a name of up to 48 characters."));
        }
        out.insert("name".into(), name.clone());
    }
    Ok(Some(vec![args[0].clone(), Value::Object(out)]))
}

/// A catalog version a phone names: a whole number from 1 to 1000.
fn catalog_version(value: &Value) -> Result<Value> {
    if whole(Some(value), 1.0, 1000.0) { Ok(value.clone()) } else { Err(refusal("Invalid catalog version.")) }
}

/// Signed Marketplace A2UI recipe calls ("a2ui-recipes-market-v1"), validated to their exact shapes.
pub fn recipe_market_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !RECIPE_MARKET_METHODS.contains(&method) {
        return Ok(None);
    }
    Ok(Some(match method {
        "market.recipeList" => {
            let opts = if plain(arg(args, 0)) { arg(args, 0) } else { None };
            let mut out = Map::new();
            if let Some(refresh) = g(opts, "refresh") {
                out.insert("refresh".into(), Value::Bool(yes(Some(refresh))));
            }
            if let Some(version) = g(opts, "clientCatalogVersion") {
                out.insert("clientCatalogVersion".into(), catalog_version(version)?);
            }
            vec![Value::Object(out)]
        }
        "market.recipePreview" => {
            let (id, version) = (arg(args, 0), arg(args, 1));
            if !fits(&RECIPE_ID, id) {
                return Err(refusal("Choose a recipe from the marketplace."));
            }
            if nullish(version) {
                return Ok(Some(vec![args[0].clone(), Value::Object(Map::new())]));
            }
            if let Some(version) = text(version) {
                if !RECIPE_SEMVER.is_match(version) {
                    return Err(refusal("Choose a valid recipe version."));
                }
                return Ok(Some(vec![args[0].clone(), obj([("version", s(version))])]));
            }
            if !plain(version) {
                return Err(refusal("Check the recipe preview request."));
            }
            let mut out = Map::new();
            if let Some(given) = g(version, "version") {
                if !fits(&RECIPE_SEMVER, Some(given)) {
                    return Err(refusal("Choose a valid recipe version."));
                }
                out.insert("version".into(), given.clone());
            }
            if let Some(given) = g(version, "clientCatalogVersion") {
                out.insert("clientCatalogVersion".into(), catalog_version(given)?);
            }
            vec![args[0].clone(), Value::Object(out)]
        }
        "market.recipeInstall" => {
            if !fits(&REVIEW_TOKEN, arg(args, 0)) {
                return Err(refusal("Preview the recipe again before installing."));
            }
            let given = if plain(arg(args, 1)) { arg(args, 1) } else { None };
            let mut out = Map::new();
            if let Some(host) = g(given, "expectedHostId") {
                if !plugin_text(Some(host), 128) {
                    return Err(refusal("Invalid target host."));
                }
                out.insert("expectedHostId".into(), host.clone());
            }
            vec![args[0].clone(), Value::Object(out)]
        }
        "market.recipeUninstall" => {
            if !fits(&RECIPE_ID, arg(args, 0)) {
                return Err(refusal("Choose an installed recipe to remove."));
            }
            vec![args[0].clone()]
        }
        _ => return Ok(None),
    }))
}

/// Claude artifact calls ("claude-artifacts-v1"), validated to their exact shapes.
pub fn claude_artifact_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !CLAUDE_ARTIFACT_METHODS.contains(&method) {
        return Ok(None);
    }
    Ok(Some(match method {
        "claudeArtifacts.status" => {
            if yes(arg(args, 0)) {
                vec![Value::Bool(true)]
            } else {
                Vec::new()
            }
        }
        "claudeArtifacts.setModel" => {
            if !matches!(text(arg(args, 0)), Some("haiku" | "sonnet" | "opus")) {
                return Err(refusal("Choose haiku, sonnet, or opus."));
            }
            vec![args[0].clone()]
        }
        "claudeArtifacts.setBotApproval" => {
            let Some(on) = boolean(arg(args, 1)).filter(|_| clean(arg(args, 0))) else { return Err(refusal("Choose a bot and on or off.")) };
            vec![args[0].clone(), Value::Bool(on)]
        }
        "claudeArtifacts.revokeBotApproval" => {
            if !clean(arg(args, 0)) {
                return Err(refusal("Choose a bot."));
            }
            vec![args[0].clone()]
        }
        _ => return Ok(None),
    }))
}

const IMAGE_PROVIDERS: [&str; 8] = ["openai", "chatgpt", "foundry", "gemini", "fal", "compatible", "a1111", "comfyui"];
const IMAGE_KEYED: [&str; 4] = ["openai", "gemini", "fal", "compatible"];
const IMAGE_ASPECTS: [&str; 5] = ["1:1", "3:2", "2:3", "16:9", "9:16"];

/// A map of image provider ids to a text (or null, to clear it), at most `max` long.
fn image_map(value: A, ids: &[&str], max: usize) -> Result<Option<Value>> {
    let Some(value) = value else { return Ok(None) };
    let Some(map) = value.as_object() else { return Err(refusal("Give the providers as a map.")) };
    for (id, item) in map {
        if !ids.contains(&id.as_str()) {
            return Err(refusal("Unknown image provider."));
        }
        if !item.is_null() && item.as_str().is_none_or(|item| len(item) > max) {
            return Err(refusal(&format!("Each value is a text of at most {max} characters, or null.")));
        }
    }
    Ok(Some(value.clone()))
}

/// Image generation calls ("image-gen-v1"), validated to their exact shapes. The computer checks each value again.
pub fn image_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !IMAGE_METHODS.contains(&method) {
        return Ok(None);
    }
    Ok(Some(match method {
        "images.settings" => {
            if yes(arg(args, 0)) {
                vec![Value::Bool(true)]
            } else {
                Vec::new()
            }
        }
        "images.set" => {
            let Some(patch) = arg(args, 0).and_then(Value::as_object) else { return Err(refusal("Give the image settings to change.")) };
            if patch.keys().any(|key| !["provider", "aspect", "models", "servers", "foundryRoute"].contains(&key.as_str())) {
                return Err(refusal("Image settings don't take that."));
            }
            let mut out = Map::new();
            if let Some(provider) = patch.get("provider") {
                if !provider.is_null() && !provider.as_str().is_some_and(|provider| IMAGE_PROVIDERS.contains(&provider)) {
                    return Err(refusal("Choose an image provider."));
                }
                out.insert("provider".into(), provider.clone());
            }
            if let Some(aspect) = patch.get("aspect") {
                if !aspect.as_str().is_some_and(|aspect| IMAGE_ASPECTS.contains(&aspect)) {
                    return Err(refusal("Choose a shape."));
                }
                out.insert("aspect".into(), aspect.clone());
            }
            if let Some(route) = patch.get("foundryRoute") {
                if !route.as_str().is_some_and(|route| ["auto", "images", "mai"].contains(&route)) {
                    return Err(refusal("Choose auto, images or mai."));
                }
                out.insert("foundryRoute".into(), route.clone());
            }
            if let Some(models) = image_map(patch.get("models"), &IMAGE_PROVIDERS, 160)? {
                out.insert("models".into(), models);
            }
            if let Some(servers) = image_map(patch.get("servers"), &["compatible", "a1111", "comfyui"], 300)? {
                out.insert("servers".into(), servers);
            }
            vec![Value::Object(out)]
        }
        // The key is an argument inside the sealed session; nothing logs it and no answer holds it.
        "images.setKey" => {
            if !text(arg(args, 0)).is_some_and(|provider| IMAGE_KEYED.contains(&provider)) {
                return Err(refusal("That provider takes no key here."));
            }
            let key = arg(args, 1);
            if key != Some(&Value::Null) && !text(key).is_some_and(|key| !js::trim(key).is_empty() && len(key) <= 8000) {
                return Err(refusal("Paste the key, or remove it."));
            }
            vec![args[0].clone(), key.cloned().unwrap_or(Value::Null)]
        }
        "images.test" => Vec::new(),
        "images.retry" => {
            if !clean(arg(args, 0)) || !clean(arg(args, 1)) || !clean(arg(args, 2)) {
                return Err(refusal("Choose the picture to make again."));
            }
            vec![args[0].clone(), args[1].clone(), args[2].clone()]
        }
        _ => return Ok(None),
    }))
}

/// An id of the upkeep inspector: nothing, or text of at most 160 characters on one line, trimmed.
fn upkeep_id(value: A) -> Result<Option<String>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    let fine = text(value).filter(|value| len(js::trim(value)) <= 160 && !UPKEEP_BREAK.is_match(value));
    let Some(value) = fine else { return Err(refusal("Invalid id.")) };
    Ok(Some(js::trim(value).to_owned()))
}

/// Background continuity upkeep inspector calls ("upkeep-v1"), validated to bounded shapes.
pub fn upkeep_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !UPKEEP_METHODS.contains(&method) {
        return Ok(None);
    }
    Ok(Some(match method {
        "upkeepRuns" => {
            let bot = upkeep_id(arg(args, 0))?;
            let limit = arg(args, 1).filter(|limit| !limit.is_null());
            if let Some(limit) = limit {
                if !is_integer(Some(limit)) || !whole(Some(limit), 1.0, 200.0) {
                    return Err(refusal("Limit must be an integer between 1 and 200."));
                }
                return Ok(Some(vec![bot.map_or(Value::Null, Value::String), limit.clone()]));
            }
            bot.filter(|bot| !bot.is_empty()).map(Value::String).into_iter().collect()
        }
        "upkeepUndo" => {
            let Some(promote) = upkeep_id(arg(args, 0))?.filter(|id| !id.is_empty()) else { return Err(refusal("Give the promoteId to undo.")) };
            vec![Value::String(promote)]
        }
        "upkeepStop" => upkeep_id(arg(args, 0))?.filter(|bot| !bot.is_empty()).map(Value::String).into_iter().collect(),
        _ => return Ok(None),
    }))
}
