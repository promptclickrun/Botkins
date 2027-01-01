const { contextBridge, ipcRenderer, webUtils } = require("electron");
// This script also runs inside each custom view's frame (nodeIntegrationInSubFrames, desktop/main.mjs):
// a page a bot wrote, in a world of its own that the page cannot reach. There it does one thing.
// It tells the app when the person touched, clicked or pressed a key in that view, so that the
// app can let the view save its state only then. An event the page made itself is not trusted,
// and is not told. The frame gets no bridge: see the last lines of this file.
if (process.isMainFrame === false) {
  let told = 0;
  const tell = (event) => {
    if (!event.isTrusted) return;
    // A held key or a fast hand says it a few times a second, not hundreds.
    const now = Date.now();
    if (now - told < 250) return;
    told = now;
    ipcRenderer.send("frame-gesture");
  };
  window.addEventListener("pointerdown", tell, true);
  window.addEventListener("keydown", tell, true);
  // Trusted panel shortcuts (Cmd/Ctrl+Shift+F, Escape) observed in the frame's isolated world for
  // input paths that bypass WebContents `before-input-event` (such as CDP keyboard dispatch).
  // Untrusted events made by the page itself are ignored, and main deduplicates against before-input-event.
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || event.repeat || event.isComposing) return;
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        ipcRenderer.send("frame-panel-key", "escape");
      } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
        ipcRenderer.send("frame-panel-key", "toggle");
      }
    },
    true,
  );
  // A second layer under the guard a view's page starts with (desktop/view-guard.mjs). The ways
  // to open a peer-to-peer connection are taken away in the page's own world from here, before
  // any of its code runs and where it cannot reach to stop it. This also holds in a frame the
  // page makes from markup of its own. It does not run for the empty document that a
  // "javascript:" address runs in, which is why the guard keeps every nested frame out as well.
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate", "RTCRtpSender", "RTCRtpReceiver", "WebTransport"]) {
          try {
            Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
          } catch {
            // Already taken away by the page's guard.
          }
        }
      },
    });
  } catch {
    // An Electron without this call: the guard in the page still stands.
  }
}
const api = {};
for (const name of [
  "installedFaces", "faceCatalog", "installFace", "ensureFaces", "removeFace", "purgeFaces",
  "avatars.generate",
  "avatars.result",
  "avatars.cancel",
  "avatars.save",
  "avatars.list",
  "avatars.read",
  "renderGeneratedFace",
  "snapshot",
  "pickPluginFolder",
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
  // Agent templates in the marketplaces ("agent-templates-v1"), and Marketplace › Apps (Composio)
  "pickSkillUpload",
  "skills.upload",
  "skills.saveScript",
  "skills.readScript",
  "market.catalog",
  "market.skillImage",
  "market.skillPreview",
  "market.skillInstall",
  "market.packPreview",
  "market.packInstall",
  "market.templatePreview",
  "market.templateInstall",
  "market.hookPreview",
  "market.hookInstall",
  "hooks.list",
  "hooks.create",
  "hooks.update",
  "hooks.setEnabled",
  "hooks.remove",
  "hooks.test",
  "hooks.runs",
  "market.recipeList",
  "market.recipePreview",
  "market.recipeInstall",
  "market.recipeUninstall",
  "market.recipeDraftPreview",
  "market.recipeDraftInstall",
  "market.recipeDraftExport",
  "mcpCatalog.list",
  "mcpCatalog.add",
  "mcpCatalog.addMail",
  "mcpCatalog.removeAccount",
  "piPackages.list",
  "piPackages.setEnabled",
  "piPackages.remove",
  "agents.browse",
  "agents.template",
  "composio.catalog",
  "composio.connected",
  "composio.accounts",
  "composio.connect",
  "composio.removeAccount",
  "composio.cardOpen",
  "composio.cardCheck",
  "composio.cardDismiss",
  "mcpApps.view",
  "mcpApps.callTool",
  "mcpApps.readResource",
  // Spaces ("spaces-v1"): the app's calls, then the link's.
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
  "link.spaces.share",
  "link.spaces.newLink",
  "link.spaces.arrange",
  "link.spaces.seen",
  "link.spaces.notify",
  "link.spaces.here",
  "link.team.setLinkSharing",
  "link.team.setDeviceEnrollment",
  // Admin mode ("link.team.setAdminMode"): this computer keeps its own window's choice.
  "link.team.setAdminMode",
  // Sections on the Chats page ("chat-sections-v1"): the link's calls, made as the owner here.
  "link.chats.addSection",
  "link.chats.renameSection",
  "link.chats.deleteSection",
  "link.chats.orderSections",
  "link.chats.setSection",
  "link.chat.typing",
  "artifacts.list",
  "artifacts.read",
  "artifacts.saveMarkdown",
  "artifacts.resolve",
  "artifacts.thumbnail",
  // A chat's workspace files, read-only (desktop/workspace-files.mjs).
  "files.places",
  "files.list",
  "files.find",
  "inspectChatPaths",
  "openChatPath",
  "previewChatPath",
  "artifactMessagePage",
  "thumbnailChatPath",
  "artifactMedia",
  "closeArtifactMedia",
  "openFilePage",
  "closeFilePage",
  "artifactCopy",
  "artifactShare",
  "exportPdf",
  "models",
  "setModel",
  "modelHolds",
  "clearModelHold",
  "previewOrchestration",
  "setPreferences",
  "sideQuestion",
  "respond",
  "clearApprovals",
  "copyReply",
  "addBot",
  "importableAgents",
  "importAgents",
  "frameAnswer",
  "frameOpenLink",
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
  "revealWiki",
  "wikiExportPlan",
  "wikiExportPages",
  "exportWiki",
  "revealWikiExport",
  "updateBot",
  "setBotProactive",
  "proactiveAct",
  "setBotFlags",
  "makePrimary",
  "reorderBots",
  "duplicateBot",
  "deleteBot",
  "saveTemplate",
  "renameTemplate",
  "deleteTemplate",
  "exportTemplate",
  "importTemplate",
  "addSection",
  "renameSection",
  "deleteSection",
  "orderSections",
  "setChatFlags",
  "markChatsRead",
  "renameChat",
  "regenerateChatTitle",
  "deleteChat",
  "boardAct",
  "feedBrief",
  "inboxTodos",
  "setFeedBrief",
  "improvementRead",
  "improvementMutate",
  "goalCreate",
  "goalRead",
  "goalProgressAdd",
  "goalDocSave",
  "goalNoteSave",
  "goalLetterRead",
  "goalLeads",
  "goalLeadRespond",
  "openApp",
  "takePrefill",
  "linkPreview",
  "saveTask",
  "moveTask",
  "reviewTask",
  "interjectTask",
  "taskPipelines",
  "saveTaskPipeline",
  "deleteTaskPipeline",
  "setProjectPipeline",
  "setProjectShipBypassRules",
  "setTaskPipeline",
  "moveTaskStage",
  "taskStageGate",
  "taskNotes",
  "startTask",
  "deleteTask",
  "addProject",
  "renameProject",
  "removeProject",
  "setChatProject",
  "projectChanges",
  "projectDiff",
  "projectCommit",
  "revealProject",
  "createProject",
  "updateProject",
  "editProjectFolder",
  "setChatFolder",
  "chatProjectFolder",
  "cloneProjectRepository",
  "chooseProjectFolder",
  "startProjectChat",
  "projectChat",
  "setProjectCoordinator",
  "projectBrief",
  "setProjectBrief",
  "projectThreadStatus",
  "decisionModels",
  "routerStatus",
  "setRouter",
  "testProjectRouting",
  "startProjectThread",
  "projectJobSetup",
  "approveJobSetup",
  "startProjectJob",
  "projectJobStatus",
  "bringInJob",
  "catchUpJob",
  "removeJobWorktree",
  "startJobTurn",
  "addProjectArtifact",
  "removeProjectArtifact",
  "projectArtifacts",
  "projectNotebook",
  "saveProjectNote",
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
  "resolveProjectNote",
  "guestLinks",
  "createGuestLink",
  "updateGuestLink",
  "renewGuestLink",
  "turnOffGuestLink",
  "previewGuests",
  "addTodo",
  "updateTodo",
  "deleteTodo",
  "moveTodo",
  "setBotAccess",
  "openLink",
  "saveMcpServer",
  "setMcpServerEnabled",
  "setBackgroundSync",
  "setSourceRecordTypes",
  "removeMcpServer",
  "testMcpServer",
  "signInMcpServer",
  "cancelMcpSignIn",
  "signOutMcpServer",
  "credentials",
  "removeCredential",
  "resetVault",
  "savedCredentials",
  "saveSavedCredential",
  "removeSavedCredential",
  "checkSavedCredential",
  "passwordManagers",
  "protonPassInstallPlan",
  "protonPassInstall",
  "protonPassSignInStart",
  "protonPassSignInRead",
  "protonPassSignInInput",
  "protonPassSignInCancel",
  "protonPassDisconnect",
  "unlockPasswordManager",
  "lockPasswordManager",
  "passwordManagerVaults",
  "passwordManagerItems",
  "passwordManagerItem",
  "linkPasswordManagerField",
  "copyPasswordManagerField",
  "credentialGrants",
  "setCredentialGrant",
  "revokeCredentialGrant",
  "credentialAudit",
  "recipientGrants",
  "setRecipientGrant",
  "revokeRecipientGrant",
  "recipientAudit",
  "otpHandles",
  "revokeOtpHandle",
  "permissionsOverview",
  "routineToolScopes",
  "setRoutineToolScope",
  "spaceToolScopes",
  "setSpaceToolScope",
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
  "walletProfile",
  "walletSaveProfile",
  "shopWalletStatus",
  "shopWalletAction",
  "linkWalletStatus",
  "linkWalletConnectStart",
  "linkWalletConnectPoll",
  "linkWalletConnectCancel",
  "linkWalletDisconnect",
  "linkWalletList",
  "linkWalletCancel",
  "linkWalletAudit",
  "importMcpServers",
  "importMcpServerFile",
  "skills",
  "readSkill",
  "saveSkill",
  "removeSkill",
  "setSkillEnabled",
  "addSkillFolder",
  "removeSkillFolder",
  "revealSkill",
  "setBotIntegrations",
  "botTools",
  "setBotToolPolicy",
  "hostToolPolicy",
  "setHostToolPolicy",
  "botMemory",
  "setBotMemory",
  "botMemoryHistory",
  "botMemorySearch",
  "botMemoryExplain",
  "botMemoryForget",
  "botMemoryUndoForget",
  "botMemoryErase",
  "setBotContinuityShare",
  "pickMemoryImportZip",
  "botMemoryImportConnectors",
  "botMemoryImportUploadChunk",
  "botMemoryImportParse",
  "botMemoryImportStatus",
  "botMemoryImportConfirm",
  "botMemoryImportCancel",
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
  "botProfile",
  "setBotProfile",
  "personalities",
  "setPersonality",
  "market.personalityList",
  "market.personalityPreview",
  "proactiveTraces",
  "proactiveTrace",
  "botVoiceContext",
  "rebuildBotVoiceContext",
  "botLearning",
  "setBotLearning",
  "learningPolicy",
  "setLearningPolicy",
  "upkeepRuns",
  "upkeepUndo",
  "upkeepStop",
  "mentionables",
  "link.pullRequests",
  "link.pullRequest",
  "link.pullRequestDiff",
  "catalog",
  "routine",
  "createRoutine",
  "updateRoutine",
  "setRoutineEnabled",
  "deleteRoutine",
  "runRoutine",
  "routineRuns",
  "routineRunDetail",
  "duplicateRoutine",
  "previewCadence",
  "changeSchedule",
  "workflowsList",
  "workflowCreate",
  "workflowUpdate",
  "workflowCredentialChoices",
  "workflowDelete",
  "workflowPause",
  "workflowResume",
  "workflowRun",
  "workflowRetryRun",
  "workflowRespondApproval",
  "workflowCancelRun",
  "workflowRotateWebhookSecret",
  "workflowSetWebhookSecret",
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
  "workflowExport",
  "workflowImport",
  "workflowExportText",
  "workflowImportText",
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
  "testNotification",
  "viewing",
  "usage",
  "usageTurns",
  "chatUsage",
  "chatCache",
  "usagePrices",
  "providerUsage",
  "consumeProviderResetCredit",
  "sidePane",
  "remoteScreen",
  "exportTemplateText",
  "importTemplateText",
  "exportUsageText",
  "exportChatText",
  "exportChatHere",
  "exportWikiFile",
  "listFolders",
  "addProjectFolder",
  "addSkillFolderAt",
  "remoteHosts",
  "cancelPausedUpload",
  "pairRemoteHost",
  "findTeamInvite",
  "startTeamJoin",
  "checkTeamJoin",
  "teamJoins",
  "cancelTeamJoin",
  "takeTeamJoin",
  "takeOpenSpace",
  "takeOpenRecipe",
  "previewStudioFile",
  "team",
  "saveTeamRole",
  "deleteTeamRole",
  "saveTeamGroup",
  "deleteTeamGroup",
  "createTeamInvite",
  "chatPeople",
  "inviteToChat",
  "removeFromChat",
  "revokeTeamInvite",
  "approveTeamRequest",
  "denyTeamRequest",
  "moveTeamMember",
  "removeTeamMember",
  "renameTeam",
  "renameTeamMember",
  "setMyAvatar",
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
  // Hosted profile identity and its public directory. Tokens/verifiers never reach this bridge.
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
  "exportUsage",
  "saveUsageExport",
  "exportUsageFile",
  "refreshPanel",
  "changePanel",
  "clearCache",
  "cacheInfo",
  "workspaceStats",
  "workspacePrune",
  "mainChat",
  "changeMainFork",
  "setProactiveChatMode",
  "createChat",
  "createGroupChat",
  "createTopicChannel",
  "updateTopicChannel",
  "send",
  "stop",
  "stopHelper",
  "changeChatGoal",
  "childWorkDetail",
  "messageWorker",
  "stepDetail",
  "warmChat",
  "recordVoiceLine",
  "chooseFiles",
  "savePastedFile",
  "clipboardFiles",
  "unqueue",
  "sendNow",
  "reactToMessage",
  "chat.cardAction",
  "chat.a2uiAction",
  "chat.confirmRecipeWorkflow",
  "chat.saveWidget",
  "chat.a2uiFunction",
  "chat.a2uiPatchData",
  "showEmojiPanel",
  "forkChat",
  "retry",
  "compact",
  "copyText",
  "saveCardImage",
  "saveMessagePdf",
  "saveChatExport",
  "auth",
  "signIn",
  "cancelSignIn",
  "signOut",
  "providers",
  "harnesses",
  "setProviderEnabled",
  "providerConfigure",
  "providerServices",
  "connectProviderService",
  "finishProviderService",
  "cancelProviderService",
  "disconnectProviderService",
  // Signing a provider in and installing its tool without a browser here ("provider-signin-v1";
  // a phone uses these, and the app can too).
  "providerSignInStart",
  "providerSignInRead",
  "providerSignInInput",
  "providerSignInCancel",
  "providerUseToken",
  "installProvider",
  "providerCliSetup",
  "updateProviderCli",
  "appInfo",
  "hostResources",
  "telemetryStatus",
  "setTelemetry",
  "sendFeedback",
  "appUpdateStatus",
  "checkAppUpdate",
  "installAppUpdate",
  "setAppUpdateAuto",
  "setAppUpdatePreview",
  "goBackAppUpdate",
  "dismissAppUpdateCopy",
  "openAppRelease",
  "phoneLink",
  "setPhoneLink",
  "startPhonePairing",
  "cancelPhonePairing",
  "removePhone",
  "renamePhone",
  "setPhonePerson",
  "renamePhoneLinkComputer",
  "configureGadget",
  "gadgetWifi",
  "restartGadget",
  "setPhoneScreen",
  "setPhoneRelay",
  "resetPhoneRelay",
  "requestScreenPermission",
  "allowLocalNetwork",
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
  "nodeRemoteStatus",
  "nodeRemoteControl",
  "macToolsStatus",
  "setMacTool",
  "grantMacTool",
  "computerUseStatus",
  "requestComputerUsePermission",
  "nativeBrowserStatus",
  "clearNativeBrowserProfile",
  "simulators.status",
  "simulators.install",
  "simulators.hosts",
  "simulators.list",
  "simulators.boot",
  "simulators.shutdown",
  "simulators.frame",
  "simulators.input",
  "simulators.open",
  "voiceSettings",
  "setVoice",
  "setVoiceKey",
  "voiceOptions",
  "transcribe",
  "beginDictation",
  "endDictation",
  "speak",
  "localVoiceModels",
  "installLocalVoiceModel",
  "cancelLocalVoiceModel",
  "removeLocalVoiceModel",
  "previewLocalVoiceModel",
  "previewLiveVoice",
  "startDictation",
  "quickChatStatus",
  "quickChatHide",
  "quickChatOpenInBotkins",
  "dockState",
  "dockFit",
  "dockOpen",
  "dockDrag",
  "dockHit",
  "dockLeave",
  "dockOpenInBotkins",
  "computerAccess",
  "localDevice",
  "requestComputerAccess",
  "holdDictateStatus",
  "holdDictateRequestPermission",
  "holdDictateOpenPermissionSettings",
  "holdDictateComplete",
  "holdDictatePhase",
  "holdDictatePause",
  "holdDictateKeys",
  "beginLiveVoice",
  "startLiveVoice",
  "liveVoiceTranscript",
  "liveVoiceTool",
  "endLiveVoice",
  "claudeArtifacts.status",
  "claudeArtifacts.setModel",
  "claudeArtifacts.setBotApproval",
  "claudeArtifacts.revokeBotApproval",
  "images.settings",
  "images.set",
  "images.setKey",
  "images.test",
  "images.retry",
])
  api[name] = (...args) => ipcRenderer.invoke(name, ...args);
// A dropped or pasted File's path on disk, or "" for in-memory data.
api.pathForFile = (file) => {
  try {
    return webUtils.getPathForFile(file) || "";
  } catch {
    return "";
  }
};
api.subscribe = (fn) => {
  const listener = (_, state) => fn(state);
  ipcRenderer.on("changed", listener);
  return () => ipcRenderer.removeListener("changed", listener);
};
// The small updates while a bot streams (desktop/window-push.mjs).
api.subscribeHot = (fn) => {
  const listener = (_, message) => fn(message);
  ipcRenderer.on("changed-hot", listener);
  return () => ipcRenderer.removeListener("changed-hot", listener);
};
// A notification click asks the renderer to open its chat.
api.onOpenChat = (fn) => {
  const listener = (_, chatId, requestId) => fn(chatId, requestId);
  ipcRenderer.on("open-chat", listener);
  return () => ipcRenderer.removeListener("open-chat", listener);
};
api.onOpenSettings = (fn) => {
  const listener = (_, tab) => fn(tab);
  ipcRenderer.on("open-settings", listener);
  return () => ipcRenderer.removeListener("open-settings", listener);
};
// A notification about something without a chat: a flow that waits, a goal's letter, the to-dos.
api.onOpenItem = (fn) => {
  const listener = (_, item) => fn(item);
  ipcRenderer.on("open-item", listener);
  return () => ipcRenderer.removeListener("open-item", listener);
};
api.onTeamJoin = (fn) => {
  const listener = (_, url) => fn(url);
  ipcRenderer.on("open-team-join", listener);
  return () => ipcRenderer.removeListener("open-team-join", listener);
};
api.onOpenRecipe = (fn) => {
  const listener = () => fn();
  ipcRenderer.on("open-recipe", listener);
  return () => ipcRenderer.removeListener("open-recipe", listener);
};
api.onOpenSpace = (fn) => {
  const listener = (_, target) => fn(target);
  ipcRenderer.on("open-space", listener);
  return () => ipcRenderer.removeListener("open-space", listener);
};
// An HTML app's answer, placed in its chat's message box. Nothing is sent until the person sends it.
api.onPrefill = (fn) => {
  const listener = (_, data) => fn(data);
  ipcRenderer.on("prefill", listener);
  return () => ipcRenderer.removeListener("prefill", listener);
};
// A provider's plan limits were read again behind an earlier answer: the page asks for them again.
api.onProviderUsage = (fn) => {
  const listener = () => fn();
  ipcRenderer.on("provider-usage", listener);
  return () => ipcRenderer.removeListener("provider-usage", listener);
};
// A live voice session that runs in the main process (Codex) tells the page what was said, and when it ended.
api.onLiveVoice = (fn) => {
  const listener = (_, event) => fn(event);
  ipcRenderer.on("live-voice", listener);
  return () => ipcRenderer.removeListener("live-voice", listener);
};
api.onQuickChatFocus = (fn) => {
  const listener = () => fn();
  ipcRenderer.on("quick-chat-focus", listener);
  return () => ipcRenderer.removeListener("quick-chat-focus", listener);
};
api.onQuickChatStatus = (fn) => {
  const listener = (_, status) => fn(status);
  ipcRenderer.on("quick-chat-status", listener);
  return () => ipcRenderer.removeListener("quick-chat-status", listener);
};
// Where the dock stands and which way it opens, for its own page (desktop/dock-window.mjs).
api.onDockState = (fn) => {
  const listener = (_, state) => fn(state);
  ipcRenderer.on("dock-state", listener);
  return () => ipcRenderer.removeListener("dock-state", listener);
};
api.onHoldDictateEvent = (fn) => {
  const listener = (_, event) => fn(event);
  ipcRenderer.on("hold-dictate-event", listener);
  return () => ipcRenderer.removeListener("hold-dictate-event", listener);
};
api.onHoldDictateStatus = (fn) => {
  const listener = (_, status) => fn(status);
  ipcRenderer.on("hold-dictate-status", listener);
  return () => ipcRenderer.removeListener("hold-dictate-status", listener);
};
// The person touched, clicked or pressed a key inside a custom view: { frame } is that view's id.
// The main process says so only for real input in that frame (desktop/main.mjs, "frame-gesture").
api.onFrameGesture = (fn) => {
  const listener = (_, gesture) => fn(gesture);
  ipcRenderer.on("frame-gesture", listener);
  return () => ipcRenderer.removeListener("frame-gesture", listener);
};
// A real key press caught by the main process while focus is inside a panel iframe.
api.onPanelKey = (fn) => {
  const listener = (_, data) => fn(data);
  ipcRenderer.on("panel-key", listener);
  return () => ipcRenderer.removeListener("panel-key", listener);
};
api.setPdfDirty = (dirty) => ipcRenderer.send("pdf-dirty", dirty === true);
api.setPanelOpen = (frameIds) =>
  ipcRenderer.send(
    "panel-open",
    Array.isArray(frameIds) ? frameIds.filter((id) => typeof id === "string") : [],
  );
// The window uses the Botkins bridge.
// Only the window's own page gets it. This script runs in the frames of custom views too (see the
// top of this file), and a page a bot wrote must never hold the app's bridge.
if (process.isMainFrame === true) {
  ipcRenderer.on("local-device-sharing", () => window.dispatchEvent(new Event("botkins-local-device-changed")));
  contextBridge.exposeInMainWorld("neu", (request) => ipcRenderer.invoke("local-neu", request));
  contextBridge.exposeInMainWorld("tinyAsr", (request) => ipcRenderer.invoke("tiny-asr", request));
  contextBridge.exposeInMainWorld("botkins", api);
}
