import { createHash } from "node:crypto";
import { random } from "./crypto.mjs";
import { SILENT } from "./silent-reply.mjs";
import { isRoutineChat, isUnread } from "./routine-chat.mjs";
import { isGeofenceRoutineChat, isGeofenceWorkflow, sanitizeMessageForMember, withoutWidgetCards } from "./parts.mjs";
import { AVATAR_MODEL_CAP, carouselOrderField, chatChipOrderField, chatDisplayField, COMPUTER_USE_MODEL_CAP, isComputerUseSettingsCall } from "./settings-sync.mjs";
import { taskFiltersField } from "./task-factory.mjs";
import { memberCanAccessTask, memberCanInterjectTask } from "./task-roles.mjs";

export const SCOPE_ACTIONS = Object.freeze({
  agents: Object.freeze(["view", "chat", "create", "manage", "delete"]),
  today: Object.freeze(["view", "use", "create", "manage", "delete"]),
  skills: Object.freeze(["read", "use", "create", "manage", "delete"]),
  mcp: Object.freeze(["view", "use", "create", "manage", "delete"]),
  plugins: Object.freeze(["view", "use", "install", "manage", "uninstall"]),
  settings: Object.freeze(["view", "manage"]),
  chats: Object.freeze(["view", "create", "invite", "control", "manage", "delete", "export", "upload", "voice"]),
  routines: Object.freeze(["view", "use", "create", "manage", "delete"]),
  workflows: Object.freeze(["view", "use", "approve", "create", "manage", "delete"]),
  projects: Object.freeze(["view", "contribute", "deleteTodo", "files"]),
  tasks: Object.freeze(["view", "create", "review"]),
  wiki: Object.freeze(["view", "manage"]),
});
export const SCOPES = Object.freeze(Object.keys(SCOPE_ACTIONS));
const EXTENDED = ["chats", "routines", "workflows", "projects", "tasks", "wiki"];
// Only repositories written before team-permissions-v2 have missing scopes. An explicit [] always wins.
function inherited(perms, scope) {
  if (scope === "chats") return perms?.agents?.includes("chat") ? SCOPE_ACTIONS.chats : perms?.agents?.includes("view") ? ["view", "export"] : [];
  if (scope === "routines" || scope === "workflows")
    return SCOPE_ACTIONS[scope].filter((action) => perms?.today?.includes(action === "approve" ? "use" : action));
  return [];
}

// Isolated roles may collaborate in text. No host administration, provider, extension or automation access.
export const ISOLATED_ACTIONS = {
  agents: ["view", "chat"], chats: ["view", "create", "export", "control"],
  projects: ["view", "files", "contribute", "deleteTodo"], tasks: ["view", "create", "review"],
  wiki: ["view", "manage"], workflows: ["view"],
};

export function expandedRole(role, previous) {
  const perms = { ...role.perms };
  for (const scope of EXTENDED) perms[scope] ??= [...(previous?.perms?.[scope] ?? inherited(perms, scope))];
  const next = { ...role, perms, projects: role.projects ?? previous?.projects ?? [] };
  // Absent fields come from an older editor. Only an explicit "all" widens a selection.
  for (const field of ["pages", "workflows", "isolated"]) {
    if (next[field] === undefined && previous?.[field] !== undefined) next[field] = previous[field];
  }
  if (next.isolated) {
    for (const scope of SCOPES) perms[scope] = (perms[scope] ?? []).filter(action => ISOLATED_ACTIONS[scope]?.includes(action));
  }
  return next;
}

const all = (scope) => [...SCOPE_ACTIONS[scope]];

const INITIAL = [
  Object.freeze({ id: "r_guest", name: "Guest", perms: Object.freeze({ agents: Object.freeze(["view", "chat"]), today: Object.freeze(["view"]), skills: Object.freeze(["read", "use"]), mcp: Object.freeze(["view", "use"]), plugins: Object.freeze(["view", "use"]), settings: Object.freeze([]) }), bots: Object.freeze([]) }),
  Object.freeze({ id: "r_collab", name: "Collaborator", perms: Object.freeze({ agents: Object.freeze(["view", "chat", "create", "manage"]), today: Object.freeze(["view", "use", "create", "manage"]), skills: Object.freeze(["read", "use", "create", "manage"]), mcp: Object.freeze(["view", "use"]), plugins: Object.freeze(["view", "use"]), settings: Object.freeze([]) }), bots: "all" }),
  Object.freeze({ id: "r_admin", name: "Admin", perms: Object.freeze(Object.fromEntries(SCOPES.map((scope) => [scope, Object.freeze(all(scope))]))), bots: "all" }),
];
export const BUILTIN_ROLES = Object.freeze(INITIAL.map((role) => {
  const { perms } = expandedRole(role);
  for (const scope of SCOPES) Object.freeze(perms[scope]);
  return Object.freeze({ ...role, perms: Object.freeze(perms) });
}));
export const EVERYONE_GROUP = Object.freeze({ id: "g_everyone", name: "Everyone", roleId: "r_guest" });

export const MEMBER_PREFERENCE_FIELDS = Object.freeze(["appearance", "foldTools", "showThinking", "linkPreviews", "readAloud", "showRoutineChats", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters"]);
/** Preference fields stored per member in `team.views[memberId]` rather than mutating the owner's workspace. */
export const MEMBER_VIEW_PREFERENCE_FIELDS = Object.freeze(["showRoutineChats", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters"]);

const POLICY = {
  setPreferences: ["settings", "manage"],
  appInfo: ["settings", "view"],
  appUpdateStatus: "owner",
  checkAppUpdate: "owner",
  installAppUpdate: "owner",
  setAppUpdateAuto: "owner",
  setAppUpdatePreview: "owner",
  goBackAppUpdate: "owner",
  dismissAppUpdateCopy: "owner",
  hostResources: "owner",
  telemetryStatus: "owner",
  setTelemetry: "owner",
  addBot: ["agents", "create"],
  updateBot: ["agents", "manage"],
  // Hiding, pinning and ordering bots is each person's own view (memberView below): it needs no more than seeing them.
  setBotFlags: ["agents", "view"],
  makePrimary: ["agents", "manage"],
  reorderBots: ["agents", "view"],
  deleteBot: ["agents", "delete"],
  duplicateBot: ["agents", "create"],
  importableAgents: ["agents", "create"],
  importAgents: ["agents", "create"],
  // A bot's Proactive agent ("proactive-team-v1"): anyone whose role sees the bot may reach it, because a person
  // the owner added turns their own alerts on and off. The app checks the rest, by who calls: a member changes
  // only their own entry, and only a role that manages the bot adds itself or changes what the people share.
  // The computer's own switch for it is a preference, which a member never changes (setPreferences below).
  setBotProactive: ["agents", "view"],
  // What a person does with an alert they were sent ("Take care of it", "Not now"): the app has it only for the person it was for.
  proactiveAct: ["agents", "view"],
  // Proactive run traces ("proactive-traces-v1"): owner-only, as proactive preferences and memory are.
  proactiveTraces: "owner",
  proactiveTrace: "owner",
  setBotAccess: "owner",
  setBotIntegrations: "owner",
  botTools: "owner",
  setBotToolPolicy: "owner",
  hostToolPolicy: "owner",
  setHostToolPolicy: "owner",
  permissionsOverview: "owner",
  routineToolScopes: "owner",
  setRoutineToolScope: "owner",
  spaceToolScopes: "owner",
  setSpaceToolScope: "owner",
  botMemory: "owner",
  setBotMemory: "owner",
  botMemoryHistory: "owner",
  botMemorySearch: "owner",
  botMemoryExplain: "owner",
  botMemoryForget: "owner",
  botMemoryUndoForget: "owner",
  botMemoryErase: "owner",
  setBotContinuityShare: "owner",
  // Memory import ("memory-import-v1"): owner's phone or computer only.
  botMemoryImportConnectors: "owner",
  botMemoryImportUploadChunk: "owner",
  botMemoryImportParse: "owner",
  botMemoryImportStatus: "owner",
  botMemoryImportConfirm: "owner",
  botMemoryImportCancel: "owner",
  // External agents ("external-agents-v1"): strictly owner-device-only.
  externalAgentsOverview: "owner",
  externalAgentDetail: "owner",
  externalAgentCreateInvitation: "owner",
  externalAgentRevokeInvitation: "owner",
  externalAgentSetRole: "owner",
  externalAgentSetOverrides: "owner",
  externalAgentSetSetup: "owner",
  externalAgentRevoke: "owner",
  externalAgentSaveRole: "owner",
  externalAgentDeleteRole: "owner",
  externalAgentIssueCredential: "owner",
  externalAgentRotateCredential: "owner",
  externalAgentRevokeCredential: "owner",
  externalAgentAudit: "owner",
  // Owner relationships graph ("people-graph-v1"): strictly owner-only; peopleErase is OWNER_DEVICE_ONLY.
  peopleList: "owner",
  peopleRead: "owner",
  peopleSearch: "owner",
  peopleSave: "owner",
  peopleMerge: "owner",
  peopleForgetFact: "owner",
  peopleDelete: "owner",
  peopleErase: "owner",
  peopleExplain: "owner",
  // A bot's profile files ("bot-profile-files-v1"): the owner's alone, as its memory is.
  botProfile: "owner",
  setBotProfile: "owner",
  personalities: "owner",
  setPersonality: "owner",
  "market.personalityList": "owner",
  "market.personalityPreview": "owner",
  // A bot's compiled voice context digest ("bot-voice-context-v1"): the owner's alone.
  botVoiceContext: "owner",
  rebuildBotVoiceContext: "owner",
  botLearning: "owner",
  setBotLearning: "owner",
  // Goals > Following up is the owner's private projection: a member never reads or changes it, even through a shared goal.
  improvementRead: "owner",
  improvementMutate: "owner",
  // The owner answers whether agents learn; a member never reads or changes it ("learning-policy-v1").
  learningPolicy: "owner",
  setLearningPolicy: "owner",
  upkeepRuns: "owner",
  upkeepUndo: "owner",
  upkeepStop: "owner",
  addSection: ["agents", "manage"],
  renameSection: ["agents", "manage"],
  deleteSection: ["agents", "manage"],
  orderSections: ["agents", "manage"],
  saveTemplate: "owner",
  renameTemplate: "owner",
  deleteTemplate: "owner",
  exportTemplateText: "owner",
  importTemplateText: "owner",
  mainChat: ["agents", "chat"],
  changeMainFork: ["agents", "chat"],
  setProactiveChatMode: ["agents", "view"],
  createChat: ["agents", "chat"],
  createGroupChat: ["agents", "chat"],
  createTopicChannel: ["agents", "chat"],
  updateTopicChannel: ["agents", "chat"],
  setChatFlags: ["agents", "chat"],
  markChatsRead: ["agents", "view"],
  renameChat: ["agents", "chat"],
  regenerateChatTitle: ["agents", "chat"],
  // Export also requires chats.export and participation (CHAT_ACTIONS and CHAT_METHODS).
  exportChatText: ["agents", "view"],
  deleteChat: ["agents", "chat"],
  reactToMessage: ["agents", "chat"],
  "chat.cardAction": "owner",
  "chat.a2uiAction": ["agents", "chat"],
  "chat.confirmRecipeWorkflow": "owner",
  "chat.saveWidget": "owner",
  "chat.a2uiFunction": ["agents", "chat"],
  "chat.a2uiPatchData": ["agents", "chat"],
  forkChat: ["agents", "chat"],
  warmChat: ["agents", "chat"],
  setChatProject: "owner",
  startProjectChat: "owner",
  projectChat: "owner",
  // A project's Coordinator, Brief and threads ("project-coordinator-v1"): projects are the owner's.
  setProjectCoordinator: "owner",
  // Decision-model routing ("decision-routing-v1"): the decision models to pick from and Test routing (which spends the owner's key).
  decisionModels: "owner",
  testProjectRouting: "owner",
  // Botkins Router ("model-router-v1"): its pool spends the owner's providers.
  routerStatus: "owner",
  setRouter: "owner",
  projectBrief: "owner",
  setProjectBrief: "owner",
  projectThreadStatus: "owner",
  startProjectThread: "owner",
  send: ["agents", "chat"],
  recordVoiceLine: ["agents", "chat"],
  stop: ["agents", "chat"],
  stopHelper: ["agents", "chat"],
  changeChatGoal: "owner",
  childWorkDetail: ["agents", "view"],
  messageWorker: ["agents", "chat"],
  unqueue: ["agents", "chat"],
  sendNow: ["agents", "chat"],
  retry: ["agents", "chat"],
  compact: ["agents", "chat"],
  sideQuestion: ["agents", "chat"],
  respond: ["agents", "chat"],
  clearApprovals: ["agents", "chat"],
  mentionables: ["agents", "chat"],
  catalog: ["agents", "chat"],
  linkPreview: ["agents", "chat"],
  models: ["agents", "view"],
  setModel: ["agents", "manage"],
  // Holds are the computer's provider accounts: a member may see them, only the owner ends one early.
  modelHolds: ["settings", "view"],
  clearModelHold: "owner",
  // Orchestration rules ("orchestration-rules-v1") are the owner's settings; the preview reads them.
  previewOrchestration: "owner",
  providers: ["settings", "view"],
  harnesses: ["settings", "view"],
  setProviderEnabled: "owner",
  providerConfigure: "owner",
  auth: "owner",
  signIn: "owner",
  cancelSignIn: "owner",
  signOut: "owner",
  providerServices: ["settings", "view"],
  connectProviderService: "owner",
  finishProviderService: "owner",
  cancelProviderService: "owner",
  disconnectProviderService: "owner",
  providerSignInStart: "owner",
  providerSignInRead: "owner",
  providerSignInInput: "owner",
  providerSignInCancel: "owner",
  providerUseToken: "owner",
  installProvider: "owner",
  providerCliSetup: "owner",
  updateProviderCli: "owner",
  createRoutine: ["routines", "create"],
  updateRoutine: ["routines", "manage"],
  setRoutineEnabled: ["routines", "manage"],
  deleteRoutine: ["routines", "delete"],
  runRoutine: ["routines", "use"],
  routineRuns: ["routines", "view"],
  routineRunDetail: ["routines", "view"],
  duplicateRoutine: ["routines", "create"],
  previewCadence: ["routines", "use"],
  changeSchedule: ["routines", "manage"],
  workflowsList: ["workflows", "view"],
  workflowCreate: ["workflows", "create"],
  workflowUpdate: ["workflows", "manage"],
  workflowDelete: ["workflows", "delete"],
  workflowPause: ["workflows", "manage"],
  workflowResume: ["workflows", "manage"],
  workflowRun: ["workflows", "use"],
  workflowRetryRun: ["workflows", "use"],
  workflowRespondApproval: ["workflows", "approve"],
  workflowCancelRun: ["workflows", "manage"],
  workflowRotateWebhookSecret: "owner",
  workflowSetWebhookSecret: "owner",
  workflowCredentialChoices: "owner",
  workflowExportText: ["workflows", "view"],
  workflowImportText: "owner",
  workflowGithubStatus: ["workflows", "view"],
  workflowGithubSignInStart: "owner",
  workflowGithubSignInCancel: "owner",
  workflowGithubCatalog: ["workflows", "view"],
  workflowGithubDeliveries: ["workflows", "view"],
  workflowGithubReplayLast: ["workflows", "use"],
  githubAgentStatus: "owner",
  githubAgentInstallUrl: "owner",
  githubAgentRefresh: "owner",
  githubAgentSetRepo: "owner",
  githubAgentSetSettings: "owner",
  githubAgentUnbind: "owner",
  saveTask: ["tasks", "create"],
  moveTask: ["tasks", "review"],
  reviewTask: ["today", "view"],
  interjectTask: ["today", "view"],
  taskNotes: ["today", "view"],
  // Task pipelines ("task-pipelines-v1"): reading them, moving a task's stage and deciding its gate are a person's on a
  // task they may act on (checked below); making, removing and binding pipelines are the owner's.
  taskPipelines: ["today", "view"],
  moveTaskStage: ["today", "view"],
  taskStageGate: ["today", "view"],
  saveTaskPipeline: "owner",
  deleteTaskPipeline: "owner",
  setProjectPipeline: "owner",
  setProjectShipBypassRules: "owner",
  setTaskPipeline: "owner",
  startTask: "owner",
  deleteTask: "owner",
  refreshPanel: ["today", "use"],
  changePanel: ["today", "manage"],
  routine: ["today", "manage"],
  boardAct: ["today", "use"],
  feedBrief: ["today", "view"],
  // The host scopes personal capture to the authenticated caller. A member
  // cannot assign outside a shared project, even with the tasks.create grant.
  inboxTodos: ["agents", "view"],
  setFeedBrief: ["today", "use"],
  goalCreate: ["today", "create"],
  goalRead: ["today", "view"],
  goalProgressAdd: ["today", "use"],
  goalDocSave: ["today", "manage"],
  goalNoteSave: ["today", "manage"],
  goalLetterRead: ["today", "use"],
  goalLeads: "owner",
  goalLeadRespond: "owner",
  // Spaces ("spaces-v1", docs/spaces.md). The scope key stays `today`. Each also needs the space (spaceRule below).
  "spaces.read": ["today", "view"],
  "spaces.create": ["today", "create"],
  "spaces.rename": ["today", "manage"],
  "spaces.remove": ["today", "delete"],
  "spaces.setProject": "owner",
  "spaces.setPanelProject": "owner",
  "spaces.newPanel": ["today", "create"],
  "spaces.ask": ["today", "use"],
  "spaces.movePanel": ["today", "manage"],
  "spaces.patchState": ["today", "use"],
  "spaces.note": ["today", "use"],
  "spaces.removeNote": ["today", "use"],
  "spaces.dbQuery": ["today", "view"],
  "spaces.dbExec": ["today", "use"],
  "spaces.versions": ["today", "view"],
  "spaces.rollback": ["today", "manage"],
  "spaces.exportSnapshot": ["today", "view"],
  // A maker can always take sharing back, so sharing needs only to see spaces; widening is checked in spaceRule.
  "link.spaces.share": ["today", "view"],
  "link.spaces.newLink": ["today", "manage"],
  "link.spaces.arrange": ["today", "view"],
  "link.spaces.seen": ["today", "view"],
  "link.spaces.notify": ["today", "view"],
  "link.spaces.here": ["today", "view"],
  "link.team.setLinkSharing": "owner",
  // Admin mode: whether this owner device is shown every member's spaces, bots and chats.
  "link.team.setAdminMode": "owner",
  // Sections on the Chats screen are each person's own view of their chats.
  "link.chats.addSection": ["agents", "view"],
  "link.chats.renameSection": ["agents", "view"],
  "link.chats.deleteSection": ["agents", "view"],
  "link.chats.orderSections": ["agents", "view"],
  "link.chats.setSection": ["agents", "view"],
  "link.chats.setMessagePin": ["agents", "view"],
  skills: ["skills", "read"],
  readSkill: ["skills", "read"],
  "skills.upload": ["skills", "create"],
  // A script command runs on the owner's computer, so only the owner reads its script or saves one ("script-commands-v1"). Running one is a member's too when their role may use skills (turnAccess, desktop/team-turn.mjs).
  "skills.saveScript": "owner",
  "skills.readScript": "owner",
  // Marketplace format version 2: anyone who may read skills sees the listings and their reviews. An
  // install can give skills and plugins to bots and make a bot with routines, so it is the owner's.
  "market.catalog": ["skills", "read"],
  "market.skillImage": ["skills", "read"],
  "market.skillPreview": ["skills", "read"],
  "market.packPreview": ["skills", "read"],
  "market.templatePreview": ["agents", "create"],
  "market.skillInstall": "owner",
  "market.packInstall": "owner",
  "market.templateInstall": "owner",
  "market.recipeList": ["skills", "read"],
  "market.recipePreview": ["skills", "read"],
  "market.recipeInstall": "owner",
  "market.recipeUninstall": "owner",
  "market.recipeDraftPreview": "owner",
  "market.recipeDraftInstall": "owner",
  "market.recipeDraftExport": "owner",
  // The direct apps catalog: anyone who sees tools may read it. A member who may use tools adds
  // their own accounts ("app-accounts-v1"): the computer makes each one theirs alone, used only in
  // their turns, and never lets them change the owner's or another member's (desktop/mcp-catalog.mjs).
  "mcpCatalog.list": ["mcp", "view"],
  "mcpCatalog.add": ["mcp", "use"],
  "mcpCatalog.addMail": ["mcp", "use"],
  "mcpCatalog.removeAccount": ["mcp", "use"],
  saveSkill: ["skills", "create"],
  removeSkill: ["skills", "delete"],
  setSkillEnabled: ["skills", "manage"],
  removeSkillFolder: ["skills", "manage"],
  saveMcpServer: ["mcp", "create"],
  setMcpServerEnabled: ["mcp", "manage"],
  setBackgroundSync: "owner",
  setSourceRecordTypes: "owner",
  removeMcpServer: ["mcp", "delete"],
  testMcpServer: ["mcp", "use"],
  // A member signs in only to their own accounts: the computer checks the server is theirs (desktop/device-call.mjs).
  signInMcpServer: ["mcp", "use"],
  cancelMcpSignIn: ["mcp", "use"],
  signOutMcpServer: ["mcp", "use"],
  // A sign-in in the phone's own browser, on the member's own account only (MEMBER_SERVER_CALLS below).
  "link.startMcpSignIn": ["mcp", "use"],
  "link.finishMcpSignIn": ["mcp", "use"],
  importMcpServers: "owner",
  credentials: "owner",
  removeCredential: "owner",
  createProject: "owner",
  updateProject: "owner",
  editProjectFolder: "owner",
  setChatFolder: "owner",
  chatProjectFolder: "owner",
  cloneProjectRepository: "owner",
  renameProject: "owner",
  removeProject: "owner",
  projectChanges: "owner",
  projectDiff: "owner",
  projectCommit: "owner",
  // Jobs make worktrees, run the repository's setup and merge into the checkout: the owner's alone.
  projectJobSetup: "owner",
  approveJobSetup: "owner",
  startProjectJob: "owner",
  projectJobStatus: "owner",
  bringInJob: "owner",
  catchUpJob: "owner",
  removeJobWorktree: "owner",
  startJobTurn: "owner",
  addTodo: ["projects", "contribute"],
  addProjectArtifact: "owner",
  removeProjectArtifact: "owner",
  projectArtifacts: ["projects", "files"],
  // A project's notebook ("project-notebook-v1") reads bots' notes from work nobody watched, and writes as the owner: the owner's alone.
  projectNotebook: "owner",
  saveProjectNote: "owner",
  // A channel's shared work ("channel-work-v1"): its goals like a project's to-dos, the rest the owner's.
  "channelWork.saveGoal": ["projects", "contribute"],
  "channelWork.removeGoal": ["projects", "contribute"],
  "channelWork.repositories": "owner",
  "channelWork.grow": "owner",
  "channelWork.update": "owner",
  "channelWork.saveBrief": "owner",
  "channelWork.history": "owner",
  "channelWork.restore": "owner",
  "channelWork.attachRepo": "owner",
  "channelWork.detachRepo": "owner",
  "channelWork.syncRepo": "owner",
  "channelWork.resolveConflict": "owner",
  resolveProjectNote: "owner",
  // Who from outside may read a channel ("channel-guests-v1"): the owner decides.
  guestLinks: "owner",
  createGuestLink: "owner",
  updateGuestLink: "owner",
  renewGuestLink: "owner",
  turnOffGuestLink: "owner",
  previewGuests: "owner",
  updateTodo: ["projects", "contribute"],
  deleteTodo: ["projects", "deleteTodo"],
  moveTodo: ["projects", "contribute"],
  wikiTree: ["wiki", "view"],
  wikiPage: ["wiki", "view"],
  saveWikiPage: ["wiki", "manage"],
  createWikiPage: "owner",
  createWikiPageFor: "owner",
  createWikiFolder: "owner",
  moveWiki: "owner",
  deleteWiki: "owner",
  searchWiki: ["wiki", "view"],
  wikiHistory: "owner",
  wikiVersion: "owner",
  restoreWikiVersion: "owner",
  wikiExportPlan: "owner",
  exportWikiFile: "owner",
  usage: "owner",
  usageTurns: "owner",
  chatUsage: "owner",
  chatCache: "owner",
  usagePrices: "owner",
  exportUsageText: "owner",
  exportUsageFile: "owner",
  cacheInfo: "owner",
  clearCache: "owner",
  clearNativeBrowserProfile: "owner",
  workspaceStats: "owner",
  workspacePrune: "owner",
  providerUsage: "owner",
  consumeProviderResetCredit: "owner",
  testNotification: "owner",
  listFolders: "owner",
  addProjectFolder: "owner",
  addSkillFolderAt: "owner",
  "artifacts.list": "owner",
  "artifacts.saveMarkdown": "owner",
  // A chat's workspace files ("workspace-files-v1"): the owner's alone. It reaches any folder the computer lets the app read, as artifacts.read does for the owner.
  "files.places": "owner",
  "files.list": "owner",
  "files.find": "owner",
  // A member sees the pictures and files of the chats they are in: the app answers a member from those chats'
  // artifacts alone, never any other file on the computer (desktop/artifacts.mjs, desktop/device-call.mjs).
  "artifacts.read": ["agents", "chat"],
  "artifacts.thumbnail": ["agents", "chat"],
  "artifacts.resolve": ["agents", "chat"],
  sidePane: ["agents", "chat"],
  "plugins.marketplaces": ["plugins", "view"],
  "plugins.refresh": ["plugins", "view"],
  "plugins.addMarketplace": ["plugins", "manage"],
  "plugins.removeMarketplace": ["plugins", "manage"],
  "plugins.browse": ["plugins", "view"],
  "plugins.preview": ["plugins", "view"],
  "plugins.install": ["plugins", "install"],
  "plugins.addFolder": "owner",
  "plugins.configure": ["plugins", "manage"],
  "plugins.setBots": ["plugins", "manage"],
  "plugins.setEnabled": ["plugins", "manage"],
  "plugins.update": ["plugins", "manage"],
  "plugins.uninstall": ["plugins", "uninstall"],
  // Standalone hooks run a command on this computer at a chat's events: the owner's alone ("hooks-v1").
  "hooks.list": "owner",
  "hooks.create": "owner",
  "hooks.update": "owner",
  "hooks.setEnabled": "owner",
  "hooks.remove": "owner",
  "hooks.test": "owner",
  "hooks.runs": "owner",
  "market.hookPreview": "owner",
  "market.hookInstall": "owner",
  "piPackages.list": ["plugins", "view"],
  "piPackages.setEnabled": ["plugins", "manage"],
  "piPackages.remove": ["plugins", "uninstall"],
  "agents.browse": ["agents", "create"],
  "agents.template": ["agents", "create"],
  "composio.catalog": "owner",
  "composio.connected": "owner",
  "composio.accounts": "owner",
  "composio.connect": "owner",
  "composio.removeAccount": "owner",
  // A chat's Connect card uses the computer's own Composio account: its owner presses Connect or Not now.
  "composio.cardOpen": "owner",
  "composio.cardCheck": "owner",
  "composio.cardDismiss": "owner",
  // An MCP App's view in a chat: seeing it is the chat's; its calls use the computer's tool servers.
  "mcpApps.view": ["agents", "chat"],
  "mcpApps.callTool": ["mcp", "use"],
  "mcpApps.readResource": ["mcp", "use"],
  "link.follow": ["agents", "view"],
  "link.unfollow": ["agents", "view"],
  "link.peer.config": ["agents", "view"],
  "link.peer.offer": ["agents", "view"],
  "link.peer.candidate": ["agents", "view"],
  "link.peer.close": ["agents", "view"],
  "link.profile.bind": ["settings", "view"],
  "link.profile.unbind": ["settings", "view"],
  "link.sync": ["agents", "view"],
  "link.messages": ["agents", "view"],
  "link.step": ["agents", "view"],
  "link.setLook": ["agents", "manage"],
  "link.unpair": ["settings", "view"],
  // A person sets or clears their own picture, and nobody else's ("people-avatars-v1").
  setMyAvatar: ["settings", "view"],
  "link.push.register": ["settings", "view"],
  "link.push.prefs": ["settings", "view"],
  "link.push.unregister": ["settings", "view"],
  "link.push.presence": ["settings", "view"],
  "link.push.activity": ["settings", "view"],
  "link.push.sealTest": ["settings", "view"],
  "link.chat.typing": ["agents", "chat"],
  "link.push.test": "owner",
  // Anyone on the team may report a bug or ask for a feature; the relay limits each computer.
  "link.feedback.send": ["settings", "view"],
  "link.voice.set": "owner",
  "link.voice.key": "owner",
  // The voices a provider lists, for choosing a bot's own voice ("bot-voice-v1"): a role that manages bots needs it, and it lists only names.
  "link.voice.options": ["agents", "manage"],
  "link.voice.previewLive": ["agents", "manage"],
  // Local speech models: a role that manages bots may see and hear them to choose a bot's voice; only the owner changes this computer.
  "link.voice.models.list": ["agents", "manage"],
  "link.voice.models.plan": ["agents", "manage"],
  "link.voice.models.status": ["agents", "manage"],
  "link.voice.models.preview": ["agents", "manage"],
  "link.voice.models.install": "owner",
  "link.voice.models.cancel": "owner",
  "link.voice.models.remove": "owner",
  "link.voice.transcribe": ["agents", "chat"],
  // Where a recording would go ("stt-destination-v1"): a provider name and an address, no key. As transcribe.
  "link.voice.sttDestination": ["agents", "chat"],
  "link.voice.speak": ["agents", "chat"],
  "link.voice.live": ["agents", "chat"],
  "link.voice.endLive": ["agents", "chat"],
  // A person's own phone: its switches, and answers to what bots ask of it. The link binds each to the
  // calling device (server.mjs), so a member only ever reaches their own phone ("member-device-v1").
  "link.device.sources": ["agents", "chat"],
  "link.screenAssist": "owner",
  "link.device.answer": ["agents", "chat"],
  "link.device.file": ["agents", "chat"],
  "link.device.geofence": "owner",
  "link.browser.state": "owner",
  "link.browser.answer": "owner",
  // Gadgets (gadget.mjs) are the owner's: an owner device names one, and a gadget makes its own calls.
  "link.gadgets.add": "owner",
  "link.gadget.hello": "owner",
  "link.gadget.set": "owner",
  "link.gadget.say": "owner",
  "link.gadget.hear": "owner",
  "link.gadget.speak": "owner",
  "link.gadget.face": "owner",
  "link.gadgets.configure": "owner",
  "link.gadgets.wifi": "owner",
  "link.gadgets.restart": "owner",
  "link.devices.list": "owner",
  "link.devices.rename": "owner",
  "link.devices.setPerson": "owner",
  "link.devices.remove": "owner",
  "link.devices.pairStart": "owner",
  "link.devices.pairCancel": "owner",
  "link.host.rename": "owner",
  "link.frame.page": ["today", "view"],
  "link.frame.chat": ["today", "view"],
  "link.upload": ["agents", "chat"],
  "link.pullRequests": "owner",
  "link.pullRequest": "owner",
  "link.pullRequestDiff": "owner",
  "link.credentials.save": "owner",
  "link.credentials.remove": "owner",
  "link.credentials.check": "owner",
  "link.credentials.managers": "owner",
  "link.credentials.unlock": "owner",
  "link.credentials.lock": "owner",
  "link.credentials.vaults": "owner",
  "link.credentials.items": "owner",
  "link.credentials.item": "owner",
  "link.credentials.link": "owner",
  "link.credentials.copy": "owner",
  "link.credentials.grants": "owner",
  "link.credentials.setGrant": "owner",
  "link.credentials.revokeGrant": "owner",
  "link.credentials.audit": "owner",
  "link.recipients.grants": "owner",
  "link.recipients.setGrant": "owner",
  "link.recipients.revokeGrant": "owner",
  "link.recipients.audit": "owner",
  "link.otp.list": "owner",
  "link.otp.revoke": "owner",
  "link.credentials.protonPassInstallPlan": "owner",
  "link.credentials.protonPassInstall": "owner",
  "link.credentials.protonPassSignInStart": "owner",
  "link.credentials.protonPassSignInRead": "owner",
  "link.credentials.protonPassSignInInput": "owner",
  "link.credentials.protonPassSignInCancel": "owner",
  "link.credentials.protonPassDisconnect": "owner",
  "link.screen.info": "owner",
  "link.screen.tab": "owner",
  "link.screen.video.open": "owner",
  "link.screen.video.read": "owner",
  "link.screen.video.close": "owner",
  "link.screen.frame": "owner",
  "link.screen.input": "owner",
  "link.screen.stop": "owner",
  "link.screen.grant.begin": "owner",
  "link.screen.grant.confirm": "owner",
  "link.screen.revoke": "owner",
  "link.team.get": "owner",
  "link.team.saveRole": "owner",
  "link.team.deleteRole": "owner",
  "link.team.saveGroup": "owner",
  "link.team.deleteGroup": "owner",
  "link.team.createInvite": "owner",
  "link.team.revokeInvite": "owner",
  "link.team.approve": "owner",
  "link.team.deny": "owner",
  "link.team.moveMember": "owner",
  "link.team.removeMember": "owner",
  "link.team.rename": "owner",
  "link.team.renameMember": "owner",
  // The people in a chat ("team-people-v1"): its creator or the owner invites; an invited person may leave.
  "link.team.inviteToChat": ["agents", "chat"],
  "link.team.removeFromChat": ["agents", "view"],
  // The node host and the tool servers' vault reset from an owner's own device ("node-remote-v1", methods.mjs OWNER_REMOTE_METHODS).
  nodeStatus: "owner",
  nodeSetup: "owner",
  nodeRename: "owner",
  nodePause: "owner",
  nodeSetWholeComputer: "owner",
  nodeSetExecMode: "owner",
  nodeAddAllowlistRule: "owner",
  nodeRemoveAllowlistRule: "owner",
  nodeAuditLog: "owner",
  nodeShareProject: "owner",
  nodeRevokeGrant: "owner",
  nodeDisconnect: "owner",
  nodeConvertInspect: "owner",
  nodeConvertPlan: "owner",
  nodeConvertRun: "owner",
  nodeConvertStatus: "owner",
  nodeConvertUndo: "owner",
  resetVault: "owner",
  // This computer's phone access, its relay and its screen level, from an owner's own device ("owner-host-v1").
  "link.host.status": "owner",
  "link.host.setRelay": "owner",
  "link.host.resetRelay": "owner",
  "link.host.setScreen": "owner",
  nodeHostStatus: "owner",
  nodeHostSetup: "owner",
  nodeHostUpdate: "owner",
  nodeHostPause: "owner",
  nodeHostDisconnect: "owner",
  nodeHostRevokeGrant: "owner",
  "claudeArtifacts.status": "owner",
  "claudeArtifacts.setModel": "owner",
  "claudeArtifacts.setBotApproval": "owner",
  "claudeArtifacts.revokeBotApproval": "owner",
  // Image generation ("image-gen-v1"): its settings and keys spend the owner's providers. "Try again" on a chat's
  // picture is for the people in that chat, as sending is.
  "images.settings": "owner",
  "avatars.generate": "owner",
  "avatars.result": "owner",
  "avatars.cancel": "owner",
  "avatars.save": "owner",
  "avatars.list": "owner",
  "avatars.read": "owner",
  "images.set": "owner",
  "images.setKey": "owner",
  "images.test": "owner",
  "images.retry": ["agents", "chat"],
  // Channel Hooks ("channels-v1"): strictly owner-only.
  channelsList: "owner",
  channelRemoteBots: "owner",
  channelAdd: "owner",
  channelUpdate: "owner",
  channelRemove: "owner",
  channelBind: "owner",
  channelSetPolicy: "owner",
  channelPause: "owner",
  channelResume: "owner",
  channelPairList: "owner",
  channelPairApprove: "owner",
  channelPairDeny: "owner",
  channelTest: "owner",
  channelLogs: "owner",
  channelNotifyDestinations: "owner",
  walletProfile: "owner",
  walletSaveProfile: "owner",
  shopWalletStatus: "owner",
  shopWalletAction: "owner",
  // Link Agent Wallet & payments ("payments-v1"): strictly owner-only.
  linkWalletStatus: "owner",
  linkWalletConnectStart: "owner",
  linkWalletConnectPoll: "owner",
  linkWalletConnectCancel: "owner",
  linkWalletDisconnect: "owner",
  linkWalletList: "owner",
  linkWalletCancel: "owner",
  linkWalletAudit: "owner",
  // Live iOS Simulator & Android Emulator viewer/control ("simulators-v1"): strictly owner-only.
  "simulators.status": "owner",
  "simulators.install": "owner",
  "simulators.hosts": "owner",
  "simulators.list": "owner",
  "simulators.boot": "owner",
  "simulators.shutdown": "owner",
  "simulators.frame": "owner",
  "simulators.input": "owner",
  "simulators.open": "owner",
};

export const TEAM_METHODS = Object.freeze(Object.fromEntries(Object.entries(POLICY).map(([name, value]) => [name, value === "owner" ? "owner" : Object.freeze(value)])));

const nameOf = (value, field, limit) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > limit || /[\u0000-\u001f\u007f]/.test(text)) throw new Error("Give the " + field + " a name of up to " + limit + " characters.");
  return text;
};
const idOf = (value, prefix, field) => {
  const id = typeof value === "string" ? value.trim() : "";
  const fixed = field === "role" ? ["r_guest", "r_collab", "r_admin"] : ["g_everyone"];
  const shape = field === "role" ? /^r_[0-9A-HJKMNP-TV-Z]{10}$/i : /^g_[A-Za-z0-9_-]{1,45}$/;
  if (!fixed.includes(id) && !shape.test(id)) throw new Error("That " + field + " is no longer available.");
  return id;
};

/** One role after its permissions and bot list have been checked. Non-view actions imply their first action. */
export function cleanRole(role) {
  if (!role || typeof role !== "object" || Array.isArray(role)) throw new Error("That role can't be saved.");
  const id = idOf(role.id, "r_", "role");
  const name = nameOf(role.name, "role", 40);
  if (!role.perms || typeof role.perms !== "object" || Array.isArray(role.perms) || Object.keys(role.perms).some((scope) => !SCOPES.includes(scope))) throw new Error("That role has a permission Botkins doesn't know.");
  const perms = {};
  for (const scope of SCOPES) {
    if (EXTENDED.includes(scope) && !Object.hasOwn(role.perms, scope)) continue;
    const values = role.perms?.[scope];
    if (!Array.isArray(values) || values.some((action) => !SCOPE_ACTIONS[scope].includes(action))) throw new Error("That role has a permission Botkins doesn't know.");
    const kept = [...new Set(values)];
    const first = SCOPE_ACTIONS[scope][0];
    if (kept.some((action) => action !== first) && !kept.includes(first)) kept.unshift(first);
    perms[scope] = SCOPE_ACTIONS[scope].filter((action) => kept.includes(action));
  }
  if (role.bots !== "all" && (!Array.isArray(role.bots) || role.bots.length > 200 || role.bots.some((bot) => typeof bot !== "string" || !bot || bot.length > 200))) throw new Error("Choose which bots this role can see.");
  if (role.projects !== undefined && (!Array.isArray(role.projects) || role.projects.length > 200 || role.projects.some((id) => typeof id !== "string" || !id || id.length > 200))) throw new Error("Choose which projects this role can see.");
  const limits = {};
  for (const field of ["pages", "workflows"]) {
    const list = role[field];
    if (list === undefined) continue;
    if (list === "all") { limits[field] = "all"; continue; }
    if (!Array.isArray(list) || list.length > 500 || list.some((item) => typeof item !== "string" || !item.trim() || item.length > 512 || /[\x00-\x1f]/.test(item))) throw new Error("Choose which " + field + " this role can see.");
    limits[field] = [...new Set(list)];
  }
  if (role.isolated !== undefined) {
    if (typeof role.isolated !== "boolean") throw new Error("Choose a valid runtime.");
    limits.isolated = role.isolated;
  }
  return { id, name, perms, ...limits, ...(role.projects !== undefined && { projects: [...new Set(role.projects)] }), bots: role.bots === "all" ? "all" : [...new Set(role.bots)] };
}

export function cleanGroup(group) {
  if (!group || typeof group !== "object" || Array.isArray(group)) throw new Error("That group can't be saved.");
  return { id: idOf(group.id, "g_", "group"), name: nameOf(group.name, "group", 40), roleId: idOf(group.roleId, "r_", "role") };
}

/** Invite codes accept the familiar Crockford aliases and ignore spaces and dashes. */
export function normalizeCode(value) {
  return String(value ?? "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0").replace(/[\s-]/g, "");
}
/** A ten-character invite code as people read it. */
export function formatCode(value) {
  const code = normalizeCode(value);
  return code.length === 10 ? code.slice(0, 5) + "-" + code.slice(5) : code.replace(/(.{4})(?=.)/g, "$1-");
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newInviteCode() {
  let out = "";
  for (const byte of random(10)) out += CROCKFORD[byte & 31];
  return out;
}
export const generateInviteCode = newInviteCode;

export const inviteLookup = (code) => createHash("sha256").update("botkins-invite-v1:" + normalizeCode(code)).digest("base64url");
export function inviteLink(code, serverKey, relayBase = "https://relay.botkins.app") {
  const origin = (() => {
    try {
      return new URL(relayBase).origin;
    } catch {
      return "https://relay.botkins.app";
    }
  })();
  return origin + "/join#c=" + encodeURIComponent(normalizeCode(code)) + "&k=" + encodeURIComponent(serverKey);
}

export function defaultTeam() {
  return {
    name: "My team",
    roles: BUILTIN_ROLES.map((role) => ({ id: role.id, name: role.name, perms: Object.fromEntries(SCOPES.map((scope) => [scope, [...role.perms[scope]]])), bots: role.bots === "all" ? "all" : [...role.bots] })),
    groups: [{ ...EVERYONE_GROUP }],
    members: [],
    invites: [],
    requests: [],
    chats: {},
    views: {},
    // "spaces-v1": how each space is shared, copies still to delete from a relay, and the owner's switch for links.
    spaces: {},
    spaceCopies: [],
    linkSharing: false,
  };
}

export function hasAction(perms, scope, action) {
  const actions = perms?.[scope] ?? inherited(perms, scope);
  return Array.isArray(actions) && actions.includes(action);
}

/** The same create permissions apply on the link and on the workspace that installs the bundle. */
export function bundleCreateRefusal(perms, bundle) {
  if (bundle?.skills?.length && !hasAction(perms, "skills", "create")) return "Your team role cannot create bundled skills.";
  if (bundle?.routines?.length && !hasAction(perms, "routines", "create")) return "Your team role cannot create bundled routines.";
  return "";
}

const ISOLATED_CALLS = new Set([
  "link.chat.typing", "link.messages", "link.step", "link.team.removeFromChat", "link.chats.setSection", "link.chats.setMessagePin",
  "createChat", "mainChat", "send", "stop", "unqueue", "setChatFlags", "markChatsRead", "exportChatText", "mentionables",
  "wikiTree", "wikiPage", "saveWikiPage", "workflowsList", "projectArtifacts", "artifacts.read", "artifacts.thumbnail",
  "addTodo", "updateTodo", "moveTodo", "deleteTodo", "channelWork.saveGoal", "channelWork.removeGoal", "saveTask", "moveTask",
]);
/** The calls on one tool server (its id first) that a member may make only on an account of their own. */
const MEMBER_SERVER_CALLS = new Set(["setMcpServerEnabled", "removeMcpServer", "testMcpServer", "signInMcpServer", "cancelMcpSignIn", "signOutMcpServer", "link.startMcpSignIn", "link.finishMcpSignIn"]);
const SELF_METHODS = new Set([
  "link.push.register",
  "link.push.prefs",
  "link.push.unregister",
  "link.push.presence",
  "link.push.activity",
  "link.push.sealTest",
  // A legacy owner/member connection may bind only its own existing profile principal.
  "link.profile.bind",
  // Explicitly unbinds only that principal's host grant and its profile-backed devices.
  "link.profile.unbind",
  "link.sync",
  // A member may always leave: it removes only their own device.
  "link.unpair",
  // A person's own picture is always theirs to set: the link sets the caller's, never anyone else's.
  "setMyAvatar",
  "link.feedback.send",
]);
const BOT_METHODS = new Set(["updateBot", "setBotProactive", "proactiveAct", "proactiveTraces", "proactiveTrace", "setBotFlags", "makePrimary", "reorderBots", "deleteBot", "duplicateBot", "setBotAccess", "setBotIntegrations", "botTools", "setBotToolPolicy", "botMemory", "setBotMemory", "botMemoryHistory", "botMemorySearch", "botMemoryExplain", "botMemoryForget", "botMemoryUndoForget", "botMemoryErase", "setBotContinuityShare", "botMemoryImportConnectors", "botMemoryImportUploadChunk", "botMemoryImportParse", "botMemoryImportStatus", "botMemoryImportConfirm", "botMemoryImportCancel", "botProfile", "setBotProfile", "botVoiceContext", "rebuildBotVoiceContext", "botLearning", "setBotLearning", "saveTemplate", "exportTemplateText", "link.setLook"]);
const CHAT_METHODS = new Set(["updateTopicChannel", "changeMainFork", "setChatFlags", "renameChat", "regenerateChatTitle", "exportChatText", "deleteChat", "forkChat", "reactToMessage", "chat.a2uiAction", "chat.a2uiFunction", "chat.a2uiPatchData", "warmChat", "setChatProject", "recordVoiceLine", "send", "stop", "stopHelper", "childWorkDetail", "messageWorker", "unqueue", "sendNow", "compact", "sideQuestion", "clearApprovals", "link.messages", "link.step", "sidePane", "changeSchedule", "link.voice.live", "link.team.inviteToChat", "link.team.removeFromChat", "link.chats.setSection", "link.chats.setMessagePin", "mcpApps.view", "mcpApps.callTool", "mcpApps.readResource", "images.retry"]);
/** What only the person who started a chat (or the owner) may do to it; someone invited may not. */
const CREATOR_METHODS = new Set(["updateTopicChannel", "changeMainFork", "renameChat", "regenerateChatTitle", "deleteChat", "setChatProject", "changeSchedule", "setModel", "clearApprovals", "compact", "link.team.inviteToChat"]);
/** A routine is its chat: these take the routine's (chat's) id first ("routine-owner-v1"). */
const ROUTINE_METHODS = new Set(["updateRoutine", "setRoutineEnabled", "deleteRoutine", "runRoutine", "duplicateRoutine", "routineRuns", "routineRunDetail"]);

/** The owner as a person in a chat, beside the members' ids. */
export const OWNER = "owner";
/** The person a principal is: "owner", or a member's id. */
export const personOf = (principal) => (principal?.kind === "member" ? principal.memberId : OWNER);
/** A chat's people ("team-people-v1"): who started it, and who was invited. Kept in the team, by chat id. */
export function chatPeople(team, chat) {
  if (chat?.hostDispatch) return { createdBy: OWNER, invited: [] };
  const invited = chat && !chat.main ? team?.chats?.[chat.id] : undefined;
  return { createdBy: chat?.createdBy || OWNER, invited: Array.isArray(invited) ? [...invited] : [] };
}
/** Whether a person is in a chat: they started it, or were invited. */
export function inChat(team, chat, person) {
  if (!chat) return false;
  const people = chatPeople(team, chat);
  return people.createdBy === person || people.invited.includes(person);
}
/** The most people a chat holds, its creator included. */
export const MAX_CHAT_PEOPLE = 20;

/**
 * A member's own view ("team-people-v1"): the bots they hid or pinned and their order, and their
 * flags on chats. Kept in the team by member id, never in the workspace, so one person's view is
 * never another's. `seen` is the chat's time when the member last marked it read.
 */
export function viewOf(team, memberId) {
  const view = team?.views?.[memberId];
  return {
    bots: view?.bots ?? {},
    order: Array.isArray(view?.order) ? view.order : [],
    chats: view?.chats ?? {},
    ...(view?.spaces && { spaces: view.spaces }),
    ...(view?.chatSections && { chatSections: view.chatSections }),
    ...(view?.messagePins && { messagePins: view.messagePins }),
    ...(typeof view?.showRoutineChats === "boolean" && { showRoutineChats: view.showRoutineChats }),
    ...(view?.chatDisplay && typeof view.chatDisplay === "object" && { chatDisplay: view.chatDisplay }),
    ...(Array.isArray(view?.carouselOrder) && { carouselOrder: view.carouselOrder }),
    ...(Array.isArray(view?.chatChipOrder) && { chatChipOrder: view.chatChipOrder }),
    ...(Array.isArray(view?.taskFilters) && { taskFilters: view.taskFilters }),
  };
}

// ── Sections on the Chats screen ("chat-sections-v1") ───────────────────────────────────────
export const CHAT_SECTION_LIMITS = { sections: 30, name: 40 };
/**
 * A person's own sections for their chats, with nothing missing: `list` in their order, and `of`,
 * chat id → section id, without anything that names a section they no longer have. `person` is
 * "owner" or a member's id.
 */
export function chatSectionsOf(team, person) {
  const held = team?.views?.[person]?.chatSections;
  const list = (Array.isArray(held?.list) ? held.list : []).filter((section) => typeof section?.id === "string" && typeof section?.name === "string").map((section) => ({ id: section.id, name: section.name, ...(section.filters && { filters: section.filters }) }));
  const known = new Set(list.map((section) => section.id));
  const of = Object.fromEntries(Object.entries(held?.of && typeof held.of === "object" ? held.of : {}).filter(([, id]) => known.has(id)));
  return { list, of };
}
/** A person's chats with the section each is in: theirs, never another person's. */
export function withChatSections(chats, held, matches) {
  return (chats ?? []).map((chat) => {
    const { sectionId: _other, matchedSectionIds: _matches, ...rest } = chat;
    return { ...rest, ...(Object.hasOwn(held.of, chat.id) && { sectionId: held.of[chat.id] }), ...(matches?.[chat.id] && { matchedSectionIds: matches[chat.id] }) };
  });
}

/** A person's saved pins, with malformed or duplicate entries omitted. Pins survive a message being deleted. */
export function messagePinsOf(team, person, chatId) {
  const held = team?.views?.[person]?.messagePins?.[chatId];
  if (!Array.isArray(held)) return [];
  const seen = new Set();
  return held.flatMap((pin) => {
    if (!pin || typeof pin !== "object" || !Number.isSafeInteger(pin.index) || pin.index < 0 || typeof pin.preview !== "string" || !Number.isFinite(pin.pinnedAt)) return [];
    const fork = typeof pin.fork === "string" && pin.fork.length ? pin.fork : undefined;
    const key = JSON.stringify([fork ?? null, pin.index]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ index: pin.index, preview: pin.preview, ...(Number.isFinite(pin.time) && { time: pin.time }), ...(fork !== undefined && { fork }), pinnedAt: pin.pinnedAt }];
  });
}
export function messagePinsMapOf(team, person) {
  const held = team?.views?.[person]?.messagePins;
  if (!held || typeof held !== "object" || Array.isArray(held)) return {};
  return Object.fromEntries(Object.keys(held).map((chatId) => [chatId, messagePinsOf(team, person, chatId)]));
}
/** Adds the caller's pins to each accessible chat summary; an empty array is intentional for capable hosts. */
export function withMessagePins(chats, byChat = {}) {
  return (chats ?? []).map((chat) => {
    const { messagePins: _other, ...rest } = chat;
    return { ...rest, messagePins: Array.isArray(byChat[chat.id]) ? byChat[chat.id] : [] };
  });
}

// ── Spaces ("spaces-v1"; docs/spaces.md) ────────────────────────────────────────────────────
// A space is a named page of panels. Its content is the app's; who may open it and each person's
// own view of the list are kept here, in the team. A space with no entry is private.

export const SPACE_ACCESS = ["private", "members", "team", "link"];
export const SPACE_LIMITS = { grants: 60, spaces: 60 };
const BUILTINS = ["today", "feed", "ideas", "goals"];
const GONE_SPACE = "This space no longer exists.";
const GONE_PANEL = "This panel no longer exists.";
const GONE_CARD = "This item no longer exists.";
const LOOK_ONLY = "You can look at this space, not change it.";
const MAKER_ONLY = "Only the person who made this space can do that.";

/** Who made a space: the member named on it, else the owner. */
export const makerOf = (space) => space?.createdBy || OWNER;

/** How a space is shared, with nothing missing: private unless the team says otherwise. */
export function spaceShare(team, spaceId) {
  const entry = team?.spaces && Object.hasOwn(team.spaces, spaceId) ? team.spaces[spaceId] : null;
  const access = SPACE_ACCESS.includes(entry?.access) ? entry.access : "private";
  const grants = (Array.isArray(entry?.grants) ? entry.grants : []).filter((grant) => typeof grant?.id === "string").map((grant) => ({ id: grant.id, can: grant.can === "edit" ? "edit" : "view" }));
  return { access, grants: access === "members" ? grants : [], teamCan: entry?.teamCan === "edit" ? "edit" : "view", ...(entry?.share && { share: entry.share }) };
}

/**
 * What a person may do with a space: "own" (its maker, and the host's owner for every space),
 * "edit", "view", or null when the space does not exist for them. A member's role applies on top
 * (spaceRule). This one function decides for the link host, the window and the app.
 */
export function spaceCan(team, space, person, { plain = false } = {}) {
  if (!space || typeof person !== "string" || !person) return null;
  // `plain` asks what the owner would have as any other person: what the owner is part of (Admin mode off).
  if ((person === OWNER && !plain) || makerOf(space) === person) return "own";
  const share = spaceShare(team, space.id);
  if (share.access === "members") return share.grants.find((grant) => grant.id === person)?.can ?? null;
  if (share.access === "team" || share.access === "link") return share.teamCan;
  return null;
}
const acts = (can) => can === "own" || can === "edit";
const rank = { view: 1, edit: 2 };
/** Whether going from one sharing to another lets anyone open or change more than before. Narrowing never does. */
export function widensShare(before, after) {
  if (after.access === "link" && before.access !== "link") return true;
  const everyone = (share) => (share.access === "team" || share.access === "link" ? rank[share.teamCan] : 0);
  const of = (share, id) => Math.max(everyone(share), share.access === "members" ? (rank[share.grants.find((grant) => grant.id === id)?.can] ?? 0) : 0);
  if (everyone(after) > everyone(before)) return true;
  return after.grants.some((grant) => of(after, grant.id) > of(before, grant.id));
}

/** A person's own view of the list of spaces: order, pins, when they last opened each, and "Notify me". */
export function spacesViewOf(team, person) {
  const held = team?.views?.[person]?.spaces;
  const strings = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === "string") : null);
  const map = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
  return { order: strings(held?.order) ?? [], pinned: strings(held?.pinned), pinOrder: strings(held?.pinOrder), seen: map(held?.seen), seenItems: map(held?.seenItems), notify: map(held?.notify) };
}

/**
 * For `spaces.read`: when the person opened each of the space's panels and cards on its own, since
 * they last opened the whole space (item id → time). Only the items of that answer are named.
 */
export function seenItemsOf(view, answer) {
  const since = Number(view.seen[answer?.id]) || 0;
  const ids = [...(answer?.panels ?? []), ...(answer?.cards ?? [])].map((item) => item?.id).filter((id) => typeof id === "string");
  return Object.fromEntries(ids.flatMap((id) => (Number(view.seenItems?.[id]) > since ? [[id, Number(view.seenItems[id])]] : [])));
}

/** When a person last saw one item of a space (a panel or card they opened), or when they last opened the space, whichever is later. */
export const itemSeenAt = (view, spaceId, itemId) => Math.max(Number(view.seen[spaceId]) || 0, Number(view.seenItems?.[itemId]) || 0);

/**
 * What a space's maker and the owner are told of its link: its address while it is out; "leaving"
 * while a copy is still being taken back from the relay; "off" while the space is shared by link
 * and links are off (the relay is off).
 */
function linkFields(share, context, spaceId) {
  const link = share.share && context.linkOf ? context.linkOf(share.share) : null;
  const leaving = context.leaving?.has?.(spaceId) === true;
  return { ...(link && { link }), ...(leaving ? { linkState: "leaving" } : (share.access === "link" || share.share) && !link && context.linkOf && { linkState: "off" }) };
}

/**
 * The `spaces` part for one person: the spaces they can open, pinned first, as `SpaceSummary[]`.
 * `records` is the app's list (`SpaceRecord & { items }`), which is never sent as it is.
 * `context`: `role` (a member's; none for the owner), `names` (person id → name), `here`
 * (space id → people looking now), `linkOf(share)` (a link's address, or null while links are off)
 * and `leaving` (the ids of spaces whose link is still being taken back).
 */
export function spaceView(team, records, person, context = {}) {
  const role = person === OWNER ? null : context.role;
  if (person !== OWNER && !hasAction(role?.perms, "today", "view")) return [];
  const view = spacesViewOf(team, person);
  const nameOf = (id) => context.names?.get?.(id) ?? (id === OWNER ? "Owner" : "");
  const sees = (botId) => person === OWNER || !botId || visible(role, botId);
  // The owner may open every space; with Admin mode off (`partOnly`) an owner device is sent only
  // the ones the owner is part of: those the owner made, and those shared with the owner.
  const part = (space) => !context.partOnly || spaceCan(team, space, person, { plain: true });
  const open = (Array.isArray(records) ? records : []).filter((space) => space && typeof space.id === "string").map((space) => ({ space, can: spaceCan(team, space, person) })).filter((entry) => entry.can && part(entry.space));
  // A person who never arranged their list starts with their own four built-in spaces pinned.
  const pinned = view.pinned ?? BUILTINS.flatMap((kind) => open.find(({ space }) => space.builtin === kind && makerOf(space) === person)?.space.id ?? []);
  const place = new Map([...pinned, ...view.order].map((id, index) => [id, index]).reverse());
  const pinOrder = view.pinOrder;
  const pinRankOf = (space, mine) => {
    if (!Array.isArray(pinOrder) || !pinOrder.length) return undefined;
    if (mine && BUILTINS.includes(space.builtin)) {
      const idx = pinOrder.indexOf("builtin:" + space.builtin);
      if (idx >= 0) return idx;
    }
    if (context.serverId) {
      const idx = pinOrder.indexOf("host:" + context.serverId + ":" + space.id);
      if (idx >= 0) return idx;
    }
    const plainIdx = pinOrder.indexOf(space.id);
    return plainIdx >= 0 ? plainIdx : undefined;
  };
  const summaries = open.flatMap(({ space, can }) => {
    const share = spaceShare(team, space.id);
    const maker = makerOf(space);
    const mine = maker === person;
    const items = (Array.isArray(space.items) ? space.items : []).filter((item) => sees(item.botId));
    const apps = Array.isArray(space.apps) ? space.apps.filter(app => sees(app.botId) && (!app.hidden || acts(can))).map(app => ({
      id: app.id, title: app.title, key: app.key, kind: app.kind, ...(app.hidden && { hidden: true }),
      changed: (Number(app.updatedAt) || 0) > itemSeenAt(view, space.id, app.id) && app.by !== person,
    })) : undefined;
    // The title of a standalone Space is itself the app's title.
    if (space.standalone && !apps?.length && (space.apps?.length || can !== "own")) return [];
    const picked = share.access === "members" && share.grants.some((grant) => grant.id === person);
    // "Once a day" for a space the person made or was picked for; off for one shared with everyone, and for a member's as the owner sees it.
    const notify = ["off", "daily", "all"].includes(view.notify[space.id]) ? view.notify[space.id] : mine || picked ? "daily" : "off";
    const isPinned = pinned.includes(space.id);
    const pinRank = isPinned ? pinRankOf(space, mine) : undefined;
    return {
      id: space.id,
      name: space.name,
      ...(apps && { apps }),
      ...(space.standalone && { standalone: true, ...(can === "own" && { external: !!share.share }) }),
      ...(BUILTINS.includes(space.builtin) && { builtin: space.builtin }),
      by: { id: maker, name: nameOf(maker) },
      mine,
      access: share.access,
      can,
      ...(share.access === "members" && { people: share.grants.map((grant) => ({ id: grant.id, name: nameOf(grant.id), can: grant.can })) }),
      ...((share.access === "team" || share.access === "link") && { teamCan: share.teamCan }),
      ...(can === "own" && linkFields(share, context, space.id)),
      ...(person === OWNER && space.projectId && { projectId: space.projectId }),
      count: items.length,
      // A person's own tick or note is not news to them (`by`: who made the item's newest change, when a person did).
      // An item the person opened since its change is not news either (`seenItems`).
      changed: Math.min(99, items.filter((item) => (Number(item.updatedAt) || 0) > itemSeenAt(view, space.id, item.id) && item.by !== person).length),
      pinned: isPinned,
      ...(pinRank !== undefined && { pinRank }),
      notify,
      here: (context.here?.get?.(space.id) ?? []).filter((one) => one.id !== person).map((one) => ({ id: one.id, name: nameOf(one.id), ...(one.panelId && { panelId: one.panelId }) })),
      rev: Number(space.rev) || 0,
      updatedAt: Number(space.updatedAt) || 0,
    };
  });
  const at = (summary) => place.get(summary.id) ?? Infinity;
  return summaries.sort((a, b) => Number(b.pinned) - Number(a.pinned) || at(a) - at(b));
}

/**
 * For the once-a-day alert: what changed in each space a person can open and wants to hear of
 * (their "Notify me" is not Off), since they last opened it or `since` (the last such alert),
 * whichever is later. Their own changes, and what their role's bots can't show, are left out, as
 * in `spaceView`. Answers `{ space: SpaceSummary, items: string[] }[]`, in the person's order.
 */
export function spaceNews(team, records, person, context = {}, since = 0) {
  const role = person === OWNER ? null : context.role;
  const view = spacesViewOf(team, person);
  const sees = (botId) => person === OWNER || !botId || visible(role, botId);
  const byId = new Map((Array.isArray(records) ? records : []).map((record) => [record?.id, record]));
  return spaceView(team, records, person, context).flatMap((space) => {
    if (space.notify === "off") return [];
    const from = (item) => Math.max(itemSeenAt(view, space.id, item.id), Number(since) || 0);
    const items = (byId.get(space.id)?.items ?? []).filter((item) => sees(item.botId) && (Number(item.updatedAt) || 0) > from(item) && item.by !== person).map((item) => item.id);
    return items.length ? [{ space, items }] : [];
  });
}

/**
 * A panel as a device is sent it (`PanelView`): never who wrote it last on the host. For a member
 * also without its project; without its chats unless they are in them; and without its routine's
 * prompt unless they may change the space.
 */
export function panelView(panel, { member = false, inChat = () => false, mayChange = false } = {}) {
  const { lastWriter: _writer, ...rest } = panel;
  if (!member) return rest;
  const { projectId: _project, chatId, refreshChatId, routine, ...shown } = rest;
  return {
    ...shown,
    ...(chatId && inChat(chatId) && { chatId }),
    ...(refreshChatId && inChat(refreshChatId) && { refreshChatId }),
    routine: routine && !mayChange ? (({ prompt: _prompt, ...kept }) => kept)(routine) : (routine ?? null),
  };
}

/** The panel a custom view belongs to: the one with an `html` block of that frame. Blocks only: never a search of what people wrote. */
export const panelOfFrame = (panels, frame) => (Array.isArray(panels) ? panels : []).find((panel) => Array.isArray(panel?.blocks) && panel.blocks.some((block) => block?.type === "html" && block.frame === frame));

/**
 * What the space of a call lets a member do, on top of their role (docs/spaces.md, "Who can do
 * what"). A space, panel or card the member cannot open answers as an unknown id does.
 */
function spaceRule(principal, team, role, method, args, lookups) {
  const me = principal.memberId;
  const may = (action) => hasAction(role.perms, "today", action);
  const canIn = (space) => spaceCan(team, space, me);
  const spaceOf = (id) => (typeof id === "string" ? lookup("space", id, lookups) : null);
  const panelOf = (id) => {
    const panel = typeof id === "string" ? lookup("panel", id, lookups) : null;
    return panel && visible(role, panel.botId) ? panel : null;
  };
  // View-only members never see hidden panels (matches desktop/spaces.mjs `read` & `_panelFor`).
  const panelVisible = (panel, space) => {
    if (!panel) return false;
    const can = canIn(space);
    return !!can && (can !== "view" || !panel.hidden);
  };
  const change = (space, gone) => {
    const can = canIn(space);
    return !can ? gone : acts(can) ? "" : LOOK_ONLY;
  };
  const own = (space) => {
    const can = canIn(space);
    return !can ? GONE_SPACE : can === "own" ? "" : MAKER_ONLY;
  };
  switch (method) {
    case "spaces.read":
    case "link.spaces.seen":
    case "link.spaces.notify":
      return canIn(spaceOf(args[0])) ? "" : GONE_SPACE;
    case "link.spaces.here":
      return args[0] == null || canIn(spaceOf(args[0])) ? "" : GONE_SPACE;
    case "spaces.rename":
    case "spaces.remove":
      return own(spaceOf(args[0]));
    case "spaces.newPanel": {
      // Projects are the owner's, a new panel's project too.
      if (args[0]?.projectId != null) return "Only the owner can do that.";
      if (!hasAction(role.perms, "agents", "chat")) return "Your team role can't do that.";
      if (args[0]?.refresh && !may("manage")) return "Your team role can't do that.";
      return change(spaceOf(args[0]?.spaceId), GONE_SPACE);
    }
    case "spaces.ask": {
      if (!hasAction(role.perms, "agents", "chat")) return "Your team role can't do that.";
      const space = spaceOf(args[0]?.spaceId);
      if (args[0]?.panelId !== undefined && panelOf(args[0].panelId)?.spaceId !== space?.id) return GONE_PANEL;
      return change(space, GONE_SPACE);
    }
    case "spaces.movePanel": {
      const panel = panelOf(args[0]);
      const from = panel ? spaceOf(panel.spaceId) : null;
      const leaving = canIn(from);
      if (!leaving) return GONE_PANEL;
      if (args[1]?.standalone && (leaving !== "own" || args[1].spaceId !== from.id || !visible(role, panel.botId))) return MAKER_ONLY;
      if (leaving !== "own" && panel.createdBy !== me) return MAKER_ONLY;
      return change(spaceOf(args[1]?.spaceId), GONE_SPACE);
    }
    case "spaces.dbQuery":
    case "spaces.versions":
    case "spaces.exportSnapshot": {
      const panel = panelOf(args[0]);
      return panel && panelVisible(panel, spaceOf(panel.spaceId)) ? "" : GONE_PANEL;
    }
    case "spaces.dbExec":
    case "spaces.rollback":
    case "spaces.patchState":
    case "spaces.note":
    case "spaces.removeNote":
    case "changePanel":
    case "routine":
    case "refreshPanel": {
      const panel = panelOf(args[0]);
      if (!panel || !panelVisible(panel, spaceOf(panel.spaceId))) return GONE_PANEL;
      return change(spaceOf(panel.spaceId), GONE_PANEL);
    }
    case "boardAct": {
      const card = typeof args[0] === "string" ? lookup("card", args[0], lookups) : null;
      return card && visible(role, card.botId) ? change(spaceOf(card.spaceId), GONE_CARD) : GONE_CARD;
    }
    case "goalCreate": {
      const data = args[0];
      if (data?.botId && !visible(role, data.botId)) return "That bot isn't available to your team role.";
      if (data?.parentGoalId) {
        const parent = lookup("card", data.parentGoalId, lookups);
        if (!parent || !visible(role, parent.botId)) return GONE_CARD;
        return change(spaceOf(parent.spaceId), GONE_CARD);
      }
      if (data?.spaceId) return change(spaceOf(data.spaceId), GONE_SPACE);
      return "";
    }
    case "goalRead": {
      const card = typeof args[0] === "string" ? lookup("card", args[0], lookups) : null;
      if (!card || !visible(role, card.botId)) return GONE_CARD;
      return canIn(spaceOf(card.spaceId)) ? "" : GONE_CARD;
    }
    case "goalProgressAdd":
    case "goalDocSave":
    case "goalNoteSave":
    case "goalLetterRead": {
      const card = typeof args[0] === "string" ? lookup("card", args[0], lookups) : null;
      return card && visible(role, card.botId) ? change(spaceOf(card.spaceId), GONE_CARD) : GONE_CARD;
    }
    case "link.spaces.share": {
      const space = spaceOf(args[0]);
      const refusal = own(space);
      if (refusal) return refusal;
      const after = spaceShare({ spaces: { [space.id]: args[1] } }, space.id);
      if (space.standalone && (args[1]?.external !== undefined || args[1]?.access === "link")) {
        if (args[1]?.external === false || spaceShare(team, space.id).share) return "";
        if (!may("manage")) return "Your team role can't do that.";
        return team?.linkSharing === true ? "" : "The owner hasn't turned on sharing by link for members.";
      }
      if (!widensShare(spaceShare(team, space.id), after)) return "";
      if (!may("manage")) return "Your team role can't do that.";
      return after.access === "link" && team?.linkSharing !== true ? "The owner hasn't turned on sharing by link for members." : "";
    }
    case "link.spaces.newLink": {
      const refusal = own(spaceOf(args[0]));
      return refusal || (team?.linkSharing === true ? "" : "The owner hasn't turned on sharing by link for members.");
    }
    default:
      return "";
  }
}
const flag = (value) => (value === true ? true : value === false ? false : undefined);
/** A member's view after `setBotFlags(id, flags)`: only `hidden` and `pinned` are theirs. */
export function withBotFlags(view, botId, flags) {
  const held = { ...(view.bots[botId] ?? {}) };
  for (const name of ["hidden", "pinned"]) {
    const value = flag(flags?.[name]);
    if (value === true) held[name] = true;
    else if (value === false) delete held[name];
  }
  const bots = { ...view.bots };
  if (Object.keys(held).length) bots[botId] = held;
  else delete bots[botId];
  return { ...view, bots };
}
/** A member's view after `setChatFlags(id, flags)`. `time` is the chat's time now. */
export function withChatFlags(view, chatId, flags, time) {
  const held = { ...(view.chats[chatId] ?? {}) };
  for (const name of ["pinned", "archived"]) {
    const value = flag(flags?.[name]);
    if (value === true) held[name] = true;
    else if (value === false) delete held[name];
  }
  if (flag(flags?.unread) === true) held.unread = true;
  else if (flag(flags?.unread) === false) {
    delete held.unread;
    held.seen = Number.isFinite(time) ? time : 0;
  }
  // How far this member has seen the chat's updates, theirs like the other flags.
  if (Number.isFinite(flags?.updatesSeenAt) && flags.updatesSeenAt >= 0) held.updatesSeenAt = Math.max(flags.updatesSeenAt, held.updatesSeenAt ?? 0);
  return { ...view, chats: { ...view.chats, [chatId]: held } };
}
/** The flags of `setBotFlags` that are not a person's view: a member needs "manage" for them, and a section is never theirs. */
export function sharedBotFlags(flags) {
  const { hidden: _hidden, pinned: _pinned, sectionId: _section, ...rest } = flags && typeof flags === "object" ? flags : {};
  return rest;
}
const READ_REQUEST_METHODS = new Set(["respond"]);

const isProactiveAlert = (message) => !!(message?.alert || message?.proactiveRunId);
const isProactiveRoutine = (chat) => chat?.schedules?.some((entry) => entry.proactive);

/** Alert history is for the person the chat looks out for, not for invitees. */
export function privateProactiveChat(chat) {
  return !!(chat?.main || isProactiveRoutine(chat) || chat?.messages?.some(isProactiveAlert));
}

export function withoutProactiveAlerts(chat, routine = isProactiveRoutine(chat)) {
  if (!Array.isArray(chat?.messages)) return chat;
  const { posted: _posted, forkContext: _context, compacted: _summary, sessions: _sessions, ...rest } = chat;
  const redact = (message) => isProactiveAlert(message) || (routine && message.role === "assistant");
  // Keep message positions for pagination and chat actions, using the clients' invisible reply marker.
  return { ...rest, messages: chat.messages.map((message) => redact(message) ? { role: "assistant", text: SILENT } : message) };
}

export function ownerApprovalChats(live) {
  return new Set((live?.requests ?? []).filter((request) => request.kind === "permission" || request.kind === "secure").map((request) => request.chatId));
}

/**
 * What an owner device is sent with Admin mode off: what the person "owner" is part of, not every
 * member's chats, spaces and bots. It changes what the owner is shown, never what the owner may do:
 * a call from the owner that names a member's chat or space still passes.
 *
 * - `chats`, and `live`, `runs`, `chat:<id>` and `run:<id>` with them: chats the owner started or
 *   was invited to. A chat with a request only the owner can answer (an approval, a secure input)
 *   is listed while that request waits, so it can be answered where it is.
 * - `spaces`, `panels`, `projectPanels`, `board`: by the same rule for spaces (`extra.spaces` is the app's list).
 * - `bots`: without a bot a member made (`createdBy`), unless something listed uses it.
 * Everything that is the owner's alone stays: settings, credentials, the team, projects, tasks, devices.
 */
export function ownerParts(parts, team, extra = {}) {
  const out = { ...parts };
  const waiting = ownerApprovalChats(parts.live);
  const limited = new Map();
  const listed = (parts.chats ?? []).flatMap((chat) => {
    if (inChat(team, chat, OWNER)) return [chat];
    if (!waiting.has(chat.id)) return [];
    limited.set(chat.id, isProactiveRoutine(chat));
    const { last: _preview, matchedSectionIds: _privateMatches, inboxActions: _privateActions, ...rest } = chat;
    return [withoutProactiveAlerts(rest)];
  });
  const ids = new Set(listed.map((chat) => chat.id));
  out.chats = listed;
  const live = parts.live;
  if (live) {
    const byChat = (value) => Object.fromEntries(Object.entries(value ?? {}).filter(([id]) => ids.has(id)));
    const { typing: rawTyping, compactions: rawCompactions, ...restLive } = live;
    const filteredTyping = rawTyping ? byChat(rawTyping) : null;
    const filteredCompactions = rawCompactions ? byChat(rawCompactions) : null;
    out.live = {
      ...restLive,
      streams: byChat(live.streams),
      intents: byChat(live.intents),
      thinking: byChat(live.thinking),
      speakers: byChat(live.speakers),
      ...(live.emotes && { emotes: byChat(live.emotes) }),
      queued: byChat(live.queued),
      ...(live.steerable && { steerable: byChat(live.steerable) }),
      ...(filteredTyping && Object.keys(filteredTyping).length > 0 && { typing: filteredTyping }),
      ...(filteredCompactions && Object.keys(filteredCompactions).length > 0 && { compactions: filteredCompactions }),
      requests: (live.requests ?? []).filter((request) => ids.has(request.chatId) || request.nodeJob === true),
      active: (live.active ?? []).filter((id) => ids.has(id)),
    };
  }
  out.runs = (parts.runs ?? []).filter((run) => ids.has(run.chatId));
  if (Array.isArray(parts.childWork)) out.childWork = parts.childWork.filter((child) => ids.has(child.chatId));
  for (const name of Object.keys(parts)) {
    const about = /^(?:chat|run|context):(.+)$/.exec(name);
    if (about && !ids.has(about[1])) out[name] = null;
    else if (about && name.startsWith("chat:") && limited.has(about[1])) out[name] = withoutProactiveAlerts(parts[name], limited.get(about[1]));
  }
  const used = new Set(listed.flatMap((chat) => [chat.botId, ...(chat.botIds ?? [])]));
  const records = Array.isArray(extra.spaces) ? extra.spaces : null;
  if (records) {
    out.spaces = spaceView(team, records, OWNER, { names: extra.names, here: extra.here, linkOf: extra.linkOf, leaving: extra.leaving, partOnly: true });
    const mine = new Set(out.spaces.map((space) => space.id));
    out.panels = (parts.panels ?? []).filter((panel) => !panel.spaceId || mine.has(panel.spaceId));
    if (Array.isArray(parts.projectPanels)) out.projectPanels = parts.projectPanels.filter((panel) => !panel.spaceId || mine.has(panel.spaceId));
    out.board = (parts.board ?? []).filter((item) => !item.spaceId || mine.has(item.spaceId));
    for (const space of records) if (mine.has(space.id)) for (const item of space.items ?? []) used.add(item.botId);
  }
  out.bots = (parts.bots ?? []).filter((bot) => !bot.createdBy || used.has(bot.id));
  // What a bot told another person is that person's: the owner is shown who it looks out for, not what it said to them.
  if ("proactive" in parts) out.proactive = ownerProactive(parts.proactive);
  const ownAvatar = avatarOf(team, OWNER);
  out.meta = { ...(parts.meta ?? {}), you: { kind: "owner", admin: false, ...(ownAvatar && { avatar: ownAvatar }) } };
  return out;
}

const SET = "(set)";
/**
 * The shared voice settings as a role that manages bots is sent them, to choose a bot's own voice ("bot-voice-v1"):
 * the shared choices, and what each provider has (a key, sign-in or model is there or not). Never a key, and never an
 * address, region, deployment or agent id: where one is set it is sent as a mark that it is, which is all a phone asks.
 */
export function memberVoice(voice) {
  const providers = voice?.providers;
  if (!voice || !providers) return undefined;
  const { openai, azure, elevenlabs, gemini, custom, local, codex } = providers;
  return {
    stt: voice.stt,
    tts: voice.tts,
    live: voice.live,
    ...(voice.working && { working: voice.working }),
    providers: {
      openai: { baseUrl: "", hasKey: openai?.hasKey === true },
      azure: { kind: azure?.kind === "speech" ? "speech" : "openai", hasKey: azure?.hasKey === true, ...(azure?.endpoint && { endpoint: SET }), ...(azure?.region && { region: SET }), ...(azure?.sttDeployment && { sttDeployment: SET }), ...(azure?.ttsDeployment && { ttsDeployment: SET }) },
      elevenlabs: { hasKey: elevenlabs?.hasKey === true },
      gemini: { hasKey: gemini?.hasKey === true },
      custom: { hasKey: custom?.hasKey === true, ...(custom?.baseUrl && { baseUrl: SET }) },
      local: { available: local?.available === true, models: Array.isArray(local?.models) ? local.models : [] },
      codex: { available: codex?.available === true, signedIn: codex?.signedIn === true },
    },
  };
}

/** A member's role, by their id. */
export const roleOfMember = (team, memberId) => roleFor({ kind: "member", memberId }, team);
function roleFor(principal, team) {
  if (principal?.kind !== "member") return null;
  const member = team?.members?.find((item) => item.id === principal.memberId);
  const groupId = member?.groupId ?? principal.groupId;
  const group = team?.groups?.find((item) => item.id === groupId);
  return team?.roles?.find((item) => item.id === group?.roleId) ?? null;
}
const channelKey = (t) => String(t?.connectionId ?? "") + "\u0000" + String(t?.conversationId ?? "") + "\u0000" + String(t?.threadId ?? "");
/** Whether every channel destination in `next` is already in `prev` (kept in step with desktop/channels/types.mjs). */
function onlyKeepsNotifyChannels(prev, next) {
  const had = new Set((prev ?? []).map(channelKey));
  return (next ?? []).every((t) => had.has(channelKey(t)));
}
/** Whether `nodes` give an Output step a channel destination its saved step (in `workflow`) doesn't have. */
function addsWorkflowChannels(workflow, nodes) {
  if (!Array.isArray(nodes)) return false;
  const saved = new Map((workflow?.nodes ?? []).map((node) => [node?.id, Array.isArray(node?.config?.channels) ? node.config.channels : []]));
  return nodes.some((node) => node?.kind === "output" && Array.isArray(node?.config?.channels) && node.config.channels.length && !onlyKeepsNotifyChannels(saved.get(node.id) ?? [], node.config.channels));
}
/** Whether `nodes` enable, change, or widen the prompt/input scope of a workflow step's decision gate relative to the saved workflow. */
function addsOrChangesWorkflowGate(workflow, nodes) {
  if (!Array.isArray(nodes)) return false;
  const knownKinds = new Set(["trigger", "condition", "agent", "model", "approval", "output"]);
  const effectiveKind = (node) => (knownKinds.has(node?.kind) ? node.kind : "agent");
  const norm = (g) => {
    if (g == null || g === false) return null;
    if (g === true) return "{}";
    if (typeof g === "object" && !Array.isArray(g)) {
      if (g.enabled === false) return null;
      return JSON.stringify(g.question ? { question: String(g.question).trim() } : {});
    }
    return "invalid";
  };
  const saved = new Map(
    (workflow?.nodes ?? []).map((node) => [
      node?.id,
      effectiveKind(node) === "agent"
        ? { gate: norm(node?.config?.gate), prompt: String(node?.config?.prompt ?? "") }
        : { gate: null, prompt: "" },
    ]),
  );
  return nodes.some((node) => {
    if (effectiveKind(node) !== "agent") return false;
    const next = norm(node?.config?.gate);
    if (next === null) return false;
    const prev = saved.get(node?.id);
    const nextPrompt = String(node?.config?.prompt ?? "");
    return !prev || next !== prev.gate || nextPrompt !== prev.prompt;
  });
}
/** Whether `nodes` contain any attached credentials or external-trigger credential opt-in. */
function hasWorkflowCredentials(nodes) {
  if (!Array.isArray(nodes)) return false;
  return nodes.some((node) => {
    const creds = node?.config?.credentials;
    const hasCreds = creds !== undefined && !(Array.isArray(creds) && creds.length === 0);
    return hasCreds || node?.config?.allowExternalCredentials === true;
  });
}
function lookup(kind, value, lookups) {
  const source = lookups?.[kind];
  if (typeof source === "function") return source(value);
  if (source && typeof source.get === "function") return source.get(value);
  if (Array.isArray(source)) return source.find((item) => item.id === value);
  return source && typeof source === "object" ? source[value] : null;
}
export function visible(role, botId) {
  return role?.bots === "all" || (Array.isArray(role?.bots) && role.bots.includes(botId));
}
function isMarkReadOnly(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return false;
  const keys = Object.keys(patch);
  // Marking a chat or its updates seen asks for no more than seeing the chat.
  return keys.length === 1 && (keys[0] === "unread" && patch.unread === false || keys[0] === "updatesSeenAt");
}
function isMemberViewPrefsOnly(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return false;
  const keys = Object.keys(patch);
  if (!keys.length || !keys.every((k) => MEMBER_VIEW_PREFERENCE_FIELDS.includes(k))) return false;
  if ("showRoutineChats" in patch && typeof patch.showRoutineChats !== "boolean") return false;
  if ("chatDisplay" in patch) {
    try { chatDisplayField(patch.chatDisplay); } catch { return false; }
  }
  if ("carouselOrder" in patch) {
    try { carouselOrderField(patch.carouselOrder); } catch { return false; }
  }
  if ("chatChipOrder" in patch) {
    try { chatChipOrderField(patch.chatChipOrder); } catch { return false; }
  }
  if ("taskFilters" in patch) {
    try { taskFiltersField(patch.taskFilters); } catch { return false; }
  }
  return true;
}
function botIdOf(method, args) {
  if (BOT_METHODS.has(method)) {
    if (method === "exportTemplateText") return args[0]?.botId;
    return typeof args[0] === "string" ? args[0] : args[0]?.botId;
  }
  if (method === "mainChat" || method === "createChat") return args[0];
  if (method === "spaces.newPanel" || method === "spaces.ask") return typeof args[0]?.botId === "string" ? args[0].botId : "";
  if (method === "catalog") return args[0];
  if (method === "createGroupChat" || method === "createTopicChannel") return args[0];
  if (method === "updateTopicChannel") return args[1];
  if (method === "createRoutine") return args[0]?.botId;
  if (method === "duplicateRoutine") return args[1];
  if (method === "link.voice.live") return args[0]?.botId;
  // Reading aloud in a bot's own voice ("bot-voice-v1") names the bot: a member uses only one their role can see.
  if (method === "link.voice.speak") return args[0]?.botId ?? null;
  if (method === "link.voice.previewLive") return args[0]?.botId ?? null;
  if (method === "setModel" && args[0] === "bot") return args[1];
  if (method === "plugins.setBots" && Array.isArray(args[1])) return args[1];
  if (method === "plugins.install" && Array.isArray(args[1]?.bots)) return args[1].bots;
  if (method === "mentionables") return args[1];
  // The agent picked for a message in a project chat ("project-chat-v1"): a member picks only one their role can use.
  if (method === "send") return typeof args[2]?.agent?.botId === "string" ? args[2].agent.botId : null;
  return null;
}
function chatIdOf(method, args, lookups) {
  if (CHAT_METHODS.has(method)) return method === "link.voice.live" ? args[0]?.chatId : typeof args[0] === "string" ? args[0] : null;
  if (method === "retry") return lookup("run", args[0], lookups)?.chatId;
  if (method === "setModel" && args[0] === "chat") return args[1];
  if (method === "catalog") return args[1] || null;
  if (method === "mentionables") return args[0] || null;
  if (READ_REQUEST_METHODS.has(method)) return lookup("request", args[0], lookups)?.chatId;
  if (method === "artifacts.resolve") return typeof args[0]?.chatId === "string" ? args[0].chatId : null;
  return null;
}

// Chat actions are additional to the basic agent permission. Reading, sending and
// changing who can participate are different decisions.
export const CHAT_ACTIONS = Object.freeze({
  createChat: "create", createGroupChat: "create", createTopicChannel: "create", updateTopicChannel: "manage", mainChat: "create", forkChat: "create",
  "link.team.inviteToChat": "invite",
  stop: "control", stopHelper: "control", unqueue: "control", sendNow: "control", retry: "control",
  renameChat: "manage", regenerateChatTitle: "manage", changeMainFork: "manage", compact: "manage",
  clearApprovals: "manage", deleteChat: "delete", exportChatText: "export", "link.upload": "upload",
  "link.voice.live": "voice", "link.voice.speak": "voice", "link.voice.transcribe": "voice", recordVoiceLine: "voice",
});

function roleSeesChat(role, chat) {
  return !!chat && !chat.hostDispatch && !isGeofenceRoutineChat(chat) && hasAction(role?.perms, "agents", "view") && hasAction(role.perms, "chats", "view")
    && [chat.botId, ...(chat.botIds ?? [])].every((id) => visible(role, id))
    && (!isRoutineChat(chat) || hasAction(role.perms, "routines", "view"));
}

// Use the same decision for pushes, live activity, history and snapshots.
export function memberInChat(team, chat, person) {
  return inChat(team, chat, person) && (person === OWNER || roleSeesChat(roleOfMember(team, person), chat));
}

export const projectAllowed = (role, id) => hasAction(role?.perms, "projects", "view") && Array.isArray(role.projects) && role.projects.includes(id);
export const taskAllowed = (role, task) => !!task && projectAllowed(role, task.projectId) && hasAction(role.perms, "tasks", "view")
  && [task.botId, task.reviewerBotId, task.orchestratorBotId, ...[task.assignee, task.orchestrator, ...(task.reviewers ?? [])].filter(a => a?.kind === "bot").map(a => a.id)].every((id) => !id || (hasAction(role.perms, "agents", "view") && visible(role, id)));

function reviewable(role, task) {
  return hasAction(role?.perms, "tasks", "review") && task?.status === "review" && !task.gate && !task.reviewerBotId
    && !task.reviewers?.some(r => !task.teamProposal || r.kind !== "person" || r.id !== OWNER);
}

function workRefusal(role, method, args, lookups) {
  const unavailable = "Choose a project shared with your role.";
  const allowed = (id) => projectAllowed(role, id) && !!lookup("project", id, lookups);
  if (method === "artifacts.read" || method === "artifacts.thumbnail")
    return lookups.projects?.some((p) => allowed(p.id) && p.artifacts?.includes(args[0])) ? "" : "Choose a file attached to a shared project.";
  if (method === "updateTodo" && (!args[2] || Object.keys(args[2]).some((key) => !["text", "done"].includes(key)))) return "Change the text or check off the item.";
  if (method === "saveTask") {
    const data = args[0];
    if (!allowed(data?.projectId)) return unavailable;
    if (Object.keys(data).some((key) => !["title", "body", "botId", "priority", "projectId", "status"].includes(key)) || (data.status !== undefined && data.status !== "later"))
      return "Propose a new task in Later. The owner starts it.";
    if (data.botId != null && (!lookup("bot", data.botId, lookups) || !taskAllowed(role, data))) return "Choose a bot available to your role.";
    return "";
  }
  if (method === "moveTask") {
    const task = lookup("task", args[0], lookups);
    if (!taskAllowed(role, task) || !allowed(task.projectId) || !reviewable(role, task) || !["done", "later"].includes(args[1]))
      return "Choose a task waiting for a person to review.";
    return "";
  }
  return allowed(args[0]) ? "" : unavailable;
}

export function roleLimits(role) {
  const out = {};
  for (const key of ["pages", "workflows", "isolated"]) if (role?.[key] !== undefined) out[key] = role[key];
  return out;
}
export function pageAllowed(role, path) {
  return hasAction(role?.perms, "wiki", "view") && (!Array.isArray(role.pages) || (path !== "index.md" && path !== "log.md" && role.pages.includes(path)));
}
export function memberPage(role, value) {
  if (!value || !pageAllowed(role, value.path)) throw new Error("This wiki page is not shared with your role.");
  const { record, ...page } = value;
  if (Array.isArray(role.pages)) {
    for (const key of ["links", "backlinks"]) page[key] = (page[key] ?? []).filter(path => pageAllowed(role, path));
    page.missing = [];
  }
  return page;
}
export function memberTree(role, tree) {
  if (!hasAction(role?.perms, "wiki", "view")) throw new Error("The wiki is not shared with your role.");
  const pages = tree.pages.filter(p => pageAllowed(role, p.path)).map(p => memberPage(role, p));
  const folders = tree.folders.filter(f => !Array.isArray(role.pages) || pages.some(p => p.path.startsWith(f + "/")));
  return { pages, folders, guide: pageAllowed(role, tree.guide) ? tree.guide : "", revision: tree.revision, suggested: { projects: [] } };
}
export function workflowVisible(role, workflow, canReadChat) {
  if (!hasAction(role?.perms, "workflows", "view") || !workflow || isGeofenceWorkflow(workflow)) return false;
  if (Array.isArray(role.workflows) && !role.workflows.includes(workflow.id)) return false;
  return (workflow.nodes ?? []).every(({ config = {}, kind }) => {
    const { botId, botName, chatId, routineChatId } = config;
    if ((kind === "agent" || botId || botName) && (!hasAction(role.perms, "agents", "view") || !visible(role, botId))) return false;
    return (!chatId || canReadChat(chatId)) && (!routineChatId || canReadChat(routineChatId));
  });
}

export function memberWorkflows(role, workflows, runs, canReadChat) {
  const list = (workflows ?? []).filter((item) => workflowVisible(role, item, canReadChat));
  const ids = new Set(list.map((item) => item.id));
  return { workflows: list, runs: (runs ?? []).filter((item) => item.triggerKind !== "geofence" && ids.has(item.workflowId)) };
}

const BROWSER_ALLOWED_METHODS = new Set([
  "link.sync",
  "link.follow",
  "link.unfollow",
  "link.unpair",
  "link.upload",
  "link.browser.state",
  "link.browser.answer",
]);

/**
 * Calls only an owner's own phone or computer makes, never a gadget, though a gadget is the owner's too: the
 * computer's credentials and grants, its node host, its tool vault, its phone access, relay and screen
 * ("credentials-v1", "node-remote-v1", "owner-host-v1"). Checked in `authorize`, which the link runs on every call.
 */
export const OWNER_DEVICE_ONLY = new Set([
  "providerCliSetup",
  "avatars.generate", "avatars.result", "avatars.cancel", "avatars.save", "avatars.list", "avatars.read",
  "personalities", "setPersonality", "market.personalityList", "market.personalityPreview",
  "artifacts.saveMarkdown",
  // The owner's learning consent and per-agent switches ("learning-policy-v1"): their own phone or computer only.
  "learningPolicy", "setLearningPolicy",
  "market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport",
  "chat.confirmRecipeWorkflow",
  "chat.saveWidget",
  "link.screen.tab",
  "inboxTodos",
  // A guest link is an open door to a channel, and its address is only ever shown once.
  "guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests",
  // A hook is a command that runs on this computer: made, changed, tried and installed from the owner's phone or computer, never a gadget.
  "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.test", "hooks.remove", "market.hookInstall",
  // Saved credentials, password managers, Proton Pass, standing credential grants and their audit, and the tool
  // servers' credentials: a gadget's own calls never need them (gadget/docs/contract.md), and a gadget's key sits
  // in its flash memory, so these stay with the owner's phone or computer.
  "link.credentials.save", "link.credentials.remove", "link.credentials.check", "link.credentials.managers",
  "link.credentials.unlock", "link.credentials.lock", "link.credentials.vaults", "link.credentials.items", "link.credentials.item",
  "link.credentials.link", "link.credentials.copy", "link.credentials.grants", "link.credentials.setGrant",
  "link.credentials.revokeGrant", "link.credentials.audit", "link.credentials.protonPassInstallPlan",
  "link.recipients.grants", "link.recipients.setGrant", "link.recipients.revokeGrant", "link.recipients.audit",
  "link.otp.list", "link.otp.revoke",
  "permissionsOverview", "routineToolScopes", "setRoutineToolScope", "spaceToolScopes", "setSpaceToolScope",
  "link.credentials.protonPassInstall", "link.credentials.protonPassSignInStart", "link.credentials.protonPassSignInRead",
  "link.credentials.protonPassSignInInput", "link.credentials.protonPassSignInCancel", "link.credentials.protonPassDisconnect",
  "credentials", "removeCredential", "workflowCredentialChoices",
  "walletProfile", "walletSaveProfile", "shopWalletStatus", "shopWalletAction",
  // A provider's key for image generation: set from the owner's phone or computer.
  "images.setKey",
  "nodeStatus", "nodeSetup", "nodeRename", "nodePause", "nodeSetWholeComputer", "nodeSetExecMode",
  "nodeAddAllowlistRule", "nodeRemoveAllowlistRule", "nodeAuditLog", "nodeShareProject", "nodeRevokeGrant", "nodeDisconnect",
  "nodeConvertInspect", "nodeConvertPlan", "nodeConvertRun", "nodeConvertStatus", "nodeConvertUndo", "resetVault",
  // ChatGPT (Codex) banked resets ("chatgpt-banked-resets-v1"): strictly owner device only.
  "consumeProviderResetCredit",
  "link.host.status", "link.host.setRelay", "link.host.resetRelay", "link.host.setScreen",
  // Usage and diagnostics: the computer's Object and Device IDs, and the switch. A gadget neither reads the ids nor
  // undoes a phone's off.
  "hostResources", "telemetryStatus", "setTelemetry",
  // Permanent memory erase (personal-continuity-spec.md §4.5) and memory import (§9): owner's phone or computer only, never a gadget.
  "botMemoryErase",
  "botMemoryImportConnectors",
  "botMemoryImportUploadChunk",
  "botMemoryImportParse",
  "botMemoryImportStatus",
  "botMemoryImportConfirm",
  "botMemoryImportCancel",
  // Opt-in phone geofence transitions (personal-continuity-spec.md §6.2 / §9): owner's phone only, never a gadget.
  "link.device.geofence",
  "peopleErase",
  // External agents ("external-agents-v1"): creating invitations, credentials and standing access grants is strictly owner-device-only.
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
]);

/** Whether a saved credential's reference ({ "$credential": id }) is anywhere in what was sent. */
function namesCredential(value, depth = 0) {
  if (depth > 32 || value === null || typeof value !== "object") return false;
  if (!Array.isArray(value) && Object.hasOwn(value, "$credential")) return true;
  return Object.values(value).some((inner) => namesCredential(inner, depth + 1));
}

/** One member's refusal sentence, or "" when the call may proceed. */
export function authorize(principal, team, method, args = [], lookups = {}) {
  if (lookups.browser) {
    return BROWSER_ALLOWED_METHODS.has(method) ? "" : "A browser extension can only sync its browser tasks and send browser results.";
  }
  if (isComputerUseSettingsCall(method, args) && (principal?.kind !== "owner" || lookups.gadget)) return "Change computer-use settings on the owner's phone or computer.";
  if (method === "setModel" && args[0] === "avatar" && (principal?.kind !== "owner" || lookups.gadget)) return "Choose the avatar model on the owner's phone or computer.";
  if (lookups.gadget) {
    if (method === "setModel" && args[0] === "decision") {
      return "Change computer-use settings on the owner's phone or computer.";
    }
    // The readers stringify the chat id. Check exactly the chat they would open.
    const chatId = ["link.messages", "link.step", "link.push.activity"].includes(method) ? String(args[0]) : chatIdOf(method, args, lookups);
    if ((method === "respond" && (lookup("request", args[0], lookups)?.group || lookup("request", args[0], lookups)?.dispatch || lookup("request", args[0], lookups)?.review)) || lookup("chat", chatId, lookups)?.hostDispatch)
      return "Open the Teamwork request on the owner's computer or paired phone.";
    // What an owner's own phone or computer may do for the computer itself, a gadget may not.
    if (OWNER_DEVICE_ONLY.has(method)) return "Do that from your phone or computer.";
    if (["market.recipePreview", "market.recipeUninstall"].includes(method) && typeof args[0] === "string" && args[0].startsWith("local/")) return "Do that from your phone or computer.";
    // A gadget never names a saved credential (an MCP server's header, a provider token, an answer filled from the vault).
    if (namesCredential(args)) return "Do that from your phone or computer.";
    // It may approve a credential or recipient send once, as it answers any approval; a standing grant is made on a phone or computer.
    if (method === "respond" && (lookup("request", args[0], lookups)?.credentialGrant || lookup("request", args[0], lookups)?.recipientGrant || lookup("request", args[0], lookups)?.otpGrant) && ["today", "remember"].includes(args[1]?.action)) return "Approve this once here, or open it on your phone or computer to allow it for longer.";
  }
  if (principal?.kind === "owner") return "";
  if (principal?.kind !== "member") return "Only a paired owner or team member can do that.";
  const role = roleFor(principal, team);
  if (!role) return "That team membership is no longer available.";
  if (role.isolated) {
    if (!SELF_METHODS.has(method) && !ISOLATED_CALLS.has(method)) return "Isolated roles can use text chats and shared work only.";
    if (method === "send" && (args[2]?.attachments?.length || args[2]?.mentions?.length || args[2]?.delivery === "interrupt" || String(args[1]).trimStart().startsWith("/")))
      return "Isolated chats accept plain text without commands or uploads.";
  }
  // A chat's card on a phone (its Live Activity) is for that chat's people.
  if (method === "link.push.activity") {
    // Taking a card's address back (no token) is always a device's own to do, also after it left the chat.
    if (args[1] == null) return "";
    const chat = lookup("chat", args[0], lookups);
    return roleSeesChat(role, chat) && inChat(team, chat, principal.memberId) ? "" : "That chat belongs to the owner or another member.";
  }
  // Typing state in a chat ("chat-typing-v1"): only people in the chat may advertise typing;
  // clearing one's own typing indicator is always allowed (even right after leaving a chat).
  if (method === "link.chat.typing") {
    if (args[1] !== true) return "";
    if (!hasAction(role.perms, "agents", "chat")) return "Your team role can't do that.";
    const chat = lookup("chat", args[0], lookups);
    if (!chat || !inChat(team, chat, principal.memberId)) return "That chat belongs to the owner or another member.";
    return roleSeesChat(role, chat) ? "" : "That chat's bot isn't available to your team role.";
  }
  if (SELF_METHODS.has(method)) return "";
  const policy = Object.hasOwn(TEAM_METHODS, method) ? TEAM_METHODS[method] : "owner";
  let [scope, action] = policy === "owner" ? [] : policy;
  if (policy === "owner") return "Only the owner can do that.";
  if (method === "boardAct" && args[1] === "delete") action = "delete";
  else if (method === "boardAct" && (args[1] === "yes" || args[1] === "goal")) action = "create";
  // Taking an alert's offer starts a turn with the bot, as sending a message does.
  else if (method === "proactiveAct" && (args[2] === "take" || args[2] === "alternative")) action = "chat";
  else if (method === "changeSchedule" && args[2] === "delete") action = "delete";
  else if (method === "changePanel" && args[1] === "delete") action = "delete";
  else if (method === "routine" && args[1]?.action === "remove") action = "delete";
  else if (method === "saveSkill" && args[0]?.original) action = "manage";
  else if (method === "setChatFlags" && isMarkReadOnly(args[1])) action = "view";
  else if (method === "setPreferences" && isMemberViewPrefsOnly(args[0])) {
    scope = "agents";
    action = "view";
  }
  // Project grants extend the chat-only artifact reader. The workspace checks the attachment ID again.
  if ((method === "artifacts.read" || method === "artifacts.thumbnail") && hasAction(role.perms, "projects", "files")
    && !workRefusal(role, method, args, lookups)) return "";
  if (method === "moveTask" && memberCanAccessTask(lookup("task", args[0], lookups), principal.memberId)) {
    scope = "today";
    action = "view";
  }
  if (!hasAction(role.perms, scope, action)) return "Your team role can't do that.";
  // The link's own calls reach the app with no caller, so whose server it is is checked here (the app checks its own calls again).
  if (MEMBER_SERVER_CALLS.has(method) && lookup("mcpServer", args[0], lookups)?.person !== principal.memberId) return "Only its owner can change that tool.";
  if (method === "inboxTodos" && args[0]?.assignTo !== undefined) return "Only the owner can assign a personal to-do.";
  if (method === "setModel" && !["chat", "bot"].includes(args[0])) return "Only the owner can change shared model defaults.";
  if (scope === "agents" && action === "chat" && !hasAction(role.perms, "chats", "view")) return "Your role needs access to chats.";
  if (scope === "projects" || scope === "tasks") return workRefusal(role, method, args, lookups);
  if (["wikiPage", "saveWikiPage"].includes(method) && !pageAllowed(role, args[0])) return "This wiki page is not shared with your role.";
  if (method === "saveWikiPage" && (typeof args[2] !== "string" || !args[2])) return "Open the current page before saving it.";
  const extra = CHAT_ACTIONS[method];
  if (extra && !hasAction(role.perms, "chats", "view")) return "Your team role can't open chats.";
  if (extra && !hasAction(role.perms, "chats", extra)) return "Your team role can't do that in chats.";
  if (method === "send" && args[2]?.delivery === "interrupt" && !hasAction(role.perms, "chats", "control")) return "Your team role can't interrupt a reply.";
  if (method === "send" && args[2]?.attachments?.length && !hasAction(role.perms, "chats", "upload")) return "Your team role can't attach files.";
  // A script command runs on the owner's computer, so only the owner removes, switches off, replaces or edits one ("script-commands-v1"),
  // whatever a role may do with other skills. `scriptCommand` names the ones Botkins keeps. (The app checks again, by name, for any call
  // from a paired device: desktop/device-call.mjs.)
  const scriptNamed = (name) => typeof name === "string" && !!lookup("scriptCommand", name, lookups);
  if (
    ((method === "removeSkill" || method === "setSkillEnabled") && scriptNamed(args[0])) ||
    (method === "saveSkill" && (scriptNamed(args[0]?.name) || scriptNamed(args[0]?.original))) ||
    (method === "skills.upload" && Array.isArray(args[0]?.replace) && args[0].replace.some(scriptNamed))
  )
    return "Only the owner can remove, turn off, replace or edit a script command.";
  // A routine's script runs on the owner's computer, so only the owner writes or changes one ("routine-scripts-v1").
  if ((method === "createRoutine" && (args[0]?.script != null || args[0]?.scriptInput != null)) ||
      (method === "updateRoutine" && (args[1]?.script !== undefined || args[1]?.scriptInput !== undefined))) return "Only the owner can add or change a routine's script.";
  // Geofence triggers belong strictly to the owner's phone and places ("geofences-v1").
  if ((method === "createRoutine" && args[0]?.cadence?.kind === "geofence") || (method === "updateRoutine" && args[1]?.cadence?.kind === "geofence")) {
    return "Only the owner can create or edit a geofence routine.";
  }
  if (["updateRoutine", "setRoutineEnabled", "deleteRoutine", "runRoutine", "duplicateRoutine", "routineRuns", "routineRunDetail"].includes(method)) {
    const routineChat = lookup("chat", args[0], lookups);
    if (isGeofenceRoutineChat(routineChat)) return "Only the owner can manage a geofence routine.";
  }
  if (method === "workflowCreate" && isGeofenceWorkflow(args[0])) {
    return "Only the owner can create a geofence workflow.";
  }
  if (method === "workflowUpdate") {
    const savedWf = lookup("workflow", args[0], lookups);
    if (isGeofenceWorkflow(savedWf) || isGeofenceWorkflow(args[1])) {
      return "Only the owner can edit a geofence workflow.";
    }
  }
  if (["workflowRun", "workflowPause", "workflowResume", "workflowDelete"].includes(method)) {
    const savedWf = lookup("workflow", args[0], lookups);
    if (isGeofenceWorkflow(savedWf)) return "Only the owner can run or manage a geofence workflow.";
  }
  if (method === "workflowRetryRun" || method === "workflowCancelRun" || method === "workflowRespondApproval") {
    const wfRun = lookup("workflowRun", args[0], lookups);
    const wf = wfRun ? lookup("workflow", wfRun.workflowId, lookups) : null;
    if (wfRun?.triggerKind === "geofence" || isGeofenceWorkflow(wf)) {
      return "Only the owner can manage a geofence workflow run.";
    }
  }
  if (method === "createRoutine" && (!hasAction(role.perms, "agents", "view") || !hasAction(role.perms, "chats", "view"))) return "Your role needs access to this bot and its chats.";
  // Channel destinations reach the owner's Telegram, iMessage, Slack and Discord ("channel-notify-v1"): only the owner chooses them.
  if ((method === "createRoutine" && args[0]?.notifyChannels != null) || (method === "updateRoutine" && args[1]?.notifyChannels !== undefined)) return "Only the owner can send a routine's notifications to a channel.";
  if ((method === "workflowCreate" || method === "workflowUpdate") && addsWorkflowChannels(method === "workflowCreate" ? null : lookup("workflow", args[0], lookups), (method === "workflowCreate" ? args[0] : args[1])?.nodes)) return "Only the owner can send a workflow's notifications to a channel.";
  if ((method === "workflowCreate" || method === "workflowUpdate") && addsOrChangesWorkflowGate(method === "workflowCreate" ? null : lookup("workflow", args[0], lookups), (method === "workflowCreate" ? args[0] : args[1])?.nodes)) return "Only the owner can enable or edit a workflow step's decision gate.";
  if (method === "workflowCreate" && hasWorkflowCredentials(args[0]?.nodes)) return "Only the owner can attach credentials to a workflow.";
  if (method === "workflowUpdate") {
    const savedWf = lookup("workflow", args[0], lookups);
    const resultingNodes = args[1]?.nodes !== undefined ? args[1].nodes : savedWf?.nodes;
    if (hasWorkflowCredentials(resultingNodes)) return "Only the owner can edit a workflow with attached credentials.";
  }
  if ((method === "workflowRun" || method === "workflowGithubReplayLast") && hasWorkflowCredentials(lookup("workflow", args[0], lookups)?.nodes)) {
    return "Only the owner can run a workflow with attached credentials.";
  }
  if (method === "workflowRetryRun") {
    const wfRun = lookup("workflowRun", args[0], lookups);
    const wf = wfRun ? lookup("workflow", wfRun.workflowId, lookups) : null;
    if (hasWorkflowCredentials(wf?.nodes)) return "Only the owner can run a workflow with attached credentials.";
  }
  if (scope === "workflows") {
    const byRun = ["workflowRetryRun", "workflowRespondApproval", "workflowCancelRun"].includes(method);
    const id = byRun ? lookup("workflowRun", args[0], lookups)?.workflowId : args[0];
    const targetsWorkflow = !["workflowsList", "workflowCreate", "workflowGithubStatus", "workflowGithubCatalog"].includes(method);
    const saved = targetsWorkflow && lookup("workflow", id, lookups);
    const canRead = (id) => memberInChat(team, lookup("chat", id, lookups), principal.memberId);
    if (targetsWorkflow && lookups.workflow && !workflowVisible(role, saved, canRead)) return "Choose a workflow available to your role.";
    const draft = method === "workflowCreate" ? args[0] : method === "workflowUpdate" ? args[1] : null;
    if (method === "workflowCreate" && Array.isArray(role.workflows)) return "Only roles with all workflows can create a workflow.";
    if (draft?.nodes && !workflowVisible(role, { ...draft, id }, canRead)) return "Choose bots and chats available to your role.";
  }
  // Overriding an uncertain GitHub write (githubUncertain) can double-post on GitHub, so only the owner may force it.
  if (method === "workflowRetryRun" && args[2]?.allowUncertainRetry === true) return "Only the owner can retry an uncertain GitHub action.";
  if (method === "skills.upload" && args[0]?.replace?.length && !hasAction(role.perms, "skills", "manage")) return "Your team role cannot replace skills.";
  // Manual model refresh ("models-refresh-v1") probes the owner's configured providers: owner only.
  if (method === "models" && args[0] && typeof args[0] === "object" && Boolean(args[0].refresh)) return "Only the owner can refresh models.";
  if (method === "models" && args[0]?.computerUse) return "Only the owner can list computer-use connections.";
  if (method === "setModel" && args[0] === "decision") return "Only the owner can choose a decision model.";
  if (method === "setModel" && args[0] === "upkeep") return "Only the owner can choose an upkeep model.";
  // Botkins Router ("model-router-v1") spends the owner's whole pool: a member may choose it for a chat or a bot they can see, never as a host default.
  // Canonicalize both `{ provider: "botkins-router", model: "router" }` and the provider-less alias `"router"` / `{ model: "router" }`.
  if (
    method === "setModel" &&
    args[0] !== "chat" &&
    args[0] !== "bot" &&
    (args[2] === "router" ||
      args[2] === "botkins-router/router" ||
      args[2]?.provider === "botkins-router" ||
      (!args[2]?.provider && args[2]?.model === "router"))
  ) {
    return "Only the owner can make Botkins Router a default.";
  }
  if (method === "setPreferences") {
    const patch = args[0];
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((field) => !MEMBER_PREFERENCE_FIELDS.includes(field))) return "Your team role can change display preferences only.";
  }
  if (method === "saveMcpServer" && args[0]?.backgroundSync !== undefined) {
    return "Only the owner can change Background Sync.";
  }
  if (method === "saveMcpServer" && args[0]?.recordTypes !== undefined) {
    return "Only the owner can change record types.";
  }
  const selection = method === "plugins.install" ? args[1]?.bots
    : method === "plugins.setBots" ? args[1]
    : ["saveSkill", "skills.upload", "saveMcpServer"].includes(method) ? args[0]?.bots : undefined;
  if (selection === "all" && role.bots !== "all") return "Choose bots your team role can see.";
  if (Array.isArray(selection) && selection.some(id => !visible(role, id))) return "That bot isn't available to your team role.";
  const bot = botIdOf(method, args);
  const botIds = Array.isArray(bot) ? bot : bot == null ? [] : [bot];
  if (botIds.length) {
    for (const id of botIds) {
      if (!lookup("bot", id, lookups) || !visible(role, id)) return "That bot isn't available to your team role.";
    }
  }
  // Creating or copying a bundled bot also creates its private skills and routines.
  const bundle = method === "addBot" ? args[0]?.bundle : method === "duplicateBot" ? lookup("botBundle", args[0], lookups) : undefined;
  const bundleRefusal = bundleCreateRefusal(role.perms, bundle);
  if (bundleRefusal) return bundleRefusal;
  const request = method === "respond" ? lookup("request", args[0], lookups) : null;
  // An approval can hold what a member is not sent (a plugin's whole description: each command and written value), so only the
  // owner answers one. The app's own test holds this line and the cut in filterParts (desktop/test/plugin-card-member.test.mjs).
  if (request && (request.ownerOnly || request.kind === "permission" || request.kind === "secure")) return "The owner needs to approve that request.";
  if (method === "setBotFlags" && Object.keys(sharedBotFlags(args[1])).length && !hasAction(role.perms, "agents", "manage")) return "Your team role can't do that.";
  // With spaces ("spaces-v1": the app's snapshot has them), a call also needs the space of what it names.
  if (lookups.space) {
    const refusal = spaceRule(principal, team, role, method, args, lookups);
    if (refusal) return refusal;
  }
  // A routine is its chat: only the member who made it may change, run or delete it, once the app
  // says who made each one ("routine-owner-v1", `lookups.routineOwners`).
  if (ROUTINE_METHODS.has(method) && lookups.routineOwners) {
    const routine = typeof args[0] === "string" ? lookup("chat", args[0], lookups) : null;
    const maker = routine?.createdBy ?? routine?.schedules?.find((entry) => entry.routine)?.createdBy;
    if (!routine || maker !== principal.memberId) return "That routine belongs to the owner or another member.";
    if (!roleSeesChat(role, routine)) return "That bot isn't available to your team role.";
  }
  // Task actor roles ("task-roles-v1"): a team member may act on or inspect notes of a task where they are assigned, a reviewer, or the orchestrator.
  if (method === "moveTask" || method === "reviewTask" || method === "taskNotes" || method === "moveTaskStage" || method === "taskStageGate") {
    const targetTask = typeof args[0] === "string" ? lookup("task", args[0], lookups) : null;
    if (!targetTask || !memberCanAccessTask(targetTask, principal.memberId)) {
      return "Only the owner or a person assigned to or reviewing this task can do that.";
    }
  }
  // Task interject ("task-interject-v1"): only owner, creator, orchestrator, or reviewer may interject.
  if (method === "interjectTask") {
    const targetTask = typeof args[0] === "string" ? lookup("task", args[0], lookups) : null;
    let epic = null;
    if (targetTask?.parentId) {
      const seen = new Set([targetTask.id]);
      let cur = targetTask.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const parent = lookup("task", cur, lookups);
        if (!parent) break;
        if (parent.kind === "epic") {
          epic = parent;
          break;
        }
        cur = parent.parentId;
      }
    }
    const project = targetTask?.projectId ? lookup("project", targetTask.projectId, lookups) : null;
    const isBot = (id) => Boolean(lookup("bot", id, lookups));
    if (!targetTask || !memberCanInterjectTask(targetTask, principal.memberId, { epic, project, isBot })) {
      return "Only the owner, creator, orchestrator or a reviewer can interject on this task.";
    }
  }
  const chatId = chatIdOf(method, args, lookups);
  if (chatId) {
    const chat = lookup("chat", chatId, lookups);
    if (chat?.hostDispatch) return "That chat belongs to the owner.";
    const mine = !!chat && chat.createdBy === principal.memberId;
    const invited = !!chat && !mine && inChat(team, chat, principal.memberId);
    if (!mine && !invited) return "That chat belongs to the owner or another member.";
    if (method === "send") {
      const command = /^\/(?:every|after)(?:\s+([\s\S]*))?$/i.exec(String(args[1] ?? "").trim());
      if (command) {
        const input = command[1] ?? "";
        const action = !input || /^list$/i.test(input) ? "view" : /^(stop|cancel|remove)\s/i.test(input) ? "delete" : "create";
        if (!mine || !hasAction(role.perms, "routines", action)) return "This schedule needs the chat starter and permission for routines.";
      }
    }
    if (invited) {
      // Someone invited may leave, never remove another; and may not do what only the chat's starter does.
      if (method === "link.team.removeFromChat") return args[1] === principal.memberId ? "" : "Only the person who started this chat can do that.";
      if (CREATOR_METHODS.has(method)) return "Only the person who started this chat can do that.";
      if (method === "send" && typeof args[1] === "string" && /^\/compact(?:\s|$)/i.test(args[1].trim())) return "Only the person who started this chat can do that.";
    }
    // An invite never widens a role: the chat's bot has to be one the role may use.
    if (!roleSeesChat(role, chat)) return "That chat's bot isn't available to your team role.";
  } else if (method === "respond" || method === "retry") {
    return "That request is no longer available.";
  } else if (method === "artifacts.resolve" || (CHAT_METHODS.has(method) && args[0] !== undefined)) {
    return "That chat is no longer available.";
  }
  return "";
}

function scrub(value) {
  if (Array.isArray(value)) return value.map((item) => scrub(item));
  if (!value || typeof value !== "object") return value;
  const out = {};
  const secretField = value.secret === true;
  for (const [name, inner] of Object.entries(value)) {
    const lower = name.toLowerCase();
    if (["path", "filepath", "filename", "folder", "folderid", "cwd", "command", "args", "argv", "env", "environment", "headers", "header"].includes(lower)) continue;
    if (/secret|password|privatekey|accesstoken|apikey|credential|authorization/.test(lower) && typeof inner !== "boolean") continue;
    if (secretField && (lower === "value" || lower === "default")) continue;
    if ((lower === "source" || lower === "url") && typeof inner === "string" && /^(?:file:|\/|[A-Za-z]:[\\/])/.test(inner)) continue;
    const cleaned = scrub(inner);
    if (cleaned !== undefined) out[name] = cleaned;
  }
  return out;
}
const emptySkills = { folders: [], plugins: [], disabled: [] };

/**
 * A person's own picture, as a person sets it for themselves ("setMyAvatar"): a data URL of a square JPEG or PNG,
 * 256 pixels wide as a client makes it, and at most 96 KB of base64. The picture's own first bytes must say the
 * type its URL names, and its own size must be square, from 32 to 512 pixels on a side. Anything else is refused.
 */
export const AVATAR_MAX = 96 * 1024;
const AVATAR_URL = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/;
/** The width and height a PNG or JPEG says it has, or null when its bytes are not one. */
function imageSize(type, bytes) {
  if (type === "png") {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 24 || signature.some((byte, at) => bytes[at] !== byte) || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  // The frame header (SOF0 to SOF15, apart from the markers that share the numbers) holds the size.
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + length;
  }
  return null;
}
/** The picture as it is kept, null to take it away, or an Error with a sentence a person can read. */
export function cleanAvatar(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Error("Choose a picture.");
  const match = AVATAR_URL.exec(value);
  if (!match) throw new Error("Use a JPEG or PNG picture.");
  if (match[2].length > AVATAR_MAX) throw new Error("That picture is too large. Use one of at most 96 KB.");
  const size = imageSize(match[1], Buffer.from(match[2], "base64"));
  if (!size) throw new Error("That picture can't be read. Use a JPEG or PNG picture.");
  if (size.width !== size.height || size.width < 32 || size.width > 512) throw new Error("Use a square picture from 32 to 512 pixels wide.");
  return value;
}
/** The pictures a team keeps, by person ("owner" or a member's id), with any that are not a picture left out. */
export function cleanAvatars(saved) {
  const out = {};
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return out;
  for (const [id, value] of Object.entries(saved)) {
    try {
      if (typeof id === "string" && id && cleanAvatar(value)) out[id] = value;
    } catch { /* a picture that is not one is not kept */ }
  }
  return out;
}
/** A person's own picture, if they set one. */
export const avatarOf = (team, id) => {
  const value = team?.avatars && Object.hasOwn(team.avatars, id) ? team.avatars[id] : undefined;
  return typeof value === "string" && value ? value : undefined;
};
/** Who the person is, with their picture when they set one. */
const personEntry = (team, id, name) => {
  const avatar = avatarOf(team, id);
  return { id, name, ...(avatar && { avatar }) };
};

/** Everyone a chat can be shared with: the owner and each member, by id and name, with each one's own picture. */
export const teamPeople = (team, ownerName = "") => [personEntry(team, OWNER, ownerName || "Owner"), ...(team?.members ?? []).map((member) => personEntry(team, member.id, member.name))];

export function teamPart(team, forOwner, principal = { kind: "owner" }, ownerName = "", memberDevices) {
  if (forOwner) {
    return {
      people: teamPeople(team, ownerName),
      // "Members may share by link" (spaces-v1). Off at first.
      linkSharing: team?.linkSharing === true,
      name: team?.name ?? "",
      roles: team?.roles ?? [],
      groups: team?.groups ?? [],
      members: team?.members ?? [],
      invites: team?.invites ?? [],
      requests: (team?.requests ?? []).filter((request) => request.status === undefined || request.status === "pending").map((request) => {
        const { id, name, person, platform, kind, at, inviteId } = request;
        return { id, name, ...(person && { person }), platform, kind, at, inviteId };
      }),
    };
  }
  const role = roleFor(principal, team);
  const group = team?.groups?.find((item) => item.id === principal?.groupId);
  return {
    me: {
      memberId: principal.memberId,
      name: principal.name,
      group: { id: group?.id ?? principal.groupId, name: group?.name ?? "Everyone" },
      role: { name: role?.name ?? "", perms: role?.perms ?? {}, ...roleLimits(role), ...(role?.projects?.length && hasAction(role.perms, "projects", "view") && { projects: role.projects }), bots: role?.bots ?? [] },
      ...(Array.isArray(memberDevices) && { devices: memberDevices }),
    },
    team: { name: team?.name ?? "" },
    people: teamPeople(team, ownerName),
    linkSharing: team?.linkSharing === true,
  };
}

/** What one person's check did, as the app keeps it beside a bot's settings: the owner's at the top of the entry, each member's under `activity`. */
const PROACTIVE_ACTIVITY = ["chatId", "lastSweepAt", "day", "pings", "checkStatus", "log", "nextReviewAt", "learning", "coverageGaps"];

/**
 * The `proactive` part as a member is sent it ("proactive-team-v1"): the computer's switch, and for each bot their role
 * sees the settings its people share, the member's own entry in `people` (nobody else's), and what their own check did.
 * Nothing of the owner's activity or another member's: an alert is its recipient's alone. `mine` says the member is one
 * of the bot's people, for an app from before `people`.
 */
export function memberProactive(part, me, botIds) {
  const bots = {};
  for (const [id, entry] of Object.entries(part?.bots ?? {})) {
    if (!botIds.has(id) || !entry || typeof entry !== "object") continue;
    const { activity, people, person: _person, ...rest } = entry;
    for (const field of PROACTIVE_ACTIVITY) delete rest[field];
    const own = people && typeof people === "object" && Object.hasOwn(people, me) ? people[me] : undefined;
    const did = activity && typeof activity === "object" && Object.hasOwn(activity, me) ? activity[me] : undefined;
    bots[id] = { ...rest, people: own ? { [me]: own } : {}, ...(did && typeof did === "object" ? did : {}), ...(own && { mine: true }) };
  }
  return { enabled: part?.enabled === true, bots, ...(part?.chatMode && { chatMode: part.newChatPeople?.includes(me) ? "new" : "main" }) };
}
/** The `proactive` part for an owner device with Admin mode off: everyone's entry, and no other person's activity. */
export function ownerProactive(part) {
  if (!part || typeof part !== "object") return part;
  const { newChatPeople, ...own } = part;
  return { ...own, bots: Object.fromEntries(Object.entries(part.bots ?? {}).map(([id, entry]) => [id, entry && typeof entry === "object" ? (({ activity: _activity, ...rest }) => rest)(entry) : entry])) };
}

/** A copy of the named parts with everything outside a member's role and ownership removed. */
export function filterParts(parts, principal, team, extra = {}) {
  if (principal?.kind === "owner") return parts;
  const role = roleFor(principal, team);
  const me = principal.memberId;
  const view = viewOf(team, me);
  // A member's chats: the ones they started, and the ones they were invited to.
  const can = (scope, action = SCOPE_ACTIONS[scope][0]) => hasAction(role?.perms, scope, action);
  const shared = (parts.chats ?? []).filter(chat => inChat(team, chat, me) && roleSeesChat(role, chat));
  const ownChats = new Set(shared.map((chat) => chat.id));
  // Start closed. New workspace parts need an explicit member projection here.
  const out = {};
  const waiting = ownerApprovalChats(parts.live);
  const projectIds = new Set();
  if (can("projects")) {
    out.projects = (parts.projects ?? []).filter((p) => projectAllowed(role, p.id)).map(({ id, name, description, color, todos, createdAt, lastUsed, artifacts, goals, channel, repo }) => {
      projectIds.add(id);
      return { id, name, description, color, todos: todos ?? [], createdAt, lastUsed, ...(can("projects", "files") && artifacts && { artifacts }),
        // A channel's shared work: its goals, which conversation it is, and how its repository stands. Never where that is on the computer.
        ...(goals && { goals }), ...(channel?.chatId && { channel: { chatId: channel.chatId } }),
        ...(repo && { repo: { repository: repo.repository, base: repo.base, state: repo.state, ...(repo.syncedAt && { syncedAt: repo.syncedAt }) } }) };
    });
    const names = new Map((team?.members ?? []).map((m) => [m.id, m.name]));
    if (can("tasks")) out.tasks = (parts.tasks ?? []).filter((task) => projectIds.has(task.projectId) && taskAllowed(role, task)).map(
      task => {
        const { id, title, body, status, botId, reviewerBotId, result, priority, projectId, createdBy, createdAt, updatedAt, chatId } = task;
        return { id, title, body, status, botId, reviewerBotId, result, priority, projectId, createdBy, createdAt, updatedAt, sharedReview: reviewable(role, task), ...(names.has(createdBy) && { proposedBy: names.get(createdBy) }), ...(ownChats.has(chatId) && { chatId }) };
      });
  }
  const assigned = (parts.tasks ?? []).filter((task) => memberCanAccessTask(task, me));
  if (assigned.length) {
    const parents = new Set(assigned.map((t) => t.parentId).filter(Boolean));
    const included = new Set(assigned.map((t) => t.id));
    const related = parts.tasks.filter((t) => t.kind === "epic" && parents.has(t.id) && !included.has(t.id));
    out.tasks = [...assigned, ...related, ...(out.tasks ?? []).filter((t) => !included.has(t.id) && !parents.has(t.id))];
  }
  const automation = memberWorkflows(role, parts.workflows, parts.workflowRuns, (id) => ownChats.has(id));
  out.workflows = automation.workflows;
  out.workflowRuns = automation.runs;
  // A bot as a member sees it: without what the owner wrote for it or where it came from, and with
  // the member's own hidden and pinned marks and order. The owner's marks are the owner's.
  const mayManage = can("agents", "manage");
  // The shared voice is the owner's, but a role that manages bots needs its choices and what is ready to set a bot's own voice.
  const sharedVoice = mayManage ? memberVoice(parts.voice) : undefined;
  if (sharedVoice) out.voice = sharedVoice;
  const seen = (bot) => {
    // What the owner wrote for the bot (both of its prompts) is for a role that manages bots; where it came from is the owner's alone.
    // What a bot learned on its own (desktop/hill-climber.mjs) is the owner's, as its memory is.
    const { hidden: _hidden, pinned: _pinned, sectionId: _section, origin: _origin, learnedSkills: _learned, learning: _learning, continuityShare: _continuityShare, continuity: _continuity, bundle, skillsOff, instructions, clarificationInstructions, ...rest } = bot;
    const own = view.bots[bot.id] ?? {};
    const privateNames = new Set(bundle?.skills?.map(skill => skill.name));
    return {
      ...rest,
      ...(skillsOff && { skillsOff: skillsOff.filter(name => !privateNames.has(name)) }),
      ...(mayManage && instructions !== undefined && { instructions }),
      ...(mayManage && clarificationInstructions !== undefined && { clarificationInstructions }),
      ...(own.hidden && { hidden: true }),
      ...(own.pinned && { pinned: true }),
    };
  };
  const place = new Map(view.order.map((id, index) => [id, index]));
  const visibleBots = can("agents") ? (parts.bots ?? []).filter((bot) => visible(role, bot.id)) : [];
  out.bots = visibleBots.map(seen).sort((a, b) => (place.get(a.id) ?? Infinity) - (place.get(b.id) ?? Infinity));
  const botIds = new Set(visibleBots.map((bot) => bot.id));
  // The Proactive agent as this member may see it: for each bot their role sees, the shared settings and their own entry and activity.
  if ("proactive" in parts) out.proactive = memberProactive(parts.proactive, me, botIds);
  // A chat's flags are the member's own. Unread is theirs too: since they last marked it read; a
  // chat they never marked follows the workspace when they started it, and is new to them otherwise.
  out.chats = shared.map((chat) => {
    const { pinned: _pinned, archived: _archived, folder: _folder, updatesSeenAt: _theirs, unread, unreadFor: _why, ...rest } = chat;
    delete rest.canGoal;
    delete rest.chatGoal;
    if (rest.inboxActions) {
      const actions = rest.inboxActions.filter(item => can("agents", "chat") &&
        (item.members === "chat" || item.members === "workflow" && can("today", "use")));
      if (actions.length) rest.inboxActions = actions;
      else delete rest.inboxActions;
    }
    if (!projectIds.has(rest.projectId)) delete rest.projectId;
    delete rest.job;
    delete rest.acceptedPlan;
    if (!can("routines")) delete rest.schedules;
    if (waiting.has(chat.id)) rest.waitingForOwner = true;
    const own = view.chats[chat.id];
    const mine = chat.createdBy === me;
    const routine = isRoutineChat(chat);
    const fresh = (!routine || isUnread(chat)) && (own?.unread === true || (own?.seen !== undefined ? chat.time > own.seen : mine ? !!unread : chat.count > 0));
    const people = chatPeople(team, chat);
    // The owner's Channel Hooks and saved API input metadata are not a member's to see.
    if (Array.isArray(rest.schedules) && rest.schedules.some((entry) => entry?.notifyChannels || entry?.scriptInput)) {
      rest.schedules = rest.schedules.map(({ notifyChannels: _channels, scriptInput: _input, ...entry }) => entry);
    }
    return { ...rest, ...(own?.updatesSeenAt !== undefined && { updatesSeenAt: own.updatesSeenAt }), ...(own?.pinned && { pinned: true }), ...(own?.archived && { archived: true }), ...(fresh && { unread: true, ...(routine && { unreadFor: "interrupted" }) }), ...(people.invited.length && { invited: people.invited }) };
  });
  // The member's own sections, and which of their chats is in which: never the owner's.
  const sections = chatSectionsOf(team, me);
  out.chats = withChatSections(out.chats, sections, extra.sectionMatches);
  out.chats = withMessagePins(out.chats, messagePinsMapOf(team, me));
  if ("chatSections" in parts) out.chatSections = sections.list;
  const live = parts.live ?? {};
  const byChat = (value) => Object.fromEntries(Object.entries(value ?? {}).filter(([id]) => ownChats.has(id)));
  const { typing: rawTyping, compactions: rawCompactions, ...restLive } = live;
  const filteredTyping = rawTyping ? byChat(rawTyping) : null;
  const filteredCompactions = rawCompactions ? byChat(rawCompactions) : null;
  out.live = {
    streams: byChat(live.streams),
    intents: byChat(live.intents),
    thinking: byChat(live.thinking),
    speakers: byChat(live.speakers),
    ...(live.emotes && { emotes: byChat(live.emotes) }),
    queued: byChat(live.queued),
    ...(live.steerable && { steerable: byChat(live.steerable) }),
    ...(filteredTyping && Object.keys(filteredTyping).length > 0 && { typing: filteredTyping }),
    ...(filteredCompactions && Object.keys(filteredCompactions).length > 0 && { compactions: filteredCompactions }),
    // No approval and no secure input reaches a member's device: see `authorize` ("The owner needs to approve that request.").
    requests: (live.requests ?? []).filter((request) => ownChats.has(request.chatId) && !request.ownerOnly && request.kind !== "permission" && request.kind !== "secure"),
    active: (live.active ?? []).filter((id) => ownChats.has(id)),
  };
  out.runs = (parts.runs ?? []).filter((run) => ownChats.has(run.chatId));
  // A member's own phones: their switches, and what bots ask of them. Never anyone else's.
  const myDevices = new Set((extra.memberDevices ?? []).map((device) => device.id));
  if ("phones" in parts) out.phones = Object.fromEntries(Object.entries(parts.phones ?? {}).filter(([id]) => myDevices.has(id)));
  if ("asks" in parts) out.asks = (parts.asks ?? []).filter((ask) => myDevices.has(ask.deviceId));
  // Subagents and teammate workers ("child-work-v1") go with their parent chat.
  if (Array.isArray(parts.childWork)) out.childWork = parts.childWork.filter((child) => ownChats.has(child.chatId));
  for (const name of Object.keys(parts)) {
    const chat = /^chat:(.+)$/.exec(name);
    const run = /^run:(.+)$/.exec(name);
    const id = chat?.[1] ?? run?.[1] ?? /^context:(.+)$/.exec(name)?.[1];
    if (id) out[name] = ownChats.has(id) ? parts[name] : null;
    if (run && out[name]) out[name] = withoutWidgetCards(out[name]);
    if (chat) {
      const chatObj = (parts.chats ?? []).find((c) => c.id === chat[1]);
      if (!ownChats.has(chat[1]) || isGeofenceRoutineChat(chatObj)) {
        out[name] = null;
      } else if (out[name] && Array.isArray(out[name].messages)) {
        // Owner client time zones (`message.tz`), locations, and geofence trigger prompts never leak to members.
        out[name] = {
          ...out[name],
          messages: out[name].messages.map(sanitizeMessageForMember),
          ...(Array.isArray(out[name].runs) && { runs: out[name].runs.map(withoutWidgetCards) }),
        };
      }
    }
    if (run && !ownChats.has(run[1])) out[name] = null;
    const context = /^context:(.+)$/.exec(name);
    if (context && !ownChats.has(context[1])) out[name] = null;
  }
  // Today's panels and board items name a bot (and a chat): only those of bots the role may see.
  // Spaces ("spaces-v1"): `extra.spaces` is the app's own list, which is never sent. A member gets
  // their view of it, and the panels and cards only of spaces they can open (`panels` and `board`
  // stay for an app that doesn't know spaces: every Today's panels, every Feed's, Ideas' and Goals' cards).
  const records = Array.isArray(extra.spaces) ? extra.spaces : null;
  delete out.spaces;
  if (records) {
    const byId = new Map(records.map((space) => [space.id, space]));
    const canOpen = (id) => spaceCan(team, byId.get(id), me);
    const cut = (panel) => panelView(panel, { member: true, inChat: (chatId) => ownChats.has(chatId), mayChange: acts(canOpen(panel.spaceId)) && can("today", "manage") });
    out.spaces = spaceView(team, records, me, { role, names: extra.names, here: extra.here, linkOf: extra.linkOf, leaving: extra.leaving });
    out.panels = can("today") ? (parts.panels ?? []).filter((panel) => botIds.has(panel.botId) && byId.get(panel.spaceId)?.builtin === "today" && canOpen(panel.spaceId)).map(cut) : [];
    out.board = can("today") ? (parts.board ?? []).filter((item) => botIds.has(item.botId) && BUILTINS.includes(byId.get(item.spaceId)?.builtin) && canOpen(item.spaceId)) : [];
  } else {
    out.panels = can("today") ? (parts.panels ?? []).filter((panel) => !panel.botId || botIds.has(panel.botId)) : [];
    out.board = can("today") ? (parts.board ?? []).filter((item) => !item.botId || botIds.has(item.botId)) : [];
  }
  out.skills = can("skills") ? scrub(parts.skills ?? emptySkills) : emptySkills;
  // A member sees the shared tool servers and their own accounts, never another member's (app accounts).
  out.mcp = can("mcp") ? scrub((parts.mcp ?? []).filter((server) => !server?.person || server.person === me)).map((server) => (server && typeof server === "object" ? (({ backgroundSync: _bg, recordTypes: _rt, inferredRecordTypes: _irt, ...rest }) => rest)(server) : server)) : [];
  out.plugins = can("plugins") ? scrub(parts.plugins ?? []) : [];
  out.settings = can("settings") ? Object.fromEntries(Object.entries(parts.settings ?? {}).filter(([name]) => MEMBER_PREFERENCE_FIELDS.includes(name))) : {};
  if ((can("agents") || can("settings")) && (typeof view.showRoutineChats === "boolean" || Object.hasOwn(parts.settings ?? {}, "showRoutineChats"))) {
    out.settings.showRoutineChats = view.showRoutineChats === true;
  }
  if (can("agents") || can("settings")) {
    if (view.chatDisplay) out.settings.chatDisplay = view.chatDisplay;
    if (Array.isArray(view.carouselOrder)) out.settings.carouselOrder = view.carouselOrder;
    if (Array.isArray(view.chatChipOrder)) out.settings.chatChipOrder = view.chatChipOrder;
    if (Array.isArray(view.taskFilters)) out.settings.taskFilters = view.taskFilters;
  }
  if (mayManage && parts.settings?.fastMode) out.settings.fastMode = parts.settings.fastMode;
  // The artifact index's count of changes only: a phone asks again for a picture it looked up before the index had it.
  // `feedBrief` rev signals a person's own Feed Brief changed without putting anyone's brief text in the shared snapshot.
  out.revs = {
    ...(can("wiki") && { wiki: parts.revs?.wiki ?? 0 }),
    ...(can("agents", "chat") && Number.isFinite(parts.revs?.artifacts) ? { artifacts: parts.revs.artifacts } : {}),
    ...(can("today", "view") && Number.isFinite(parts.revs?.feedBrief) ? { feedBrief: parts.revs.feedBrief } : {}),
  };
  // The owner's name as a person comes with the owner's own team part; else the computer's name stands in.
  out.team = teamPart(team, false, principal, parts.team?.people?.find((person) => person.id === OWNER)?.name ?? parts.meta?.name, extra.memberDevices);
  // Who is on the team is for someone who can start a chat and invite to it. Anyone else gets the
  // owner and the people of the chats they are in.
  if (!can("agents", "chat") || !can("chats", "invite")) {
    const known = new Set([OWNER, me, ...shared.flatMap((chat) => [chat.createdBy || OWNER, ...(team?.chats?.[chat.id] ?? [])])]);
    out.team.people = out.team.people.filter((person) => known.has(person.id));
  }
  const ownAvatar = avatarOf(team, principal.memberId);
  const capabilities = parts.meta?.capabilities?.filter((name) => name !== COMPUTER_USE_MODEL_CAP && name !== AVATAR_MODEL_CAP && name !== "personalities-v1" && name !== "generated-avatars-v1");
  out.meta = { ...(parts.meta ?? {}), ...(capabilities && { capabilities }), you: { kind: "member", memberId: principal.memberId, name: principal.name, ...(ownAvatar && { avatar: ownAvatar }) } };
  return out;
}
