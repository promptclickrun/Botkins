// Other computers' Botkins that this app is paired to, and using one of them from this window
// (desktop/link/CONTRACT.md, "desktop as a client").
//
// This app is then a client like a paired phone: it holds a credential of its own for each host,
// follows the host's state, and sends the window's calls there. Nothing of the host's is copied
// into this computer's own workspace, which keeps running untouched: its bots, chats and routines
// are there again the moment the person switches back to "This computer".
//
//   pair      a code from the host (Settings › Phone › Pair there), with the host's address, or
//             the pairing link the host shows. The host lists this app as a device of kind "desktop".
//   use       makes one host the one the window shows, or none (this computer). The choice is
//             kept, so the app opened again is on the same computer as when it was closed (resume).
//   forget    unpairs: the host is told, and the credential is deleted here.
//
// The credential (the link's `Pairing`, which holds this app's secret key) is kept wrapped by
// `protect`: the system keychain's key in the installed app, as for the vault. A trial run keeps
// it in its own data folder, readable by this user only, and never touches the keychain.
//
// What the window gets while a host is in use is that host's state, rebuilt from the parts the
// link sends (snapshotOf). A chat's messages are there for the chats the window is looking at;
// the rest are listed with their last line, as on a phone.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { MAX_MARK_CHATS_READ, REMOTE_METHODS } from "./link/methods.mjs";
import { AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP, isComputerUseSettingsCall, requiresAvatarCapability, requiresComputerUseModelCapability } from "./link/settings-sync.mjs";
import { safeName } from "./link/uploads.mjs";
import { hasAction } from "./link/team.mjs";
import { cleanBotVoice, effectiveTts } from "./link/voice.mjs";
import { snapshotOfState } from "./link/voice-call.mjs";
import { DIALOG_CALLS, LOCAL_ONLY, OWNER_ONLY, ownerAnswer, ownerArgs, ownerRoute, updateHost } from "./owner-calls.mjs";
import { nodePeerOptions } from "./remote/peer-node.mjs";
import { diffRemoteNotifications, parseScopedId } from "./unified-hosts.mjs";

// A computer that sends no capability list predates these: never send it Wallet details or shop grants.
const PRIVATE_WALLET_CAPABILITIES = new Set(["wallet-profile-v1", "shop-wallet-v1"]);

/** What this app can do as a client, by the name another build would look for. */
export const REMOTE_HOSTS = "remote-hosts-v1";
/** A host whose owner can rename it from any device (`link.host.rename`). */
const HOST_RENAME = "host-rename-v1";
/** A client follows at most this many chats in detail (the link's own limit). */
const WATCHED = 4;

const MISSING_CHAT_RE = /^unknown chat\b(?!\s+flag\b)|\bchat\b.*\b(?:no longer (?:exists|available)|not found|gone)\b/i;
const UNAVAILABLE_MEMBER_CHAT = "That chat belongs to the owner or another member.";

/** Per-chat `setChatFlags` fallback errors that mean the chat is gone or not visible to this member. */
export function isSkippedMarkReadError(message) {
  const text = String(message ?? "").trim();
  return text === UNAVAILABLE_MEMBER_CHAT || MISSING_CHAT_RE.test(text);
}

/** Calls about this window and this computer: they run here whichever host is shown. */
export const HERE = new Set([
  "installedFaces", "faceCatalog", "installFace", "ensureFaces", "removeFace", "purgeFaces",
  "renderGeneratedFace",
  "snapshot", "appInfo", "sendFeedback", "appUpdateStatus", "checkAppUpdate", "installAppUpdate", "setAppUpdateAuto", "setAppUpdatePreview", "goBackAppUpdate", "dismissAppUpdateCopy", "openAppRelease",
  // About's usage and diagnostics: this install's own switch, Object ID and Device ID, whichever computer is on view.
  "telemetryStatus", "setTelemetry",
  "viewing",
  "chooseFiles",
  // Pasted data and copied files are kept and read on this computer; a send uploads them to the one in use, as it does a chosen file.
  "savePastedFile",
  "clipboardFiles",
  "openLink",
  "copyText",
  "saveCardImage",
  "saveMessagePdf",
  "saveChatExport",
  "showEmojiPanel",
  "artifactMessagePage",
  "artifactMedia",
  "closeArtifactMedia",
  // An HTML file's preview is drawn in this window, from the file's text the window already read.
  "openFilePage",
  "closeFilePage",
  "artifactCopy",
  // Copies the file here from whichever computer holds it, then opens this computer's share menu.
  "artifactShare",
  // The editor already holds the authorized bytes. Save and share on the viewing device.
  "exportPdf",
  "openSignIn",
  // System dictation types into this window, on this computer, whichever computer the chat is on.
  "startDictation",
  // Quick Chat launcher and global hold-to-dictate belong to this computer's desktop shell.
  "quickChatStatus",
  "quickChatHide",
  "quickChatOpenInBotkins",
  // This computer's own system permissions (desktop/computer-access.mjs).
  "computerAccess",
  "requestComputerAccess",
  "holdDictateStatus",
  "holdDictateRequestPermission",
  "holdDictateOpenPermissionSettings",
  "holdDictateComplete",
  "holdDictatePhase",
  "holdDictatePause",
  "holdDictateKeys",
  "remoteHosts",
  "cancelPausedUpload",
  "remoteScreen",
  "pairRemoteHost",
  "takeTeamJoin",
  "takeOpenSpace",
  "takeOpenRecipe",
  "previewStudioFile",
  "findTeamInvite",
  "startTeamJoin",
  "checkTeamJoin",
  "teamJoins",
  "cancelTeamJoin",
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
  // Account profile calls belong to this installation, even while another host is selected.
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
]);
/**
 * Why a call isn't sent to another computer, as a next step rather than a dead end: a member's window
 * is told it is the owner's, a call of this window's own says where it works, and anything else says to update.
 */
function blockedSentence(name, host) {
  if (host.member) return OWNER_ONLY;
  if (Object.hasOwn(DIALOG_CALLS, name) || Object.hasOwn(LOCAL_ONLY, name)) return "Choose This computer to do that here, or do it on " + host.name + ".";
  return updateHost(host.name);
}
/** The other computer's phone access as Settings › Phones reads it: no system permissions of this computer's are shown for it. */
function phoneView(value) {
  if (!value || typeof value !== "object" || !value.screen) return value;
  return { ...value, addresses: Array.isArray(value.addresses) ? value.addresses : [], screen: { ...value.screen, viewers: value.screen.viewers ?? [], permissions: { system: false } } };
}
/** Window calls that are the link's own on another computer, by the name the link knows them. */
const LINK_NAMES = {
  inviteToChat: "link.team.inviteToChat",
  removeFromChat: "link.team.removeFromChat",
  voiceOptions: "link.voice.options",
  stepDetail: "link.step",
  // Saved credentials and password managers on the paired host: the same owner-only link calls the
  // phone uses (link/server.mjs, link/team.mjs), so the owner's desktop manages them from here too.
  saveSavedCredential: "link.credentials.save",
  removeSavedCredential: "link.credentials.remove",
  checkSavedCredential: "link.credentials.check",
  passwordManagers: "link.credentials.managers",
  unlockPasswordManager: "link.credentials.unlock",
  lockPasswordManager: "link.credentials.lock",
  passwordManagerVaults: "link.credentials.vaults",
  passwordManagerItems: "link.credentials.items",
  passwordManagerItem: "link.credentials.item",
  linkPasswordManagerField: "link.credentials.link",
  copyPasswordManagerField: "link.credentials.copy",
  credentialGrants: "link.credentials.grants",
  setCredentialGrant: "link.credentials.setGrant",
  revokeCredentialGrant: "link.credentials.revokeGrant",
  credentialAudit: "link.credentials.audit",
  recipientGrants: "link.recipients.grants",
  setRecipientGrant: "link.recipients.setGrant",
  revokeRecipientGrant: "link.recipients.revokeGrant",
  recipientAudit: "link.recipients.audit",
  otpHandles: "link.otp.list",
  revokeOtpHandle: "link.otp.revoke",
  protonPassInstallPlan: "link.credentials.protonPassInstallPlan",
  protonPassInstall: "link.credentials.protonPassInstall",
  protonPassSignInStart: "link.credentials.protonPassSignInStart",
  protonPassSignInRead: "link.credentials.protonPassSignInRead",
  protonPassSignInInput: "link.credentials.protonPassSignInInput",
  protonPassSignInCancel: "link.credentials.protonPassSignInCancel",
  protonPassDisconnect: "link.credentials.protonPassDisconnect",
};
/** The desktop calls above, for a test that checks each maps to a call the host's link answers. */
export const REMOTE_LINK_NAMES = LINK_NAMES;
/** Settings that belong only to this local computer, never synced to or from another host. */
const OWN_SETTINGS = ["aiSharing", "background", "onboarded", "quickChat", "holdDictate"];
/** Settings synced across devices: written to both the active host and local workspace when connected remotely. */
export const SYNCED_SETTINGS = ["appearance", "sidebar", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters", "usageViews"];

/**
 * A settings change made while another computer is in use, in two: what applies to this computer
 * (`own`) and what is sent to the remote host (`theirs`). Synced settings (`SYNCED_SETTINGS`) go
 * to both so local and remote stay aligned across desktop and mobile. Either may be null.
 */
export function splitPreferences(patch) {
  const own = {};
  const theirs = {};
  for (const [key, value] of Object.entries(patch && typeof patch === "object" ? patch : {})) {
    if (OWN_SETTINGS.includes(key)) {
      own[key] = value;
    } else if (SYNCED_SETTINGS.includes(key)) {
      own[key] = value;
      theirs[key] = value;
    } else {
      theirs[key] = value;
    }
  }
  return { own: Object.keys(own).length ? own : null, theirs: Object.keys(theirs).length ? theirs : null };
}

/** The window and the Undo guard must agree when an older host omits a synced field. */
export function windowPreferences(parts, own) {
  const local = own ?? {};
  const settings = { ...parts?.settings };
  for (const key of OWN_SETTINGS) if (local[key] !== undefined) settings[key] = local[key];
  // The person's own choice in this window: another computer's never stands in for a missing one.
  if (local.aiSharing === undefined) delete settings.aiSharing;
  for (const key of SYNCED_SETTINGS) {
    if (local[key] === undefined) continue;
    if (settings[key] === undefined) settings[key] = local[key];
    else if (key === "appearance" || key === "chatDisplay") settings[key] = { ...local[key], ...settings[key] };
  }
  return settings;
}

/** The local copy of a display-only patch is already saved, including on older or read-only hosts. */
export async function syncRemotePreferences(bound, patch) {
  if (!patch) return;
  try {
    return await bound.call("setPreferences", [patch]);
  } catch (error) {
    if (Object.keys(patch).some((key) => !SYNCED_SETTINGS.includes(key))) throw error;
    console.warn("Display preferences were saved here but could not sync to the other computer.");
  }
}

/**
 * Live text by chat. A computer can say only whether there is some (`quietLive`, link/parts.mjs), and the
 * window reads text: a running reply is there without its words, and no thinking is left out.
 */
const liveText = (map, keepEmpty) => Object.fromEntries(Object.entries(map ?? {}).flatMap(([id, value]) =>
  typeof value === "string" ? [[id, value]] : keepEmpty || value === true ? [[id, ""]] : []));

const text = (value, most = 60) => (typeof value === "string" && value.trim() ? value.trim().slice(0, most) : "");

/**
 * The host's state as the window reads it, from the link's parts: `parts` by name, with
 * "chat:<id>" (a page of a chat's messages and their runs) and "run:<id>" (a chat's running turn)
 * for the chats being followed. `own` is this computer's own settings: how the window looks stays
 * the person's choice here.
 */
export function snapshotOf(parts, own = {}) {
  const live = parts.live ?? {};
  const detailed = new Map();
  const chats = (Array.isArray(parts.chats) ? parts.chats : []).map((summary) => {
    const detail = parts["chat:" + summary.id];
    for (const run of detail?.runs ?? []) detailed.set(run.id, run);
    const running = parts["run:" + summary.id];
    if (running?.id) detailed.set(running.id, running);
    const contextPart = parts["context:" + summary.id];
    return {
      ...summary,
      ...(contextPart && { context: contextPart }),
      messages: detail?.messages ?? [],
      // Where the loaded page starts and how many messages the chat has in all.
      ...(detail ? { loaded: { from: detail.from ?? 0, total: detail.total ?? detail.messages?.length ?? 0 } } : { loaded: null }),
      ...(detail?.pane && { pane: detail.pane }),
      ...(detail?.todos && { todos: detail.todos }),
    };
  });
  const listed = Array.isArray(parts.runs) ? parts.runs : [];
  const seen = new Set(listed.map((run) => run.id));
  const runs = [...listed.map((run) => detailed.get(run.id) ?? run), ...[...detailed.values()].filter((run) => !seen.has(run.id))];
  return {
    settings: windowPreferences(parts, own),
    ...(parts.team && { team: parts.team }),
    ...(parts.phones && typeof parts.phones === "object" && {
      remotePhones: Object.entries(parts.phones)
        .filter(([, phone]) => phone?.kind !== "gadget" && phone?.kind !== "browser")
        .map(([id, phone]) => ({
          id,
          name: phone.name,
          kind: phone.kind,
          platform: phone.platform,
          canNotify: phone.push?.routines === true,
        })),
    }),
    bots: parts.bots ?? [],
    sections: parts.sections ?? [],
    // The paired person's own sections on the Chats page ("chat-sections-v1"); each chat says its own.
    ...(Array.isArray(parts.chatSections) && { chatSections: parts.chatSections }),
    chats,
    runs,
    streams: liveText(live.streams, true),
    intents: live.intents ?? {},
    thinking: liveText(live.thinking, false),
    speakers: live.speakers ?? {},
    typing: live.typing ?? {},
    compactions: live.compactions ?? {},
    queued: live.queued ?? {},
    requests: live.requests ?? [],
    // Subagents and teammate workers ("child-work-v1"). A host without the list sends none.
    ...(Array.isArray(parts.childWork) && { childWork: parts.childWork }),
    panels: parts.panels ?? [],
    board: parts.board ?? [],
    ...(parts.improvement && parts.meta?.you?.kind === "owner" && parts.meta.capabilities?.includes("continuous-improvement-v1") && { improvement: parts.improvement }),
    // The spaces the paired person can open, in their order ("spaces-v1"). A host without Spaces
    // sends none, and the window then shows the Today page from `panels` and `board`.
    ...(Array.isArray(parts.spaces) && { spaces: parts.spaces }),
    // Admin mode as the other computer keeps it for this device, when this device is its owner's.
    ...(parts.meta?.you?.kind === "owner" && typeof parts.meta.you.admin === "boolean" && { adminMode: parts.meta.you.admin }),
    tasks: parts.tasks ?? [],
    workflows: parts.workflows ?? [],
    workflowRuns: parts.workflowRuns ?? [],
    channels: parts.channels ?? [],
    // The Proactive agent: the computer's switch and each bot's agent (a member is sent only their own).
    ...(parts.proactive && { proactive: parts.proactive }),
    projects: parts.projects ?? [],
    mcpServers: parts.mcp ?? [],
    plugins: parts.plugins ?? [],
    skills: parts.skills ?? { folders: [], plugins: [], disabled: [] },
    templates: parts.templates ?? [],
    wiki: { revision: parts.revs?.wiki ?? 0 },
    artifacts: { revision: parts.revs?.artifacts ?? 0 },
    // Standalone hooks ("hooks-v1"): the owner's only, so a member's view has none.
    ...(Number.isFinite(parts.revs?.hooks) && { hooks: { revision: parts.revs.hooks } }),
    providers: { revision: parts.revs?.providers ?? 0 },
    ...(Number.isFinite(parts.revs?.feedBrief) && { feedBriefRevision: parts.revs.feedBrief }),
    // Things of the host's own computer that a client has no part in.
    frames: [],
    apps: [],
    macTools: { available: false },
  };
}

export class RemoteHosts {
  /**
   * @param options.file     Where the paired hosts are kept.
   * @param options.protect  { wrap(text) → string, unwrap(string) → text | null } for the credentials, or null to
   *                         keep them as they are (a trial run's own folder).
   * @param options.lib      The link's client library (desktop/remote/link-client.mjs), or a stand-in.
   * @param options.fetch    The fetch the link uses. Tests pass one that reaches a host in the same process.
   * @param options.device   { name, platform } as the host will list this app.
   * @param options.changed  Called when what the window shows changed: a host's state, or which host is in use.
   */
  constructor({ file = null, protect = null, persistProfileKeys = true, lib, fetch = globalThis.fetch, WebSocket = globalThis.WebSocket, peer, device, changed = () => {}, onEvent = () => {}, log = () => {}, localDevice = () => ({ stt: false }) }) {
    Object.assign(this, { file, protect, lib, fetch, WebSocket, device, onEvent, log, localDevice });
    this.peerConfig = peer === false ? false : nodePeerOptions(peer ?? {});
    // Who else hears that the state changed (remote-live.mjs waits for a bot's reply this way).
    this.listeners = new Set();
    // Goes up whenever what the window shows changes to another computer, another connection to it, or the unified view
    // ("selection"): an action a person began in one view is refused in another (remote-window.mjs).
    this.selection = 0;
    this.changed = () => {
      changed();
      for (const fn of this.listeners) {
        try {
          fn();
        } catch {}
      }
    };
    this.persistProfileKeys = persistProfileKeys && typeof protect?.wrap === "function" && typeof protect?.unwrap === "function";
    this.hosts = [];
    this.current = null;
    this.client = null;
    this.activeTransport = null;
    this.parts = {};
    this.state = "idle";
    this.route = null;
    this.transportKind = null;
    this.watching = [];
    this.unified = false;
    this.excluded = new Set();
    this.pool = new Map();
    this.pausedUploads = new Map();
    this.joins = new Map();
    // What of the file this start can't open: { id, at, entry, shown }, and the joins. A keychain that is locked for a moment,
    // or a trial run, must not cost a pairing, so each is written back as it is until it opens or the person unpairs it.
    this.resting = [];
    this.restingJoins = [];
    this.restingCurrent = null;
    // The host that was in use when the app was last closed (resume() goes back to it).
    this.remembered = null;
    this.rememberedUnified = false;
    if (!file) return;
    let saved;
    try {
      saved = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      // No host paired yet. Any other file that can't be read is kept beside the one that comes next.
      if (error.code !== "ENOENT") this.setAside(error);
      return;
    }
    try {
      for (const [at, entry] of (Array.isArray(saved?.hosts) ? saved.hosts : []).entries()) {
        const host = this.hostOf(entry);
        if (host) {
          this.take(host);
          continue;
        }
        const shown = !!entry?.pairing?.wrapped;
        // Profile connections are account-bound credentials.  A development or headless host
        // without a usable vault may still use one for this process, but must never resurrect a
        // profile private key from the plaintext compatibility file.
        if (entry?.profileBound === true && !shown) continue;
        this.resting.push({ id: "locked-" + createHash("sha256").update(JSON.stringify(entry)).digest("hex").slice(0, 16), at, entry, shown });
      }
      for (const entry of Array.isArray(saved?.joins) ? saved.joins : []) {
        const attempt = this.open(entry.attempt);
        if (attempt?.keys?.secretKey && attempt?.target?.code) {
          const id = text(entry.id) || attempt.keys.publicKey || attempt.target.code;
          this.joins.set(id, {
            id,
            attempt,
            team: text(entry.team) || text(attempt.target?.name) || "the team",
            createdAt: Number(entry.createdAt) || Date.now(),
            status: "pending",
            ...(text(entry.requestId) && { requestId: text(entry.requestId) }),
          });
        } else this.restingJoins.push(entry);
      }
      if (Array.isArray(saved?.excludedHosts)) {
        for (const id of saved.excludedHosts) if (typeof id === "string" && id) this.excluded.add(id);
      }
      if (saved?.unified === true) this.rememberedUnified = true;
      if (typeof saved?.current === "string") {
        if (this.hosts.some((host) => host.id === saved.current)) this.remembered = saved.current;
        else if (this.resting.length) this.restingCurrent = saved.current;
      }
    } catch (error) {
      this.setAside(error);
    }
    if (this.resting.length || this.restingJoins.length) this.log(this.resting.length + " paired computers and " + this.restingJoins.length + " joins can't be opened on this start; they are kept as they are");
    this.tryAgainLater();
  }
  /** A file that is there and can't be read isn't written over. */
  setAside(error) {
    const aside = this.file + ".unreadable-" + Date.now();
    try {
      renameSync(this.file, aside);
      this.log("The paired computers couldn't be read (" + error.message + "). The file is kept as " + aside);
    } catch {
      this.log("The paired computers couldn't be read (" + error.message + ")");
    }
  }
  /** The computer an entry of the file stands for, when its credential opens. */
  hostOf(entry) {
    if (entry?.profileBound === true && !this.persistProfileKeys) return null;
    const pairing = this.open(entry?.pairing);
    if (!pairing?.serverId || !pairing.secretKey) return null;
    return { id: pairing.serverId, name: text(entry.name) || text(pairing.name) || "Computer", team: text(entry.team), member: pairing.member === true, profileBound: entry.profileBound === true, addedAt: Number(entry.addedAt) || Date.now(), pairing };
  }
  /**
   * Puts a computer whose credential opened in the list. One that is there already was paired again while its
   * credential was locked: the later pairing counts. Says how it went: "new", "later", or "earlier" for one that is let go.
   */
  take(host, at = this.hosts.length) {
    const there = this.hosts.findIndex((held) => held.id === host.id);
    if (there < 0) this.hosts.splice(Math.min(at, this.hosts.length), 0, host);
    else if (host.addedAt > this.hosts[there].addedAt) this.hosts[there] = host;
    else return "earlier";
    return there < 0 ? "new" : "later";
  }
  /** Tries the credentials that didn't open once more. Gives what did, by the id each had until then. */
  openResting() {
    const ids = new Map();
    const later = new Set();
    let twice = false;
    for (const rest of this.resting.filter((rest) => rest.shown)) {
      const host = this.hostOf(rest.entry);
      if (!host) continue;
      this.resting = this.resting.filter((held) => held !== rest);
      const took = this.take(host, rest.at);
      if (took !== "new") twice = true;
      if (took === "later") later.add(host.id);
      ids.set(rest.id, host.id);
    }
    // The entry that was let go leaves the file too, or the next start finds both.
    if (twice) {
      try {
        this.save();
      } catch (error) {
        this.log("The paired computers couldn't be saved (" + error.message + ")");
      }
    }
    for (const id of later) if (this.retire(id)) this.use(id);
    if (ids.size) {
      if (this.unified) this.syncPool();
      this.changed();
    }
    return new Map([...ids].map(([rest, id]) => [rest, this.hosts.find((host) => host.id === id)]));
  }
  /** Tries again, less and less often, as long as something is locked and the app runs. */
  tryAgainLater(tries = 0) {
    if (!this.protect || !this.resting.some((rest) => rest.shown)) return;
    const seconds = [15, 30, 60, 120, 300][tries] ?? 600;
    setTimeout(() => {
      this.openResting();
      this.tryAgainLater(tries + 1);
    }, seconds * 1000).unref?.();
  }
  seal(pairing) {
    const json = JSON.stringify(pairing);
    return this.protect ? { wrapped: this.protect.wrap(json) } : { plain: json };
  }
  open(kept) {
    try {
      if (kept?.wrapped && this.protect) return JSON.parse(this.protect.unwrap(kept.wrapped));
      if (kept?.plain && !this.protect) return JSON.parse(kept.plain);
    } catch {
      // A credential that can't be read is the same as none.
    }
    return null;
  }
  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    // `current` is the host in use (its id, which is no secret), or null for this computer.
    const current = this.hosts.some((host) => host.id === this.current) ? this.current : this.restingCurrent;
    const excludedHosts = [...this.excluded].filter((id) => this.resting.length || this.hosts.some((host) => host.id === id));
    // Keep profile-obtained private keys in memory when there is no protected store.  Legacy
    // manual pairings retain their existing trial-file behavior for local development.
    const hosts = this.hosts.filter((host) => host.profileBound !== true || this.persistProfileKeys).map((host) => ({
      name: host.name,
      addedAt: host.addedAt,
      ...(host.team && { team: host.team }),
      ...(host.profileBound === true && { profileBound: true }),
      pairing: this.seal(host.pairing),
    }));
    for (const { at, entry } of this.resting) hosts.splice(Math.min(at, hosts.length), 0, entry);
    // The new file takes the old one's place whole: what cuts the write off leaves the old one.
    const half = this.file + ".new";
    writeFileSync(half, JSON.stringify({
      current,
      unified: this.unified === true,
      ...(excludedHosts.length > 0 && { excludedHosts }),
      hosts,
      joins: [...[...this.joins.values()].map((entry) => ({
        id: entry.id,
        team: entry.team,
        createdAt: entry.createdAt,
        ...(entry.requestId && { requestId: entry.requestId }),
        attempt: this.seal(entry.attempt),
      })), ...this.restingJoins],
    }, null, 2), { mode: 0o600 });
    renameSync(half, this.file);
  }
  /**
   * Goes back to the host that was in use when the app was last closed, if it is still paired.
   * Called once when the app starts. Returns what is in use, or null for this computer.
   */
  resume() {
    const wantUnified = this.rememberedUnified;
    const id = this.remembered;
    this.remembered = null;
    this.rememberedUnified = false;
    if (wantUnified) {
      this.setUnified(true);
      return null;
    }
    return id && !this.current && this.hosts.some((host) => host.id === id) ? this.use(id) : this.inUse();
  }
  /** Whether the person has opted to operate all bots in one unified view. */
  unifiedEnabled() {
    return this.unified === true;
  }
  /** Paired hosts currently included in the unified view. */
  includedHosts() {
    return this.hosts.filter((host) => !this.excluded.has(host.id));
  }
  /** True when unified multi-host mode is active with at least one included remote host. */
  isUnified() {
    return this.unified === true && this.includedHosts().length > 0;
  }
  /** Turns unified multi-host view on or off and reconciles live connections. */
  setUnified(enabled) {
    const next = enabled === true;
    if (next === this.unified) {
      if (next) this.syncPool();
      return this.unified;
    }
    this.unified = next;
    this.selection++;
    if (next) {
      this.stop();
      this.current = null;
      this.syncPool();
    } else {
      this.stopPool();
    }
    this.save();
    this.changed();
    return this.unified;
  }
  /** Includes or excludes one paired host from the unified view. */
  setHostIncluded(id, included) {
    const host = this.find(id);
    if (included) this.excluded.delete(host.id);
    else this.excluded.add(host.id);
    if (this.unified) this.syncPool();
    this.save();
    this.changed();
    return !this.excluded.has(host.id);
  }
  /** Opens/closes pooled LinkClient connections to match all included hosts when unified mode is on. */
  syncPool() {
    if (!this.unified) {
      this.stopPool();
      return;
    }
    const wanted = new Set(this.includedHosts().map((h) => h.id));
    for (const [id, slot] of this.pool) {
      if (!wanted.has(id)) {
        slot.client.stop();
        slot.relayTransport?.rest?.({ force: true });
        this.pool.delete(id);
      }
    }
    for (const host of this.includedHosts()) {
      const existing = this.pool.get(host.id);
      if (existing) {
        if (existing.state !== "online" && existing.state !== "connecting") existing.client.wake("network");
        continue;
      }
      const transport = this.transport();
      const slot = { host, client: null, relayTransport: transport, parts: {}, state: "connecting", route: null, transport: null, watching: [], initialized: false };
      const client = new this.lib.LinkClient(host.pairing, {
        fetch: transport,
        hedgeOffsetMs: Math.min(250, this.pool.size * 40),
        peer: this.peerConfig,
        check: (entry) => transport.check?.(undefined, entry),
        onParts: (parts) => {
          if (this.pool.get(host.id)?.client !== client) return;
          const prev = slot.initialized ? { live: slot.parts.live, runs: slot.parts.runs } : null;
          for (const [name, value] of Object.entries(parts)) {
            if (value === null || value === undefined) delete slot.parts[name];
            else slot.parts[name] = value;
          }
          if (parts.meta) this.adoptName(host, slot.parts);
          if (!slot.initialized && (slot.parts.bots || slot.parts.chats || slot.parts.live)) {
            slot.initialized = true;
          } else if (slot.initialized) {
            const hostName = text(slot.parts.meta?.name) || host.name;
            for (const event of diffRemoteNotifications(prev, slot.parts, { hostId: host.id, hostName })) {
              try { this.onEvent?.(event); } catch { /* notification listener errors never break sync */ }
            }
          }
          this.changed();
        },
        onState: (state) => {
          if (this.pool.get(host.id)?.client !== client) return;
          slot.state = state;
          this.changed();
        },
        onHosts: (hosts) => {
          if (this.pool.get(host.id)?.client !== client || !Array.isArray(hosts)) return;
          host.pairing = { ...host.pairing, hosts };
          this.save();
        },
        onRoute: (route) => {
          if (this.pool.get(host.id)?.client !== client) return;
          slot.route = route;
          this.changed();
        },
        onTransport: (kind) => {
          if (this.pool.get(host.id)?.client !== client) return;
          slot.transport = kind;
          this.changed();
        },
      });
      slot.client = client;
      this.pool.set(host.id, slot);
      client.start();
    }
  }
  stopPool() {
    for (const slot of this.pool.values()) {
      slot.client.stop();
      slot.relayTransport?.rest?.({ force: true });
    }
    this.pool.clear();
  }
  stopAll() {
    this.stop();
    this.stopPool();
  }
  /** A stale retry from a removed computer must not interrupt its peers. */
  retryHost(id) {
    if (!id) return this.wake();
    if (this.unified) return this.pool.get(id)?.client.wake("retry");
    if (this.current === id) this.client?.wake("retry");
  }
  /** Per-host snapshots and metadata for unified composition. */
  unifiedEntries(own = {}) {
    const entries = [];
    for (const host of this.includedHosts()) {
      const slot = this.pool.get(host.id);
      if (!slot) continue;
      const name = text(slot.parts.meta?.name) || host.name;
      const team = text(slot.parts.team?.team?.name) || host.team;
      entries.push({
        host: {
          id: host.id,
          name,
          state: slot.state,
          route: slot.route,
          ...(slot.transport && { transport: slot.transport }),
          version: slot.parts.meta?.version ?? null,
          capabilities: slot.parts.meta?.capabilities ?? [],
          ...(host.member && { member: true }),
          ...(team && { team }),
        },
        snapshot: snapshotOf(slot.parts, own),
      });
    }
    return entries;
  }
  /** Live status rows for every remote host currently in the unified view. */
  unifiedHostsStatus() {
    return this.includedHosts().map((host) => {
      const slot = this.pool.get(host.id);
      const team = text(slot?.parts.team?.team?.name) || host.team;
      return {
        id: host.id,
        name: text(slot?.parts.meta?.name) || host.name,
        state: slot?.state ?? "idle",
        route: slot?.route ?? null,
        ...(slot?.transport && { transport: slot.transport }),
        version: slot?.parts.meta?.version ?? null,
        capabilities: slot?.parts.meta?.capabilities ?? [],
        bots: Array.isArray(slot?.parts.bots) ? slot.parts.bots.filter((b) => !b.hidden).length : 0,
        requests: Array.isArray(slot?.parts.live?.requests) ? slot.parts.live.requests.length : 0,
        // Its own model lists' revision: a window keeps each computer's models apart (src/providers.ts).
        providersRevision: slot?.parts.revs?.providers ?? 0,
        ...(!host.member && slot?.parts.settings?.learningRevision !== undefined && { learningRevision: slot.parts.settings.learningRevision }),
        ...(host.member && { member: true }),
        ...(team && { team }),
      };
    });
  }
  /** Partitions watched scoped chat IDs across all pooled remote hosts. */
  watchUnified(chatIds) {
    const byHost = new Map();
    for (const id of Array.isArray(chatIds) ? chatIds : []) {
      const parsed = parseScopedId(id);
      if (!parsed) continue;
      const list = byHost.get(parsed.hostId) ?? [];
      if (!list.includes(parsed.rawId) && list.length < WATCHED) list.push(parsed.rawId);
      byHost.set(parsed.hostId, list);
    }
    for (const [hostId, slot] of this.pool) {
      const next = byHost.get(hostId) ?? [];
      if (JSON.stringify(next) === JSON.stringify(slot.watching)) continue;
      slot.watching = next;
      slot.client.watch(next);
    }
  }
  /** Ensures one remote chat is in that host's watch list (up to WATCHED), without dropping other hosts' watches. */
  followChat(hostId, rawId) {
    if (!hostId || !rawId) return;
    if (this.isUnified()) {
      const slot = this.pool.get(hostId);
      if (!slot || slot.watching.includes(rawId)) return;
      const next = [rawId, ...slot.watching].slice(0, WATCHED);
      slot.watching = next;
      slot.client.watch(next);
      return;
    }
    if (this.current === hostId && this.client) {
      if (this.watching.includes(rawId)) return;
      const next = [rawId, ...this.watching].slice(0, WATCHED);
      this.watching = next;
      this.client.watch(next);
    }
  }
  /** Tells every online pooled host whether the window is focused and if its chat is on screen. */
  presenceUnified(front, viewingChat) {
    const parsed = parseScopedId(viewingChat);
    for (const [hostId, slot] of this.pool) {
      if (slot.state !== "online") continue;
      const chatId = parsed && parsed.hostId === hostId ? parsed.rawId : undefined;
      void slot.client.call("link.push.presence", front, chatId).catch(() => {});
    }
  }
  find(id) {
    const host = this.hosts.find((h) => h.id === id);
    if (host) return host;
    const rest = this.resting.find((held) => held.id === id);
    if (!rest) throw new Error("That computer is no longer paired.");
    // The person asks for it: it is tried now.
    const opened = this.openResting().get(id);
    if (!opened) throw new Error("The keychain can't open the pairing with " + (text(rest.entry.name) || "that computer") + " right now. Botkins keeps the pairing and tries again.");
    return opened;
  }
  /** The link's fetch: the plain one, and through the relay when the host lists it and a socket exists. */
  transport() {
    return this.WebSocket && this.lib.relayFetch ? this.lib.relayFetch(this.fetch, { WebSocket: this.WebSocket }) : this.fetch;
  }

  /** What Settings and the switcher show. Nothing of a credential is in it. */
  list() {
    const locked = this.resting.filter((rest) => rest.shown).map(({ id, entry }) => ({ id, name: text(entry.name) || "Computer", addedAt: Number(entry.addedAt) || 0, ...(text(entry.team) && { team: text(entry.team) }), current: false, included: false, state: "locked" }));
    return [...this.hosts.map((host) => {
      const slot = this.pool.get(host.id);
      const active = slot
        ? { parts: slot.parts, state: slot.state, route: slot.route, transport: slot.transport }
        : host.id === this.current
          ? { parts: this.parts, state: this.state, route: this.route, transport: this.transportKind }
          : null;
      const team = active ? text(active.parts.team?.team?.name) || host.team : host.team;
      const paused = [...this.pausedUploads.values()].find(upload => upload.host === host);
      return {
        id: host.id,
        ...(paused && { pausedUpload: paused.id }),
        name: host.name,
        addedAt: host.addedAt,
        ...(host.member && { member: true }),
        ...(team && { team }),
        current: !this.unified && host.id === this.current,
        included: !this.excluded.has(host.id),
        ...(active && { state: active.state, route: active.route, ...(active.transport && { transport: active.transport }), version: active.parts.meta?.version, capabilities: active.parts.meta?.capabilities ?? [] }),
      };
    }), ...locked];
  }
  cancelPausedUpload(id) {
    this.pausedUploads.get(id)?.controller.abort();
  }
  /** Public descriptor used by the profile directory; no client secret is returned. */
  profileDescriptor(id) {
    const host = this.find(id);
    return {
      serverId: host.id,
      serverKey: host.pairing.serverKey,
      name: host.name,
      hosts: Array.isArray(host.pairing.hosts) ? [...host.pairing.hosts] : [],
      ...(host.member && { member: true }),
    };
  }
  /** Binds an already paired host to the signed-in profile, even when it is not in use. */
  async bindProfile(id, ticket) {
    const host = this.find(id);
    const client = new this.lib.LinkClient(host.pairing, { fetch: this.transport(), onParts() {}, onState() {} });
    try {
      const descriptor = await client.call("link.profile.bind", ticket);
      host.profileBound = true;
      this.save();
      this.changed();
      return descriptor;
    } catch (error) {
      if (error?.code === "offline") throw new Error(host.name + " can't be reached right now.");
      throw new Error(String(error?.message ?? error));
    } finally {
      client.stop();
    }
  }
  /** Removes this installation's profile principal from an already paired host. */
  async unbindProfile(id, profileId) {
    const host = this.find(id);
    const client = new this.lib.LinkClient(host.pairing, { fetch: this.transport(), onParts() {}, onState() {} });
    try {
      await client.call("link.profile.unbind", profileId);
      host.profileBound = false;
      this.save();
      this.changed();
    } catch (error) {
      if (error?.code === "offline") throw new Error(host.name + " can't be reached right now.");
      throw new Error(String(error?.message ?? error));
    } finally {
      client.stop();
    }
  }
  /** Ends the connection to a computer whose pairing is replaced. Whether it was the one in use. */
  retire(id) {
    const inUse = this.current === id;
    if (inUse) {
      this.stop();
      this.current = null;
    }
    this.pool.get(id)?.client.stop();
    this.pool.delete(id);
    return inUse;
  }
  /** Stores a pairing returned by the profile directory's sealed connection flow. */
  adoptPairing(pairing, { name, member = false, team } = {}) {
    if (!pairing?.serverId || !pairing?.serverKey || !pairing?.secretKey) throw new Error("That profile computer returned an invalid pairing.");
    const earlier = this.hosts.find((host) => host.id === pairing.serverId);
    const host = {
      id: pairing.serverId,
      name: earlier?.name || text(name) || text(pairing.name) || "Computer",
      ...(text(team) && { team: text(team) }),
      ...(member === true && { member: true }),
      profileBound: true,
      addedAt: earlier?.addedAt || Date.now(),
      pairing,
    };
    const inUse = this.retire(host.id);
    this.hosts = [...this.hosts.filter((item) => item.id !== host.id), host];
    this.save();
    if (inUse) this.use(host.id);
    else if (this.unified) this.syncPool();
    this.changed();
    return { id: host.id, name: host.name, ...(host.member && { member: true }) };
  }
  /** Drops credentials obtained through the profile directory on account loss. Manual pairings remain. */
  dropProfileBound() {
    const resting = this.resting.filter((rest) => rest.entry.profileBound !== true);
    const unopened = this.resting.length - resting.length;
    this.resting = resting;
    if (!resting.length) this.restingCurrent = null;
    const removed = this.hosts.filter((host) => host.profileBound === true);
    if (!removed.length && !unopened) return 0;
    if (this.current && removed.some((host) => host.id === this.current)) {
      this.stop();
      this.current = null;
    }
    if (this.remembered && removed.some((host) => host.id === this.remembered)) this.remembered = null;
    this.hosts = this.hosts.filter((host) => host.profileBound !== true);
    if (this.unified) this.syncPool();
    this.save();
    this.changed();
    return removed.length + unopened;
  }
  /** The host in use as the window names it, or null for this computer. */
  inUse() {
    if (!this.current) return null;
    const host = this.find(this.current);
    return {
      id: host.id,
      name: text(this.parts.meta?.name) || host.name,
      state: this.state,
      route: this.route,
      ...(this.transportKind && { transport: this.transportKind }),
      version: this.parts.meta?.version ?? null,
      capabilities: this.parts.meta?.capabilities ?? [],
      ...(host.member && { member: true }),
      ...((text(this.parts.team?.team?.name) || host.team) && { team: text(this.parts.team?.team?.name) || host.team }),
    };
  }

  /** Finds a team invite card from a code or Botkins join link. */
  async findTeamInvite(value) {
    const input = String(value ?? "").trim();
    const target = this.lib.parseJoinUrl(input);
    const code = target?.code ?? this.lib.normalizeCode(input);
    let relayBase;
    if (target && /^https:/i.test(input)) {
      try {
        relayBase = new URL(input).origin;
      } catch {
        // The parser already refused malformed links.
      }
    }
    try {
      return await this.lib.findInvite(this.transport(), code, relayBase, target?.serverKey);
    } catch (error) {
      throw this.teamJoinError(error, "this team");
    }
  }
  teamJoins() {
    return [...this.joins.values()].map((entry) => ({
      id: entry.id,
      team: entry.team,
      status: entry.status,
      createdAt: entry.createdAt,
      ...(entry.requestId && { requestId: entry.requestId }),
    }));
  }
  async startTeamJoin(target, deviceName) {
    const name = text(target?.name) || "the team";
    let outcome;
    try {
      outcome = await this.lib.startJoin(this.transport(), target, {
        name: text(deviceName) || text(this.device?.name) || "Computer",
        platform: this.device?.platform ?? process.platform,
        kind: "desktop",
      });
    } catch (error) {
      throw this.teamJoinError(error, name);
    }
    const attempt = outcome.attempt;
    const id = text(attempt?.keys?.publicKey) || this.lib.normalizeCode(target?.code);
    if (outcome.result?.status === "pending") {
      this.joins.set(id, {
        id,
        attempt,
        team: text(outcome.result.team?.name) || name,
        createdAt: Date.now(),
        status: "pending",
        requestId: outcome.result.requestId,
      });
      this.save();
      this.changed();
      return { ...this.teamJoinView(id), status: "pending" };
    }
    if (outcome.result?.status === "approved") return this.finishTeamJoin(id, name, outcome.result);
    return this.finishTeamJoin(id, name, outcome.result);
  }
  teamJoinView(id) {
    const entry = this.joins.get(id);
    return entry
      ? { id: entry.id, team: entry.team, status: entry.status, createdAt: entry.createdAt, ...(entry.requestId && { requestId: entry.requestId }) }
      : { id, team: "the team", status: "pending" };
  }
  teamJoinError(error, name) {
    if (error?.code === "join_closed") return new Error("This invite has expired or was used.");
    if (error?.code === "offline" || error?.code === "not-found") {
      return new Error("Can't reach " + name + " right now. Try again when the owner's computer is on.");
    }
    return new Error(String(error?.message ?? error));
  }
  finishTeamJoin(id, name, result) {
    const entry = this.joins.get(id);
    const team = entry?.team || text(name) || "the team";
    if (result?.status === "approved" && result.pairing) {
      this.joins.delete(id);
      const pairing = { ...result.pairing, member: true };
      const earlier = this.hosts.find((host) => host.id === pairing.serverId);
      const host = {
        id: pairing.serverId,
        name: earlier?.name || text(pairing.name) || team,
        team,
        member: true,
        addedAt: earlier?.addedAt || Date.now(),
        pairing,
      };
      this.hosts = [...this.hosts.filter((item) => item.id !== pairing.serverId), host];
      this.save();
      this.changed();
      return { id: host.id, team, status: "approved" };
    }
    if (result?.status === "denied") {
      this.joins.delete(id);
      this.save();
      this.changed();
    }
    return { id, team, status: result?.status ?? "pending" };
  }
  async checkTeamJoin(id) {
    const entry = this.joins.get(id);
    if (!entry) throw new Error("That join request is no longer waiting.");
    try {
      const result = await this.lib.checkJoin(this.transport(), entry.attempt);
      if (result?.status === "pending") {
        if (result.requestId) entry.requestId = result.requestId;
        if (result.team?.name) entry.team = text(result.team.name) || entry.team;
        this.save();
        return this.teamJoinView(id);
      }
      return this.finishTeamJoin(id, entry.team, result);
    } catch (error) {
      if (error?.code === "join_closed") {
        this.joins.delete(id);
        this.save();
        this.changed();
        return { id, team: entry.team, status: "closed" };
      }
      if (error?.code === "offline" || error?.code === "not-found") {
        return { ...this.teamJoinView(id), status: "offline" };
      }
      throw this.teamJoinError(error, entry.team);
    }
  }
  cancelTeamJoin(id) {
    if (this.joins.delete(id)) {
      this.save();
      this.changed();
    }
  }

  /**
   * Pairs with a host: `link` is the pairing link its QR code holds, or `address` and `code` are
   * what the person typed. Pairing again with a host replaces this app's earlier entry for it.
   */
  async pair({ link, address, code, name } = {}) {
    let target = typeof link === "string" && link.trim() ? this.lib.parsePairingUrl(link.trim()) : null;
    if (!target) {
      if (typeof link === "string" && link.trim()) throw new Error("That isn't a Botkins pairing link.");
      const host = this.lib.normalizeHost(String(address ?? ""));
      if (!host) throw new Error("Enter the other computer's address, such as 192.168.1.20.");
      if (!text(code)) throw new Error("Enter the pairing code the other computer shows.");
      target = { hosts: [host], code: String(code) };
    }
    let pairing;
    const unreached = "The other computer couldn't be reached. Check the address, and that both are on the same network.";
    const said = { code: "That code isn't right. Check it on the other computer.", closed: "That code is no longer open. Start pairing again on the other computer.", protocol: "The two apps are different versions. Update Botkins on both computers.", offline: unreached, "not-found": unreached };
    const pairTransport = this.transport();
    try {
      for (let attempt = 1; !pairing; attempt++) {
        try {
          pairing = await this.lib.pair(pairTransport, target, { name: text(name) || text(this.device?.name) || "Computer", platform: this.device?.platform ?? process.platform, kind: "desktop" });
        } catch (error) {
          // A computer that is busy can be slow to answer the first time: asked again, twice at most.
          // Nothing reached it, so no try of the code was used.
          if ((error?.code === "offline" || error?.code === "not-found") && attempt < 3) continue;
          throw new Error(said[error?.code] ?? String(error?.message ?? error));
        }
      }
    } finally {
      pairTransport.rest?.({ force: true });
    }
    // Paired with this host before: the name the person gave it here is kept.
    const earlier = this.hosts.find((host) => host.id === pairing.serverId);
    const entry = { id: pairing.serverId, name: earlier?.name || text(pairing.name) || text(target.name) || "Computer", addedAt: Date.now(), pairing };
    // Pairing again with the host in use: the window goes on with the new credential.
    const inUse = this.retire(entry.id);
    // The host is told to drop this app's earlier entry, so it lists this app once.
    if (earlier && earlier.pairing.deviceId !== pairing.deviceId) await this.once(pairing, "link.devices.remove", earlier.pairing.deviceId);
    this.hosts = [...this.hosts.filter((host) => host.id !== entry.id), entry];
    this.save();
    if (inUse) this.use(entry.id);
    else if (this.unified) this.syncPool();
    this.changed();
    return { id: entry.id, name: entry.name };
  }
  /**
   * Renames a paired computer. An owner's computer that names "host-rename-v1" takes the name itself,
   * so every device and the profile directory show it; a team or an older computer keeps it here only.
   */
  async rename(id, name) {
    const host = this.find(id);
    const clean = text(name);
    if (!clean) throw new Error("Give the computer a name.");
    if (clean.length > 60) throw new Error("Give the computer a name of up to 60 characters.");
    let synced = false;
    if (!host.member) {
      const slot = this.pool.get(id);
      const live = slot ? { client: slot.client, parts: slot.parts } : this.current === id && this.client ? { client: this.client, parts: this.parts } : null;
      const capabilities = live?.parts.meta?.capabilities;
      if (!Array.isArray(capabilities) || capabilities.includes(HOST_RENAME)) {
        const client = live?.client ?? new this.lib.LinkClient(host.pairing, { fetch: this.transport(), onParts() {}, onState() {} });
        try {
          const answer = await client.call("link.host.rename", clean);
          host.name = text(answer?.name) || clean;
          synced = true;
        } catch (error) {
          if (error?.code === "offline") throw new Error(host.name + " can't be reached right now. Try again when it is online.");
          if (!/support that yet|can't be done from a phone/i.test(String(error?.message ?? error))) throw new Error(String(error?.message ?? error));
        } finally {
          if (!live) client.stop();
        }
      }
    }
    if (!synced) host.name = clean;
    this.save();
    this.changed();
    return { name: host.name, synced };
  }
  /** The owner's computer announced a new name (`meta.name`): remembered, so lists show it while it is offline too. */
  adoptName(host, parts) {
    const announced = text(parts.meta?.name);
    if (host.member || !announced || announced === host.name || !(parts.meta?.capabilities ?? []).includes(HOST_RENAME)) return;
    host.name = announced;
    this.save();
  }
  /** Unpairs. The host is told when it can be reached; either way the credential is gone from here. */
  async forget(id) {
    if (this.resting.some((rest) => rest.id === id)) {
      this.resting = this.resting.filter((rest) => rest.id !== id);
      this.save();
      this.changed();
      return;
    }
    const host = this.find(id);
    const pooled = this.pool.get(id);
    if (this.current === id) {
      await this.client?.call("link.unpair").catch(() => {});
      this.stop();
      this.current = null;
    } else if (pooled) {
      await pooled.client.call("link.unpair").catch(() => {});
      pooled.client.stop();
      this.pool.delete(id);
    } else await this.once(host.pairing, "link.unpair");
    this.excluded.delete(id);
    this.hosts = this.hosts.filter((h) => h !== host);
    this.save();
    this.changed();
  }
  /** One call to a host that isn't in use, given a few seconds. A host that can't be reached is left be. */
  async once(pairing, method, ...args) {
    const client = new this.lib.LinkClient(pairing, { fetch: this.transport(), onParts() {}, onState() {} });
    let timer;
    try {
      await Promise.race([client.call(method, ...args).catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, 5000)))]);
    } finally {
      clearTimeout(timer);
      client.stop();
    }
  }
  stop() {
    const client = this.client;
    const transport = this.activeTransport;
    this.activeTransport = null;
    if (client) this.selection++;
    const stoppingScreen = this.stopScreen();
    if (stoppingScreen) void stoppingScreen.finally(() => { client?.stop(); transport?.rest?.({ force: true }); });
    else {
      client?.stop();
      transport?.rest?.({ force: true });
    }
    this.client = null;
    this.parts = {};
    this.state = "idle";
    this.route = null;
    this.transportKind = null;
    this.watching = [];
  }
  /** Shows a host in the window (its id), or this computer (null). */
  use(id) {
    // A computer that can't be used now changes nothing of what the window shows.
    if (id) this.find(id);
    this.restingCurrent = null;
    if (this.unified) {
      this.unified = false;
      this.stopPool();
    }
    if (id === null || id === undefined || id === "") {
      if (this.unified) this.selection++;
      this.stop();
      this.current = null;
      this.save();
      this.changed();
      return null;
    }
    const host = this.find(id);
    if (this.current === host.id && this.client) {
      // Choosing the computer in use again while it can't be reached is Try again: it is looked
      // for at once, at every address, also one where a different computer answered before.
      if (this.state !== "online") this.client.wake("network");
      return this.inUse();
    }
    this.stop();
    this.selection++;
    this.current = host.id;
    this.state = "connecting";
    this.save();
    let initialized = false;
    const transport = (this.activeTransport = this.transport());
    const client = (this.client = new this.lib.LinkClient(host.pairing, {
      fetch: transport,
      peer: this.peerConfig,
      check: (entry) => transport.check?.(undefined, entry),
      onParts: (parts) => {
        if (this.client !== client) return;
        const prev = initialized ? { live: this.parts.live, runs: this.parts.runs } : null;
        for (const [name, value] of Object.entries(parts)) value === null || value === undefined ? delete this.parts[name] : (this.parts[name] = value);
        if (parts.meta) this.adoptName(host, this.parts);
        if (!initialized && (this.parts.bots || this.parts.chats || this.parts.live)) {
          initialized = true;
        } else if (initialized) {
          const hostName = text(this.parts.meta?.name) || host.name;
          for (const event of diffRemoteNotifications(prev, this.parts, { hostId: host.id, hostName })) {
            try { this.onEvent?.(event); } catch { /* ignore */ }
          }
        }
        this.changed();
      },
      onState: (state) => {
        if (this.client !== client) return;
        this.state = state;
        this.changed();
      },
      onHosts: (hosts) => {
        // The host said where it can be reached now: remembered for the next start.
        if (this.client !== client || !Array.isArray(hosts)) return;
        host.pairing = { ...host.pairing, hosts };
        this.save();
      },
      onRoute: (route) => {
        if (this.client !== client) return;
        this.route = route;
        this.changed();
      },
      onTransport: (kind) => {
        if (this.client !== client) return;
        this.transportKind = kind;
        this.changed();
      },
    }));
    client.start();
    this.changed();
    return this.inUse();
  }
  /** The chats the window is looking at: the host sends their messages and their running turn. */
  watch(chatIds) {
    if (this.isUnified()) {
      this.watchUnified(chatIds);
      return;
    }
    const next = [...new Set((Array.isArray(chatIds) ? chatIds : []).filter((id) => typeof id === "string" && id))].slice(0, WATCHED);
    if (JSON.stringify(next) === JSON.stringify(this.watching)) return;
    this.watching = next;
    this.client?.watch(next);
  }
  /** Calls `fn` whenever the state of the computer in use changes; gives back a way to stop. */
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  wake() {
    if (this.unified) {
      for (const slot of this.pool.values()) slot.client.wake();
      return;
    }
    this.client?.wake();
  }
  /** End only this window's viewer. A later viewer on the same paired device waits for the old stop. */
  stopScreen() {
    const viewer = this.screenViewer;
    if (!viewer) return this.screenStops?.get(this.current);
    this.screenViewer = null;
    viewer.abort.abort();
    this.screenStops ??= new Map();
    const previous = this.screenStops.get(viewer.hostId);
    const stopping = Promise.resolve(previous).then(() => viewer.tabId
      ? viewer.client.callWithSignal("link.screen.tab", AbortSignal.timeout(5000), "stop", { id: viewer.tabId })
      : viewer.client.callWithSignal("link.screen.stop", AbortSignal.timeout(5000))).catch(() => {});
    this.screenStops.set(viewer.hostId, stopping);
    stopping.finally(() => { if (this.screenStops.get(viewer.hostId) === stopping) this.screenStops.delete(viewer.hostId); });
    return stopping;
  }

  async screenRequest(hostId, id, operation, ...args) {
    const slot = this.pool.get(hostId);
    const client = slot ? slot.client : hostId === this.current ? this.client : null;
    if (!client) throw new Error("That computer is no longer selected.");
    if (this.find(hostId).member) throw new Error("Only an owner device can view this computer.");
    if (typeof id !== "string" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error("Invalid screen viewer.");
    const tab = operation === "tab";
    if (tab && !(slot?.parts ?? this.parts)?.meta?.capabilities?.includes("screen-tab-v1")) throw new Error(updateHost(this.find(hostId).name));
    if (operation === "start" || (tab && args[0] === "show")) {
      const previous = this.stopScreen();
      const viewer = { hostId, id, client, tab, abort: new AbortController() };
      this.screenViewer = viewer;
      try {
        await Promise.all([previous, this.screenStops?.get(hostId)]);
        viewer.abort.signal.throwIfAborted();
        if (tab) {
          const result = await client.callWithSignal("link.screen.tab", viewer.abort.signal, "show", {});
          viewer.tabId = result.id;
          return result;
        }
        return await client.callWithSignal("link.screen.info", viewer.abort.signal);
      } catch (error) {
        if (this.screenViewer === viewer) this.stopScreen();
        throw error;
      }
    }
    const viewer = this.screenViewer;
    if (!viewer || id !== viewer.id || viewer.client !== client || viewer.tab !== tab) {
      if (operation === "stop") return;
      throw new Error("This screen viewer has closed.");
    }
    const call = (method, ...values) => client.callWithSignal(method, viewer.abort.signal, ...values);
    switch (operation) {
      case "tab":
        if (!viewer.tabId || args[1]?.id !== viewer.tabId) throw new Error("This browser viewer has closed.");
        if (args[0] === "stop") return this.stopScreen();
        return call("link.screen.tab", args[0], args[1]);
      case "stop": return this.stopScreen();
      case "frame": return call("link.screen.frame", args[0]);
      case "openVideo": return call("link.screen.video.open", id, args[0]);
      case "readVideo": return call("link.screen.video.read", id, args[0]);
      case "closeVideo": return call("link.screen.video.close", id);
      case "input": return call("link.screen.input", args[0], args[1]);
      default: throw new Error("Unknown screen viewer action.");
    }
  }
  snapshot(own) {
    return snapshotOf(this.parts, own);
  }
  /**
   * One of the window's calls while a host is in use: sent to the host when a client may make it
   * (the link's own list), refused in words otherwise. "revoked" unpairs here too.
   */
  async call(name, args) {
    if (!this.client || !this.current) throw new Error("No other computer is in use.");
    return this.callHost(this.current, name, args);
  }
  /**
   * The computer in use now, held for work that waits on the person (a file dialog, a confirmation): `call`
   * sends to that computer and its session only, and refuses once the window has moved to another computer
   * or reconnected, so what the person chose for one computer never reaches another.
   */
  bind() {
    const hostId = this.current;
    const client = this.client;
    if (!client || !hostId) throw new Error("No other computer is in use.");
    const name = this.find(hostId).name;
    const still = () => this.current === hostId && this.client === client;
    // What that client was sent, and only while it is still the one in use: never another computer's parts.
    const parts = () => (still() ? this.parts : null);
    return {
      hostId,
      name,
      still,
      capabilities: [...(this.parts.meta?.capabilities ?? [])],
      // Who this window is there: a member, or (absent) the owner.
      ...(this.parts.meta?.you?.kind === "member" && { memberId: this.parts.meta.you.memberId }),
      call: (method, args) => {
        if (!still()) throw new Error("You switched computers, so nothing was sent to " + name + ". Try again.");
        return this.callHost(hostId, method, args);
      },
      /**
       * That computer's chat as this client follows it: its bot, whether it waits on the person, the runs still going,
       * and its loaded messages. Null when it isn't there, or once the window moved on.
       */
      chat: (chatId) => {
        const own = parts();
        if (!own) return null;
        const state = snapshotOf(own);
        const chat = state.chats.find((item) => item.id === chatId);
        if (!chat) return null;
        const running = state.runs.filter((run) => run.chatId === chatId && run.status === "Working").map((run) => run.id);
        const botId = chat.botId ?? chat.botIds?.[0] ?? null;
        const member = own.meta?.you?.kind === "member";
        const busy = state.settings?.chatDisplay?.busyDelivery;
        return {
          botId,
          botName: state.bots.find((bot) => bot.id === botId)?.name,
          asking: state.requests.some((request) => request.chatId === chatId),
          running,
          messages: chat.messages ?? [],
          // The chat as a voice call reads it (link/voice-call.mjs), and how this person's messages go while the bot works.
          work: snapshotOfState({ ...state, steerable: own.live?.steerable }, chat, { member, from: chat.loaded?.from ?? 0 }),
          delivery: busy === "interrupt" && member && !hasAction(own.team?.me?.role?.perms, "chats", "control") ? "queue" : busy,
        };
      },
      follow: (chatId) => {
        if (still() && !this.watching.includes(chatId)) this.watch([chatId, ...this.watching]);
      },
      onChange: (fn) => this.onChange(fn),
      liveProvider: (botId) => {
        const own = parts();
        if (!own) return null;
        return cleanBotVoice((own.bots ?? []).find((bot) => bot.id === botId)?.voice)?.live?.provider || own.voice?.live?.provider || null;
      },
    };
  }
  /** Binds a specific connected pooled remote host (used by unified-mode remote dialogs like usage exports). */
  bindHost(hostId) {
    if (!hostId) throw new Error("No other computer is in use.");
    const slot = this.pool.get(hostId);
    if (!slot || !slot.client || slot.state !== "online") {
      const name = this.hosts.find((h) => h.id === hostId)?.name ?? "That computer";
      throw new Error(name + " is not connected right now.");
    }
    const client = slot.client;
    const name = slot.host.name;
    const still = () => this.pool.get(hostId)?.client === client && this.pool.get(hostId)?.state === "online";
    return {
      hostId,
      name,
      still,
      capabilities: [...(slot.parts.meta?.capabilities ?? [])],
      call: (method, args) => {
        if (!still()) throw new Error(name + " disconnected, so nothing was saved. Try again.");
        return this.callHost(hostId, method, args);
      },
    };
  }
  /** Calls a method on a specific connected remote host (either in the unified pool or `this.current`). */
  async callHost(hostId, name, args = []) {
    const host = this.find(hostId);
    const slot = this.pool.get(hostId);
    const client = slot ? slot.client : this.current === hostId ? this.client : null;
    const parts = slot ? slot.parts : this.current === hostId ? this.parts : null;
    const state = slot ? slot.state : this.current === hostId ? this.state : "offline";
    if (!client || !parts) throw new Error(host.name + " is not connected right now.");
    if (name === "createTopicChannel" || name === "updateTopicChannel") {
      if (state !== "online") throw new Error(host.name + " is not connected right now.");
      if (!parts.meta?.capabilities?.includes("topic-channel-v1")) throw new Error(updateHost(host.name));
    }
    if (name === "improvementRead" || name === "improvementMutate") {
      if (host.member || parts.meta?.you?.kind !== "owner") throw new Error(OWNER_ONLY);
      if (!parts.meta.capabilities?.includes("continuous-improvement-v1")) throw new Error(updateHost(host.name));
      if (state !== "online" || !parts.improvement?.hostId || parts.improvement.hostId !== args[0]?.hostId) {
        throw new Error("Reconnect to the original computer to use Following up.");
      }
    }
    if (["saveSkill", "addSkillFolderAt", "skills.upload", "market.skillInstall", "market.packInstall", "saveMcpServer", "importMcpServers", "mcpCatalog.add", "mcpCatalog.addMail"].includes(name) &&
        args.some(arg => arg?.bots !== undefined) && !parts.meta?.capabilities?.includes("install-bots-v1")) throw new Error(updateHost(host.name));
    const stillActive = () => (slot ? this.pool.get(hostId)?.client === client : this.client === client && this.current === hostId);
    // The people in a chat: the other computer's link keeps them, and each chat it sends says who was invited.
    if (name === "chatPeople") {
      const chat = (parts.chats ?? []).find((item) => item.id === args[0]);
      return { createdBy: chat?.createdBy ?? "owner", invited: Array.isArray(chat?.invited) ? [...chat.invited] : [] };
    }
    if (name === "savedCredentials") {
      // The paired host already sends its owner the picker entries over the sealed link.
      // Only that host can resolve a selected reference when it receives the approval.
      if (host.member || state !== "online" || !Array.isArray(parts.credentials)) throw new Error("The paired host’s saved credentials are unavailable.");
      return { entries: parts.credentials };
    }
    // A bot's own voice ("bot-voice-v1"): the card reads the shared choices the host sends this person (never a key; an owner's
    // device and a role that manages bots get them), and lists voices and reads a sample through the host's providers.
    if (name === "voiceSettings") {
      const voice = parts.voice;
      if (!voice) throw new Error(host.name + " doesn't share its voice settings with this person.");
      // "This computer" for speech means the computer the person is at: this one's dictation and voice (`localDevice`).
      return { ...voice, ready: true, device: { stt: this.localDevice?.().stt === true, tts: true } };
    }
    if (name === "speak") {
      const [text, options = {}] = args;
      const shared = parts.voice;
      const own = cleanBotVoice((parts.bots ?? []).find((bot) => bot.id === options.botId)?.voice)?.tts;
      // "This computer" is the voice for the bot (or for everyone): the window reads it with its own.
      if (!shared || effectiveTts(shared.tts, own).provider === "device") return { device: true };
      const spoken = await this.callHost(hostId, "link.voice.speak", [{ text, ...options }]);
      return { parts: [{ audio: new Uint8Array(Buffer.from(spoken.audio, "base64")), format: spoken.format }] };
    }
    if (name === "previewLiveVoice") {
      const options = args[0] && typeof args[0] === "object" ? args[0] : {};
      const result = await this.callHost(hostId, "link.voice.previewLive", [options]);
      if (result?.kind === "audio") return { kind: "audio", audio: new Uint8Array(Buffer.from(result.audio, "base64")), format: result.format };
      return result;
    }
    // The owner's own device does what the other computer's own window does (owner-calls.mjs).
    const owned = ownerRoute(name);
    if (owned) {
      if (host.member && !owned.shared) throw new Error(OWNER_ONLY);
      if (state === "revoked") throw new Error(host.name + " no longer knows this computer. Pair again to use it.");
      const capabilities = parts.meta?.capabilities;
      if (Array.isArray(capabilities) ? !capabilities.includes(owned.capability) : PRIVATE_WALLET_CAPABILITIES.has(owned.capability)) {
        throw new Error(updateHost(host.name));
      }
      const voiceBefore = parts.voice;
      let answer;
      try {
        answer = await client.call(owned.name, ...ownerArgs(name, args));
      } catch (error) {
        if (error?.code === "offline") throw new Error(host.name + " can't be reached right now.");
        const message = String(error?.message ?? error);
        // An older computer that doesn't know the call says so in its own words: the way on is to update it.
        throw new Error(/doesn't support that yet|can't be done from a phone|unknown method/i.test(message) ? updateHost(host.name) : message);
      }
      return ownerAnswer(name, answer, async (next, nextArgs) => {
        // A voice change comes back as the computer's next voice part: wait a moment for it, then read it.
        if (next === "voiceSettings") {
          const current = () => (slot ? this.pool.get(hostId)?.parts : this.parts)?.voice;
          for (let waited = 0; current() === voiceBefore && waited < 3000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
          return this.callHost(hostId, "voiceSettings", []);
        }
        return this.callHost(hostId, next, nextArgs).then((value) => (next === "link.host.status" ? phoneView(value) : value));
      }).then((value) => (owned.name.startsWith("link.host.") ? phoneView(value) : value));
    }
    name = LINK_NAMES[name] ?? name;
    if (!name.startsWith("link.") && !REMOTE_METHODS.has(name)) throw new Error(blockedSentence(name, host));
    if (state === "revoked") throw new Error(host.name + " no longer knows this computer. Pair again to use it.");
    if (isComputerUseSettingsCall(name, args) || requiresAvatarCapability(name, args)) {
      if (host.member || parts.meta?.you?.kind === "member") throw new Error(OWNER_ONLY);
      if (state !== "online") throw new Error(host.name + " is not connected right now.");
      if (requiresAvatarCapability(name, args) && !parts.meta?.capabilities?.includes(AVATAR_MODEL_CAP)) throw new Error(updateHost(host.name));
      if (requiresComputerUseModelCapability(name, args) && !parts.meta?.capabilities?.includes(COMPUTER_USE_MODEL_CAP)) throw new Error(updateHost(host.name));
    }
    if (name === "models" && args.length > 0) {
      const raw = args[0];
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const { hostId: _ignored, ...rest } = raw;
        const hasOpts = Object.keys(rest).length > 0;
        const caps = parts.meta?.capabilities;
        if (hasOpts && Array.isArray(caps) && !caps.includes("models-refresh-v1")) {
          if (rest.refresh === true) throw new Error(updateHost(host.name));
          args = rest.computerUse === true ? [{ computerUse: true }] : [];
        } else {
          args = hasOpts ? [rest] : [];
        }
      } else {
        args = [];
      }
    }
    if (name === "providerCliSetup" && !parts.meta?.capabilities?.includes("provider-cli-setup-v1")) throw new Error(updateHost(host.name));
    if (name === "updateProviderCli") {
      const caps = parts.meta?.capabilities;
      if (Array.isArray(caps) && !caps.includes("provider-cli-update-v1")) {
        throw new Error(updateHost(host.name));
      }
    }
    if (name === "markChatsRead") {
      const ids = Array.isArray(args[0]) ? [...new Set(args[0].filter((id) => typeof id === "string" && id))] : [];
      if (ids.length === 0) return null;
      const formatError = (error) => (error?.code === "offline" ? host.name + " can't be reached right now." : String(error?.message ?? error));
      const unknownBatch = /unknown method|not supported|not allowed|unsupported|not a function|can't be done from a phone/i;
      let useFallback = !(parts.meta?.capabilities ?? []).includes("mark-chats-read-v1");
      if (!useFallback) {
        for (let i = 0; i < ids.length; i += MAX_MARK_CHATS_READ) {
          if (!stillActive()) return null;
          try {
            await client.call("markChatsRead", ids.slice(i, i + MAX_MARK_CHATS_READ));
          } catch (error) {
            if (!stillActive()) return null;
            const message = formatError(error);
            if (i === 0 && unknownBatch.test(message)) {
              useFallback = true;
              break;
            }
            throw new Error(message);
          }
        }
        if (!useFallback) return null;
      }
      const errors = [];
      for (const id of ids) {
        if (!stillActive()) return null;
        try {
          await client.call("setChatFlags", id, { unread: false });
        } catch (error) {
          if (!stillActive()) return null;
          const message = formatError(error);
          if (isSkippedMarkReadError(message)) continue;
          errors.push(message);
        }
      }
      if (errors.length === 1) throw new Error(errors[0]);
      if (errors.length > 1) {
        const uniqueErrors = [...new Set(errors)];
        throw new Error(`Couldn't mark ${errors.length} chats as read: ${uniqueErrors.slice(0, 3).join("; ")}`);
      }
      return null;
    }
    if (name === "send" && args[2] && typeof args[2] === "object" && Array.isArray(args[2].attachments) && args[2].attachments.length > 0) {
      if (!(parts.meta?.capabilities ?? []).includes("uploads-v1")) {
        throw new Error(host.name + " can't receive file attachments yet. Update Botkins there.");
      }
      const uploaded = [];
      for (const item of args[2].attachments) {
        uploaded.push(await this.uploadAttachment(host, client, item));
      }
      args = [args[0], args[1], { ...args[2], attachments: uploaded }];
    }
    if (name === "saveTask" && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && Array.isArray(args[0].attachments) && args[0].attachments.length > 0) {
      const existing = args[0].id ? (parts.tasks ?? []).find((t) => t.id === args[0].id) : null;
      const existingPaths = new Set((existing?.attachments ?? []).map((a) => a.path));
      const needsUpload = args[0].attachments.some((item) => {
        const p = typeof item === "string" ? item : item?.path;
        return typeof p === "string" && !existingPaths.has(p);
      });
      if (needsUpload && !(parts.meta?.capabilities ?? []).includes("uploads-v1")) {
        throw new Error(host.name + " can't receive file attachments yet. Update Botkins there.");
      }
      const resolved = [];
      for (const item of args[0].attachments) {
        const p = typeof item === "string" ? item : item?.path;
        if (typeof p === "string" && existingPaths.has(p)) {
          resolved.push(existing.attachments.find((a) => a.path === p));
        } else {
          resolved.push(await this.uploadAttachment(host, client, item));
        }
      }
      args = [{ ...args[0], attachments: resolved }];
    }
    try {
      return await client.call(name, ...args);
    } catch (error) {
      if (error?.code === "offline") throw new Error(host.name + " can't be reached right now.");
      throw new Error(String(error?.message ?? error));
    }
  }
  /** Uploads a local file from this computer to a paired remote host via chunked `link.upload`. */
  async uploadAttachment(host, client, item) {
    const filePath = typeof item === "string" ? item : item?.path;
    if (typeof filePath !== "string" || !filePath || !isAbsolute(filePath)) {
      throw new Error("Attachments need a full file path.");
    }
    const displayName =
      typeof item?.name === "string" && item.name.trim()
        ? safeName(item.name.trim())
        : safeName(basename(filePath));
    let info;
    try {
      info = statSync(filePath);
    } catch {
      throw new Error(`Attachment not found: ${displayName}`);
    }
    if (info.isDirectory()) {
      throw new Error(`Folders can't be uploaded to ${host.name} (${displayName}). Attach individual files instead.`);
    }
    if (!info.isFile()) {
      throw new Error(`Only regular files can be uploaded to ${host.name} (${displayName}).`);
    }
    if (info.size === 0) {
      throw new Error(`"${displayName}" is empty and can't be uploaded.`);
    }
    const handle = await open(filePath, "r");
    const id = randomUUID();
    const controller = new AbortController();
    const onPaused = paused => {
      if (paused) this.pausedUploads.set(id, { id, host, controller });
      else if (!this.pausedUploads.delete(id)) return;
      this.changed();
    };
    try {
      const file = await client.uploadFile({
        name: displayName, size: info.size, uploadId: id, signal: controller.signal, onPaused,
        async read(offset, count) {
          const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(count), 0, count, offset);
          return buffer.subarray(0, bytesRead);
        },
        encode: bytes => bytes.toString("base64"),
      });
      return { name: file.name || displayName, path: file.path, kind: "file" };
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Upload cancelled.");
      throw new Error(`Couldn't upload "${displayName}": ${String(error?.message ?? error)}`);
    } finally {
      onPaused(false);
      await handle.close();
    }
  }
}
