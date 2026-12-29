//! Workspace ⇄ Next harness.
//!
//! The harness is a process of its own. It keeps the model engine, the loopback gateway to the
//! person's model plans, the tool bridge, and the plans themselves (their sign-in, models and
//! limits). The workspace decides what a turn is, runs every Botkins tool, asks the person, and
//! keeps the result.
//!
//! The messages are the JavaScript host's provider contract (`desktop/desktop/providers/provider.mjs`)
//! as JSON, with the same names and shapes. What was a function in a session's spec there is a
//! request from the harness here ([`ask`]). So a spec, an event or an answer means the same in both.
//!
//! Every id is the Botkins session id: the chat's, or one made from it (`<chat>-<bot>` for a member
//! of a group chat). The harness keeps the engine's own ids to itself, in the files and formats the
//! JavaScript host uses, so a chat goes on when one host takes over from the other.
//!
//! A turn is one long `session.send` request. No timeout applies to it: a quiet engine is not a
//! failed one. Aborting the request, or `session.abort`, stops it.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A bounded comparison of filtered outputs with this turn's trusted
/// connector evidence. No model-supplied verdict or answer crosses here.
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct CompletionCheck {
    pub revision: u64,
    pub generations: u64,
    pub results: Vec<[u8; 32]>,
    pub confirm: bool,
}

/// What the workspace asks of the harness.
pub mod call {
    /// Starts what the first turn would start: `{ coding?, get? }`. An engine that this computer doesn't have yet is
    /// downloaded only to `get` it. Never fails the caller.
    pub const WARM: &str = "harness.warm";
    /// What the harness is and how it does ([`super::Status`]).
    pub const STATUS: &str = "harness.status";
    /// Settings that apply to every session ([`super::Settings`]). Told when the harness connects and on each change. The
    /// answer, `true`, says that the harness has them. Its first calls wait a moment for these and [`SECRETS`].
    pub const SETTINGS: &str = "harness.settings";
    /// Texts that must never come out of a session: `{ texts }`, often none. Told and answered like the settings.
    pub const SECRETS: &str = "harness.secrets";

    /// The keys of the plans that have one: `{ keys: { provider: key } }`, all of them each time. Told
    /// when the harness connects and when one changes, and answered with `true`. The workspace keeps them (in the
    /// vault); the harness holds them in memory alone, and never writes, logs or answers one.
    pub const KEYS: &str = "harness.keys";
    /// Opens or resumes a session: `{ spec }` ([`super::Spec`]). Answers [`super::Opened`].
    pub const OPEN: &str = "session.open";
    /// Starts what the session's next turn would start: its conversation in the engine and its tool servers. `{ sessionId }`.
    /// A session that is only opened has neither yet.
    pub const GET_READY: &str = "session.getReady";
    /// Runs one turn to its end ([`super::Send`]). Answers [`super::Sent`].
    pub const SEND: &str = "session.send";
    /// Adds a message to the turn under way: `{ sessionId, message }`. True when the engine took it.
    pub const STEER: &str = "session.steer";
    pub const ABORT: &str = "session.abort";
    /// Ends this use of the session: `{ sessionId, discard? }`. It may stay warm for the next turn.
    pub const CLOSE: &str = "session.close";
    /// Forgets the session and its data: `{ sessionId }`. A missing one is fine.
    pub const DELETE: &str = "session.delete";
    /// Lets go of a warm session without forgetting it: `{ sessionId?, busy? }`, every one without an
    /// id. With `busy`, one in a turn goes when that turn ends.
    pub const RELEASE: &str = "session.release";
    /// Copies a session up to an event: `{ sessionId, toEventId? }`. Answers the new id, or null.
    pub const FORK: &str = "session.fork";
    pub const COMPACT: &str = "session.compact";
    /// `{ sessionId, model }`, the model as in the spec.
    pub const SWITCH_MODEL: &str = "session.switchModel";
    /// `{ sessionId, mode, planModel? }`, `mode` "plan" or "interactive".
    pub const SET_MODE: &str = "session.setMode";
    /// Answers without adding to the conversation: `{ sessionId, question }`. Answers the text.
    pub const SIDE_QUESTION: &str = "session.sideQuestion";
    /// What the `/` menu lists: `{ sessionId, tools? }`. Answers `{ choices, servers, plugins }`.
    pub const INVENTORY: &str = "session.inventory";
    /// The model's own list for this turn: `{ sessionId }`. Answers `{ rows, dependencies }` or null.
    pub const TODOS: &str = "session.todos";
    /// The model the session really uses: `{ model, reasoningEffort }` or null.
    pub const CURRENT_MODEL: &str = "session.currentModel";
    /// Whether these helpers or background commands can be stopped alone: `{ sessionId, ids }`.
    /// Answers the ones that can.
    pub const CAN_STOP: &str = "session.canStop";
    pub const STOP_HELPER: &str = "session.stopHelper";
    /// How the commands do that calls left running in the background, also those of a turn that is over:
    /// `{ jobs: [{ sessionId, id }] }`, `id` the call's. Answers one for each: `{ running: true }`, `{ exit?, signal?, at? }`
    /// once it ended, `{ gone: true }`, or null for one that the engine that runs now didn't start.
    pub const JOBS: &str = "session.jobs";
    /// Ends one of them: `{ sessionId, id }`. False when this engine didn't start it.
    pub const STOP_JOB: &str = "session.stopJob";
    /// Ends one running tool call as a failed one that says why, and lets the model go on:
    /// `{ sessionId, id, reason }`. False when that can't be done.
    pub const CANCEL_TOOL: &str = "session.cancelTool";
    /// Forgets the goal of a session: `{ sessionId }`.
    pub const CLEAR_GOAL: &str = "session.clearGoal";
    /// The harness's version in a few words, for `/version`.
    pub const VERSION: &str = "harness.version";

    /// Every model of the plans that are on and connected: `{ computerUse?, refresh? }`.
    pub const MODELS: &str = "plans.models";
    /// How each plan does: `{ refresh? }`. Answers a list like `ProviderStatus`.
    pub const PLANS: &str = "plans.status";
    /// Plans that were signed in or out, switched or given another service: `{ providers }`, their
    /// ids. An event. What the harness holds of their models is no longer true.
    pub const PLANS_CHANGED: &str = "plans.changed";

    /// Computer use: one request of one model to its plan, sent once, with no session. The plan's
    /// sign-in stays in the harness. `{ id, plan, api, body }`, the caller's own `id`; answers
    /// `{ status, contentType }` when the reply began.
    pub const INFERENCE_OPEN: &str = "inference.open";
    /// The next bytes of that reply: `{ id }`. Answers `{ data }` (base64), or null at its end.
    pub const INFERENCE_READ: &str = "inference.read";
    /// Gives the reply up: `{ id }`.
    pub const INFERENCE_CLOSE: &str = "inference.close";
    /// The API a Copilot model is asked through: `{ model }`. Answers `{ api }`.
    pub const INFERENCE_API: &str = "inference.api";
}

/// What the harness asks of the workspace. Each is a request: aborted when the turn is stopped, and
/// waiting as long as a person takes.
pub mod ask {
    /// The engine called a Botkins tool: `{ sessionId, turn?, callId, name, args }`. Answers
    /// [`super::ToolAnswer`].
    pub const TOOL: &str = "tool.call";
    /// A permission (`handlers.permission`): `{ sessionId, turn, request }`. Answers
    /// `{ allow, interactive? }`.
    pub const PERMISSION: &str = "ask.permission";
    /// A question (`handlers.question`). Answers `{ answer, wasFreeform, answers? }`.
    pub const QUESTION: &str = "ask.question";
    /// A form of a server's (`handlers.form`). Answers `{ action, content? }`.
    pub const FORM: &str = "ask.form";
    /// A tool call is about to act, be it one of the engine's own or of Botkins': `{ sessionId, turn, callId, name }`.
    /// Its start was told before. Answers `true` once that is saved, so that a host that is ended right after knows
    /// of the call. Without an answer the call isn't let through.
    pub const STARTED: &str = "call.started";
    /// Runs one of the spec's hooks: `{ sessionId, turn, hook, input }`, `hook` as in
    /// `spec.pluginHooks` ("onPreToolUse"). Answers what the hook gives, or null.
    pub const HOOK: &str = "hook.run";
    /// Native helpers must also supply the current SEND turn for MCP auth and history.
    /// A sign-in for a remote MCP server (`spec.mcpAuth`): `{ sessionId, request }`. Answers
    /// `{ accessToken, tokenType?, expiresIn? }` or null.
    pub const MCP_AUTH: &str = "mcp.auth";
    /// The chat's messages, for a session whose data is gone (`spec.history`): `{ sessionId }`.
    /// With nativeHistory (bool), return the current prompt and, when true, the
    /// authorized conversation since the workspace's compaction boundary.
    /// Side questions and manual compaction include the last visible row (manual).
    /// The reply is {messages, nativeSteps, truncated, access?, audience?, manual?, summary?, used?}. Steps are untrusted
    /// candidates. An older peer returns just the original message array.
    pub const HISTORY: &str = "session.history";
    /// Recheck a native snapshot before sending it: {sessionId, access}. Only true is permission.
    /// With an optional CompletionCheck the host may also return a verified
    /// answer. A Boolean true from a legacy peer always continues the loop.
    pub const NATIVE_ACCESS: &str = "session.nativeAccess";
    /// Whether the turn's plugins may still run (`spec.pluginAuthorized`): `{ sessionId }`.
    pub const PLUGINS_ALLOWED: &str = "plugins.allowed";
    /// One MCP server's tools (its `tools/list`), for the `/` menu, through the workspace's own MCP
    /// client: `{ sessionId, server, config }`, `config` as the harness resolved it. Answers
    /// `[{ name, description?, annotations? }]`, or null when the server can't be listed in time. Optional:
    /// a workspace without it makes the menu list only the tools a session has already seen.
    pub const MCP_TOOLS: &str = "mcp.tools";
    /// The address and headers that sign one request to Copilot's model API: `{ model? }`. The workspace holds the
    /// Copilot runtime. Answers `{ url, headers }`; the headers sign as the person and are never written anywhere.
    pub const COPILOT_LEND: &str = "copilot.lend";
    /// The models of the person's Copilot plan, as the workspace's runtime lists them: `{ refresh? }`. Answers a list.
    pub const COPILOT_MODELS: &str = "copilot.models";
}

/// What the harness tells the workspace. Nobody answers. Those of one session come in order.
pub mod tell {
    /// Something happened in a session ([`super::Told`]).
    pub const EVENT: &str = "session.event";
    /// Whether a message can be added to the turn now: `{ sessionId, turn, steerable }`.
    pub const STEERABLE: &str = "session.steerable";
    /// A quiet turn was looked after (`handlers.liveCheck`): `{ sessionId, turn, status, startedAt }`,
    /// `status` "connected" or "unknown". It is no sign of work.
    pub const LIVE_CHECK: &str = "session.liveCheck";
    /// What keeping an idle session's cache warm used (`spec.onCacheWarm`): `{ sessionId, usage }`.
    pub const CACHE_WARM: &str = "session.cacheWarm";
    /// How a request is paid for turned out while it ran (a plan's free model, a tier that was
    /// dropped). It comes before the usage of that request.
    pub const BILLING: &str = "plans.billing";
    /// The harness's status, a plan or its models changed: `{ what }`, "status", "plans" or "models".
    pub const CHANGED: &str = "harness.changed";
    /// A write failed because of the disk it went to: `{ folder, code, from }`.
    pub const DISK: &str = "harness.disk";
    /// The keys the harness made for this run, the gateway's and the bridge's, for the workspace to hide
    /// too: `{ values }`, all of them each time.
    pub const SECRETS: &str = "harness.secrets";
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    /// Whether a turn could start now without a download.
    pub ready: bool,
    pub version: Option<String>,
    /// A sentence for the person when the engine is missing, being downloaded, or can't run.
    pub message: Option<String>,
    /// `{ received, total }` while the engine is downloaded.
    pub download: Option<Value>,
    /// Sessions in a turn, and sessions kept warm.
    pub busy: usize,
    pub warm: usize,
}

/// What applies to every session, from the person's settings.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The plans that are switched off (`settings.disabledProviders`) and on (`enabledProviders`).
    pub disabled: Vec<String>,
    pub enabled: Vec<String>,
    /// Whether an idle session's prompt cache is kept warm.
    pub cache_warming: bool,
    /// Anything else a plan needs, by its id (an endpoint's address, never a key).
    pub plans: Map<String, Value>,
}

/// What a session is opened with. The fields are `Workspace.openSession`'s; what was a function
/// there is a word here for whether there is one.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Spec {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    /// Whether the harness was given this id before.
    pub established: bool,
    /// Whether the conversation holds a reply already.
    pub has_replies: bool,
    /// A disposable session. Nothing of it is kept.
    pub temporary: bool,
    /// Only the tools given here: a check, an outside channel's turn, an outside agent's.
    pub sources_only: bool,
    pub folder: String,
    /// Whether the folder is a project's.
    pub coding: bool,
    /// Whether nobody watches the turn.
    pub unattended: bool,
    /// The model as the person chose it: `{ model, provider, source?, reasoningEffort?, fastMode? }`.
    pub model: Map<String, Value>,
    /// "ask", "read", "assisted" or "all".
    pub approval: String,
    pub autonomous: bool,
    pub native_plan: bool,
    pub plan_review: bool,
    pub code_mode: bool,
    /// "short" or "long".
    pub cache_retention: String,
    /// `{ triggerPercent, keepPercent }`.
    pub compaction: Value,
    /// The part of the system prompt that stays the same.
    pub instructions: String,
    /// The part that changes often.
    pub context: String,
    pub tools: Vec<ToolCard>,
    /// The only tools a plugin's profile allows, when the turn has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_tools: Option<Vec<String>>,
    /// `{ directories, disabled }`.
    pub skills: Value,
    pub mcp_servers: Map<String, Value>,
    /// Servers that could not be set up, which the menu lists as unavailable.
    pub unavailable: Vec<String>,
    /// The environment that gives commands another home, or null for the owner's own.
    pub shell_home: Value,
    /// Folders Botkins wrote for the session from installed plugins.
    pub plugins: Vec<String>,
    /// The commands of installed plugins: `[{ key, name, description, hint?, manual?, ... }]`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_commands: Option<Vec<Value>>,
    /// The hooks there are, by name ("onPreToolUse"). The harness runs one with [`ask::HOOK`].
    pub plugin_hooks: Vec<String>,
    /// Changes when a plugin or a hook does: a session opened with another one is opened again.
    pub plugin_revision: String,
    pub native_dialogs: bool,
    /// `{ dir, bot, run, project, chat, interactive }`: what the session's shell commands are supervised for.
    /// `dir` is the data folder of the workspace's command ledger, which the harness opens itself; the
    /// ids are hashed before they reach a command, and the harness never runs a command elsewhere.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Value>,
    /// A JSON Schema the final answer has to fit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    /// How the gateway loads tools for a Claude plan (`gateway.setClaudeSessionPolicy`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_policy: Option<Value>,
    /// What the harness itself added to the instructions when the session began, as it answered then ([`Opened::added`]).
    /// Its prompt says that again, so that it stays the same. Without it, it says what is there now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<Added>,
    /// The instructions and context as they are now, when the session began with others: what its prompt says once the
    /// conversation is compacted ([`PROMPT_RENEWED`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renewed: Option<Words>,
    /// Anything a newer workspace adds.
    #[serde(flatten)]
    pub more: Map<String, Value>,
}

/// What a harness adds to a bot's instructions by itself, and what its own words depend on.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Added {
    /// The list of the bot's skills.
    pub skills: String,
    /// The guidance files of the folder it works in.
    pub guidance: String,
    /// "unattended", "autonomous" or "attended"; empty when its words are the same for all.
    pub mode: String,
}

/// The two parts of a bot's instructions.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Words {
    pub instructions: String,
    pub context: String,
}

/// The event that says that a session was compacted and its prompt holds what is current from the next request on:
/// [`Spec::renewed`], and [`Opened::added`] of the same turn. It can come twice for one compaction.
pub const PROMPT_RENEWED: &str = "session.prompt_renewed";

/// How the note begins that tells a session, at the end of a message, what changed in its instructions. It ends with the
/// message or at an empty line.
pub const CONTEXT_NOTE: &str = "[Botkins: context updated since this session began]";

/// A message without that note.
pub fn without_note(text: &str) -> std::borrow::Cow<'_, str> {
    let opens = format!("\n\n{CONTEXT_NOTE}");
    let Some(from) = text.rfind(&opens) else { return text.into() };
    let to = text[from + 2..].find("\n\n").map_or(text.len(), |end| from + 2 + end);
    format!("{}{}", &text[..from], &text[to..]).into()
}

/// A Botkins tool as the engine lists it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolCard {
    pub name: String,
    /// Optional producer-supplied result schema for program signatures.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    pub description: String,
    pub parameters: Value,
    /// "never" or "auto".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub defer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    /// Whether it never asks (`skipPermission`).
    pub skip_permission: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Opened {
    /// The session reconstructs earlier messages itself from the authorized workspace history.
    /// Never also include the workspace's unverified transcript in the current user prompt.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub native_history: bool,
    /// Whether an earlier conversation was picked up.
    pub resumed: bool,
    /// The name runs record as their harness ("botkins").
    pub harness: String,
    /// `{ model, reasoningEffort }`.
    pub model: Value,
    /// What the harness adds to the instructions now. It is in the session's prompt when the spec named nothing else
    /// ([`Spec::added`]); else the workspace tells the session what changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<Added>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Send {
    pub session_id: String,
    /// The run's id. Events and requests of the turn carry it back.
    pub turn: String,
    /// `{ prompt, attachments: [{ kind, path, name }], goal?, includeStopReason? }`. A goal is
    /// `{ objective, resume }`, and its progress comes as `session.goal` events (`{ status, reason }`).
    pub message: Map<String, Value>,
    /// Only for a caller with nobody to stop it, such as a background summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Sent {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

/// `{ type, data, id?, agentId? }` of the provider contract, with whose it is.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Told {
    pub session_id: String,
    pub turn: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

/// What a Botkins tool answered, as an MCP result: `content` holds text and image parts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolAnswer {
    pub content: Vec<Value>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
}

/// Codes of the errors a turn can end with, on [`crate::RpcError::code`]. The sentence is for the
/// person. More about an error (`status`, `resetAt`, `provider`) is in its `data`.
pub mod failure {
    /// The conversation's data is gone in the middle of a turn.
    pub const SESSION_LOST: &str = "BOTKINS_SESSION_LOST";
    pub const TIMED_OUT: &str = "BOTKINS_TURN_TIMEOUT";
    pub const STOPPED: &str = "ABORT_ERR";
}
