//! What the window shows of a computer in use, and the small rules about which calls go where. It
//! follows the pure parts of `desktop/desktop/remotehosts.mjs`: `snapshotOf`, `splitPreferences`,
//! `windowPreferences`, `isSkippedMarkReadError`, `phoneView`, `blockedSentence` and the tables
//! `HERE` and `LINK_NAMES`.

use std::sync::OnceLock;

use bk_base::js;
use bk_base::json::{Map, Value, json, truthy};
use regex::Regex;

use crate::owner_calls::{DIALOG_CALLS, LOCAL_ONLY, OWNER_ONLY, update_host};

/// What this app can do as a client, by the name another build would look for.
pub const REMOTE_HOSTS: &str = "remote-hosts-v1";
/// A host whose owner can rename it from any device (`link.host.rename`).
pub const HOST_RENAME: &str = "host-rename-v1";
/// A client follows at most this many chats in detail (the link's own limit).
pub const WATCHED: usize = 4;

const UNAVAILABLE_MEMBER_CHAT: &str = "That chat belongs to the owner or another member.";

/// Settings that belong only to this local computer, never synced to or from another host.
pub const OWN_SETTINGS: [&str; 6] = ["aiSharing", "background", "onboarded", "quickChat", "holdDictate", "dock"];
/// Settings synced across devices: written to both the active host and local workspace when connected remotely.
pub const SYNCED_SETTINGS: [&str; 7] = ["appearance", "sidebar", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters", "usageViews"];

/// Calls about this window and this computer: they run here whichever host is shown.
pub const HERE: &[&str] = &[
    "installedFaces",
    "faceCatalog",
    "installFace",
    "ensureFaces",
    "removeFace",
    "purgeFaces",
    "renderGeneratedFace",
    "snapshot",
    "appInfo",
    "sendFeedback",
    "appUpdateStatus",
    "checkAppUpdate",
    "installAppUpdate",
    "setAppUpdateAuto",
    "setAppUpdatePreview",
    "goBackAppUpdate",
    "dismissAppUpdateCopy",
    "openAppRelease",
    "telemetryStatus",
    "setTelemetry",
    "viewing",
    "chooseFiles",
    "savePastedFile",
    "clipboardFiles",
    "openLink",
    "copyText",
    "saveCardImage",
    "saveMessagePdf",
    "saveChatExport",
    "showEmojiPanel",
    "artifactMessagePage",
    "artifactMedia",
    "closeArtifactMedia",
    "openFilePage",
    "closeFilePage",
    "artifactCopy",
    "artifactShare",
    "exportPdf",
    "openSignIn",
    "startDictation",
    "quickChatStatus",
    "quickChatHide",
    "quickChatOpenInBotkins",
    "computerAccess",
    "localDevice", // A device can only consent to sharing at its own window.
    "requestComputerAccess",
    "holdDictateStatus",
    "holdDictateRequestPermission",
    "holdDictateOpenPermissionSettings",
    "holdDictateComplete",
    "holdDictatePhase",
    "holdDictatePause",
    "holdDictateKeys",
    "remoteHosts",
    "cancelPausedUpload",
    "remoteScreen",
    "pairRemoteHost",
    "takeTeamJoin",
    "takeOpenSpace",
    "takeOpenRecipe",
    "previewStudioFile",
    "findTeamInvite",
    "startTeamJoin",
    "checkTeamJoin",
    "teamJoins",
    "cancelTeamJoin",
    "useRemoteHost",
    "setUnifiedHosts",
    "setUnifiedHostIncluded",
    "setSettingsHost",
    "forgetRemoteHost",
    "renameRemoteHost",
    "renameLocalHost",
    "fleetStatus",
    "fleetCheck",
    "fleetInstall",
    "fleetSetAuto",
    "fleetPairStart",
    "fleetPairCancel",
    "fleetDevices",
    "profileStatus",
    "profileStart",
    "profileOpen",
    "profileFinish",
    "profileRefresh",
    "profileHome",
    "profileUpdate",
    "profileDisconnect",
    "profileReconnect",
    "profileDeleteAccount",
    "profileOptOut",
    "profileSignOut",
    "profileApprove",
    "profileRevoke",
    "profileConnect",
    "profileMarkMigrationPrompted",
];

/// Window calls that are the link's own on another computer, by the name the link knows them.
pub const LINK_NAMES: &[(&str, &str)] = &[
    ("inviteToChat", "link.team.inviteToChat"),
    ("removeFromChat", "link.team.removeFromChat"),
    ("voiceOptions", "link.voice.options"),
    ("stepDetail", "link.step"),
    ("saveSavedCredential", "link.credentials.save"),
    ("removeSavedCredential", "link.credentials.remove"),
    ("checkSavedCredential", "link.credentials.check"),
    ("passwordManagers", "link.credentials.managers"),
    ("unlockPasswordManager", "link.credentials.unlock"),
    ("lockPasswordManager", "link.credentials.lock"),
    ("passwordManagerVaults", "link.credentials.vaults"),
    ("passwordManagerItems", "link.credentials.items"),
    ("passwordManagerItem", "link.credentials.item"),
    ("linkPasswordManagerField", "link.credentials.link"),
    ("copyPasswordManagerField", "link.credentials.copy"),
    ("credentialGrants", "link.credentials.grants"),
    ("setCredentialGrant", "link.credentials.setGrant"),
    ("revokeCredentialGrant", "link.credentials.revokeGrant"),
    ("credentialAudit", "link.credentials.audit"),
    ("recipientGrants", "link.recipients.grants"),
    ("setRecipientGrant", "link.recipients.setGrant"),
    ("revokeRecipientGrant", "link.recipients.revokeGrant"),
    ("recipientAudit", "link.recipients.audit"),
    ("otpHandles", "link.otp.list"),
    ("revokeOtpHandle", "link.otp.revoke"),
    ("protonPassInstallPlan", "link.credentials.protonPassInstallPlan"),
    ("protonPassInstall", "link.credentials.protonPassInstall"),
    ("protonPassSignInStart", "link.credentials.protonPassSignInStart"),
    ("protonPassSignInRead", "link.credentials.protonPassSignInRead"),
    ("protonPassSignInInput", "link.credentials.protonPassSignInInput"),
    ("protonPassSignInCancel", "link.credentials.protonPassSignInCancel"),
    ("protonPassDisconnect", "link.credentials.protonPassDisconnect"),
];

fn missing_chat() -> &'static (Regex, Regex, Regex) {
    static RE: OnceLock<(Regex, Regex, Regex)> = OnceLock::new();
    RE.get_or_init(|| {
        // JS `\b` is ASCII; `(?!\s+flag\b)` is done by hand on what follows the match.
        (
            Regex::new(r"(?i)^unknown chat(?-u:\b)").expect("a fixed pattern"),
            Regex::new(r"(?i)^\s+flag(?-u:\b)").expect("a fixed pattern"),
            Regex::new(r"(?i)(?-u:\b)chat(?-u:\b).*(?-u:\b)(?:no longer (?:exists|available)|not found|gone)(?-u:\b)").expect("a fixed pattern"),
        )
    })
}

/// Per-chat `setChatFlags` fallback errors that mean the chat is gone or not visible to this member.
pub fn is_skipped_mark_read_error(message: &str) -> bool {
    let text = js::trim(message);
    let (unknown, flag, gone) = missing_chat();
    let unknown_chat = unknown.find(text).is_some_and(|found| !flag.is_match(&text[found.end()..]));
    text == UNAVAILABLE_MEMBER_CHAT || unknown_chat || gone.is_match(text)
}

/// `text(value, most)`: a string with something in it, trimmed and cut to `most` units; else "".
pub fn text(value: &Value, most: usize) -> String {
    match value.as_str() {
        Some(held) if !js::trim(held).is_empty() => js::head(js::trim(held), most).to_owned(),
        _ => String::new(),
    }
}

/// `text(value)` with the usual 60 units.
pub fn text60(value: &Value) -> String {
    text(value, 60)
}

/// Why a call isn't sent to another computer, as a next step rather than a dead end: a member's window
/// is told it is the owner's, a call of this window's own says where it works, and anything else says to update.
pub fn blocked_sentence(name: &str, member: bool, host_name: &str) -> String {
    if member {
        return OWNER_ONLY.to_owned();
    }
    if DIALOG_CALLS.iter().any(|(call, _)| *call == name) || LOCAL_ONLY.iter().any(|(call, _)| *call == name) {
        return format!("Choose This computer to do that here, or do it on {host_name}.");
    }
    update_host(host_name)
}

/// The other computer's phone access as Settings › Phones reads it: no system permissions of this
/// computer's are shown for it.
pub fn phone_view(value: &Value) -> Value {
    let Some(map) = value.as_object() else { return value.clone() };
    let Some(screen) = map.get("screen").filter(|screen| truthy(screen)) else { return value.clone() };
    let mut out = map.clone();
    out.insert("addresses".into(), if map.get("addresses").is_some_and(Value::is_array) { map["addresses"].clone() } else { json!([]) });
    let mut shown = spread(screen);
    if shown.get("viewers").is_none_or(Value::is_null) {
        shown.insert("viewers".into(), json!([]));
    }
    shown.insert("permissions".into(), json!({ "system": false }));
    out.insert("screen".into(), Value::Object(shown));
    Value::Object(out)
}

/// What JavaScript does to an object's keys: those that are array indexes ("0", "1", …) come first, in
/// number order, and the rest follow in the order they were added.
fn index_keys_first(map: Map) -> Map {
    let is_index = |key: &str| key.parse::<u32>().is_ok_and(|number| number != u32::MAX && number.to_string() == key);
    let mut indexes: Vec<(String, Value)> = map.iter().filter(|(key, _)| is_index(key)).map(|(key, value)| (key.clone(), value.clone())).collect();
    indexes.sort_by_key(|(key, _)| key.parse::<u32>().unwrap_or(0));
    let rest = map.into_iter().filter(|(key, _)| !is_index(key));
    indexes.into_iter().chain(rest).collect()
}

/// `{ ...value }`: the keys of an object, of an array by place and of a string by unit; nothing else has any.
/// (A lone half of a surrogate pair, which JSON can't hold, is written as U+FFFD.)
fn spread(value: &Value) -> Map {
    match value {
        Value::String(text) => char::decode_utf16(text.encode_utf16())
            .enumerate()
            .map(|(at, unit)| (at.to_string(), Value::String(unit.unwrap_or('\u{fffd}').to_string())))
            .collect(),
        Value::Object(map) => map.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect(),
        _ => Map::new(),
    }
}

/// `value ?? other`.
fn or<'a>(value: Option<&'a Value>, other: &'a Value) -> &'a Value {
    value.filter(|held| !held.is_null()).unwrap_or(other)
}

/// A settings change made while another computer is in use, in two: what applies to this computer
/// (`own`) and what is sent to the remote host (`theirs`). Synced settings go to both so local and
/// remote stay aligned across desktop and mobile. Either may be `None`.
pub fn split_preferences(patch: &Value) -> (Option<Map>, Option<Map>) {
    let (mut own, mut theirs) = (Map::new(), Map::new());
    // `Object.entries(patch && typeof patch === "object" ? patch : {})`: a string is not spread here.
    let entries = if patch.is_string() { Map::new() } else { spread(patch) };
    for (key, value) in entries {
        if OWN_SETTINGS.contains(&key.as_str()) {
            own.insert(key, value);
        } else if SYNCED_SETTINGS.contains(&key.as_str()) {
            own.insert(key.clone(), value.clone());
            theirs.insert(key, value);
        } else {
            theirs.insert(key, value);
        }
    }
    ((!own.is_empty()).then_some(own), (!theirs.is_empty()).then_some(theirs))
}

/// The window and the Undo guard must agree when an older host omits a synced field.
pub fn window_preferences(parts: &Value, own: &Value) -> Value {
    let local = or(Some(own), &Value::Null);
    let mut settings = parts.get("settings").map(spread).unwrap_or_default();
    for key in OWN_SETTINGS {
        if let Some(held) = local.get(key) {
            settings.insert(key.to_owned(), held.clone());
        }
    }
    // The person's own choice in this window: another computer's never stands in for a missing one.
    if local.get("aiSharing").is_none() {
        settings.shift_remove("aiSharing");
    }
    for key in SYNCED_SETTINGS {
        let Some(held) = local.get(key) else { continue };
        match settings.get(key) {
            None => {
                settings.insert(key.to_owned(), held.clone());
            }
            Some(theirs) if key == "appearance" || key == "chatDisplay" => {
                let mut merged = spread(held);
                for (name, value) in spread(theirs) {
                    merged.insert(name, value);
                }
                settings.insert(key.to_owned(), Value::Object(index_keys_first(merged)));
            }
            Some(_) => {}
        }
    }
    Value::Object(settings)
}

/// The key a Map keys a run's id by.
fn run_key(run: &Value) -> String {
    run.get("id").map_or_else(|| "\u{0}undefined".to_owned(), |id| id.to_string())
}

/// Like a JS `Map`: setting a key again keeps its place.
#[derive(Default)]
struct Detailed(Vec<(String, Value)>);

impl Detailed {
    fn set(&mut self, run: &Value) {
        let key = run_key(run);
        match self.0.iter_mut().find(|(held, _)| *held == key) {
            Some(slot) => slot.1 = run.clone(),
            None => self.0.push((key, run.clone())),
        }
    }

    fn get(&self, key: &str) -> Option<&Value> {
        self.0.iter().find(|(held, _)| held == key).map(|(_, run)| run)
    }
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `Object.entries(value)`.
fn entries(value: &Value) -> Vec<(String, Value)> {
    spread(value).into_iter().collect()
}

/// Live text by chat. A computer can say only whether there is some (`quietLive`), and the window reads text: a
/// running reply is there without its words, and no thinking is left out.
fn live_text(by_chat: Option<&Value>, keep_empty: bool) -> Value {
    let texts = entries(by_chat.unwrap_or(&Value::Null)).into_iter().filter_map(|(id, held)| match held {
        Value::String(_) => Some((id, held)),
        _ if keep_empty || held == Value::Bool(true) => Some((id, Value::String(String::new()))),
        _ => None,
    });
    Value::Object(texts.collect())
}

/// `{ ...(condition && { key: value }) }`.
fn put(map: &mut Map, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), value);
    }
}

fn has_capability(parts: &Value, name: &str) -> bool {
    parts.get("meta").and_then(|meta| meta.get("capabilities")).and_then(Value::as_array).is_some_and(|all| all.iter().any(|held| held.as_str() == Some(name)))
}

fn finite(value: Option<&Value>) -> Option<&Value> {
    value.filter(|held| held.is_number() && held.as_f64().is_some_and(f64::is_finite))
}

/// The host's state as the window reads it, from the link's parts: `parts` by name, with `chat:<id>`
/// (a page of a chat's messages and their runs) and `run:<id>` (a chat's running turn) for the chats
/// being followed. `own` is this computer's own settings: how the window looks stays the person's choice here.
pub fn snapshot_of(parts: &Value, own: &Value) -> Value {
    let empty = json!({});
    let live = or(parts.get("live"), &empty);
    let mut detailed = Detailed::default();
    let mut chats = Vec::new();
    for summary in list(parts.get("chats")) {
        let id = summary.get("id").map_or_else(|| "undefined".to_owned(), js::string);
        let detail = parts.get(format!("chat:{id}")).filter(|detail| truthy(detail));
        for run in list(detail.and_then(|detail| detail.get("runs"))) {
            detailed.set(run);
        }
        if let Some(running) = parts.get(format!("run:{id}"))
            && running.get("id").is_some_and(truthy)
        {
            detailed.set(running);
        }
        let context = parts.get(format!("context:{id}")).filter(|part| truthy(part));
        let mut chat = spread(summary);
        put(&mut chat, "context", context.cloned());
        chat.insert("messages".into(), or(detail.and_then(|detail| detail.get("messages")), &json!([])).clone());
        let loaded = match detail {
            Some(detail) => {
                let total = detail
                    .get("total")
                    .filter(|total| !total.is_null())
                    .cloned()
                    .or_else(|| detail.get("messages").and_then(|messages| messages.as_array()).map(|messages| json!(messages.len())))
                    .unwrap_or(json!(0));
                json!({ "from": or(detail.get("from"), &json!(0)), "total": total })
            }
            None => Value::Null,
        };
        chat.insert("loaded".into(), loaded);
        put(&mut chat, "pane", detail.and_then(|detail| detail.get("pane")).filter(|pane| truthy(pane)).cloned());
        put(&mut chat, "todos", detail.and_then(|detail| detail.get("todos")).filter(|todos| truthy(todos)).cloned());
        chats.push(Value::Object(chat));
    }
    let listed = list(parts.get("runs"));
    let seen: Vec<String> = listed.iter().map(run_key).collect();
    let mut runs: Vec<Value> = listed.iter().map(|run| detailed.get(&run_key(run)).unwrap_or(run).clone()).collect();
    runs.extend(detailed.0.iter().filter(|(key, _)| !seen.contains(key)).map(|(_, run)| run.clone()));

    let mut out = Map::new();
    out.insert("settings".into(), window_preferences(parts, own));
    put(&mut out, "team", parts.get("team").filter(|team| truthy(team)).cloned());
    if let Some(phones) = parts.get("phones").filter(|phones| truthy(phones) && (phones.is_object() || phones.is_array())) {
        let shown: Vec<Value> = entries(phones)
            .into_iter()
            .filter(|(_, phone)| !matches!(phone.get("kind").and_then(Value::as_str), Some("gadget" | "browser")))
            .map(|(id, phone)| {
                let mut item = Map::new();
                item.insert("id".into(), Value::String(id));
                for key in ["name", "kind", "platform"] {
                    put(&mut item, key, phone.get(key).cloned());
                }
                let routines = phone.get("push").and_then(|push| push.get("routines"));
                item.insert("canNotify".into(), Value::Bool(routines == Some(&Value::Bool(true))));
                Value::Object(item)
            })
            .collect();
        out.insert("remotePhones".into(), Value::Array(shown));
    }
    out.insert("bots".into(), or(parts.get("bots"), &json!([])).clone());
    out.insert("sections".into(), or(parts.get("sections"), &json!([])).clone());
    put(&mut out, "chatSections", parts.get("chatSections").filter(|held| held.is_array()).cloned());
    out.insert("chats".into(), Value::Array(chats));
    out.insert("runs".into(), Value::Array(runs));
    out.insert("streams".into(), live_text(live.get("streams"), true));
    out.insert("intents".into(), or(live.get("intents"), &empty).clone());
    out.insert("thinking".into(), live_text(live.get("thinking"), false));
    for key in ["speakers", "typing", "compactions", "queued"] {
        out.insert(key.into(), or(live.get(key), &empty).clone());
    }
    out.insert("requests".into(), or(live.get("requests"), &json!([])).clone());
    put(&mut out, "childWork", parts.get("childWork").filter(|held| held.is_array()).cloned());
    out.insert("panels".into(), or(parts.get("panels"), &json!([])).clone());
    out.insert("board".into(), or(parts.get("board"), &json!([])).clone());
    let you = parts.get("meta").and_then(|meta| meta.get("you"));
    let owner = you.and_then(|you| you.get("kind")).and_then(Value::as_str) == Some("owner");
    if owner && has_capability(parts, "continuous-improvement-v1") {
        put(&mut out, "improvement", parts.get("improvement").filter(|held| truthy(held)).cloned());
    }
    put(&mut out, "spaces", parts.get("spaces").filter(|held| held.is_array()).cloned());
    if owner && let Some(admin) = you.and_then(|you| you.get("admin")).filter(|admin| admin.is_boolean()) {
        out.insert("adminMode".into(), admin.clone());
    }
    for key in ["tasks", "workflows", "workflowRuns", "channels"] {
        out.insert(key.into(), or(parts.get(key), &json!([])).clone());
    }
    put(&mut out, "proactive", parts.get("proactive").filter(|held| truthy(held)).cloned());
    out.insert("projects".into(), or(parts.get("projects"), &json!([])).clone());
    out.insert("mcpServers".into(), or(parts.get("mcp"), &json!([])).clone());
    out.insert("plugins".into(), or(parts.get("plugins"), &json!([])).clone());
    out.insert("skills".into(), or(parts.get("skills"), &json!({ "folders": [], "plugins": [], "disabled": [] })).clone());
    out.insert("templates".into(), or(parts.get("templates"), &json!([])).clone());
    let revs = parts.get("revs");
    let rev = |key: &str| or(revs.and_then(|revs| revs.get(key)), &json!(0)).clone();
    out.insert("wiki".into(), json!({ "revision": rev("wiki") }));
    out.insert("artifacts".into(), json!({ "revision": rev("artifacts") }));
    if let Some(hooks) = finite(revs.and_then(|revs| revs.get("hooks"))) {
        out.insert("hooks".into(), json!({ "revision": hooks }));
    }
    out.insert("providers".into(), json!({ "revision": rev("providers") }));
    if let Some(brief) = finite(revs.and_then(|revs| revs.get("feedBrief"))) {
        out.insert("feedBriefRevision".into(), brief.clone());
    }
    // Things of the host's own computer that a client has no part in.
    out.insert("frames".into(), json!([]));
    out.insert("apps".into(), json!([]));
    out.insert("macTools".into(), json!({ "available": false }));
    Value::Object(out)
}
