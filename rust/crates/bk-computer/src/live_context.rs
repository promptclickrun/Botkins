//! What a live voice may know of the person beside its bot and chat: the bot's own profile files, the name, and the compiled voice digest.
//! Nothing is read from a home folder or an operating system account. A member gets the bot's identity and personality only.
//!
//! Follows live-context.mjs.

use std::sync::{Arc, LazyLock};

use bk_base::{Json, Map, Value, js};
use bk_core::Workspace;
use regex::Regex;

use crate::Neighbours;

const NAME_LIMIT: usize = 80;

/// JS whitespace, for a class.
const S: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

static NAME_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?mi)^[{S}]*Name[{S}]*:[{S}]*([^\n]{{1,80}}?)[{S}]*$")).expect("a fixed pattern"));

/// The name on an explicit `Name: …` line of USER.md.
pub fn name_from_user(source: &str) -> Option<String> {
    // JS line ends are `\n`, `\r`, U+2028 and U+2029; each one becomes one `\n`, so every line start and end stays where it was.
    let lines: String = source.chars().map(|c| if matches!(c, '\r' | '\u{2028}' | '\u{2029}') { '\n' } else { c }).collect();
    NAME_LINE.captures(&lines).map(|found| js::trim(&found[1]).to_owned())
}

/// The local context a live voice may use, as `{ personality?, userName?, identity?, user?, digest? }`. Empty when the chat or the bot is
/// not found, or the bot is not in the chat.
pub fn live_context_for(ws: &Arc<Workspace>, neighbours: &Neighbours, chat_id: &str, bot_id: &str, member_id: Option<&str>) -> Value {
    with_profiles(ws, neighbours.profiles.as_ref(), chat_id, bot_id, member_id)
}

/// Live voice and computer use share the same visibility rules for local notes.
pub fn with_profiles(ws: &Arc<Workspace>, profiles: &dyn crate::neighbours::Profiles, chat_id: &str, bot_id: &str, member_id: Option<&str>) -> Value {
    let user_name = {
        let state = ws.read();
        let (Some(chat), Some(_)) = (state.chat(chat_id), state.bot(bot_id)) else { return Value::Object(Map::new()) };
        if chat.bot_id != bot_id && !chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot_id)) {
            return Value::Object(Map::new());
        }
        state.settings().text("userName").map(js::trim).filter(|name| !name.is_empty()).map(str::to_owned)
    };
    let profile = |file: &str| profiles.profile(ws, bot_id, file);
    let strip = |text: &str| profiles.strip_precise_location(text);
    let identity = strip(&profile("IDENTITY.md"));
    let personality = strip(&profile("PERSONALITY.md"));
    let mut out = Map::new();
    if !personality.is_empty() {
        out.insert("personality".into(), personality.into());
    }
    if member_id.is_some_and(|member| !member.is_empty()) {
        if !identity.is_empty() {
            out.insert("identity".into(), identity.into());
        }
        return Value::Object(out);
    }
    let user_source = strip(&profile("USER.md"));
    let name = user_name.or_else(|| name_from_user(&user_source)).filter(|name| !name.is_empty());
    let name = name.map(|name| js::head(js::trim(&name), NAME_LIMIT).to_owned());
    let digest = profiles.voice_digest(ws, bot_id).filter(|body| !body.is_empty());
    if let Some(body) = digest {
        if let Some(name) = name {
            out.insert("userName".into(), name.into());
        }
        out.insert("digest".into(), strip(&body).into());
        return Value::Object(out);
    }
    if let Some(name) = name {
        out.insert("userName".into(), name.into());
    }
    if !identity.is_empty() {
        out.insert("identity".into(), identity.into());
    }
    if !user_source.is_empty() {
        out.insert("user".into(), user_source.into());
    }
    Value::Object(out)
}
