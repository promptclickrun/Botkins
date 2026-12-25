// The desktop calls a paired phone may make. A call that opens a window, a file dialog or the
// clipboard on the computer is left out, and so is anything added to the desktop later until it is
// listed here.
//
// Where the app on the computer opens a dialog, a phone has a call that opens nothing: a file goes
// out and comes in as text ("exportTemplateText", "importTemplateText", "exportUsageText",
// "exportWikiFile", "exportChatText"), and a folder is chosen from "listFolders", which names the folders inside the
// person's home folder and nothing else (no files, no contents). The desktop app decides what each
// may read; this file checks the shape of what a phone sends.
//
// What a bot made or was given is read through "artifacts.list", "artifacts.read",
// "artifacts.thumbnail" and "artifacts.resolve". The app keeps the index and reads only what is in
// it, checked again at each read: none of these is a way to read any file on the computer.
//
// What is listed still acts on the computer, as the person's own app would: it changes bots,
// projects, skills, the wiki and tool (MCP) servers, and a tool server may name a program to run.
// Pairing is a full-trust step, and the desktop app checks the arguments of each call. In
// particular a message may mention a file (`mentions`), and the desktop app itself checks that a
// mentioned file is inside the chat's own folders (the bot's workspace and the project folder).
// This file checks the shape of a mention, that its path never climbs with "..", that a wiki page is
// named from the wiki's own top, and what a message may attach (see remoteArgs).
import { CHANNEL_WORK_METHODS } from "./channel-methods.mjs";
import { GUEST_METHODS, guestArgs } from "./guests.mjs";
import { basename } from "node:path";
import { parseWebUrl } from "./domain-match.mjs";
import { normalizeRecordTypes } from "./proactive-rules.mjs";
import { safeName } from "./uploads.mjs";
import { botVoiceField } from "./voice.mjs";
import { templateBundle } from "./template-bundle.mjs";
import { cleanAvatar } from "./team.mjs";
import { recipeDraftArgs } from "./recipe-drafts.mjs";
import { isFaceId } from "./face-market.mjs";
import { validateA2uiActionPayload, validateA2uiFunctionRpcPayload, validateA2uiPatchDataPayload } from "./a2ui.mjs";
// A chat's workspace files ("workspace-files-v1"): the three owner calls and their shapes (workspace-paths.mjs).
import { WORKSPACE_FILE_METHODS, workspaceFileArgs } from "./workspace-paths.mjs";

/**
 * The plugin calls ("plugins-v1"), by their wire names. A rename is a change here and in pluginArgs.
 * "plugins.refresh" ("market-refresh-v1") reads every marketplace again now, for a person who asked.
 */
export const PLUGIN_METHODS = [
  "plugins.marketplaces", "plugins.addMarketplace", "plugins.removeMarketplace", "plugins.browse", "plugins.preview",
  "plugins.install", "plugins.addFolder", "plugins.configure", "plugins.setBots", "plugins.setEnabled", "plugins.update", "plugins.uninstall",
  "plugins.refresh",
];

/** Pi packages already installed on the computer: list, switch and remove ("pi-packages-v1"; removing is "pi-packages-remove-v1"). None can be installed. */
export const PI_PACKAGE_METHODS = ["piPackages.list", "piPackages.setEnabled", "piPackages.remove"];
/**
 * The direct apps catalog ("mcp-catalog-v1", the desktop app's desktop/mcp-catalog.mjs): the list, and
 * adding an entry as a tool server with its keys. A stdio entry needs `confirm`, its exact command line.
 */
export const MCP_CATALOG_METHODS = ["mcpCatalog.list", "mcpCatalog.add"];
/** App accounts ("app-accounts-v1"): a person's own account of a catalog app, and Himalaya Mail (desktop/mcp-catalog.mjs). */
export const APP_ACCOUNT_METHODS = ["mcpCatalog.addMail", "mcpCatalog.removeAccount"];
export const APP_ACCOUNTS_CAPABILITY = "app-accounts-v1";
/**
 * What a member does to their own app accounts. An app without "app-accounts-v1" ignores who called
 * and would change a shared account, so the link refuses these to a member until the app names it.
 */
export const MEMBER_ACCOUNT_CALLS = new Set([
  "mcpCatalog.add", ...APP_ACCOUNT_METHODS,
  "signInMcpServer", "cancelMcpSignIn", "signOutMcpServer", "link.startMcpSignIn", "link.finishMcpSignIn",
]);
/**
 * A member's `mcpCatalog.add` as the link passes it to the app: a name no device sends and an older
 * app does not know, so a link that took a stale list of capabilities still never has a member's
 * add applied to the shared account. The app takes this name from a member only, and the plain one from the owner only.
 */
export const MEMBER_CATALOG_ADD = "mcpCatalog.addForMember";
/** Calls only the link makes to the app, on a person's behalf. None is in REMOTE_METHODS. */
export const WORKSPACE_CALLS = new Set([MEMBER_CATALOG_ADD]);
/**
 * Marketplace format version 2 ("marketplace-v2-v1", desktop/catalog-v2.mjs): the catalog's skills,
 * packs and version 3 templates, each review, and its install. Installs are the owner's (team.mjs).
 */
export const MARKET_V2_METHODS = [
  "market.catalog", "market.skillImage", "market.skillPreview", "market.skillInstall",
  "market.packPreview", "market.packInstall", "market.templatePreview", "market.templateInstall",
];
/** Standalone hooks ("hooks-v1", desktop/hooks.mjs): a person's own lifecycle hooks, with no plugin. */
export const HOOK_METHODS = ["hooks.list", "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.remove", "hooks.test", "hooks.runs"];
/** Standalone hooks from a Marketplace ("hooks-market-v1"): listed, reviewed and installed like a skill. */
export const HOOK_MARKET_METHODS = ["market.hookPreview", "market.hookInstall"];
export const PERSONALITY_METHODS = ["personalities", "setPersonality", "market.personalityList", "market.personalityPreview"];
/** Signed Marketplace A2UI recipes ("a2ui-recipes-market-v1", desktop/recipe-market-host.mjs). */
export const RECIPE_MARKET_METHODS = [
  "market.recipeList",
  "market.recipePreview",
  "market.recipeInstall",
  "market.recipeUninstall",
];
/** Private Card Studio reviews, restricted to the owner's phone or computer. */
export const RECIPE_DRAFT_METHODS = ["market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport"];
/** Agent templates in a marketplace ("agent-templates-v1", docs/agent-templates.md): reads only. */
export const AGENT_METHODS = ["agents.browse", "agents.template"];

/**
 * Marketplace › Apps on the computer: the apps of the person's Composio account, through the
 * computer's own Composio tool and its sign-in (desktop/composio.mjs). A phone signs in to Composio
 * itself; these are for a window that uses this computer from another one.
 *
 * "composio.cardOpen", "composio.cardCheck" and "composio.cardDismiss" ("connect-dismiss-v1") are a chat's Connect card (desktop/connects.mjs): they
 * name a chat and a card, never an app's page or account.
 */
export const COMPOSIO_METHODS = ["composio.catalog", "composio.connected", "composio.accounts", "composio.connect", "composio.removeAccount", "composio.cardOpen", "composio.cardCheck", "composio.cardDismiss"];

/**
 * The view of an MCP App in a chat ("mcp-apps-v1", desktop/mcp-apps.mjs): what it shows, and the calls
 * it makes to the server its card came from. Each names a chat and a card first.
 */
export const MCP_APP_METHODS = ["mcpApps.view", "mcpApps.callTool", "mcpApps.readResource"];
/** Claude artifacts ("claude-artifacts-v1", desktop/claude-artifacts.mjs): availability, model, and per-bot standing approvals. */
/** A project's jobs ("project-jobs-v1"; desktop/jobs.mjs), the owner's alone (team.mjs). `jobArgs` cuts each to its shape. */
/** A project's Coordinator, Brief and threads ("project-coordinator-v1"; desktop/coordinator.mjs), the owner's alone (team.mjs). `coordinatorArgs` cuts each to its shape. */
export const COORDINATOR_METHODS = ["setProjectCoordinator", "projectBrief", "setProjectBrief", "projectThreadStatus", "startProjectThread"];
/** Decision-model routing ("decision-routing-v1"; desktop/decisions.mjs), the owner's alone (team.mjs): the decision models to pick from, and Test routing. */
export const DECISION_METHODS = ["decisionModels", "testProjectRouting"];
/** Botkins Router ("model-router-v1"; desktop/router.mjs), the owner's alone (team.mjs): its settings and pool, and changing them. `routerArgs` cuts each to its shape. */
export const ROUTER_METHODS = ["routerStatus", "setRouter"];
/** Task pipelines ("task-pipelines-v1"; desktop/pipelines.mjs). Reading, moving a task's stage and deciding a gate are a person's on a task they may act on (team.mjs); the rest the owner's. `pipelineArgs` cuts each to its shape. */
export const PIPELINE_METHODS = ["taskPipelines", "saveTaskPipeline", "deleteTaskPipeline", "setProjectPipeline", "setProjectShipBypassRules", "setTaskPipeline", "moveTaskStage", "taskStageGate"];
/**
 * A project's notebook ("project-notebook-v1"; desktop/notes.mjs), the owner's alone (team.mjs): its working notes in
 * one view, and the owner's own note and resolve. `notebookArgs` cuts each to its shape; the computer checks each again.
 */
export const PROJECT_NOTEBOOK = "project-notebook-v1";
/**
 * The shared work of a channel ("channel-work-v1"; desktop/channel-work.mjs). The first argument is always the channel:
 * a project's id, or a topic channel's chat id (for `repositories`, which has no channel yet, any id of that computer). A change that started from something else than what is there now
 * answers `{ conflict: { current } }` and writes nothing.
 */
export const CHANNEL_WORK = "channel-work-v1";
export { CHANNEL_WORK_METHODS };
export const NOTEBOOK_METHODS = ["projectNotebook", "saveProjectNote", "resolveProjectNote"];
export const JOB_METHODS = new Set(["projectJobSetup", "approveJobSetup", "startProjectJob", "projectJobStatus", "bringInJob", "catchUpJob", "removeJobWorktree", "startJobTurn"]);
export const CLAUDE_ARTIFACT_METHODS = ["claudeArtifacts.status", "claudeArtifacts.setModel", "claudeArtifacts.setBotApproval", "claudeArtifacts.revokeBotApproval"];
/**
 * Image generation ("image-gen-v1", desktop/desktop/images): its settings, a provider's key (in, never
 * out), "Make a test image", and "Try again" on a chat's image item. `imageArgs` cuts each to its shape.
 */
export const IMAGE_METHODS = ["images.settings", "images.set", "images.setKey", "images.test", "images.retry"];
export const AVATAR_METHODS = ["avatars.generate", "avatars.result", "avatars.cancel", "avatars.save", "avatars.list", "avatars.read"];
/** Background continuity upkeep inspector calls ("upkeep-v1", desktop/upkeep.mjs). Owner-only. */
export const UPKEEP_METHODS = ["upkeepRuns", "upkeepUndo", "upkeepStop"];
/** Goal workspace, subgoal, progress log, Goal Briefing Letter and owner-only inferred goal lead calls ("goal-workspaces-v1"). */
export const GOAL_METHODS = [
  "goalCreate",
  "goalRead",
  "goalProgressAdd",
  "goalDocSave",
  "goalNoteSave",
  "goalLetterRead",
  "goalLeads",
  "goalLeadRespond",
];
/** Tiered personal continuity memory calls ("continuity-v1", desktop/memory.mjs + memory-tier.mjs). Owner-only; botMemoryErase is OWNER_DEVICE_ONLY. */
export const CONTINUITY_MEMORY_METHODS = [
  "botMemoryHistory",
  "botMemorySearch",
  "botMemoryExplain",
  "botMemoryForget",
  "botMemoryUndoForget",
  "botMemoryErase",
  "setBotContinuityShare",
];
/** Memory import with owner review ("memory-import-v1", desktop/memory-import.mjs). Owner-only (never gadgets). */
export const MEMORY_IMPORT_METHODS = [
  "botMemoryImportConnectors",
  "botMemoryImportUploadChunk",
  "botMemoryImportParse",
  "botMemoryImportStatus",
  "botMemoryImportConfirm",
  "botMemoryImportCancel",
];

/** Owner relationships graph calls ("people-graph-v1", desktop/people-graph.mjs). Owner-only; peopleErase is OWNER_DEVICE_ONLY. */
export const PEOPLE_GRAPH_METHODS = [
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
];
/** Live iOS Simulator and Android Emulator host/node calls ("simulators-v1", desktop/simulators.mjs). Owner-only. */
export const SIMULATOR_METHODS = [
  "simulators.status",
  "simulators.install",
  "simulators.hosts",
  "simulators.list",
  "simulators.boot",
  "simulators.shutdown",
  "simulators.frame",
  "simulators.input",
  "simulators.open",
];
/** The app's space calls ("spaces-v1"), by their wire names. A rename is a change here and in spaceArgs. */
export const SPACE_METHODS = [
  "spaces.read", "spaces.create", "spaces.rename", "spaces.remove", "spaces.setProject", "spaces.setPanelProject",
  "spaces.newPanel", "spaces.ask", "spaces.movePanel", "spaces.patchState", "spaces.note", "spaces.removeNote",
  "spaces.dbQuery", "spaces.dbExec", "spaces.versions", "spaces.rollback", "spaces.exportSnapshot",
];
/** Event-based Workflows in Routines ("workflows-v1", desktop/workflows.mjs). */
export const WORKFLOW_METHODS = [
  "workflowsList", "workflowCreate", "workflowUpdate", "workflowDelete", "workflowPause", "workflowResume",
  "workflowCredentialChoices",
  "workflowRun", "workflowRetryRun", "workflowRespondApproval", "workflowCancelRun",
  "workflowRotateWebhookSecret", "workflowSetWebhookSecret", "workflowExportText", "workflowImportText",
  "workflowGithubStatus", "workflowGithubSignInStart", "workflowGithubSignInCancel",
  "workflowGithubCatalog", "workflowGithubDeliveries", "workflowGithubReplayLast",
  "githubAgentStatus", "githubAgentInstallUrl", "githubAgentRefresh", "githubAgentSetRepo", "githubAgentSetSettings", "githubAgentUnbind",
];
/** External messaging Channel Hooks ("channels-v1", desktop/channels/index.mjs). Strictly owner-only. */
export const CHANNEL_METHODS = [
  "channelsList", "channelRemoteBots", "channelAdd", "channelUpdate", "channelRemove", "channelBind",
  "channelSetPolicy", "channelPause", "channelResume",
  "channelPairList", "channelPairApprove", "channelPairDeny",
  "channelTest", "channelLogs", "channelNotifyDestinations",
];
/** Personal contact and addresses ("wallet-profile-v1"), independent of Stripe Link. */
export const WALLET_PROFILE_METHODS = ["walletProfile", "walletSaveProfile"];
/** Native shop checkout permissions and orders ("shop-wallet-v1", desktop/src/shared/shopWallet.ts). Owner devices only. */
export const SHOP_WALLET_METHODS = ["shopWalletStatus", "shopWalletAction"];
const SHOP_WALLET_ACTIONS = ["connect", "disconnect", "refresh", "grant", "revoke", "verify"];
const SHOP_PERIODS = ["week", "month", "total"];
/** Link Agent Wallet & payments ("payments-v1", desktop/link-wallet.mjs). Strictly owner-only; tokens never leave the host. */
export const PAYMENT_METHODS = [
  "linkWalletStatus",
  "linkWalletConnectStart",
  "linkWalletConnectPoll",
  "linkWalletConnectCancel",
  "linkWalletDisconnect",
  "linkWalletList",
  "linkWalletCancel",
  "linkWalletAudit",
];
/**
 * The computer's node host role, its exec policy and its conversion ("node-remote-v1", the desktop's
 * desktop/node-host.mjs and node-convert.mjs). The owner's alone (team.mjs): a member, a gadget and a
 * browser extension are refused. `nodeArgs` cuts each to its shape.
 */
export const NODE_METHODS = [
  "nodeStatus", "nodeSetup", "nodeRename", "nodePause", "nodeSetWholeComputer", "nodeSetExecMode",
  "nodeAddAllowlistRule", "nodeRemoveAllowlistRule", "nodeAuditLog", "nodeShareProject", "nodeRevokeGrant", "nodeDisconnect",
  "nodeConvertInspect", "nodeConvertPlan", "nodeConvertRun", "nodeConvertStatus", "nodeConvertUndo",
];
/**
 * Unified Permissions screen & connector scopes ("permissions-v1"): per-routine and per-Space
 * connector overrides, plus the grouped overview counts. Owner-device-only (team.mjs).
 */
export const PERMISSIONS_METHODS = [
  "permissionsOverview",
  "routineToolScopes",
  "setRoutineToolScope",
  "spaceToolScopes",
  "setSpaceToolScope",
];
/**
 * External agents ("external-agents-v1"): strictly owner-device-only management for
 * `workspace.inbox.principals` (directory, invitations, templates/roles, per-bot & resource
 * overrides, credentials and audit log). Never available to members, gadgets or browser extensions.
 */
export const EXTERNAL_AGENT_METHODS = [
  "externalAgentsOverview",
  "externalAgentDetail",
  "externalAgentCreateInvitation",
  "externalAgentRevokeInvitation",
  "externalAgentSetRole",
  "externalAgentSetOverrides",
  "externalAgentSetSetup",
  "externalAgentRevoke",
  "externalAgentSaveRole",
  "externalAgentDeleteRole",
  "externalAgentIssueCredential",
  "externalAgentRotateCredential",
  "externalAgentRevokeCredential",
  "externalAgentAudit",
];
/**
 * Calls an owner's own paired device (a phone, or this app used from another computer) makes on the
 * computer's behalf, that a team member never may: the node host, permissions scopes, and the tool servers' vault reset.
 * Each is "owner" in team.mjs, and test/owner-parity.test.mjs checks a member is refused every one.
 */
export const OWNER_REMOTE_METHODS = [...NODE_METHODS, ...PERMISSIONS_METHODS, "resetVault", "hostResources"];
/** How a new panel may start, and the limits of what people write into a space. */
export const PANEL_STARTS = ["checklist", "tracker", "chart", "table", "notes", "app"];
export const SPACE_SIZES = { name: 40, prompt: 4000, note: 2000, label: 80, state: 64 * 1024, stateKeys: 200 };

export const REMOTE_METHODS = new Set([
  // Preferences, and a person's own picture ("people-avatars-v1"): the link sets the caller's, never another person's.
  "setPreferences", "appInfo", "setMyAvatar",
  // The computer's own updates ("app-update-v1"). Where a release comes from is fixed on the computer:
  // no call takes a version, an address or a channel (appUpdateArgs).
  "appUpdateStatus", "checkAppUpdate", "installAppUpdate", "setAppUpdateAuto", "setAppUpdatePreview", "goBackAppUpdate", "dismissAppUpdateCopy",
  // Usage and diagnostics ("telemetry-v1"): the switch, and this computer's Object and Device IDs. The owner's only.
  "telemetryStatus", "setTelemetry",
  // Bots
  "addBot", "updateBot", "setBotProactive", "proactiveAct", "proactiveTraces", "proactiveTrace", "setBotFlags", "makePrimary", "reorderBots", "deleteBot", "duplicateBot",
  "importableAgents", "importAgents", "setBotAccess", "setBotIntegrations", "botTools", "setBotToolPolicy", "hostToolPolicy", "setHostToolPolicy", "botMemory", "setBotMemory", ...CONTINUITY_MEMORY_METHODS, ...MEMORY_IMPORT_METHODS, ...PEOPLE_GRAPH_METHODS, "botProfile", "setBotProfile", "botVoiceContext", "rebuildBotVoiceContext", "botLearning", "setBotLearning", ...UPKEEP_METHODS,
  // Goals > Following up ("continuous-improvement-v1"): the owner's private rows. Versioned, self-describing commands.
  "improvementRead", "improvementMutate",
  // The computer's learning consent, update visibility and per-agent opt-outs ("learning-policy-v1"). The owner's only.
  "learningPolicy", "setLearningPolicy",
  "addSection", "renameSection", "deleteSection", "orderSections",
  "saveTemplate", "renameTemplate", "deleteTemplate", "exportTemplateText", "importTemplateText",
  // Chats
  "mainChat", "changeMainFork", "setProactiveChatMode", "createChat", "createGroupChat", "createTopicChannel", "updateTopicChannel", "setChatFlags", "markChatsRead", "renameChat", "regenerateChatTitle", "exportChatText", "deleteChat", "forkChat", "reactToMessage", "chat.cardAction", "chat.a2uiAction", "chat.a2uiFunction", "chat.a2uiPatchData", "warmChat",
  "setChatProject", "startProjectChat", "projectChat", "recordVoiceLine",
  "send", "stop", "stopHelper", "changeChatGoal", "childWorkDetail", "messageWorker", "unqueue", "sendNow", "retry", "compact", "sideQuestion", "respond", "clearApprovals",
  "mentionables", "catalog", "linkPreview",
  // Models and providers
  "models", "setModel", "modelHolds", "clearModelHold", "previewOrchestration", "providers", "harnesses", "setProviderEnabled", "providerConfigure", "auth", "signIn", "cancelSignIn", "signOut",
  "providerServices", "connectProviderService", "finishProviderService", "cancelProviderService", "disconnectProviderService",
  // Signing in and installing from a phone ("provider-signin-v1"): the computer runs the provider's
  // own sign-in or install command; the phone only names the provider.
  "providerSignInStart", "providerSignInRead", "providerSignInInput", "providerSignInCancel", "providerUseToken", "installProvider", "updateProviderCli",
  "providerCliSetup",
  // Routines and tasks
  "createRoutine", "updateRoutine", "setRoutineEnabled", "deleteRoutine", "runRoutine", "duplicateRoutine", "routineRuns", "routineRunDetail",
  "previewCadence", "changeSchedule",
  ...WORKFLOW_METHODS,
  // Channel Hooks ("channels-v1"): strictly owner-only.
  ...CHANNEL_METHODS,
  ...WALLET_PROFILE_METHODS,
  ...SHOP_WALLET_METHODS,
  // Link Agent Wallet & payments ("payments-v1"): strictly owner-only.
  ...PAYMENT_METHODS,
  "saveTask", "moveTask", "startTask", "deleteTask", "reviewTask", "interjectTask", "taskNotes",
  // Today
  "refreshPanel", "changePanel", "routine", "boardAct", "feedBrief", "setFeedBrief", ...GOAL_METHODS,
  "inboxTodos",
  // Spaces ("spaces-v1", docs/spaces.md): pages of panels, private or shared. Each is cut to its shape (spaceArgs).
  ...SPACE_METHODS,
  // Skills and MCP servers
  "skills", "readSkill", "saveSkill", "removeSkill", "setSkillEnabled", "removeSkillFolder",
  "saveMcpServer", "setMcpServerEnabled", "setBackgroundSync", "setSourceRecordTypes", "removeMcpServer", "testMcpServer", "signInMcpServer",
  "cancelMcpSignIn", "signOutMcpServer", "importMcpServers",
  "credentials", "removeCredential",
  // Projects
  "editProjectFolder", "setChatFolder", "chatProjectFolder", "cloneProjectRepository",
  "createProject", "updateProject", "renameProject", "removeProject", "projectChanges", "projectDiff", "projectCommit",
  "addTodo", "updateTodo", "deleteTodo", "moveTodo",
  // What a project keeps of the artifacts ("project-artifacts-v1"): a list of ids on the project.
  "addProjectArtifact", "removeProjectArtifact", "projectArtifacts",
  // A project's notebook ("project-notebook-v1"): its working notes, and the owner's own.
  ...NOTEBOOK_METHODS,
  // A channel's shared work ("channel-work-v1"): its bots and Lead, goals, Brief, history and repository.
  ...CHANNEL_WORK_METHODS,
  // A channel's guest links ("channel-guests-v1"; guests.mjs).
  ...GUEST_METHODS,
  // Jobs from a project's page ("project-jobs-v1"): a prompt per bot, each in a chat and a git worktree of its own.
  ...JOB_METHODS,
  // A project's Coordinator, Brief and threads ("project-coordinator-v1").
  ...COORDINATOR_METHODS,
  // Decision-model routing ("decision-routing-v1").
  ...DECISION_METHODS,
  // Botkins Router ("model-router-v1").
  ...ROUTER_METHODS,
  // Task pipelines ("task-pipelines-v1").
  ...PIPELINE_METHODS,
  // Wiki
  "wikiTree", "wikiPage", "saveWikiPage", "createWikiPage", "createWikiPageFor", "createWikiFolder", "moveWiki",
  "deleteWiki", "searchWiki", "wikiHistory", "wikiVersion", "restoreWikiVersion", "wikiExportPlan", "exportWikiFile",
  // Usage and storage. "testNotification" shows a notification on the computer, which is what its button is for.
  "usage", "usageTurns", "chatUsage", "chatCache", "usagePrices", "exportUsageText", "exportUsageFile", "cacheInfo", "clearCache", "clearNativeBrowserProfile", "workspaceStats", "workspacePrune", "providerUsage", "consumeProviderResetCredit", "testNotification",
  // The computer's folders, by name only, and the two calls that take one a person chose there
  "listFolders", "addProjectFolder", "addSkillFolderAt",
  // What a bot made or was given ("artifacts-v1"): the app keeps an index, and these read only what is in it
  "artifacts.list", "artifacts.read", "artifacts.thumbnail", "artifacts.resolve",
  "artifacts.saveMarkdown",
  // A chat's workspace files, read-only ("workspace-files-v1"): from the chat's working folder up to the top of the disk
  ...WORKSPACE_FILE_METHODS,
  // The side pane a bot opened beside a chat: what the person does with it (the desktop app's docs/SIDE_PANE.md)
  "sidePane",
  // Plugins ("plugins-v1", docs/plugins.md): catalogs, installing, settings, bots, on and off
  ...PLUGIN_METHODS,
  // Agent templates ("agent-templates-v1") and the computer's Composio apps
  ...AGENT_METHODS,
  "skills.upload", "skills.saveScript", "skills.readScript",
  // Marketplace format version 2 ("marketplace-v2-v1"): catalog skills, packs and version 3 templates
  ...MARKET_V2_METHODS,
  ...PERSONALITY_METHODS,
  // Standalone hooks ("hooks-v1") and the ones a Marketplace lists ("hooks-market-v1")
  ...HOOK_METHODS,
  ...HOOK_MARKET_METHODS,
  // Signed Marketplace A2UI recipes ("a2ui-recipes-market-v1")
  ...RECIPE_MARKET_METHODS,
  ...RECIPE_DRAFT_METHODS,
  "chat.confirmRecipeWorkflow",
  "chat.saveWidget",
  ...MCP_CATALOG_METHODS,
  ...APP_ACCOUNT_METHODS,
  ...PI_PACKAGE_METHODS,
  ...COMPOSIO_METHODS,
  // The views of MCP Apps in chats ("mcp-apps-v1")
  ...MCP_APP_METHODS,
  // Claude artifacts ("claude-artifacts-v1")
  ...CLAUDE_ARTIFACT_METHODS,
  // Image generation ("image-gen-v1")
  ...IMAGE_METHODS,
  ...AVATAR_METHODS,
  // Live iOS Simulator & Android Emulator viewer/control ("simulators-v1", owner-only)
  ...SIMULATOR_METHODS,
  // External agents ("external-agents-v1", strictly owner-device-only)
  ...EXTERNAL_AGENT_METHODS,
  // The node host and the tool servers' vault reset ("node-remote-v1"): the owner's own devices only.
  ...OWNER_REMOTE_METHODS,
]);

const MAX_ATTACHMENTS = 10;
const MAX_MENTIONS = 12;
/** The most text a file from a phone may hold, in characters (a bot template). */
export const MAX_FILE_TEXT = 2 * 1024 * 1024;
const MAX_WIKI_PATHS = 2000;
const MAX_DAYS = 3660;
const WIKI_FORMATS = ["zip", "html", "pdf"];
const WIKI_SCOPES = ["all", "project", "page"];
/** The box a device draws an HTML page in ("page-preview-v1", desktop/src/shared/pagePreview.ts), cut to its shape. */
function pageScreenArg(value) {
  const top = value?.top ?? 0;
  if (typeof value?.label !== "string" || value.label.length > 40 || !whole(value.width, 200, 4000) || !whole(value.height, 200, 4000) || !whole(top, 0, 400)) refuse("That screen isn't one a page can be shown on.");
  return { label: value.label, width: value.width, height: value.height, top };
}
/** An artifact is read in pieces of at most this many bytes. */
export const MAX_ARTIFACT_CHUNK = 512 * 1024;
export const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;
/** How many paths of one message the app is asked about at once. */
export const MAX_RESOLVE_PATHS = 20;
/** How many chat ids one `markChatsRead` call may carry. */
export const MAX_MARK_CHATS_READ = 2000;
const MAX_THUMBNAIL = 512;
const ARTIFACT_KINDS = ["files", "media"];
// A path as it stands in a message, or an artifact's id: text of a sensible length that never climbs.
const artifactRef = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") && !climbs(value);
const whole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

const clean = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0");
const only = (object, keys) => Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));

/** The same closed shape on Link, the host and local IPC. No person, host,
 * task options or task ID comes from the caller. A draft ID survives retries. */
export function inboxTodoRequest(input) {
  const invalid = () => { throw new Error("Invalid to-do. Check the title and access choices."); };
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  if (input.op === "list" && only(input, ["op"])) return input;
  const fields = ["op", "id", "revision"];
  if (!clean(input.id) || !/^[a-zA-Z0-9_-]{16,80}$/.test(input.id) || !whole(input.revision, 0, Number.MAX_SAFE_INTEGER - 1)) invalid();
  if (input.op === "complete" && input.revision > 0 && only(input, [...fields, "done"]) && typeof input.done === "boolean") return input;
  const { title, sharedWith, remindAt, assignTo } = input;
  if (assignTo !== undefined) fields.push("assignTo");
  if (input.op !== "save" || !only(input, [...fields, "title", "sharedWith", "remindAt"]) ||
      !clean(title) || !title.trim() || title.length > 120 || /[\x00-\x1f\x7f]/.test(title) ||
      !Array.isArray(sharedWith) || sharedWith.length > 64 || !sharedWith.every(clean) || new Set(sharedWith).size !== sharedWith.length ||
      (remindAt !== null && !whole(remindAt, 1, 8640000000000000)) ||
      (assignTo !== undefined && (!clean(assignTo) || sharedWith.length))) invalid();
  return input;
}
// No step of a path may climb out of where it starts.
const climbs = (path) => path.split(/[\\/]/).includes("..");
// A wiki page is named from the wiki's own top: never from the disk's, and never upward.
const inWiki = (path) => !climbs(path) && !/^([\\/]|[A-Za-z]:)/.test(path);

/** The mentions of a message that have exactly the shape the composer sends; anything else is dropped. */
function cleanMentions(mentions) {
  const kept = [];
  for (const item of Array.isArray(mentions) ? mentions : []) {
    if (kept.length >= MAX_MENTIONS) break;
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    if ((item.kind === "project" || item.kind === "board" || item.kind === "task") && only(item, ["kind", "id"]) && clean(item.id)) kept.push({ kind: item.kind, id: item.id });
    else if ((item.kind === "file" || item.kind === "wiki") && only(item, ["kind", "path"]) && clean(item.path) && (item.kind === "wiki" ? inWiki(item.path) : !climbs(item.path))) kept.push({ kind: item.kind, path: item.path });
  }
  return kept;
}

// An outside agent's mark on a message: who sent it, when it was not a person
// and not a bot of this workspace. An agent that lives outside Botkins (Muse, say) can reach a bot
// through the owner's own devices, and without a mark its words would look like the owner's. The
// whole marker is { kind: "agent", agentId, name, role?, about?, source?, emoji?, hostName?,
// via: "external" }: no botId, chatId or hostId, and nothing else, so nothing in it may be read as
// a bot of this workspace or as a person. `via` is written here, never taken from the caller, so a
// message from outside can never claim it came by teamwork or a task. A bot's own mark
// (kind "bot") is Botkins' to make, inside the app: a device that sends one gets nothing.
const AGENT_ID = /^agent_[a-f0-9]{32}$/;
/**
 * A host that keeps an outside agent's mark on a message says so with this name. A sender with an
 * identity set never sends to a host without it: an older host would drop the mark and the
 * message would land as the owner's (desktop/terminal/control.mjs chat.send fails closed).
 */
export const AGENT_SENDER_CAPABILITY = "agent-sender-v1";
const AGENT_LIMITS = { name: 60, role: 80, about: 240, source: 40, emoji: 16, hostName: 60 };
// Control characters, marks that turn text around and characters that take no room: the wide list
// of desktop/shown-text.mjs, written out again because the link is shared with the phone and reads
// nothing of the app. Brackets are refused too: they are how a message says who sent it, so a name
// that held them could be made to look like somebody else's mark. So are < and >, which would let a
// name close a quoted conversation (canvas.mjs <earlier-conversation>) and speak outside it.
const AGENT_UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u180e\u3164\uffa0\ufe00-\ufe0f\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}[\]<>]/u;

/**
 * An outside agent's marker, checked whole, or undefined when it is not one. Nothing is fixed up
 * quietly beyond trimming a field's ends and writing `via`: a field that is too long, holds a
 * second line, a bracket or a character that takes no room, a key the marker does not hold, or an
 * id that is already a bot's or a person's here (`state.bots`, `state.team`, "owner") turns the
 * whole marker away. An optional field with nothing in it is simply left out. Use checkedAgentFrom
 * when sending: dropping an agent's mark would turn its words into the owner's.
 */
export function agentFrom(raw, state) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (raw.kind !== "agent" || typeof raw.agentId !== "string" || !AGENT_ID.test(raw.agentId)) return undefined;
  if (!Object.keys(raw).every((key) => ["kind", "agentId", "via", ...Object.keys(AGENT_LIMITS)].includes(key))) return undefined;
  const taken = new Set(["owner", ...(state?.bots ?? []).map((bot) => bot?.id), ...(state?.team?.members ?? []).map((member) => member?.id), ...(state?.team?.people ?? []).map((person) => person?.id)]);
  if (taken.has(raw.agentId)) return undefined;
  const marker = { kind: "agent", agentId: raw.agentId };
  for (const [field, limit] of Object.entries(AGENT_LIMITS)) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return undefined;
    const text = value.trim();
    if (!text) continue;
    if (text.length > limit || AGENT_UNSHOWN.test(text)) return undefined;
    marker[field] = text;
  }
  if (!marker.name) return undefined;
  return { ...marker, via: "external" };
}

/** Other `from` values are private to Botkins. An agent mark, however, must survive or stop the send. */
export function checkedAgentFrom(raw, state) {
  if (raw?.kind !== "agent") return undefined;
  const from = agentFrom(raw, state);
  if (!from) throw new Error("The agent identity is invalid or its id is already in use. Nothing was sent.");
  return from;
}

/** Both the Link and the receiving app check the caller. Author, script and routing grants are the app's alone. */
export function deviceSendOptions(options, state, { principal, deviceKind, gadget, browser }) {
  const { from, agentOrigin: _origin, author: _author, allowScript: _script, routerPolicy: _policy, dispatchModel: _model, hookChain: _hookChain, handoffFrom: _handoff, ...rest } = options;
  if (from?.kind !== "agent") return rest;
  if (principal?.kind !== "owner" || gadget || browser || ![undefined, "phone", "desktop"].includes(deviceKind))
    throw new Error("Only the owner's phone or computer can send a message from an outside agent.");
  return { ...rest, from: checkedAgentFrom(from, state) };
}

/** Project launches have no wire sender. Only the host can supply a sender or a pipeline's turn and topic. */
export function projectPromptOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return {};
  const { from, agentOrigin: _origin, author: _author, turn: _turn, topic: _topic, handoffFrom: _handoff, ...prompt } = options;
  if (from?.kind === "agent") throw new Error("A project prompt cannot take an agent identity from its caller.");
  return prompt;
}

// A folder on the computer: its whole path from the top of the disk, with no step that climbs.
const folderPath = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") && !climbs(value) && /^([\\/]|[A-Za-z]:[\\/])/.test(value);
const refuse = (sentence) => {
  throw new Error(sentence);
};

// A usage report's harness filter: a harness id, as usage.mjs harnessOf names it. An older computer
// keeps only the days and answers a report with no `harnesses`, so a phone shows no harness picker.
const HARNESS_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The harness of a usage call's options, or undefined for every harness. Anything but options is dropped, as before. */
function usageHarness(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return undefined;
  if (options.harness === undefined) return undefined;
  if (typeof options.harness !== "string" || !HARNESS_ID.test(options.harness)) refuse("Choose a harness.");
  return options.harness;
}
/** A custom range of a usage call ("usage-range-v1"): { from, to } in ms; the computer checks the span. */
function usageRange(options) {
  const range = options?.range;
  if (range === undefined || range === null) return undefined;
  if (typeof range !== "object" || Array.isArray(range) || !only(range, ["from", "to"]) || !Number.isFinite(range.from) || !Number.isFinite(range.to)) refuse("Choose a start and an end.");
  return { from: range.from, to: range.to };
}
/** A usage call's options: only a harness and a range. */
function usageOptions(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return undefined;
  if (Object.keys(options).some((key) => key !== "harness" && key !== "range") || !Object.keys(options).length) refuse("Choose a harness.");
  const harness = usageHarness(options);
  const range = usageRange(options);
  return harness || range ? { ...(harness && { harness }), ...(range && { range }) } : undefined;
}

// The cost reports' options ("usage-cost-v2"). Any of them may be left out; an older phone sends only a harness.
const USAGE_GROUPS = ["day", "week", "month"];
const USAGE_BILLING = ["plan", "api", "credits", "local", "unknown"];
const USAGE_ID = /^[\w.:-]{1,200}$/;
/** Whether an object has no key but these (any of them may be left out). */
const within = (object, keys) => Object.keys(object).every((key) => keys.includes(key));

/** The engine caps the combined objective, including its reference links, at 4,000 characters. */
export function goalObjective({ title, description, links }) {
  return [title, description, links.length && "Links:\n" + links.join("\n")].filter(Boolean).join("\n\n");
}

export function chatGoalChange(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) refuse("Choose a goal action.");
  const { action, expected, agent } = input;
  const draft = action === "start" || action === "edit";
  if ((!draft && !["pause", "resume", "stop"].includes(action)) || !within(input, draft ? ["action", "expected", "title", "description", "links", "agent"] : ["action", "expected"])) refuse("Choose a goal action.");
  if (agent !== undefined && (action !== "start" || !clean(agent?.botId) || !within(agent, ["botId", "model"]))) refuse("Choose the project agent for this goal.");
  if ((action !== "start" || expected !== undefined) && !clean(expected)) refuse("Reopen the goal to see its latest version.");
  if (!draft) return { action, expected };
  const { title, description = "", links = [] } = input;
  if (typeof title !== "string" || !title.trim() || /[\r\n\0]/.test(title.trim())) refuse("Enter a goal title on one line.");
  if (typeof description !== "string" || description.includes("\0") || !Array.isArray(links) || links.length > 100) refuse("Use a description and up to 100 links.");
  const urls = links.map((value) => {
    const url = typeof value === "string" && value.length <= 4000 && parseWebUrl(value, { allowHttp: true });
    if (!url) refuse("Enter an http:// or https:// link without sign-in details.");
    return url.href;
  });
  const change = { action, ...(expected && { expected }), ...(agent && { agent }), title: title.trim(), description: description.trim(), links: [...new Set(urls)] };
  const objective = goalObjective(change);
  if (/^(pause|resume|clear)$/i.test(objective)) refuse("Describe the goal. Pause, resume and clear are goal commands.");
  if (objective.length > 4000) refuse("Shorten the goal to 4,000 characters, including links.");
  return change;
}
/** A usage report's options from a phone: { harness?, botId?, chatId?, billing?, group? }, each checked. */
function usageReportOptions(options) {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== "object" || Array.isArray(options) || !within(options, ["harness", "botId", "chatId", "billing", "group", "range"])) refuse("Choose what to report.");
  const out = {};
  const range = usageRange(options);
  if (range) out.range = range;
  if (options.harness !== undefined) {
    if (typeof options.harness !== "string" || !HARNESS_ID.test(options.harness)) refuse("Choose a harness.");
    out.harness = options.harness;
  }
  for (const key of ["botId", "chatId"]) {
    if (options[key] === undefined) continue;
    if (typeof options[key] !== "string" || !USAGE_ID.test(options[key])) refuse(key === "botId" ? "Choose a bot." : "Choose a chat.");
    out[key] = options[key];
  }
  if (options.billing !== undefined) {
    if (!USAGE_BILLING.includes(options.billing)) refuse("Choose plan, api, credits, local or unknown billing.");
    out.billing = options.billing;
  }
  if (options.group !== undefined) {
    if (!USAGE_GROUPS.includes(options.group)) refuse("Group by day, week or month.");
    out.group = options.group;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The arguments of a call that stands in for a file or folder dialog, or null when `method` is not one. */
function fileArgs(method, args) {
  const first = args[0];
  const object = first !== null && typeof first === "object" && !Array.isArray(first) ? first : {};
  switch (method) {
    case "importTemplateText": {
      if (typeof object.text !== "string" || !object.text.trim()) refuse("That file is empty.");
      if (object.text.length > MAX_FILE_TEXT) refuse("That file is too big to import (2 MB at most).");
      const name = typeof object.name === "string" ? safeName(object.name) : "";
      return [{ ...(name && { name }), text: object.text }];
    }
    case "exportTemplateText":
      if (clean(object.templateId)) return [{ templateId: object.templateId }];
      if (clean(object.botId)) return [{ botId: object.botId }];
      return refuse("Choose a bot or a template to export.");
    case "exportChatText": {
      // A chat's transcript ("chat-export-v1"): the computer lays the file out (chat-export.mjs) and checks the rest.
      if (!clean(first)) refuse("Choose a chat to export.");
      const options = args[1] !== null && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      if (!["md", "txt", "csv"].includes(options.format ?? "md")) refuse("Choose a format: md, txt or csv.");
      if (options.fork !== undefined && options.fork !== null && !clean(options.fork)) refuse("Choose a fork by its id or its name.");
      if (options.timeZone !== undefined && options.timeZone !== null && (typeof options.timeZone !== "string" || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(options.timeZone))) refuse("That time zone is unknown.");
      return [first, { format: options.format ?? "md", ...(typeof options.fork === "string" && { fork: options.fork }), ...(options.includeTools === true && { includeTools: true }), ...(typeof options.timeZone === "string" && { timeZone: options.timeZone }) }];
    }
    case "exportUsageText": {
      if (!Number.isInteger(first) || first < 1 || first > MAX_DAYS) refuse("Choose a range to export.");
      const options = usageOptions(args[1]);
      return options ? [first, options] : [first];
    }
    case "exportUsageFile": {
      // The Usage screen's export ("usage-export-v1"): the computer checks the rest (usage-export.mjs).
      if (!only(object, Object.keys(object).filter((key) => ["days", "harness", "botId", "range", "tab", "scope", "format", "orientation", "dark"].includes(key))) || !Object.keys(object).length) refuse("Choose what to export.");
      if (![1, 7, 30, 90].includes(object.days) || !["view", "full"].includes(object.scope) || !["csv", "png", "html"].includes(object.format) || typeof object.tab !== "string" || object.tab.length > 20) refuse("Choose what to export.");
      if (object.orientation !== undefined && !["portrait", "landscape"].includes(object.orientation)) refuse("Choose portrait or landscape.");
      const harness = object.harness === undefined || object.harness === null || object.harness === "" ? undefined : usageHarness({ harness: object.harness });
      let botId;
      if (object.botId !== undefined && object.botId !== null && object.botId !== "") {
        if (typeof object.botId !== "string" || !USAGE_ID.test(object.botId)) refuse("Choose a bot.");
        botId = object.botId;
      }
      const range = usageRange(object);
      return [{ days: object.days, tab: object.tab, scope: object.scope, format: object.format, ...(harness && { harness }), ...(botId && { botId }), ...(range && { range }), ...(object.orientation && { orientation: object.orientation }), ...(object.dark === true && { dark: true }) }];
    }
    case "exportWikiFile": {
      if (!WIKI_FORMATS.includes(object.format)) refuse("Choose a format to export.");
      const paths = Array.isArray(object.paths) ? object.paths : [];
      if (paths.length > MAX_WIKI_PATHS || !paths.every((path) => clean(path) && inWiki(path))) refuse("Those pages can't be exported.");
      // A phone never brings the document itself (`html`): the computer lays it out from the pages.
      return [{ format: object.format, paths, ...(typeof object.title === "string" && { title: object.title.slice(0, 200) }), ...(object.everything === true && { everything: true }) }];
    }
    case "wikiExportPlan": {
      const path = object.path;
      if (!WIKI_SCOPES.includes(object.scope) || (path !== undefined && !(clean(path) && inWiki(path)))) refuse("Those pages can't be exported.");
      return [{ scope: object.scope, ...(path !== undefined && { path }) }];
    }
    case "artifacts.list": {
      if (!clean(object.botId)) refuse("Choose a bot.");
      for (const name of ["chatId", "folder", "cursor"]) if (object[name] !== undefined && !clean(object[name])) refuse("That list can't be shown.");
      if (object.kind !== undefined && !ARTIFACT_KINDS.includes(object.kind)) refuse("That list can't be shown.");
      return [{ botId: object.botId, ...(object.chatId !== undefined && { chatId: object.chatId }), ...(object.kind !== undefined && { kind: object.kind }), ...(object.folder !== undefined && { folder: object.folder }), ...(object.cursor !== undefined && { cursor: object.cursor }) }];
    }
    case "artifacts.read": {
      if (!artifactRef(first)) refuse("That file can't be opened.");
      const options = args[1] !== null && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      if (options.offset !== undefined && !whole(options.offset, 0, Number.MAX_SAFE_INTEGER)) refuse("That file can't be opened.");
      if (options.length !== undefined && !whole(options.length, 1, MAX_ARTIFACT_CHUNK)) refuse("That file can't be opened.");
      // An HTML page ("page-preview-v1"): its saved versions, one of them, or the box it is drawn in.
      if (options.versions === true) return [first, { versions: true }];
      if (options.at !== undefined && !whole(options.at, 1, Number.MAX_SAFE_INTEGER)) refuse("That version isn't kept any more.");
      return [first, { ...(options.offset !== undefined && { offset: options.offset }), ...(options.length !== undefined && { length: options.length }), ...(options.at !== undefined && { at: options.at }), ...(options.screen !== undefined && { screen: pageScreenArg(options.screen) }) }];
    }
    case "artifacts.saveMarkdown": {
      const options = args[1];
      if (args.length !== 2 || !artifactRef(first) || !clean(options?.version) || typeof options.markdown !== "string" || options.markdown.includes("\0")) {
        refuse("Choose a Markdown file and its current version.");
      }
      if (options.markdown.length > MAX_MARKDOWN_BYTES || new TextEncoder().encode(options.markdown).length > MAX_MARKDOWN_BYTES) refuse("Markdown files must fit in 2 MB.");
      return [first, { version: options.version, markdown: options.markdown }];
    }
    case "artifacts.thumbnail": {
      if (!artifactRef(first)) refuse("That file can't be opened.");
      const { size, screen } = args[1] !== null && typeof args[1] === "object" ? args[1] : {};
      if (size !== undefined && !whole(size, 16, MAX_THUMBNAIL)) refuse("That picture can't be shown at that size.");
      return [first, { ...(size !== undefined && { size }), ...(screen !== undefined && { screen: pageScreenArg(screen) }) }];
    }
    case "artifacts.resolve": {
      const paths = object.paths;
      if (!clean(object.chatId) || !Array.isArray(paths) || paths.length < 1 || paths.length > MAX_RESOLVE_PATHS || !paths.every(artifactRef)) refuse("Those paths can't be looked up.");
      return [{ chatId: object.chatId, paths: [...paths] }];
    }
    case "listFolders":
      if (first === undefined || first === null) return [];
      if (!folderPath(first)) refuse("That folder can't be shown.");
      return [first];
    case "addProjectFolder":
    case "addSkillFolderAt":
      if (!folderPath(first)) refuse("Choose a folder.");
      if (method === "addSkillFolderAt" && args[1]?.bots !== undefined) return [first, { bots: pluginBots(args[1].bots) }];
      return [first];
    default:
      return null;
  }
}

// Standalone hooks (desktop/hooks.mjs checks each field again: these are the shapes).
const HOOK_FIELDS = ["name", "description", "event", "command", "conditions", "bots", "timeoutSec", "enabled"];
function hookFields(value, { partial }) {
  if (!plain(value) || !within(value, HOOK_FIELDS)) refuse("Check the hook.");
  const out = {};
  for (const key of ["name", "description", "event"]) {
    if (value[key] === undefined) continue;
    if (key === "description" && (value[key] === null || value[key] === "")) { out[key] = null; continue; }
    if (typeof value[key] !== "string" || value[key].length > 300 || /[\0\r\n]/.test(value[key])) refuse("Check the hook's " + key + ".");
    out[key] = value[key];
  }
  if (value.command !== undefined) {
    if (typeof value.command !== "string" || !value.command.trim() || value.command.length > 4000 || value.command.includes("\0")) refuse("Give the hook a command of up to 4,000 characters.");
    out.command = value.command;
  }
  if (value.conditions !== undefined) {
    if (value.conditions === null) out.conditions = null;
    else {
      if (!plain(value.conditions) || !within(value.conditions, ["tools", "files"])) refuse("Conditions are tools and files.");
      const list = (items) => {
        if (items === undefined) return undefined;
        if (!Array.isArray(items) || items.length > 20 || !items.every((item) => typeof item === "string" && item.length > 0 && item.length <= 200 && !/[\0\r\n]/.test(item))) refuse("Give up to 20 patterns of one line each.");
        return [...items];
      };
      const tools = list(value.conditions.tools);
      const files = list(value.conditions.files);
      out.conditions = { ...(tools && { tools }), ...(files && { files }) };
    }
  }
  if (value.bots !== undefined) {
    if (value.bots !== "all" && (!Array.isArray(value.bots) || !value.bots.length || value.bots.length > 200 || !value.bots.every((id) => clean(id) && id.length <= 200))) refuse("Choose which bot runs the hook, or all bots.");
    out.bots = value.bots === "all" ? "all" : [...value.bots];
  }
  if (value.timeoutSec !== undefined) {
    if (typeof value.timeoutSec !== "number" || !Number.isFinite(value.timeoutSec) || value.timeoutSec < 0.25 || value.timeoutSec > 30) refuse("A hook's time limit is 0.25 to 30 seconds.");
    out.timeoutSec = value.timeoutSec;
  }
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") refuse("Check the hook.");
    out.enabled = value.enabled;
  }
  if (!partial && (out.name === undefined || out.event === undefined || out.command === undefined)) refuse("A hook needs a name, an event and a command.");
  return out;
}
const hookId = (value) => {
  if (!clean(value) || value.length > 100) refuse("That hook can't be found.");
  return value;
};
/** The arguments of a `hooks.*` or `market.hook*` call, cut to its shape. */
export function hookArgs(method, args) {
  switch (method) {
    case "hooks.list":
      return [];
    case "hooks.create":
      if (args.length !== 1) refuse("Check the hook.");
      return [hookFields(args[0], { partial: false })];
    case "hooks.update":
      if (args.length !== 2) refuse("Check the hook.");
      return [hookId(args[0]), hookFields(args[1], { partial: true })];
    case "hooks.setEnabled":
      if (args.length !== 2 || typeof args[1] !== "boolean") refuse("Turn the hook on or off.");
      return [hookId(args[0]), args[1]];
    case "hooks.remove":
    case "hooks.test":
      if (args.length !== 1) refuse("Choose a hook.");
      return [hookId(args[0])];
    case "hooks.runs": {
      if (args.length < 1 || args.length > 2) refuse("Choose a hook.");
      return args[1] === undefined ? [hookId(args[0])] : [hookId(args[0]), Math.max(1, Math.min(50, Math.floor(Number(args[1])) || 50))];
    }
    case "market.hookPreview":
      if (args.length !== 1 || !clean(args[0]) || args[0].length > 300) refuse("Choose a hook from Market.");
      return [args[0]];
    case "market.hookInstall": {
      const [token, options = {}] = args;
      if (args.length < 1 || args.length > 2 || typeof token !== "string" || !/^[0-9a-f-]{36}$/.test(token) || !plain(options) || !within(options, ["bots", "enabled"])) refuse("Open the hook's review again before installing.");
      const out = {};
      if (options.bots !== undefined) out.bots = hookFields({ bots: options.bots }, { partial: true }).bots;
      if (options.enabled !== undefined) {
        if (typeof options.enabled !== "boolean") refuse("Check the hook.");
        out.enabled = options.enabled;
      }
      return [token, out];
    }
  }
  return args;
}

// Plugins (docs/plugins.md). Ids are opaque: only their length and shape are checked here.
export const PLUGIN_LIMITS = { id: 300, source: 300, query: 200, values: 32, value: 4000, bots: 200 };
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function widgetIcon(value) {
  if (value === null) return null;
  const keys = ["name", "weight", "position", "color", "size"];
  if (!plain(value) || Object.keys(value).some(key => !keys.includes(key)) || !clean(value.name) ||
      value.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.name) ||
      (value.weight !== undefined && !["thin", "light", "regular", "bold", "fill", "duotone"].includes(value.weight)) ||
      (value.position !== undefined && !["left", "right", "ring"].includes(value.position)) ||
      (value.color !== undefined && (!clean(value.color) || !/^#[0-9a-f]{6}$/i.test(value.color))) ||
      (value.size !== undefined && !whole(value.size, 12, 96))) {
    throw new Error("Choose a valid Phosphor icon name, weight, position, size and color.");
  }
  return Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

export function widgetOptions(request) {
  if (!plain(request) || !Number.isSafeInteger(request.revision) || request.revision < 0) throw new Error("Reopen the latest widget preview.");
  const { title, size, style, showNotes, showJoin, everyMinutes, revision } = request;
  if (request.remove === true && Object.keys(request).length === 2 && revision > 0) return { remove: true, revision };
  const hasIcon = Object.hasOwn(request, "icon");
  if (Object.keys(request).length !== (hasIcon ? 8 : 7) || !clean(title) || !title.trim() || title.length > 60 || /[\r\n]/.test(title) ||
      !["small", "medium", "large", "extraLarge", "tall"].includes(size) || !["coast", "ink", "meadow", "lilac"].includes(style) ||
      typeof showNotes !== "boolean" || typeof showJoin !== "boolean" || ![0, 30, 60, 180, 360, 1440].includes(everyMinutes)) {
    throw new Error("Choose valid widget settings.");
  }
  return { title: title.trim(), size, style, showNotes, showJoin, everyMinutes, revision, ...(hasIcon && { icon: widgetIcon(request.icon) }) };
}
const pluginText = (value, limit) => typeof value === "string" && value.length > 0 && value.length <= limit && !value.includes("\0");
const pluginId = (value) => {
  if (!pluginText(value, PLUGIN_LIMITS.id)) refuse("That plugin can't be found.");
  return value;
};
const revisionOf = (value) => {
  if (value === undefined) return undefined;
  if (!pluginText(value, PLUGIN_LIMITS.id)) refuse("That plugin can't be found.");
  return value;
};
/**
 * What a switch-on or a choice of bots may carry beside its value: nothing, or the revision of the
 * description the person looked at (the installed copy's hash, 64 hex characters), which the app
 * compares with the installed one. Nothing else passes.
 */
function revisionOption(value) {
  if (value === undefined || value === null) return [];
  if (!plain(value) || Object.keys(value).some((key) => key !== "revision")) refuse("Check the plugin request.");
  if (value.revision === undefined) return [];
  if (typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) refuse("Check the plugin request.");
  return [{ revision: value.revision }];
}
/** "all", or bot ids: at least one, at most 200, each once. */
function pluginBots(value) {
  if (value === "all") return "all";
  if (!Array.isArray(value) || value.length < 1 || value.length > PLUGIN_LIMITS.bots || !value.every((id) => pluginText(id, PLUGIN_LIMITS.id))) refuse("Choose which bots use it.");
  return [...new Set(value)];
}
/**
 * A plugin's settings: at most 32, each text (4,000 characters at most), a saved credential
 * (`{ $credential: id }`, which the link fills in: credentials.mjs) or null to clear it. These are
 * the only places in a plugin call that may hold a credential.
 */
function pluginValues(value) {
  if (!plain(value)) refuse("Those settings can't be saved.");
  const keys = Object.keys(value);
  if (keys.length > PLUGIN_LIMITS.values) refuse("Those settings can't be saved.");
  const out = {};
  for (const key of keys) {
    const item = value[key];
    if (!pluginText(key, PLUGIN_LIMITS.id) || key === "__proto__") refuse("Those settings can't be saved.");
    if (item === null) out[key] = null;
    else if (typeof item === "string") {
      if (item.length > PLUGIN_LIMITS.value || item.includes("\0")) refuse("A setting is up to 4,000 characters.");
      out[key] = item;
    } else if (plain(item) && only(item, ["$credential"]) && pluginText(item.$credential, PLUGIN_LIMITS.id)) out[key] = { $credential: item.$credential };
    else refuse("Those settings can't be saved.");
  }
  return out;
}

/** Whether a saved credential's reference is anywhere in `value`. */
const holdsRef = (value, depth = 0) => depth <= 8 && value !== null && typeof value === "object" && (Object.hasOwn(value, "$credential") || Object.values(value).some((inner) => holdsRef(inner, depth + 1)));

/** The arguments of an agent template call or a Composio call, cut to its shape, or null when `method` is not one. */
const APP_SLUG = /^[a-z0-9_]{1,64}$/;
/** A chat's id or a card's: what the app makes them of. */
const CARD_ID = /^[A-Za-z0-9_-]{1,80}$/;
function marketArgs(method, args) {
  if (!AGENT_METHODS.includes(method) && !PI_PACKAGE_METHODS.includes(method) && !COMPOSIO_METHODS.includes(method)) return null;
  const first = args[0];
  switch (method) {
    case "piPackages.list": return [];
    case "piPackages.setEnabled":
    case "piPackages.remove": {
      if (typeof first !== "string" || first.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(first)) refuse("Choose an installed Pi package.");
      if (typeof args[1] !== "string" || args[1].length > 256 || !/^[0-9][0-9A-Za-z.+-]*$/.test(args[1])) refuse("Name the exact installed version.");
      if (method === "piPackages.remove") return [first, args[1]];
      if (typeof args[2] !== "boolean") refuse("Choose on or off.");
      return [first, args[1], args[2]];
    }
    case "agents.browse": {
      const query = plain(first) ? first : {};
      if (query.query !== undefined && (typeof query.query !== "string" || query.query.length > PLUGIN_LIMITS.query)) refuse("That search is too long.");
      for (const key of ["category", "marketplace"]) if (query[key] !== undefined && !pluginText(query[key], PLUGIN_LIMITS.id)) refuse("That list can't be shown.");
      const words = typeof query.query === "string" ? query.query.trim() : "";
      return [{ ...(words && { query: words }), ...(query.category !== undefined && { category: query.category }), ...(query.marketplace !== undefined && { marketplace: query.marketplace }) }];
    }
    case "agents.template":
      if (!pluginText(first, PLUGIN_LIMITS.id)) refuse("That template can't be found.");
      return args[1] === 2 ? [first, 2] : [first];
    case "composio.catalog":
      // `{ fresh: true }`: the person asked for the list again, so the computer asks the server now.
      return plain(first) && first.fresh === true ? [{ fresh: true }] : [];
    case "composio.connected":
      return [];
    case "composio.accounts":
      if (!Array.isArray(first) || first.length > 50 || !first.every((slug) => typeof slug === "string" && APP_SLUG.test(slug))) refuse("Those apps can't be found.");
      return [[...new Set(first)]];
    case "composio.connect":
      if (typeof first !== "string" || !APP_SLUG.test(first)) refuse("That app can't be found.");
      return [first];
    case "composio.removeAccount":
      if (typeof first !== "string" || !APP_SLUG.test(first) || !pluginText(args[1], 200)) refuse("That account can't be found.");
      return [first, args[1]];
    case "composio.cardOpen":
    case "composio.cardCheck":
    case "composio.cardDismiss":
      if (!CARD_ID.test(first ?? "") || !CARD_ID.test(args[1] ?? "")) refuse("That card can't be found.");
      return [first, args[1]];
    default:
      return null;
  }
}

/** The arguments of a call from an MCP App's view, cut to its shape, or null when `method` is not one. */
function mcpAppArgs(method, args) {
  if (!MCP_APP_METHODS.includes(method)) return null;
  const [chatId, cardId] = args;
  if (!CARD_ID.test(chatId ?? "") || !CARD_ID.test(cardId ?? "")) refuse("That view can't be found.");
  switch (method) {
    case "mcpApps.view":
      return [chatId, cardId, { html: plain(args[2]) && args[2].html === true }];
    case "mcpApps.callTool": {
      const [, , name, input = {}, options] = args;
      if (typeof name !== "string" || !name || name.length > 128) refuse("Name the tool.");
      if (!plain(input) || JSON.stringify(input).length > 200_000) refuse("Those arguments can't be sent.");
      const approvalId =
        plain(options) && typeof options.approvalId === "string" && /^[0-9a-f-]{8,64}$/i.test(options.approvalId.trim())
          ? options.approvalId.trim()
          : undefined;
      return [chatId, cardId, name, input, { approved: plain(options) && options.approved === true, ...(approvalId && { approvalId }) }];
    }
    case "mcpApps.readResource":
      if (typeof args[2] !== "string" || !args[2] || args[2].length > 2048) refuse("That resource can't be read.");
      return [chatId, cardId, args[2]];
    default:
      return null;
  }
}

/** The arguments of a plugin call, cut to its shape, or null when `method` is not one. */
function pluginArgs(method, args) {
  if (!PLUGIN_METHODS.includes(method)) return null;
  // A saved credential may stand only for a setting's value: nowhere else in a plugin call.
  const rest = method === "plugins.configure" ? [args[0]] : method === "plugins.install" && plain(args[1]) ? [args[0], { ...args[1], config: undefined }, ...args.slice(2)] : args;
  if (holdsRef(rest)) refuse("A credential can't be used there.");
  const first = args[0];
  const second = plain(args[1]) ? args[1] : {};
  switch (method) {
    case "plugins.marketplaces":
    case "plugins.refresh":
      return [];
    case "plugins.addMarketplace": {
      const source = typeof first === "string" ? first.trim() : "";
      if (!pluginText(source, PLUGIN_LIMITS.source)) refuse("Enter owner/repo, a web address or a folder.");
      return [source];
    }
    case "plugins.removeMarketplace":
      if (!pluginText(first, PLUGIN_LIMITS.id)) refuse("That marketplace can't be found.");
      return [first];
    case "plugins.browse": {
      const query = plain(first) ? first : {};
      if (query.marketplace !== undefined && !pluginText(query.marketplace, PLUGIN_LIMITS.id)) refuse("That marketplace can't be found.");
      if (query.query !== undefined && (typeof query.query !== "string" || query.query.length > PLUGIN_LIMITS.query)) refuse("That search is too long.");
      if (query.cursor !== undefined && !pluginText(query.cursor, PLUGIN_LIMITS.id)) refuse("That list can't be shown.");
      const words = typeof query.query === "string" ? query.query.trim() : "";
      return [{ ...(query.marketplace !== undefined && { marketplace: query.marketplace }), ...(words && { query: words }), ...(query.cursor !== undefined && { cursor: query.cursor }) }];
    }
    case "plugins.preview":
    case "plugins.uninstall":
      return [pluginId(first)];
    case "plugins.update": {
      const revision = revisionOf(second.revision);
      return [pluginId(first), revision === undefined ? {} : { revision }];
    }
    case "plugins.install": {
      const revision = revisionOf(second.revision);
      return [pluginId(first), { ...(second.bots !== undefined && { bots: pluginBots(second.bots) }), ...(second.config !== undefined && { config: pluginValues(second.config) }), ...(revision !== undefined && { revision }) }];
    }
    case "plugins.addFolder":
      if (!folderPath(first)) refuse("Choose a folder.");
      return [first];
    case "plugins.configure":
      return [pluginId(first), pluginValues(args[1])];
    case "plugins.setBots":
      return [pluginId(first), pluginBots(args[1]), ...revisionOption(args[2])];
    case "plugins.setEnabled":
      if (typeof args[1] !== "boolean") refuse("Choose on or off.");
      return [pluginId(first), args[1], ...revisionOption(args[2])];
    default:
      return null;
  }
}

/**
 * The arguments of a direct apps catalog call, cut to its shape, or null when `method` is not one. A
 * key is a string a person typed; a saved credential's reference is refused here.
 */
function catalogArgs(method, args) {
  if (method === "mcpCatalog.list") return [];
  if (method === "mcpCatalog.removeAccount") {
    if (typeof args[0] !== "string" || !/^[0-9a-f-]{36}$/.test(args[0])) refuse("Choose an account.");
    return [args[0]];
  }
  if (method === "mcpCatalog.addMail") {
    const [mail, password, options] = args;
    if (!plain(mail)) refuse("Enter the mail account's settings.");
    const out = {};
    for (const key of ["provider", "email", "username", "imap", "smtp", "label", "serverId"]) {
      if (mail[key] === undefined || mail[key] === null) continue;
      if (typeof mail[key] !== "string" || mail[key].length > 300) refuse("Check the mail account's settings.");
      out[key] = mail[key];
    }
    for (const key of ["starttls", "organize", "send"]) if (mail[key] !== undefined) out[key] = mail[key] === true;
    if (mail.bots !== undefined) out.bots = pluginBots(mail.bots);
    if (password != null && (typeof password !== "string" || password.length > 4000)) refuse("Type the password itself: a saved credential can't be used there.");
    return [out, password ?? null, { shared: plain(options) && options.shared === true }];
  }
  if (method !== "mcpCatalog.add") return null;
  const [id, options] = args;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) refuse("Choose an app from the catalog.");
  const given = plain(options) ? options : {};
  const out = {};
  if (given.bots !== undefined) out.bots = pluginBots(given.bots);
  if (given.keys !== undefined) {
    if (!plain(given.keys) || Object.keys(given.keys).length > 8) refuse("Invalid keys.");
    for (const [name, value] of Object.entries(given.keys)) {
      if (!/^[a-z0-9_-]{1,40}$/.test(name)) refuse("Invalid keys.");
      if (typeof value !== "string" || value.length > 8000) refuse("Type the key itself: a saved credential can't be used there.");
    }
    out.keys = { ...given.keys };
  }
  if (given.confirm !== undefined) {
    if (typeof given.confirm !== "string" || given.confirm.length > 400) refuse("Confirm the command again.");
    out.confirm = given.confirm;
  }
  if (given.shared !== undefined) out.shared = given.shared === true;
  if (given.label !== undefined) {
    if (typeof given.label !== "string" || given.label.length > 60) refuse("Name the account in up to 60 characters.");
    out.label = given.label;
  }
  return [id, out];
}

/**
 * Arguments as a phone may send them. A call that stands in for a file or folder dialog is cut to
 * the shape above and refused with a sentence when it has another. A message can attach only files this phone uploaded itself
 * (`context.uploads`, for `context.deviceId`); any other attachment is dropped without a word, and the
 * path kept is the file's real one. Its mentions are cleaned to the shapes above. Who a message
 * is from is never the device's to say as it likes: `context.principal` and `context.deviceKind`
 * are what the link itself knows of the caller (server.mjs). An unnamed caller cannot send as an agent.
 */
export function remoteArgs(method, args, context = {}) {
  const { deviceId, uploads } = context;
  if (AVATAR_METHODS.includes(method)) {
    const input = args[0];
    if (!plain(input) || args.length !== 1) refuse("Choose an avatar action.");
    if (method === "avatars.list") return [{}];
    if (method === "avatars.generate") {
      if (Object.hasOwn(input, "refine")) {
        if (!within(input, ["refine"]) || typeof input.refine !== "string" || !/^[0-9a-f]{48}$/.test(input.refine)) refuse("Choose an avatar preview to refine.");
        return [{ refine: input.refine }];
      }
      if (typeof input.description !== "string" || !input.description.trim() || input.description.length > 200 || input.description.includes("\0")) refuse("Describe the avatar in up to 200 characters.");
      return [{ description: input.description.trim() }];
    }
    if (method === "avatars.read") {
      if (!isFaceId(input.id) || !["drawing", "layers"].includes(input.format)) refuse("Choose a saved avatar.");
      return [{ id: input.id, format: input.format }];
    }
    if (typeof input.token !== "string" || !/^[0-9a-f]{48}$/.test(input.token)) refuse("Choose an avatar preview.");
    if (method === "avatars.result" && (input.stage === 0 || input.stage === 1)) return [{ token: input.token, stage: input.stage }];
    return [{ token: input.token }];
  }
  const externalAgents = externalAgentArgs(method, args);
  if (externalAgents) return externalAgents;
  if (RECIPE_DRAFT_METHODS.includes(method)) return recipeDraftArgs(method, args);
  if (PERSONALITY_METHODS.includes(method)) {
    const [bot, input] = args;
    if (bot !== null && !clean(bot)) refuse("Choose a bot.");
    if (method === "market.personalityPreview") {
      if (!clean(input)) refuse("Choose a personality from Market.");
      return [bot, input];
    }
    if (method === "setPersonality") {
      if (!plain(input)) refuse("Choose a personality action.");
      return [bot, input];
    }
    return [bot];
  }
  if (HOOK_METHODS.includes(method) || HOOK_MARKET_METHODS.includes(method)) return hookArgs(method, args);
  if (method === "inboxTodos") {
    if (args.length !== 1) throw new Error("Use one to-do request.");
    return [inboxTodoRequest(args[0])];
  }
  // A chat's workspace files: a whole path that never climbs, a query (workspace-paths.mjs).
  const workspaceFiles = workspaceFileArgs(method, args);
  if (workspaceFiles) return workspaceFiles;
  // Usage and diagnostics from a paired device always counts as the phone's choice, whatever it sends: a phone
  // may turn it off, and back on only what a phone turned off (desktop/telemetry.mjs). Never "here".
  if (method === "setTelemetry") return [args[0] === true, { by: "phone" }];
  if (method === "hostResources") {
    if (args.length) refuse("Computer resources takes no arguments.");
    return [];
  }
  if (method === "telemetryStatus") return [];
  if (method === "botVoiceContext" || method === "rebuildBotVoiceContext") {
    if (args.length !== 1 || !clean(args[0])) throw new Error("Choose a bot.");
    return [args[0]];
  }
  if (method === "markChatsRead") {
    if (args.length !== 1 || !Array.isArray(args[0]) || args[0].length > MAX_MARK_CHATS_READ || !args[0].every((id) => clean(id))) {
      throw new Error("Choose valid chats to mark as read.");
    }
    return [[...new Set(args[0])]];
  }
  if (method === "respond" && ["approve", "today", "remember", "deny"].includes(args[1]?.action)) {
    // `reviewed` is the in-app request panel's word that it showed a script whole (desktop/interactions.mjs): nothing else is let through.
    if (args.length !== 2 || !clean(args[0]) || Object.keys(args[1]).some((key) => key !== "action" && key !== "reviewed") || (args[1].reviewed !== undefined && args[1].reviewed !== true))
      throw new Error("Choose one approval action for this request.");
    return [args[0], { action: args[1].action, ...(args[1].reviewed === true && { reviewed: true }) }];
  }
  // A picture is a small square JPEG or PNG as a data URL, or null to take it away (team.mjs, cleanAvatar).
  if (method === "setMyAvatar") {
    if (args.length > 1) throw new Error("Choose one picture.");
    return [cleanAvatar(args[0])];
  }
  // One versioned object (desktop/improvement/contract.mjs checks every field on the computer).
  if (method === "improvementRead" || method === "improvementMutate") {
    if (args.length !== 1 || !plain(args[0]) || args[0].version !== 1 || JSON.stringify(args[0]).length > 4000) refuse("Update Botkins on this device to change Following up.");
    return [args[0]];
  }
  if (method === "feedBrief") {
    if (args.length > 0) throw new Error("Feed Brief takes no arguments.");
    return [];
  }
  if (method === "setFeedBrief") {
    if (args.length !== 1 || typeof args[0] !== "string" || args[0].length > 2000) {
      throw new Error("Write up to 2,000 characters for your Feed Brief.");
    }
    return [args[0]];
  }
  if (method === "usage") {
    if (args.length < 1 || args.length > 2 || !Number.isInteger(args[0])) throw new Error("Choose a number of days.");
    // Only a harness (or nothing, or anything that isn't options) is the old shape; an object with
    // the cost reports' keys is theirs ("usage-cost-v2"). An empty object is refused, as before.
    const options = args[1];
    if (options && typeof options === "object" && !Array.isArray(options) && !Object.keys(options).length) refuse("Choose a harness.");
    const costShape = options && typeof options === "object" && !Array.isArray(options) && Object.keys(options).some((key) => key !== "harness");
    if (!costShape) {
      const harness = usageHarness(options);
      return harness ? [args[0], { harness }] : [args[0]];
    }
    const checked = usageReportOptions(options);
    return checked ? [args[0], checked] : [args[0]];
  }
  if (method === "consumeProviderResetCredit") {
    if (args.length !== 1) refuse("Choose a provider that supports banked resets.");
    const options = args[0];
    if (!options || typeof options !== "object" || Array.isArray(options) || !within(options, ["provider", "creditId", "idempotencyKey"])) {
      refuse("Choose a provider that supports banked resets.");
    }
    const provider = typeof options.provider === "string" ? options.provider.trim() : "";
    if (provider !== "codex") refuse("Choose a provider that supports banked resets.");
    const out = { provider };
    if (options.creditId !== undefined && options.creditId !== null) {
      if (typeof options.creditId !== "string") refuse("Invalid reset credit ID.");
      const creditId = options.creditId.trim();
      if (!creditId || creditId.length > 200 || /[\u0000-\u001f\u007f]/.test(creditId)) refuse("Invalid reset credit ID.");
      out.creditId = creditId;
    }
    if (options.idempotencyKey !== undefined && options.idempotencyKey !== null) {
      if (typeof options.idempotencyKey !== "string") refuse("Invalid idempotency key.");
      const idempotencyKey = options.idempotencyKey.trim();
      if (!idempotencyKey || idempotencyKey.length > 128 || /[\u0000-\u001f\u007f]/.test(idempotencyKey)) refuse("Invalid idempotency key.");
      out.idempotencyKey = idempotencyKey;
    }
    return [out];
  }
  if (method === "usageTurns") {
    if (args.length > 1) refuse("Choose which turns to list.");
    const options = args[0];
    if (options === undefined || options === null) return [];
    if (typeof options !== "object" || Array.isArray(options) || !within(options, ["chatId", "botId", "limit"])) refuse("Choose which turns to list.");
    if (options.chatId !== undefined && (typeof options.chatId !== "string" || !USAGE_ID.test(options.chatId))) refuse("Choose a chat.");
    if (options.botId !== undefined && (typeof options.botId !== "string" || !USAGE_ID.test(options.botId))) refuse("Choose a bot.");
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500)) refuse("Choose 1 to 500 turns.");
    return [options];
  }
  if (method === "chatUsage" || method === "chatCache") {
    if (args.length < 1 || args.length > 2 || typeof args[0] !== "string" || !USAGE_ID.test(args[0])) refuse("Choose a chat.");
    const limit = args[1]?.limit;
    if (args[1] !== undefined && (typeof args[1] !== "object" || args[1] === null || !within(args[1], ["limit"]) || (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)))) refuse("Choose 1 to 500 turns.");
    return limit === undefined ? [args[0]] : [args[0], { limit }];
  }
  if (method === "usagePrices") {
    if (args.length > 1 || (args[0] !== undefined && args[0] !== null && (typeof args[0] !== "string" || args[0].length > 200))) refuse("Choose a model.");
    return args[0] ? [args[0]] : [];
  }
  if (method === "stopHelper" && (args.length !== 2 || !clean(args[0]) || !clean(args[1]))) throw new Error("Choose the helper or command to stop.");
  if (method === "changeChatGoal") {
    if (args.length !== 2 || !clean(args[0])) refuse("Choose a chat.");
    return [args[0], chatGoalChange(args[1])];
  }
  if (method === "routineRuns") {
    if (args.length < 1 || args.length > 2 || !clean(args[0])) throw new Error("Choose a routine.");
    const limit = args[1] === undefined ? [] : [Math.max(1, Math.min(500, Math.floor(Number(args[1])) || 500))];
    return [args[0], ...limit];
  }
  if (method === "routineRunDetail" && (args.length !== 2 || !clean(args[0]) || !clean(args[1]))) throw new Error("Choose the run to open.");
  if (method === "childWorkDetail" && (args.length !== 2 || !clean(args[0]) || !clean(args[1]))) throw new Error("Choose the subagent or teammate to open.");
  if (method === "messageWorker") {
    if (args.length !== 3 || !clean(args[0]) || !clean(args[1])) throw new Error("Choose the subagent to write to.");
    if (typeof args[2] !== "string" || !args[2].trim()) throw new Error("Write a message first.");
    if (args[2].length > 16000) throw new Error("Keep a message under 16,000 characters.");
    return [args[0], args[1], args[2].trim()];
  }
  if (method === "mainChat" && (args.length !== 1 || !clean(args[0]))) throw new Error("Choose a bot.");
  if (method === "botTools") {
    if (args.length !== 1 || !clean(args[0])) throw new Error("Choose a bot.");
    return [args[0]];
  }
  if (method === "setBotToolPolicy") {
    const [botId, target, setting, options] = args;
    if (args.length < 3 || args.length > 4 || !clean(botId) || !clean(target) || target.length > 120) {
      throw new Error("Choose a bot, a tool or family, and a setting.");
    }
    const validSetting = setting === null || ["always", "deferred", "off", "default"].includes(setting);
    if (!validSetting) throw new Error("Choose always, deferred, or off.");
    if (options !== undefined) {
      if (!plain(options) || Object.keys(options).some((k) => k !== "scope") || (options.scope !== undefined && options.scope !== "family" && options.scope !== "tool")) {
        throw new Error("Invalid tool policy options.");
      }
      return [botId, target, setting, options.scope ? { scope: options.scope } : {}];
    }
    return [botId, target, setting];
  }
  if (method === "hostToolPolicy") {
    if (args.length === 0 || args[0] === undefined || args[0] === null) return [];
    if (args.length !== 1 || !clean(args[0]) || args[0].length > 80) {
      throw new Error("Choose a tool family.");
    }
    return [args[0].trim()];
  }
  if (method === "setHostToolPolicy") {
    const [family, setting] = args;
    if (args.length !== 2 || !clean(family) || family.length > 80) {
      throw new Error("Choose a tool family and a setting.");
    }
    const validSetting = setting === null || ["always", "deferred", "off", "default"].includes(setting);
    if (!validSetting) throw new Error("Choose always, deferred, off, or default.");
    return [family.trim(), setting];
  }
  if (method === "permissionsOverview") {
    if (args.length > 0) throw new Error("permissionsOverview takes no arguments.");
    return [];
  }
  if (method === "routineToolScopes" || method === "spaceToolScopes") {
    if (args.length === 0 || args[0] === undefined || args[0] === null) return [];
    if (args.length !== 1 || !clean(args[0]) || args[0].length > 160) {
      throw new Error(method === "routineToolScopes" ? "Choose a routine." : "Choose a Space.");
    }
    return [args[0].trim()];
  }
  if (method === "setRoutineToolScope" || method === "setSpaceToolScope") {
    const [ownerId, target, level] = args;
    if (args.length !== 3 || !clean(ownerId) || ownerId.length > 160 || !clean(target) || target.length > 100) {
      throw new Error(method === "setRoutineToolScope" ? "Choose a routine, connector, and scope." : "Choose a Space, connector, and scope.");
    }
    const validLevel = level === null || ["inherit", "off", "read", "write"].includes(String(level).trim().toLowerCase());
    if (!validLevel) throw new Error("Choose inherit, off, read, or write.");
    return [ownerId.trim(), target.trim(), level === null ? "inherit" : String(level).trim().toLowerCase()];
  }
  if (method === "chat.cardAction") {
    const [chatId, target, action, payload] = args;
    if (action === "a2ui") {
      if (args.length !== 4 || !clean(chatId) || !plain(payload)) {
        throw new Error("Choose a chat and valid A2UI action payload.");
      }
      const checked = validateA2uiActionPayload({ ...payload, ...(typeof target === "string" && target.trim() && !payload.surfaceId ? { surfaceId: target.trim() } : {}) });
      return [chatId, checked.surfaceId, "a2ui", checked];
    }
    const validTarget = (typeof target === "number" && Number.isSafeInteger(target) && target >= 0) || (typeof target === "string" && clean(target) && target.length <= 128);
    if (args.length !== 3 || !clean(chatId) || !validTarget || !["dispatch", "dismiss"].includes(action)) {
      throw new Error("Choose a chat, action card, and valid action (dispatch or dismiss).");
    }
    return [chatId, typeof target === "string" ? target.trim() : target, action];
  }
  if (method === "chat.saveWidget") {
    if (args.length !== 3 || !clean(args[0]) || !clean(args[1]) || args[1].length > 128) throw new Error("Choose a widget in this chat.");
    return [args[0], args[1], widgetOptions(args[2])];
  }
  if (method === "chat.confirmRecipeWorkflow") {
    const [chatId, token, approved] = args;
    if (args.length !== 3 || !clean(chatId) || typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token) || typeof approved !== "boolean") {
      throw new Error("Confirm the workflow request in the app.");
    }
    return [chatId, token, approved];
  }
  if (method === "chat.a2uiAction") {
    const [chatId, payload] = args;
    if (args.length !== 2 || !clean(chatId) || !plain(payload)) {
      throw new Error("Choose a chat and valid A2UI action payload.");
    }
    return [chatId, validateA2uiActionPayload(payload)];
  }
  if (method === "chat.a2uiFunction") {
    const [chatId, payload] = args;
    if (args.length !== 2 || !clean(chatId) || !plain(payload)) {
      throw new Error("Choose a chat and valid A2UI function payload.");
    }
    return [chatId, validateA2uiFunctionRpcPayload(payload)];
  }
  if (method === "chat.a2uiPatchData") {
    const [chatId, payload] = args;
    if (args.length !== 2 || !clean(chatId) || !plain(payload)) {
      throw new Error("Choose a chat and valid A2UI data patch payload.");
    }
    return [chatId, validateA2uiPatchDataPayload(payload)];
  }
  if (method === "setProactiveChatMode" && (args.length !== 1 || !["main", "new"].includes(args[0]))) throw new Error("Choose Main chat or New chat every time.");
  if (method === "changeMainFork") {
    const [id, action, value, expected] = args;
    // A fork is a new chat (forkChat). "switch" only reaches a fork a Main chat kept from before.
    const valid = ["reset", "clear", "show"].includes(action) ? value == null : action === "switch" && clean(value);
    if (!clean(id) || !valid || args.length > 4 || (expected != null && !clean(expected))) throw new Error("Choose a Main chat and reset.");
  }
  if (method === "workflowRetryRun") {
    const [runId, nodeId, options] = args;
    if (!clean(runId) || (nodeId != null && !clean(nodeId))) {
      throw new Error("Choose a workflow run to retry.");
    }
    const opts = options && typeof options === "object" && !Array.isArray(options) ? options : null;
    if (opts && opts.allowUncertainRetry === true) {
      return [runId, nodeId ?? null, { allowUncertainRetry: true }];
    }
    return nodeId != null ? [runId, nodeId] : [runId];
  }
  if (method === "workflowGithubStatus") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    return [{ includeRepos: opts.includeRepos === true }];
  }
  if (method === "workflowCredentialChoices") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    const query = typeof opts.query === "string" ? opts.query.trim().slice(0, 200) : "";
    return [{ ...(query ? { query } : {}), ...(opts.refresh === true ? { refresh: true } : {}) }];
  }
  if (method === "workflowGithubSignInStart" || method === "workflowGithubSignInCancel") {
    return [];
  }
  if (method === "workspaceStats") return [];
  if (method === "workspacePrune") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    const out = {};
    if (opts.keepDays !== undefined) {
      if (!Number.isInteger(opts.keepDays) || opts.keepDays < 1 || opts.keepDays > 3650) throw new Error("Choose 1 to 3,650 days to keep.");
      out.keepDays = opts.keepDays;
    }
    if (opts.keepRuns !== undefined) {
      if (!Number.isInteger(opts.keepRuns) || opts.keepRuns < 0 || opts.keepRuns > 100000) throw new Error("Choose 0 to 100,000 runs to keep.");
      out.keepRuns = opts.keepRuns;
    }
    if (opts.mode !== undefined) {
      if (opts.mode !== "trim" && opts.mode !== "delete") throw new Error("Choose trim or delete.");
      out.mode = opts.mode;
    }
    if (opts.dryRun !== undefined) {
      if (typeof opts.dryRun !== "boolean") throw new Error("Choose whether to preview.");
      out.dryRun = opts.dryRun;
    }
    return [out];
  }
  if (method === "workflowGithubCatalog") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    const repos = Array.isArray(opts.repos) ? opts.repos.map((r) => String(r ?? "").trim()).filter(Boolean).slice(0, 10) : [];
    const repo = typeof opts.repo === "string" && opts.repo.trim() ? opts.repo.trim() : undefined;
    return [{
      ...(repos.length ? { repos } : {}),
      ...(repo ? { repo } : {}),
      includeLabels: opts.includeLabels !== false,
      includeAssignees: opts.includeAssignees !== false,
    }];
  }
  if (method === "workflowGithubDeliveries" || method === "workflowGithubReplayLast") {
    const [workflowId, nodeId] = args;
    if (!clean(workflowId) || (nodeId != null && !clean(nodeId))) {
      throw new Error("Choose a workflow to inspect or replay GitHub deliveries.");
    }
    return nodeId ? [workflowId, nodeId] : [workflowId];
  }
  if (method === "githubAgentStatus" || method === "githubAgentInstallUrl" || method === "githubAgentRefresh") {
    return [];
  }
  if (method === "githubAgentUnbind") {
    const id = Number(args[0]);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Choose a GitHub installation to disconnect.");
    return [id];
  }
  if (method === "githubAgentSetSettings") {
    const rawPatch = args[0];
    const patch = rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch) ? rawPatch : {};
    const out = {};
    if (patch.relayUserTokenFallback !== undefined) out.relayUserTokenFallback = patch.relayUserTokenFallback === true;
    return [out];
  }
  if (method === "githubAgentSetRepo") {
    const [repo, rawPatch] = args;
    if (typeof repo !== "string" || !/^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(repo.trim())) {
      throw new Error("Choose a valid GitHub repository (owner/repo).");
    }
    const patch = rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch) ? rawPatch : {};
    const out = {};
    if (patch.answerMentions !== undefined) out.answerMentions = patch.answerMentions === true;
    if (patch.defaultBotId !== undefined) out.defaultBotId = typeof patch.defaultBotId === "string" && patch.defaultBotId.trim() ? patch.defaultBotId.trim().slice(0, 100) : null;
    if (patch.allowlist !== undefined) {
      out.allowlist = Array.isArray(patch.allowlist)
        ? patch.allowlist.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 100)
        : typeof patch.allowlist === "string"
          ? patch.allowlist.slice(0, 4000)
          : [];
    }
    return [repo.trim().toLowerCase(), out];
  }
  if (method === "walletProfile") {
    if (args.length) refuse("walletProfile takes no arguments.");
    return [];
  }
  if (method === "walletSaveProfile") {
    const [profile] = args;
    if (args.length !== 1 || !plain(profile) || !only(profile, ["revision", "contact", "addresses", "defaultAddressId"]) ||
        !Number.isSafeInteger(profile.revision) || profile.revision < 0 ||
        !plain(profile.contact) || !only(profile.contact, ["name", "email", "phone"]) ||
        !Object.values(profile.contact).every(value => typeof value === "string") ||
        !Array.isArray(profile.addresses) || !profile.addresses.every(address => plain(address) &&
          only(address, ["id", "label", "name", "line1", "line2", "city", "region", "postalCode", "country"]) &&
          Object.values(address).every(value => typeof value === "string")) ||
        !(profile.defaultAddressId === null || typeof profile.defaultAddressId === "string")) {
      refuse("Send one complete Wallet profile.");
    }
    return [profile];
  }
  if (method === "shopWalletStatus") {
    if (args.length) refuse("shopWalletStatus takes no arguments.");
    return [];
  }
  if (method === "shopWalletAction") {
    const [input] = args;
    const word = (value, max) => typeof value === "string" && value.trim() !== "" && value.length <= max && !value.includes("\0");
    const amount = (value) => Number.isSafeInteger(value) && value > 0;
    if (args.length !== 1 || !plain(input) || !SHOP_WALLET_ACTIONS.includes(input.action) ||
        !Object.keys(input).every((key) => ["action", "id", "shop", "currency", "limit", "perOrder", "period", "intent"].includes(key)) ||
        (input.id !== undefined && !word(input.id, 200)) ||
        (input.shop !== undefined && !word(input.shop, 200)) ||
        (input.currency !== undefined && !/^[A-Za-z]{3}$/.test(input.currency)) ||
        (input.limit !== undefined && !amount(input.limit)) ||
        (input.perOrder !== undefined && !amount(input.perOrder)) ||
        (input.period !== undefined && !SHOP_PERIODS.includes(input.period)) ||
        (input.intent !== undefined && !word(input.intent, 2000))) {
      refuse("Send one Wallet shop action.");
    }
    return [{ ...input }];
  }
  if (method === "linkWalletStatus") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    return [{ refresh: opts.refresh === true }];
  }
  if (method === "linkWalletConnectStart" || method === "linkWalletConnectCancel" || method === "linkWalletDisconnect") {
    return [];
  }
  if (method === "linkWalletConnectPoll") {
    return [typeof args[0] === "string" && args[0].trim() ? args[0].trim().slice(0, 120) : undefined];
  }
  if (method === "linkWalletList") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    return [{ includeHistory: opts.includeHistory !== false }];
  }
  if (method === "linkWalletCancel") {
    const id = typeof args[0] === "string" ? args[0].trim() : "";
    if (!id || id.length > 120) throw new Error("Provide a spend request ID to cancel.");
    return [id];
  }
  if (method === "linkWalletAudit") {
    const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
    const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(200, Math.floor(opts.limit)))
      : 100;
    return [{ limit }];
  }
  if (method === "regenerateChatTitle") {
    if (args.length !== 1 || !clean(args[0])) throw new Error("Choose a chat to regenerate its title.");
    return args;
  }
  if (method === "send" && args[2] && typeof args[2] === "object") {
    const { attachments, mentions, tz: rawTz, location: rawLocation, ...options } = deviceSendOptions(args[2], args[2].from?.kind === "agent" ? context.state : undefined, context);
    const own = [];
    for (const item of Array.isArray(attachments) ? attachments : []) {
      const path = uploads?.ownFile(deviceId, item?.path);
      if (path && own.length < MAX_ATTACHMENTS && !own.some((a) => a.path === path)) own.push({ name: typeof item.name === "string" ? safeName(item.name) : basename(path), path, kind: "file" });
    }
    const said = cleanMentions(mentions);
    let tz;
    if (typeof rawTz === "string") {
      const trimmed = rawTz.trim();
      if (trimmed.length > 0 && trimmed.length <= 64 && !/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(trimmed)) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
          tz = trimmed;
        } catch {
          // Drop invalid IANA zone silently so sending never breaks.
        }
      }
    }
    let location;
    if (typeof rawLocation === "string") {
      const label = rawLocation.trim().slice(0, 240);
      if (label) location = { label };
    } else if (rawLocation && typeof rawLocation === "object" && !Array.isArray(rawLocation)) {
      const loc = {};
      for (const key of ["label", "name", "city", "region", "country", "address", "street", "postalCode"]) {
        if (typeof rawLocation[key] === "string" && rawLocation[key].trim()) {
          loc[key] = rawLocation[key].trim().slice(0, 240);
        }
      }
      const lat = Number.isFinite(rawLocation.latitude) ? rawLocation.latitude : Number.isFinite(rawLocation.lat) ? rawLocation.lat : null;
      const lon = Number.isFinite(rawLocation.longitude) ? rawLocation.longitude : Number.isFinite(rawLocation.lon) ? rawLocation.lon : Number.isFinite(rawLocation.lng) ? rawLocation.lng : null;
      if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        loc.latitude = lat;
        loc.longitude = lon;
      }
      if (Object.keys(loc).length > 0) location = loc;
    }
    return [args[0], args[1], { ...options, ...(tz && { tz }), ...(location && { location }), ...(own.length && { attachments: own }), ...(said.length && { mentions: said }) }];
  }
  if (method === "interjectTask") {
    const id = typeof args[0] === "string" ? args[0].trim() : "";
    if (!id || id.length > 120) throw new Error("Name a task.");
    if (typeof args[1] !== "string") throw new Error("Write an update first.");
    const text = args[1].trim();
    if (!text) throw new Error("Write an update first.");
    if (text.length > 4000) throw new Error("Use up to 4,000 characters for a task update.");
    const opts = args[2] && typeof args[2] === "object" && !Array.isArray(args[2]) ? args[2] : {};
    if (opts.kind !== undefined && opts.kind !== "update" && opts.kind !== "correction") {
      throw new Error('Use "update" or "correction" for kind.');
    }
    return [id, text, ...(opts.kind ? [{ kind: opts.kind }] : [{}])];
  }
  if (method === "saveTask" && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const data = args[0];
    if (data.shipBypassRules !== undefined && data.shipBypassRules !== null && typeof data.shipBypassRules !== "boolean") {
      throw new Error("Use true, false, or null for shipBypassRules.");
    }
    if (data.attachments !== undefined) {
      if (!Array.isArray(data.attachments)) throw new Error("Attachments must be a list.");
      const kept = [];
      const existing = data.id ? (context.state?.tasks ?? []).find((t) => t.id === data.id) : null;
      const existingByPath = new Map((existing?.attachments ?? []).map((a) => [a.path, a]));
      for (const item of data.attachments) {
        if (kept.length >= MAX_ATTACHMENTS) break;
        const rawPath = typeof item === "string" ? item : item?.path;
        if (typeof rawPath !== "string" || !rawPath) continue;
        // Preserve attachments already on this task/epic, or accept new files uploaded by this device.
        const prev = existingByPath.get(rawPath);
        if (prev) {
          if (!kept.some((a) => a.path === prev.path)) kept.push(prev);
          continue;
        }
        const ownPath = uploads?.ownFile(deviceId, rawPath);
        if (ownPath && !kept.some((a) => a.path === ownPath)) {
          kept.push({ name: typeof item?.name === "string" && item.name.trim() ? safeName(item.name) : basename(ownPath), path: ownPath, kind: "file" });
        }
      }
      return [{ ...data, attachments: kept }];
    }
    return [data];
  }
  if (method === "addBot" && args[0]?.bundle !== undefined) {
    args = [{ ...args[0], bundle: templateBundle(args[0].bundle) }];
  }
  if (method === "updateBot" && args[1]?.bundle !== undefined) throw new Error("A template bundle is installed when a bot is created.");
  // A bot's own voice ("bot-voice-v1") and bubble color: only the shapes the computer keeps; null/"" clears them.
  if (method === "updateBot" || method === "addBot") {
    const at = method === "addBot" ? 0 : 1;
    const data = args[at];
    if (data && typeof data === "object" && !Array.isArray(data) && (data.voice !== undefined || data.bubbleColor !== undefined)) {
      const next = [...args];
      const patched = { ...data };
      if (data.voice !== undefined) patched.voice = botVoiceField(data.voice);
      if (data.bubbleColor !== undefined) {
        if (data.bubbleColor === null || data.bubbleColor === "") {
          patched.bubbleColor = null;
        } else if (typeof data.bubbleColor === "string") {
          const trimmed = data.bubbleColor.trim();
          if (!trimmed) patched.bubbleColor = null;
          else if (/^#[0-9a-f]{6}$/i.test(trimmed)) patched.bubbleColor = trimmed.toLowerCase();
          else throw new Error("Choose a bubble color as #rrggbb, or leave it empty for default.");
        } else {
          throw new Error("Choose a bubble color as #rrggbb, or leave it empty for default.");
        }
      }
      next[at] = patched;
      return next;
    }
  }
  if (method === "models") {
    if (args.length === 0 || (args.length === 1 && (args[0] === undefined || args[0] === null))) return [];
    if (args.length !== 1 || !plain(args[0]) || !within(args[0], ["refresh", "provider", "computerUse"])) {
      throw new Error("Invalid model list options.");
    }
    const opts = args[0];
    const out = {};
    if (opts.computerUse !== undefined) {
      if (typeof opts.computerUse !== "boolean") throw new Error("Choose whether to list computer-use models.");
      if (opts.computerUse) out.computerUse = true;
    }
    if (opts.refresh !== undefined) {
      if (typeof opts.refresh !== "boolean") throw new Error("Choose whether to refresh models.");
      if (opts.refresh) out.refresh = true;
    }
    if (opts.provider !== undefined) {
      if (typeof opts.provider !== "string") throw new Error("Choose a valid model provider.");
      const provider = opts.provider.trim();
      if (!provider || provider.length > PROVIDER_LIMITS.id || /[\u0000-\u001f\u007f]/.test(provider)) {
        throw new Error("Choose a valid model provider.");
      }
      out.provider = provider;
    }
    return Object.keys(out).length ? [out] : [];
  }
  if (method === "setBackgroundSync") {
    const kind = args[0];
    if (kind !== "mcp" && kind !== "mac" && kind !== "composio") throw new Error("Choose mcp, mac or composio for background sync.");
    const id = typeof args[1] === "string" ? args[1].trim() : "";
    if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) throw new Error("Name the connector for background sync.");
    const setting = args[2] === "allow" || args[2] === "deny" ? args[2] : null;
    if (!setting) throw new Error("Choose allow or deny for background sync.");
    return [kind, id, setting];
  }
  if (method === "setSourceRecordTypes") {
    const kind = args[0];
    if (kind !== "mcp" && kind !== "composio" && kind !== "mac") throw new Error("Choose mcp, mac or composio for record types.");
    const id = typeof args[1] === "string" ? args[1].trim() : "";
    if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) throw new Error("Name the connector for record types.");
    return [kind, id, normalizeRecordTypes(args[2]) ?? null];
  }
  if (method === "proactiveTraces") {
    const botId = clean(args[0]) && args[0].length <= 200 ? args[0] : null;
    if (!botId) throw new Error("Choose a bot.");
    const raw = args[1];
    if (raw === undefined || raw === null) return [botId, {}];
    if (!plain(raw)) throw new Error("Give trace filters as an object.");
    const out = {};
    for (const key of ["runId", "itemId", "cardId", "chatId", "query", "topic", "date", "outcome"]) {
      if (raw[key] !== undefined && raw[key] !== null) {
        if (typeof raw[key] !== "string" || raw[key].length > 200 || /[\u0000-\u001f]/.test(raw[key])) throw new Error("Invalid trace filter: " + key + ".");
        out[key] = raw[key];
      }
    }
    for (const key of ["since", "until"]) {
      if (raw[key] !== undefined && raw[key] !== null) {
        if (typeof raw[key] === "number" && Number.isFinite(raw[key])) out[key] = raw[key];
        else if (typeof raw[key] === "string" && raw[key].length <= 64 && !/[\u0000-\u001f]/.test(raw[key])) out[key] = raw[key];
        else throw new Error("Invalid trace time filter: " + key + ".");
      }
    }
    if (raw.limit !== undefined && raw.limit !== null) {
      if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 50) throw new Error("Choose a trace limit from 1 to 50.");
      out.limit = raw.limit;
    }
    return [botId, out];
  }
  if (method === "proactiveTrace") {
    const botId = clean(args[0]) && args[0].length <= 200 ? args[0] : null;
    const runId = clean(args[1]) && args[1].length <= 200 ? args[1] : null;
    if (!botId || !runId) throw new Error("Choose a bot and proactive run.");
    return [botId, runId];
  }
  return nodeArgs(method, args) ?? fileArgs(method, args) ?? pluginArgs(method, args) ?? marketArgs(method, args) ?? marketV2Args(method, args) ?? recipeMarketArgs(method, args) ?? catalogArgs(method, args) ?? mcpAppArgs(method, args) ?? claudeArtifactArgs(method, args) ?? imageArgs(method, args) ?? upkeepArgs(method, args) ?? goalArgs(method, args) ?? continuityMemoryArgs(method, args) ?? memoryImportArgs(method, args) ?? peopleArgs(method, args) ?? simulatorArgs(method, args) ?? providerArgs(method, args) ?? appUpdateArgs(method, args) ?? projectArtifactArgs(method, args) ?? notebookArgs(method, args) ?? channelWorkArgs(method, args) ?? guestArgs(method, args) ?? jobArgs(method, args) ?? coordinatorArgs(method, args) ?? decisionArgs(method, args) ?? routerArgs(method, args) ?? pipelineArgs(method, args) ?? spaceArgs(method, args) ?? args;
}

/**
 * The node host calls ("node-remote-v1"), cut to the shapes desktop/node-host.mjs and node-convert.mjs
 * read: short names and ids, one of the four exec modes, a rule's pattern and bot, and a conversion's
 * plain choices. The computer checks each again. Null for any other call; `resetVault` takes nothing.
 */
const EXEC_MODES = ["deny", "allowlist", "ask", "full"];
export function nodeArgs(method, args) {
  if (method === "resetVault") return [];
  if (!NODE_METHODS.includes(method)) return null;
  const first = args[0];
  const name = (value, sentence) => (typeof value === "string" && value.trim() && value.trim().length <= 80 && !/[\u0000-\u001f]/.test(value) ? value.trim() : refuse(sentence));
  const id = (value, sentence) => (clean(value) && value.length <= 200 ? value : refuse(sentence));
  switch (method) {
    case "nodeStatus":
    case "nodeDisconnect":
    case "nodeConvertInspect":
    case "nodeConvertStatus":
      return [];
    case "nodeSetup": {
      const given = typeof first === "string" ? first : plain(first) ? first.name : undefined;
      return given === undefined || given === null || given === "" ? [{}] : [{ name: name(given, "Give this node host a name of up to 80 characters.") }];
    }
    case "nodeRename":
      return [name(first, "Give this node host a name of up to 80 characters.")];
    case "nodePause":
    case "nodeSetWholeComputer":
      if (typeof first !== "boolean") refuse("Choose on or off.");
      return [first];
    case "nodeSetExecMode":
      if (!EXEC_MODES.includes(first)) refuse("Choose deny, allowlist, ask or full.");
      return [first];
    case "nodeAddAllowlistRule": {
      if (!plain(first) || typeof first.pattern !== "string" || !first.pattern.trim() || first.pattern.length > 240) refuse("Give the rule a command pattern of up to 240 characters.");
      const botId = first.botId === undefined || first.botId === null ? undefined : id(first.botId, "Choose a bot for the rule.").slice(0, 160);
      return [{ pattern: first.pattern, ...(botId !== undefined && { botId }) }];
    }
    case "nodeRemoveAllowlistRule":
    case "nodeRevokeGrant":
      // No id takes them all away, as the window's "Remove all" and "Revoke all" do.
      return first === undefined || first === null ? [] : [id(first, "That no longer exists.")];
    case "nodeAuditLog":
      return first === undefined || first === null ? [] : [Number.isInteger(first) && first >= 1 && first <= 1000 ? first : refuse("Choose 1 to 1,000 entries.")];
    case "nodeShareProject":
      if (args[1] !== undefined && typeof args[1] !== "boolean") refuse("Choose on or off.");
      return [id(first, "Choose a project."), args[1] !== false];
    case "nodeConvertUndo": {
      const snapshotId = typeof first === "string" ? first : plain(first) ? first.snapshotId : undefined;
      return snapshotId === undefined || snapshotId === null ? [{}] : [{ snapshotId: id(snapshotId, "That snapshot no longer exists.") }];
    }
    case "nodeConvertPlan":
    case "nodeConvertRun":
      return [convertInput(first)];
    default:
      return null;
  }
}

/**
 * A conversion's choices as the wizard sends them (desktop/node-convert.mjs reads `nodeName`, `jobId`, `resume`,
 * `sameForAll`, `botActions`, `sharedProjects`, `confirmDelete` and `requireConfirmation`, and checks each).
 * Here: a plain object of bounded size with those keys only, as JSON, so nothing but data reaches the computer.
 */
const CONVERT_KEYS = ["nodeName", "jobId", "resume", "sameForAll", "botActions", "sharedProjects", "confirmDelete", "requireConfirmation"];
function convertInput(value) {
  if (value === undefined || value === null) return {};
  if (!plain(value) || Object.keys(value).some((key) => !CONVERT_KEYS.includes(key))) refuse("Check the conversion choices.");
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    refuse("Check the conversion choices.");
  }
  if (text.length > 64 * 1024) refuse("Those conversion choices are too large.");
  return JSON.parse(text);
}

/** The calls of "marketplace-v2-v1", cut to their shape: a listing id, or a review's token and the choices made in it. */
function marketV2Args(method, args) {
  if (!MARKET_V2_METHODS.includes(method)) return null;
  if (method === "market.catalog") return [];
  const [first, options] = args;
  if (!pluginText(first, PLUGIN_LIMITS.id)) refuse("Choose a listing from the marketplace.");
  if (!method.endsWith("Install")) return [first];
  const given = plain(options) ? options : {};
  const out = {};
  const names = (value, what) => (Array.isArray(value) && value.length <= PLUGIN_LIMITS.bots && value.every((item) => pluginText(item, 200)) ? [...value] : refuse("Choose the " + what + "."));
  if (given.bots !== undefined) out.bots = given.bots === "all" ? "all" : names(given.bots, "bots");
  if (given.replace !== undefined) out.replace = names(given.replace, "skills to replace");
  if (given.routines !== undefined) out.routines = names(given.routines, "routines to keep");
  if (given.commit !== undefined) out.commit = typeof given.commit === "string" && /^[a-f0-9]{40}$/.test(given.commit) ? given.commit : refuse("Review it again.");
  if (given.name !== undefined) out.name = pluginText(given.name, 48) ? given.name : refuse("Give the bot a name of up to 48 characters.");
  return [first, out];
}

const RECIPE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,47}$/;
const RECIPE_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;

/** Signed Marketplace A2UI recipe calls ("a2ui-recipes-market-v1"), validated to their exact shapes. */
function recipeMarketArgs(method, args) {
  if (!RECIPE_MARKET_METHODS.includes(method)) return null;
  if (method === "market.recipeList") {
    const opts = plain(args[0]) ? args[0] : {};
    const out = {};
    if (opts.refresh !== undefined) out.refresh = opts.refresh === true;
    if (opts.clientCatalogVersion !== undefined) {
      if (!whole(opts.clientCatalogVersion, 1, 1000)) refuse("Invalid catalog version.");
      out.clientCatalogVersion = opts.clientCatalogVersion;
    }
    return [out];
  }
  if (method === "market.recipePreview") {
    const [id, versionOrOpts] = args;
    if (typeof id !== "string" || !RECIPE_ID_PATTERN.test(id)) refuse("Choose a recipe from the marketplace.");
    if (versionOrOpts === undefined || versionOrOpts === null) return [id, {}];
    if (typeof versionOrOpts === "string") {
      if (!RECIPE_SEMVER_PATTERN.test(versionOrOpts)) refuse("Choose a valid recipe version.");
      return [id, { version: versionOrOpts }];
    }
    if (!plain(versionOrOpts)) refuse("Check the recipe preview request.");
    const out = {};
    if (versionOrOpts.version !== undefined) {
      if (typeof versionOrOpts.version !== "string" || !RECIPE_SEMVER_PATTERN.test(versionOrOpts.version)) {
        refuse("Choose a valid recipe version.");
      }
      out.version = versionOrOpts.version;
    }
    if (versionOrOpts.clientCatalogVersion !== undefined) {
      if (!whole(versionOrOpts.clientCatalogVersion, 1, 1000)) refuse("Invalid catalog version.");
      out.clientCatalogVersion = versionOrOpts.clientCatalogVersion;
    }
    return [id, out];
  }
  if (method === "market.recipeInstall") {
    const [token, options] = args;
    if (typeof token !== "string" || !/^rvw_[A-Za-z0-9_-]{8,120}$/.test(token)) {
      refuse("Preview the recipe again before installing.");
    }
    const given = plain(options) ? options : {};
    const out = {};
    if (given.expectedHostId !== undefined) {
      if (!pluginText(given.expectedHostId, 128)) refuse("Invalid target host.");
      out.expectedHostId = given.expectedHostId;
    }
    return [token, out];
  }
  if (method === "market.recipeUninstall") {
    const [id] = args;
    if (typeof id !== "string" || !RECIPE_ID_PATTERN.test(id)) refuse("Choose an installed recipe to remove.");
    return [id];
  }
  return null;
}

/** Claude artifact calls ("claude-artifacts-v1"), validated to their exact shapes. */
function claudeArtifactArgs(method, args) {
  if (!CLAUDE_ARTIFACT_METHODS.includes(method)) return null;
  switch (method) {
    case "claudeArtifacts.status":
      return args[0] === true ? [true] : [];
    case "claudeArtifacts.setModel":
      if (typeof args[0] !== "string" || !["haiku", "sonnet", "opus"].includes(args[0])) refuse("Choose haiku, sonnet, or opus.");
      return [args[0]];
    case "claudeArtifacts.setBotApproval":
      if (!clean(args[0]) || typeof args[1] !== "boolean") refuse("Choose a bot and on or off.");
      return [args[0], args[1]];
    case "claudeArtifacts.revokeBotApproval":
      if (!clean(args[0])) refuse("Choose a bot.");
      return [args[0]];
    default:
      return null;
  }
}

const IMAGE_PROVIDERS = ["openai", "chatgpt", "foundry", "gemini", "fal", "compatible", "a1111", "comfyui"];
const IMAGE_KEYED = ["openai", "gemini", "fal", "compatible"];
const IMAGE_ASPECTS = ["1:1", "3:2", "2:3", "16:9", "9:16"];
/** A map of image provider ids to a text (or null, to clear it), at most `max` long. */
function imageMap(value, ids, max) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("Give the providers as a map.");
  const out = {};
  for (const [id, text] of Object.entries(value)) {
    if (!ids.includes(id)) refuse("Unknown image provider.");
    if (text !== null && (typeof text !== "string" || text.length > max)) refuse("Each value is a text of at most " + max + " characters, or null.");
    out[id] = text;
  }
  return out;
}

/** Image generation calls ("image-gen-v1"), validated to their exact shapes. The computer checks each value again. */
function imageArgs(method, args) {
  if (!IMAGE_METHODS.includes(method)) return null;
  switch (method) {
    case "images.settings":
      return args[0] === true ? [true] : [];
    case "images.set": {
      const patch = args[0];
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) refuse("Give the image settings to change.");
      for (const key of Object.keys(patch)) if (!["provider", "aspect", "models", "servers", "foundryRoute"].includes(key)) refuse("Image settings don't take that.");
      const out = {};
      if ("provider" in patch) {
        if (patch.provider !== null && !IMAGE_PROVIDERS.includes(patch.provider)) refuse("Choose an image provider.");
        out.provider = patch.provider;
      }
      if ("aspect" in patch) {
        if (!IMAGE_ASPECTS.includes(patch.aspect)) refuse("Choose a shape.");
        out.aspect = patch.aspect;
      }
      if ("foundryRoute" in patch) {
        if (!["auto", "images", "mai"].includes(patch.foundryRoute)) refuse("Choose auto, images or mai.");
        out.foundryRoute = patch.foundryRoute;
      }
      const models = imageMap(patch.models, IMAGE_PROVIDERS, 160);
      if (models) out.models = models;
      const servers = imageMap(patch.servers, ["compatible", "a1111", "comfyui"], 300);
      if (servers) out.servers = servers;
      return [out];
    }
    case "images.setKey":
      // The key is an argument inside the sealed session; nothing logs it and no answer holds it.
      if (!IMAGE_KEYED.includes(args[0])) refuse("That provider takes no key here.");
      if (args[1] !== null && (typeof args[1] !== "string" || !args[1].trim() || args[1].length > 8000)) refuse("Paste the key, or remove it.");
      return [args[0], args[1]];
    case "images.test":
      return [];
    case "images.retry":
      if (!clean(args[0]) || !clean(args[1]) || !clean(args[2])) refuse("Choose the picture to make again.");
      return [args[0], args[1], args[2]];
    default:
      return null;
  }
}

/** Background continuity upkeep inspector calls ("upkeep-v1"), validated to bounded shapes. */
function upkeepArgs(method, args) {
  if (!UPKEEP_METHODS.includes(method)) return null;
  const optId = (value) => {
    if (value == null || value === "") return null;
    if (typeof value !== "string" || value.trim().length > 160 || /[\r\n\0]/.test(value)) refuse("Invalid id.");
    return value.trim();
  };
  switch (method) {
    case "upkeepRuns": {
      const botId = optId(args[0]);
      const rawLimit = args[1];
      if (rawLimit !== undefined && rawLimit !== null) {
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) refuse("Limit must be an integer between 1 and 200.");
        return [botId, rawLimit];
      }
      return botId ? [botId] : [];
    }
    case "upkeepUndo": {
      const promoteId = optId(args[0]);
      if (!promoteId) refuse("Give the promoteId to undo.");
      return [promoteId];
    }
    case "upkeepStop": {
      const botId = optId(args[0]);
      return botId ? [botId] : [];
    }
    default:
      return null;
  }
}

/** Goal workspace, progress log, Goal Briefing Letter and owner-only lead calls ("goal-workspaces-v1"). */
function goalArgs(method, args) {
  if (!GOAL_METHODS.includes(method)) return null;
  const utf8Bytes = (text) => new TextEncoder().encode(text).byteLength;
  const reqId = (value, label) => {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 160 || /[\r\n\0]/.test(value)) {
      refuse(`Choose a ${label}.`);
    }
    return value.trim();
  };
  const optId = (value, label) => {
    if (value === undefined || value === null || value === "") return undefined;
    return reqId(value, label);
  };
  switch (method) {
    case "goalCreate": {
      const data = args[0];
      if (!data || typeof data !== "object" || Array.isArray(data)) refuse("Give the goal details.");
      if (typeof data.title !== "string" || !data.title.trim() || data.title.trim().length > 200 || data.title.includes("\0")) {
        refuse("Give the goal a title (up to 200 characters).");
      }
      const out = { title: data.title.trim() };
      if (data.body !== undefined) {
        if (typeof data.body !== "string" || data.body.length > 4000 || data.body.includes("\0")) refuse("Goal notes must be up to 4,000 characters.");
        out.body = data.body;
      }
      if (data.category !== undefined) {
        if (typeof data.category !== "string" || data.category.length > 80 || /[\r\n\0]/.test(data.category)) refuse("Goal category must be up to 80 characters.");
        out.category = data.category.trim();
      }
      if (data.botId !== undefined) out.botId = optId(data.botId, "bot");
      if (data.spaceId !== undefined) out.spaceId = optId(data.spaceId, "space");
      if (data.parentGoalId !== undefined) out.parentGoalId = optId(data.parentGoalId, "parent goal");
      if (data.notToday !== undefined) out.notToday = data.notToday === true;
      if (data.links !== undefined) {
        if (!Array.isArray(data.links) || data.links.length > 20) refuse("A goal may carry up to 20 links.");
        out.links = data.links
          .filter((l) => l && typeof l === "object" && typeof l.url === "string" && l.url.length <= 2000 && !l.url.includes("\0"))
          .map((l) => ({ label: typeof l.label === "string" ? l.label.slice(0, 120) : "", url: l.url }));
      }
      if (data.linkedRoutineIds !== undefined) {
        if (!Array.isArray(data.linkedRoutineIds) || data.linkedRoutineIds.length > 20) refuse("A goal may link up to 20 routines.");
        out.linkedRoutineIds = data.linkedRoutineIds.map((r) => reqId(r, "routine"));
      }
      return [out];
    }
    case "goalRead": {
      const goalId = reqId(args[0], "goal");
      const raw = args[1];
      if (raw === undefined || raw === null) return [goalId];
      if (typeof raw !== "object" || Array.isArray(raw)) refuse("Invalid goal read options.");
      const out = {};
      if (raw.progressLimit !== undefined) {
        if (!Number.isInteger(raw.progressLimit) || raw.progressLimit < 1 || raw.progressLimit > 200) refuse("progressLimit must be 1 to 200.");
        out.progressLimit = raw.progressLimit;
      }
      const briefLimit = raw.briefLimit !== undefined ? raw.briefLimit : raw.briefsLimit;
      if (briefLimit !== undefined) {
        if (!Number.isInteger(briefLimit) || briefLimit < 1 || briefLimit > 20) refuse("briefLimit must be 1 to 20.");
        out.briefLimit = briefLimit;
      }
      if (raw.includeBriefContent !== undefined) out.includeBriefContent = raw.includeBriefContent === true;
      else if (raw.includeBriefText !== undefined) out.includeBriefContent = raw.includeBriefText === true;
      if (raw.includeArchivedBriefs !== undefined) out.includeArchivedBriefs = raw.includeArchivedBriefs === true;
      if (raw.notesLimit !== undefined) {
        if (!Number.isInteger(raw.notesLimit) || raw.notesLimit < 1 || raw.notesLimit > 200) refuse("notesLimit must be 1 to 200.");
        out.notesLimit = raw.notesLimit;
      }
      if (raw.includeNoteContent !== undefined) out.includeNoteContent = raw.includeNoteContent === true;
      if (raw.filesLimit !== undefined) {
        if (!Number.isInteger(raw.filesLimit) || raw.filesLimit < 1 || raw.filesLimit > 200) refuse("filesLimit must be 1 to 200.");
        out.filesLimit = raw.filesLimit;
      }
      return [goalId, out];
    }
    case "goalProgressAdd": {
      const goalId = reqId(args[0], "goal");
      const raw = typeof args[1] === "string" ? { text: args[1] } : args[1];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Give a progress update.");
      if (typeof raw.text !== "string" || !raw.text.trim() || raw.text.length > 4000 || raw.text.includes("\0")) {
        refuse("Progress text must be 1 to 4,000 characters.");
      }
      const out = { text: raw.text.trim() };
      if (raw.tags !== undefined) {
        if (!Array.isArray(raw.tags) || raw.tags.length > 20) refuse("Up to 20 tags are allowed.");
        out.tags = raw.tags.filter((t) => typeof t === "string" && t.trim() && t.length <= 60).map((t) => t.trim());
      }
      if (raw.evidence !== undefined && typeof raw.evidence === "object" && !Array.isArray(raw.evidence)) {
        out.evidence = {};
        if (typeof raw.evidence.chatId === "string" && raw.evidence.chatId.length <= 160) out.evidence.chatId = raw.evidence.chatId;
        if (typeof raw.evidence.msgId === "string" && raw.evidence.msgId.length <= 160) out.evidence.msgId = raw.evidence.msgId;
        if (typeof raw.evidence.quote === "string" && raw.evidence.quote.length <= 500) out.evidence.quote = raw.evidence.quote;
      }
      return [goalId, out];
    }
    case "goalDocSave": {
      const goalId = reqId(args[0], "goal");
      if (typeof args[1] !== "string" || args[1].includes("\0") || utf8Bytes(args[1]) > 16 * 1024) {
        refuse("GOAL.md must be up to 16 KiB.");
      }
      return [goalId, args[1]];
    }
    case "goalNoteSave": {
      const goalId = reqId(args[0], "goal");
      const relPath = args[1];
      if (typeof relPath !== "string" || !relPath.trim() || relPath.length > 200 || relPath.includes("\0") || relPath.includes("..") || relPath.startsWith("/")) {
        refuse("Choose a valid note path.");
      }
      if (typeof args[2] !== "string" || args[2].includes("\0") || utf8Bytes(args[2]) > 256 * 1024) {
        refuse("A goal note must be up to 256 KiB.");
      }
      return [goalId, relPath.trim(), args[2]];
    }
    case "goalLetterRead": {
      const goalId = reqId(args[0], "goal");
      const date = args[1];
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) refuse("Choose a letter date (YYYY-MM-DD).");
      const read = args[2] === undefined ? true : args[2] === true;
      return [goalId, date, read];
    }
    case "goalLeads": {
      const botId = optId(args[0], "bot");
      const includeResolved = args[1] === true;
      return [botId ?? null, includeResolved];
    }
    case "goalLeadRespond": {
      const botId = reqId(args[0], "bot");
      const leadId = reqId(args[1], "lead");
      const decision = args[2];
      if (decision !== "convert" && decision !== "dismiss") refuse("Choose convert or dismiss.");
      const opts = args[3] && typeof args[3] === "object" && !Array.isArray(args[3]) ? args[3] : {};
      const cleanOpts = {};
      if (typeof opts.title === "string" && opts.title.trim() && opts.title.length <= 200) cleanOpts.title = opts.title.trim();
      if (typeof opts.body === "string" && opts.body.length <= 4000) cleanOpts.body = opts.body;
      if (typeof opts.category === "string" && opts.category.length <= 80) cleanOpts.category = opts.category.trim();
      if (typeof opts.parentGoalId === "string" && opts.parentGoalId.trim()) cleanOpts.parentGoalId = reqId(opts.parentGoalId, "parent goal");
      return [botId, leadId, decision, cleanOpts];
    }
    default:
      return null;
  }
}

/** Tiered personal continuity memory calls ("continuity-v1"), validated to bounded shapes. */
function continuityMemoryArgs(method, args) {
  if (!CONTINUITY_MEMORY_METHODS.includes(method)) return null;
  const KINDS = new Set(["world", "experience", "opinion", "rule", "reflection", "episode", "person"]);
  const reqId = (value, label = "id") => {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 160 || /[\r\n\0]/.test(value)) refuse(`Invalid ${label}.`);
    return value.trim();
  };
  const optString = (value, max = 400) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || value.length > max || /[\0]/.test(value)) refuse("Invalid text value.");
    return value;
  };
  const optKind = (value) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !KINDS.has(value)) refuse("Invalid memory kind.");
    return value;
  };
  const optDate = (value) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || value.length > 40 || /[\r\n\0]/.test(value)) refuse("Invalid date filter.");
    return value.trim();
  };
  const optLimit = (value, max) => {
    if (value === undefined || value === null) return undefined;
    if (!Number.isInteger(value) || value < 1 || value > max) refuse(`Limit must be an integer between 1 and ${max}.`);
    return value;
  };
  const botId = reqId(args[0], "botId");
  switch (method) {
    case "botMemoryHistory": {
      const raw = args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      const opts = {};
      const query = optString(raw.query, 400);
      if (query !== undefined) opts.query = query;
      const kind = optKind(raw.kind);
      if (kind) opts.kind = kind;
      if (typeof raw.includeForgotten === "boolean") opts.includeForgotten = raw.includeForgotten;
      if (typeof raw.includeDaily === "boolean") opts.includeDaily = raw.includeDaily;
      if (typeof raw.includeSuperseded === "boolean") opts.includeSuperseded = raw.includeSuperseded;
      const limit = optLimit(raw.limit, 500);
      if (limit !== undefined) opts.limit = limit;
      return [botId, opts];
    }
    case "botMemorySearch": {
      const raw = args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      const opts = {};
      const query = optString(raw.query, 400);
      if (query !== undefined) opts.query = query;
      const kind = optKind(raw.kind);
      if (kind) opts.kind = kind;
      const since = optDate(raw.since);
      if (since) opts.since = since;
      const until = optDate(raw.until);
      if (until) opts.until = until;
      if (raw.includeDaily === false) opts.includeDaily = false;
      else if (raw.includeDaily === true) opts.includeDaily = true;
      const limit = optLimit(raw.limit, 100);
      if (limit !== undefined) opts.limit = limit;
      return [botId, opts];
    }
    case "botMemoryExplain": {
      const raw = args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      const opts = {};
      if (raw.id !== undefined && raw.id !== null && raw.id !== "") opts.id = reqId(raw.id, "entryId");
      const query = optString(raw.query, 400);
      if (query !== undefined) opts.query = query;
      const limit = optLimit(raw.limit, 25);
      if (limit !== undefined) opts.limit = limit;
      return [botId, opts];
    }
    case "botMemoryForget":
    case "botMemoryUndoForget":
      return [botId, reqId(args[1], "entryId")];
    case "botMemoryErase": {
      const raw = args[1];
      if (typeof raw === "string") return [botId, reqId(raw, "entryId")];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Specify an entry id or text to erase.");
      const target = {};
      if (raw.id !== undefined && raw.id !== null && raw.id !== "") target.id = reqId(raw.id, "entryId");
      const text = optString(raw.text, 600);
      if (text !== undefined) target.text = text;
      if (!target.id && !target.text) refuse("Specify an entry id or text to erase.");
      if (raw.confirm === true) target.confirm = true;
      return [botId, target];
    }
    case "setBotContinuityShare": {
      const share = args[1];
      if (share === null || share === undefined || share === "" || share === "default") return [botId, null];
      if (share !== "on" && share !== "off") refuse("Continuity sharing must be on, off, or default.");
      return [botId, share];
    }
    default:
      return null;
  }
}

/** Memory import calls ("memory-import-v1"), strictly validated and never accepting remote host file paths. */
function memoryImportArgs(method, args) {
  if (!MEMORY_IMPORT_METHODS.includes(method)) return null;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const IMPORT_ID = /^imp_[A-Za-z0-9_-]{8,64}$/;
  const ZIP_PROVIDERS = new Set(["auto", "chatgpt", "claude", "gemini"]);
  const MAX_SUMMARY = 256 * 1024;
  const MAX_B64_CHUNK = Math.ceil((4 * 1024 * 1024) / 3) * 4 + 4;
  const reqId = (value, label = "id") => {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 160 || /[\r\n\0]/.test(value)) refuse(`Invalid ${label}.`);
    return value.trim();
  };
  const botId = reqId(args[0], "botId");
  switch (method) {
    case "botMemoryImportConnectors":
      return [botId];
    case "botMemoryImportUploadChunk": {
      const raw = args[1];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Invalid upload chunk.");
      const uploadId = typeof raw.uploadId === "string" ? raw.uploadId.trim() : "";
      if (!UUID.test(uploadId)) refuse("Upload id must be a UUID.");
      const name = typeof raw.name === "string" && raw.name.trim() && raw.name.length <= 160 && !/[\r\n\0]/.test(raw.name) ? raw.name.trim() : refuse("Invalid archive filename.");
      if (!Number.isInteger(raw.offset) || raw.offset < 0 || raw.offset > 100 * 1024 * 1024) refuse("Invalid upload offset.");
      if (typeof raw.data !== "string" || raw.data.length > MAX_B64_CHUNK || !/^[A-Za-z0-9+/=_-]*$/.test(raw.data)) refuse("Invalid upload chunk data.");
      return [botId, { uploadId, name, offset: raw.offset, data: raw.data, last: raw.last === true }];
    }
    case "botMemoryImportParse": {
      const raw = args[1];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Give an import source to parse.");
      const operationId =
        raw.operationId === undefined
          ? undefined
          : typeof raw.operationId === "string" && UUID.test(raw.operationId.trim())
            ? raw.operationId.trim()
            : refuse("Invalid operation id.");
      const background = raw.background === true ? true : undefined;
      const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
      if (mode === "summary") {
        if (typeof raw.text !== "string" || !raw.text.trim() || raw.text.length > MAX_SUMMARY || raw.text.includes("\0")) {
          refuse("Paste a summary up to 256 KiB.");
        }
        const filename = typeof raw.filename === "string" && raw.filename.trim() && raw.filename.length <= 160 && !/[\r\n\0]/.test(raw.filename) ? raw.filename.trim() : undefined;
        return [botId, { mode: "summary", text: raw.text, ...(filename && { filename }), ...(operationId && { operationId }), ...(background && { background: true }) }];
      }
      if (mode === "zip") {
        // Never accept arbitrary host filesystem paths over the Link; only staged uploadIds are allowed.
        const uploadId = typeof raw.uploadId === "string" ? raw.uploadId.trim() : "";
        if (!UUID.test(uploadId)) refuse("Upload a ZIP archive first.");
        const provider = typeof raw.provider === "string" && ZIP_PROVIDERS.has(raw.provider.trim().toLowerCase()) ? raw.provider.trim().toLowerCase() : "auto";
        return [botId, { mode: "zip", uploadId, provider, ...(operationId && { operationId }), ...(background && { background: true }) }];
      }
      if (mode === "connectors") {
        const days = raw.days === undefined ? 30 : Number.isInteger(raw.days) && raw.days >= 1 && raw.days <= 30 ? raw.days : refuse("Connector scan window must be 1 to 30 days.");
        return [botId, { mode: "connectors", days, ...(operationId && { operationId }), ...(background && { background: true }) }];
      }
      refuse("Choose summary, zip, or connectors import mode.");
      return null;
    }
    case "botMemoryImportStatus": {
      const operationId = typeof args[1] === "string" ? args[1].trim() : "";
      if (!UUID.test(operationId)) refuse("Invalid operation id.");
      return [botId, operationId];
    }
    case "botMemoryImportConfirm": {
      const importId = typeof args[1] === "string" ? args[1].trim() : "";
      if (!IMPORT_ID.test(importId)) refuse("Invalid import session id.");
      if (!Array.isArray(args[2]) || args[2].length > 200) refuse("Give up to 200 candidate ids to keep.");
      const acceptedIds = [];
      for (const item of args[2]) {
        if (typeof item !== "string" || !item.trim() || item.length > 64 || /[\r\n\0]/.test(item)) refuse("Invalid candidate id.");
        acceptedIds.push(item.trim());
      }
      return [botId, importId, acceptedIds];
    }
    case "botMemoryImportCancel": {
      const targetId = typeof args[1] === "string" ? args[1].trim() : "";
      if (!IMPORT_ID.test(targetId) && !UUID.test(targetId)) refuse("Invalid import or upload id.");
      return [botId, targetId];
    }
    default:
      return null;
  }
}

/** Owner relationships graph calls ("people-graph-v1"), validated to bounded shapes. */
function peopleArgs(method, args) {
  if (!PEOPLE_GRAPH_METHODS.includes(method)) return null;
  const optString = (v, max) => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" || v.length > max) refuse(`Value must be a string up to ${max} characters.`);
    return v;
  };
  const reqSlug = (v, label = "slug") => {
    if (typeof v !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(v.trim().toLowerCase())) {
      refuse(`Invalid ${label}.`);
    }
    return v.trim().toLowerCase();
  };
  const optKind = (v, allowAll = false) => {
    if (v === undefined || v === null || v === "") return undefined;
    const k = String(v).trim().toLowerCase();
    if (k === "person" || k === "group" || (allowAll && k === "all")) return k;
    refuse('Kind must be "person" or "group".');
  };
  const optLimit = (v, max = 100) => {
    if (v === undefined || v === null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > max) refuse(`Limit must be between 1 and ${max}.`);
    return Math.floor(n);
  };
  switch (method) {
    case "peopleList": {
      const raw = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
      const opts = {};
      const kind = optKind(raw.kind, true);
      if (kind) opts.kind = kind;
      const query = optString(raw.query, 200);
      if (query !== undefined) opts.query = query;
      if (raw.botId !== undefined && raw.botId !== null && raw.botId !== "") {
        if (typeof raw.botId !== "string" || !/^[\w-]{1,80}$/.test(raw.botId.trim())) refuse("Invalid botId.");
        opts.botId = raw.botId.trim();
      }
      return [opts];
    }
    case "peopleRead":
      return [optKind(args[0]) ?? "person", reqSlug(args[1])];
    case "peopleDelete": {
      const out = [optKind(args[0]) ?? "person", reqSlug(args[1])];
      if (args[2] && typeof args[2] === "object" && !Array.isArray(args[2]) && args[2].botId !== undefined && args[2].botId !== null && args[2].botId !== "") {
        if (typeof args[2].botId !== "string" || !/^[\w-]{1,80}$/.test(args[2].botId.trim())) refuse("Invalid botId.");
        out.push({ botId: args[2].botId.trim() });
      }
      return out;
    }
    case "peopleSearch": {
      const raw = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
      const opts = {};
      const query = optString(raw.query, 400);
      if (query !== undefined) opts.query = query;
      const kind = optKind(raw.kind, true);
      if (kind) opts.kind = kind;
      const limit = optLimit(raw.limit, 50);
      if (limit !== undefined) opts.limit = limit;
      return [opts];
    }
    case "peopleSave": {
      const raw = args[0];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Provide person or group details to save.");
      const out = { kind: optKind(raw.kind) ?? "person" };
      if (raw.slug !== undefined && raw.slug !== null && raw.slug !== "") out.slug = reqSlug(raw.slug);
      const name = optString(raw.name, 120);
      if (name !== undefined) out.name = name;
      if (raw.aliases !== undefined) {
        if (!Array.isArray(raw.aliases) || raw.aliases.length > 24) refuse("Aliases must be an array of up to 24 strings.");
        out.aliases = raw.aliases.map((a) => optString(a, 80) ?? "");
      }
      const relation = optString(raw.relation, 80);
      if (relation !== undefined) out.relation = relation;
      if (raw.isChild !== undefined) out.isChild = raw.isChild === true;
      const summary = optString(raw.summary, 120);
      if (summary !== undefined) out.summary = summary;
      const fact = optString(raw.fact, 600);
      if (fact !== undefined) out.fact = fact;
      const replaces = optString(raw.replaces, 600);
      if (replaces !== undefined) out.replaces = replaces;
      if (raw.confidence !== undefined && raw.confidence !== null) {
        const c = Number(raw.confidence);
        if (!Number.isFinite(c) || c < 0 || c > 1) refuse("Confidence must be between 0 and 1.");
        out.confidence = c;
      }
      if (raw.sensitivity !== undefined && raw.sensitivity !== null && raw.sensitivity !== "") {
        if (raw.sensitivity !== "normal" && raw.sensitivity !== "sensitive") refuse("Invalid sensitivity.");
        out.sensitivity = raw.sensitivity;
      }
      if (raw.botId !== undefined && raw.botId !== null && raw.botId !== "") {
        if (typeof raw.botId !== "string" || !/^[\w-]{1,80}$/.test(raw.botId.trim())) refuse("Invalid botId.");
        out.botId = raw.botId.trim();
      }
      if (raw.bots !== undefined) {
        if (!Array.isArray(raw.bots) || raw.bots.length > 64) refuse("Invalid bots list.");
        out.bots = raw.bots.map((b) => {
          if (typeof b !== "string" || !/^[\w-]{1,80}$/.test(b.trim())) refuse("Invalid bot id.");
          return b.trim();
        });
      }
      return [out];
    }
    case "peopleMerge": {
      const raw = args[0];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Provide sourceSlug and targetSlug.");
      const out = { kind: optKind(raw.kind) ?? "person", sourceSlug: reqSlug(raw.sourceSlug, "sourceSlug"), targetSlug: reqSlug(raw.targetSlug, "targetSlug") };
      for (const field of ["botId", "sourceBotId", "targetBotId"]) {
        if (raw[field] !== undefined && raw[field] !== null && raw[field] !== "") {
          if (typeof raw[field] !== "string" || !/^[\w-]{1,80}$/.test(raw[field].trim())) refuse(`Invalid ${field}.`);
          out[field] = raw[field].trim();
        }
      }
      return [out];
    }
    case "peopleForgetFact": {
      const id = args[0];
      if (typeof id !== "string" || !id.trim() || id.trim().length > 120 || /[\r\n\0]/.test(id)) refuse("Invalid entryId.");
      return [id.trim()];
    }
    case "peopleErase": {
      const raw = args[0];
      if (typeof raw === "string") {
        if (!raw.trim() || raw.trim().length > 120 || /[\r\n\0]/.test(raw)) refuse("Invalid entryId.");
        return [raw.trim()];
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Specify an entry id or kind and slug to erase.");
      if (raw.id !== undefined && raw.id !== null && raw.id !== "") {
        if (typeof raw.id !== "string" || !raw.id.trim() || raw.id.trim().length > 120 || /[\r\n\0]/.test(raw.id)) refuse("Invalid entryId.");
        return [{ id: raw.id.trim() }];
      }
      const out = { kind: optKind(raw.kind) ?? "person", slug: reqSlug(raw.slug) };
      if (raw.botId !== undefined && raw.botId !== null && raw.botId !== "") {
        if (typeof raw.botId !== "string" || !/^[\w-]{1,80}$/.test(raw.botId.trim())) refuse("Invalid botId.");
        out.botId = raw.botId.trim();
      }
      if (raw.global === true) out.global = true;
      return [out];
    }
    case "peopleExplain": {
      const raw = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
      const opts = {};
      if (raw.id !== undefined && raw.id !== null && raw.id !== "") {
        if (typeof raw.id !== "string" || !raw.id.trim() || raw.id.trim().length > 120 || /[\r\n\0]/.test(raw.id)) refuse("Invalid entryId.");
        opts.id = raw.id.trim();
      }
      const query = optString(raw.query, 400);
      if (query !== undefined) opts.query = query;
      const limit = optLimit(raw.limit, 25);
      if (limit !== undefined) opts.limit = limit;
      return [opts];
    }
    default:
      return null;
  }
}

/** External agents management calls ("external-agents-v1"), validated to bounded shapes. */
function externalAgentArgs(method, args) {
  if (!EXTERNAL_AGENT_METHODS.includes(method)) return null;
  if (holdsRef(args)) refuse("A saved credential can't be used here.");
  const BOT_GRANTS = ["view", "send", "receive", "delegate"];
  const RESOURCE_ACTIONS = {
    chats: ["read", "write"],
    projects: ["read", "write"],
    wiki: ["read", "write"],
    tasks: ["read", "write"],
    attachments: ["read", "write"],
    workflows: ["read", "run"],
  };
  const MODES = ["none", "selected", "all", "allExcept"];
  const CLIENTS = ["cli", "mcp", "sdk", "a2a", "json"];
  const PICKUPS = ["manual", "scheduled", "live"];
  const reqId = (v, what) => {
    if (typeof v !== "string" || !v.trim() || v.trim().length > 160 || /[\r\n\0]/.test(v)) refuse(`Choose a valid ${what}.`);
    return v.trim();
  };
  const cleanIds = (list, label, star = false) => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > 500) refuse(`${label} holds too many ids.`);
    const out = [];
    for (const raw of list) {
      if (typeof raw !== "string" || !raw || raw.length > 200 || /[\r\n\0]/.test(raw)) refuse(`${label} holds an invalid id.`);
      if (raw === "*" && !star) refuse(`${label} can't list "*".`);
      if (!out.includes(raw)) out.push(raw);
    }
    return out;
  };
  const cleanSelector = (sel, label) => {
    if (!plain(sel) || !within(sel, ["mode", "ids"])) refuse(`${label} must be { mode, ids }.`);
    if (!MODES.includes(sel.mode)) refuse(`${label} has an invalid mode.`);
    const ids = cleanIds(sel.ids, label);
    return sel.mode === "selected" || sel.mode === "allExcept" ? { mode: sel.mode, ids } : { mode: sel.mode, ids: [] };
  };
  const cleanPolicy = (raw, partial) => {
    if (raw === undefined || raw === null) return {};
    if (!plain(raw) || !within(raw, ["bots", "resources", "deny"])) refuse("A policy holds only bots, resources and deny.");
    const out = {};
    if (raw.bots !== undefined) {
      if (!plain(raw.bots) || !within(raw.bots, BOT_GRANTS)) refuse("Invalid bot grants.");
      out.bots = {};
      for (const grant of BOT_GRANTS) {
        if (raw.bots[grant] !== undefined) out.bots[grant] = cleanSelector(raw.bots[grant], "bots." + grant);
      }
      if (partial && !Object.keys(out.bots).length) delete out.bots;
    }
    if (raw.resources !== undefined) {
      if (!plain(raw.resources) || !within(raw.resources, Object.keys(RESOURCE_ACTIONS))) refuse("Invalid resource grants.");
      out.resources = {};
      for (const [kind, allowed] of Object.entries(RESOURCE_ACTIONS)) {
        const entry = raw.resources[kind];
        if (entry === undefined) continue;
        if (!plain(entry) || !within(entry, ["mode", "ids", "actions"])) refuse(`resources.${kind} must be { mode, ids, actions }.`);
        if (!MODES.includes(entry.mode)) refuse(`resources.${kind} has an invalid mode.`);
        const actions = entry.actions === undefined ? [] : entry.actions;
        if (!Array.isArray(actions) || actions.some((a) => !allowed.includes(a))) refuse(`resources.${kind} allows only ${allowed.join(" and ")}.`);
        const ids = cleanIds(entry.ids, "resources." + kind);
        out.resources[kind] = { mode: entry.mode, ids: entry.mode === "selected" || entry.mode === "allExcept" ? ids : [], actions: allowed.filter((a) => actions.includes(a)) };
      }
      if (partial && !Object.keys(out.resources).length) delete out.resources;
    }
    if (raw.deny !== undefined) {
      if (!plain(raw.deny) || !within(raw.deny, ["bots", "resources"])) refuse("deny holds only bots and resources.");
      const deny = {};
      if (raw.deny.bots !== undefined) {
        if (!plain(raw.deny.bots)) refuse("Invalid bot denies.");
        const entries = Object.entries(raw.deny.bots);
        if (entries.length > 500) refuse("Too many denied bots.");
        deny.bots = {};
        for (const [botId, grants] of entries) {
          cleanIds([botId], "deny.bots", true);
          if (!Array.isArray(grants) || !grants.length || grants.some((g) => g !== "*" && !BOT_GRANTS.includes(g))) refuse("Invalid denied bot grants.");
          deny.bots[botId] = grants.includes("*") ? ["*"] : BOT_GRANTS.filter((g) => grants.includes(g));
        }
      }
      if (raw.deny.resources !== undefined) {
        if (!plain(raw.deny.resources) || !within(raw.deny.resources, Object.keys(RESOURCE_ACTIONS))) refuse("Invalid resource denies.");
        deny.resources = {};
        for (const [kind, ids] of Object.entries(raw.deny.resources)) {
          const kept = cleanIds(ids, "deny.resources." + kind, true);
          if (kept.length) deny.resources[kind] = kept.includes("*") ? ["*"] : kept;
        }
      }
      out.deny = deny;
    }
    return out;
  };
  const cleanSetup = (raw) => {
    if (raw === undefined || raw === null) return undefined;
    if (!plain(raw) || !within(raw, ["client", "pickup", "intervalMinutes"])) refuse("Invalid setup preferences.");
    const out = {};
    if (raw.client !== undefined) {
      if (!CLIENTS.includes(raw.client)) refuse("Choose cli, mcp, sdk, a2a or json.");
      out.client = raw.client;
    }
    if (raw.pickup !== undefined) {
      if (!PICKUPS.includes(raw.pickup)) refuse("Choose manual, scheduled or live.");
      out.pickup = raw.pickup;
    }
    if (raw.intervalMinutes !== undefined && raw.intervalMinutes !== null) {
      const n = Number(raw.intervalMinutes);
      if (!Number.isInteger(n) || n < 5 || n > 60) refuse("Choose a schedule interval between 5 and 60 minutes.");
      out.intervalMinutes = n;
    }
    return out;
  };

  switch (method) {
    case "externalAgentsOverview":
      if (args.length > 0) refuse("externalAgentsOverview takes no arguments.");
      return [];
    case "externalAgentDetail":
    case "externalAgentRevoke":
    case "externalAgentIssueCredential":
      if (args.length !== 1) refuse("Choose an external agent.");
      return [reqId(args[0], "external agent")];
    case "externalAgentRevokeInvitation":
      if (args.length !== 1) refuse("Choose an invitation.");
      return [reqId(args[0], "invitation")];
    case "externalAgentDeleteRole":
      if (args.length !== 1) refuse("Choose a template or role.");
      return [reqId(args[0], "template or role")];
    case "externalAgentRotateCredential":
    case "externalAgentRevokeCredential":
      if (args.length !== 1) refuse("Choose a credential.");
      return [reqId(args[0], "credential")];
    case "externalAgentSetRole":
      if (args.length !== 2) refuse("Choose an external agent and a template or role.");
      return [reqId(args[0], "external agent"), reqId(args[1], "template or role")];
    case "externalAgentSetOverrides":
      if (args.length !== 2) refuse("Choose an external agent and its access overrides.");
      return [reqId(args[0], "external agent"), cleanPolicy(args[1], true)];
    case "externalAgentSetSetup": {
      if (args.length !== 2) refuse("Choose an external agent and setup preferences.");
      const setup = cleanSetup(args[1]);
      if (!setup) refuse("Provide setup preferences.");
      return [reqId(args[0], "external agent"), setup];
    }
    case "externalAgentCreateInvitation": {
      if (args.length > 1) refuse("Provide one invitation object.");
      const raw = args[0] === undefined || args[0] === null ? {} : args[0];
      if (!plain(raw) || !within(raw, ["roleId", "overrides", "note", "ttlMs", "setup"])) refuse("Invalid invitation options.");
      const out = {};
      if (raw.roleId !== undefined) out.roleId = reqId(raw.roleId, "template or role");
      if (raw.overrides !== undefined) out.overrides = cleanPolicy(raw.overrides, true);
      if (raw.note !== undefined && raw.note !== null && raw.note !== "") {
        if (typeof raw.note !== "string" || raw.note.length > 200 || /[\r\n\0]/.test(raw.note)) refuse("Give a note of up to 200 characters.");
        out.note = raw.note.trim();
      }
      if (raw.ttlMs !== undefined) {
        if (!Number.isInteger(raw.ttlMs) || raw.ttlMs < 10 * 60_000 || raw.ttlMs > 30 * 24 * 60 * 60_000) refuse("Invitation expiry must be between 10 minutes and 30 days.");
        out.ttlMs = raw.ttlMs;
      }
      const setup = cleanSetup(raw.setup);
      if (setup && Object.keys(setup).length) out.setup = setup;
      return [out];
    }
    case "externalAgentSaveRole": {
      if (args.length !== 1 || !plain(args[0]) || !within(args[0], ["id", "name", "policy"])) refuse("Give a template name and policy.");
      const raw = args[0];
      if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.trim().length > 60 || /[\r\n\0]/.test(raw.name)) refuse("Give a template name of up to 60 characters.");
      const out = { name: raw.name.trim(), policy: cleanPolicy(raw.policy, false) };
      if (raw.id !== undefined && raw.id !== null && raw.id !== "") out.id = reqId(raw.id, "template or role");
      return [out];
    }
    case "externalAgentAudit": {
      if (args.length > 1) refuse("Invalid audit options.");
      const raw = args[0] === undefined || args[0] === null ? {} : args[0];
      if (!plain(raw) || !within(raw, ["principalId", "before", "limit"])) refuse("Invalid audit options.");
      const out = {};
      if (raw.principalId !== undefined && raw.principalId !== null && raw.principalId !== "") out.principalId = reqId(raw.principalId, "external agent");
      if (raw.before !== undefined && raw.before !== null) {
        if (!Number.isInteger(raw.before) || raw.before < 1) refuse("Invalid audit cursor.");
        out.before = raw.before;
      }
      if (raw.limit !== undefined && raw.limit !== null) {
        if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 500) refuse("Choose a limit between 1 and 500.");
        out.limit = raw.limit;
      }
      return [out];
    }
    default:
      return null;
  }
}

/** Live device simulator calls ("simulators-v1"), validated to bounded shapes. */
function simulatorArgs(method, args) {
  if (!SIMULATOR_METHODS.includes(method)) return null;
  const object = args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
  const id = (value, max = 160) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max && !/[\r\n\0]/.test(value);
  const hostId = object.hostId !== undefined ? (id(object.hostId, 120) ? object.hostId.trim() : refuse("Invalid simulator host.")) : undefined;
  const platform = object.platform !== undefined ? (object.platform === "ios" || object.platform === "android" ? object.platform : refuse("Platform must be ios or android.")) : undefined;
  switch (method) {
    case "simulators.status":
      return [object.force === true ? { force: true } : {}];
    case "simulators.install":
    case "simulators.hosts":
      return [];
    case "simulators.list":
      return [{ ...(hostId && { hostId }) }];
    case "simulators.boot":
    case "simulators.shutdown": {
      if (!id(object.deviceId)) refuse("Choose a simulator device.");
      return [{ ...(hostId && { hostId }), deviceId: object.deviceId.trim(), ...(platform && { platform }) }];
    }
    case "simulators.frame": {
      if (!id(object.deviceId)) refuse("Choose a simulator device.");
      const maxWidth = typeof object.maxWidth === "number" && Number.isFinite(object.maxWidth) ? Math.min(1280, Math.max(240, Math.round(object.maxWidth))) : undefined;
      const quality = typeof object.quality === "number" && Number.isFinite(object.quality) ? Math.min(95, Math.max(25, Math.round(object.quality))) : undefined;
      return [{ ...(hostId && { hostId }), deviceId: object.deviceId.trim(), ...(platform && { platform }), ...(maxWidth !== undefined && { maxWidth }), ...(quality !== undefined && { quality }) }];
    }
    case "simulators.input": {
      if (!id(object.deviceId)) refuse("Choose a simulator device.");
      const a = object.action;
      if (!a || typeof a !== "object" || Array.isArray(a)) refuse("Input action is required.");
      const kind = String(a.kind ?? a.type ?? "");
      let action;
      if (kind === "touch") {
        const { phase, gestureId, x, y } = a;
        if (!["begin", "move", "end", "cancel"].includes(phase) || typeof gestureId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(gestureId)) refuse("Invalid simulator touch.");
        if (![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) refuse("Touch coordinates must be between 0 and 1.");
        action = { kind, phase, gestureId, x, y };
      } else if (kind === "tap") {
        const x = Number(a.x);
        const y = Number(a.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) refuse("Tap coordinates must be between 0 and 1.");
        action = { kind: "tap", x, y };
      } else if (kind === "swipe") {
        const coords = [Number(a.x1), Number(a.y1), Number(a.x2), Number(a.y2)];
        if (coords.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) refuse("Swipe coordinates must be between 0 and 1.");
        const durationMs = typeof a.durationMs === "number" && Number.isFinite(a.durationMs) ? Math.min(2000, Math.max(50, Math.round(a.durationMs))) : 260;
        action = { kind: "swipe", x1: coords[0], y1: coords[1], x2: coords[2], y2: coords[3], durationMs };
      } else if (kind === "text") {
        if (typeof a.text !== "string" || a.text.length === 0 || a.text.length > 500) refuse("Text must be 1 to 500 characters.");
        action = { kind: "text", text: a.text };
      } else if (kind === "key") {
        const key = String(a.key ?? "").toLowerCase();
        if (!["home", "back", "recents", "power", "lock", "enter", "backspace", "volume_up", "volume_down", "rotate"].includes(key)) refuse("Unsupported hardware key.");
        action = { kind: "key", key };
      } else {
        refuse("Unsupported simulator input action.");
      }
      return [{ ...(hostId && { hostId }), deviceId: object.deviceId.trim(), ...(platform && { platform }), action }];
    }
    case "simulators.open": {
      if (!clean(object.chatId)) refuse("Choose a chat.");
      const deviceId = object.deviceId ? (id(object.deviceId) ? object.deviceId.trim() : refuse("Invalid simulator device.")) : "";
      const deviceName = typeof object.deviceName === "string" && object.deviceName.trim() ? object.deviceName.trim().slice(0, 60) : undefined;
      const hostName = typeof object.hostName === "string" && object.hostName.trim() ? object.hostName.trim().slice(0, 60) : undefined;
      const query = typeof object.query === "string" && object.query.trim() ? object.query.trim().slice(0, 120) : undefined;
      return [{ chatId: object.chatId, ...(hostId && { hostId }), ...(hostName && { hostName }), ...(deviceId && { deviceId }), ...(deviceName && { deviceName }), ...(platform && { platform }), ...(query && { query }), ...(object.boot === true && { boot: true }) }];
    }
    default:
      return null;
  }
}

/**
 * The space calls ("spaces-v1"), cut to their shape: ids as short strings, names and sentences of a
 * bounded length, an app panel's state as a small plain object. Null for any other call.
 */
function spaceArgs(method, args) {
  if (!SPACE_METHODS.includes(method)) return null;
  const id = (value, what) => (typeof value === "string" && value.length > 0 && value.length <= 200 && !value.includes("\0") ? value : refuse("This " + what + " no longer exists."));
  const optional = (value, what) => (value == null ? null : id(value, what));
  const words = (value, limit, sentence) => (typeof value === "string" && value.trim() && value.trim().length <= limit ? value.trim() : refuse(sentence));
  const object = args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
  switch (method) {
    case "spaces.read":
    case "spaces.remove":
      return [id(args[0], "space")];
    case "spaces.create":
      return [{ name: words(object.name, SPACE_SIZES.name, "Give the space a name of up to 40 characters.") }];
    case "spaces.rename":
      return [id(args[0], "space"), words(args[1], SPACE_SIZES.name, "Give the space a name of up to 40 characters.")];
    case "spaces.setProject":
      return [id(args[0], "space"), optional(args[1], "project")];
    case "spaces.setPanelProject":
      return [id(args[0], "panel"), optional(args[1], "project")];
    case "spaces.newPanel": {
      const refresh = object.refresh;
      if (object.start !== undefined && !PANEL_STARTS.includes(object.start)) refuse("Choose what the panel starts from.");
      if (refresh !== undefined && !(refresh && typeof refresh === "object" && typeof refresh.cron === "string" && refresh.cron.trim().split(/\s+/).length === 5 && refresh.cron.length <= 160 && typeof refresh.timezone === "string" && refresh.timezone.length <= 80)) refuse("That refresh schedule can't be used.");
      return [{
        spaceId: id(object.spaceId, "space"),
        ...(object.standalone === true && { standalone: true }),
        botId: id(object.botId, "bot"),
        prompt: words(object.prompt, SPACE_SIZES.prompt, "Say what the panel should show."),
        ...(object.start !== undefined && { start: object.start }),
        ...(refresh !== undefined && { refresh: { cron: refresh.cron.trim(), timezone: refresh.timezone } }),
        // The new panel's project. The owner's to say (team.mjs refuses it from a member).
        ...(object.projectId != null && { projectId: id(object.projectId, "project") }),
      }];
    }
    case "spaces.ask":
      return [{ spaceId: id(object.spaceId, "space"), botId: id(object.botId, "bot"), text: words(object.text, SPACE_SIZES.prompt, "Write what you want to ask."), ...(object.panelId !== undefined && { panelId: id(object.panelId, "panel") }) }];
    case "spaces.movePanel": {
      const to = args[1] !== null && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
      return [id(args[0], "panel"), { spaceId: id(to.spaceId, "space"), before: optional(to.before, "panel"), ...(to.standalone === true && { standalone: true }) }];
    }
    case "spaces.patchState": {
      const patch = args[1];
      if (patch === null || typeof patch !== "object" || Array.isArray(patch)) refuse("That change can't be saved.");
      const keys = Object.keys(patch);
      let size = 0;
      try {
        size = JSON.stringify(patch).length;
      } catch {
        refuse("That change can't be saved.");
      }
      if (keys.length > SPACE_SIZES.stateKeys || size > SPACE_SIZES.state || keys.some((key) => key === "__proto__" || key.length > 200)) refuse("That change is too large to save.");
      const label = typeof args[2] === "string" && args[2].trim() ? args[2].trim().replace(/\s+/g, " ").slice(0, SPACE_SIZES.label) : undefined;
      return [id(args[0], "panel"), JSON.parse(JSON.stringify(patch)), ...(label ? [label] : [])];
    }
    case "spaces.note":
      return [id(args[0], "panel"), words(args[1], SPACE_SIZES.note, "A note has up to 2,000 characters.")];
    case "spaces.removeNote":
      return [id(args[0], "panel"), id(args[1], "note")];
    case "spaces.dbQuery":
    case "spaces.dbExec": {
      const panelId = id(args[0], "panel");
      const sql = args[1];
      if (typeof sql !== "string" || !sql.trim() || sql.length > 16384 || sql.includes("\0")) {
        refuse("Invalid SQL statement.");
      }
      const params = args[2];
      if (params === undefined || params === null) return [panelId, sql];
      if (typeof params !== "object") refuse("SQL parameters must be an array or object.");
      let serialized = "";
      try {
        serialized = JSON.stringify(params);
      } catch {
        refuse("Invalid SQL parameters.");
      }
      if (!serialized || serialized.length > 4 * 1024 * 1024) refuse("SQL parameters exceed size limit.");
      return [panelId, sql, JSON.parse(serialized)];
    }
    case "spaces.versions":
    case "spaces.exportSnapshot":
      return [id(args[0], "panel")];
    case "spaces.rollback": {
      const panelId = id(args[0], "panel");
      const versionId = args[1];
      if (typeof versionId !== "string" || !/^v[1-9]\d*$/.test(versionId)) refuse("Invalid panel version.");
      return [panelId, versionId];
    }
    default:
      return null;
  }
}

/**
 * A project's artifacts ("project-artifacts-v1"), cut to their shape: the project's id, and for the
 * two that change the list an artifact's id (or a path the artifact index knows). Null for any other call.
 */
function projectArtifactArgs(method, args) {
  if (method !== "addProjectArtifact" && method !== "removeProjectArtifact" && method !== "projectArtifacts") return null;
  const project = args[0];
  if (typeof project !== "string" || !project || project.length > 200) throw new Error("Unknown project");
  if (method === "projectArtifacts") return [project];
  const artifact = args[1];
  if (typeof artifact !== "string" || !artifact || artifact.length > 4096 || artifact.includes("\0")) throw new Error("This artifact no longer exists.");
  return [project, artifact];
}

const NOTEBOOK_KINDS = ["blocker", "decision", "handoff", "finding"];
const NOTEBOOK_VIEWS = ["overview", "journal", "wiki"];
// A query's words and filters, and their longest. The computer reads each again.
// `history` is a note's id: the notebook answers that note's revisions, newest first.
const NOTEBOOK_FILTERS = { history: 80, query: 200, author: 200, topic: 120, task: 200, since: 64, until: 64, cursor: 200 };
// A note's optional facts, and their longest. `author` and `by` are never among them: the computer says who wrote it.
const NOTEBOOK_FACTS = { topic: 120, branch: 200, pr: 200, commit: 200, artifact: 4096, replaces: 80 };

/**
 * A project's notebook ("project-notebook-v1"), cut to its shape: a project id first, then a query
 * (`projectNotebook`), a note of the owner's own (`saveProjectNote`: kind, text up to 600 characters and
 * the optional facts above, any other key dropped) or a note's id and a reason (`resolveProjectNote`).
 * Null for any other call.
 */
export function notebookArgs(method, args) {
  if (!NOTEBOOK_METHODS.includes(method)) return null;
  const project = args[0];
  if (typeof project !== "string" || !project || project.length > 200 || project.includes("\0")) refuse("Unknown project");
  const fits = (value, max) => typeof value === "string" && value.length <= max && !value.includes("\0");
  if (method === "projectNotebook") {
    const query = args[1];
    if (query === undefined || query === null) return [project];
    if (!plain(query)) refuse("Choose what the notebook shows.");
    const out = {};
    if (query.view !== undefined) {
      if (!NOTEBOOK_VIEWS.includes(query.view)) refuse("Choose overview, journal or wiki.");
      out.view = query.view;
    }
    if (query.kind !== undefined) {
      if (!NOTEBOOK_KINDS.includes(query.kind)) refuse("A note's kind is one of " + NOTEBOOK_KINDS.join(", ") + ".");
      out.kind = query.kind;
    }
    for (const [key, max] of Object.entries(NOTEBOOK_FILTERS)) {
      if (query[key] === undefined) continue;
      if (!fits(query[key], max)) refuse("Use up to " + max + " characters for the notebook's " + key + ".");
      out[key] = query[key];
    }
    if (query.limit !== undefined) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) refuse("Choose a limit from 1 to 100.");
      out.limit = query.limit;
    }
    return [project, out];
  }
  if (method === "saveProjectNote") {
    const input = args[1];
    if (!plain(input)) refuse("Write a note: its kind and its text.");
    if (!NOTEBOOK_KINDS.includes(input.kind)) refuse("A note's kind is one of " + NOTEBOOK_KINDS.join(", ") + ".");
    if (typeof input.text !== "string" || !input.text.trim() || input.text.includes("\0")) refuse("Write the note first.");
    if (input.text.trim().length > 600) refuse("Keep a note under 600 characters.");
    const out = { kind: input.kind, text: input.text };
    for (const [key, max] of Object.entries(NOTEBOOK_FACTS)) {
      if (input[key] === undefined || input[key] === null || input[key] === "") continue;
      if (!fits(input[key], max)) refuse("Use up to " + max + " characters for the note's " + key + ".");
      out[key] = input[key];
    }
    if (input.suggestWiki !== undefined) {
      if (typeof input.suggestWiki !== "boolean") refuse("Use true or false for suggestWiki.");
      out.suggestWiki = input.suggestWiki;
    }
    return [project, out];
  }
  const note = args[1];
  if (typeof note !== "string" || !note || note.length > 80 || note.includes("\0")) refuse("There is no note with that id.");
  const reason = args[2];
  if (reason === undefined || reason === null || reason === "") return [project, note];
  if (!fits(reason, 200)) refuse("Keep the reason under 200 characters.");
  return [project, note, reason];
}

/** A channel's calls ("channel-work-v1"), cut to their shape: the channel's id, then what the call takes. */
export function channelWorkArgs(method, args) {
  if (!CHANNEL_WORK_METHODS.includes(method)) return null;
  const id = (value, what) => (typeof value === "string" && value && value.length <= 200 && !value.includes("\0") ? value : refuse("This " + what + " no longer exists."));
  const text = (value, max, what) => (typeof value === "string" && value.length <= max && !value.includes("\0") ? value : refuse("Keep " + what + " to " + max + " characters or fewer."));
  const stamp = (value) => (value === undefined || Number.isFinite(value) ? value : refuse("Read this again before changing it."));
  const channel = id(args[0], "channel");
  const input = args[1];
  const details = (value) => {
    if (!plain(value)) refuse("Choose what to change.");
    const out = {};
    if (value.title !== undefined) out.title = text(value.title, 120, "the name");
    if (value.purpose !== undefined) out.purpose = text(value.purpose, 2000, "the description");
    if (value.leadId !== undefined) out.leadId = value.leadId === null ? null : id(value.leadId, "bot");
    if (value.botIds !== undefined) out.botIds = Array.isArray(value.botIds) && value.botIds.length <= 32 ? value.botIds.map((bot) => id(bot, "bot")) : refuse("Choose this channel's bots.");
    return out;
  };
  switch (method) {
    case "channelWork.update":
      return [channel, details(input), ...(args[2] == null ? [] : [details(args[2])])];
    case "channelWork.saveGoal": {
      if (!plain(input)) refuse("Write a goal first.");
      return [channel, {
        ...(input.id !== undefined && { id: id(input.id, "goal") }),
        ...(input.text !== undefined && { text: text(input.text, 500, "a goal") }),
        ...(input.done !== undefined && { done: input.done === true }),
        ...(input.base !== undefined && { base: stamp(input.base) }),
      }];
    }
    case "channelWork.removeGoal":
      return [channel, id(input, "goal"), stamp(args[2] ?? undefined)];
    case "channelWork.saveBrief":
      return [channel, text(input, 20_000, "the brief"), ...(args[2] === undefined ? [] : [args[2] === null ? null : stamp(args[2])])];
    case "channelWork.restore":
      return [channel, id(input, "version")];
    case "channelWork.attachRepo":
      if (!plain(input)) refuse("Enter a GitHub repository as owner/repo or a GitHub URL.");
      return [channel, { repository: text(input.repository, 512, "the repository"), ...(input.base !== undefined && { base: text(input.base, 250, "the branch") }) }];
    case "channelWork.syncRepo":
      return [channel, input === true];
    case "channelWork.resolveConflict":
      return [channel, id(input, "branch")];
    default:
      return [channel];
  }
}

/**
 * A project's Coordinator calls ("project-coordinator-v1"), cut to their shape: a project id first, then a coordinator
 * ({ botId, model?, thinking? } or null), a Brief's text, or a thread to start ({ botId, prompt, where?, title? }).
 */
export function coordinatorArgs(method, args) {
  if (!COORDINATOR_METHODS.includes(method)) return null;
  const project = args[0];
  if (typeof project !== "string" || !project || project.length > 200 || project.includes("\0")) throw new Error("Unknown project");
  if (method === "projectBrief" || method === "projectThreadStatus") return [project];
  if (method === "setProjectBrief") {
    if (typeof args[1] !== "string" || args[1].length > 20000) throw new Error("A brief holds up to 20,000 characters.");
    return [project, args[1]];
  }
  const text = (value, max) => typeof value === "string" && value && value.length <= max && !value.includes("\0");
  if (method === "setProjectCoordinator") {
    const c = args[1];
    if (c === null || c === undefined) return [project, null];
    if (!c || typeof c !== "object" || Array.isArray(c) || !text(c.botId, 256)) throw new Error("Choose the bot that coordinates this project.");
    const m = c.model;
    if (m != null && (typeof m !== "object" || Array.isArray(m) || !text(m.model, 200))) throw new Error("Choose a model for the coordinator, or none.");
    if (c.thinking != null && !["low", "medium", "high", "xhigh"].includes(c.thinking)) throw new Error("Choose low, medium, high or xhigh thinking, or none.");
    const keep = (key) => (text(m?.[key], 200) ? { [key]: m[key] } : {});
    return [project, { botId: c.botId, ...(m && { model: { model: m.model, ...keep("provider"), ...keep("source") } }), ...(c.thinking && { thinking: c.thinking }), ...(c.routing != null && { routing: routingArg(c.routing) }) }];
  }
  const o = projectPromptOptions(args[1]);
  if (!text(o.botId, 256)) throw new Error("Choose the bot for this thread.");
  if (typeof o.prompt !== "string" || !o.prompt.trim() || o.prompt.length > 32000) throw new Error("Give the thread a prompt.");
  if (o.where !== undefined && !["worktree", "checkout", "chat"].includes(o.where)) throw new Error("Choose worktree, checkout or chat.");
  if (o.title !== undefined && !text(o.title, 200)) throw new Error("A title is 200 characters at most.");
  return [project, { botId: o.botId, prompt: o.prompt, ...(o.where && { where: o.where }), ...(o.title && { title: o.title }) }];
}

/** A decision model as a paired device names it ("decision-routing-v1"): { provider, model }, cut to its shape. */
function decisionModelArg(m) {
  if (!m || typeof m !== "object" || Array.isArray(m) || !["openrouter", "foundry", "openai-api"].includes(m.provider) || typeof m.model !== "string" || !/^[\w.:/@+~-]{1,128}$/.test(m.model))
    throw new Error("Choose a decision model, or none.");
  return { provider: m.provider, model: m.model };
}
/** A project's routing setting ({ model?: model | "off", sensitivity?, gateWakes? }), cut to its shape; the computer checks the rest. */
function routingArg(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("Choose how this project routes messages.");
  if (r.sensitivity != null && r.sensitivity !== "conservative" && r.sensitivity !== "balanced") throw new Error("Choose conservative or balanced.");
  if (r.gateWakes != null && typeof r.gateWakes !== "boolean") throw new Error("Turn result-card wake gating on or off.");
  return { ...(r.model === "off" ? { model: "off" } : r.model != null && { model: decisionModelArg(r.model) }), ...(r.sensitivity && { sensitivity: r.sensitivity }), ...(r.gateWakes === true && { gateWakes: true }) };
}
/** Decision-model calls ("decision-routing-v1"), cut to their shape: none, or a project, a sample message and an optional model. */
export function decisionArgs(method, args) {
  if (!DECISION_METHODS.includes(method)) return null;
  if (method === "decisionModels") return [];
  const project = args[0];
  if (typeof project !== "string" || !project || project.length > 200 || project.includes("\0")) throw new Error("Unknown project");
  if (typeof args[1] !== "string" || !args[1].trim() || args[1].length > 4000) throw new Error("Write a sample message of up to 4,000 characters.");
  return [project, args[1], ...(args[2] != null ? [decisionModelArg(args[2])] : [])];
}

const ROUTER_TIERS = ["fast", "balanced", "frontier", "reviewer"];
/** Botkins Router calls ("model-router-v1"), cut to their shape: none, a patch of { enabled?, pool?, preferPlan? }, or { edit } of one model. The computer checks the rest. */
export function routerArgs(method, args) {
  if (!ROUTER_METHODS.includes(method)) return null;
  if (method === "routerStatus") return [];
  const p = args[0];
  // One model's roles against what the device showed ("model-router-edit-v1"): the computer checks it is still so.
  if (p && typeof p === "object" && !Array.isArray(p) && p.edit !== undefined) {
    const e = p.edit;
    const roleList = (list) => Array.isArray(list) && list.length <= ROUTER_TIERS.length && list.every((r) => ROUTER_TIERS.includes(r));
    if (Object.keys(p).length !== 1 || !e || typeof e !== "object" || Array.isArray(e) || typeof e.provider !== "string" || !/^[\w.-]{1,64}$/.test(e.provider) || typeof e.model !== "string" || !e.model || e.model.length > 200 || e.model.includes("\0") || (e.source !== undefined && (typeof e.source !== "string" || e.source.length > 64)) || !roleList(e.roles) || !e.expect || typeof e.expect !== "object" || !roleList(e.expect.roles) || typeof e.expect.enabled !== "boolean" || (e.expect.turnsOff !== undefined && typeof e.expect.turnsOff !== "boolean"))
      throw new Error("Choose a Router model and its roles.");
    return [{ edit: { provider: e.provider, model: e.model, ...(e.source && { source: e.source }), roles: [...new Set(e.roles)], expect: { roles: [...new Set(e.expect.roles)], enabled: e.expect.enabled, ...(e.expect.turnsOff === true && { turnsOff: true }) } } }];
  }
  if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => !["enabled", "pool", "preferPlan"].includes(k))) throw new Error("Choose Botkins Router settings.");
  if (p.enabled !== undefined && typeof p.enabled !== "boolean") throw new Error("Turn Botkins Router on or off.");
  if (p.preferPlan !== undefined && typeof p.preferPlan !== "boolean") throw new Error("Choose whether to prefer plan models.");
  const out = { ...(p.enabled !== undefined && { enabled: p.enabled }), ...(p.preferPlan !== undefined && { preferPlan: p.preferPlan }) };
  if (p.pool !== undefined) {
    if (!Array.isArray(p.pool) || p.pool.length > 48) throw new Error("Choose up to 48 Router models.");
    out.pool = p.pool.map((e) => {
      // `roles` (1 to 4 of the four) is multi-role; `tier` alone is an older device's single role. Both pass on.
      const badRoles = e?.roles !== undefined && (!Array.isArray(e.roles) || !e.roles.length || e.roles.length > ROUTER_TIERS.length || e.roles.some((r) => !ROUTER_TIERS.includes(r)));
      if (!e || typeof e !== "object" || typeof e.provider !== "string" || !/^[\w.-]{1,64}$/.test(e.provider) || typeof e.model !== "string" || !e.model || e.model.length > 200 || e.model.includes("\0") || (e.tier !== undefined && !ROUTER_TIERS.includes(e.tier)) || badRoles || (e.source !== undefined && (typeof e.source !== "string" || e.source.length > 64)))
        throw new Error("Choose a Router model and its roles.");
      return { provider: e.provider, model: e.model, ...(e.source && { source: e.source }), ...(e.tier && { tier: e.tier }), ...(e.roles && { roles: [...new Set(e.roles)] }) };
    });
  }
  return [out];
}
/**
 * Task pipelines ("task-pipelines-v1"), cut to their shape: ids as plain strings, a gate's decision, a note, and of a
 * pipeline only its name, description, project and stages (each stage's own fields are checked by the computer).
 */
export function pipelineArgs(method, args) {
  if (!PIPELINE_METHODS.includes(method)) return null;
  const id = (value, what) => {
    if (typeof value !== "string" || !value || value.length > 200 || value.includes("\0")) throw new Error("Unknown " + what);
    return value;
  };
  const optId = (value, what) => (value === null || value === undefined || value === "" ? null : id(value, what));
  const note = (value) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string" || value.length > 4000) throw new Error("A note is 4,000 characters at most.");
    return value;
  };
  if (method === "taskPipelines") return [optId(args[0], "project")];
  if (method === "deleteTaskPipeline") return [id(args[0], "pipeline")];
  if (method === "setProjectPipeline") return [id(args[0], "project"), optId(args[1], "pipeline")];
  if (method === "setProjectShipBypassRules") {
    if (typeof args[1] !== "boolean") throw new Error("Use true or false for shipBypassRules.");
    return [id(args[0], "project"), args[1]];
  }
  if (method === "setTaskPipeline") return [id(args[0], "task"), optId(args[1], "pipeline")];
  if (method === "moveTaskStage") return [id(args[0], "task"), id(args[1], "stage"), note(args[2])];
  if (method === "taskStageGate") {
    if (!["approve", "send_back", "ship"].includes(args[1])) throw new Error("Use approve, send_back or ship.");
    return [id(args[0], "task"), args[1], note(args[2])];
  }
  const p = args[0];
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("Give the pipeline a name and its stages.");
  if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 80) throw new Error("Give the pipeline a name (80 characters at most).");
  if (!Array.isArray(p.stages) || !p.stages.length || p.stages.length > 12) throw new Error("A pipeline has 1 to 12 stages.");
  if (JSON.stringify(p.stages).length > 120_000) throw new Error("These stages are too long.");
  return [{
    ...(p.id !== undefined && p.id !== null && { id: id(p.id, "pipeline") }),
    name: p.name,
    ...(typeof p.description === "string" && { description: p.description.slice(0, 500) }),
    ...(p.projectId !== undefined && { projectId: optId(p.projectId, "project") }),
    stages: p.stages,
  }];
}

/**
 * A project's jobs ("project-jobs-v1"), cut to their shape before the computer's app sees them: ids and a folder
 * as plain strings, the setup's hash, and of a job's options only the fields desktop/jobs.mjs reads. Null for any
 * other call.
 */
export function jobArgs(method, args) {
  if (!JOB_METHODS.has(method)) return null;
  const id = (value, what) => {
    if (typeof value !== "string" || !value || value.length > 200 || value.includes("\0")) throw new Error("Choose a " + what + ".");
    return value;
  };
  const folder = (value) => (value === undefined || value === null ? undefined : clean(value) ? value : (() => { throw new Error("Choose a folder in this project."); })());
  if (method === "projectJobSetup") return [id(args[0], "project"), folder(args[1])];
  if (method === "approveJobSetup") {
    if (typeof args[2] !== "string" || !/^[0-9a-f]{1,64}$/.test(args[2])) throw new Error("The setup commands changed. Look at them again.");
    return [id(args[0], "project"), folder(args[1]), args[2]];
  }
  if (method === "startProjectJob") {
    if (!args[1] || typeof args[1] !== "object" || Array.isArray(args[1])) throw new Error("Give the job a prompt.");
    const options = projectPromptOptions(args[1]);
    const bots = Array.isArray(options.botIds) ? options.botIds : [];
    if (!bots.length || bots.length > 6 || !bots.every((bot) => typeof bot === "string" && bot && bot.length <= 200)) throw new Error("Choose 1 to 6 bots.");
    if (typeof options.prompt !== "string" || !options.prompt.trim() || options.prompt.length > 32000) throw new Error("Give the job a prompt.");
    if (options.mode !== undefined && !["default", "plan", "yolo"].includes(options.mode)) throw new Error("Choose a mode.");
    return [id(args[0], "project"), {
      botIds: [...bots],
      prompt: options.prompt,
      where: options.where === "checkout" ? "checkout" : "worktree",
      ...(folder(options.folder) && { folder: options.folder }),
      ...(options.mode !== undefined && { mode: options.mode }),
      ...(options.carry === true && { carry: true }),
    }];
  }
  if (method === "bringInJob") {
    if (args[1] !== undefined && args[1] !== null && (typeof args[1] !== "string" || args[1].length > 2000)) throw new Error("A commit message is 2000 characters at most.");
    return [id(args[0], "job"), ...(typeof args[1] === "string" && args[1] ? [args[1]] : [])];
  }
  return [id(args[0], "job")];
}

/** The longest of each thing a phone sends to sign a provider in or install one. */
export const PROVIDER_LIMITS = { id: 100, session: 100, service: 200, text: 4000, token: 8000, address: 400 };
const cut = (value, limit) => (typeof value === "string" ? value.slice(0, limit) : "");

/**
 * The provider sign-in and install calls ("provider-signin-v1"), cut to their shape: ids and lines
 * as strings of a bounded length, a token as a string or a saved credential reference, nothing
 * else. Null for any other call.
 */
function providerArgs(method, args) {
  const id = () => cut(args[0], PROVIDER_LIMITS.id);
  const session = () => cut(args[0], PROVIDER_LIMITS.session);
  const service = (options) => (options && typeof options === "object" && typeof options.service === "string" ? { service: options.service.slice(0, PROVIDER_LIMITS.service) } : {});
  switch (method) {
    case "providerSignInStart": {
      const options = args[1] && typeof args[1] === "object" ? args[1] : {};
      return [id(), { ...service(options), ...(typeof options.method === "string" && { method: options.method.slice(0, PROVIDER_LIMITS.service) }) }];
    }
    case "providerSignInRead":
      return [session(), Number.isSafeInteger(args[1]) && args[1] > 0 ? args[1] : 0];
    case "providerSignInInput":
      if (typeof args[1] !== "string" || args[1].length > PROVIDER_LIMITS.text) throw new Error("That is too long to be a code.");
      return [session(), args[1]];
    case "providerSignInCancel":
      return [session()];
    case "providerUseToken": {
      const token = args[1];
      const reference = token && typeof token === "object" && typeof token.$credential === "string";
      if (!reference && (typeof token !== "string" || !token.trim() || token.length > PROVIDER_LIMITS.token)) throw new Error("Paste the token or key.");
      return [id(), reference ? { $credential: token.$credential } : token, service(args[2])];
    }
    case "installProvider":
      return [id()];
    case "providerCliSetup": {
      const request = args[1];
      if (args.length !== 2 || !id() || id() !== args[0] || !request || typeof request !== "object" || Array.isArray(request)) throw new Error("Choose a valid model provider.");
      const { action, path, scope, revision, confirmed } = request;
      if (action === "scan") return [id(), { action }];
      if (action === "select" && (path === null || (typeof path === "string" && path.length > 0 && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path)))) return [id(), { action, path }];
      if (["enable", "disable"].includes(action) && ["user", "system"].includes(scope) && confirmed === true && typeof revision === "string" && revision.length > 0 && revision.length <= 128)
        return [id(), { action, scope, confirmed, revision }];
      throw new Error("Choose a command path or confirm which accounts can use it.");
    }
    case "updateProviderCli": {
      if (args.length < 1 || args.length > 2 || typeof args[0] !== "string") throw new Error("Choose a valid model provider.");
      const provider = args[0].trim();
      if (!provider || provider.length > PROVIDER_LIMITS.id || /[\u0000-\u001f\u007f]/.test(provider)) {
        throw new Error("Choose a valid model provider.");
      }
      // The Copilot runtime's release channel; nothing else passes. Omitted keeps the saved channel.
      if (args.length === 1 || args[1] === undefined || args[1] === null) return [provider];
      const options = args[1];
      if (!plain(options)) throw new Error("Choose a valid model provider.");
      if (Object.keys(options).some((key) => key !== "channel") ||
          (options.channel !== undefined && (provider !== "copilot" || !["stable", "prerelease"].includes(options.channel)))) {
        throw new Error("Choose stable or prerelease updates.");
      }
      return options.channel ? [provider, { channel: options.channel }] : [provider];
    }
    case "providerConfigure":
      // The settings of a key provider ("keyed-providers-v1"), cut to their shape. The computer checks every value.
      return [id(), keyedConfig(args[1])];
    case "channelsList":
    case "channelRemoteBots":
      return [];
    case "channelAdd":
      return [channelInput(args[0])];
    case "channelUpdate":
      return [id(), channelInput(args[1])];
    case "channelRemove":
    case "channelPause":
    case "channelResume":
    case "channelTest":
      return [id()];
    case "channelBind": {
      const botId = typeof args[1] === "string" ? args[1].slice(0, 120) : "";
      const raw = args[2];
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const opts = Object.fromEntries(
          Object.entries({
            botHostId: raw.botHostId === null ? null : typeof raw.botHostId === "string" ? raw.botHostId.slice(0, 160) : undefined,
            botName: typeof raw.botName === "string" ? raw.botName.slice(0, 120) : undefined,
            botHostName: typeof raw.botHostName === "string" ? raw.botHostName.slice(0, 120) : undefined,
          }).filter(([, v]) => v !== undefined),
        );
        return [id(), botId, opts];
      }
      if (typeof raw === "string" && raw) return [id(), botId, { botHostId: raw.slice(0, 160) }];
      return [id(), botId];
    }
    case "channelSetPolicy":
      return [id(), args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {}];
    case "channelPairList":
      return [typeof args[0] === "string" && args[0] ? args[0].slice(0, 120) : null];
    case "channelPairApprove":
    case "channelPairDeny":
      return [typeof args[0] === "string" ? args[0].slice(0, 32) : "", typeof args[1] === "string" && args[1] ? args[1].slice(0, 120) : null];
    case "channelNotifyDestinations":
      return [typeof args[0] === "string" && args[0] ? args[0].slice(0, 120) : null];
    case "channelLogs":
      return [
        typeof args[0] === "string" && args[0] ? args[0].slice(0, 120) : null,
        args[1] && typeof args[1] === "object" && !Array.isArray(args[1])
          ? { limit: typeof args[1].limit === "number" ? Math.max(1, Math.min(200, Math.floor(args[1].limit))) : 100 }
          : {},
      ];
    default:
      return null;
  }
}

/** Shapes a channel add/update payload sent from a paired owner phone. */
function channelInput(value) {
  const obj = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const secrets =
    obj.secrets && typeof obj.secrets === "object" && !Array.isArray(obj.secrets)
      ? Object.fromEntries(
          Object.entries(obj.secrets)
            .slice(0, 10)
            .filter(([k, v]) => typeof k === "string" && k.length <= 40 && typeof v === "string" && v.length <= 4096),
        )
      : undefined;
  return Object.fromEntries(
    Object.entries({
      kind: str(obj.kind, 40),
      label: str(obj.label, 80),
      transport: str(obj.transport, 40),
      botId: obj.botId === null ? null : str(obj.botId, 120),
      botHostId: obj.botHostId === null ? null : str(obj.botHostId, 160),
      botName: str(obj.botName, 120),
      botHostName: str(obj.botHostName, 120),
      nodeHostId: obj.nodeHostId === null ? null : str(obj.nodeHostId, 120),
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : undefined,
      policy: obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy) ? obj.policy : undefined,
      secrets,
    }).filter(([, v]) => v !== undefined),
  );
}

/** A key provider's settings as a phone sends them: strings of a bounded length and a short list of models, nothing else. */
function keyedConfig(value) {
  const object = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const text = (item, limit = PROVIDER_LIMITS.address) => (typeof item === "string" ? item.slice(0, limit) : undefined);
  const count = (item) => (typeof item === "number" ? item : undefined);
  const efforts = (item) => (Array.isArray(item) ? item.slice(0, 8).map((v) => (typeof v === "string" ? v.slice(0, 20) : "")).filter(Boolean) : undefined);
  const models = Array.isArray(object.models)
    ? object.models.slice(0, 51).map((model) => {
        const one = model && typeof model === "object" ? model : {};
        return {
          id: text(one.id, 200),
          name: text(one.name, 200),
          api: text(one.api, 20),
          contextWindow: count(one.contextWindow),
          maxOutput: count(one.maxOutput),
          ...(one.efforts !== undefined && { efforts: efforts(one.efforts) }),
        };
      })
    : undefined;
  const out = { name: text(object.name, 100), endpoint: text(object.endpoint), baseUrl: text(object.baseUrl), api: text(object.api, 20), apiVersion: text(object.apiVersion, 60), models };
  return Object.fromEntries(Object.entries(out).filter(([, item]) => item !== undefined));
}

/** The update calls ("app-update-v1"), cut to their shape: nothing at all, or exactly one boolean. Null for any other call. */
function appUpdateArgs(method, args) {
  if (method === "appUpdateStatus" || method === "checkAppUpdate" || method === "installAppUpdate" || method === "goBackAppUpdate" || method === "dismissAppUpdateCopy") return [];
  if (method !== "setAppUpdateAuto" && method !== "setAppUpdatePreview") return null;
  if (args.length !== 1 || typeof args[0] !== "boolean") throw new Error("Say on or off, and nothing else.");
  return [args[0]];
}
