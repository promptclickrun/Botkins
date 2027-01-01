//! What each person is sent of the workspace: `filter_parts` for a member, `owner_parts` for an owner without Admin mode.
//!
//! Follows mobile/link-host/team.mjs (`filterParts`, `ownerParts` and the cuts they use). The parts
//! come in as one JSON object and a copy goes out. A member's copy starts closed: a part is sent only
//! where this file builds it for their role.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use bk_base::{Error, Map, Result, Value};
use regex::Regex;

use crate::{
    authorize::{member_request, role_sees_chat},
    dynamic::{D, fields_of, find_id, greater, ident, put_defined, spread, spread_without},
    roles::{MEMBER_PREFERENCE_FIELDS, actions_of, allows, role_for, role_limits, visible_d},
    routine_chat::{is_routine_chat, is_unread},
    settings_sync::{AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP},
    silent_reply::SILENT,
    space_rules::{BUILTINS, LinkOf, SpaceContext, panel_view, space_can, space_view},
    task_roles::{TaskContext, member_can_access_task},
    views::{
        OWNER, avatar_d, chat_people, chat_sections_of, in_chat, in_chat_d, message_pins_map_of, team_people, view_of, with_chat_sections, with_message_pins,
    },
    work::{is_geofence_routine_chat, member_workflows, reviewable, sanitize_message_for_member, task_allowed, without_widget_cards},
};

/// What goes with the parts: the app's own lists, which are never sent as they are.
#[derive(Default)]
pub struct Extra<'a> {
    /// The app's list of spaces, each with its `items`.
    pub spaces: Option<&'a [Value]>,
    /// Person id → name.
    pub names: Option<&'a HashMap<String, String>>,
    /// Space id → the people looking now.
    pub here: Option<&'a HashMap<String, Vec<Value>>>,
    /// A link's address, or nothing while links are off.
    pub link_of: Option<LinkOf<'a>>,
    /// The ids of spaces whose link is still being taken back.
    pub leaving: Option<&'a std::collections::HashSet<String>>,
    /// Chat id → the ids of the person's sections whose filters match it.
    pub section_matches: Option<&'a Value>,
    /// The member's own phones, each with an `id`.
    pub member_devices: Option<&'a Value>,
}

impl<'a> Extra<'a> {
    fn context(&self, role: Option<&'a Value>, part_only: bool) -> SpaceContext<'a> {
        SpaceContext { role, names: self.names, here: self.here, link_of: self.link_of, leaving: self.leaving, part_only, server_id: None }
    }
}

fn is_proactive_alert(message: D) -> bool {
    message.g("alert").truthy() || message.g("proactiveRunId").truthy()
}

/// `chat?.schedules?.some(entry => entry.proactive)`: nothing when the chat has no schedules to look at.
fn is_proactive_routine(chat: D) -> Option<bool> {
    chat.g("schedules").arr().map(|schedules| schedules.iter().any(|entry| D::of(entry).g("proactive").truthy()))
}

/// Alert history is for the person the chat looks out for, not for invitees.
pub fn private_proactive_chat(chat: &Value) -> bool {
    let chat = D::of(chat);
    chat.g("main").truthy() || is_proactive_routine(chat) == Some(true) || chat.g("messages").list().iter().any(|message| is_proactive_alert(D::of(message)))
}

/// A chat without what a bot told its people: each alert (and, in a Proactive routine, each reply) becomes
/// the clients' invisible reply marker, so positions stay for paging and chat actions. `routine` is taken
/// from the chat when it is not given.
pub fn without_proactive_alerts(chat: &Value, routine: Option<bool>) -> Value {
    let chat_d = D::of(chat);
    let Some(messages) = chat_d.g("messages").arr() else {
        return chat.clone();
    };
    let routine = routine.or_else(|| is_proactive_routine(chat_d)) == Some(true);
    let mut out = spread_without(chat_d, &["posted", "forkContext", "compacted", "sessions"]);
    let hidden = |message: &Value| {
        let message = D::of(message);
        is_proactive_alert(message) || (routine && message.g("role").is_str("assistant"))
    };
    let placeholder = bk_base::json!({ "role": "assistant", "text": SILENT });
    out.insert("messages".into(), Value::Array(messages.iter().map(|message| if hidden(message) { placeholder.clone() } else { message.clone() }).collect()));
    Value::Object(out)
}

/// The chats with a request only the owner can answer (an approval, a secure input), by id.
pub fn owner_approval_chats(live: Option<&Value>) -> HashSet<String> {
    D(live)
        .g("requests")
        .list()
        .iter()
        .filter(|request| {
            let request = D::of(request);
            request.g("kind").is_str("permission") || request.g("kind").is_str("secure") || (request.g("worker").truthy() && request.g("ownerOnly").truthy())
        })
        .map(|request| ident(D::of(request).g("chatId")))
        .collect()
}

/// `Object.fromEntries(Object.entries(value ?? {}).filter(([id]) => ids.has(id)))`.
fn by_chat(value: D, ids: &HashSet<String>) -> Map {
    value
        .entries()
        .into_iter()
        .filter(|(id, _)| ids.contains(&ident(D::of(&Value::String((*id).clone())))))
        .map(|(id, entry)| (id.clone(), entry.clone()))
        .collect()
}

/// The live part as it is sent for the chats in `ids`. `rest` keeps what the part holds beyond the cut fields.
fn live_for(live: D, rest: Map, ids: &HashSet<String>, requests: &dyn Fn(&Value) -> bool) -> Value {
    let mut out = rest;
    out.insert("streams".into(), Value::Object(by_chat(live.g("streams"), ids)));
    out.insert("intents".into(), Value::Object(by_chat(live.g("intents"), ids)));
    out.insert("thinking".into(), Value::Object(by_chat(live.g("thinking"), ids)));
    out.insert("speakers".into(), Value::Object(by_chat(live.g("speakers"), ids)));
    if live.g("emotes").truthy() {
        out.insert("emotes".into(), Value::Object(by_chat(live.g("emotes"), ids)));
    }
    out.insert("queued".into(), Value::Object(by_chat(live.g("queued"), ids)));
    if live.g("steerable").truthy() {
        out.insert("steerable".into(), Value::Object(by_chat(live.g("steerable"), ids)));
    }
    for key in ["typing", "compactions"] {
        if live.g(key).truthy() {
            let held = by_chat(live.g(key), ids);
            if !held.is_empty() {
                out.insert(key.into(), Value::Object(held));
            }
        }
    }
    out.insert("requests".into(), Value::Array(live.g("requests").list().iter().filter(|request| requests(request)).cloned().collect()));
    out.insert("active".into(), Value::Array(live.g("active").list().iter().filter(|id| ids.contains(&ident(D::of(id)))).cloned().collect()));
    Value::Object(out)
}

fn after_prefix<'a>(name: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = name.strip_prefix(prefix)?;
    (!rest.is_empty() && !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(rest)
}

/// What an owner device is sent with Admin mode off: what the person "owner" is part of, not every
/// member's chats, spaces and bots. It changes what the owner is shown, never what the owner may do.
///
/// - `chats`, and `live`, `runs`, `chat:<id>` and `run:<id>` with them: chats the owner started or was
///   invited to. A chat with a request only the owner can answer is listed while that request waits.
/// - `spaces`, `panels`, `projectPanels`, `board`: by the same rule for spaces (`extra.spaces`).
/// - `bots`: without a bot a member made (`createdBy`), unless something listed uses it.
///
/// Everything that is the owner's alone stays: settings, credentials, the team, projects, tasks, devices.
pub fn owner_parts(parts: &Value, team: &Value, extra: &Extra) -> Value {
    let parts_d = D::of(parts);
    let mut out = spread(parts_d);
    let waiting = owner_approval_chats(parts_d.g("live").0);
    let mut limited: HashMap<String, Option<bool>> = HashMap::new();
    let mut listed: Vec<Value> = Vec::new();
    for chat in parts_d.g("chats").list() {
        if in_chat(team, chat, OWNER) {
            listed.push(chat.clone());
            continue;
        }
        let key = ident(D::of(chat).g("id"));
        if !waiting.contains(&key) {
            continue;
        }
        limited.insert(key, is_proactive_routine(D::of(chat)));
        let rest = Value::Object(spread_without(D::of(chat), &["last", "matchedSectionIds", "inboxActions"]));
        listed.push(without_proactive_alerts(&rest, None));
    }
    let ids: HashSet<String> = listed.iter().map(|chat| ident(D::of(chat).g("id"))).collect();
    out.insert("chats".into(), Value::Array(listed.clone()));
    let live = parts_d.g("live");
    if live.truthy() {
        let rest = spread_without(live, &["typing", "compactions"]);
        out.insert(
            "live".into(),
            live_for(live, rest, &ids, &|request| ids.contains(&ident(D::of(request).g("chatId"))) || D::of(request).g("nodeJob").is_true()),
        );
    }
    out.insert("runs".into(), Value::Array(parts_d.g("runs").list().iter().filter(|run| ids.contains(&ident(D::of(run).g("chatId")))).cloned().collect()));
    if let Some(child_work) = parts_d.g("childWork").arr() {
        out.insert("childWork".into(), Value::Array(child_work.iter().filter(|child| ids.contains(&ident(D::of(child).g("chatId")))).cloned().collect()));
    }
    for name in parts.as_object().map(|fields| fields.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
        let about = ["chat:", "run:", "context:"].iter().find_map(|prefix| after_prefix(&name, prefix));
        let Some(about) = about else { continue };
        let key = ident(D::of(&Value::String(about.to_owned())));
        if !ids.contains(&key) {
            out.insert(name, Value::Null);
        } else if name.starts_with("chat:")
            && let Some(routine) = limited.get(&key)
        {
            out.insert(name.clone(), without_proactive_alerts(parts_d.g(&name).0.unwrap_or(&Value::Null), *routine));
        }
    }
    let mut used: HashSet<String> = HashSet::new();
    for chat in &listed {
        let chat = D::of(chat);
        used.insert(ident(chat.g("botId")));
        used.extend(chat.g("botIds").list().iter().map(|id| ident(D::of(id))));
    }
    if let Some(records) = extra.spaces {
        let view = space_view(team, records, OWNER, &extra.context(None, true));
        let mine: HashSet<String> = view.iter().map(|space| ident(D::of(space).g("id"))).collect();
        out.insert("spaces".into(), Value::Array(view));
        let in_mine = |item: &&Value| !D::of(item).g("spaceId").truthy() || mine.contains(&ident(D::of(item).g("spaceId")));
        out.insert("panels".into(), Value::Array(parts_d.g("panels").list().iter().filter(in_mine).cloned().collect()));
        if let Some(panels) = parts_d.g("projectPanels").arr() {
            out.insert("projectPanels".into(), Value::Array(panels.iter().filter(in_mine).cloned().collect()));
        }
        out.insert("board".into(), Value::Array(parts_d.g("board").list().iter().filter(in_mine).cloned().collect()));
        for space in records {
            if mine.contains(&ident(D::of(space).g("id"))) {
                used.extend(D::of(space).g("items").list().iter().map(|item| ident(D::of(item).g("botId"))));
            }
        }
    }
    out.insert(
        "bots".into(),
        Value::Array(
            parts_d.g("bots").list().iter().filter(|bot| !D::of(bot).g("createdBy").truthy() || used.contains(&ident(D::of(bot).g("id")))).cloned().collect(),
        ),
    );
    // What a bot told another person is that person's: the owner is shown who it looks out for, not what it said to them.
    if parts_d.has_own_key("proactive") {
        out.insert("proactive".into(), owner_proactive(parts_d.g("proactive").0));
    }
    let mut you = Map::new();
    you.insert("kind".into(), OWNER.into());
    you.insert("admin".into(), false.into());
    if let Some(avatar) = avatar_d(D::of(team), D::of(&Value::from(OWNER))) {
        you.insert("avatar".into(), avatar.into());
    }
    let mut meta = spread(parts_d.g("meta"));
    meta.insert("you".into(), Value::Object(you));
    out.insert("meta".into(), Value::Object(meta));
    Value::Object(out)
}

const SET: &str = "(set)";

/// The shared voice settings as a role that manages bots is sent them, to choose a bot's own voice ("bot-voice-v1"):
/// the shared choices, and what each provider has (a key, sign-in or model is there or not). Never a key, and never an
/// address, region, deployment or agent id: where one is set it is sent as a mark that it is, which is all a phone asks.
pub fn member_voice(voice: Option<&Value>) -> Option<Value> {
    let voice = D(voice);
    let providers = voice.g("providers");
    if !voice.truthy() || !providers.truthy() {
        return None;
    }
    let has = |provider: D, key: &str| provider.g(key).is_true();
    let (openai, azure, elevenlabs, gemini, custom, local, codex) = (
        providers.g("openai"),
        providers.g("azure"),
        providers.g("elevenlabs"),
        providers.g("gemini"),
        providers.g("custom"),
        providers.g("local"),
        providers.g("codex"),
    );
    let mut out = Map::new();
    for key in ["stt", "tts", "live"] {
        put_defined(&mut out, key, voice.g(key));
    }
    if voice.g("working").truthy() {
        put_defined(&mut out, "working", voice.g("working"));
    }
    let mut azure_out = Map::new();
    azure_out.insert("kind".into(), if azure.g("kind").is_str("speech") { "speech" } else { "openai" }.into());
    azure_out.insert("hasKey".into(), has(azure, "hasKey").into());
    for (field, name) in [("endpoint", "endpoint"), ("region", "region"), ("sttDeployment", "sttDeployment"), ("ttsDeployment", "ttsDeployment")] {
        if azure.g(field).truthy() {
            azure_out.insert(name.into(), SET.into());
        }
    }
    let mut custom_out = Map::new();
    custom_out.insert("hasKey".into(), has(custom, "hasKey").into());
    if custom.g("baseUrl").truthy() {
        custom_out.insert("baseUrl".into(), SET.into());
    }
    out.insert(
        "providers".into(),
        bk_base::json!({
            "openai": { "baseUrl": "", "hasKey": has(openai, "hasKey") },
            "azure": Value::Object(azure_out),
            "elevenlabs": { "hasKey": has(elevenlabs, "hasKey") },
            "gemini": { "hasKey": has(gemini, "hasKey") },
            "custom": Value::Object(custom_out),
            "local": { "available": has(local, "available"), "models": local.g("models").arr().map_or_else(Vec::new, <[Value]>::to_vec) },
            "codex": { "available": has(codex, "available"), "signedIn": has(codex, "signedIn") },
        }),
    );
    Some(Value::Object(out))
}

/// Anything with a path, a command, a header, a secret or a local address is not sent to a member.
fn scrub(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(scrub).collect()),
        Value::Object(fields) => {
            let secret_field = D::of(value).g("secret").is_true();
            let mut out = Map::new();
            for (name, inner) in fields {
                let lower = name.to_lowercase();
                if ["path", "filepath", "filename", "folder", "folderid", "cwd", "command", "args", "argv", "env", "environment", "headers", "header"]
                    .contains(&lower.as_str())
                {
                    continue;
                }
                if ["secret", "password", "privatekey", "accesstoken", "apikey", "credential", "authorization"].iter().any(|word| lower.contains(word))
                    && !inner.is_boolean()
                {
                    continue;
                }
                if secret_field && (lower == "value" || lower == "default") {
                    continue;
                }
                if (lower == "source" || lower == "url") && inner.as_str().is_some_and(is_local_address) {
                    continue;
                }
                out.insert(name.clone(), scrub(inner));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// `/^(?:file:|\/|[A-Za-z]:[\\/])/`.
fn is_local_address(text: &str) -> bool {
    let bytes = text.as_bytes();
    text.starts_with("file:")
        || text.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes.get(2), Some(b'\\' | b'/')))
}

/// The most a person's picture holds, as base64 text.
pub const AVATAR_MAX: usize = 96 * 1024;

static AVATAR_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^data:image/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$").expect("a fixed pattern"));

/// The width and height a PNG or JPEG says it has, or nothing when its bytes are not one.
fn image_size(png: bool, bytes: &[u8]) -> Option<(u32, u32)> {
    if png {
        const SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        if bytes.len() < 24 || bytes[..8] != SIGNATURE || bytes[12..16] != *b"IHDR" {
            return None;
        }
        let word = |at: usize| u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
        return Some((word(16), word(20)));
    }
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 || bytes[2] != 0xff {
        return None;
    }
    let half = |at: usize| u32::from(u16::from_be_bytes([bytes[at], bytes[at + 1]]));
    // The frame header (SOF0 to SOF15, apart from the markers that share the numbers) holds the size.
    let mut at = 2;
    while at + 9 < bytes.len() {
        if bytes[at] != 0xff {
            return None;
        }
        let marker = bytes[at + 1];
        if marker == 0xff {
            at += 1;
            continue;
        }
        if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            at += 2;
            continue;
        }
        let length = half(at + 2) as usize;
        if length < 2 {
            return None;
        }
        if (0xc0..=0xcf).contains(&marker) && marker != 0xc4 && marker != 0xc8 && marker != 0xcc {
            return Some((half(at + 7), half(at + 5)));
        }
        at += 2 + length;
    }
    None
}

/// The bytes of base64 text the way Node reads it: a stray last character is dropped.
fn base64_bytes(text: &str) -> Vec<u8> {
    let digits = text.trim_end_matches('=');
    let digits = if digits.len() % 4 == 1 { &digits[..digits.len() - 1] } else { digits };
    const LENIENT: GeneralPurpose = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
    );
    LENIENT.decode(digits).unwrap_or_default()
}

/// The picture as it is kept, nothing to take it away, or an error with a sentence a person can read.
///
/// A person sets it for themselves ("setMyAvatar"): a data URL of a square JPEG or PNG, 256 pixels
/// wide as a client makes it, and at most 96 KB of base64. The picture's own first bytes must say the
/// type its URL names, and its own size must be square, from 32 to 512 pixels on a side.
pub fn clean_avatar(value: Option<&Value>) -> Result<Option<String>> {
    let value = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(text)) if text.is_empty() => return Ok(None),
        Some(Value::String(text)) => text,
        Some(_) => return Err(Error::new("Choose a picture.")),
    };
    let Some(found) = AVATAR_URL.captures(value) else {
        return Err(Error::new("Use a JPEG or PNG picture."));
    };
    let (kind, data) = (&found[1], &found[2]);
    if data.len() > AVATAR_MAX {
        return Err(Error::new("That picture is too large. Use one of at most 96 KB."));
    }
    let Some((width, height)) = image_size(kind == "png", &base64_bytes(data)) else {
        return Err(Error::new("That picture can't be read. Use a JPEG or PNG picture."));
    };
    if width != height || !(32..=512).contains(&width) {
        return Err(Error::new("Use a square picture from 32 to 512 pixels wide."));
    }
    Ok(Some(value.clone()))
}

/// The pictures a team keeps, by person ("owner" or a member's id), with any that are not a picture left out.
pub fn clean_avatars(saved: Option<&Value>) -> Map {
    let mut out = Map::new();
    if let Some(Value::Object(saved)) = saved {
        for (id, value) in saved {
            if !id.is_empty() && matches!(clean_avatar(Some(value)), Ok(Some(_))) {
                out.insert(id.clone(), value.clone());
            }
        }
    }
    out
}

fn empty_skills() -> Value {
    bk_base::json!({ "folders": [], "plugins": [], "disabled": [] })
}

/// The team as a device is sent it. An owner gets all of it; a member gets who they are, their role's
/// limits, and who they can share with.
pub fn team_part(team: &Value, for_owner: bool, principal: &Value, owner_name: Option<&Value>, member_devices: Option<&Value>) -> Value {
    let team_d = D::of(team);
    let or = |value: D, default: Value| if value.nullish() { default } else { value.0.cloned().unwrap_or(default) };
    if for_owner {
        let mut out = Map::new();
        out.insert("people".into(), Value::Array(team_people(team, owner_name)));
        out.insert("linkSharing".into(), team_d.g("linkSharing").is_true().into());
        out.insert("name".into(), or(team_d.g("name"), "".into()));
        out.insert("roles".into(), or(team_d.g("roles"), Value::Array(Vec::new())));
        out.insert("groups".into(), or(team_d.g("groups"), Value::Array(Vec::new())));
        out.insert("members".into(), or(team_d.g("members"), Value::Array(Vec::new())));
        out.insert("invites".into(), or(team_d.g("invites"), Value::Array(Vec::new())));
        let requests = team_d
            .g("requests")
            .list()
            .iter()
            .filter(|request| {
                let status = D::of(request).g("status");
                !status.defined() || status.is_str("pending")
            })
            .map(|request| {
                let request = D::of(request);
                let mut entry = Map::new();
                put_defined(&mut entry, "id", request.g("id"));
                put_defined(&mut entry, "name", request.g("name"));
                if request.g("person").truthy() {
                    put_defined(&mut entry, "person", request.g("person"));
                }
                for key in ["platform", "kind", "at", "inviteId"] {
                    put_defined(&mut entry, key, request.g(key));
                }
                Value::Object(entry)
            })
            .collect();
        out.insert("requests".into(), Value::Array(requests));
        return Value::Object(out);
    }
    let principal_d = D::of(principal);
    let role = role_for(principal_d, team_d);
    let role_d = D(role);
    let group = find_id(team_d.g("groups"), principal_d.g("groupId"));
    let group_d = D(group);
    let mut me = Map::new();
    put_defined(&mut me, "memberId", principal_d.g("memberId"));
    put_defined(&mut me, "name", principal_d.g("name"));
    if principal_d.g("memberId").str().is_some_and(|id| crate::roles::can_enroll_devices(team, id)) {
        me.insert("canEnrollDevices".into(), true.into());
    }
    let mut group_out = Map::new();
    put_defined(&mut group_out, "id", if group_d.g("id").nullish() { principal_d.g("groupId") } else { group_d.g("id") });
    group_out.insert("name".into(), or(group_d.g("name"), "Everyone".into()));
    me.insert("group".into(), Value::Object(group_out));
    let mut role_out = Map::new();
    role_out.insert("name".into(), or(role_d.g("name"), "".into()));
    role_out.insert("perms".into(), or(role_d.g("perms"), Value::Object(Map::new())));
    role_out.extend(role_limits(role));
    if role_d.g("projects").has_len() && allows(role_d.g("perms"), "projects", "view") {
        put_defined(&mut role_out, "projects", role_d.g("projects"));
    }
    role_out.insert("bots".into(), or(role_d.g("bots"), Value::Array(Vec::new())));
    me.insert("role".into(), Value::Object(role_out));
    if let Some(devices) = member_devices.filter(|devices| devices.is_array()) {
        me.insert("devices".into(), devices.clone());
    }
    let mut out = Map::new();
    out.insert("me".into(), Value::Object(me));
    out.insert("team".into(), bk_base::json!({ "name": or(team_d.g("name"), "".into()) }));
    out.insert("people".into(), Value::Array(team_people(team, owner_name)));
    out.insert("linkSharing".into(), team_d.g("linkSharing").is_true().into());
    Value::Object(out)
}

/// What one person's check did, as the app keeps it beside a bot's settings: the owner's at the top of the entry, each member's under `activity`.
const PROACTIVE_ACTIVITY: [&str; 9] = ["chatId", "lastSweepAt", "day", "pings", "checkStatus", "log", "nextReviewAt", "learning", "coverageGaps"];

/// The `proactive` part as a member is sent it ("proactive-team-v1"): the computer's switch, and for each bot their role
/// sees the settings its people share, the member's own entry in `people` (nobody else's), and what their own check did.
/// Nothing of the owner's activity or another member's: an alert is its recipient's alone. `mine` says the member is one
/// of the bot's people, for an app from before `people`.
pub fn member_proactive(part: Option<&Value>, me: &str, bot_ids: &HashSet<String>) -> Value {
    let part = D(part);
    let mut bots = Map::new();
    for (id, entry) in part.g("bots").entries() {
        if !bot_ids.contains(&ident(D::of(&Value::String(id.clone())))) {
            continue;
        }
        let Some(mut rest) = fields_of(D::of(entry)) else { continue };
        let (activity, people) = (rest.shift_remove("activity"), rest.shift_remove("people"));
        rest.shift_remove("person");
        for field in PROACTIVE_ACTIVITY {
            rest.shift_remove(field);
        }
        let held = |value: &Option<Value>| value.as_ref().filter(|value| bk_base::json::truthy(value)).and_then(|value| fields_of(D::of(value)));
        let own = held(&people).and_then(|people| people.get(me).cloned());
        let did = held(&activity).and_then(|activity| activity.get(me).cloned());
        let mut entry = rest;
        let own_truthy = own.as_ref().is_some_and(bk_base::json::truthy);
        let mut people_out = Map::new();
        if let (true, Some(own)) = (own_truthy, &own) {
            people_out.insert(me.to_owned(), own.clone());
        }
        entry.insert("people".into(), Value::Object(people_out));
        if let Some(did) = did.as_ref().filter(|did| bk_base::json::truthy(did)).and_then(|did| fields_of(D::of(did))) {
            entry.extend(did);
        }
        if own_truthy {
            entry.insert("mine".into(), true.into());
        }
        bots.insert(id.clone(), Value::Object(entry));
    }
    let mut out = Map::new();
    out.insert("enabled".into(), part.g("enabled").is_true().into());
    out.insert("bots".into(), Value::Object(bots));
    if part.g("chatMode").truthy() {
        let new_chat = match part.g("newChatPeople").0 {
            Some(Value::Array(people)) => people.iter().any(|person| person.as_str() == Some(me)),
            Some(Value::String(text)) => text.contains(me),
            _ => false,
        };
        out.insert("chatMode".into(), if new_chat { "new" } else { "main" }.into());
    }
    Value::Object(out)
}

/// The `proactive` part for an owner device with Admin mode off: everyone's entry, and no other person's activity.
pub fn owner_proactive(part: Option<&Value>) -> Value {
    let Some(value) = part else { return Value::Null };
    let part_d = D(part);
    if !part_d.truthy() || !(value.is_object() || value.is_array()) {
        return value.clone();
    }
    let mut own = fields_of(part_d).unwrap_or_default();
    own.shift_remove("newChatPeople");
    let bots = part_d.g("bots").entries().into_iter().map(|(id, entry)| {
        let held = match D::of(entry).truthy().then(|| fields_of(D::of(entry))).flatten() {
            Some(mut rest) if entry.is_object() || entry.is_array() => {
                rest.shift_remove("activity");
                Value::Object(rest)
            }
            _ => entry.clone(),
        };
        (id.clone(), held)
    });
    own.insert("bots".into(), Value::Object(bots.collect()));
    Value::Object(own)
}

/// What the `settings` part is for a member who can see settings: their own display preferences.
fn member_settings(parts: D, view: D, can: &dyn Fn(&str, Option<&str>) -> bool, may_manage: bool) -> Map {
    let mut settings: Map = if can("settings", None) {
        parts
            .g("settings")
            .entries()
            .into_iter()
            .filter(|(name, _)| MEMBER_PREFERENCE_FIELDS.contains(&name.as_str()))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect()
    } else {
        Map::new()
    };
    if (can("agents", None) || can("settings", None))
        && (view.g("showRoutineChats").0.is_some_and(Value::is_boolean) || parts.g("settings").has_own_key("showRoutineChats"))
    {
        settings.insert("showRoutineChats".into(), view.g("showRoutineChats").is_true().into());
    }
    if can("agents", None) || can("settings", None) {
        if view.g("chatDisplay").truthy() {
            put_defined(&mut settings, "chatDisplay", view.g("chatDisplay"));
        }
        for key in ["carouselOrder", "chatChipOrder", "taskFilters"] {
            if view.g(key).arr().is_some() {
                put_defined(&mut settings, key, view.g(key));
            }
        }
    }
    if may_manage && parts.g("settings").g("fastMode").truthy() {
        put_defined(&mut settings, "fastMode", parts.g("settings").g("fastMode"));
    }
    // Their app leaves out what is for other harnesses, too.
    put_defined(&mut settings, "harnessOptions", parts.g("settings").g("harnessOptions"));
    settings
}

/// A copy of the named parts with everything outside a member's role and ownership removed.
pub fn filter_parts(parts: &Value, principal: &Value, team: &Value, extra: &Extra) -> Value {
    let principal_d = D::of(principal);
    if principal_d.g("kind").is_str("owner") {
        return parts.clone();
    }
    let (parts_d, team_d) = (D::of(parts), D::of(team));
    let role = role_for(principal_d, team_d);
    let role_d = D(role);
    let me_d = principal_d.g("memberId");
    let me = me_d.str().unwrap_or_default();
    let view = view_of(team, me);
    let view_d = D::of(&view);
    let can =
        |scope: &str, action: Option<&str>| allows(role_d.g("perms"), scope, action.unwrap_or_else(|| actions_of(scope).first().copied().unwrap_or_default()));
    let shared: Vec<&Value> =
        parts_d.g("chats").list().iter().filter(|chat| in_chat_d(team_d, D::of(chat), me) && role_sees_chat(role_d, D::of(chat))).collect();
    let own_chats: HashSet<String> = shared.iter().map(|chat| ident(D::of(chat).g("id"))).collect();
    // Start closed. New workspace parts need an explicit member projection here.
    let mut out = Map::new();
    let waiting = owner_approval_chats(parts_d.g("live").0);
    let mut project_ids: HashSet<String> = HashSet::new();
    if can("projects", None) {
        let mut projects = Vec::new();
        for project in parts_d.g("projects").list() {
            let project = D::of(project);
            if !crate::roles::project_allowed(role, project.g("id").0) {
                continue;
            }
            project_ids.insert(ident(project.g("id")));
            let mut entry = Map::new();
            for key in ["id", "name", "description", "color"] {
                put_defined(&mut entry, key, project.g(key));
            }
            entry.insert(
                "todos".into(),
                if project.g("todos").nullish() { Value::Array(Vec::new()) } else { project.g("todos").0.cloned().unwrap_or(Value::Null) },
            );
            put_defined(&mut entry, "createdAt", project.g("createdAt"));
            put_defined(&mut entry, "lastUsed", project.g("lastUsed"));
            if can("projects", Some("files")) && project.g("artifacts").truthy() {
                put_defined(&mut entry, "artifacts", project.g("artifacts"));
            }
            // A channel's shared work: its goals, which conversation it is, and how its repository stands. Never where that is on the computer.
            if project.g("goals").truthy() {
                put_defined(&mut entry, "goals", project.g("goals"));
            }
            if project.g("channel").g("chatId").truthy() {
                let mut channel = Map::new();
                put_defined(&mut channel, "chatId", project.g("channel").g("chatId"));
                entry.insert("channel".into(), Value::Object(channel));
            }
            let repo = project.g("repo");
            if repo.truthy() {
                let mut shown = Map::new();
                for key in ["repository", "base", "state"] {
                    put_defined(&mut shown, key, repo.g(key));
                }
                if repo.g("syncedAt").truthy() {
                    put_defined(&mut shown, "syncedAt", repo.g("syncedAt"));
                }
                entry.insert("repo".into(), Value::Object(shown));
            }
            projects.push(Value::Object(entry));
        }
        out.insert("projects".into(), Value::Array(projects));
        let names: HashMap<String, D> = team_d.g("members").list().iter().map(|member| (ident(D::of(member).g("id")), D::of(member).g("name"))).collect();
        if can("tasks", None) {
            let tasks = parts_d
                .g("tasks")
                .list()
                .iter()
                .filter(|task| project_ids.contains(&ident(D::of(task).g("projectId"))) && task_allowed(role, Some(task)))
                .map(|task| {
                    let task_d = D::of(task);
                    let mut entry = Map::new();
                    for key in
                        ["id", "title", "body", "status", "botId", "reviewerBotId", "result", "priority", "projectId", "createdBy", "createdAt", "updatedAt"]
                    {
                        put_defined(&mut entry, key, task_d.g(key));
                    }
                    entry.insert("sharedReview".into(), reviewable(role, Some(task)).into());
                    if let Some(name) = names.get(&ident(task_d.g("createdBy"))) {
                        put_defined(&mut entry, "proposedBy", *name);
                    }
                    if own_chats.contains(&ident(task_d.g("chatId"))) {
                        put_defined(&mut entry, "chatId", task_d.g("chatId"));
                    }
                    Value::Object(entry)
                })
                .collect();
            out.insert("tasks".into(), Value::Array(tasks));
        }
    }
    let assigned: Vec<&Value> = parts_d.g("tasks").list().iter().filter(|task| member_can_access_task(Some(task), Some(me), &TaskContext::default())).collect();
    if !assigned.is_empty() {
        let parents: HashSet<String> = assigned.iter().map(|task| D::of(task).g("parentId")).filter(|parent| parent.truthy()).map(ident).collect();
        let included: HashSet<String> = assigned.iter().map(|task| ident(D::of(task).g("id"))).collect();
        let related = parts_d.g("tasks").list().iter().filter(|task| {
            D::of(task).g("kind").is_str("epic") && parents.contains(&ident(D::of(task).g("id"))) && !included.contains(&ident(D::of(task).g("id")))
        });
        let kept = D(out.get("tasks")).list().iter().filter(|task| {
            let id = ident(D::of(task).g("id"));
            !included.contains(&id) && !parents.contains(&id)
        });
        let all: Vec<Value> = assigned.iter().copied().chain(related).chain(kept).cloned().collect();
        out.insert("tasks".into(), Value::Array(all));
    }
    let can_read = |id: &Value| own_chats.contains(&ident(D::of(id)));
    let (workflows, runs) = member_workflows(role.unwrap_or(&Value::Null), parts_d.g("workflows").list(), parts_d.g("workflowRuns").list(), &can_read);
    out.insert("workflows".into(), Value::Array(workflows));
    out.insert("workflowRuns".into(), Value::Array(runs));
    // A bot as a member sees it: without what the owner wrote for it or where it came from, and with
    // the member's own hidden and pinned marks and order. The owner's marks are the owner's.
    let may_manage = can("agents", Some("manage"));
    // The shared voice is the owner's, but a role that manages bots needs its choices and what is ready to set a bot's own voice.
    if may_manage && let Some(voice) = member_voice(parts_d.g("voice").0) {
        out.insert("voice".into(), voice);
    }
    let seen = |bot: &Value| -> Value {
        let bot_d = D::of(bot);
        let mut rest = spread_without(
            bot_d,
            &[
                "hidden",
                "pinned",
                "sectionId",
                "origin",
                "learnedSkills",
                "learning",
                "continuityShare",
                "continuity",
                "bundle",
                "skillsOff",
                "instructions",
                "clarificationInstructions",
            ],
        );
        let own = view_d.g("bots").by(bot_d.g("id"));
        let private: HashSet<String> = bot_d.g("bundle").g("skills").list().iter().map(|skill| ident(D::of(skill).g("name"))).collect();
        if bot_d.g("skillsOff").truthy() {
            let kept = match bot_d.g("skillsOff").arr() {
                Some(names) => Value::Array(names.iter().filter(|name| !private.contains(&ident(D::of(name)))).cloned().collect()),
                None => bot_d.g("skillsOff").0.cloned().unwrap_or(Value::Null),
            };
            rest.insert("skillsOff".into(), kept);
        }
        if may_manage {
            put_defined(&mut rest, "instructions", bot_d.g("instructions"));
            put_defined(&mut rest, "clarificationInstructions", bot_d.g("clarificationInstructions"));
        }
        if own.g("hidden").truthy() {
            rest.insert("hidden".into(), true.into());
        }
        if own.g("pinned").truthy() {
            rest.insert("pinned".into(), true.into());
        }
        Value::Object(rest)
    };
    let place: HashMap<String, usize> = view_d.g("order").list().iter().enumerate().map(|(index, id)| (ident(D::of(id)), index)).collect();
    let visible_bots: Vec<&Value> =
        if can("agents", None) { parts_d.g("bots").list().iter().filter(|bot| visible_d(role_d, D::of(bot).g("id"))).collect() } else { Vec::new() };
    let mut bots: Vec<Value> = visible_bots.iter().map(|bot| seen(bot)).collect();
    // A missing place is Infinity: two of them compare as NaN, which a sort takes as equal.
    let rank = |bot: &Value| place.get(&ident(D::of(bot).g("id"))).map(|index| *index as f64).unwrap_or(f64::INFINITY);
    bots.sort_by(|a, b| {
        let difference = rank(a) - rank(b);
        if difference < 0.0 {
            Ordering::Less
        } else if difference > 0.0 {
            Ordering::Greater
        } else {
            Ordering::Equal
        }
    });
    out.insert("bots".into(), Value::Array(bots));
    let bot_ids: HashSet<String> = visible_bots.iter().map(|bot| ident(D::of(bot).g("id"))).collect();
    // The Proactive agent as this member may see it: for each bot their role sees, the shared settings and their own entry and activity.
    if parts_d.has_own_key("proactive") {
        out.insert("proactive".into(), member_proactive(parts_d.g("proactive").0, me, &bot_ids));
    }
    // A chat's flags are the member's own. Unread is theirs too: since they last marked it read; a
    // chat they never marked follows the workspace when they started it, and is new to them otherwise.
    let chats: Vec<Value> = shared
        .iter()
        .map(|chat| {
            let chat_d = D::of(chat);
            let mut rest = spread_without(chat_d, &["pinned", "archived", "folder", "updatesSeenAt", "unread", "unreadFor", "canGoal", "chatGoal"]);
            if D::of(&Value::Object(rest.clone())).g("inboxActions").truthy() {
                let held = Value::Object(rest.clone());
                let actions: Vec<Value> = D::of(&held)
                    .g("inboxActions")
                    .list()
                    .iter()
                    .filter(|item| {
                        can("agents", Some("chat"))
                            && (D::of(item).g("members").is_str("chat") || D::of(item).g("members").is_str("workflow") && can("today", Some("use")))
                    })
                    .cloned()
                    .collect();
                if actions.is_empty() {
                    rest.shift_remove("inboxActions");
                } else {
                    rest.insert("inboxActions".into(), Value::Array(actions));
                }
            }
            if !project_ids.contains(&ident(D(rest.get("projectId")))) {
                rest.shift_remove("projectId");
            }
            rest.shift_remove("job");
            rest.shift_remove("acceptedPlan");
            if !can("routines", None) {
                rest.shift_remove("schedules");
            }
            if waiting.contains(&ident(chat_d.g("id"))) {
                rest.insert("waitingForOwner".into(), true.into());
            }
            let own = view_d.g("chats").by(chat_d.g("id"));
            let mine = chat_d.g("createdBy") == me_d;
            let routine = is_routine_chat(chat);
            let fresh = (!routine || is_unread(chat))
                && (own.g("unread").is_true()
                    || if own.g("seen").defined() {
                        greater(chat_d.g("time"), own.g("seen"))
                    } else if mine {
                        chat_d.g("unread").truthy()
                    } else {
                        greater(chat_d.g("count"), D::of(&Value::from(0)))
                    });
            let people = chat_people(team, chat);
            // The owner's Channel Hooks and saved API input metadata are not a member's to see.
            if let Some(schedules) = D(rest.get("schedules")).arr()
                && schedules.iter().any(|entry| D::of(entry).g("notifyChannels").truthy() || D::of(entry).g("scriptInput").truthy())
            {
                let cleaned = schedules.iter().map(|entry| Value::Object(spread_without(D::of(entry), &["notifyChannels", "scriptInput"]))).collect();
                rest.insert("schedules".into(), Value::Array(cleaned));
            }
            if own.g("updatesSeenAt").defined() {
                rest.insert("updatesSeenAt".into(), own.g("updatesSeenAt").0.cloned().unwrap_or(Value::Null));
            }
            if own.g("pinned").truthy() {
                rest.insert("pinned".into(), true.into());
            }
            if own.g("archived").truthy() {
                rest.insert("archived".into(), true.into());
            }
            if fresh {
                rest.insert("unread".into(), true.into());
                if routine {
                    rest.insert("unreadFor".into(), "interrupted".into());
                }
            }
            if !people.invited.is_empty() {
                rest.insert("invited".into(), Value::Array(people.invited));
            }
            Value::Object(rest)
        })
        .collect();
    // The member's own sections, and which of their chats is in which: never the owner's.
    let (section_list, section_of) = chat_sections_of(team, me);
    let chats = with_chat_sections(&chats, &section_of, extra.section_matches);
    let chats = with_message_pins(&chats, &message_pins_map_of(team, me));
    out.insert("chats".into(), Value::Array(chats));
    if parts_d.has_own_key("chatSections") {
        out.insert("chatSections".into(), Value::Array(section_list));
    }
    let live = if parts_d.g("live").nullish() { D::undefined() } else { parts_d.g("live") };
    // No approval and no secure input reaches a member's device: see `authorize` ("The owner needs to approve that request.").
    out.insert(
        "live".into(),
        live_for(live, Map::new(), &own_chats, &|request| own_chats.contains(&ident(D::of(request).g("chatId"))) && member_request(request, me)),
    );
    out.insert(
        "runs".into(),
        Value::Array(parts_d.g("runs").list().iter().filter(|run| own_chats.contains(&ident(D::of(run).g("chatId")))).cloned().collect()),
    );
    // A member's own phones: their switches, and what bots ask of them. Never anyone else's.
    let my_devices: HashSet<String> = D(extra.member_devices).list().iter().map(|device| ident(D::of(device).g("id"))).collect();
    if parts_d.has_own_key("phones") {
        let phones = parts_d
            .g("phones")
            .entries()
            .into_iter()
            .filter(|(id, _)| my_devices.contains(&ident(D::of(&Value::String((*id).clone())))))
            .map(|(id, phone)| (id.clone(), phone.clone()))
            .collect();
        out.insert("phones".into(), Value::Object(phones));
    }
    if parts_d.has_own_key("asks") {
        out.insert(
            "asks".into(),
            Value::Array(parts_d.g("asks").list().iter().filter(|ask| my_devices.contains(&ident(D::of(ask).g("deviceId")))).cloned().collect()),
        );
    }
    // Subagents and teammate workers ("child-work-v1") go with their parent chat.
    if let Some(child_work) = parts_d.g("childWork").arr() {
        let allowed = D(out.get("live")).g("requests");
        let children = child_work
            .iter()
            .filter(|child| own_chats.contains(&ident(D::of(child).g("chatId"))))
            .cloned()
            .map(|mut child| {
                if D::of(&child).g("delegated").truthy()
                    && let Some(Value::Array(ids)) = child.get_mut("requests")
                {
                    ids.retain(|id| allowed.list().iter().any(|ask| ask.get("id") == Some(id)));
                }
                child
            })
            .collect();
        out.insert("childWork".into(), Value::Array(children));
    }
    for name in parts.as_object().map(|fields| fields.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
        let chat = after_prefix(&name, "chat:");
        let run = after_prefix(&name, "run:");
        let context = after_prefix(&name, "context:");
        let Some(id) = chat.or(run).or(context) else { continue };
        let key = ident(D::of(&Value::String(id.to_owned())));
        let owned = own_chats.contains(&key);
        let held = parts_d.g(&name).0.cloned().unwrap_or(Value::Null);
        let mut value = if owned { held } else { Value::Null };
        if run.is_some() && bk_base::json::truthy(&value) {
            value = without_widget_cards(&value);
        }
        if chat.is_some() {
            let chat_object = parts_d.g("chats").list().iter().find(|candidate| D::of(candidate).g("id").is_str(id));
            if !owned || is_geofence_routine_chat(chat_object.unwrap_or(&Value::Null)) {
                value = Value::Null;
            } else if let Some(messages) = D::of(&value).g("messages").arr() {
                // Owner client time zones (`message.tz`), locations, and geofence trigger prompts never leak to members.
                let mut cut = spread(D::of(&value));
                cut.insert("messages".into(), Value::Array(messages.iter().map(sanitize_message_for_member).collect()));
                if let Some(runs) = D::of(&value).g("runs").arr() {
                    cut.insert("runs".into(), Value::Array(runs.iter().map(without_widget_cards).collect()));
                }
                value = Value::Object(cut);
            }
        }
        out.insert(name, value);
    }
    // Today's panels and board items name a bot (and a chat): only those of bots the role may see.
    // Spaces ("spaces-v1"): `extra.spaces` is the app's own list, which is never sent. A member gets
    // their view of it, and the panels and cards only of spaces they can open (`panels` and `board`
    // stay for an app that doesn't know spaces: every Today's panels, every Feed's, Ideas' and Goals' cards).
    out.shift_remove("spaces");
    if let Some(records) = extra.spaces {
        let by_id: HashMap<String, &Value> = records.iter().map(|space| (ident(D::of(space).g("id")), space)).collect();
        let space_of = |id: D| by_id.get(&ident(id)).copied();
        let can_open = |id: D| space_can(team, space_of(id), me, false);
        let acts = |level: Option<&str>| matches!(level, Some("own" | "edit"));
        out.insert("spaces".into(), Value::Array(space_view(team, records, me, &extra.context(role, false))));
        let may_see_today = can("today", None);
        let in_chat = |id: &Value| own_chats.contains(&ident(D::of(id)));
        let panels = if may_see_today {
            parts_d
                .g("panels")
                .list()
                .iter()
                .filter(|panel| {
                    let panel = D::of(panel);
                    bot_ids.contains(&ident(panel.g("botId")))
                        && D(space_of(panel.g("spaceId"))).g("builtin").is_str("today")
                        && can_open(panel.g("spaceId")).is_some()
                })
                .map(|panel| panel_view(panel, true, &in_chat, acts(can_open(D::of(panel).g("spaceId"))) && can("today", Some("manage"))))
                .collect()
        } else {
            Vec::new()
        };
        out.insert("panels".into(), Value::Array(panels));
        let board = if may_see_today {
            parts_d
                .g("board")
                .list()
                .iter()
                .filter(|item| {
                    let item = D::of(item);
                    bot_ids.contains(&ident(item.g("botId")))
                        && D(space_of(item.g("spaceId"))).g("builtin").str().is_some_and(|builtin| BUILTINS.contains(&builtin))
                        && can_open(item.g("spaceId")).is_some()
                })
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        out.insert("board".into(), Value::Array(board));
    } else {
        let open_to = |item: &&Value| !D::of(item).g("botId").truthy() || bot_ids.contains(&ident(D::of(item).g("botId")));
        let may_see_today = can("today", None);
        out.insert(
            "panels".into(),
            Value::Array(if may_see_today { parts_d.g("panels").list().iter().filter(open_to).cloned().collect() } else { Vec::new() }),
        );
        out.insert("board".into(), Value::Array(if may_see_today { parts_d.g("board").list().iter().filter(open_to).cloned().collect() } else { Vec::new() }));
    }
    out.insert(
        "skills".into(),
        if can("skills", None) { scrub(&parts_d.g("skills").0.filter(|value| !value.is_null()).cloned().unwrap_or_else(empty_skills)) } else { empty_skills() },
    );
    out.insert(
        "mcp".into(),
        if can("mcp", None) {
            let mine: Vec<Value> =
                parts_d.g("mcp").list().iter().filter(|server| !D::of(server).g("person").truthy() || D::of(server).g("person") == me_d).cloned().collect();
            Value::Array(
                mine.iter()
                    .map(scrub)
                    .map(|server| {
                        if server.is_object() {
                            Value::Object(spread_without(D::of(&server), &["backgroundSync", "recordTypes", "inferredRecordTypes"]))
                        } else {
                            server
                        }
                    })
                    .collect(),
            )
        } else {
            Value::Array(Vec::new())
        },
    );
    out.insert(
        "plugins".into(),
        if can("plugins", None) {
            scrub(&parts_d.g("plugins").0.filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::Array(Vec::new())))
        } else {
            Value::Array(Vec::new())
        },
    );
    out.insert("settings".into(), Value::Object(member_settings(parts_d, view_d, &can, may_manage)));
    // The artifact index's count of changes only: a phone asks again for a picture it looked up before the index had it.
    // `feedBrief` rev signals a person's own Feed Brief changed without putting anyone's brief text in the shared snapshot.
    let revs = parts_d.g("revs");
    let finite = |value: D| value.0.is_some_and(crate::views::is_finite_number);
    let mut revs_out = Map::new();
    if can("wiki", None) {
        revs_out.insert("wiki".into(), if revs.g("wiki").nullish() { 0.into() } else { revs.g("wiki").0.cloned().unwrap_or(Value::Null) });
    }
    if can("agents", Some("chat")) && finite(revs.g("artifacts")) {
        put_defined(&mut revs_out, "artifacts", revs.g("artifacts"));
    }
    if can("today", Some("view")) && finite(revs.g("feedBrief")) {
        put_defined(&mut revs_out, "feedBrief", revs.g("feedBrief"));
    }
    out.insert("revs".into(), Value::Object(revs_out));
    // The owner's name as a person comes with the owner's own team part; else the computer's name stands in.
    let owner_name = find_id(parts_d.g("team").g("people"), D::of(&Value::from(OWNER)));
    let owner_name = match D(owner_name).g("name") {
        name if name.nullish() => parts_d.g("meta").g("name"),
        name => name,
    };
    let mut team_out = team_part(team, false, principal, owner_name.0, extra.member_devices);
    // Who is on the team is for someone who can start a chat and invite to it. Anyone else gets the
    // owner and the people of the chats they are in.
    if !can("agents", Some("chat")) || !can("chats", Some("invite")) {
        let mut known: HashSet<String> = HashSet::from([ident(D::of(&Value::from(OWNER))), ident(me_d)]);
        for chat in &shared {
            let chat = D::of(chat);
            known.insert(if chat.g("createdBy").truthy() { ident(chat.g("createdBy")) } else { ident(D::of(&Value::from(OWNER))) });
            known.extend(team_d.g("chats").by(chat.g("id")).list().iter().map(|person| ident(D::of(person))));
        }
        if let Some(Value::Array(people)) = team_out.get_mut("people") {
            people.retain(|person| known.contains(&ident(D::of(person).g("id"))));
        }
    }
    let capabilities = parts_d.g("meta").g("capabilities").arr().map(|names| {
        Value::Array(
            names
                .iter()
                .filter(|name| {
                    name.as_str().is_none_or(|name| ![COMPUTER_USE_MODEL_CAP, AVATAR_MODEL_CAP, "personalities-v1", "generated-avatars-v1"].contains(&name))
                })
                .cloned()
                .collect(),
        )
    });
    out.insert("team".into(), team_out);
    let mut meta = spread(parts_d.g("meta"));
    if let Some(capabilities) = capabilities {
        meta.insert("capabilities".into(), capabilities);
    }
    let mut you = Map::new();
    you.insert("kind".into(), "member".into());
    put_defined(&mut you, "memberId", me_d);
    put_defined(&mut you, "name", principal_d.g("name"));
    if let Some(avatar) = avatar_d(team_d, me_d) {
        you.insert("avatar".into(), avatar.into());
    }
    meta.insert("you".into(), Value::Object(you));
    out.insert("meta".into(), Value::Object(meta));
    Value::Object(out)
}
