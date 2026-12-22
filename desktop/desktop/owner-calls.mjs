// The window's calls while another computer is in use, when this app is that computer's owner's own
// paired device ("If I'm on a trusted device, everything should work": the owner, 2026-12-05).
//
// Most of the window's calls have the same name on the other computer (link/methods.mjs REMOTE_METHODS)
// and go there as they are. The ones here are the window's names for what the other computer's link
// already does for its owner's phone: saved credentials and password managers, the team, its paired
// devices and gadgets, its voice, its phone access and its name. Each goes there by the link's own
// name, with its arguments in the link's shape and its answer back in the window's shape.
//
// Owner only. A team member's window never makes these: `ownerCall` refuses in words before anything
// is sent, and the other computer refuses again (link/team.mjs: every name below is "owner" there).
//
// Secrets. A master password, a typed credential's value or a voice key goes inside the sealed Link
// session only, as an argument of its call, and is never logged here (nothing in this file logs). What
// comes back is what the link gives a phone: labels, names and states, never a value (link/credentials.mjs).
//
// A call that needs a file dialog (an export, an import) opens the dialog on this computer and moves
// the file's text over the Link (`DIALOG_CALLS`, wired in desktop/main.mjs).
//
// What still runs only on this computer is in `LOCAL_ONLY` with its reason. test/owner-parity.test.mjs
// fails when the window has a call that is neither sent nor listed there.

/** The name the link knows a window call by, with the capability the other computer names when it has it. */
const BY_LINK = {
  // Settings › Credentials ("credentials-v1")
  saveSavedCredential: ["link.credentials.save", "credentials-v1"],
  removeSavedCredential: ["link.credentials.remove", "credentials-v1"],
  checkSavedCredential: ["link.credentials.check", "credentials-v1"],
  passwordManagers: ["link.credentials.managers", "credentials-v1"],
  unlockPasswordManager: ["link.credentials.unlock", "credentials-v1"],
  lockPasswordManager: ["link.credentials.lock", "credentials-v1"],
  passwordManagerVaults: ["link.credentials.vaults", "credentials-v1"],
  passwordManagerItems: ["link.credentials.items", "credentials-v1"],
  passwordManagerItem: ["link.credentials.item", "credentials-v1"],
  linkPasswordManagerField: ["link.credentials.link", "credentials-v1"],
  copyPasswordManagerField: ["link.credentials.copy", "credentials-v1"],
  credentialGrants: ["link.credentials.grants", "credentials-v1"],
  setCredentialGrant: ["link.credentials.setGrant", "credentials-v1"],
  revokeCredentialGrant: ["link.credentials.revokeGrant", "credentials-v1"],
  credentialAudit: ["link.credentials.audit", "credentials-v1"],
  // Settings › Permissions ("permissions-v1"): per-recipient standing grants and active OTP handles (owner-device-only).
  recipientGrants: ["link.recipients.grants", "permissions-v1"],
  setRecipientGrant: ["link.recipients.setGrant", "permissions-v1"],
  revokeRecipientGrant: ["link.recipients.revokeGrant", "permissions-v1"],
  recipientAudit: ["link.recipients.audit", "permissions-v1"],
  otpHandles: ["link.otp.list", "permissions-v1"],
  revokeOtpHandle: ["link.otp.revoke", "permissions-v1"],
  protonPassInstallPlan: ["link.credentials.protonPassInstallPlan", "credentials-v1"],
  protonPassInstall: ["link.credentials.protonPassInstall", "credentials-v1"],
  protonPassSignInStart: ["link.credentials.protonPassSignInStart", "credentials-v1"],
  protonPassSignInRead: ["link.credentials.protonPassSignInRead", "credentials-v1"],
  protonPassSignInInput: ["link.credentials.protonPassSignInInput", "credentials-v1"],
  protonPassSignInCancel: ["link.credentials.protonPassSignInCancel", "credentials-v1"],
  protonPassDisconnect: ["link.credentials.protonPassDisconnect", "credentials-v1"],
  // Settings › Team ("teams-v1")
  team: ["link.team.get", "teams-v1"],
  saveTeamRole: ["link.team.saveRole", "teams-v1"],
  deleteTeamRole: ["link.team.deleteRole", "teams-v1"],
  saveTeamGroup: ["link.team.saveGroup", "teams-v1"],
  deleteTeamGroup: ["link.team.deleteGroup", "teams-v1"],
  createTeamInvite: ["link.team.createInvite", "teams-v1"],
  revokeTeamInvite: ["link.team.revokeInvite", "teams-v1"],
  approveTeamRequest: ["link.team.approve", "teams-v1"],
  denyTeamRequest: ["link.team.deny", "teams-v1"],
  moveTeamMember: ["link.team.moveMember", "teams-v1"],
  removeTeamMember: ["link.team.removeMember", "teams-v1"],
  renameTeam: ["link.team.rename", "teams-v1"],
  renameTeamMember: ["link.team.renameMember", "member-rename-v1"],
  // Settings › Voice ("voice-v1", "local-voice-models-v1")
  setVoice: ["link.voice.set", "voice-v1"],
  setVoiceKey: ["link.voice.key", "voice-v1"],
  installLocalVoiceModel: ["link.voice.models.install", "local-voice-models-v1"],
  cancelLocalVoiceModel: ["link.voice.models.cancel", "local-voice-models-v1"],
  removeLocalVoiceModel: ["link.voice.models.remove", "local-voice-models-v1"],
  // Settings › Phones: the other computer's own phone access ("owner-host-v1"), its devices ("devices-v1") and gadgets.
  phoneLink: ["link.host.status", "owner-host-v1"],
  startPhonePairing: ["link.devices.pairStart", "device-pairing-v1"],
  cancelPhonePairing: ["link.devices.pairCancel", "device-pairing-v1"],
  removePhone: ["link.devices.remove", "devices-v1"],
  renamePhone: ["link.devices.rename", "devices-v1"],
  setPhonePerson: ["link.devices.setPerson", "device-person-v1"],
  setPhoneRelay: ["link.host.setRelay", "owner-host-v1"],
  resetPhoneRelay: ["link.host.resetRelay", "owner-host-v1"],
  setPhoneScreen: ["link.host.setScreen", "owner-host-v1"],
  configureGadget: ["link.gadgets.configure", "gadget-settings-v1"],
  gadgetWifi: ["link.gadgets.wifi", "gadget-settings-v1"],
  restartGadget: ["link.gadgets.restart", "gadget-settings-v1"],
  renamePhoneLinkComputer: ["link.host.rename", "host-rename-v1"],
};

/**
 * Window calls the link gives a member too, by their role (link/team.mjs: a role that manages bots may list
 * and hear local voices; one that chats may dictate). These are sent for a member's window as well, and the
 * other computer decides.
 */
const SHARED = {
  localVoiceModels: ["link.voice.models.list", "local-voice-models-v1"],
  previewLocalVoiceModel: ["link.voice.models.preview", "local-voice-models-v1"],
};

/** Window calls the other computer answers under the window's own name, owner only (link/methods.mjs OWNER_REMOTE_METHODS). */
const SAME_NAME = {
  hostResources: "host-resources-v1",
  walletProfile: "wallet-profile-v1",
  walletSaveProfile: "wallet-profile-v1",
  shopWalletStatus: "shop-wallet-v1",
  shopWalletAction: "shop-wallet-v1",
  resetVault: "node-remote-v1",
  nodeStatus: "node-remote-v1",
  nodeSetup: "node-remote-v1",
  nodeRename: "node-remote-v1",
  nodePause: "node-remote-v1",
  nodeSetWholeComputer: "node-remote-v1",
  nodeSetExecMode: "node-remote-v1",
  nodeAddAllowlistRule: "node-remote-v1",
  nodeRemoveAllowlistRule: "node-remote-v1",
  nodeAuditLog: "node-remote-v1",
  nodeShareProject: "node-remote-v1",
  nodeRevokeGrant: "node-remote-v1",
  nodeDisconnect: "node-remote-v1",
  nodeConvertInspect: "node-remote-v1",
  nodeConvertPlan: "node-remote-v1",
  nodeConvertRun: "node-remote-v1",
  nodeConvertStatus: "node-remote-v1",
  nodeConvertUndo: "node-remote-v1",
  consumeProviderResetCredit: "chatgpt-banked-resets-v1",
  externalAgentsOverview: "external-agents-v1",
  externalAgentDetail: "external-agents-v1",
  externalAgentCreateInvitation: "external-agents-v1",
  externalAgentRevokeInvitation: "external-agents-v1",
  externalAgentSetRole: "external-agents-v1",
  externalAgentSetOverrides: "external-agents-v1",
  externalAgentSetSetup: "external-agents-v1",
  externalAgentRevoke: "external-agents-v1",
  externalAgentSaveRole: "external-agents-v1",
  externalAgentDeleteRole: "external-agents-v1",
  externalAgentIssueCredential: "external-agents-v1",
  externalAgentRotateCredential: "external-agents-v1",
  externalAgentRevokeCredential: "external-agents-v1",
  externalAgentAudit: "external-agents-v1",
};

/**
 * Calls that open a file dialog: on this computer the dialog opens, and the file moves over the Link
 * as text by the call the phone uses (link/methods.mjs fileArgs). Wired in desktop/main.mjs.
 */
export const DIALOG_CALLS = {
  workflowExport: "workflowExportText",
  workflowImport: "workflowImportText",
  exportTemplate: "exportTemplateText",
  importTemplate: "importTemplateText",
  exportUsage: "exportUsageText",
  saveUsageExport: "exportUsageFile",
  exportWiki: "exportWikiFile",
  importMcpServerFile: "importMcpServers",
  // A skill file picked here is uploaded as bytes ("skill-upload-v1"); a folder is chosen on the other computer.
  pickSkillUpload: "skills.upload",
  // A memory export ZIP picked here is streamed in chunks to the other computer ("memory-import-v1").
  pickMemoryImportZip: "botMemoryImportUploadChunk",
};

/**
 * Live voice in another computer's chat: run in this computer's main process (desktop/remote-live.mjs) with that
 * computer's `link.voice.live`, `recordVoiceLine`, `send` and `link.voice.endLive`, as a phone does.
 */
export const LIVE_CALLS = { beginDictation: "(binds the recording here)", endDictation: "(lets go of it)", transcribe: "link.voice.transcribe (with its binding, remote-window.mjs)", beginLiveVoice: "(binds the call here)", startLiveVoice: "link.voice.live", liveVoiceTranscript: "recordVoiceLine", liveVoiceTool: "send", endLiveVoice: "link.voice.endLive" };

/**
 * What stays on this computer whichever computer is shown, and why. Each is either about this window
 * itself, about this computer's own hardware or screen, or opens something on this computer's screen.
 * A call listed here is never sent; `HERE` in remotehosts.mjs and this list together are what the
 * window keeps for itself. The reasons are the PR's justification, one line each.
 */
export const LOCAL_ONLY = {
  inboxWeatherPermission: "only the viewing computer can consent to its own location for Inbox weather",
  inboxWeatherArea: "only the viewing desktop can use its own location portal for Inbox weather",
  // The window's own wiring: events and pushes from this computer's main process to this page.
  subscribe: "the window's own state stream from this computer's main process",
  subscribeHot: "the window's own streaming updates from this computer's main process",
  onOpenChat: "a notification click on this computer",
  onOpenSettings: "a menu item on this computer",
  onOpenItem: "a notification click on this computer",
  onOpenSpace: "a deep link opened on this computer",
  onTeamJoin: "a team invite link opened on this computer",
  onPrefill: "a view's answer placed in this window's message box",
  onProviderUsage: "a refresh signal from this computer's main process",
  onLiveVoice: "this window's live voice session events",
  onQuickChatFocus: "focuses the Quick Chat window when triggered by this computer's global shortcut",
  onQuickChatStatus: "updates Quick Chat global shortcut status on this computer",
  onHoldDictateEvent: "delivers global hold-to-dictate key down and up events on this computer",
  onHoldDictateStatus: "updates global hold-to-dictate status and permissions on this computer",
  onFrameGesture: "a touch inside a view in this window",
  onPanelKey: "a key pressed inside a panel in this window",
  setPanelOpen: "which panels this window has open",
  setPdfDirty: "warns before closing this window with unsaved PDF edits",
  pathForFile: "the path of a file dropped on this window",
  takePrefill: "a view's answer waiting for this window",
  // This computer's screen, clipboard, file manager and system settings: the person is at this computer.
  copyReply: "this computer's chat; for another computer's the window copies the reply it already shows (app.tsx)",
  openApp: "opens an app window on this computer's screen",
  openChatPath: "opens a file on this computer's screen; a file of the other computer opens through artifacts",
  previewChatPath: "a file on this computer; a file of the other computer is read through artifacts.read",
  thumbnailChatPath: "a file on this computer; a file of the other computer is read through artifacts.thumbnail",
  inspectChatPaths: "files on this computer; the other computer's are looked up through artifacts.resolve",
  revealProject: "opens a folder on this computer's screen; the person is not at the other computer's screen",
  revealSkill: "opens a folder on this computer's screen; the person is not at the other computer's screen",
  revealWiki: "opens a folder on this computer's screen; the person is not at the other computer's screen",
  revealWikiExport: "shows the export this computer saved, in this computer's file manager",
  frameAnswer: "a view in this window answers into this window's message box",
  frameOpenLink: "a view in this window asks this computer's browser to open a page",
  wikiExportPages: "this computer's own pages for an HTML or PDF it lays out here; another computer lays out its own (exportWikiFile)",
  exportChatHere: "this computer's own chat, laid out with no Link between; another computer's uses exportChatText",
  // Folder dialogs pick a folder on this computer. On another computer the window uses its folder browser
  // (listFolders, addProjectFolder, addSkillFolderAt, plugins.addFolder), which are all remote-allowed.
  addProject: "a folder dialog on this computer; on another computer the folder browser picks one there",
  chooseProjectFolder: "a folder dialog on this computer; on another computer the folder browser picks one there",
  pickPluginFolder: "a folder dialog on this computer; on another computer the folder browser picks one there",
  addSkillFolder: "a folder dialog on this computer; on another computer the folder browser picks one there (addSkillFolderAt)",
  // This computer's microphone, speaker and permissions.
  requestScreenPermission: "asks this computer's system for a permission, shown on this computer's screen",
  allowLocalNetwork: "opens this computer's System Settings; the other computer's network is set there",
  grantMacTool: "asks this Mac's system for a permission; iMessage and Mail tools read this Mac",
  setMacTool: "iMessage and Mail on this Mac; a Mac in use from elsewhere is set there (state.macTools is off remotely)",
  macToolsStatus: "this Mac's iMessage and Mail permissions",
  computerUseStatus: "this computer's screen control permissions",
  requestComputerUsePermission: "asks this computer's system for a permission",
  nativeBrowserStatus: "this computer's built-in browser",
  nodeRemoteStatus: "reaches a node host through this computer's own teamwork peers",
  nodeRemoteControl: "reaches a node host through this computer's own teamwork peers",
  // Phone access of the computer in use: the device asking is connected through it.
  setPhoneLink: "turning off the other computer's phone access would cut off this window's own connection to it; the switch is hidden there",
};

/** A window call that goes to the other computer by the link's name: { name, capability }, or null. */
export function ownerRoute(name) {
  if (Object.hasOwn(BY_LINK, name)) return { name: BY_LINK[name][0], capability: BY_LINK[name][1] };
  if (Object.hasOwn(SHARED, name)) return { name: SHARED[name][0], capability: SHARED[name][1], shared: true };
  if (Object.hasOwn(SAME_NAME, name)) return { name, capability: SAME_NAME[name] };
  return null;
}
/** Every owner's window call this module sends, by the window's name. */
export const OWNER_CALLS = [...Object.keys(BY_LINK), ...Object.keys(SAME_NAME)];
/** The ones a member's window sends too. */
export const SHARED_CALLS = Object.keys(SHARED);

/** The arguments of a window call as the link takes them. */
export function ownerArgs(name, args) {
  switch (name) {
    // The master password goes as the link's `{ password }`, and only there.
    case "unlockPasswordManager":
      return [args[0], { password: typeof args[1] === "string" ? args[1] : "" }];
    case "passwordManagers":
      return [args[0] === true];
    case "nodeSetup":
      return [args[0] && typeof args[0] === "object" ? args[0] : typeof args[0] === "string" ? { name: args[0] } : {}];
    case "removePhone":
      return [String(args[0] ?? "")];
    case "renamePhone":
    case "setPhonePerson":
      return [String(args[0] ?? ""), String(args[1] ?? "")];
    case "transcribe": {
      const bytes = args[0];
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error("There was nothing to hear. Try again.");
      return [{ audio: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"), format: args[1], ...(typeof args[2] === "string" && args[2] && { language: args[2] }) }];
    }
    case "consumeProviderResetCredit": {
      const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
      const { hostId: _strip, ...rest } = opts;
      return [rest];
    }
    default:
      return args;
  }
}

/**
 * The link's answer in the window's shape. `again(name, args)` calls the other computer once more,
 * for the calls whose answer on this computer is the whole page (the phone page, voice settings).
 */
export async function ownerAnswer(name, answer, again) {
  switch (name) {
    // The link's devices calls answer the device list or nothing; the window's answer is the page.
    case "startPhonePairing":
    case "configureGadget":
    case "gadgetWifi":
    case "restartGadget":
      return again("link.host.status", []);
    case "renamePhoneLinkComputer":
    case "cancelPhonePairing":
    case "removePhone":
    case "renamePhone":
    case "setPhonePerson":
      return undefined;
    // The link's voice calls change and answer nothing; the window's answer is the settings, read again once the
    // computer has sent its new voice part (remotehosts.mjs passes `again` that waits for it).
    case "setVoice":
    case "setVoiceKey":
      return again("voiceSettings", []);
    case "previewLocalVoiceModel":
      return { audio: new Uint8Array(Buffer.from(String(answer?.audio ?? ""), "base64")), format: answer?.format ?? "wav", source: answer?.source ?? "sample" };
    default:
      return answer;
  }
}

/** The sentence for a member's window, which never makes an owner's call. */
export const OWNER_ONLY = "Only the owner can do that.";
/** The sentence for another computer whose Botkins is older than this call. */
export const updateHost = (hostName) => "Update " + hostName + " to do this from here.";
