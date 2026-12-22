//! A call from a paired device, on its way to the app's handlers: who it is made as and what is refused
//! before any handler runs. It follows `desktop/desktop/device-call.mjs`.
//!
//! The decisions are in [`plan`], which looks at the call, the person, the team and a few lookups and says
//! which handler or workspace operation runs with which arguments. [`device_call`] runs that plan against a
//! [`Backend`]. What a team member does is marked as theirs: a chat they start, a message they send, a
//! routine they make or copy, and their answer to a bot's request. Nobody else's message is.

use std::future::Future;

use bk_base::{Map, Result, Value, js};
use bk_team::JsonLookups;
use bk_team::authorize::authorize;
use bk_team::roles::{bundle_create_refusal, role_of_member};
use bk_team::task_roles::{TaskContext, member_can_access_task};

use crate::access::{A, arg, g, has, is_true, own_fields, refusal, s, text, yes};
use crate::agent::{checked_agent_from, device_send_options, project_prompt_options};
use crate::context::{Context, kind_of};
use crate::folders::{FolderGate, device_args};
use crate::methods::{
    AVATAR_METHODS, EXTERNAL_AGENT_METHODS, MEMBER_CATALOG_ADD, PERSONALITY_METHODS, RECIPE_DRAFT_METHODS, SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS,
};

/// The calls that are about a space, a panel or a card, with how many arguments each takes. The person who
/// called ("owner" or a member's id) goes in after those, in the same place whatever the device left out; a
/// handler never reads the person from what the device sent.
pub const FOR_A_PERSON: &[(&str, usize)] = &[
    ("spaces.read", 1),
    ("spaces.create", 1),
    ("spaces.rename", 2),
    ("spaces.remove", 1),
    ("spaces.setProject", 2),
    ("spaces.setPanelProject", 2),
    ("spaces.newPanel", 1),
    ("spaces.ask", 1),
    ("spaces.movePanel", 2),
    ("spaces.patchState", 3),
    ("spaces.note", 2),
    ("spaces.removeNote", 2),
    ("spaces.dbQuery", 3),
    ("spaces.dbExec", 3),
    ("spaces.versions", 1),
    ("spaces.rollback", 2),
    ("spaces.exportSnapshot", 1),
    ("changePanel", 2),
    ("routine", 2),
    ("refreshPanel", 1),
    ("boardAct", 3),
    ("feedBrief", 0),
    ("setFeedBrief", 1),
    ("improvementRead", 1),
    ("improvementMutate", 1),
    ("inboxTodos", 1),
    // Who set or removed a channel's goal ("channel-work-v1").
    ("channelWork.saveGoal", 2),
    ("channelWork.removeGoal", 3),
    ("channelWork.update", 3),
    ("goalCreate", 1),
    ("goalRead", 2),
    ("goalProgressAdd", 2),
    ("goalDocSave", 2),
    ("goalNoteSave", 3),
    ("goalLetterRead", 3),
    ("goalLeads", 2),
    ("goalLeadRespond", 4),
    // A bot's Proactive agent is changed, and its alerts are acted on, as the person who calls.
    ("mainChat", 1),
    ("changeMainFork", 4),
    ("addBot", 1),
    ("duplicateBot", 1),
    ("importAgents", 1),
    ("setProactiveChatMode", 1),
    ("setBotProactive", 2),
    ("proactiveAct", 3),
    ("reactToMessage", 5),
    ("chat.a2uiAction", 2),
    ("chat.a2uiFunction", 2),
    ("chat.a2uiPatchData", 2),
    ("market.recipePreview", 2),
    ("market.recipeInstall", 2),
    ("market.recipeUninstall", 1),
    ("market.recipeDraftPreview", 1),
    ("market.recipeDraftInstall", 2),
    ("market.recipeDraftExport", 1),
    ("chat.confirmRecipeWorkflow", 3),
    ("chat.saveWidget", 3),
    // A chat's transcript is the caller's view of it: a member only of a chat they are in.
    ("exportChatText", 2),
    // Task moves, review decisions, and interjects stamp the calling person ("owner" or member id).
    ("moveTask", 3),
    ("reviewTask", 3),
    ("interjectTask", 3),
    // A message to a subagent is the calling person's ("worker-message-v1").
    ("messageWorker", 3),
    // A pipeline stage move or gate decision stamps the calling person too ("task-pipelines-v1").
    ("moveTaskStage", 3),
    ("taskStageGate", 3),
    // MCP App card callbacks carry the authenticated calling person for private-owner checks.
    ("mcpApps.view", 3),
    ("mcpApps.callTool", 5),
    ("mcpApps.readResource", 3),
    // App accounts ("app-accounts-v1"): a member's list shows only their accounts, and what they add is theirs.
    ("mcpCatalog.list", 0),
    ("mcpCatalog.add", 2),
    ("mcpCatalog.addMail", 3),
    ("mcpCatalog.removeAccount", 1),
    ("saveMcpServer", 1),
];

/// The generic MCP server calls that name one server: a member may make them only on an account of their own.
const SERVER_CALLS: [&str; 6] = ["setMcpServerEnabled", "removeMcpServer", "testMcpServer", "signInMcpServer", "cancelMcpSignIn", "signOutMcpServer"];

/// The calls a member makes through the workspace's own rules again, with the team as it stands now.
const MEMBER_CHECKED: [&str; 24] = [
    "createTopicChannel",
    "updateTopicChannel",
    "wikiTree",
    "wikiPage",
    "saveWikiPage",
    "workflowRun",
    "workflowRetryRun",
    "workflowGithubReplayLast",
    "workflowRespondApproval",
    "workflowCancelRun",
    "workflowCreate",
    "workflowUpdate",
    "workflowPause",
    "workflowResume",
    "workflowDelete",
    "saveTask",
    "moveTask",
    "addTodo",
    "updateTodo",
    "deleteTodo",
    "moveTodo",
    "projectArtifacts",
    "artifacts.read",
    "artifacts.thumbnail",
];

/// How many arguments a handler takes of a call that is about a person, if it is.
pub fn for_a_person(name: &str) -> Option<usize> {
    FOR_A_PERSON.iter().find(|(call, _)| *call == name).map(|(_, count)| *count)
}

/// The arguments of a call as a person's: a message the person sends, or a turn they send again, may be a
/// script command. A call that comes from the window or from a paired device is a person's; a call from the
/// control socket is not, unless the person agreed. `send` takes it as an option in its third argument,
/// `retry` in its second. A message that carries an outside agent's mark is the exception wherever it came
/// from: an agent is not a person, so it never runs a script command.
pub fn as_person(name: &str, args: &[Value]) -> Result<Vec<Value>> {
    let at = |index: usize| arg(args, index).cloned().unwrap_or(Value::Null);
    Ok(match name {
        "respond" => vec![at(0), at(1), s("owner"), crate::access::obj([("local", Value::Bool(true))])],
        "send" => {
            // A message marked as an outside agent's is not a person's, whoever's device it arrived on: its "/name"
            // is ordinary text, and a mark of a person's that rode along with it goes too.
            let options = arg(args, 2).filter(|options| options.is_object() || options.is_array());
            let all = options.map(own_fields).unwrap_or_default();
            let from = checked_agent_from(all.get("from"), None)?;
            let mut out: Map = all.into_iter().filter(|(key, _)| key != "allowScript" && key != "from").collect();
            match from {
                Some(from) => out.insert("from".into(), from),
                None => out.insert("allowScript".into(), Value::Bool(true)),
            };
            let mut rebuilt = vec![at(0), at(1), Value::Object(out)];
            rebuilt.extend(args.iter().skip(3).cloned());
            rebuilt
        }
        "retry" => vec![at(0), crate::access::obj([("allowScript", Value::Bool(true))])],
        _ => args.to_vec(),
    })
}

/// A workspace operation a member's own call goes to instead of the handler.
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// `handlers[name](...args)`.
    Handler(String),
    /// A call on the workspace itself, such as `tasks.save` or `workflows.runManual`.
    Workspace(&'static str),
}

/// What runs: a target and its arguments, where `Null` stands for an argument left out.
#[derive(Clone, Debug, PartialEq)]
pub struct Step {
    /// What to call.
    pub target: Target,
    /// With what.
    pub args: Vec<Value>,
}

/// What is written down after a member's call has run, once it did not return early.
#[derive(Clone, Debug, PartialEq)]
pub struct MemberAfter {
    /// The member.
    pub member: Value,
    /// The call.
    pub name: String,
    /// The chat a request was asked in, read before the answer goes in because a request is gone once answered.
    pub answered_in: Option<Value>,
    /// The request an answer is for.
    pub request_id: Option<Value>,
}

/// What a call comes to: the step to run and what to do after it.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    /// What to run.
    pub step: Step,
    /// What a member's call marks afterwards; nothing for an owner's.
    pub after: Option<MemberAfter>,
}

/// What the plan reads of the workspace and what [`device_call`] writes to it.
pub trait Backend {
    /// The workspace's state: `{ bots, projects, tasks, chats, skills, team, ... }`.
    fn state(&self) -> Value;
    /// The team as it stands now, when this computer keeps one apart from the state.
    fn team(&self) -> Option<Value>;
    /// The chat a waiting request was asked in.
    fn answered_chat(&self, request_id: &Value) -> Option<Value>;
    /// All workflows, when this computer has them.
    fn workflows(&self) -> Option<Vec<Value>>;
    /// All workflow runs, when this computer has them.
    fn workflow_runs(&self) -> Option<Value>;
    /// A workflow run by id.
    fn workflow_run(&self, id: &Value) -> Option<Value>;
    /// A tool server by id.
    fn server(&self, id: &Value) -> Option<Value>;
    /// A task by id.
    fn task(&self, id: &Value) -> Option<Value>;
    /// The routines and skills a bot would carry to a copy of it, for a member.
    fn bundle_for_bot(&self, bot_id: &Value, member_id: &str) -> Option<Value>;
    /// Runs a step: a handler or a workspace operation.
    fn run(&self, step: Step) -> impl Future<Output = Result<Value>> + Send;
    /// Marks the chat a group chat was created in as the member's.
    fn created_by(&self, chat_id: &str, member_id: &str);
    /// Marks the answer's line in the chat, found by its request, as the member's.
    fn stamp_receipt(&self, chat_id: &Value, request_id: &Value, member: &Value);
    /// Saves the workspace.
    fn save(&self);
}

fn owner_only(context: &Context, sentence: &str) -> Result<()> {
    if kind_of(context.principal) != Some("owner") || context.gadget || context.browser { Err(refusal(sentence)) } else { Ok(()) }
}

fn workflow_nodes_have_credentials(nodes: A) -> bool {
    nodes.and_then(Value::as_array).is_some_and(|nodes| {
        nodes.iter().any(|node| {
            let config = g(g(Some(node), "config"), "credentials");
            let given = config.is_some_and(|credentials| !credentials.as_array().is_some_and(Vec::is_empty));
            given || yes(g(g(Some(node), "config"), "allowExternalCredentials"))
        })
    })
}

fn saved_workflow<'a>(workflows: Option<&'a Vec<Value>>, id: A) -> Option<&'a Value> {
    workflows?.iter().find(|workflow| g(Some(workflow), "id") == id)
}

fn handler(name: &str, args: Vec<Value>) -> Step {
    Step { target: Target::Handler(name.to_owned()), args }
}

fn workspace_step(op: &'static str, args: Vec<Value>) -> Step {
    Step { target: Target::Workspace(op), args }
}

fn plain_plan(step: Step) -> Plan {
    Plan { step, after: None }
}

/// The member's own routes through the workspace, which no handler of the app takes.
fn member_route(name: &str, checked: &[Value], member: &Value, member_id: &str, backend: &impl Backend) -> Result<Option<Step>> {
    let at = |index: usize| checked.get(index).cloned().unwrap_or(Value::Null);
    let at_or = |index: usize, fallback: Value| checked.get(index).filter(|value| !value.is_null()).cloned().unwrap_or(fallback);
    let empty = || Value::Object(Map::new());
    let id = Value::String(member_id.to_owned());
    Ok(Some(match name {
        "saveTask" => {
            let mut task = own_fields(checked.first().unwrap_or(&Value::Null));
            task.insert("status".into(), s("later"));
            workspace_step("tasks.save", vec![Value::Object(task), id, Value::Bool(true)])
        }
        "moveTask" => {
            let task = backend.task(&at(0));
            let context = TaskContext::default();
            if member_can_access_task(task.as_ref(), Some(member_id), &context) {
                return Ok(None);
            }
            let Some(task) = task else { return Err(refusal("Cannot read properties of undefined (reading 'status')")) };
            if g(Some(&task), "status").and_then(Value::as_str) != Some("review") || is_true(g(Some(&task), "reviewerBotId")) {
                return Err(refusal("This task is no longer waiting for review."));
            }
            let mut options = Map::new();
            options.insert("by".into(), id);
            if let Some(note) = g(checked.get(2), "note") {
                options.insert("note".into(), note.clone());
            }
            workspace_step("tasks.move", vec![g(Some(&task), "id").cloned().unwrap_or(Value::Null), at(1), Value::Object(options)])
        }
        // The fork can contain private history. Stamp its creator before the first save or snapshot.
        "forkChat" => workspace_step("forkChat", vec![at(0), at(1), id]),
        "createTopicChannel" => workspace_step("createTopicChannel", vec![at(0), at(1), at(2), id]),
        "createChat" => workspace_step("createChat", vec![at(0), Value::Null, Value::Null, id]),
        "mentionables" => workspace_step("mentions.candidates", vec![at(0), at(1), id]),
        // Pass the member through for current chat and project checks in Artifacts.
        "artifacts.resolve" => handler(name, vec![at(0), id]),
        "artifacts.read" | "artifacts.thumbnail" => handler(name, vec![at(0), at(1), id]),
        "createRoutine" => workspace_step("panels.routines.createWithModel", vec![at_or(0, empty()), Value::Null, id]),
        "updateRoutine" => workspace_step("panels.routines.updateWithModel", vec![at(0), at_or(1, empty()), Value::Null, id]),
        "duplicateRoutine" => workspace_step("panels.routines.duplicate", vec![at(0), at(1), Value::Null, id]),
        "workflowRun" => {
            let mut options = checked.get(1).map(own_fields).unwrap_or_default();
            // A member with no name leaves the field out, whatever the device put there.
            match g(Some(member), "name") {
                Some(name) => options.insert("triggeredBy".into(), name.clone()),
                None => options.shift_remove("triggeredBy"),
            };
            workspace_step("workflows.runManual", vec![at(0), Value::Object(options), id])
        }
        "workflowRetryRun" => workspace_step("workflows.retryRun", vec![at(0), at_or(1, Value::Null), empty(), id]),
        "workflowGithubReplayLast" => workspace_step("workflows.replayLastGithubEvent", vec![at(0), at_or(1, Value::Null), id]),
        "workflowCreate" => workspace_step("workflows.create", vec![at(0), crate::access::obj([("by", s("member"))])]),
        "workflowUpdate" => workspace_step("workflows.update", vec![at(0), at(1), crate::access::obj([("by", s("member"))])]),
        _ => return Ok(None),
    }))
}

/// What a member may not do, whatever their role says, and what the team says of the call now.
fn member_refusals(name: &str, checked: &[Value], member_id: &str, backend: &impl Backend) -> Result<()> {
    let first = checked.first();
    let workflows = backend.workflows();
    if name == "workflowRetryRun" && yes(g(checked.get(2), "allowUncertainRetry")) {
        return Err(refusal("Only the owner can retry an uncertain GitHub action."));
    }
    if name == "workflowCreate" && workflow_nodes_have_credentials(g(first, "nodes")) {
        return Err(refusal("Only the owner can attach credentials to a workflow."));
    }
    if name == "workflowUpdate" {
        let saved = saved_workflow(workflows.as_ref(), first);
        let resulting = g(checked.get(1), "nodes").or_else(|| g(saved, "nodes"));
        if workflow_nodes_have_credentials(resulting) {
            return Err(refusal("Only the owner can edit a workflow with attached credentials."));
        }
    }
    if name == "workflowRun" || name == "workflowGithubReplayLast" {
        let saved = saved_workflow(workflows.as_ref(), first);
        if workflow_nodes_have_credentials(g(saved, "nodes")) {
            return Err(refusal("Only the owner can run a workflow with attached credentials."));
        }
    }
    if name == "workflowRetryRun" {
        let run = first.and_then(|id| backend.workflow_run(id));
        let saved = run.as_ref().and_then(|run| saved_workflow(workflows.as_ref(), g(Some(run), "workflowId")));
        if workflow_nodes_have_credentials(g(saved, "nodes")) {
            return Err(refusal("Only the owner can run a workflow with attached credentials."));
        }
    }
    // A member reaches only the servers that are theirs.
    if SERVER_CALLS.contains(&name) {
        let server = first.and_then(|id| backend.server(id));
        if server.as_ref().is_none_or(|server| text(g(Some(server), "person")) != Some(member_id)) {
            return Err(refusal("Only its owner can change that tool."));
        }
    }
    let names: Option<&Vec<Value>> = match name {
        "removeSkill" | "setSkillEnabled" => None,
        "skills.upload" => g(first, "replace").and_then(Value::as_array),
        _ => None,
    };
    let one = matches!(name, "removeSkill" | "setSkillEnabled").then_some(first).flatten();
    let state = backend.state();
    let scripts = g(g(Some(&state), "skills"), "scripts");
    let named = |skill: &Value| text(Some(skill)).is_some_and(|skill| has(scripts, skill));
    if names.is_some_and(|names| names.iter().any(named)) || one.is_some_and(named) {
        return Err(refusal("Only the owner can remove, turn off or replace a script command."));
    }
    Ok(())
}

/// Decides a call from a paired device: what runs, with which arguments, or the sentence that refuses it.
pub async fn plan<B: Backend, F: FolderGate>(backend: &B, folders: &F, name: &str, args: &[Value], context: &Context<'_>) -> Result<Plan> {
    let principal = context.principal;
    let member_add = kind_of(principal) == Some("member");
    // A member's catalog add comes by its own name, so a link and an app of two versions never take it for the owner's.
    let name = if name == MEMBER_CATALOG_ADD {
        if !member_add {
            return Err(refusal("Unknown workspace call."));
        }
        "mcpCatalog.add"
    } else if name == "mcpCatalog.add" && member_add {
        return Err(refusal("Update Botkins on this computer to add your own accounts."));
    } else {
        name
    };
    let mut args = args.to_vec();
    let at = |args: &[Value], index: usize| args.get(index).cloned().unwrap_or(Value::Null);
    // A separate Link may have older checks or a stale team. Decide before any person handling.
    if name == "startProjectThread" || name == "startProjectJob" {
        args = vec![at(&args, 0), Value::Object(project_prompt_options(arg(&args, 1))?)];
    }
    if name == "send" && arg(&args, 2).is_some_and(|options| options.is_object() || options.is_array()) {
        let state = backend.state();
        let team = backend.team().or_else(|| g(Some(&state), "team").cloned()).unwrap_or(Value::Null);
        let known = crate::access::obj([("bots", g(Some(&state), "bots").cloned().unwrap_or(Value::Null)), ("team", team)]);
        let options = device_send_options(&args[2], Some(&known), context)?;
        if is_true(options.get("from")) {
            return Ok(plain_plan(handler("send", vec![at(&args, 0), at(&args, 1), Value::Object(options)])));
        }
        args = vec![at(&args, 0), at(&args, 1), Value::Object(options)];
    }
    // A paired device is a person (the owner, or a member whose role the computer checked before this call).
    // A gadget's send is a person's words too, but spoken and transcribed: it never runs a script command.
    let shaped = device_args(folders, name, &args).await?;
    let checked = if context.gadget || name == "respond" { shaped } else { as_person(name, &shaped)? };
    let first = checked.first();
    let owner_sentence = |sentence: &str| owner_only(context, sentence);
    if (name == "previewOrchestration" || (name == "setPreferences" && has(first.filter(|first| !first.is_null()), "orchestrationRules")))
        && owner_only(context, "").is_err()
    {
        return Err(refusal("Only the owner can manage delegation rules from a phone or computer."));
    }
    if (AVATAR_METHODS.contains(&name) || (name == "setModel" && text(args.first()) == Some("avatar"))) && owner_only(context, "").is_err() {
        return Err(refusal("Only the owner can manage avatar generation from a phone or computer."));
    }
    if PERSONALITY_METHODS.contains(&name) {
        owner_sentence("Only the owner can manage personalities from a phone or computer.")?;
    }
    if name == "artifacts.saveMarkdown" {
        owner_sentence("Only the owner can save Markdown from a phone or computer.")?;
    }
    if name == "chat.saveWidget" {
        owner_sentence("Only the owner can save a widget from a phone or computer.")?;
    }
    if WALLET_PROFILE_METHODS.contains(&name) || SHOP_WALLET_METHODS.contains(&name) {
        owner_sentence("Only the owner can manage Wallet details from a phone or computer.")?;
    }
    if name == "chat.a2uiAction" && text(g(checked.get(1), "name")).map(js::trim) == Some("payment_wallet") {
        owner_sentence("Only the owner can review Wallet purchases from a phone or computer.")?;
    }
    if name == "improvementRead" || name == "improvementMutate" {
        owner_sentence("Following up is private to the owner's phone or computer.")?;
    }
    if EXTERNAL_AGENT_METHODS.contains(&name) {
        owner_sentence("Only the owner can manage external agents from a phone or computer.")?;
    }
    let local_recipe = name == "market.recipeUninstall" && text(first).is_some_and(|id| id.starts_with("local/"));
    if RECIPE_DRAFT_METHODS.contains(&name) || name == "chat.confirmRecipeWorkflow" || local_recipe {
        owner_sentence("Only the owner can use Card Studio from a phone or computer.")?;
    }
    let kind = kind_of(principal);
    if (name == "chat.cardAction" && text(checked.get(2)) == Some("a2ui") && kind != Some("owner"))
        || (name == "chat.a2uiAction" && kind != Some("owner") && kind != Some("member"))
    {
        return Err(refusal("Only the owner can use this card action."));
    }
    let member_id = g(principal, "memberId");
    if name == "inboxTodos" {
        if checked.len() != 1 || (kind == Some("member") && (!is_true(member_id) || text(member_id) == Some("owner"))) {
            return Err(refusal("Choose your own list."));
        }
        let team = backend.team().unwrap_or(Value::Null);
        let lookups = JsonLookups::new(crate::access::obj([("gadget", Value::Bool(context.gadget)), ("browser", Value::Bool(context.browser))]));
        let refused = authorize(principal.unwrap_or(&Value::Null), &team, name, &checked, &lookups);
        if !refused.is_empty() {
            return Err(refusal(refused));
        }
    }
    let member = (kind == Some("member")).then(|| {
        let mut who = Map::new();
        for key in ["memberId", "name"] {
            if let Some(value) = g(principal, key) {
                who.insert(key.into(), value.clone());
            }
        }
        Value::Object(who)
    });
    // A request is gone once it is answered, so its chat is read before the answer goes in.
    let answered_in = match (&member, name) {
        (Some(_), "respond") => args.first().and_then(|id| backend.answered_chat(id)),
        _ => None,
    };
    let member_name = member_id.and_then(Value::as_str).unwrap_or_default();
    // A member's message carries their name with it, wherever `send` puts it: in the chat now, in the queue, or into the turn under way.
    // An answer to a question that outlived its turn becomes the answerer's next message, so it says who they are.
    let call_args: Vec<Value> = match (&member, name) {
        (Some(member), "send") => {
            let mut options = checked.get(2).map(own_fields).unwrap_or_default();
            options.insert("author".into(), member.clone());
            vec![at(&checked, 0), at(&checked, 1), Value::Object(options)]
        }
        (Some(member), "compact") => vec![at(&checked, 0), crate::access::obj([("author", member.clone())])],
        (_, "respond") => {
            let person = member.as_ref().and_then(|member| g(Some(member), "memberId")).cloned().unwrap_or_else(|| s("owner"));
            let device = (kind == Some("owner") && !context.gadget && !context.browser).then_some(context.resume_device).flatten();
            let mut options = Map::new();
            if let Some(device) = device {
                options.insert("device".into(), s(device));
            }
            vec![at(&checked, 0), at(&checked, 1), person, Value::Object(options)]
        }
        _ => checked.clone(),
    };
    if name == "recordVoiceLine" {
        let who = member.clone().unwrap_or(Value::Null);
        return Ok(plain_plan(handler(name, vec![at(&checked, 0), at(&checked, 1), at(&checked, 2), at(&checked, 3), who, at(&checked, 4)])));
    }
    if let Some(member) = &member {
        // A script command is the owner's to remove, turn off or replace, whatever a member's role lets them do to a skill.
        member_refusals(name, &checked, member_name, backend)?;
        // A separate link container can have an older version or an earlier snapshot of these routines.
        if name == "addBot" || name == "duplicateBot" {
            let bundle = if name == "addBot" { g(first, "bundle").cloned() } else { first.and_then(|bot| backend.bundle_for_bot(bot, member_name)) };
            if let Some(bundle) = bundle.filter(|bundle| is_true(Some(bundle))) {
                let team = backend.team().unwrap_or(Value::Null);
                let perms = role_of_member(&team, member_name).and_then(|role| role.get("perms")).cloned().unwrap_or(Value::Null);
                let refused = bundle_create_refusal(&perms, Some(&bundle));
                if !refused.is_empty() {
                    return Err(refusal(refused));
                }
            }
        }
        // A member's menu lists the script commands only when their role may use skills.
        if name == "catalog" {
            return Ok(plain_plan(handler("catalog", vec![at(&checked, 0), at(&checked, 1), at(&checked, 2), s(member_name)])));
        }
        // Check the workspace's current team again after crossing the link boundary.
        if MEMBER_CHECKED.contains(&name) {
            let state = backend.state();
            let mut known = Map::new();
            let entries = [
                ("bot", g(Some(&state), "bots")),
                ("project", g(Some(&state), "projects")),
                ("projects", g(Some(&state), "projects")),
                ("task", g(Some(&state), "tasks")),
                ("chat", g(Some(&state), "chats")),
            ];
            for (key, value) in entries {
                if let Some(value) = value {
                    known.insert(key.into(), value.clone());
                }
            }
            if let Some(workflows) = backend.workflows() {
                known.insert("workflow".into(), Value::Array(workflows));
            }
            if let Some(runs) = backend.workflow_runs() {
                known.insert("workflowRun".into(), runs);
            }
            let team = backend.team().unwrap_or(Value::Null);
            let lookups = JsonLookups::new(Value::Object(known));
            let who = crate::access::obj([("kind", s("member")), ("memberId", s(member_name))]);
            let refused = authorize(&who, &team, name, &checked, &lookups);
            if !refused.is_empty() {
                return Err(refusal(refused));
            }
            // The JavaScript's own check reads a workflow's nodes as a list and stops with this error on anything else.
            let nodes = match name {
                "workflowCreate" => g(first, "nodes"),
                "workflowUpdate" => g(checked.get(1), "nodes"),
                _ => None,
            };
            if nodes.is_some_and(|nodes| !nodes.is_null() && !nodes.is_array()) {
                return Err(refusal("(workflow.nodes ?? []).every is not a function"));
            }
        }
        if let Some(step) = member_route(name, &checked, member, member_name, backend)? {
            return Ok(plain_plan(step));
        }
    }
    let person = member.as_ref().map_or_else(|| s("owner"), |_| s(member_name));
    if let Some(count) = for_a_person(name) {
        let mut handed: Vec<Value> = (0..count).map(|index| at(&checked, index)).collect();
        handed.push(person);
        return Ok(plain_plan(handler(name, handed)));
    }
    let after = member.map(|member| MemberAfter { member, name: name.to_owned(), answered_in, request_id: args.first().cloned() });
    Ok(Plan { step: handler(name, call_args), after })
}

/// Makes a call from a paired device: decides it (see [`plan`]), runs it, and marks what a member did as theirs.
pub async fn device_call<B: Backend, F: FolderGate>(backend: &B, folders: &F, name: &str, args: &[Value], context: &Context<'_>) -> Result<Value> {
    let Plan { step, after } = plan(backend, folders, name, args, context).await?;
    let result = backend.run(step).await?;
    if let Some(after) = after {
        let member_id = g(Some(&after.member), "memberId").and_then(Value::as_str).unwrap_or_default();
        if after.name == "createGroupChat"
            && let Some(chat) = result.as_str()
        {
            backend.created_by(chat, member_id);
        }
        // Their answer's line in the chat is found by its request. An answer that left no line marks nothing.
        if after.name == "respond"
            && let (Some(chat), Some(request)) = (&after.answered_in, &after.request_id)
        {
            backend.stamp_receipt(chat, request, &after.member);
        }
        backend.save();
    }
    Ok(result)
}
