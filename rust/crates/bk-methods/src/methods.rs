//! The calls a paired phone or computer may make, and the lists the capabilities are made from.
//!
//! Follows `mobile/link-host/methods.mjs`. A call that opens a window, a file dialog or the clipboard on
//! the computer is left out, and so is anything added to the desktop later until it is listed here.
//! Where the app on the computer opens a dialog, a phone has a call that opens nothing: a file goes out
//! and comes in as text, and a folder is chosen from `listFolders`, which names the folders inside the
//! person's home folder and nothing else.

use std::collections::HashSet;
use std::sync::LazyLock;

/// The plugin calls ("plugins-v1"), by their wire names.
pub const PLUGIN_METHODS: &[&str] = &[
    "plugins.marketplaces",
    "plugins.addMarketplace",
    "plugins.removeMarketplace",
    "plugins.browse",
    "plugins.preview",
    "plugins.install",
    "plugins.addFolder",
    "plugins.configure",
    "plugins.setBots",
    "plugins.setEnabled",
    "plugins.update",
    "plugins.uninstall",
    "plugins.refresh",
];
/// Pi packages already installed on the computer: list, switch and remove ("pi-packages-v1"; removing is "pi-packages-remove-v1"). None
/// can be installed.
pub const PI_PACKAGE_METHODS: &[&str] = &["piPackages.list", "piPackages.setEnabled", "piPackages.remove"];
/// The direct apps catalog ("mcp-catalog-v1"): the list, and adding an entry as a tool server with its keys.
pub const MCP_CATALOG_METHODS: &[&str] = &["mcpCatalog.list", "mcpCatalog.add"];
/// App accounts ("app-accounts-v1"): a person's own account of a catalog app, and Himalaya Mail.
pub const APP_ACCOUNT_METHODS: &[&str] = &["mcpCatalog.addMail", "mcpCatalog.removeAccount"];
/// Marketplace format version 2 ("marketplace-v2-v1"): the catalog's skills, packs and version 3 templates, each review, and its install.
pub const MARKET_V2_METHODS: &[&str] = &[
    "market.catalog",
    "market.skillImage",
    "market.skillPreview",
    "market.skillInstall",
    "market.packPreview",
    "market.packInstall",
    "market.templatePreview",
    "market.templateInstall",
];
/// Standalone hooks ("hooks-v1"): a person's own lifecycle hooks, with no plugin.
pub const HOOK_METHODS: &[&str] = &["hooks.list", "hooks.create", "hooks.update", "hooks.setEnabled", "hooks.remove", "hooks.test", "hooks.runs"];
/// Standalone hooks from a Marketplace ("hooks-market-v1"): listed, reviewed and installed like a skill.
pub const HOOK_MARKET_METHODS: &[&str] = &["market.hookPreview", "market.hookInstall"];
/// Personalities ("personalities-v1"): the list, the choice, and the Market's.
pub const PERSONALITY_METHODS: &[&str] = &["personalities", "setPersonality", "market.personalityList", "market.personalityPreview"];
/// Signed Marketplace A2UI recipes ("a2ui-recipes-market-v1").
pub const RECIPE_MARKET_METHODS: &[&str] = &["market.recipeList", "market.recipePreview", "market.recipeInstall", "market.recipeUninstall"];
/// Private Card Studio reviews, restricted to the owner's phone or computer.
pub const RECIPE_DRAFT_METHODS: &[&str] = &["market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport"];
/// Agent templates in a marketplace ("agent-templates-v1"): reads only.
pub const AGENT_METHODS: &[&str] = &["agents.browse", "agents.template"];
/// Marketplace › Apps on the computer: the apps of the person's Composio account, and a chat's Connect card.
pub const COMPOSIO_METHODS: &[&str] = &[
    "composio.catalog",
    "composio.connected",
    "composio.accounts",
    "composio.connect",
    "composio.removeAccount",
    "composio.cardOpen",
    "composio.cardCheck",
    "composio.cardDismiss",
];
/// The view of an MCP App in a chat ("mcp-apps-v1") and the calls it makes to the server its card came from.
pub const MCP_APP_METHODS: &[&str] = &["mcpApps.view", "mcpApps.callTool", "mcpApps.readResource"];
/// A project's Coordinator, Brief and threads ("project-coordinator-v1"), the owner's alone.
pub const COORDINATOR_METHODS: &[&str] = &["setProjectCoordinator", "projectBrief", "setProjectBrief", "projectThreadStatus", "startProjectThread"];
/// Decision-model routing ("decision-routing-v1"), the owner's alone.
pub const DECISION_METHODS: &[&str] = &["decisionModels", "testProjectRouting"];
/// Botkins Router ("model-router-v1"), the owner's alone: its settings and pool, and changing them.
pub const ROUTER_METHODS: &[&str] = &["routerStatus", "setRouter"];
/// Task pipelines ("task-pipelines-v1").
pub const PIPELINE_METHODS: &[&str] = &[
    "taskPipelines",
    "saveTaskPipeline",
    "deleteTaskPipeline",
    "setProjectPipeline",
    "setProjectShipBypassRules",
    "setTaskPipeline",
    "moveTaskStage",
    "taskStageGate",
];
/// The shared work of a channel ("channel-work-v1"). The first argument is always the channel: a project's id, or a
/// topic channel's chat id (for `repositories`, which has no channel yet, any id of that computer).
pub const CHANNEL_WORK_METHODS: &[&str] = &[
    "channelWork.repositories",
    "channelWork.grow",
    "channelWork.update",
    "channelWork.saveGoal",
    "channelWork.removeGoal",
    "channelWork.saveBrief",
    "channelWork.history",
    "channelWork.restore",
    "channelWork.attachRepo",
    "channelWork.detachRepo",
    "channelWork.syncRepo",
    "channelWork.resolveConflict",
];
/// A project's notebook ("project-notebook-v1"), the owner's alone.
pub const NOTEBOOK_METHODS: &[&str] = &["projectNotebook", "saveProjectNote", "resolveProjectNote"];
/// A channel's guest links ("channel-guests-v1"), the owner's alone.
pub const GUEST_METHODS: &[&str] = &["guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests"];
/// Claude artifacts ("claude-artifacts-v1"): availability, model, and per-bot standing approvals.
pub const CLAUDE_ARTIFACT_METHODS: &[&str] =
    &["claudeArtifacts.status", "claudeArtifacts.setModel", "claudeArtifacts.setBotApproval", "claudeArtifacts.revokeBotApproval"];
/// Image generation ("image-gen-v1"): its settings, a provider's key, "Make a test image", and "Try again" on a chat's image item.
pub const IMAGE_METHODS: &[&str] = &["images.settings", "images.set", "images.setKey", "images.test", "images.retry"];
/// Generated avatars ("generated-avatars-v1").
pub const AVATAR_METHODS: &[&str] = &["avatars.generate", "avatars.result", "avatars.cancel", "avatars.save", "avatars.list", "avatars.read"];
/// Background continuity upkeep inspector calls ("upkeep-v1"). Owner-only.
pub const UPKEEP_METHODS: &[&str] = &["upkeepRuns", "upkeepUndo", "upkeepStop"];
/// Goal workspace, subgoal, progress log, Goal Briefing Letter and owner-only inferred goal lead calls ("goal-workspaces-v1").
pub const GOAL_METHODS: &[&str] =
    &["goalCreate", "goalRead", "goalProgressAdd", "goalDocSave", "goalNoteSave", "goalLetterRead", "goalLeads", "goalLeadRespond"];
/// Tiered personal continuity memory calls ("continuity-v1"). Owner-only; `botMemoryErase` is owner-device-only.
pub const CONTINUITY_MEMORY_METHODS: &[&str] =
    &["botMemoryHistory", "botMemorySearch", "botMemoryExplain", "botMemoryForget", "botMemoryUndoForget", "botMemoryErase", "setBotContinuityShare"];
/// Memory import with owner review ("memory-import-v1"). Owner-only.
pub const MEMORY_IMPORT_METHODS: &[&str] = &[
    "botMemoryImportConnectors",
    "botMemoryImportUploadChunk",
    "botMemoryImportParse",
    "botMemoryImportStatus",
    "botMemoryImportConfirm",
    "botMemoryImportCancel",
];
/// Owner relationships graph calls ("people-graph-v1"). Owner-only; `peopleErase` is owner-device-only.
pub const PEOPLE_GRAPH_METHODS: &[&str] =
    &["peopleList", "peopleRead", "peopleSearch", "peopleSave", "peopleMerge", "peopleForgetFact", "peopleDelete", "peopleErase", "peopleExplain"];
/// Live iOS Simulator and Android Emulator host/node calls ("simulators-v1"). Owner-only.
pub const SIMULATOR_METHODS: &[&str] = &[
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
/// The app's space calls ("spaces-v1"), by their wire names.
pub const SPACE_METHODS: &[&str] = &[
    "spaces.read",
    "spaces.create",
    "spaces.rename",
    "spaces.remove",
    "spaces.setProject",
    "spaces.setPanelProject",
    "spaces.newPanel",
    "spaces.ask",
    "spaces.movePanel",
    "spaces.patchState",
    "spaces.note",
    "spaces.removeNote",
    "spaces.dbQuery",
    "spaces.dbExec",
    "spaces.versions",
    "spaces.rollback",
    "spaces.exportSnapshot",
];
/// Event-based Workflows in Routines ("workflows-v1").
pub const WORKFLOW_METHODS: &[&str] = &[
    "workflowsList",
    "workflowCreate",
    "workflowUpdate",
    "workflowDelete",
    "workflowPause",
    "workflowResume",
    "workflowCredentialChoices",
    "workflowRun",
    "workflowRetryRun",
    "workflowRespondApproval",
    "workflowCancelRun",
    "workflowRotateWebhookSecret",
    "workflowSetWebhookSecret",
    "workflowExportText",
    "workflowImportText",
    "workflowGithubStatus",
    "workflowGithubSignInStart",
    "workflowGithubSignInCancel",
    "workflowGithubCatalog",
    "workflowGithubDeliveries",
    "workflowGithubReplayLast",
    "githubAgentStatus",
    "githubAgentInstallUrl",
    "githubAgentRefresh",
    "githubAgentSetRepo",
    "githubAgentSetSettings",
    "githubAgentUnbind",
];
/// External messaging Channel Hooks ("channels-v1"). Strictly owner-only.
pub const CHANNEL_METHODS: &[&str] = &[
    "channelsList",
    "channelRemoteBots",
    "channelAdd",
    "channelUpdate",
    "channelRemove",
    "channelBind",
    "channelSetPolicy",
    "channelPause",
    "channelResume",
    "channelPairList",
    "channelPairApprove",
    "channelPairDeny",
    "channelTest",
    "channelLogs",
    "channelNotifyDestinations",
];
/// Personal contact and addresses ("wallet-profile-v1"), independent of Stripe Link.
pub const WALLET_PROFILE_METHODS: &[&str] = &["walletProfile", "walletSaveProfile"];
/// Native shop checkout permissions and orders ("shop-wallet-v1"). Owner devices only.
pub const SHOP_WALLET_METHODS: &[&str] = &["shopWalletStatus", "shopWalletAction"];
/// Link Agent Wallet and payments ("payments-v1"). Strictly owner-only; tokens never leave the host.
pub const PAYMENT_METHODS: &[&str] = &[
    "linkWalletStatus",
    "linkWalletConnectStart",
    "linkWalletConnectPoll",
    "linkWalletConnectCancel",
    "linkWalletDisconnect",
    "linkWalletList",
    "linkWalletCancel",
    "linkWalletAudit",
];
/// The computer's node host role, its exec policy and its conversion ("node-remote-v1"). The owner's alone.
pub const NODE_METHODS: &[&str] = &[
    "nodeStatus",
    "nodeSetup",
    "nodeRename",
    "nodePause",
    "nodeSetWholeComputer",
    "nodeSetExecMode",
    "nodeAddAllowlistRule",
    "nodeRemoveAllowlistRule",
    "nodeAuditLog",
    "nodeShareProject",
    "nodeRevokeGrant",
    "nodeDisconnect",
    "nodeConvertInspect",
    "nodeConvertPlan",
    "nodeConvertRun",
    "nodeConvertStatus",
    "nodeConvertUndo",
];
/// Unified Permissions screen and connector scopes ("permissions-v1"). Owner-device-only.
pub const PERMISSIONS_METHODS: &[&str] = &["permissionsOverview", "routineToolScopes", "setRoutineToolScope", "spaceToolScopes", "setSpaceToolScope"];
/// External agents ("external-agents-v1"): strictly owner-device-only management of the inbox principals.
pub const EXTERNAL_AGENT_METHODS: &[&str] = &[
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
/// Calls an owner's own paired device makes on the computer's behalf that a team member never may.
pub const OWNER_REMOTE_METHODS: &[&str] = &[
    "nodeStatus",
    "nodeSetup",
    "nodeRename",
    "nodePause",
    "nodeSetWholeComputer",
    "nodeSetExecMode",
    "nodeAddAllowlistRule",
    "nodeRemoveAllowlistRule",
    "nodeAuditLog",
    "nodeShareProject",
    "nodeRevokeGrant",
    "nodeDisconnect",
    "nodeConvertInspect",
    "nodeConvertPlan",
    "nodeConvertRun",
    "nodeConvertStatus",
    "nodeConvertUndo",
    "permissionsOverview",
    "routineToolScopes",
    "setRoutineToolScope",
    "spaceToolScopes",
    "setSpaceToolScope",
    "resetVault",
    "hostResources",
];
/// A chat's workspace files ("workspace-files-v1"): the three owner calls.
pub const WORKSPACE_FILE_METHODS: &[&str] = &["files.places", "files.list", "files.find"];

/// A project's jobs ("project-jobs-v1"), the owner's alone.
pub const JOB_METHODS: &[&str] =
    &["projectJobSetup", "approveJobSetup", "startProjectJob", "projectJobStatus", "bringInJob", "catchUpJob", "removeJobWorktree", "startJobTurn"];
/// The calls the capability "project-artifacts-v1" is carried by.
pub const PROJECT_ARTIFACT_METHODS: &[&str] = &["addProjectArtifact", "removeProjectArtifact", "projectArtifacts"];
/// The calls that make the capability "following-up" (`improvementRead` and `improvementMutate`).
pub const FOLLOWING_METHODS: &[&str] = &["improvementRead", "improvementMutate"];

/// The capability of app accounts.
pub const APP_ACCOUNTS_CAPABILITY: &str = "app-accounts-v1";
/// The capability of a channel's shared work.
pub const CHANNEL_WORK: &str = "channel-work-v1";
/// The capability of a project's notebook.
pub const PROJECT_NOTEBOOK: &str = "project-notebook-v1";
/// A host that keeps an outside agent's mark on a message says so with this name. A sender with an
/// identity set never sends to a host without it: an older host would drop the mark and the message
/// would land as the owner's.
pub const AGENT_SENDER_CAPABILITY: &str = "agent-sender-v1";

/// What a member does to their own app accounts. An app without "app-accounts-v1" ignores who called
/// and would change a shared account, so the link refuses these to a member until the app names it.
pub const MEMBER_ACCOUNT_CALLS: &[&str] = &[
    "mcpCatalog.add",
    "mcpCatalog.addMail",
    "mcpCatalog.removeAccount",
    "signInMcpServer",
    "cancelMcpSignIn",
    "signOutMcpServer",
    "link.startMcpSignIn",
    "link.finishMcpSignIn",
];

/// A member's `mcpCatalog.add` as the link passes it to the app: a name no device sends and an older
/// app does not know, so a link that took a stale list of capabilities still never has a member's add
/// applied to the shared account. The app takes this name from a member only, and the plain one from
/// the owner only.
pub const MEMBER_CATALOG_ADD: &str = "mcpCatalog.addForMember";
/// Calls only the link makes to the app, on a person's behalf. None is in `REMOTE_METHODS`.
pub const WORKSPACE_CALLS: &[&str] = &[MEMBER_CATALOG_ADD];

/// How a new panel may start.
pub const PANEL_STARTS: &[&str] = &["checklist", "tracker", "chart", "table", "notes", "app"];

/// The limits of what people write into a space.
pub mod space_sizes {
    /// A space's name.
    pub const NAME: usize = 40;
    /// What a panel is asked to show, or a question to it.
    pub const PROMPT: usize = 4000;
    /// A panel's note.
    pub const NOTE: usize = 2000;
    /// A change's label.
    pub const LABEL: usize = 80;
    /// An app panel's state, as JSON text.
    pub const STATE: usize = 64 * 1024;
    /// The keys of an app panel's state.
    pub const STATE_KEYS: usize = 200;
}

/// The most text a file from a phone may hold, in characters (a bot template).
pub const MAX_FILE_TEXT: usize = 2 * 1024 * 1024;
/// An artifact is read in pieces of at most this many bytes.
pub const MAX_ARTIFACT_CHUNK: f64 = 512.0 * 1024.0;
/// The most a Markdown file saved from a phone may hold, in bytes.
pub const MAX_MARKDOWN_BYTES: usize = 2 * 1024 * 1024;
/// How many paths of one message the app is asked about at once.
pub const MAX_RESOLVE_PATHS: usize = 20;
/// How many chat ids one `markChatsRead` call may carry.
pub const MAX_MARK_CHATS_READ: usize = 2000;

/// The longest of each thing a phone sends to a plugin call.
pub mod plugin_limits {
    /// A plugin, marketplace, listing or revision id.
    pub const ID: usize = 300;
    /// A marketplace's source.
    pub const SOURCE: usize = 300;
    /// A search.
    pub const QUERY: usize = 200;
    /// How many settings.
    pub const VALUES: usize = 32;
    /// A setting's text.
    pub const VALUE: usize = 4000;
    /// How many bots.
    pub const BOTS: usize = 200;
}

/// The longest of each thing a phone sends to sign a provider in or install one.
pub mod provider_limits {
    /// A provider's id.
    pub const ID: usize = 100;
    /// A sign-in session's id.
    pub const SESSION: usize = 100;
    /// A service or method name.
    pub const SERVICE: usize = 200;
    /// A code typed in.
    pub const TEXT: usize = 4000;
    /// A token or key.
    pub const TOKEN: usize = 8000;
    /// An address.
    pub const ADDRESS: usize = 400;
}

/// Every call a paired device may make, in the order the app lists them.
pub fn remote_methods() -> &'static [&'static str] {
    static ALL: LazyLock<Vec<&'static str>> = LazyLock::new(|| {
        let mut out: Vec<&'static str> = Vec::new();
        let mut seen: HashSet<&'static str> = HashSet::new();
        let mut add = |names: &[&'static str]| {
            for name in names {
                if seen.insert(name) {
                    out.push(name);
                }
            }
        };
        // Preferences, and a person's own picture ("people-avatars-v1"): the link sets the caller's, never another person's.
        add(&["setPreferences", "appInfo", "setMyAvatar"]);
        // The computer's own updates ("app-update-v1"). Where a release comes from is fixed on the computer:
        // no call takes a version, an address or a channel (appUpdateArgs).
        add(&["appUpdateStatus", "checkAppUpdate", "installAppUpdate", "setAppUpdateAuto", "setAppUpdatePreview", "goBackAppUpdate", "dismissAppUpdateCopy"]);
        // Usage and diagnostics ("telemetry-v1"): the switch, and this computer's Object and Device IDs. The owner's only.
        add(&["telemetryStatus", "setTelemetry"]);
        // Bots
        add(&[
            "addBot",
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
            "importableAgents",
            "importAgents",
            "setBotAccess",
            "setBotIntegrations",
            "botTools",
            "setBotToolPolicy",
            "hostToolPolicy",
            "setHostToolPolicy",
            "botMemory",
            "setBotMemory",
        ]);
        add(CONTINUITY_MEMORY_METHODS);
        add(MEMORY_IMPORT_METHODS);
        add(PEOPLE_GRAPH_METHODS);
        add(&["botProfile", "setBotProfile", "botVoiceContext", "rebuildBotVoiceContext", "botLearning", "setBotLearning"]);
        add(UPKEEP_METHODS);
        // Goals > Following up ("continuous-improvement-v1"): the owner's private rows. Versioned, self-describing commands.
        add(&["improvementRead", "improvementMutate"]);
        // The computer's learning consent, update visibility and per-agent opt-outs ("learning-policy-v1"). The owner's only.
        add(&[
            "learningPolicy",
            "setLearningPolicy",
            "addSection",
            "renameSection",
            "deleteSection",
            "orderSections",
            "saveTemplate",
            "renameTemplate",
            "deleteTemplate",
            "exportTemplateText",
            "importTemplateText",
        ]);
        // Chats
        add(&[
            "mainChat",
            "changeMainFork",
            "setProactiveChatMode",
            "createChat",
            "createGroupChat",
            "createTopicChannel",
            "updateTopicChannel",
            "setChatFlags",
            "markChatsRead",
            "renameChat",
            "regenerateChatTitle",
            "exportChatText",
            "deleteChat",
            "forkChat",
            "reactToMessage",
            "chat.cardAction",
            "chat.a2uiAction",
            "chat.a2uiFunction",
            "chat.a2uiPatchData",
            "warmChat",
            "setChatProject",
            "startProjectChat",
            "projectChat",
            "recordVoiceLine",
            "send",
            "stop",
            "stopHelper",
            "changeChatGoal",
            "childWorkDetail",
            "messageWorker",
            "unqueue",
            "sendNow",
            "retry",
            "compact",
            "sideQuestion",
            "respond",
            "clearApprovals",
            "mentionables",
            "catalog",
            "linkPreview",
        ]);
        // Models and providers
        add(&[
            "models",
            "setModel",
            "modelHolds",
            "clearModelHold",
            "previewOrchestration",
            "providers",
            "harnesses",
            "setProviderEnabled",
            "providerConfigure",
            "auth",
            "signIn",
            "cancelSignIn",
            "signOut",
            "providerServices",
            "connectProviderService",
            "finishProviderService",
            "cancelProviderService",
            "disconnectProviderService",
        ]);
        // Signing in and installing from a phone ("provider-signin-v1"): the computer runs the provider's
        // own sign-in or install command; the phone only names the provider.
        add(&[
            "providerSignInStart",
            "providerSignInRead",
            "providerSignInInput",
            "providerSignInCancel",
            "providerUseToken",
            "installProvider",
            "updateProviderCli",
            "providerCliSetup",
        ]);
        // Routines and tasks
        add(&[
            "createRoutine",
            "updateRoutine",
            "setRoutineEnabled",
            "deleteRoutine",
            "runRoutine",
            "duplicateRoutine",
            "routineRuns",
            "routineRunDetail",
            "previewCadence",
            "changeSchedule",
        ]);
        add(WORKFLOW_METHODS);
        // Channel Hooks ("channels-v1"): strictly owner-only.
        add(CHANNEL_METHODS);
        add(WALLET_PROFILE_METHODS);
        add(SHOP_WALLET_METHODS);
        // Link Agent Wallet & payments ("payments-v1"): strictly owner-only.
        add(PAYMENT_METHODS);
        add(&["saveTask", "moveTask", "startTask", "deleteTask", "reviewTask", "interjectTask", "taskNotes"]);
        // Today
        add(&["refreshPanel", "changePanel", "routine", "boardAct", "feedBrief", "setFeedBrief"]);
        add(GOAL_METHODS);
        add(&["inboxTodos"]);
        // Spaces ("spaces-v1", docs/spaces.md): pages of panels, private or shared. Each is cut to its shape (spaceArgs).
        add(SPACE_METHODS);
        // Skills and MCP servers
        add(&[
            "skills",
            "readSkill",
            "saveSkill",
            "removeSkill",
            "setSkillEnabled",
            "removeSkillFolder",
            "saveMcpServer",
            "setMcpServerEnabled",
            "setBackgroundSync",
            "setSourceRecordTypes",
            "removeMcpServer",
            "testMcpServer",
            "signInMcpServer",
            "cancelMcpSignIn",
            "signOutMcpServer",
            "importMcpServers",
            "credentials",
            "removeCredential",
        ]);
        // Projects
        add(&[
            "editProjectFolder",
            "setChatFolder",
            "chatProjectFolder",
            "cloneProjectRepository",
            "createProject",
            "updateProject",
            "renameProject",
            "removeProject",
            "projectChanges",
            "projectDiff",
            "projectCommit",
            "addTodo",
            "updateTodo",
            "deleteTodo",
            "moveTodo",
        ]);
        // What a project keeps of the artifacts ("project-artifacts-v1"): a list of ids on the project.
        add(&["addProjectArtifact", "removeProjectArtifact", "projectArtifacts"]);
        // A project's notebook ("project-notebook-v1"): its working notes, and the owner's own.
        add(NOTEBOOK_METHODS);
        // A channel's shared work ("channel-work-v1"): its bots and Lead, goals, Brief, history and repository.
        add(CHANNEL_WORK_METHODS);
        // A channel's guest links ("channel-guests-v1"; guests.rs).
        add(GUEST_METHODS);
        // Jobs from a project's page ("project-jobs-v1"): a prompt per bot, each in a chat and a git worktree of its own.
        add(JOB_METHODS);
        // A project's Coordinator, Brief and threads ("project-coordinator-v1").
        add(COORDINATOR_METHODS);
        // Decision-model routing ("decision-routing-v1").
        add(DECISION_METHODS);
        // Botkins Router ("model-router-v1").
        add(ROUTER_METHODS);
        // Task pipelines ("task-pipelines-v1").
        add(PIPELINE_METHODS);
        // Wiki
        add(&[
            "wikiTree",
            "wikiPage",
            "saveWikiPage",
            "createWikiPage",
            "createWikiPageFor",
            "createWikiFolder",
            "moveWiki",
            "deleteWiki",
            "searchWiki",
            "wikiHistory",
            "wikiVersion",
            "restoreWikiVersion",
            "wikiExportPlan",
            "exportWikiFile",
        ]);
        // Usage and storage. "testNotification" shows a notification on the computer, which is what its button is for.
        add(&[
            "usage",
            "usageTurns",
            "chatUsage",
            "chatCache",
            "usagePrices",
            "exportUsageText",
            "exportUsageFile",
            "cacheInfo",
            "clearCache",
            "clearNativeBrowserProfile",
            "workspaceStats",
            "workspacePrune",
            "providerUsage",
            "consumeProviderResetCredit",
            "testNotification",
        ]);
        // The computer's folders, by name only, and the two calls that take one a person chose there
        add(&["listFolders", "addProjectFolder", "addSkillFolderAt"]);
        // What a bot made or was given ("artifacts-v1"): the app keeps an index, and these read only what is in it
        add(&["artifacts.list", "artifacts.read", "artifacts.thumbnail", "artifacts.resolve", "artifacts.saveMarkdown"]);
        // A chat's workspace files, read-only ("workspace-files-v1"): from the chat's working folder up to the top of the disk
        add(WORKSPACE_FILE_METHODS);
        // The side pane a bot opened beside a chat: what the person does with it (the desktop app's docs/SIDE_PANE.md)
        add(&["sidePane"]);
        // Plugins ("plugins-v1", docs/plugins.md): catalogs, installing, settings, bots, on and off
        add(PLUGIN_METHODS);
        // Agent templates ("agent-templates-v1") and the computer's Composio apps
        add(AGENT_METHODS);
        add(&["skills.upload", "skills.saveScript", "skills.readScript"]);
        // Marketplace format version 2 ("marketplace-v2-v1"): catalog skills, packs and version 3 templates
        add(MARKET_V2_METHODS);
        add(PERSONALITY_METHODS);
        // Standalone hooks ("hooks-v1") and the ones a Marketplace lists ("hooks-market-v1")
        add(HOOK_METHODS);
        add(HOOK_MARKET_METHODS);
        // Signed Marketplace A2UI recipes ("a2ui-recipes-market-v1")
        add(RECIPE_MARKET_METHODS);
        add(RECIPE_DRAFT_METHODS);
        add(&["chat.confirmRecipeWorkflow", "chat.saveWidget"]);
        add(MCP_CATALOG_METHODS);
        add(APP_ACCOUNT_METHODS);
        add(PI_PACKAGE_METHODS);
        add(COMPOSIO_METHODS);
        // The views of MCP Apps in chats ("mcp-apps-v1")
        add(MCP_APP_METHODS);
        // Claude artifacts ("claude-artifacts-v1")
        add(CLAUDE_ARTIFACT_METHODS);
        // Image generation ("image-gen-v1")
        add(IMAGE_METHODS);
        add(AVATAR_METHODS);
        // Live iOS Simulator & Android Emulator viewer/control ("simulators-v1", owner-only)
        add(SIMULATOR_METHODS);
        // External agents ("external-agents-v1", strictly owner-device-only)
        add(EXTERNAL_AGENT_METHODS);
        // The node host and the tool servers' vault reset ("node-remote-v1"): the owner's own devices only.
        add(OWNER_REMOTE_METHODS);

        out
    });
    &ALL
}

/// Whether a paired device may make this call.
pub fn is_remote_method(name: &str) -> bool {
    static SET: LazyLock<HashSet<&'static str>> = LazyLock::new(|| remote_methods().iter().copied().collect());
    SET.contains(name)
}
