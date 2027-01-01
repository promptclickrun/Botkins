//! Whether a person may make a call: one refusal sentence, or nothing when it may proceed.
//!
//! Follows mobile/link-host/team.mjs (`authorize` and what it reads). The link runs it on every
//! call. The owner may do anything, apart from what only the owner's own phone or computer may do.
//! A member's role says which kinds of call they may make, and then what the call names must be
//! theirs: the chat they are in, the bot, project, task or space their role sees.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{
    Value,
    js::{self, trim_start},
};
use regex::Regex;

use crate::{
    Policy,
    dynamic::{D, keys_of, string_of},
    lookups::{Lookups, lookup},
    roles::{allows, bundle_create_refusal, page_allowed, project_allowed, role_for, visible_d},
    routine_chat::is_routine_chat,
    settings_sync::{carousel_order_field, chat_chip_order_field, chat_display_field, is_computer_use_settings_call},
    space_rules::space_rule,
    tables::{OWNER_DEVICE_ONLY, POLICY},
    task_factory::task_filters_field,
    task_roles::{TaskContext, member_can_access_task, member_can_interject_task},
    views::{OWNER, in_chat_d},
    work::{is_geofence_routine_chat, is_geofence_workflow, reviewable, task_allowed, workflow_visible},
};

static TEAM_METHODS: LazyLock<HashMap<&'static str, Policy>> = LazyLock::new(|| POLICY.iter().copied().collect());

/// What a call needs. A call that is not listed is the owner's.
pub fn policy_of(method: &str) -> Policy {
    TEAM_METHODS.get(method).copied().unwrap_or(Policy::Owner)
}

/// Every call that is listed, with what it needs, in the order the JavaScript lists them.
pub fn team_methods() -> &'static [(&'static str, Policy)] {
    POLICY
}

/// Calls only an owner's own phone or computer makes, never a gadget, though a gadget is the owner's too: the
/// computer's credentials and grants, its node host, its tool vault, its phone access, relay and screen.
pub fn owner_device_only(method: &str) -> bool {
    OWNER_DEVICE_ONLY.contains(&method)
}

const ISOLATED_CALLS: &[&str] = &[
    "link.chat.typing",
    "link.messages",
    "link.step",
    "link.team.removeFromChat",
    "link.chats.setSection",
    "link.chats.setMessagePin",
    "createChat",
    "mainChat",
    "send",
    "stop",
    "unqueue",
    "setChatFlags",
    "markChatsRead",
    "exportChatText",
    "mentionables",
    "wikiTree",
    "wikiPage",
    "saveWikiPage",
    "workflowsList",
    "projectArtifacts",
    "artifacts.read",
    "artifacts.thumbnail",
    "addTodo",
    "updateTodo",
    "moveTodo",
    "deleteTodo",
    "channelWork.saveGoal",
    "channelWork.removeGoal",
    "saveTask",
    "moveTask",
];

/// The calls on one tool server (its id first) that a member may make only on an account of their own.
const MEMBER_SERVER_CALLS: &[&str] = &[
    "setMcpServerEnabled",
    "removeMcpServer",
    "testMcpServer",
    "signInMcpServer",
    "cancelMcpSignIn",
    "signOutMcpServer",
    "link.startMcpSignIn",
    "link.finishMcpSignIn",
];

/// Calls a member always makes on their own: their own phone's switches, leaving, their picture.
const SELF_METHODS: &[&str] = &[
    "link.push.register",
    "link.push.prefs",
    "link.push.unregister",
    "link.push.presence",
    "link.push.activity",
    "link.push.sealTest",
    "link.profile.bind",
    "link.profile.unbind",
    "link.device.enrollment",
    "link.sync",
    "link.unpair",
    "setMyAvatar",
    "link.feedback.send",
];

const BOT_METHODS: &[&str] = &[
    "updateBot",
    "setBotProactive",
    "proactiveAct",
    "proactiveTraces",
    "proactiveTrace",
    "setBotFlags",
    "makePrimary",
    "reorderBots",
    "deleteBot",
    "duplicateBot",
    "setBotAccess",
    "setBotIntegrations",
    "botTools",
    "setBotToolPolicy",
    "botMemory",
    "setBotMemory",
    "botMemoryHistory",
    "botMemorySearch",
    "botMemoryExplain",
    "botMemoryForget",
    "botMemoryUndoForget",
    "botMemoryErase",
    "setBotContinuityShare",
    "botMemoryImportConnectors",
    "botMemoryImportUploadChunk",
    "botMemoryImportParse",
    "botMemoryImportStatus",
    "botMemoryImportConfirm",
    "botMemoryImportCancel",
    "botProfile",
    "setBotProfile",
    "botVoiceContext",
    "rebuildBotVoiceContext",
    "botLearning",
    "setBotLearning",
    "saveTemplate",
    "exportTemplateText",
    "link.setLook",
];

const CHAT_METHODS: &[&str] = &[
    "updateTopicChannel",
    "changeMainFork",
    "setChatFlags",
    "renameChat",
    "regenerateChatTitle",
    "exportChatText",
    "deleteChat",
    "forkChat",
    "reactToMessage",
    "chat.a2uiAction",
    "chat.a2uiFunction",
    "chat.a2uiPatchData",
    "warmChat",
    "setChatProject",
    "recordVoiceLine",
    "send",
    "stop",
    "stopHelper",
    "childWorkDetail",
    "messageWorker",
    "unqueue",
    "sendNow",
    "compact",
    "sideQuestion",
    "clearApprovals",
    "link.messages",
    "link.step",
    "sidePane",
    "changeSchedule",
    "link.voice.live",
    "link.team.inviteToChat",
    "link.team.removeFromChat",
    "link.chats.setSection",
    "link.chats.setMessagePin",
    "mcpApps.view",
    "mcpApps.callTool",
    "mcpApps.readResource",
    "images.retry",
];

/// What only the person who started a chat (or the owner) may do to it; someone invited may not.
const CREATOR_METHODS: &[&str] = &[
    "updateTopicChannel",
    "changeMainFork",
    "renameChat",
    "regenerateChatTitle",
    "deleteChat",
    "setChatProject",
    "changeSchedule",
    "setModel",
    "clearApprovals",
    "compact",
    "link.team.inviteToChat",
];

/// A routine is its chat: these take the routine's (chat's) id first ("routine-owner-v1").
const ROUTINE_METHODS: &[&str] = &["updateRoutine", "setRoutineEnabled", "deleteRoutine", "runRoutine", "duplicateRoutine", "routineRuns", "routineRunDetail"];

const BROWSER_ALLOWED_METHODS: &[&str] =
    &["link.sync", "link.follow", "link.unfollow", "link.unpair", "link.upload", "link.browser.state", "link.browser.answer"];

/// Chat actions are additional to the basic agent permission. Reading, sending and changing who can
/// participate are different decisions.
pub const CHAT_ACTIONS: &[(&str, &str)] = &[
    ("createChat", "create"),
    ("createGroupChat", "create"),
    ("createTopicChannel", "create"),
    ("updateTopicChannel", "manage"),
    ("mainChat", "create"),
    ("forkChat", "create"),
    ("link.team.inviteToChat", "invite"),
    ("stop", "control"),
    ("stopHelper", "control"),
    ("unqueue", "control"),
    ("sendNow", "control"),
    ("retry", "control"),
    ("renameChat", "manage"),
    ("regenerateChatTitle", "manage"),
    ("changeMainFork", "manage"),
    ("compact", "manage"),
    ("clearApprovals", "manage"),
    ("deleteChat", "delete"),
    ("exportChatText", "export"),
    ("link.upload", "upload"),
    ("link.voice.live", "voice"),
    ("link.voice.speak", "voice"),
    ("link.voice.transcribe", "voice"),
    ("recordVoiceLine", "voice"),
];

/// Whether a role sees a chat: its bots and its kind are the role's.
pub(crate) fn role_sees_chat(role: D, chat: D) -> bool {
    chat.truthy()
        && !chat.g("hostDispatch").truthy()
        && !chat.0.is_some_and(is_geofence_routine_chat)
        && allows(role.g("perms"), "agents", "view")
        && allows(role.g("perms"), "chats", "view")
        && std::iter::once(chat.g("botId")).chain(chat.g("botIds").list().iter().map(D::of)).all(|id| visible_d(role, id))
        && (!chat.0.is_some_and(is_routine_chat) || allows(role.g("perms"), "routines", "view"))
}

/// Whether a person is in a chat and, for a member, their role still sees it. The same decision for
/// pushes, live activity, history and snapshots.
pub fn member_in_chat(team: &Value, chat: &Value, person: &str) -> bool {
    in_chat_d(D::of(team), D::of(chat), person) && (person == OWNER || role_sees_chat(D(crate::roles::role_of_member(team, person)), D::of(chat)))
}

/// In addition to the usual role and chat checks, a worker's question is for the
/// person who delegated the work. An absent author means it is the owner's.
pub fn member_request(request: &Value, person: &str) -> bool {
    let request = D::of(request);
    !request.g("ownerOnly").truthy()
        && !request.g("kind").is_str("permission")
        && !request.g("kind").is_str("secure")
        && (!request.g("worker").truthy() || (!person.is_empty() && request.g("askedBy").g("memberId").is_str(person)))
}

fn is_mark_read_only(patch: D) -> bool {
    // Marking a chat or its updates seen asks for no more than seeing the chat.
    patch.obj().is_some_and(|fields| fields.len() == 1 && (fields.get("unread") == Some(&Value::Bool(false)) || fields.contains_key("updatesSeenAt")))
}

fn is_member_view_prefs_only(patch: D) -> bool {
    let Some(fields) = patch.obj() else {
        return false;
    };
    if fields.is_empty() || !fields.keys().all(|key| crate::roles::MEMBER_VIEW_PREFERENCE_FIELDS.contains(&key.as_str())) {
        return false;
    }
    if fields.contains_key("showRoutineChats") && !patch.g("showRoutineChats").0.is_some_and(Value::is_boolean) {
        return false;
    }
    if fields.contains_key("chatDisplay") && chat_display_field(patch.g("chatDisplay").0, None).is_err() {
        return false;
    }
    if fields.contains_key("carouselOrder") && carousel_order_field(patch.g("carouselOrder").0).is_err() {
        return false;
    }
    if fields.contains_key("chatChipOrder") && chat_chip_order_field(patch.g("chatChipOrder").0).is_err() {
        return false;
    }
    if fields.contains_key("taskFilters") && task_filters_field(patch.g("taskFilters").0).is_err() {
        return false;
    }
    true
}

/// The bots a call names: one, or a list of them.
fn bot_ids_of<'a>(method: &str, args: &'a [Value]) -> Vec<D<'a>> {
    let named = bot_id_of(method, args);
    match named.arr() {
        Some(items) => items.iter().map(D::of).collect(),
        None if named.nullish() => Vec::new(),
        None => vec![named],
    }
}

fn bot_id_of<'a>(method: &str, args: &'a [Value]) -> D<'a> {
    let arg = |index: usize| D(args.get(index));
    if BOT_METHODS.contains(&method) {
        return if method != "exportTemplateText" && arg(0).str().is_some() { arg(0) } else { arg(0).g("botId") };
    }
    match method {
        "mainChat" | "createChat" | "catalog" | "createGroupChat" | "createTopicChannel" => arg(0),
        "updateTopicChannel" => arg(1),
        "spaces.newPanel" | "spaces.ask" => {
            let bot = arg(0).g("botId");
            if bot.str().is_some() { bot } else { D::of(&EMPTY) }
        }
        "createRoutine" => arg(0).g("botId"),
        "duplicateRoutine" => arg(1),
        "link.voice.live" | "link.voice.speak" | "link.voice.previewLive" => arg(0).g("botId"),
        "setModel" if arg(0).is_str("bot") => arg(1),
        "plugins.setBots" if arg(1).arr().is_some() => arg(1),
        "plugins.install" if arg(1).g("bots").arr().is_some() => arg(1).g("bots"),
        "mentionables" => arg(1),
        // The agent picked for a message in a project chat ("project-chat-v1"): a member picks only one their role can use.
        "send" if arg(2).g("agent").g("botId").str().is_some() => arg(2).g("agent").g("botId"),
        _ => D::undefined(),
    }
}

static EMPTY: Value = Value::String(String::new());

/// The chat a call names.
fn chat_id_of<'a>(method: &str, args: &'a [Value], lookups: &'a dyn Lookups) -> D<'a> {
    let arg = |index: usize| D(args.get(index));
    if CHAT_METHODS.contains(&method) {
        return if method == "link.voice.live" {
            arg(0).g("chatId")
        } else if arg(0).str().is_some() {
            arg(0)
        } else {
            D::of(&Value::Null)
        };
    }
    match method {
        "retry" => lookup(lookups, "run", arg(0)).g("chatId"),
        "setModel" if arg(0).is_str("chat") => arg(1),
        "catalog" => {
            if arg(1).truthy() {
                arg(1)
            } else {
                D::of(&Value::Null)
            }
        }
        "mentionables" => {
            if arg(0).truthy() {
                arg(0)
            } else {
                D::of(&Value::Null)
            }
        }
        "respond" => lookup(lookups, "request", arg(0)).g("chatId"),
        "artifacts.resolve" => {
            if arg(0).g("chatId").str().is_some() {
                arg(0).g("chatId")
            } else {
                D::of(&Value::Null)
            }
        }
        _ => D::of(&Value::Null),
    }
}

/// The refusal of a call on a project or a task, or nothing.
fn work_refusal(role: D, method: &str, args: &[Value], lookups: &dyn Lookups) -> &'static str {
    let arg = |index: usize| D(args.get(index));
    let unavailable = "Choose a project shared with your role.";
    let allowed = |id: D| project_allowed(role.0, id.0) && lookup(lookups, "project", id).truthy_or_present();
    match method {
        "artifacts.read" | "artifacts.thumbnail" => {
            let found = lookups.projects().is_some_and(|projects| {
                projects.iter().any(|project| allowed(D::of(project).g("id")) && arg(0).0.is_some_and(|name| D::of(project).g("artifacts").includes(name)))
            });
            if found { "" } else { "Choose a file attached to a shared project." }
        }
        "updateTodo" if !arg(2).truthy() || keys_of(arg(2)).iter().any(|key| key != "text" && key != "done") => "Change the text or check off the item.",
        "saveTask" => {
            let data = arg(0);
            if !allowed(data.g("projectId")) {
                return unavailable;
            }
            let allowed_keys = ["title", "body", "botId", "priority", "projectId", "status"];
            if keys_of(data).iter().any(|key| !allowed_keys.contains(&key.as_str())) || (data.g("status").defined() && !data.g("status").is_str("later")) {
                return "Propose a new task in Later. The owner starts it.";
            }
            if !data.g("botId").nullish() && (!lookup(lookups, "bot", data.g("botId")).truthy_or_present() || !task_allowed(role.0, data.0)) {
                return "Choose a bot available to your role.";
            }
            ""
        }
        "moveTask" => {
            let task = lookup(lookups, "task", arg(0));
            if !task_allowed(role.0, task.0)
                || !allowed(task.g("projectId"))
                || !reviewable(role.0, task.0)
                || !(arg(1).is_str("done") || arg(1).is_str("later"))
            {
                return "Choose a task waiting for a person to review.";
            }
            ""
        }
        _ => {
            if allowed(arg(0)) {
                ""
            } else {
                unavailable
            }
        }
    }
}

/// `D` as a lookup's answer: `!!lookup(...)` for a thing that is there.
trait Found {
    fn truthy_or_present(self) -> bool;
}

impl Found for D<'_> {
    fn truthy_or_present(self) -> bool {
        self.truthy()
    }
}

/// Whether a saved credential's reference (`{ "$credential": id }`) is anywhere in what was sent.
fn names_credential(value: &Value, depth: usize) -> bool {
    match value {
        _ if depth > 32 => false,
        Value::Object(fields) => fields.contains_key("$credential") || fields.values().any(|inner| names_credential(inner, depth + 1)),
        Value::Array(items) => items.iter().any(|inner| names_credential(inner, depth + 1)),
        _ => false,
    }
}

/// `channelKey(t)`: where a notification goes.
fn channel_key(target: D) -> String {
    let part = |value: D| if value.nullish() { String::new() } else { string_of(value) };
    format!("{}\0{}\0{}", part(target.g("connectionId")), part(target.g("conversationId")), part(target.g("threadId")))
}

/// Whether every channel destination in `next` is already in `previous`.
fn only_keeps_notify_channels(previous: &[Value], next: &[Value]) -> bool {
    let had: Vec<String> = previous.iter().map(|target| channel_key(D::of(target))).collect();
    next.iter().all(|target| had.contains(&channel_key(D::of(target))))
}

/// Whether `nodes` give an Output step a channel destination its saved step (in `workflow`) doesn't have.
fn adds_workflow_channels(workflow: D, nodes: D) -> bool {
    let Some(nodes) = nodes.arr() else {
        return false;
    };
    let saved: Vec<(D, &[Value])> = workflow.g("nodes").list().iter().map(|node| (D::of(node).g("id"), D::of(node).g("config").g("channels").list())).collect();
    nodes.iter().any(|node| {
        let node = D::of(node);
        let channels = node.g("config").g("channels");
        let held = saved.iter().rev().find(|(id, _)| *id == node.g("id")).map_or(&[][..], |(_, channels)| channels);
        node.g("kind").is_str("output") && channels.arr().is_some() && channels.has_len() && !only_keeps_notify_channels(held, channels.list())
    })
}

/// Whether `nodes` enable, change, or widen the prompt/input scope of a workflow step's decision gate relative to the saved workflow.
fn adds_or_changes_workflow_gate(workflow: D, nodes: D) -> bool {
    let Some(nodes) = nodes.arr() else {
        return false;
    };
    let effective_kind = |node: D| -> String {
        let kind = node.g("kind");
        match kind.str() {
            Some(known @ ("trigger" | "condition" | "agent" | "model" | "approval" | "output")) => known.to_owned(),
            _ => "agent".to_owned(),
        }
    };
    let norm = |gate: D| -> Option<String> {
        match gate.0 {
            None | Some(Value::Null) | Some(Value::Bool(false)) => None,
            Some(Value::Bool(true)) => Some("{}".to_owned()),
            Some(Value::Object(_)) => {
                if gate.g("enabled").is_false() {
                    None
                } else if gate.g("question").truthy() {
                    Some(js::stringify(&bk_base::json!({ "question": js::trim(&string_of(gate.g("question"))) })))
                } else {
                    Some("{}".to_owned())
                }
            }
            Some(_) => Some("invalid".to_owned()),
        }
    };
    let prompt_of = |node: D| {
        let prompt = node.g("config").g("prompt");
        if prompt.nullish() { String::new() } else { string_of(prompt) }
    };
    let saved: Vec<(D, Option<String>, String)> = workflow
        .g("nodes")
        .list()
        .iter()
        .map(|node| {
            let node = D::of(node);
            if effective_kind(node) == "agent" {
                (node.g("id"), norm(node.g("config").g("gate")), prompt_of(node))
            } else {
                (node.g("id"), None, String::new())
            }
        })
        .collect();
    nodes.iter().any(|node| {
        let node = D::of(node);
        if effective_kind(node) != "agent" {
            return false;
        }
        let Some(next) = norm(node.g("config").g("gate")) else {
            return false;
        };
        let previous = saved.iter().rev().find(|(id, _, _)| *id == node.g("id"));
        match previous {
            None => true,
            Some((_, gate, prompt)) => gate.as_ref() != Some(&next) || prompt_of(node) != *prompt,
        }
    })
}

/// Whether `nodes` contain any attached credentials or external-trigger credential opt-in.
fn has_workflow_credentials(nodes: D) -> bool {
    nodes.list().iter().any(|node| {
        let config = D::of(node).g("config");
        let credentials = config.g("credentials");
        (credentials.defined() && !(credentials.arr().is_some_and(<[Value]>::is_empty))) || config.g("allowExternalCredentials").is_true()
    })
}

static SCHEDULE_COMMAND: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)^/(?:every|after)(?:[{WS}]+((?s:.*)))?$")).expect("a fixed pattern"));
static LIST_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^list$").expect("a fixed pattern"));
static STOP_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)^(?:stop|cancel|remove)[{WS}]")).expect("a fixed pattern"));
static COMPACT_COMMAND: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)^/compact(?:[{WS}]|$)")).expect("a fixed pattern"));

/// What JavaScript's `\s` is.
const WS: &str = r"\t\n\x0B\x0C\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

/// One call's refusal sentence for a person, or "" when the call may proceed.
///
/// `principal` is `{ kind: "owner" }` or `{ kind: "member", memberId, groupId, name }`, `team` the
/// team as stored, `args` the arguments of the call, and `lookups` finds what the call names.
pub fn authorize(principal: &Value, team: &Value, method: &str, args: &[Value], lookups: &dyn Lookups) -> &'static str {
    let principal_d = D::of(principal);
    let team_d = D::of(team);
    let arg = |index: usize| D(args.get(index));
    if lookups.browser() {
        return if BROWSER_ALLOWED_METHODS.contains(&method) { "" } else { "A browser extension can only sync its browser tasks and send browser results." };
    }
    let is_owner = principal_d.g("kind").is_str("owner");
    if is_computer_use_settings_call(method, args) && (!is_owner || lookups.gadget()) {
        return "Change computer-use settings on the owner's phone or computer.";
    }
    if method == "setModel" && arg(0).is_str("avatar") && (!is_owner || lookups.gadget()) {
        return "Choose the avatar model on the owner's phone or computer.";
    }
    if lookups.gadget() {
        if method == "setModel" && arg(0).is_str("decision") {
            return "Change computer-use settings on the owner's phone or computer.";
        }
        // The readers stringify the chat id. Check exactly the chat they would open.
        let stringified = Value::String(string_of(arg(0)));
        let chat_id =
            if ["link.messages", "link.step", "link.push.activity"].contains(&method) { D::of(&stringified) } else { chat_id_of(method, args, lookups) };
        let request = lookup(lookups, "request", arg(0));
        if (method == "respond" && (request.g("group").truthy() || request.g("dispatch").truthy() || request.g("review").truthy()))
            || lookup(lookups, "chat", chat_id).g("hostDispatch").truthy()
        {
            return "Open the Teamwork request on the owner's computer or paired phone.";
        }
        // What an owner's own phone or computer may do for the computer itself, a gadget may not.
        if owner_device_only(method) {
            return "Do that from your phone or computer.";
        }
        if ["market.recipePreview", "market.recipeUninstall"].contains(&method) && arg(0).str().is_some_and(|name| name.starts_with("local/")) {
            return "Do that from your phone or computer.";
        }
        // A gadget never names a saved credential (an MCP server's header, a provider token, an answer filled from the vault).
        if args.iter().any(|value| names_credential(value, 1)) {
            return "Do that from your phone or computer.";
        }
        // It may approve a credential or recipient send once, as it answers any approval; a standing grant is made on a phone or computer.
        if method == "respond"
            && (request.g("credentialGrant").truthy() || request.g("recipientGrant").truthy() || request.g("otpGrant").truthy())
            && (arg(1).g("action").is_str("today") || arg(1).g("action").is_str("remember"))
        {
            return "Approve this once here, or open it on your phone or computer to allow it for longer.";
        }
    }
    if is_owner {
        return "";
    }
    if !principal_d.g("kind").is_str("member") {
        return "Only a paired owner or team member can do that.";
    }
    let Some(role) = role_for(principal_d, team_d) else {
        return "That team membership is no longer available.";
    };
    let role_d = D::of(role);
    let perms = role_d.g("perms");
    let member_id = principal_d.g("memberId");
    let me = member_id.str().unwrap_or_default();
    if role_d.g("isolated").truthy() {
        if !SELF_METHODS.contains(&method) && !ISOLATED_CALLS.contains(&method) {
            return "Isolated roles can use text chats and shared work only.";
        }
        if method == "send"
            && (arg(2).g("attachments").has_len()
                || arg(2).g("mentions").has_len()
                || arg(2).g("delivery").is_str("interrupt")
                || trim_start(&string_of(arg(1))).starts_with('/'))
        {
            return "Isolated chats accept plain text without commands or uploads.";
        }
    }
    // A chat's card on a phone (its Live Activity) is for that chat's people.
    if method == "link.push.activity" {
        // Taking a card's address back (no token) is always a device's own to do, also after it left the chat.
        if arg(1).nullish() {
            return "";
        }
        let chat = lookup(lookups, "chat", arg(0));
        return if role_sees_chat(role_d, chat) && in_chat_d(team_d, chat, me) { "" } else { "That chat belongs to the owner or another member." };
    }
    // Typing state in a chat ("chat-typing-v1"): only people in the chat may advertise typing;
    // clearing one's own typing indicator is always allowed (even right after leaving a chat).
    if method == "link.chat.typing" {
        if !arg(1).is_true() {
            return "";
        }
        if !allows(perms, "agents", "chat") {
            return "Your team role can't do that.";
        }
        let chat = lookup(lookups, "chat", arg(0));
        if !chat.truthy() || !in_chat_d(team_d, chat, me) {
            return "That chat belongs to the owner or another member.";
        }
        return if role_sees_chat(role_d, chat) { "" } else { "That chat's bot isn't available to your team role." };
    }
    // The return connection uses the owner's peer directory. Members never query it.
    if method == "link.device.enrollment" && arg(0).is_str("route") {
        return "Only the owner can do that.";
    }
    // A member can always check or disconnect their own desktop. The store repeats the
    // enrollment check under the same lock as the write, in case the owner just revoked it.
    if method == "link.device.enrollment" && arg(0).is_str("enroll") && !crate::roles::can_enroll_devices(team, me) {
        return "Ask the owner to allow device enrollment for your account.";
    }
    if SELF_METHODS.contains(&method) {
        return "";
    }
    let Policy::Scope(mut scope, mut action) = policy_of(method) else {
        return "Only the owner can do that.";
    };
    if method == "boardAct" && arg(1).is_str("delete") {
        action = "delete";
    } else if method == "boardAct" && (arg(1).is_str("yes") || arg(1).is_str("goal")) {
        action = "create";
    }
    // Taking an alert's offer starts a turn with the bot, as sending a message does.
    else if method == "proactiveAct" && (arg(2).is_str("take") || arg(2).is_str("alternative")) {
        action = "chat";
    } else if (method == "changeSchedule" && arg(2).is_str("delete"))
        || (method == "changePanel" && arg(1).is_str("delete"))
        || (method == "routine" && arg(1).g("action").is_str("remove"))
    {
        action = "delete";
    } else if method == "saveSkill" && arg(0).g("original").truthy() {
        action = "manage";
    } else if method == "setChatFlags" && is_mark_read_only(arg(1)) {
        action = "view";
    } else if method == "setPreferences" && is_member_view_prefs_only(arg(0)) {
        scope = "agents";
        action = "view";
    }
    // Project grants extend the chat-only artifact reader. The workspace checks the attachment ID again.
    if (method == "artifacts.read" || method == "artifacts.thumbnail")
        && allows(perms, "projects", "files")
        && work_refusal(role_d, method, args, lookups).is_empty()
    {
        return "";
    }
    if method == "moveTask" && member_can_access_task(lookup(lookups, "task", arg(0)).0, Some(me), &TaskContext::default()) {
        scope = "today";
        action = "view";
    }
    if !allows(perms, scope, action) {
        return "Your team role can't do that.";
    }
    // The link's own calls reach the app with no caller, so whose server it is is checked here (the app checks its own calls again).
    if MEMBER_SERVER_CALLS.contains(&method) && lookup(lookups, "mcpServer", arg(0)).g("person") != member_id {
        return "Only its owner can change that tool.";
    }
    if method == "inboxTodos" && arg(0).g("assignTo").defined() {
        return "Only the owner can assign a personal to-do.";
    }
    if method == "setModel" && !(arg(0).is_str("chat") || arg(0).is_str("bot")) {
        return "Only the owner can change shared model defaults.";
    }
    if scope == "agents" && action == "chat" && !allows(perms, "chats", "view") {
        return "Your role needs access to chats.";
    }
    if scope == "projects" || scope == "tasks" {
        return work_refusal(role_d, method, args, lookups);
    }
    if (method == "wikiPage" || method == "saveWikiPage") && !page_allowed(Some(role), arg(0).str()) {
        return "This wiki page is not shared with your role.";
    }
    if method == "saveWikiPage" && arg(2).str().is_none_or(str::is_empty) {
        return "Open the current page before saving it.";
    }
    let extra = CHAT_ACTIONS.iter().find(|(name, _)| *name == method).map(|(_, extra)| *extra);
    if extra.is_some() && !allows(perms, "chats", "view") {
        return "Your team role can't open chats.";
    }
    if let Some(extra) = extra
        && !allows(perms, "chats", extra)
    {
        return "Your team role can't do that in chats.";
    }
    if method == "send" && arg(2).g("delivery").is_str("interrupt") && !allows(perms, "chats", "control") {
        return "Your team role can't interrupt a reply.";
    }
    if method == "send" && arg(2).g("attachments").has_len() && !allows(perms, "chats", "upload") {
        return "Your team role can't attach files.";
    }
    // A script command runs on the owner's computer, so only the owner removes, switches off, replaces or edits one ("script-commands-v1"),
    // whatever a role may do with other skills. `scriptCommand` names the ones Botkins keeps.
    let script_named = |name: D| name.str().is_some() && lookup(lookups, "scriptCommand", name).truthy();
    if ((method == "removeSkill" || method == "setSkillEnabled") && script_named(arg(0)))
        || (method == "saveSkill" && (script_named(arg(0).g("name")) || script_named(arg(0).g("original"))))
        || (method == "skills.upload" && arg(0).g("replace").list().iter().any(|name| script_named(D::of(name))) && arg(0).g("replace").arr().is_some())
    {
        return "Only the owner can remove, turn off, replace or edit a script command.";
    }
    // A routine's script runs on the owner's computer, so only the owner writes or changes one ("routine-scripts-v1").
    if (method == "createRoutine" && (!arg(0).g("script").nullish() || !arg(0).g("scriptInput").nullish()))
        || (method == "updateRoutine" && (arg(1).g("script").defined() || arg(1).g("scriptInput").defined()))
    {
        return "Only the owner can add or change a routine's script.";
    }
    // Geofence triggers belong strictly to the owner's phone and places ("geofences-v1").
    if (method == "createRoutine" && arg(0).g("cadence").g("kind").is_str("geofence"))
        || (method == "updateRoutine" && arg(1).g("cadence").g("kind").is_str("geofence"))
    {
        return "Only the owner can create or edit a geofence routine.";
    }
    if ROUTINE_METHODS.contains(&method) && lookup(lookups, "chat", arg(0)).0.is_some_and(is_geofence_routine_chat) {
        return "Only the owner can manage a geofence routine.";
    }
    if method == "workflowCreate" && arg(0).0.is_some_and(is_geofence_workflow) {
        return "Only the owner can create a geofence workflow.";
    }
    if method == "workflowUpdate" {
        let saved = lookup(lookups, "workflow", arg(0));
        if saved.0.is_some_and(is_geofence_workflow) || arg(1).0.is_some_and(is_geofence_workflow) {
            return "Only the owner can edit a geofence workflow.";
        }
    }
    if ["workflowRun", "workflowPause", "workflowResume", "workflowDelete"].contains(&method)
        && lookup(lookups, "workflow", arg(0)).0.is_some_and(is_geofence_workflow)
    {
        return "Only the owner can run or manage a geofence workflow.";
    }
    if ["workflowRetryRun", "workflowCancelRun", "workflowRespondApproval"].contains(&method) {
        let run = lookup(lookups, "workflowRun", arg(0));
        let workflow = if run.truthy() { lookup(lookups, "workflow", run.g("workflowId")) } else { D::undefined() };
        if run.g("triggerKind").is_str("geofence") || workflow.0.is_some_and(is_geofence_workflow) {
            return "Only the owner can manage a geofence workflow run.";
        }
    }
    if method == "createRoutine" && (!allows(perms, "agents", "view") || !allows(perms, "chats", "view")) {
        return "Your role needs access to this bot and its chats.";
    }
    // Channel destinations reach the owner's Telegram, iMessage, Slack and Discord ("channel-notify-v1"): only the owner chooses them.
    if (method == "createRoutine" && !arg(0).g("notifyChannels").nullish()) || (method == "updateRoutine" && arg(1).g("notifyChannels").defined()) {
        return "Only the owner can send a routine's notifications to a channel.";
    }
    let workflow_draft = if method == "workflowCreate" { arg(0) } else { arg(1) };
    let saved_workflow = || if method == "workflowCreate" { D::undefined() } else { lookup(lookups, "workflow", arg(0)) };
    if (method == "workflowCreate" || method == "workflowUpdate") && adds_workflow_channels(saved_workflow(), workflow_draft.g("nodes")) {
        return "Only the owner can send a workflow's notifications to a channel.";
    }
    if (method == "workflowCreate" || method == "workflowUpdate") && adds_or_changes_workflow_gate(saved_workflow(), workflow_draft.g("nodes")) {
        return "Only the owner can enable or edit a workflow step's decision gate.";
    }
    if method == "workflowCreate" && has_workflow_credentials(arg(0).g("nodes")) {
        return "Only the owner can attach credentials to a workflow.";
    }
    if method == "workflowUpdate" {
        let saved = lookup(lookups, "workflow", arg(0));
        let resulting = if arg(1).g("nodes").defined() { arg(1).g("nodes") } else { saved.g("nodes") };
        if has_workflow_credentials(resulting) {
            return "Only the owner can edit a workflow with attached credentials.";
        }
    }
    if (method == "workflowRun" || method == "workflowGithubReplayLast") && has_workflow_credentials(lookup(lookups, "workflow", arg(0)).g("nodes")) {
        return "Only the owner can run a workflow with attached credentials.";
    }
    if method == "workflowRetryRun" {
        let run = lookup(lookups, "workflowRun", arg(0));
        let workflow = if run.truthy() { lookup(lookups, "workflow", run.g("workflowId")) } else { D::undefined() };
        if has_workflow_credentials(workflow.g("nodes")) {
            return "Only the owner can run a workflow with attached credentials.";
        }
    }
    if scope == "workflows" {
        let by_run = ["workflowRetryRun", "workflowRespondApproval", "workflowCancelRun"].contains(&method);
        let id = if by_run { lookup(lookups, "workflowRun", arg(0)).g("workflowId") } else { arg(0) };
        let targets_workflow = !["workflowsList", "workflowCreate", "workflowGithubStatus", "workflowGithubCatalog"].contains(&method);
        let saved = if targets_workflow { lookup(lookups, "workflow", id) } else { D::undefined() };
        let can_read = |chat: &Value| {
            let chat = lookup(lookups, "chat", D::of(chat));
            chat.truthy() && in_chat_d(team_d, chat, me) && role_sees_chat(role_d, chat)
        };
        if targets_workflow && lookups.has("workflow") && !saved.0.is_some_and(|saved| workflow_visible(role, Some(saved), &can_read)) {
            return "Choose a workflow available to your role.";
        }
        let draft = if method == "workflowCreate" {
            arg(0)
        } else if method == "workflowUpdate" {
            arg(1)
        } else {
            D::undefined()
        };
        if method == "workflowCreate" && role_d.g("workflows").arr().is_some() {
            return "Only roles with all workflows can create a workflow.";
        }
        if draft.g("nodes").truthy() {
            let mut shown = draft.obj().cloned().unwrap_or_default();
            match id.0 {
                Some(id) => shown.insert("id".into(), id.clone()),
                None => shown.shift_remove("id"),
            };
            if !workflow_visible(role, Some(&Value::Object(shown)), &can_read) {
                return "Choose bots and chats available to your role.";
            }
        }
    }
    // Overriding an uncertain GitHub write (githubUncertain) can double-post on GitHub, so only the owner may force it.
    if method == "workflowRetryRun" && arg(2).g("allowUncertainRetry").is_true() {
        return "Only the owner can retry an uncertain GitHub action.";
    }
    if method == "skills.upload" && arg(0).g("replace").has_len() && !allows(perms, "skills", "manage") {
        return "Your team role cannot replace skills.";
    }
    // Manual model refresh ("models-refresh-v1") probes the owner's configured providers: owner only.
    if method == "models" && arg(0).obj().is_some() && arg(0).g("refresh").truthy() {
        return "Only the owner can refresh models.";
    }
    if method == "models" && arg(0).g("computerUse").truthy() {
        return "Only the owner can list computer-use connections.";
    }
    if method == "setModel" && arg(0).is_str("decision") {
        return "Only the owner can choose a decision model.";
    }
    if method == "setModel" && arg(0).is_str("upkeep") {
        return "Only the owner can choose an upkeep model.";
    }
    // Botkins Router ("model-router-v1") spends the owner's whole pool: a member may choose it for a chat or a bot they can see, never as a host default.
    // Both `{ provider: "botkins-router", model: "router" }` and the provider-less alias `"router"` / `{ model: "router" }` count.
    if method == "setModel"
        && !arg(0).is_str("chat")
        && !arg(0).is_str("bot")
        && (arg(2).is_str("router")
            || arg(2).is_str("botkins-router/router")
            || arg(2).g("provider").is_str("botkins-router")
            || (!arg(2).g("provider").truthy() && arg(2).g("model").is_str("router")))
    {
        return "Only the owner can make Botkins Router a default.";
    }
    if method == "setPreferences" {
        let patch = arg(0);
        if patch.obj().is_none_or(|fields| fields.keys().any(|field| !crate::roles::MEMBER_PREFERENCE_FIELDS.contains(&field.as_str()))) {
            return "Your team role can change display preferences only.";
        }
    }
    if method == "saveMcpServer" && arg(0).g("backgroundSync").defined() {
        return "Only the owner can change Background Sync.";
    }
    if method == "saveMcpServer" && arg(0).g("recordTypes").defined() {
        return "Only the owner can change record types.";
    }
    let selection = match method {
        "plugins.install" => arg(1).g("bots"),
        "plugins.setBots" => arg(1),
        "saveSkill" | "skills.upload" | "saveMcpServer" => arg(0).g("bots"),
        _ => D::undefined(),
    };
    if selection.is_str("all") && !role_d.g("bots").is_str("all") {
        return "Choose bots your team role can see.";
    }
    if selection.list().iter().any(|id| !visible_d(role_d, D::of(id))) && selection.arr().is_some() {
        return "That bot isn't available to your team role.";
    }
    for id in bot_ids_of(method, args) {
        if !lookup(lookups, "bot", id).truthy() || !visible_d(role_d, id) {
            return "That bot isn't available to your team role.";
        }
    }
    // Creating or copying a bundled bot also creates its private skills and routines.
    let bundle = match method {
        "addBot" => arg(0).g("bundle"),
        "duplicateBot" => lookup(lookups, "botBundle", arg(0)),
        _ => D::undefined(),
    };
    let refusal = bundle_create_refusal(perms.0.unwrap_or(&Value::Null), bundle.0);
    if !refusal.is_empty() {
        return refusal;
    }
    let request = if method == "respond" { lookup(lookups, "request", arg(0)) } else { D::undefined() };
    // An approval can hold what a member is not sent (a plugin's whole description: each command and written value), so only the
    // owner answers one. The cut in `filter_parts` holds the same line.
    if request.truthy() && (request.g("ownerOnly").truthy() || request.g("kind").is_str("permission") || request.g("kind").is_str("secure")) {
        return "The owner needs to approve that request.";
    }
    if request.0.is_some_and(|request| !member_request(request, me)) {
        return "That request is no longer available.";
    }
    if method == "setBotFlags" && !crate::views::shared_bot_flags(args.get(1)).is_empty() && !allows(perms, "agents", "manage") {
        return "Your team role can't do that.";
    }
    // With spaces ("spaces-v1": the app's snapshot has them), a call also needs the space of what it names.
    if lookups.has("space") {
        let refusal = space_rule(team_d, role_d, me, method, args, lookups);
        if !refusal.is_empty() {
            return refusal;
        }
    }
    // A routine is its chat: only the member who made it may change, run or delete it, once the app
    // says who made each one ("routine-owner-v1").
    if ROUTINE_METHODS.contains(&method) && lookups.has("routineOwners") {
        let routine = if arg(0).str().is_some() { lookup(lookups, "chat", arg(0)) } else { D::undefined() };
        let maker = if routine.g("createdBy").nullish() {
            routine.g("schedules").list().iter().map(D::of).find(|entry| entry.g("routine").truthy()).map_or(D::undefined(), |entry| entry.g("createdBy"))
        } else {
            routine.g("createdBy")
        };
        if !routine.truthy() || maker != member_id {
            return "That routine belongs to the owner or another member.";
        }
        if !role_sees_chat(role_d, routine) {
            return "That bot isn't available to your team role.";
        }
    }
    // Task actor roles ("task-roles-v1"): a team member may act on or inspect notes of a task where they are assigned, a reviewer, or the orchestrator.
    if ["moveTask", "reviewTask", "taskNotes", "moveTaskStage", "taskStageGate"].contains(&method) {
        let task = if arg(0).str().is_some() { lookup(lookups, "task", arg(0)) } else { D::undefined() };
        if !task.truthy() || !member_can_access_task(task.0, Some(me), &TaskContext::default()) {
            return "Only the owner or a person assigned to or reviewing this task can do that.";
        }
    }
    // Task interject ("task-interject-v1"): only owner, creator, orchestrator, or reviewer may interject.
    if method == "interjectTask" {
        let task = if arg(0).str().is_some() { lookup(lookups, "task", arg(0)) } else { D::undefined() };
        let mut epic: D = D::undefined();
        if task.g("parentId").truthy() {
            let mut seen: Vec<D> = vec![task.g("id")];
            let mut current = task.g("parentId");
            while current.truthy() && !seen.contains(&current) {
                seen.push(current);
                let parent = lookup(lookups, "task", current);
                if !parent.truthy() {
                    break;
                }
                if parent.g("kind").is_str("epic") {
                    epic = parent;
                    break;
                }
                current = parent.g("parentId");
            }
        }
        let project = if task.g("projectId").truthy() { lookup(lookups, "project", task.g("projectId")) } else { D::undefined() };
        let is_bot = |id: &str| lookup(lookups, "bot", D::of(&Value::from(id))).truthy();
        let context = TaskContext { epic: epic.0, project: project.0, is_bot: Some(&is_bot) };
        if !task.truthy() || !member_can_interject_task(task.0, Some(me), &context) {
            return "Only the owner, creator, orchestrator or a reviewer can interject on this task.";
        }
    }
    let chat_id = chat_id_of(method, args, lookups);
    if chat_id.truthy() {
        let chat = lookup(lookups, "chat", chat_id);
        if chat.g("hostDispatch").truthy() {
            return "That chat belongs to the owner.";
        }
        let mine = chat.truthy() && chat.g("createdBy") == member_id;
        let invited = chat.truthy() && !mine && in_chat_d(team_d, chat, me);
        if !mine && !invited {
            return "That chat belongs to the owner or another member.";
        }
        if method == "send" {
            let text = if arg(1).nullish() { String::new() } else { string_of(arg(1)) };
            if let Some(command) = SCHEDULE_COMMAND.captures(js::trim(&text)) {
                let input = command.get(1).map_or("", |input| input.as_str());
                let action = if input.is_empty() || LIST_WORD.is_match(input) {
                    "view"
                } else if STOP_WORD.is_match(input) {
                    "delete"
                } else {
                    "create"
                };
                if !mine || !allows(perms, "routines", action) {
                    return "This schedule needs the chat starter and permission for routines.";
                }
            }
        }
        if invited {
            // Someone invited may leave, never remove another; and may not do what only the chat's starter does.
            if method == "link.team.removeFromChat" {
                return if arg(1) == member_id { "" } else { "Only the person who started this chat can do that." };
            }
            if CREATOR_METHODS.contains(&method) {
                return "Only the person who started this chat can do that.";
            }
            if method == "send" && arg(1).str().is_some_and(|text| COMPACT_COMMAND.is_match(js::trim(text))) {
                return "Only the person who started this chat can do that.";
            }
        }
        // An invite never widens a role: the chat's bot has to be one the role may use.
        if !role_sees_chat(role_d, chat) {
            return "That chat's bot isn't available to your team role.";
        }
    } else if method == "respond" || method == "retry" {
        return "That request is no longer available.";
    } else if method == "artifacts.resolve" || (CHAT_METHODS.contains(&method) && arg(0).defined()) {
        return "That chat is no longer available.";
    }
    ""
}
