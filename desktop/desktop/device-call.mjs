import { memberCanAccessTask } from "./link/task-roles.mjs";
// A call from a paired device, on its way to the app's handlers: the link backend's `call`.
// LinkHost passes only names in REMOTE_METHODS, and has already checked what the caller may do.
import { deviceArgs } from "./folders.mjs";
import { AVATAR_METHODS, checkedAgentFrom, deviceSendOptions, EXTERNAL_AGENT_METHODS, MEMBER_CATALOG_ADD, PERSONALITY_METHODS, projectPromptOptions, RECIPE_DRAFT_METHODS, SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS } from "./link/methods.mjs";
import { authorize, bundleCreateRefusal, roleOfMember } from "./link/team.mjs";

/**
 * Makes the link backend's `call(name, args, context)`.
 *
 * A project's folder sent by a paired device must be one the folder browser could have shown, as
 * for the calls that pick a folder. What a team member does is marked as theirs: a chat they
 * start, a message they send, a routine they make or copy, and their answer to a bot's request.
 * Nobody else's message is. A member is offered only what is theirs to mention, and a live voice
 * they start is told nothing from the owner's notes.
 */
/**
 * The calls that are about a space, a panel or a card, with how many arguments each takes. The
 * person who called ("owner" or a member's id) goes in after those, in the same place whatever
 * the device left out; a handler never reads the person from what the device sent.
 */
const FOR_A_PERSON = {
  "spaces.read": 1, "spaces.create": 1, "spaces.rename": 2, "spaces.remove": 1, "spaces.setProject": 2, "spaces.setPanelProject": 2,
  "spaces.newPanel": 1, "spaces.ask": 1, "spaces.movePanel": 2, "spaces.patchState": 3, "spaces.note": 2, "spaces.removeNote": 2,
  "spaces.dbQuery": 3, "spaces.dbExec": 3, "spaces.versions": 1, "spaces.rollback": 2, "spaces.exportSnapshot": 1,
  changePanel: 2, routine: 2, refreshPanel: 1, boardAct: 3, feedBrief: 0, setFeedBrief: 1, improvementRead: 1, improvementMutate: 1,
  inboxTodos: 1,
  // Who set or removed a channel's goal ("channel-work-v1").
  "channelWork.saveGoal": 2, "channelWork.removeGoal": 3, "channelWork.update": 3,
  goalCreate: 1, goalRead: 2, goalProgressAdd: 2, goalDocSave: 2, goalNoteSave: 3, goalLetterRead: 3, goalLeads: 2, goalLeadRespond: 4,
  // A bot's Proactive agent is changed, and its alerts are acted on, as the person who calls.
  mainChat: 1, changeMainFork: 4, addBot: 1, duplicateBot: 1, importAgents: 1, setProactiveChatMode: 1,
  setBotProactive: 2, proactiveAct: 3, reactToMessage: 5, "chat.a2uiAction": 2, "chat.a2uiFunction": 2, "chat.a2uiPatchData": 2,
  "market.recipePreview": 2, "market.recipeInstall": 2, "market.recipeUninstall": 1,
  "market.recipeDraftPreview": 1, "market.recipeDraftInstall": 2, "market.recipeDraftExport": 1,
  "chat.confirmRecipeWorkflow": 3,
  "chat.saveWidget": 3,
  // A chat's transcript is the caller's view of it: a member only of a chat they are in.
  exportChatText: 2,
  // Task moves, review decisions, and interjects stamp the calling person ("owner" or member id).
  moveTask: 3,
  reviewTask: 3,
  interjectTask: 3,
  // A message to a subagent is the calling person's ("worker-message-v1").
  messageWorker: 3,
  // A pipeline stage move or gate decision stamps the calling person too ("task-pipelines-v1").
  moveTaskStage: 3,
  taskStageGate: 3,
  // MCP App card callbacks carry the authenticated calling person ("owner" or member id) for private-owner checks.
  "mcpApps.view": 3,
  "mcpApps.callTool": 5,
  "mcpApps.readResource": 3,
  // App accounts ("app-accounts-v1"): a member's list shows only their accounts, and what they add is theirs.
  "mcpCatalog.list": 0,
  "mcpCatalog.add": 2,
  "mcpCatalog.addMail": 3,
  "mcpCatalog.removeAccount": 1,
  saveMcpServer: 1,
};

/** The generic MCP server calls that name one server: a member may make them only on an account of their own. */
const SERVER_CALLS = new Set(["setMcpServerEnabled", "removeMcpServer", "testMcpServer", "signInMcpServer", "cancelMcpSignIn", "signOutMcpServer"]);

/**
 * The arguments of a call as a person's: a message the person sends, or a turn they send again, may be a script command
 * (desktop/script-commands.mjs). A call that comes from the window (main.mjs) or from a paired device (below) is a person's;
 * a call from the control socket is not, unless the person agreed (desktop/terminal/control.mjs). `send` takes it as an option
 * in its third argument, `retry` in its second. A message that carries an outside agent's mark is the exception
 * wherever it came from: an agent is not a person, so it never runs a script command.
 */
export function asPerson(name, args) {
  if (name === 'respond') return [args[0], args[1], 'owner', { local: true }];
  if (name === "send") {
    const options = args[2] && typeof args[2] === "object" ? args[2] : {};
    // A message marked as an outside agent's (link/methods.mjs agentFrom, or the command line's own
    // identity) is not a person's, whoever's device it arrived on: its "/name" is ordinary text, and
    // a mark of a person's that rode along with it goes too.
    const { allowScript: _person, from: rawFrom, ...rest } = options;
    const from = checkedAgentFrom(rawFrom);
    return [args[0], args[1], { ...rest, ...(from ? { from } : { allowScript: true }) }, ...args.slice(3)];
  }
  if (name === "retry") return [args[0], { allowScript: true }];
  return args;
}

export function deviceCall({ workspace, handlers, folders }) {
  return async (name, args, context = {}) => {
    // A member's catalog add comes by its own name (link/methods.mjs MEMBER_CATALOG_ADD), so a link and an app of two versions never take it for the owner's.
    const memberAdd = context.principal?.kind === "member";
    if (name === MEMBER_CATALOG_ADD) {
      if (!memberAdd) throw new Error("Unknown workspace call.");
      name = "mcpCatalog.add";
    } else if (name === "mcpCatalog.add" && memberAdd) {
      throw new Error("Update Botkins on this computer to add your own accounts.");
    }
    // A separate Link may have older checks or a stale team. Decide before any person handling.
    if (name === "startProjectThread" || name === "startProjectJob") args = [args[0], projectPromptOptions(args[1])];
    if (name === "send" && args[2] && typeof args[2] === "object") {
      const options = deviceSendOptions(args[2], { bots: workspace.state.bots, team: workspace.teamOf?.() ?? workspace.state.team }, context);
      if (options.from) return handlers.send(args[0], args[1], options);
      args = [args[0], args[1], options];
    }
    // A paired device is a person (the owner, or a member whose role the computer checked before this call).
    // A gadget's send is a person's words too, but spoken and transcribed: it never runs a script command.
    const checked = context.gadget || name === 'respond' ? await deviceArgs(folders, name, args) : asPerson(name, await deviceArgs(folders, name, args));
    const principal = context.principal;
    if ((name === 'previewOrchestration' || (name === 'setPreferences' && Object.hasOwn(checked[0] ?? {}, 'orchestrationRules'))) &&
        (principal?.kind !== 'owner' || context.browser || context.gadget)) {
      throw new Error('Only the owner can manage delegation rules from a phone or computer.');
    }
    if ((AVATAR_METHODS.includes(name) || (name === "setModel" && args[0] === "avatar")) && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can manage avatar generation from a phone or computer.");
    }
    if (PERSONALITY_METHODS.includes(name) && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can manage personalities from a phone or computer.");
    }
    if (name === "artifacts.saveMarkdown" && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can save Markdown from a phone or computer.");
    }
    if (name === "chat.saveWidget" && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can save a widget from a phone or computer.");
    }
    if ((WALLET_PROFILE_METHODS.includes(name) || SHOP_WALLET_METHODS.includes(name)) && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can manage Wallet details from a phone or computer.");
    }
    if (name === "chat.a2uiAction" && checked[1]?.name?.trim() === "payment_wallet" &&
        (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can review Wallet purchases from a phone or computer.");
    }
    if ((name === "improvementRead" || name === "improvementMutate") && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Following up is private to the owner's phone or computer.");
    }
    if (EXTERNAL_AGENT_METHODS.includes(name) && (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can manage external agents from a phone or computer.");
    }
    if ((RECIPE_DRAFT_METHODS.includes(name) || name === "chat.confirmRecipeWorkflow" ||
        (name === "market.recipeUninstall" && checked[0]?.startsWith?.("local/"))) &&
        (principal?.kind !== "owner" || context.gadget || context.browser)) {
      throw new Error("Only the owner can use Card Studio from a phone or computer.");
    }
    if ((name === "chat.cardAction" && checked[2] === "a2ui" && principal?.kind !== "owner") ||
        (name === "chat.a2uiAction" && principal?.kind !== "owner" && principal?.kind !== "member")) {
      throw new Error("Only the owner can use this card action.");
    }
    if (name === "inboxTodos") {
      if (checked.length !== 1 || (principal?.kind === "member" && (!principal.memberId || principal.memberId === "owner"))) throw new Error("Choose your own list.");
      const refusal = authorize(principal, workspace.teamOf(), name, checked, { gadget: context.gadget, browser: context.browser });
      if (refusal) throw new Error(refusal);
    }
    const member = principal?.kind === "member" ? { memberId: principal.memberId, name: principal.name } : null;
    // A request is gone once it is answered, so its chat is read before the answer goes in.
    // Requests wait in `workspace.interactions`; `workspace.state` has no list of them.
    const answeredIn = member && name === "respond" ? workspace.interactions.snapshot().find((item) => item.id === args[0])?.chatId : null;
    // A member's message carries their name with it, wherever `send` puts it: in the chat now, in
    // the queue, or into the turn under way.
    // An answer to a question that outlived its turn becomes the answerer's next message, so it says who they are.
    const callArgs = member && name === "send"
      ? [checked[0], checked[1], { ...(checked[2] ?? {}), author: member }]
      : member && name === "compact"
        ? [checked[0], { author: member }]
        : name === "respond"
          ? [checked[0], checked[1], member?.memberId ?? 'owner', {
              device: principal?.kind === 'owner' && !context.gadget && !context.browser ? context.resumeDevice : undefined,
            }]
          : checked;
    if (name === "recordVoiceLine") return handlers[name](checked[0], checked[1], checked[2], checked[3], member, checked[4]);
    // A script command is the owner's to remove, turn off or replace, whatever a member's role lets them do to a skill (desktop/script-commands.mjs).
    if (member) {
      if (name === "workflowRetryRun" && checked[2]?.allowUncertainRetry === true) {
        throw new Error("Only the owner can retry an uncertain GitHub action.");
      }
      const wfNodesHaveCreds = (nodes) =>
        Array.isArray(nodes) &&
        nodes.some(
          (n) =>
            (n?.config?.credentials !== undefined && !(Array.isArray(n.config.credentials) && n.config.credentials.length === 0)) ||
            n?.config?.allowExternalCredentials === true,
        );
      if (name === "workflowCreate" && wfNodesHaveCreds(checked[0]?.nodes)) {
        throw new Error("Only the owner can attach credentials to a workflow.");
      }
      if (name === "workflowUpdate") {
        const savedWf = workspace.workflows?.all?.find((w) => w.id === checked[0]);
        const resultingNodes = checked[1]?.nodes !== undefined ? checked[1].nodes : savedWf?.nodes;
        if (wfNodesHaveCreds(resultingNodes)) {
          throw new Error("Only the owner can edit a workflow with attached credentials.");
        }
      }
      if (name === "workflowRun" || name === "workflowGithubReplayLast") {
        const savedWf = workspace.workflows?.all?.find((w) => w.id === checked[0]);
        if (wfNodesHaveCreds(savedWf?.nodes)) {
          throw new Error("Only the owner can run a workflow with attached credentials.");
        }
      }
      if (name === "workflowRetryRun") {
        const wfRun = workspace.workflows?.getRun?.(checked[0]);
        const savedWf = wfRun ? workspace.workflows?.all?.find((w) => w.id === wfRun.workflowId) : null;
        if (wfNodesHaveCreds(savedWf?.nodes)) {
          throw new Error("Only the owner can run a workflow with attached credentials.");
        }
      }
      // A member reaches only the servers that are theirs (Integrations.saveServer checks the same on an edit).
      if (SERVER_CALLS.has(name)) {
        const server = workspace.integrations.servers.find((item) => item.id === checked[0]);
        if (!server || server.person !== member.memberId) throw new Error("Only its owner can change that tool.");
      }
      const names = name === "removeSkill" || name === "setSkillEnabled" ? [checked[0]] : name === "skills.upload" ? checked[0]?.replace : name === "skillsCatalog.install" ? checked[1] : [];
      const scripts = workspace.state.skills?.scripts ?? {};
      if (Array.isArray(names) && names.some((skill) => typeof skill === "string" && Object.hasOwn(scripts, skill))) throw new Error("Only the owner can remove, turn off or replace a script command.");
    }
    // A separate link container can have an older version or an earlier snapshot of these routines.
    if (member && (name === "addBot" || name === "duplicateBot")) {
      const bundle = name === "addBot" ? checked[0]?.bundle : workspace.bundleForBot(workspace.bot(checked[0]), member.memberId);
      if (bundle) {
        const refusal = bundleCreateRefusal(roleOfMember(workspace.teamOf(), member.memberId)?.perms, bundle);
        if (refusal) throw new Error(refusal);
      }
    }
    // A member's menu lists the script commands only when their role may use skills ("script-commands-v1").
    if (member && name === "catalog") return handlers.catalog(checked[0], checked[1], checked[2], member.memberId);
    if (member) {
      // Check the workspace's current team again after crossing the link boundary.
      if (["createTopicChannel", "updateTopicChannel", "wikiTree", "wikiPage", "saveWikiPage", "workflowRun", "workflowRetryRun", "workflowGithubReplayLast",
        "workflowRespondApproval", "workflowCancelRun", "workflowCreate", "workflowUpdate", "workflowPause", "workflowResume", "workflowDelete",
        "saveTask", "moveTask", "addTodo", "updateTodo", "deleteTodo", "moveTodo", "projectArtifacts", "artifacts.read", "artifacts.thumbnail"].includes(name)) {
        const { bots, projects, tasks } = workspace.state;
        const refusal = authorize({ kind: "member", memberId: member.memberId }, workspace.teamOf(), name, checked, {
          bot: bots, project: projects, projects, task: tasks, chat: workspace.state.chats,
          workflow: workspace.workflows?.all, workflowRun: workspace.workflows?.runs,
        });
        if (refusal) throw new Error(refusal);
      }
      if (name === "saveTask") return workspace.tasks.save({ ...checked[0], status: "later" }, member.memberId, true);
      if (name === "moveTask" && !memberCanAccessTask(workspace.tasks.get(checked[0]), member.memberId)) {
        const task = workspace.tasks.get(checked[0]);
        if (task.status !== "review" || task.reviewerBotId) throw new Error("This task is no longer waiting for review.");
        return workspace.tasks.move(task.id, checked[1], { by: member.memberId, note: checked[2]?.note });
      }
      // The fork can contain private history. Stamp its creator before the first save or snapshot.
      if (name === "forkChat") return workspace.forkChat(checked[0], checked[1], member.memberId);
      if (name === "createTopicChannel") return workspace.createTopicChannel(checked[0], checked[1], checked[2], member.memberId);
      if (name === "createChat") return workspace.createChat(checked[0], undefined, undefined, member.memberId);
      if (name === "mentionables") return workspace.mentions.candidates(checked[0], checked[1], member.memberId);
      // Pass the member through for current chat and project checks in Artifacts.
      if (name === "artifacts.resolve") return handlers[name](checked[0], member.memberId);
      if (name === "artifacts.read" || name === "artifacts.thumbnail") return handlers[name](checked[0], checked[1], member.memberId);
      if (name === "createRoutine") return workspace.panels.routines.createWithModel(checked[0] ?? {}, undefined, member.memberId);
      if (name === "updateRoutine") return workspace.panels.routines.updateWithModel(checked[0], checked[1] ?? {}, undefined, member.memberId);
      if (name === "duplicateRoutine") return workspace.panels.routines.duplicate(checked[0], checked[1], undefined, member.memberId);
      if (name === "workflowRun") return workspace.workflows.runManual(checked[0], { ...checked[1], triggeredBy: member.name }, member.memberId);
      if (name === "workflowRetryRun") return workspace.workflows.retryRun(checked[0], checked[1] ?? null, {}, member.memberId);
      if (name === "workflowGithubReplayLast") return workspace.workflows.replayLastGithubEvent(checked[0], checked[1] ?? null, member.memberId);
      if (name === "workflowCreate") return workspace.workflows.create(checked[0], { by: "member" });
      if (name === "workflowUpdate") return workspace.workflows.update(checked[0], checked[1], { by: "member" });
    }
    if (Object.hasOwn(FOR_A_PERSON, name)) return handlers[name](...Array.from({ length: FOR_A_PERSON[name] }, (_, at) => checked[at]), member ? member.memberId : "owner");
    const result = await handlers[name](...callArgs);
    if (member) {
      if (name === "createGroupChat" && typeof result === "string") {
        const chat = workspace.state.chats.find((item) => item.id === result);
        if (chat) chat.createdBy = member.memberId;
      }
      // Their answer's line in the chat is found by its request. An answer that left no line
      // (an approval outside a run, a routine with no output) marks nothing.
      if (name === "respond") {
        const chat = workspace.state.chats.find((item) => item.id === answeredIn);
        const receipt = chat?.messages.find((item) => item.answer?.requestId === args[0]);
        if (receipt) receipt.author = member;
      }
      workspace.save();
    }
    return result;
  };
}
