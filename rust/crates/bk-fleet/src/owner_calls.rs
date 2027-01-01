//! The window's calls while another computer is in use, when this app is that computer's owner's own
//! paired device. It follows `desktop/desktop/owner-calls.mjs`.
//!
//! Most of the window's calls have the same name on the other computer and go there as they are. The
//! ones here are the window's names for what the other computer's link already does for its owner's
//! phone: saved credentials and password managers, the team, its paired devices and gadgets, its
//! voice, its phone access and its name. Each goes there by the link's own name, with its arguments
//! in the link's shape and its answer back in the window's shape.
//!
//! Owner only. A member's window never makes these. Secrets (a master password, a typed credential,
//! a voice key) go inside the sealed session only, as an argument, and nothing here logs them.

use bk_base::json::{Json, Map, Value};
use bk_base::{Error, Result};

/// The name the link knows a window call by, and the capability the other computer names when it has it.
const BY_LINK: &[(&str, &str, &str)] = &[
    ("saveSavedCredential", "link.credentials.save", "credentials-v1"),
    ("removeSavedCredential", "link.credentials.remove", "credentials-v1"),
    ("checkSavedCredential", "link.credentials.check", "credentials-v1"),
    ("passwordManagers", "link.credentials.managers", "credentials-v1"),
    ("unlockPasswordManager", "link.credentials.unlock", "credentials-v1"),
    ("lockPasswordManager", "link.credentials.lock", "credentials-v1"),
    ("passwordManagerVaults", "link.credentials.vaults", "credentials-v1"),
    ("passwordManagerItems", "link.credentials.items", "credentials-v1"),
    ("passwordManagerItem", "link.credentials.item", "credentials-v1"),
    ("linkPasswordManagerField", "link.credentials.link", "credentials-v1"),
    ("copyPasswordManagerField", "link.credentials.copy", "credentials-v1"),
    ("credentialGrants", "link.credentials.grants", "credentials-v1"),
    ("setCredentialGrant", "link.credentials.setGrant", "credentials-v1"),
    ("revokeCredentialGrant", "link.credentials.revokeGrant", "credentials-v1"),
    ("credentialAudit", "link.credentials.audit", "credentials-v1"),
    ("recipientGrants", "link.recipients.grants", "permissions-v1"),
    ("setRecipientGrant", "link.recipients.setGrant", "permissions-v1"),
    ("revokeRecipientGrant", "link.recipients.revokeGrant", "permissions-v1"),
    ("recipientAudit", "link.recipients.audit", "permissions-v1"),
    ("otpHandles", "link.otp.list", "permissions-v1"),
    ("revokeOtpHandle", "link.otp.revoke", "permissions-v1"),
    ("protonPassInstallPlan", "link.credentials.protonPassInstallPlan", "credentials-v1"),
    ("protonPassInstall", "link.credentials.protonPassInstall", "credentials-v1"),
    ("protonPassSignInStart", "link.credentials.protonPassSignInStart", "credentials-v1"),
    ("protonPassSignInRead", "link.credentials.protonPassSignInRead", "credentials-v1"),
    ("protonPassSignInInput", "link.credentials.protonPassSignInInput", "credentials-v1"),
    ("protonPassSignInCancel", "link.credentials.protonPassSignInCancel", "credentials-v1"),
    ("protonPassDisconnect", "link.credentials.protonPassDisconnect", "credentials-v1"),
    ("team", "link.team.get", "teams-v1"),
    ("saveTeamRole", "link.team.saveRole", "teams-v1"),
    ("deleteTeamRole", "link.team.deleteRole", "teams-v1"),
    ("saveTeamGroup", "link.team.saveGroup", "teams-v1"),
    ("deleteTeamGroup", "link.team.deleteGroup", "teams-v1"),
    ("createTeamInvite", "link.team.createInvite", "teams-v1"),
    ("revokeTeamInvite", "link.team.revokeInvite", "teams-v1"),
    ("approveTeamRequest", "link.team.approve", "teams-v1"),
    ("denyTeamRequest", "link.team.deny", "teams-v1"),
    ("moveTeamMember", "link.team.moveMember", "teams-v1"),
    ("removeTeamMember", "link.team.removeMember", "teams-v1"),
    ("renameTeam", "link.team.rename", "teams-v1"),
    ("renameTeamMember", "link.team.renameMember", "member-rename-v1"),
    ("setVoice", "link.voice.set", "voice-v1"),
    ("setVoiceKey", "link.voice.key", "voice-v1"),
    ("installLocalVoiceModel", "link.voice.models.install", "local-voice-models-v1"),
    ("cancelLocalVoiceModel", "link.voice.models.cancel", "local-voice-models-v1"),
    ("removeLocalVoiceModel", "link.voice.models.remove", "local-voice-models-v1"),
    ("phoneLink", "link.host.status", "owner-host-v1"),
    ("startPhonePairing", "link.devices.pairStart", "device-pairing-v1"),
    ("cancelPhonePairing", "link.devices.pairCancel", "device-pairing-v1"),
    ("removePhone", "link.devices.remove", "devices-v1"),
    ("renamePhone", "link.devices.rename", "devices-v1"),
    ("setPhonePerson", "link.devices.setPerson", "device-person-v1"),
    ("setPhoneRelay", "link.host.setRelay", "owner-host-v1"),
    ("resetPhoneRelay", "link.host.resetRelay", "owner-host-v1"),
    ("setPhoneScreen", "link.host.setScreen", "owner-host-v1"),
    ("configureGadget", "link.gadgets.configure", "gadget-settings-v1"),
    ("gadgetWifi", "link.gadgets.wifi", "gadget-settings-v1"),
    ("restartGadget", "link.gadgets.restart", "gadget-settings-v1"),
    ("renamePhoneLinkComputer", "link.host.rename", "host-rename-v1"),
];

/// Window calls the link gives a member too, by their role. They are sent for a member's window as
/// well, and the other computer decides.
const SHARED: &[(&str, &str, &str)] = &[
    ("localVoiceModels", "link.voice.models.list", "local-voice-models-v1"),
    ("previewLocalVoiceModel", "link.voice.models.preview", "local-voice-models-v1"),
];

/// Window calls the other computer answers under the window's own name, owner only.
const SAME_NAME: &[(&str, &str)] = &[
    ("link.team.setDeviceEnrollment", "device-enrollment-v1"),
    ("hostResources", "host-resources-v1"),
    ("walletProfile", "wallet-profile-v1"),
    ("walletSaveProfile", "wallet-profile-v1"),
    ("shopWalletStatus", "shop-wallet-v1"),
    ("shopWalletAction", "shop-wallet-v1"),
    ("resetVault", "node-remote-v1"),
    ("nodeStatus", "node-remote-v1"),
    ("nodeSetup", "node-remote-v1"),
    ("nodeRename", "node-remote-v1"),
    ("nodePause", "node-remote-v1"),
    ("nodeSetWholeComputer", "node-remote-v1"),
    ("nodeSetExecMode", "node-remote-v1"),
    ("nodeAddAllowlistRule", "node-remote-v1"),
    ("nodeRemoveAllowlistRule", "node-remote-v1"),
    ("nodeAuditLog", "node-remote-v1"),
    ("nodeShareProject", "node-remote-v1"),
    ("nodeRevokeGrant", "node-remote-v1"),
    ("nodeDisconnect", "node-remote-v1"),
    ("nodeConvertInspect", "node-remote-v1"),
    ("nodeConvertPlan", "node-remote-v1"),
    ("nodeConvertRun", "node-remote-v1"),
    ("nodeConvertStatus", "node-remote-v1"),
    ("nodeConvertUndo", "node-remote-v1"),
    ("consumeProviderResetCredit", "chatgpt-banked-resets-v1"),
    ("externalAgentsOverview", "external-agents-v1"),
    ("externalAgentDetail", "external-agents-v1"),
    ("externalAgentCreateInvitation", "external-agents-v1"),
    ("externalAgentRevokeInvitation", "external-agents-v1"),
    ("externalAgentSetRole", "external-agents-v1"),
    ("externalAgentSetOverrides", "external-agents-v1"),
    ("externalAgentSetSetup", "external-agents-v1"),
    ("externalAgentRevoke", "external-agents-v1"),
    ("externalAgentSaveRole", "external-agents-v1"),
    ("externalAgentDeleteRole", "external-agents-v1"),
    ("externalAgentIssueCredential", "external-agents-v1"),
    ("externalAgentRotateCredential", "external-agents-v1"),
    ("externalAgentRevokeCredential", "external-agents-v1"),
    ("externalAgentAudit", "external-agents-v1"),
];

/// Calls that open a file dialog: on this computer the dialog opens, and the file moves over the
/// Link as text by the call the phone uses. The window's name, then the link's.
pub const DIALOG_CALLS: &[(&str, &str)] = &[
    ("workflowExport", "workflowExportText"),
    ("workflowImport", "workflowImportText"),
    ("exportTemplate", "exportTemplateText"),
    ("importTemplate", "importTemplateText"),
    ("exportUsage", "exportUsageText"),
    ("saveUsageExport", "exportUsageFile"),
    ("exportWiki", "exportWikiFile"),
    ("importMcpServerFile", "importMcpServers"),
    ("pickSkillUpload", "skills.upload"),
    ("pickMemoryImportZip", "botMemoryImportUploadChunk"),
];

/// Live voice in another computer's chat: run in this computer's main process with that computer's
/// calls. The window's name, then what it does.
pub const LIVE_CALLS: &[(&str, &str)] = &[
    ("beginDictation", "(binds the recording here)"),
    ("endDictation", "(lets go of it)"),
    ("transcribe", "link.voice.transcribe (with its binding, remote-window.mjs)"),
    ("beginLiveVoice", "(binds the call here)"),
    ("startLiveVoice", "link.voice.live"),
    ("liveVoiceTranscript", "recordVoiceLine"),
    ("liveVoiceTool", "send"),
    ("endLiveVoice", "link.voice.endLive"),
];

/// What stays on this computer whichever computer is shown, and why. A call listed here is never sent.
pub const LOCAL_ONLY: &[(&str, &str)] = &[
    ("subscribe", "the window's own state stream from this computer's main process"),
    ("subscribeHot", "the window's own streaming updates from this computer's main process"),
    ("onOpenChat", "a notification click on this computer"),
    ("onOpenSettings", "a menu item on this computer"),
    ("onOpenItem", "a notification click on this computer"),
    ("onOpenSpace", "a deep link opened on this computer"),
    ("onTeamJoin", "a team invite link opened on this computer"),
    ("onPrefill", "a view's answer placed in this window's message box"),
    ("onProviderUsage", "a refresh signal from this computer's main process"),
    ("onLiveVoice", "this window's live voice session events"),
    ("onQuickChatFocus", "focuses the Quick Chat window when triggered by this computer's global shortcut"),
    ("onQuickChatStatus", "updates Quick Chat global shortcut status on this computer"),
    ("onHoldDictateEvent", "delivers global hold-to-dictate key down and up events on this computer"),
    ("onHoldDictateStatus", "updates global hold-to-dictate status and permissions on this computer"),
    ("onFrameGesture", "a touch inside a view in this window"),
    ("onPanelKey", "a key pressed inside a panel in this window"),
    ("setPanelOpen", "which panels this window has open"),
    ("setPdfDirty", "warns before closing this window with unsaved PDF edits"),
    ("pathForFile", "the path of a file dropped on this window"),
    ("takePrefill", "a view's answer waiting for this window"),
    ("copyReply", "this computer's chat; for another computer's the window copies the reply it already shows (app.tsx)"),
    ("openApp", "opens an app window on this computer's screen"),
    ("openChatPath", "opens a file on this computer's screen; a file of the other computer opens through artifacts"),
    ("previewChatPath", "a file on this computer; a file of the other computer is read through artifacts.read"),
    ("thumbnailChatPath", "a file on this computer; a file of the other computer is read through artifacts.thumbnail"),
    ("inspectChatPaths", "files on this computer; the other computer's are looked up through artifacts.resolve"),
    ("revealProject", "opens a folder on this computer's screen; the person is not at the other computer's screen"),
    ("revealSkill", "opens a folder on this computer's screen; the person is not at the other computer's screen"),
    ("revealWiki", "opens a folder on this computer's screen; the person is not at the other computer's screen"),
    ("revealWikiExport", "shows the export this computer saved, in this computer's file manager"),
    ("frameAnswer", "a view in this window answers into this window's message box"),
    ("frameOpenLink", "a view in this window asks this computer's browser to open a page"),
    ("wikiExportPages", "this computer's own pages for an HTML or PDF it lays out here; another computer lays out its own (exportWikiFile)"),
    ("exportChatHere", "this computer's own chat, laid out with no Link between; another computer's uses exportChatText"),
    ("addProject", "a folder dialog on this computer; on another computer the folder browser picks one there"),
    ("chooseProjectFolder", "a folder dialog on this computer; on another computer the folder browser picks one there"),
    ("pickPluginFolder", "a folder dialog on this computer; on another computer the folder browser picks one there"),
    ("addSkillFolder", "a folder dialog on this computer; on another computer the folder browser picks one there (addSkillFolderAt)"),
    ("requestScreenPermission", "asks this computer's system for a permission, shown on this computer's screen"),
    ("allowLocalNetwork", "opens this computer's System Settings; the other computer's network is set there"),
    ("grantMacTool", "asks this Mac's system for a permission; iMessage and Mail tools read this Mac"),
    ("setMacTool", "iMessage and Mail on this Mac; a Mac in use from elsewhere is set there (state.macTools is off remotely)"),
    ("macToolsStatus", "this Mac's iMessage and Mail permissions"),
    ("computerUseStatus", "this computer's screen control permissions"),
    ("requestComputerUsePermission", "asks this computer's system for a permission"),
    ("nativeBrowserStatus", "this computer's built-in browser"),
    ("nodeRemoteStatus", "reaches a node host through this computer's own teamwork peers"),
    ("nodeRemoteControl", "reaches a node host through this computer's own teamwork peers"),
    ("setPhoneLink", "turning off the other computer's phone access would cut off this window's own connection to it; the switch is hidden there"),
];

/// A window call that goes to the other computer by the link's name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnerRoute {
    /// The name on the other computer.
    pub name: String,
    /// The capability it has to name.
    pub capability: &'static str,
    /// Whether a member's window sends it too.
    pub shared: bool,
}

/// How a window call goes to the other computer: by the link's name, or `None`.
pub fn owner_route(name: &str) -> Option<OwnerRoute> {
    if let Some((_, link, capability)) = BY_LINK.iter().find(|(own, ..)| *own == name) {
        return Some(OwnerRoute { name: (*link).into(), capability, shared: false });
    }
    if let Some((_, link, capability)) = SHARED.iter().find(|(own, ..)| *own == name) {
        return Some(OwnerRoute { name: (*link).into(), capability, shared: true });
    }
    SAME_NAME.iter().find(|(own, _)| *own == name).map(|(_, capability)| OwnerRoute { name: name.into(), capability, shared: false })
}

/// Every owner's window call this module sends, by the window's name.
pub fn owner_calls() -> Vec<&'static str> {
    BY_LINK.iter().map(|(name, ..)| *name).chain(SAME_NAME.iter().map(|(name, _)| *name)).collect()
}

/// The ones a member's window sends too.
pub fn shared_calls() -> Vec<&'static str> {
    SHARED.iter().map(|(name, ..)| *name).collect()
}

/// The sentence for a member's window, which never makes an owner's call.
pub const OWNER_ONLY: &str = "Only the owner can do that.";

/// The sentence for another computer whose Botkins is older than this call.
pub fn update_host(host_name: &str) -> String {
    format!("Update {host_name} to do this from here.")
}

/// What the window holds of an argument: text as it is, a missing one as nothing. `String(x ?? "")`.
fn text_of(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(other) => bk_base::js::string(other),
    }
}

/// The arguments of a window call as the link takes them. `audio` is the recording of `transcribe`.
pub fn owner_args(name: &str, args: &[Value], audio: Option<&[u8]>) -> Result<Vec<Value>> {
    let first = args.first();
    let at = |index: usize| args.get(index).cloned().unwrap_or(Value::Null);
    Ok(match name {
        // The master password goes as the link's `{ password }`, and only there.
        "unlockPasswordManager" => {
            let mut body = Map::new();
            body.insert("password".into(), args.get(1).and_then(Value::as_str).unwrap_or("").into());
            vec![at(0), Value::Object(body)]
        }
        "passwordManagers" => vec![Value::Bool(first == Some(&Value::Bool(true)))],
        "nodeSetup" => vec![match first {
            Some(object) if object.is_object() || object.is_array() => object.clone(),
            Some(Value::String(text)) => {
                let mut body = Map::new();
                body.insert("name".into(), text.clone().into());
                Value::Object(body)
            }
            _ => Value::Object(Map::new()),
        }],
        "removePhone" => vec![text_of(first).into()],
        "renamePhone" | "setPhonePerson" => vec![text_of(first).into(), text_of(args.get(1)).into()],
        "transcribe" => {
            let Some(bytes) = audio.filter(|bytes| !bytes.is_empty()) else { return Err(Error::new("There was nothing to hear. Try again.")) };
            let mut body = Map::new();
            body.insert("audio".into(), base64_of(bytes).into());
            if let Some(format) = args.get(1) {
                body.insert("format".into(), format.clone());
            }
            if let Some(language) = args.get(2).and_then(Value::as_str).filter(|language| !language.is_empty()) {
                body.insert("language".into(), language.into());
            }
            vec![Value::Object(body)]
        }
        "consumeProviderResetCredit" => {
            let mut rest = match first {
                Some(Value::Object(options)) => options.clone(),
                _ => Map::new(),
            };
            rest.shift_remove("hostId");
            vec![Value::Object(rest)]
        }
        _ => args.to_vec(),
    })
}

fn base64_of(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// `Buffer.from(text, "base64")`: both alphabets, anything else skipped, no padding needed.
pub fn lenient_base64(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
    let (mut bits, mut have) = (0u32, 0u32);
    for c in text.chars() {
        let value = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' | '-' => 62,
            '/' | '_' => 63,
            '=' => break,
            _ => continue,
        };
        bits = (bits << 6) | value;
        have += 6;
        if have >= 8 {
            have -= 8;
            bytes.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    bytes
}

/// The link's answer in the window's shape.
#[derive(Clone, Debug, PartialEq)]
pub enum OwnerAnswer {
    /// An answer as JSON; `Null` is the JS `undefined` too when `nothing` is set.
    Value(Value),
    /// The window's answer is nothing.
    Nothing,
    /// A heard sample: `{ audio, format, source }`.
    Sample {
        /// The sound.
        audio: Vec<u8>,
        /// Its format.
        format: Value,
        /// Where it came from.
        source: Value,
    },
}

/// The link's answer in the window's shape. `again(name, args)` calls the other computer once more,
/// for the calls whose answer on this computer is the whole page (the phone page, voice settings).
pub async fn owner_answer(
    name: &str,
    answer: Value,
    again: impl Fn(&str, Vec<Value>) -> futures_util::future::BoxFuture<'static, Result<Value>>,
) -> Result<OwnerAnswer> {
    Ok(match name {
        // The link's devices calls answer the device list or nothing; the window's answer is the page.
        "startPhonePairing" | "configureGadget" | "gadgetWifi" | "restartGadget" => OwnerAnswer::Value(again("link.host.status", Vec::new()).await?),
        "renamePhoneLinkComputer" | "cancelPhonePairing" | "removePhone" | "renamePhone" | "setPhonePerson" => OwnerAnswer::Nothing,
        // The link's voice calls change and answer nothing; the window's answer is the settings, read again.
        "setVoice" | "setVoiceKey" => OwnerAnswer::Value(again("voiceSettings", Vec::new()).await?),
        "previewLocalVoiceModel" => OwnerAnswer::Sample {
            audio: lenient_base64(&match answer.at("audio") {
                Value::Null => String::new(),
                other => bk_base::js::string(other),
            }),
            format: if answer.at("format").is_null() { "wav".into() } else { answer.at("format").clone() },
            source: if answer.at("source").is_null() { "sample".into() } else { answer.at("source").clone() },
        },
        _ => OwnerAnswer::Value(answer),
    })
}
