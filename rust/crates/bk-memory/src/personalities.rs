//! The library of personalities (`personalities.json`): voices the person saves, installs from the
//! market and gives to a bot, which writes them to its `PERSONALITY.md`. Follows `personalities.mjs`.
//! The library is never in a snapshot, an export or a model's context.

use std::{fs, io::Read as _, path::PathBuf, sync::LazyLock};

use bk_base::{Json, JsonMut, Map, Value, js, json::json};
use regex::Regex;

use crate::{
    files::Failure,
    ground::{Ground, Neighbours},
    profile_files::{PROFILE_CONFLICT, read_profile, write_profile},
};

const FILE: &str = "PERSONALITY.md";
const DAMAGED: &str = "The personality library is damaged. Restore it from a backup before editing.";
const NOT_REGULAR: &str = "Use a regular file for the personality library.";

static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").expect("a fixed pattern"));

/// A personality a person looked at in the market, which they now install.
#[derive(Clone, Debug)]
pub struct Review {
    pub kind: String,
    pub bot_id: String,
    /// `{id, version, name, …}`.
    pub source: Value,
    pub text: String,
    /// The bot's text when it was looked at.
    pub current: String,
}

/// The market, for installing: reviews it holds until they are used.
pub trait Market: Send + Sync {
    /// The review a token stands for.
    fn recall(&self, _token: &Value) -> Result<Review, Failure> {
        Err("Review this personality again for the selected bot.".to_owned())
    }

    /// Lets a used token go.
    fn forget(&self, _token: &Value) {}
}

/// A host with no market.
pub struct NoMarket;

impl Market for NoMarket {}

fn store_path(ws: &dyn Ground) -> PathBuf {
    ws.dir().join("personalities.json")
}

fn current_text(ws: &dyn Ground, bot_id: Option<&str>) -> Result<String, Failure> {
    match bot_id {
        None => Ok(String::new()),
        Some(bot) => read_profile(ws, bot, FILE),
    }
}

fn load(ws: &dyn Ground) -> Result<Value, Failure> {
    let path = store_path(ws);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({"items": [], "assigned": {}})),
        Err(error) => return Err(error.to_string()),
    };
    if !meta.is_file() {
        return Err(NOT_REGULAR.to_owned());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut handle = options.open(&path).map_err(|e| e.to_string())?;
    let stat = bk_base::os::fstat(&handle).map_err(|e| e.to_string())?;
    if !stat.is_file() || bk_base::os::MetadataExt::nlink(&stat) != 1 {
        return Err(NOT_REGULAR.to_owned());
    }
    let mut bytes = Vec::new();
    handle.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).map_err(|e| e.to_string())?;
    let items_ok =
        data.at("items").as_array().is_some_and(|items| items.iter().all(|item| ["id", "revision", "name", "text"].iter().all(|key| item.at(key).is_string())));
    if !items_ok || !data.at("assigned").is_object() {
        return Err(DAMAGED.to_owned());
    }
    Ok(data)
}

fn view(state: &Value, bot_id: Option<&str>, current: &str) -> Value {
    let assigned = bot_id.and_then(|b| state.at("assigned").text(b));
    let active =
        bot_id.and_then(|_| state.list("items").iter().find(|item| item.text("id") == assigned && assigned.is_some() && item.text("text") == Some(current)));
    let mut out = Map::new();
    out.insert("items".into(), state.at("items").clone());
    out.insert("current".into(), json!(current));
    if let Some(active) = active {
        out.insert("activeId".into(), active.at("id").clone());
    }
    Value::Object(out)
}

/// The library and what a bot has of it.
pub fn personalities(ws: &dyn Ground, bot_id: Option<&str>) -> Result<Value, Failure> {
    let state = load(ws)?;
    let current = current_text(ws, bot_id)?;
    Ok(view(&state, bot_id, &current))
}

fn unique_name(items: &[Value], name: &str) -> String {
    let taken: Vec<String> = items.iter().map(|i| text_lower(i.at("name"))).collect();
    let mut next = name.to_owned();
    let mut i = 2;
    while taken.contains(&next.to_lowercase()) {
        next = format!("{name} ({i})");
        i += 1;
    }
    next
}

fn text_lower(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_lowercase()
}

fn saved_item(items: &[Value], action: &Value) -> Result<usize, Failure> {
    match items.iter().position(|item| item.at("id") == action.at("id")) {
        Some(at) if items[at].at("revision") == action.at("revision") => Ok(at),
        _ => Err("This personality changed. Reload the library and try again.".to_owned()),
    }
}

fn save_state(ws: &dyn Ground, state: &Value) -> Result<(), Failure> {
    bk_credentials::atomic::write_atomic(&store_path(ws), js::stringify(state).as_bytes()).map_err(|e| e.to_string())
}

/// What a person did to the library, or to what a bot has of it: `save`, `remove`, `install`,
/// `assign` or `clear`. A change to the bot's file is checked against the text the caller saw, and
/// is rolled back when the library can't be saved.
pub fn set_personality(ws: &dyn Ground, nb: &dyn Neighbours, market: &dyn Market, bot_id: Option<&str>, action: &Value) -> Result<Value, Failure> {
    let current = current_text(ws, bot_id)?;
    let mut state = load(ws)?;
    let mut new_install: Option<Value> = None;
    // `None` is "no change to the bot"; `Some(None)` is "give it nothing"; `Some(Some(item))` is "give it this".
    let mut target: Option<Option<Value>> = None;
    let mut next = current.clone();
    let previous = action.at("previous").as_str();
    match action.text("op") {
        Some("save") => {
            let items = state.list("items").to_vec();
            let original = if action.has("id") { Some(saved_item(&items, action)?) } else { None };
            let name = action.text("name").map(js::trim).filter(|n| !n.is_empty() && !CONTROL.is_match(n));
            let Some(name) = name else { return Err("Give this personality a name on one line.".to_owned()) };
            let Some(text) = action.text("text").filter(|t| !js::trim(t).is_empty()) else { return Err("Enter the personality's voice and style.".to_owned()) };
            if items.iter().enumerate().any(|(i, item)| Some(i) != original && text_lower(item.at("name")) == name.to_lowercase()) {
                return Err("Choose a different name. That personality already exists.".to_owned());
            }
            let id = original.map_or_else(bk_base::uuid, |at| items[at].text("id").unwrap_or_default().to_owned());
            let item = json!({"id": id, "name": name, "text": text, "revision": bk_base::uuid()});
            let list = state.list_mut("items");
            match original {
                Some(at) => list[at] = item,
                None => list.push(item),
            }
        }
        Some("remove") => {
            let at = saved_item(state.list("items"), action)?;
            let removed = state.list_mut("items").remove(at);
            let id = removed.text("id").unwrap_or_default().to_owned();
            let assigned = state.object_mut("assigned");
            let stale: Vec<String> = assigned.iter().filter(|(_, v)| v.as_str() == Some(&id)).map(|(k, _)| k.clone()).collect();
            for key in stale {
                assigned.shift_remove(&key);
            }
        }
        Some("install") => {
            let review = market.recall(action.at("token"))?;
            if review.kind != "personality" || Some(review.bot_id.as_str()) != bot_id {
                return Err("Review this personality again for the selected bot.".to_owned());
            }
            let items = state.list("items").to_vec();
            let source = &review.source;
            let copy = items.iter().find(|item| {
                item.at("source").at("id") == source.at("id")
                    && !source.at("id").is_null()
                    && item.at("source").at("version") == source.at("version")
                    && item.text("text") == Some(review.text.as_str())
            });
            let copy = match copy {
                Some(copy) => copy.clone(),
                None => {
                    let fresh = json!({"id": bk_base::uuid(), "name": unique_name(&items, source.text("name").unwrap_or_default()), "text": review.text, "source": source, "revision": bk_base::uuid()});
                    new_install = Some(fresh.clone());
                    fresh
                }
            };
            if action.has("previous") {
                if review.current != current {
                    return Err(PROFILE_CONFLICT.to_owned());
                }
                target = Some(Some(copy));
            }
        }
        Some("assign") => {
            let at = saved_item(state.list("items"), action)?;
            target = Some(Some(state.list("items")[at].clone()));
        }
        Some("clear") => target = Some(None),
        _ => return Err("Choose a personality action.".to_owned()),
    }
    if let Some(chosen) = target {
        let Some(bot) = bot_id.filter(|b| !b.is_empty()) else { return Err("Choose a bot first.".to_owned()) };
        if previous != Some(current.as_str()) {
            return Err(PROFILE_CONFLICT.to_owned());
        }
        next = chosen.as_ref().and_then(|t| t.text("text")).unwrap_or_default().to_owned();
        let known = state.list("items").iter().any(|item| item.text("text") == Some(current.as_str()));
        if chosen.is_some() && current != next && !js::trim(&current).is_empty() && !known {
            // Only the backup may outlive a failed swap, so the old assignment stays until the file is safe.
            let mut names = state.list("items").to_vec();
            names.extend(new_install.clone());
            let bot_name = ws.bot(bot).map(|b| b.name.clone()).unwrap_or_default();
            let name = unique_name(&names, &format!("{bot_name} custom"));
            state.list_mut("items").push(json!({"id": bk_base::uuid(), "name": name, "text": current, "revision": bk_base::uuid()}));
            save_state(ws, &state)?;
        }
        if next != current {
            write_profile(ws, nb, bot, FILE, &next, Some(&current))?;
        }
        match &chosen {
            Some(item) => {
                state.object_mut("assigned").insert(bot.to_owned(), item.at("id").clone());
            }
            None => {
                state.object_mut("assigned").shift_remove(bot);
            }
        }
    }
    if let Some(fresh) = new_install {
        state.list_mut("items").push(fresh);
    }
    if let Err(error) = save_state(ws, &state) {
        if next == current {
            return Err(error);
        }
        let Some(bot) = bot_id else { return Err(error) };
        if write_profile(ws, nb, bot, FILE, &current, Some(&next)).is_err() {
            return Err("Could not save the library or restore the previous personality. Check PERSONALITY.md before retrying.".to_owned());
        }
        return Err(error);
    }
    if action.text("op") == Some("install") {
        market.forget(action.at("token"));
    }
    Ok(view(&state, bot_id, &next))
}
