//! The person's choice of whether AI providers may receive what is shared on this computer: the
//! setting `aiSharing`, "allow" or "deny". Follows `Workspace.requireAISharing` of workspace.mjs and
//! mobile/link-host/ai-sharing.mjs.
//!
//! It has no default. Missing means nobody was asked in this computer's window, and refuses nothing
//! here: a host without a window has nobody to ask, and work that was set up before the question goes
//! on. Its own window is stricter, and sends nothing until the choice is "allow" (`bk-window`).
//! "deny" holds every turn on this computer, whoever asks for it.

use bk_base::{Error, Json, Result, Value, js};

use crate::Workspace;

/// The setting's name.
pub const SETTING: &str = "aiSharing";
/// What a held call of the window answers.
pub const AI_OFF_ERROR: &str = "AI sharing is off. Turn it on in Settings › Device access.";
/// What a computer answers whoever asks it while its own person said Don't allow there.
pub const AI_OFF_HERE: &str = "AI sharing is off on this computer. Turn it on there in Settings › Device access.";

/// Whether these settings hold every turn.
pub fn denied(settings: &Value) -> bool {
    settings.text(SETTING) == Some("deny")
}

impl Workspace {
    /// Refuses while the person said Don't allow to AI sharing on this computer. The state must not be held.
    pub fn require_ai_sharing(&self) -> Result<()> {
        permit(self.read().settings())
    }
}

/// [`Workspace::require_ai_sharing`], for whoever holds the state.
pub fn permit(settings: &Value) -> Result<()> {
    if denied(settings) { Err(Error::new(AI_OFF_HERE)) } else { Ok(()) }
}

/// The calls that carry what a person says, shows or shares toward an AI provider.
const CARRIES: &[&str] = &[
    // Messages, and what asks a bot to work
    "send",
    "sideQuestion",
    "retry",
    "sendNow",
    "compact",
    "messageWorker",
    "changeChatGoal",
    "reactToMessage",
    "startProjectThread",
    "startProjectJob",
    "startJobTurn",
    "testProjectRouting",
    "regenerateChatTitle",
    "startTask",
    "interjectTask",
    "runRoutine",
    "refreshPanel",
    "spaces.ask",
    "spaces.newPanel",
    "workflowRun",
    "workflowRetryRun",
    "chat.confirmRecipeWorkflow",
    "chat.a2uiAction",
    "chat.a2uiFunction",
    "botMemoryImportParse",
    "rebuildBotVoiceContext",
    "avatars.generate",
    "images.test",
    "images.retry",
    // Voice and the shared screen
    "transcribe",
    "beginDictation",
    "speak",
    "beginLiveVoice",
    "startLiveVoice",
    "previewLiveVoice",
    "link.voice.transcribe",
    "link.voice.speak",
    "link.voice.live",
    "link.voice.previewLive",
    "link.screenAssist",
    // A phone's place event, which can start a workflow
    "link.device.geofence",
];

/// Calls of the list that also stop or clean up: those are never held.
fn ends(method: &str, args: &[Value]) -> bool {
    let nothing = Value::Null;
    let input = args.first().unwrap_or(&nothing);
    match method {
        "link.screenAssist" => input.text("action") == Some("cancel"),
        "link.voice.previewLive" | "previewLiveVoice" => input.at("stop") == &Value::Bool(true),
        "changeChatGoal" => args.get(1).is_some_and(|change| matches!(change.text("action"), Some("pause" | "stop"))),
        _ => false,
    }
}

/// A task that goes to Ready, or back with a note, starts a bot on the person's words, and new words
/// in a task reach the bot that is on it. Filing one for later, or a plain yes, doesn't.
fn starts_task(method: &str, args: &[Value]) -> bool {
    let nothing = Value::Null;
    let step = args.get(1).and_then(Value::as_str);
    let words = || args.get(2).and_then(Value::as_str).is_some_and(|note| !js::trim(note).is_empty());
    match method {
        "saveTask" => {
            let task = args.first().unwrap_or(&nothing);
            let written = task.truthy("id") && (task.get("title").is_some() || task.get("body").is_some());
            written || (task.text("status") == Some("ready") && task.at("assignee").text("kind") != Some("person"))
        }
        "moveTask" => step == Some("ready"),
        "reviewTask" => step == Some("changes_requested") || words(),
        "taskStageGate" => step == Some("send_back") || words(),
        "moveTaskStage" => step != Some("done"),
        _ => false,
    }
}

/// Whether this call would send something to an AI provider. Reading, stopping, approving and
/// refusing are never held.
pub fn carries_to_ai(method: &str, args: &[Value]) -> bool {
    if method == "respond" {
        // A yes or a no is only a decision. Words, a form or picked answers are the person's own content.
        let Some(answer) = args.get(1).filter(|answer| answer.is_object() || answer.is_array()) else { return false };
        return !matches!(answer.text("action"), Some("deny" | "cancel")) && ["value", "content", "answers"].iter().any(|key| answer.get(key).is_some());
    }
    (CARRIES.contains(&method) && !ends(method, args)) || starts_task(method, args)
}
